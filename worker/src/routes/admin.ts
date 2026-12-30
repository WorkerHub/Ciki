/**
 * 管理面：用户管理（含审批）、系统设置、存储统计与 R2 清理（数据库迁移由 deploy.yml 自动调用 `/api/setup` 执行）。
 * 整个路由由 index.ts 的会话守卫 + 本文件的 adminMiddleware 保护。
 */
import { Hono } from "hono"
import { getTablePrefix } from "../lib/table-prefix"
import { readBucketSize } from "../core/bucket-size"
import { readDatabaseSize } from "../core/d1-size"
import {
  apiTokensTable,
  challengesTable,
  importTokensTable,
  notificationsTable,
  pagesTable,
  revisionsTable,
  spacesTable,
  tokenSpaceScopesTable,
  usersTable
} from "../lib/tables"
import {
  createApprovedUser,
  deactivateAgentsByOwner,
  deleteUser,
  findUserByEmail,
  findUserById,
  listAgentsByOwner,
  listUsers,
  updateUser,
  type UserRow
} from "../db/queries/users"
import { deleteTotp } from "../db/queries/totp"
import { deleteUserPasskeys } from "../db/queries/passkeys"
import { deleteUserEmailCodes } from "../db/queries/email-codes"
import { deleteUserOAuthRecords } from "../db/queries/oauth"
import { clearPasswordResetCredentials } from "../core/password-reset"
import { deleteUserSessions } from "../core/session"
import {
  countSpaceAdmins,
  deleteSpaceMember,
  deleteSpaceMembershipsForUser,
  findSpaceMember,
  insertSpaceMember,
  joinDefaultSpace,
  listAllSpaces,
  listSpaceOverviews,
  listSpacesForUser,
  updateSpaceMemberRole
} from "../db/queries/spaces"
import { hashPassword, MAX_PASSWORD_LENGTH } from "../core/auth"
import {
  getAllSettings,
  getBooleanSetting,
  getSetting,
  setSetting
} from "../db/queries/settings"
import {
  isSpaceManager,
  isSpaceRole,
  resolveSpaceAccess,
  type SpaceRole
} from "../core/space-access"
import { parseTokenScopeInput } from "../core/token-scope"
import {
  DEFAULT_SITE_NAME,
  defaultUsernameFromEmail,
  isEmailConflict,
  normalizeSiteName
} from "../core/identity"
import { insertWithUniqueUsername } from "../core/username"
import {
  cleanupLockRemainingSeconds,
  cleanupRunDto,
  R2CleanupBusyError,
  runR2Cleanup,
  runAllBucketCleanups
} from "../core/r2-cleanup"
import { runContentCleanup } from "../core/content-cleanup"
import {
  lastCleanupRun,
  readCleanupLock,
  type CleanupKind
} from "../db/queries/r2-cleanup"
import {
  normalizeRetentionInput,
  pruneAllPages,
  readRetentionLimit,
  revisionRetentionPreview,
  writeRetentionLimit
} from "../core/revision-retention"
import {
  normalizeMaxImageUploadInput,
  readMaxImageUploadMb,
  writeMaxImageUploadMb
} from "../core/upload-limit"
import {
  registrationEmailVerificationRequired,
  writeRegistrationEmailVerification
} from "../lib/settings"
import { adminMiddleware } from "../middleware/admin"
import { clientIp, parseId, readJsonBody } from "../lib/http"
import { consumeCounter } from "../core/counters"
import {
  isEmailConfigured,
  isSmtpConfigUsable,
  publicSmtpConfig,
  readEmailSettings,
  readStoredSmtpConfig,
  saveEmailSettings,
  saveSmtpConfig,
  sendEmail,
  type EmailSettingsPatch,
  validateSmtpConfigInput
} from "../services/email"
import { parseEmailLanguage, renderTestEmail } from "../locales/email"
import type { HonoEnv } from "../types"

const EMAIL_RE =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/

const INVALID_SPACE_SCOPE = {
  error: "Invalid space scope",
  code: "INVALID_SPACE_SCOPE"
} as const

const USER_NOT_ELIGIBLE = {
  error: "User cannot join a space",
  code: "USER_NOT_ELIGIBLE"
} as const

const SPACE_NOT_FOUND = {
  error: "Space not found",
  code: "SPACE_NOT_FOUND"
} as const

type SpaceWriteResult =
  | { spaceId: number; ok: true; role: SpaceRole }
  | { spaceId: number; ok: false; error: string; code: string }

interface UserOwnerSummary {
  id: number
  username: string
}

function userDto(user: UserRow, ownerMap?: Map<number, UserOwnerSummary>) {
  const isAgent = user.kind === "agent"
  let owner: UserOwnerSummary | null = null
  if (isAgent && user.owner_user_id) {
    const o = ownerMap?.get(user.owner_user_id)
    if (o) {
      owner = { id: o.id, username: o.username }
    }
  }
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    role: user.role,
    isActive: Boolean(user.is_active),
    approvalStatus: user.approval_status,
    isAgent,
    kind: user.kind,
    ownerUserId: user.owner_user_id,
    owner,
    ownerName: owner ? owner.username : null,
    createdAt: user.created_at
  }
}

export const adminRoutes = new Hono<HonoEnv>()

adminRoutes.use("*", adminMiddleware)

/** 空间总览：站点管理员对全部空间的页面/成员计量（系统管理页用）。 */
adminRoutes.get("/spaces", async (c) => {
  const prefix = getTablePrefix(c.env)
  const spaces = await listSpaceOverviews(c.env.DB, prefix)
  return c.json(
    spaces.map((space) => ({
      id: space.id,
      slug: space.slug,
      name: space.name,
      description: space.description,
      isDefault: Boolean(space.is_default),
      createdBy: space.created_by,
      createdAt: space.created_at,
      updatedAt: space.updated_at,
      memberCount: space.member_count,
      pageCount: space.page_count,
      trashedPageCount: space.trashed_page_count
    }))
  )
})

adminRoutes.get("/users", async (c) => {
  const prefix = getTablePrefix(c.env)
  const status = c.req.query("status") ?? "all"
  const users = await listUsers(c.env.DB, prefix)
  const ownerMap = new Map<number, UserOwnerSummary>()
  for (const u of users) {
    ownerMap.set(u.id, { id: u.id, username: u.username })
  }
  const filtered =
    status === "pending"
      ? users.filter((user) => user.approval_status === "pending")
      : users
  return c.json(filtered.map((u) => userDto(u, ownerMap)))
})

adminRoutes.post("/users", async (c) => {
  const body = await readJsonBody<{
    email?: unknown
    password?: unknown
    role?: unknown
  }>(c)
  const email =
    typeof body?.email === "string" ? body.email.trim().toLowerCase() : ""
  const password = typeof body?.password === "string" ? body.password : ""
  if (!email || !password) {
    return c.json({ error: "Email and password required" }, 400)
  }
  if (!EMAIL_RE.test(email)) {
    return c.json({ error: "Invalid email format" }, 400)
  }
  if (password.length < 8) {
    return c.json({ error: "Password must be at least 8 characters" }, 400)
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return c.json(
      { error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters` },
      400
    )
  }

  const prefix = getTablePrefix(c.env)
  if (await findUserByEmail(c.env.DB, prefix, email)) {
    return c.json(
      { error: "Email already registered", code: "EMAIL_TAKEN" },
      409
    )
  }

  const passwordHash = await hashPassword(password)
  let id: number
  try {
    // 显示名取邮箱前缀；重名自动加 -2、-3（大小写不敏感），并发撞键重试。
    id = await insertWithUniqueUsername(
      c.env.DB,
      prefix,
      defaultUsernameFromEmail(email),
      (username) =>
        createApprovedUser(c.env.DB, prefix, {
          email,
          username,
          password_hash: passwordHash,
          role: body?.role === "admin" ? "admin" : "user"
        })
    )
  } catch (err) {
    if (isEmailConflict(err)) {
      return c.json(
        { error: "Email already registered", code: "EMAIL_TAKEN" },
        409
      )
    }
    throw err
  }
  const user = await findUserById(c.env.DB, prefix, id)
  await joinDefaultSpace(
    c.env.DB,
    prefix,
    id,
    body?.role === "admin" ? "admin" : "user"
  )
  return c.json(user ? userDto(user) : { success: true }, 201)
})

adminRoutes.put("/users/:id", async (c) => {
  const prefix = getTablePrefix(c.env)
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)
  const body = await readJsonBody<{
    role?: unknown
    isActive?: unknown
    email?: unknown
    password?: unknown
  }>(c)
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400)
  }

  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user) return c.json({ error: "User not found" }, 404)

  if (uid === c.get("userId")) {
    if (body.role !== undefined && body.role !== "admin") {
      return c.json({ error: "Cannot change your own role" }, 400)
    }
    if (body.isActive === false) {
      return c.json({ error: "Cannot disable yourself" }, 400)
    }
  }

  const updates: Record<string, unknown> = {}
  if (body.role !== undefined) {
    if (
      typeof body.role !== "string" ||
      !["admin", "user"].includes(body.role)
    ) {
      return c.json({ error: "Invalid role" }, 400)
    }
    if (user.kind === "agent" && body.role === "admin") {
      return c.json({ error: "Agent cannot be granted admin role" }, 400)
    }
    updates.role = body.role
  }
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean") {
      return c.json({ error: "isActive must be a boolean" }, 400)
    }
    updates.is_active = body.isActive ? 1 : 0
  }
  if (body.email !== undefined) {
    if (typeof body.email !== "string") {
      return c.json({ error: "Invalid email format" }, 400)
    }
    const email = body.email.trim().toLowerCase()
    if (!EMAIL_RE.test(email)) {
      return c.json({ error: "Invalid email format" }, 400)
    }
    const existing = await findUserByEmail(c.env.DB, prefix, email)
    if (existing && existing.id !== uid) {
      return c.json({ error: "Email already in use", code: "EMAIL_TAKEN" }, 409)
    }
    updates.email = email
  }
  if (body.password !== undefined) {
    if (typeof body.password !== "string" || body.password.length < 8) {
      return c.json({ error: "Password must be at least 8 characters" }, 400)
    }
    if (body.password.length > MAX_PASSWORD_LENGTH) {
      return c.json(
        { error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters` },
        400
      )
    }
    updates.password_hash = await hashPassword(body.password)
  }

  try {
    await updateUser(c.env.DB, prefix, uid, updates)
  } catch (err) {
    if (updates.email !== undefined && isEmailConflict(err)) {
      return c.json({ error: "Email already in use", code: "EMAIL_TAKEN" }, 409)
    }
    throw err
  }

  const roleChanged = updates.role !== undefined && updates.role !== user.role
  const deactivated = updates.is_active === 0 && user.is_active === 1
  // 改邮箱：旧邮箱收到的验证码立即作废（#48 契约第 2 条）。
  if (updates.email !== undefined) {
    await deleteUserEmailCodes(c.env.DB, prefix, uid)
  }
  if (roleChanged || deactivated || updates.password_hash) {
    // 管理员改密：会话仍全部失效，并清掉该用户未使用的找回密码凭据（#48 契约）。
    if (updates.password_hash) {
      await clearPasswordResetCredentials(c.env.DB, prefix, uid)
    }
    await deleteUserSessions(c.env.DB, prefix, uid)
  }
  if (deactivated && user.kind === "human") {
    await deactivateAgentsByOwner(c.env.DB, prefix, uid)
  }
  return c.json({ success: true })
})

async function cleanupAndDeleteUserAccount(
  db: D1Database,
  prefix: string,
  targetId: number
): Promise<void> {
  await deleteUserSessions(db, prefix, targetId)
  await deleteUserPasskeys(db, prefix, targetId)
  await deleteTotp(db, prefix, targetId)
  await deleteUserEmailCodes(db, prefix, targetId)
  await deleteUserOAuthRecords(db, prefix, targetId)
  await deleteSpaceMembershipsForUser(db, prefix, targetId)
  await db.batch([
    db
      .prepare(
        `DELETE FROM ${tokenSpaceScopesTable(prefix)}
          WHERE token_id IN (
            SELECT id FROM ${apiTokensTable(prefix)} WHERE user_id = ?
          )`
      )
      .bind(targetId),
    db
      .prepare(`DELETE FROM ${apiTokensTable(prefix)} WHERE user_id = ?`)
      .bind(targetId),
    db
      .prepare(`DELETE FROM ${importTokensTable(prefix)} WHERE user_id = ?`)
      .bind(targetId),
    db
      .prepare(`DELETE FROM ${challengesTable(prefix)} WHERE user_id = ?`)
      .bind(targetId),
    db
      .prepare(
        `DELETE FROM ${notificationsTable(prefix)} WHERE recipient_id = ?`
      )
      .bind(targetId)
  ])
  await deleteUser(db, prefix, targetId)
}

adminRoutes.delete("/users/:id", async (c) => {
  const prefix = getTablePrefix(c.env)
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)
  if (uid === c.get("userId")) {
    return c.json({ error: "Cannot delete yourself" }, 400)
  }
  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user) return c.json({ error: "User not found" }, 404)

  if (user.kind === "human") {
    const ownedAgents = await listAgentsByOwner(c.env.DB, prefix, uid)
    for (const agent of ownedAgents) {
      await cleanupAndDeleteUserAccount(c.env.DB, prefix, agent.id)
    }
  }
  await cleanupAndDeleteUserAccount(c.env.DB, prefix, uid)
  return c.json({ success: true })
})

adminRoutes.post("/users/:id/approve", async (c) => {
  const prefix = getTablePrefix(c.env)
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)
  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user) return c.json({ error: "User not found" }, 404)
  await updateUser(c.env.DB, prefix, uid, {
    approval_status: "approved",
    is_active: 1
  })
  return c.json({ success: true })
})

adminRoutes.post("/users/:id/reject", async (c) => {
  const prefix = getTablePrefix(c.env)
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)
  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user) return c.json({ error: "User not found" }, 404)
  if (uid === c.get("userId")) {
    return c.json({ error: "Cannot reject yourself" }, 400)
  }
  await updateUser(c.env.DB, prefix, uid, {
    approval_status: "rejected",
    is_active: 0
  })
  await deleteUserSessions(c.env.DB, prefix, uid)
  if (user.kind === "human") {
    await deactivateAgentsByOwner(c.env.DB, prefix, uid)
  }
  return c.json({ success: true })
})

/**
 * 列出全站空间，附目标真人用户在各空间的现行角色（未加入为 null）。
 * 仅允许对真人用户操作；Agent 账号或用户不存在一律 404（不泄露存在性）。
 */
adminRoutes.get("/users/:id/spaces", async (c) => {
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)

  const prefix = getTablePrefix(c.env)
  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user || user.kind === "agent") {
    return c.json({ error: "User not found" }, 404)
  }

  const spaces = await listAllSpaces(c.env.DB, prefix)
  const userSpaces = await listSpacesForUser(c.env.DB, prefix, user.id)
  const roleBySpace = new Map(userSpaces.map((space) => [space.id, space.role]))

  return c.json(
    spaces.map((space) => ({
      spaceId: space.id,
      slug: space.slug,
      name: space.name,
      role: roleBySpace.get(space.id) ?? null
    }))
  )
})

/**
 * 批量加入 / 改角色：
 * - 仅限真人用户，Agent 账号或用户不存在一律 404（不泄露存在性）；
 * - 用户停用或未批准仅在加入新空间时拦截（逐项回 USER_NOT_ELIGIBLE），已是成员改角色不拦（与空间成员管理 PUT /api/spaces/:id/members/:userId 同源）；
 * - `spaceIds` 必填、非空正整数数组（去重升序）；
 * - `role` 可选，默认 `editor`（普通成员档），限 admin/editor/viewer；
 * - 每个空间独立解析与校验，逐项回报，部分失败点名失败空间与原因；
 * - 把最后一名 admin 降级时该项回 LAST_SPACE_ADMIN，不动其它空间。
 */
adminRoutes.put("/users/:id/spaces", async (c) => {
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)

  const prefix = getTablePrefix(c.env)
  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user || user.kind === "agent") {
    return c.json({ error: "User not found" }, 404)
  }

  const body = await readJsonBody<Record<string, unknown>>(c)
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400)
  }

  const parsed = parseTokenScopeInput(body, { required: true })
  if (!parsed.ok || parsed.action !== "set" || parsed.scope === null) {
    return c.json(INVALID_SPACE_SCOPE, 400)
  }
  const spaceIds = parsed.scope

  const role = body.role === undefined ? "editor" : body.role
  if (!isSpaceRole(role)) {
    return c.json(
      { error: "role must be admin, editor or viewer", code: "INVALID_ROLE" },
      400
    )
  }

  const adminId = c.get("userId")
  const now = new Date().toISOString()
  const results: SpaceWriteResult[] = []

  for (const spaceId of spaceIds) {
    const access = await resolveSpaceAccess(
      c.env.DB,
      prefix,
      spaceId,
      adminId,
      true
    )
    if (!access) {
      results.push({
        spaceId,
        ok: false,
        error: "Space not found",
        code: "SPACE_NOT_FOUND"
      })
      continue
    }
    if (!isSpaceManager(access.role)) {
      results.push({
        spaceId,
        ok: false,
        error: "Space forbidden",
        code: "SPACE_FORBIDDEN"
      })
      continue
    }

    const member = await findSpaceMember(c.env.DB, prefix, spaceId, user.id)
    if (!member) {
      if (!user.is_active || user.approval_status !== "approved") {
        results.push({
          spaceId,
          ok: false,
          error: USER_NOT_ELIGIBLE.error,
          code: USER_NOT_ELIGIBLE.code
        })
        continue
      }
      await insertSpaceMember(c.env.DB, prefix, {
        space_id: spaceId,
        user_id: user.id,
        role,
        created_at: now
      }).run()
      results.push({ spaceId, ok: true, role })
      continue
    }

    if (member.role === role) {
      results.push({ spaceId, ok: true, role })
      continue
    }

    if (member.role === "admin" && role !== "admin") {
      const admins = await countSpaceAdmins(c.env.DB, prefix, spaceId)
      if (admins <= 1) {
        results.push({
          spaceId,
          ok: false,
          error: "A space must keep at least one admin",
          code: "LAST_SPACE_ADMIN"
        })
        continue
      }
    }

    await updateSpaceMemberRole(c.env.DB, prefix, spaceId, user.id, role)
    results.push({ spaceId, ok: true, role })
  }

  return c.json({ results })
})

/** 单个移出空间：移出最后一名 admin 409。 */
adminRoutes.delete("/users/:id/spaces/:spaceId", async (c) => {
  const uid = parseId(c.req.param("id"))
  if (uid === null) return c.json({ error: "User not found" }, 404)

  const prefix = getTablePrefix(c.env)
  const user = await findUserById(c.env.DB, prefix, uid)
  if (!user || user.kind === "agent") {
    return c.json({ error: "User not found" }, 404)
  }

  const spaceId = parseId(c.req.param("spaceId"))
  if (spaceId === null) return c.json(SPACE_NOT_FOUND, 404)

  const access = await resolveSpaceAccess(
    c.env.DB,
    prefix,
    spaceId,
    c.get("userId"),
    true
  )
  if (!access) return c.json(SPACE_NOT_FOUND, 404)
  if (!isSpaceManager(access.role)) return c.json({ error: "Forbidden" }, 403)

  const member = await findSpaceMember(c.env.DB, prefix, spaceId, user.id)
  if (!member) {
    return c.json({ error: "Member not found", code: "MEMBER_NOT_FOUND" }, 404)
  }

  if (member.role === "admin") {
    const admins = await countSpaceAdmins(c.env.DB, prefix, spaceId)
    if (admins <= 1) {
      return c.json(
        {
          error: "A space must keep at least one admin",
          code: "LAST_SPACE_ADMIN"
        },
        409
      )
    }
  }

  await deleteSpaceMember(c.env.DB, prefix, spaceId, user.id)
  return c.json({ success: true })
})
adminRoutes.get("/settings", async (c) => {
  const prefix = getTablePrefix(c.env)
  return c.json({
    siteName:
      (await getSetting(c.env.DB, prefix, "site_name")) ?? DEFAULT_SITE_NAME,
    tablePrefix: prefix,
    setupPageEnabled:
      (await getAllSettings(c.env.DB, prefix)).setup_page_enabled !== "0",
    registrationEnabled: await getBooleanSetting(
      c.env.DB,
      prefix,
      "registration_enabled",
      true
    ),
    registrationApprovalRequired: await getBooleanSetting(
      c.env.DB,
      prefix,
      "registration_approval_required",
      true
    ),
    registrationEmailVerificationRequired:
      await registrationEmailVerificationRequired(c.env),
    require2fa: await getBooleanSetting(c.env.DB, prefix, "require_2fa", false),
    // null = 不限（缺行与空串同义，见 core/revision-retention.ts）
    revisionRetentionLimit: await readRetentionLimit(c.env.DB, prefix),
    maxImageUploadMb: await readMaxImageUploadMb(c.env.DB, prefix),
    emailConfigured: await isEmailConfigured(c.env),
    email: await readEmailSettings(c.env)
  })
})

adminRoutes.on(["PUT", "PATCH"], "/settings", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  if (!body) return c.json({ error: "Invalid request body" }, 400)

  const prefix = getTablePrefix(c.env)
  if (body.siteName !== undefined) {
    const siteName = normalizeSiteName(body.siteName)
    if (!siteName) {
      return c.json({ error: "siteName must be 1-32 characters" }, 400)
    }
    await setSetting(c.env.DB, prefix, "site_name", siteName)
  }
  if (body.registrationEmailVerificationRequired !== undefined) {
    if (typeof body.registrationEmailVerificationRequired !== "boolean") {
      return c.json(
        { error: "registrationEmailVerificationRequired must be a boolean" },
        400
      )
    }
    const result = await writeRegistrationEmailVerification(
      c.env,
      body.registrationEmailVerificationRequired
    )
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, 409)
    }
  }
  const mapping: Array<[string, string]> = [
    ["setupPageEnabled", "setup_page_enabled"],
    ["registrationEnabled", "registration_enabled"],
    ["registrationApprovalRequired", "registration_approval_required"],
    ["require2fa", "require_2fa"]
  ]
  for (const [field, key] of mapping) {
    if (body[field] === undefined) continue
    if (typeof body[field] !== "boolean") {
      return c.json({ error: `${field} must be a boolean` }, 400)
    }
    const value =
      key === "setup_page_enabled"
        ? body[field]
          ? "1"
          : "0"
        : body[field]
          ? "true"
          : "false"
    await setSetting(c.env.DB, prefix, key, value)
  }
  if (body.revisionRetentionLimit !== undefined) {
    const parsed = normalizeRetentionInput(body.revisionRetentionLimit)
    if (!parsed.ok) {
      return c.json(
        {
          error: "revisionRetentionLimit must be a positive integer or null"
        },
        400
      )
    }
    await writeRetentionLimit(c.env.DB, prefix, parsed.limit)
  }
  if (body.maxImageUploadMb !== undefined) {
    const parsed = normalizeMaxImageUploadInput(body.maxImageUploadMb)
    if (!parsed.ok) {
      return c.json(
        {
          error: "maxImageUploadMb must be an integer between 1 and 100 or null"
        },
        400
      )
    }
    await writeMaxImageUploadMb(c.env.DB, prefix, parsed.mb)
  }
  if (body.email !== undefined) {
    const result = await saveEmailSettings(
      c.env,
      body.email as EmailSettingsPatch
    )
    if (!result.ok) {
      return c.json({ error: result.error, code: "EMAIL_CONFIG_INVALID" }, 400)
    }
  }
  return c.json({ success: true })
})

/**
 * 标准测试邮件入口（backend 标准 §5.5A）：`POST /api/admin/settings/test-email`。
 * `to` 必填；语言按请求入参，否则按管理员账号语言，再回退 `zh`。错误码：
 * `INVALID_EMAIL`（400）、`EMAIL_NOT_CONFIGURED`（409）、`EMAIL_SEND_FAILED`（502，
 * 带 `detail` 原样回显 provider 报错）。
 */
adminRoutes.post("/settings/test-email", async (c) => {
  const body = await readJsonBody<{ to?: unknown; language?: unknown }>(c)
  const to = typeof body?.to === "string" ? body.to.trim() : ""
  if (!to || !EMAIL_RE.test(to)) {
    return c.json(
      { error: "Recipient address is required", code: "INVALID_EMAIL" },
      400
    )
  }

  if (!(await isEmailConfigured(c.env))) {
    return c.json(
      {
        error: "Email delivery is not configured",
        code: "EMAIL_NOT_CONFIGURED"
      },
      409
    )
  }

  const prefix = getTablePrefix(c.env)
  const limit = await consumeCounter(c.env.DB, prefix, {
    action: "test_email",
    account: String(c.get("userId")),
    ip: clientIp(c),
    windowSeconds: 300
  })
  if (limit.count > 5) {
    return c.json(rateLimitedJson(300, limit.windowStart), 429)
  }

  const admin = await findUserById(c.env.DB, prefix, c.get("userId"))
  const language =
    parseEmailLanguage(body?.language) ??
    parseEmailLanguage(admin?.language) ??
    "zh"
  const content = renderTestEmail(language)
  const sent = await sendEmail(c.env, {
    to,
    subject: content.subject,
    html: content.html,
    text: content.text
  })

  if (!sent.success) {
    // 原文回显：管理员要看到 provider 的真实报错才能修配置。
    return c.json(
      {
        error: "Test email failed",
        code: "EMAIL_SEND_FAILED",
        detail: sent.error
      },
      502
    )
  }
  return c.json({ success: true })
})

/** 限流拒绝的统一形状（带 retryAfter，秒）。 */
function rateLimitedJson(windowSeconds: number, windowStart: number) {
  return {
    error: "Too many requests",
    code: "RATE_LIMITED",
    retryAfter: Math.max(
      1,
      windowStart + windowSeconds - Math.floor(Date.now() / 1000)
    )
  }
}

// ── SMTP 配置（#48 契约：管理员，password 只落密文、GET 永不回密码） ─────────

adminRoutes.get("/system/smtp", async (c) => {
  const config = await readStoredSmtpConfig(c.env)
  return c.json({
    emailConfigured: isSmtpConfigUsable(config),
    config: publicSmtpConfig(config)
  })
})

adminRoutes.put("/system/smtp", async (c) => {
  const prefix = getTablePrefix(c.env)
  const limit = await consumeCounter(c.env.DB, prefix, {
    action: "smtp_config",
    account: String(c.get("userId")),
    ip: clientIp(c),
    windowSeconds: 300
  })
  if (limit.count > 10) {
    return c.json(rateLimitedJson(300, limit.windowStart), 429)
  }

  const body = await readJsonBody<Record<string, unknown>>(c)
  const existing = await readStoredSmtpConfig(c.env)
  const validation = validateSmtpConfigInput(body, existing)
  if (!validation.ok) {
    return c.json(
      {
        error: `Invalid SMTP config: ${validation.reason}`,
        code: "INVALID_SMTP_CONFIG"
      },
      400
    )
  }

  await saveSmtpConfig(c.env, validation.value, existing)
  // 过渡桥（Todo #6 之前）：老 SMTP 页保存即激活 smtp 通道，等价于把 provider
  // 置为 smtp，让站点级 emailConfigured 与发信立即生效；三态选择器接管后这条桥淡出。
  await setSetting(c.env.DB, prefix, "email_provider", "smtp")
  return c.json({
    success: true,
    emailConfigured: await isEmailConfigured(c.env)
  })
})

/**
 * 测试邮件：请求体忽略，**只发给当前管理员自己的邮箱**——不接受任意 `to`，
 * 避免这个口变成开放发信代理（#48 契约与 eNotify 的分歧点 8）。
 */
adminRoutes.post("/system/smtp/test", async (c) => {
  const config = await readStoredSmtpConfig(c.env)
  if (!isSmtpConfigUsable(config)) {
    return c.json(
      {
        error: "Email delivery is not configured",
        code: "EMAIL_NOT_CONFIGURED"
      },
      503
    )
  }

  const prefix = getTablePrefix(c.env)
  const limit = await consumeCounter(c.env.DB, prefix, {
    action: "smtp_test",
    account: String(c.get("userId")),
    ip: clientIp(c),
    windowSeconds: 300
  })
  if (limit.count > 5) {
    return c.json(rateLimitedJson(300, limit.windowStart), 429)
  }

  const admin = await findUserById(c.env.DB, prefix, c.get("userId"))
  if (!admin) return c.json({ error: "User not found" }, 404)

  const content = renderTestEmail(parseEmailLanguage(admin.language) ?? "zh")
  const sent = await sendEmail(c.env, {
    to: admin.email,
    subject: content.subject,
    html: content.html,
    text: content.text
  })
  if (!sent.success) {
    return c.json({ error: sent.error, code: "SMTP_SEND_FAILED" }, 502)
  }
  return c.json({ success: true })
})

/**
 * 全站修剪的预告（只读）：当前设置 + 版本总数 + 将被删条数。
 * 修剪按钮的二次确认文案就靠 `prunableRevisions`，它与真正执行时删掉的条数同口径。
 */
adminRoutes.get("/revisions/retention", async (c) => {
  const prefix = getTablePrefix(c.env)
  return c.json(await revisionRetentionPreview(c.env.DB, prefix))
})

/**
 * 按当前设置修剪全部页面：设置处那个「修剪」按钮。
 *
 * 不点则存量完全不动，只靠后续保存懒修剪（规格「存量立即修剪入口」）。删的只有版本行：
 * `pages` 当前内容、FTS、R2 对象都不动。不限时不删任何东西，直接 409 让前端显形。
 */
adminRoutes.post("/revisions/prune", async (c) => {
  const prefix = getTablePrefix(c.env)
  const limit = await readRetentionLimit(c.env.DB, prefix)
  if (limit === null) {
    return c.json(
      {
        error: "Revision retention is unlimited",
        code: "RETENTION_UNLIMITED"
      },
      409
    )
  }
  const deleted = await pruneAllPages(c.env, limit)
  return c.json({ limit, deleted })
})

/** `kind` 入参：只认 `images` / `content`，缺省 `images`（图片清理的老调用不改）。 */
function readCleanupKind(value: unknown): CleanupKind {
  return value === "content" ? "content" : "images"
}

/**
 * R2 孤儿清理的手动入口（规格 §3 + 「内容 GC」）：管理员手动触发，页面上的两步 UI 调它。
 *
 * `{"dryRun": true}` 只算不删，响应里多带 `prunable` / `prunableBytes`（全量可清理数
 * 与总字节，不受单轮 200 上限截断）；不传 / 传 false 则真实删除。
 * `kind` 选桶：`images`（缺省）扫 `ciki-assets`，`content` 扫 `ciki-content`。
 *
 * 手动实跑**不受 20 天幂等闸约束**（闸只约束自动入口），30 天龄规则照旧。
 * 并发互斥仍在：同类清理已有一轮在跑就回 409 `CLEANUP_IN_PROGRESS`，什么也不做、
 * 不写日志行。
 */
adminRoutes.post("/r2-cleanup", async (c) => {
  const body = await readJsonBody<{ dryRun?: unknown; kind?: unknown }>(c)
  const dryRun = body?.dryRun === true
  const kind = readCleanupKind(body?.kind)
  try {
    const options = {
      trigger: "manual" as const,
      dryRun,
      rerunGuard: "bypass" as const
    }
    const summary =
      kind === "content"
        ? await runContentCleanup(c.env, options)
        : await runR2Cleanup(c.env, options)
    return c.json(summary)
  } catch (err) {
    if (err instanceof R2CleanupBusyError) {
      return c.json(
        {
          error: "Cleanup already running",
          code: "CLEANUP_IN_PROGRESS",
          retryAfter: err.retryAfterSeconds
        },
        409
      )
    }
    console.error(
      "Admin r2 cleanup failed:",
      err instanceof Error ? err.message : err
    )
    return c.json({ error: "Cleanup failed" }, 500)
  }
})

/** 手动把两类清理一起跑一轮（管理面「全部清理」按钮）。 */
adminRoutes.post("/r2-cleanup/all", async (c) => {
  const body = await readJsonBody<{ dryRun?: unknown }>(c)
  try {
    const outcomes = await runAllBucketCleanups(c.env, {
      trigger: "manual",
      dryRun: body?.dryRun === true,
      rerunGuard: "bypass"
    })
    return c.json({ runs: outcomes })
  } catch (err) {
    console.error(
      "Admin r2 cleanup (all) failed:",
      err instanceof Error ? err.message : err
    )
    return c.json({ error: "Cleanup failed" }, 500)
  }
})

/**
 * 「系统管理 → 其他」页的清理数据源：最近一轮真实运行（dry_run / skipped 不算）+ 运行态。
 * `running` 读 `system_settings` 的清理锁行、按同一 TTL 判占用是否仍有效（过期锁
 * 不算在跑），前端据此禁用触发按钮并显示「清理进行中」。形状对前端冻结。
 */
adminRoutes.get("/r2-cleanup", async (c) => {
  const prefix = getTablePrefix(c.env)
  const kind = readCleanupKind(c.req.query("kind"))
  const last = await lastCleanupRun(c.env.DB, prefix, kind)
  const record = (await readCleanupLock(c.env.DB, prefix, kind))?.record ?? null
  const retryAfter = cleanupLockRemainingSeconds(record, Date.now())
  return c.json({
    kind,
    lastRun: last === null ? null : cleanupRunDto(last),
    running:
      record !== null && retryAfter !== null
        ? {
            startedAt: record.startedAt,
            trigger: record.trigger,
            dryRun: record.dryRun,
            retryAfter
          }
        : null
  })
})

/**
 * 「系统管理 → 其他」页的体积与页数数据源（展示归前端单 B）。
 *
 * 页数、回收站页数、版本数、空间数、用户数都从 D1 现算；D1 体积走 Cloudflare
 * D1 REST API 的 `file_size`（见 src/core/d1-size.ts）——D1 运行时拒绝
 * `PRAGMA page_count`，页计数在线上拿不到。两个 R2 桶（图片 `ciki-assets` /
 * 正文 `ciki-content`）的体积走各自绑定的分页 `list()`（见 src/core/bucket-size.ts），
 * 每次打开管理页现算、不加缓存。
 *
 * 降级：D1 取不到时 `databaseSizeBytes` 为 `null`、`measure` 为 `unavailable`；
 * 某一桶统计失败时对应的 `*SizeBytes` 为 `null`（另一桶照常给数）。前端对 `null`
 * 一律不渲染该项，绝不估算。
 */
adminRoutes.get("/storage", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const [row, size, assets, content] = await Promise.all([
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM ${pagesTable(prefix)}
             WHERE deleted_at IS NULL) AS page_count,
           (SELECT COUNT(*) FROM ${pagesTable(prefix)}
             WHERE deleted_at IS NOT NULL) AS trashed_page_count,
           (SELECT COUNT(*) FROM ${revisionsTable(prefix)}) AS revision_count,
           (SELECT COUNT(*) FROM ${spacesTable(prefix)}) AS space_count,
           (SELECT COUNT(*) FROM ${usersTable(prefix)}) AS user_count`
      )
      .first<{
        page_count: number
        trashed_page_count: number
        revision_count: number
        space_count: number
        user_count: number
      }>(),
    readDatabaseSize(c.env),
    // 两桶各自独立统计，不合并：某项失败只影响它自己。
    readBucketSize(c.env.R2),
    readBucketSize(c.env.CONTENT)
  ])
  return c.json({
    pageCount: row?.page_count ?? 0,
    trashedPageCount: row?.trashed_page_count ?? 0,
    revisionCount: row?.revision_count ?? 0,
    spaceCount: row?.space_count ?? 0,
    userCount: row?.user_count ?? 0,
    databaseSizeBytes: size.bytes,
    assetsSizeBytes: assets.bytes,
    contentSizeBytes: content.bytes,
    // 对象数本期前端不显示，随接口备用（下一期要展示不必再改一次这里）。
    assetsObjectCount: assets.objectCount,
    contentObjectCount: content.objectCount,
    sizeScope: "own-database",
    measure: size.measure
  })
})
