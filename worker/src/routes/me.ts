/**
 * 我的：资料、改密、会话列表/吊销、接口令牌（多行、按 id 管理）、
 * 浏览器插件凭证（多行导入令牌，规格 §12.1）。
 *
 * 令牌一律按行操作：列表只回未吊销行，创建是追加，改名/改范围/吊销只作用于指定
 * id；非本人 / 不存在 / 已吊销统一 404。令牌本身只用于 `/api/read/*`、
 * `/api/write/*`（接口令牌）与 `/api/import/*`（导入凭证），管理端点只认会话 Cookie。
 */
import { Hono } from "hono"
import type { Context } from "hono"
import { getTablePrefix } from "../lib/table-prefix"
import {
  createAgentUser,
  deleteUser,
  findAgentByOwner,
  findUserById,
  listAgentsByOwner,
  updateUser,
  usernameTaken,
  type UserRow
} from "../db/queries/users"
import { deleteUserPasskeys } from "../db/queries/passkeys"
import { deleteTotp } from "../db/queries/totp"
import { deleteUserEmailCodes } from "../db/queries/email-codes"
import {
  deleteUserOAuthRecords,
  listOwnerOAuthGrants,
  revokeOAuthTokenFamily
} from "../db/queries/oauth"
import {
  countSpaceAdmins,
  deleteSpaceMember,
  deleteSpaceMembershipsForUser,
  findSpaceMember,
  insertSpaceMember,
  listAllSpaces,
  listSpacesForUser,
  updateSpaceMemberRole,
  type SpaceWithRoleRow
} from "../db/queries/spaces"
import { twofaSummary } from "./auth-2fa"
import { isUsernameConflict, normalizeUsername } from "../core/identity"
import { isLanguage, normalizeLanguage, type Language } from "../core/language"
import { isThemeStyle, normalizeThemeStyle } from "../core/theme-style"
import { AVATAR_KEY_RE, storeImageUpload } from "../lib/upload"
import {
  deleteSessionById,
  deleteUserSessions,
  listUserSessions
} from "../core/session"
import { hashPassword, MAX_PASSWORD_LENGTH, verifyPassword } from "../core/auth"
import { consumeCounter } from "../core/counters"
import {
  issueImportToken,
  listActiveImportTokens,
  parseImportTokenName,
  revokeImportTokenById
} from "../core/import-token"
import {
  getTokenRowById,
  issueApiToken,
  listActiveTokens,
  parseTokenName,
  parseTokenNameUpdate,
  renameToken,
  revokeTokenById,
  setApiTokenScope,
  type ApiTokenRow
} from "../core/api-token"
import {
  isScopeWithinSpaces,
  listUserTokenScopes,
  ownerVisibleSpaceIds,
  parseTokenScopeInput,
  type TokenScope
} from "../core/token-scope"
import {
  isSpaceManager,
  isSpaceRole,
  resolveSpaceAccess,
  type SpaceRole
} from "../core/space-access"
import { clearPasswordResetCredentials } from "../core/password-reset"
import { clientIp, parseId, readJsonBody } from "../lib/http"
import type { HonoEnv } from "../types"

export const meRoutes = new Hono<HonoEnv>()

/** `/api/me` 与 `PUT /api/me/profile` 共用同一份 DTO（头像只给 URL，不暴露 R2 key）。 */
function meDto(user: UserRow, twofa: Awaited<ReturnType<typeof twofaSummary>>) {
  return {
    id: user.id,
    username: user.username ?? "",
    email: user.email,
    role: user.role,
    avatarUrl: user.avatar_key ? `/api/files/${user.avatar_key}` : null,
    bio: user.kind === "agent" ? "" : (user.bio ?? ""),
    themeStyle: normalizeThemeStyle(user.theme_style),
    // 读出口再归一一次：库里若有支持集外的历史值，前端也不会拿到未知语言码。
    language: normalizeLanguage(user.language),
    approvalStatus: user.approval_status,
    createdAt: user.created_at,
    twofa
  }
}

meRoutes.get("/", async (c) => {
  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const user = await findUserById(c.env.DB, prefix, userId)
  if (!user) return c.json({ error: "User not found" }, 404)

  return c.json(meDto(user, await twofaSummary(c.env.DB, prefix, userId)))
})

/**
 * 个人资料：只改显示名、头像与界面语言。id / email 一律只读，不接受写入；
 * 头像必须是本人上传过、且 R2 里仍在的 `avatars/` 前缀 key（null 表示清除，非 avatars/
 * 前缀或存量平铺 key 均回 400，防止绕过归一化）。前端已改走 `POST /api/me/avatar`，这里的 avatarKey 只作兼容保留。
 *
 * 语言（i18n 规格 §2.7）：支持集内值才收，非法 400 `INVALID_LANGUAGE`；三个字段
 * 互不影响、可单独提交，校验全部前置、落库仍是一次 UPDATE。
 */
meRoutes.put("/profile", async (c) => {
  const body = await readJsonBody<{
    username?: unknown
    avatarKey?: unknown
    language?: unknown
    bio?: unknown
  }>(c)
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400)
  }

  const hasUsername = body.username !== undefined
  const hasAvatar = body.avatarKey !== undefined
  const hasLanguage = body.language !== undefined
  const hasBio = body.bio !== undefined
  if (!hasUsername && !hasAvatar && !hasLanguage && !hasBio) {
    return c.json({ error: "Nothing to update" }, 400)
  }

  let language: Language | undefined
  if (hasLanguage) {
    if (!isLanguage(body.language)) {
      return c.json(
        { error: "language must be zh or en", code: "INVALID_LANGUAGE" },
        400
      )
    }
    language = body.language
  }

  let username: string | undefined
  if (hasUsername) {
    const normalized = normalizeUsername(body.username)
    if (!normalized) {
      return c.json(
        { error: "Invalid username", code: "INVALID_USERNAME" },
        400
      )
    }
    username = normalized
  }

  let bio: string | undefined
  if (hasBio) {
    if (typeof body.bio !== "string") {
      return c.json({ error: "bio must be a string", code: "INVALID_BIO" }, 400)
    }
    const trimmed = body.bio.trim()
    if (Array.from(trimmed).length > 100) {
      return c.json(
        { error: "bio must be at most 100 characters", code: "INVALID_BIO" },
        400
      )
    }
    bio = trimmed
  }

  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const user = await findUserById(c.env.DB, prefix, userId)
  if (!user) return c.json({ error: "User not found" }, 404)

  // 改名撞名：username 是唯一对外身份（大小写不敏感），撞了回 409 让用户自己换，
  // 不自动加后缀。并发下两条请求同时改成同一个名字，由库内唯一索引兜底（见下）。
  if (
    username !== undefined &&
    (await usernameTaken(c.env.DB, prefix, username, userId))
  ) {
    return c.json(
      { error: "Username already taken", code: "USERNAME_TAKEN" },
      409
    )
  }

  let avatarKey: string | null | undefined
  if (hasAvatar) {
    if (body.avatarKey === null) {
      avatarKey = null
    } else {
      const candidate = typeof body.avatarKey === "string" ? body.avatarKey : ""
      const object = AVATAR_KEY_RE.test(candidate)
        ? await c.env.R2.head(candidate)
        : null
      if (!object || object.customMetadata?.uploaderId !== String(userId)) {
        return c.json({ error: "Invalid avatar", code: "INVALID_AVATAR" }, 400)
      }
      avatarKey = candidate
    }
  }

  const updates: Record<string, unknown> = {}
  if (username !== undefined) updates.username = username
  if (avatarKey !== undefined) updates.avatar_key = avatarKey ?? ""
  if (language !== undefined) updates.language = language
  if (bio !== undefined) updates.bio = bio
  try {
    await updateUser(c.env.DB, prefix, userId, updates)
  } catch (err) {
    // 查重与写入之间的竞态：库里唯一索引说了算，同样回 409 而不是 500。
    // 名字与头像在同一条 UPDATE 里，冲突时两列都不变。
    if (isUsernameConflict(err)) {
      return c.json(
        { error: "Username already taken", code: "USERNAME_TAKEN" },
        409
      )
    }
    throw err
  }

  const previous = user.avatar_key
  if (avatarKey !== undefined) {
    await deleteReplacedAvatar(c, previous, avatarKey ?? null)
  }

  const updated = (await findUserById(c.env.DB, prefix, userId)) ?? user
  return c.json(meDto(updated, await twofaSummary(c.env.DB, prefix, userId)))
})

/**
 * 换头像后的旧图清理：写库之后 best-effort 删除，删不掉不影响资料更新，
 * 最多在桶里留一个孤儿对象。PUT /profile 与 POST /avatar 共用这一份口径。
 */
async function deleteReplacedAvatar(
  c: Context<HonoEnv>,
  previous: string,
  next: string | null
): Promise<void> {
  if (!previous || previous === next) return
  try {
    await c.env.R2.delete(previous)
  } catch {
    // 旧图删不掉不影响资料更新，最多在桶里留一个孤儿对象。
  }
}

/**
 * 主题风格独立保存（规格「主题风格跟账号」）：只写 users.theme_style 一个字段，不连带其他资料字段。
 * 入参支持 themeStyle（或兼容 style），取值仅限 nova | paper | natural | eink | notion | sketch。
 * 非法值回 400 INVALID_THEME_STYLE，成功返回与 GET /api/me 相同的完整 me DTO。
 */
async function handleThemeUpdate(c: Context<HonoEnv>) {
  const body = await readJsonBody<{
    themeStyle?: unknown
    style?: unknown
  }>(c)
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400)
  }

  const candidate = body.themeStyle !== undefined ? body.themeStyle : body.style
  if (!isThemeStyle(candidate)) {
    return c.json(
      {
        error:
          "themeStyle must be nova, paper, natural, eink, notion or sketch",
        code: "INVALID_THEME_STYLE"
      },
      400
    )
  }

  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const user = await findUserById(c.env.DB, prefix, userId)
  if (!user) return c.json({ error: "User not found" }, 404)

  await updateUser(c.env.DB, prefix, userId, { theme_style: candidate })

  const updated = (await findUserById(c.env.DB, prefix, userId)) ?? user
  return c.json(meDto(updated, await twofaSummary(c.env.DB, prefix, userId)))
}

meRoutes.put("/theme", handleThemeUpdate)
meRoutes.put("/theme-style", handleThemeUpdate)

/**
 * 头像专用上传口（规格 §1）：multipart 单图，校验口径与 /api/files 完全一致，
 * 落 avatars/；同一请求里更新本人 avatar_key 并删除旧头像对象。响应与
 * `GET /api/me` 相同，前端一次拿到新的 avatarUrl 与完整资料。
 */
meRoutes.post("/avatar", async (c) => {
  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const user = await findUserById(c.env.DB, prefix, userId)
  if (!user) return c.json({ error: "User not found" }, 404)

  const stored = await storeImageUpload(c, userId, "avatars")
  if (!stored.ok) return stored.response

  await updateUser(c.env.DB, prefix, userId, { avatar_key: stored.image.key })
  await deleteReplacedAvatar(c, user.avatar_key, stored.image.key)

  const updated = (await findUserById(c.env.DB, prefix, userId)) ?? user
  return c.json(meDto(updated, await twofaSummary(c.env.DB, prefix, userId)))
})

meRoutes.put("/password", async (c) => {
  const body = await readJsonBody<{
    currentPassword?: unknown
    newPassword?: unknown
  }>(c)
  const currentPassword =
    typeof body?.currentPassword === "string" ? body.currentPassword : ""
  const newPassword =
    typeof body?.newPassword === "string" ? body.newPassword : ""
  if (!currentPassword || !newPassword) {
    return c.json({ error: "Current and new password required" }, 400)
  }
  if (newPassword.length < 8) {
    return c.json({ error: "Password must be at least 8 characters" }, 400)
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    return c.json(
      { error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters` },
      400
    )
  }

  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const limit = await consumeCounter(c.env.DB, prefix, {
    action: "password_change",
    account: String(userId),
    ip: clientIp(c),
    windowSeconds: 300
  })
  if (limit.count > 5) {
    return c.json({ error: "Too many requests", code: "RATE_LIMITED" }, 429)
  }

  const user = await findUserById(c.env.DB, prefix, userId)
  if (!user) return c.json({ error: "User not found" }, 404)
  if (
    currentPassword.length > MAX_PASSWORD_LENGTH ||
    !(await verifyPassword(currentPassword, user.password_hash))
  ) {
    return c.json({ error: "Current password is incorrect" }, 403)
  }

  await updateUser(c.env.DB, prefix, userId, {
    password_hash: await hashPassword(newPassword)
  })
  await deleteUserSessions(c.env.DB, prefix, userId, c.get("sessionId"))
  // 主动改密维持原口径（保留当前会话），但旧密码发起的找回流程必须作废。
  await clearPasswordResetCredentials(c.env.DB, prefix, userId)
  return c.json({ success: true })
})

meRoutes.get("/sessions", async (c) => {
  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const currentId = c.get("sessionId")
  const sessions = await listUserSessions(c.env.DB, prefix, userId)
  return c.json(
    sessions.map((session) => ({
      id: session.id,
      createdAt: new Date(session.createdAt * 1000).toISOString(),
      lastSeenAt: new Date(session.lastSeenAt * 1000).toISOString(),
      ip: session.ip,
      userAgent: session.userAgent,
      current: session.id === currentId
    }))
  )
})

meRoutes.delete("/sessions/:id", async (c) => {
  const sessionId = c.req.param("id")
  if (sessionId === c.get("sessionId")) {
    return c.json({ error: "Use logout to end current session" }, 400)
  }
  const prefix = getTablePrefix(c.env)
  const removed = await deleteSessionById(
    c.env.DB,
    prefix,
    sessionId,
    c.get("userId")
  )
  if (!removed) return c.json({ error: "Session not found" }, 404)
  return c.json({ success: true })
})

// ── 接口令牌与导入凭证（多行；`schema_v3` 起读写合表、导入按行） ────────────
//
// 一个令牌一行、按 id 操作：列表只回未吊销行，创建是追加（不再「重置即覆盖」），
// 改名 / 改范围 / 吊销都只作用于指定 id，非本人 / 不存在 / 已吊销一律 404。
// 明文只在创建响应里出现一次，库里只有 SHA-256（core/api-token.ts）。

/** 令牌类接口的 404：非本人、不存在、已吊销三种情况同一口径（不泄露存在性）。 */
const TOKEN_NOT_FOUND = { error: "Token not found" } as const
const IMPORT_TOKEN_NOT_FOUND = { error: "Import token not found" } as const

/** 范围相关的 400：形状非法、含不可见空间、设置类接口缺 `spaceIds`。 */
const INVALID_SPACE_SCOPE = {
  error: "Invalid space scope",
  code: "INVALID_SPACE_SCOPE"
} as const

/** 名称非法的 400：创建与改名共用一个错误体，改名的文案写明长度口径。 */
const INVALID_TOKEN_NAME = { error: "Invalid token name" } as const
const INVALID_TOKEN_NAME_EDIT = {
  error: "Token name must be 1-40 characters"
} as const

type JsonObjectResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response }

/**
 * 读一次请求体并归一成 JSON 对象：空体按 `{}` 处理（创建类接口容忍空体），
 * JSON 非法或不是对象（数组 / 标量）回 400「Invalid request body」。
 *
 * kind / name / spaceIds 都从这同一份对象里取，所以请求体只读一次——不能一个
 * 校验函数 reread `c.req.text()`、另一个再也读一遍。
 */
async function readJsonObject(c: Context<HonoEnv>): Promise<JsonObjectResult> {
  const raw = await c.req.text()
  if (raw.trim() === "") return { ok: true, body: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return {
      ok: false,
      response: c.json({ error: "Invalid request body" }, 400)
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: c.json({ error: "Invalid request body" }, 400)
    }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

type ScopeParseResult =
  | { ok: true; action: "keep" }
  | { ok: true; action: "set"; scope: TokenScope }
  | { ok: false; status: 400; payload: { error: string; code?: string } }

/**
 * 校验请求体里的 `spaceIds`：
 *
 * - 缺键：创建类接口（`required: false`）表示「不限范围」；设置类接口必填；
 * - `null` = 清除范围（不限制）；非空整数数组 = 设成该范围（去重后升序存储）；
 * - 空数组、非数组、非整数元素一律 400，不部分写入；
 * - 每个 id 必须是令牌主人**当前可见**的空间（有任一空间角色，或主人是站点管理员），
 *   任一不满足则整单 400、零写入。
 */
async function parseScopeRequest(
  c: Context<HonoEnv>,
  body: Record<string, unknown>,
  options: { required: boolean }
): Promise<ScopeParseResult> {
  const parsed = parseTokenScopeInput(body, options)
  if (!parsed.ok) {
    return { ok: false, status: 400, payload: INVALID_SPACE_SCOPE }
  }
  if (parsed.action === "keep") return parsed
  const prefix = getTablePrefix(c.env)
  const visible = await ownerVisibleSpaceIds(
    c.env.DB,
    prefix,
    c.get("userId"),
    c.get("role") === "admin"
  )
  if (!isScopeWithinSpaces(parsed.scope, visible)) {
    return { ok: false, status: 400, payload: INVALID_SPACE_SCOPE }
  }
  return parsed
}

/** 列表行与创建回执共用的令牌 DTO（时间字段原样取库里的 ISO 文本）。 */
function tokenSummary(row: ApiTokenRow, spaceIds: TokenScope) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    spaceIds,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at
  }
}

/** 本人的全部有效令牌，按创建时间升序（吊销行不出现）；范围一次查齐。 */
meRoutes.get("/tokens", async (c) => {
  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const rows = await listActiveTokens(c.env.DB, prefix, userId)
  const scopes = await listUserTokenScopes(c.env.DB, prefix, userId)
  return c.json({
    tokens: rows.map((row) => tokenSummary(row, scopes.get(row.id) ?? null))
  })
})

/**
 * 新建一枚接口令牌：`kind` 必填（建行后不可变更），`spaceIds` 缺省 / `null` = 不限
 * 范围；空数组与含不可见空间的 id 整单 400、一行不写。明文只在这条响应里出现一次。
 */
meRoutes.post("/tokens", async (c) => {
  const body = await readJsonObject(c)
  if (!body.ok) return body.response

  const kind = body.body.kind
  if (kind !== "read" && kind !== "write") {
    return c.json({ error: "kind must be read or write" }, 400)
  }
  const name = parseTokenName(body.body.name, kind)
  if (!name.ok) return c.json(INVALID_TOKEN_NAME, 400)

  const scope = await parseScopeRequest(c, body.body, { required: false })
  if (!scope.ok) return c.json(scope.payload, scope.status)
  // 创建是「新行」：缺省 / null 一律落成「不限制」，没有可继承的旧范围。
  const nextScope: TokenScope = scope.action === "set" ? scope.scope : null

  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const limit = await consumeCounter(c.env.DB, prefix, {
    action: kind === "read" ? "read_token" : "write_token",
    account: String(userId),
    windowSeconds: 300
  })
  if (limit.count > 10) {
    return c.json({ error: "Too many requests", code: "RATE_LIMITED" }, 429)
  }

  const issued = await issueApiToken(c.env.DB, prefix, userId, {
    kind,
    name: name.name,
    scope: nextScope
  })
  return c.json(
    {
      id: issued.id,
      name: name.name,
      kind,
      spaceIds: nextScope,
      token: issued.token
    },
    201
  )
})

/** 改名：空白与超限都 400（改名不是「恢复默认名」）；只有本人的未吊销行可改。 */
meRoutes.put("/tokens/:id/name", async (c) => {
  const body = await readJsonObject(c)
  if (!body.ok) return body.response
  const name = parseTokenNameUpdate(body.body.name)
  if (!name.ok) return c.json(INVALID_TOKEN_NAME_EDIT, 400)

  const tokenId = parseId(c.req.param("id"))
  if (tokenId === null) return c.json(TOKEN_NOT_FOUND, 404)
  const renamed = await renameToken(
    c.env.DB,
    getTablePrefix(c.env),
    c.get("userId"),
    tokenId,
    name.name
  )
  if (!renamed) return c.json(TOKEN_NOT_FOUND, 404)
  return c.json({ success: true })
})

/**
 * 只改空间范围、不换令牌：`spaceIds` 必填（`null` 清除 = 不限制）。
 * 已吊销的行不再可管理，与非本人 / 不存在同为 404。
 */
meRoutes.put("/tokens/:id/spaces", async (c) => {
  const body = await readJsonObject(c)
  if (!body.ok) return body.response
  const scope = await parseScopeRequest(c, body.body, { required: true })
  if (!scope.ok) return c.json(scope.payload, scope.status)
  if (scope.action !== "set") return c.json(INVALID_SPACE_SCOPE, 400)

  const tokenId = parseId(c.req.param("id"))
  if (tokenId === null) return c.json(TOKEN_NOT_FOUND, 404)
  const prefix = getTablePrefix(c.env)
  const row = await getTokenRowById(c.env.DB, prefix, c.get("userId"), tokenId)
  if (!row || row.revoked_at) return c.json(TOKEN_NOT_FOUND, 404)

  await setApiTokenScope(c.env.DB, prefix, tokenId, scope.scope)
  return c.json({ spaceIds: scope.scope })
})

/** 吊销：成功后该令牌立即 401；已吊销（或非本人）再来 404，范围行不删。 */
meRoutes.delete("/tokens/:id", async (c) => {
  const tokenId = parseId(c.req.param("id"))
  if (tokenId === null) return c.json(TOKEN_NOT_FOUND, 404)
  const revoked = await revokeTokenById(
    c.env.DB,
    getTablePrefix(c.env),
    c.get("userId"),
    tokenId
  )
  if (!revoked) return c.json(TOKEN_NOT_FOUND, 404)
  return c.json({ success: true })
})

// ── 浏览器插件凭证（多行、互不影响；没有空间范围） ──────────────────────

/** 本人的全部有效导入凭证，按创建时间升序；永不返回哈希或明文。 */
meRoutes.get("/import-tokens", async (c) => {
  const rows = await listActiveImportTokens(
    c.env.DB,
    getTablePrefix(c.env),
    c.get("userId")
  )
  return c.json({
    tokens: rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at
    }))
  })
})

/** 新建一枚导入凭证：`name` 缺省 / 空白用默认名「浏览器插件」，明文只此一次。 */
meRoutes.post("/import-tokens", async (c) => {
  const body = await readJsonObject(c)
  if (!body.ok) return body.response
  const name = parseImportTokenName(body.body.name)
  if (!name.ok) return c.json(INVALID_TOKEN_NAME, 400)

  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const limit = await consumeCounter(c.env.DB, prefix, {
    action: "import_token",
    account: String(userId),
    windowSeconds: 300
  })
  if (limit.count > 10) {
    return c.json({ error: "Too many requests", code: "RATE_LIMITED" }, 429)
  }

  const issued = await issueImportToken(c.env.DB, prefix, userId, {
    name: name.name
  })
  return c.json({ id: issued.id, name: name.name, token: issued.token }, 201)
})

/** 吊销单枚导入凭证：只断这一枚，其它凭证继续可用；非本人 / 已吊销 404。 */
meRoutes.delete("/import-tokens/:id", async (c) => {
  const tokenId = parseId(c.req.param("id"))
  if (tokenId === null) return c.json(IMPORT_TOKEN_NOT_FOUND, 404)
  const revoked = await revokeImportTokenById(
    c.env.DB,
    getTablePrefix(c.env),
    c.get("userId"),
    tokenId
  )
  if (!revoked) return c.json(IMPORT_TOKEN_NOT_FOUND, 404)
  return c.json({ success: true })
})

// ── Agent 账号管理与令牌代管（Task #75） ──────────────────────────────
//
// 挂会话 Cookie，严格限定 owner 本人：
// - GET /api/me/agents：名下 agent 账号列表（id, username, avatarUrl, isActive, createdAt）
// - POST /api/me/agents：创建 {username}，返回新账号
// - PATCH /api/me/agents/:id：启停 {isActive}
// - DELETE /api/me/agents/:id：彻底删除 agent 账号（走与 admin 一致的彻底删除口径）
// - POST /api/me/agents/:id/avatar：为名下 agent 上传/更换头像（复用真人头像管线，规格 §1）
// - DELETE /api/me/agents/:id/avatar：删除名下 agent 的头像（规格 §1）
// - GET /api/me/agents/:id/tokens：代管查询其全部有效令牌
// - POST /api/me/agents/:id/tokens：代管为其签发令牌（复用 issueApiToken 与空间范围校验，选 kind 与 spaceIds）
// - DELETE /api/me/agents/:id/tokens/:tokenId：代管吊销单枚令牌
//
// 空间授权（Task #100）：
// - GET /api/me/agents/:id/spaces：列出 owner 有成员管理权的空间，附该 agent 现行角色（未加入为 null）
// - PUT /api/me/agents/:id/spaces：批量加入/改角色（{spaceIds, role?}），结果逐项回报
// - DELETE /api/me/agents/:id/spaces/:spaceId：单个移出空间
//
// 越权与隔离边界：
// 非 owner（访问他人 agent、目标不存在、或目标不是 agent）一律返回 404，不泄露存在性。
// 站点管理员亦不可跨账号代签/代管他人名下 agent。

const AGENT_NOT_FOUND = { error: "Agent not found" } as const
const USER_NOT_ELIGIBLE = {
  error: "User cannot join a space",
  code: "USER_NOT_ELIGIBLE"
} as const
const SPACE_NOT_FOUND = {
  error: "Space not found",
  code: "SPACE_NOT_FOUND"
} as const

function agentDto(row: UserRow) {
  return {
    id: row.id,
    username: row.username ?? "",
    avatarUrl: row.avatar_key ? `/api/files/${row.avatar_key}` : null,
    isActive: row.is_active === 1,
    createdAt: row.created_at
  }
}

/** 本人名下的全部 Agent 账号，按创建时间升序。 */
meRoutes.get("/agents", async (c) => {
  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const rows = await listAgentsByOwner(c.env.DB, prefix, userId)
  return c.json(rows.map(agentDto))
})

/** 创建 Agent 账号：`username` 必填（1–40 字符、去控制字符），返回新账号 DTO。 */
meRoutes.post("/agents", async (c) => {
  const body = await readJsonObject(c)
  if (!body.ok) return body.response

  const normalized = normalizeUsername(body.body.username)
  if (!normalized) {
    return c.json({ error: "Invalid username", code: "INVALID_USERNAME" }, 400)
  }

  const prefix = getTablePrefix(c.env)
  const ownerId = c.get("userId")
  if (await usernameTaken(c.env.DB, prefix, normalized)) {
    return c.json(
      { error: "Username already taken", code: "USERNAME_TAKEN" },
      409
    )
  }

  try {
    const agentId = await createAgentUser(c.env.DB, prefix, {
      owner_user_id: ownerId,
      username: normalized
    })
    const agent = await findUserById(c.env.DB, prefix, agentId)
    if (!agent) return c.json(AGENT_NOT_FOUND, 404)
    return c.json(agentDto(agent), 201)
  } catch {
    return c.json({ error: "Failed to create agent" }, 500)
  }
})

/** 启停 Agent 账号：`isActive` 必须为布尔值。先判 owner 归属（非 owner 一律 404），再判 body。 */
meRoutes.patch("/agents/:id", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const agent = await findAgentByOwner(
    c.env.DB,
    prefix,
    c.get("userId"),
    agentId
  )
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const body = await readJsonObject(c)
  if (!body.ok) return body.response

  if (typeof body.body.isActive !== "boolean") {
    return c.json({ error: "isActive must be a boolean" }, 400)
  }

  const nextActive = body.body.isActive ? 1 : 0
  await updateUser(c.env.DB, prefix, agent.id, {
    is_active: nextActive
  })

  return c.json(agentDto({ ...agent, is_active: nextActive }))
})

/** 删除 Agent 账号：彻底清理会话、Passkey、TOTP、验证码、空间成员关系与用户行。 */
meRoutes.delete("/agents/:id", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const agent = await findAgentByOwner(
    c.env.DB,
    prefix,
    c.get("userId"),
    agentId
  )
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  await deleteUserSessions(c.env.DB, prefix, agent.id)
  await deleteUserPasskeys(c.env.DB, prefix, agent.id)
  await deleteTotp(c.env.DB, prefix, agent.id)
  await deleteUserEmailCodes(c.env.DB, prefix, agent.id)
  await deleteUserOAuthRecords(c.env.DB, prefix, agent.id)
  await deleteSpaceMembershipsForUser(c.env.DB, prefix, agent.id)
  await deleteUser(c.env.DB, prefix, agent.id)

  return c.json({ success: true })
})

/**
 * 为名下 Agent 上传/更换头像（规格 §1）：复用真人头像上传管线（同一格式/大小/裁剪
 * 校验、落 avatars/、旧图 best-effort 删除），写该 agent 的 `users.avatar_key`。
 * 响应为该 agent 的 DTO（含最新 avatarUrl），前端一次拿到新头像地址。
 */
meRoutes.post("/agents/:id/avatar", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const agent = await findAgentByOwner(
    c.env.DB,
    prefix,
    c.get("userId"),
    agentId
  )
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const stored = await storeImageUpload(c, agent.id, "avatars")
  if (!stored.ok) return stored.response

  await updateUser(c.env.DB, prefix, agent.id, { avatar_key: stored.image.key })
  await deleteReplacedAvatar(c, agent.avatar_key, stored.image.key)

  const updated = (await findUserById(c.env.DB, prefix, agent.id)) ?? agent
  return c.json(agentDto(updated))
})

/** 删除名下 Agent 的头像（规格 §1）：清空 avatar_key 并 best-effort 删旧图。 */
meRoutes.delete("/agents/:id/avatar", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const agent = await findAgentByOwner(
    c.env.DB,
    prefix,
    c.get("userId"),
    agentId
  )
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  await updateUser(c.env.DB, prefix, agent.id, { avatar_key: "" })
  await deleteReplacedAvatar(c, agent.avatar_key, null)

  const updated = (await findUserById(c.env.DB, prefix, agent.id)) ?? agent
  return c.json(agentDto(updated))
})

/** 代管查询 Agent 名下的全部有效令牌，按创建时间升序。 */
meRoutes.get("/agents/:id/tokens", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const agent = await findAgentByOwner(
    c.env.DB,
    prefix,
    c.get("userId"),
    agentId
  )
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const rows = await listActiveTokens(c.env.DB, prefix, agent.id)
  const scopes = await listUserTokenScopes(c.env.DB, prefix, agent.id)
  return c.json({
    tokens: rows.map((row) => tokenSummary(row, scopes.get(row.id) ?? null))
  })
})

/**
 * 代管为 Agent 签发接口令牌：
 * - 只有 owner 本人可签发（管理员亦不可代管他人名下 agent）；
 * - kind 必填（read 或 write），name 可选（缺省用默认名）；
 * - spaceIds 校验口径：必须在 owner 当前可见空间范围内（防止越权代签 owner 不可见的空间）；
 * - 生效模型：端到端读写生效范围遵循「Agent 自身空间成员 ∩ 令牌 scope」，即 Agent
 *   必须先被添加为对应空间的成员（并拥有对应角色），该令牌在对应空间的操作才会生效；
 *   若 Agent 尚未加入该空间，即使 scope 包含该空间，读接口亦不可见（返回空）、写接口亦报 404；
 * - 令牌所属用户为该 Agent，明文只在此响应出现一次。
 */
meRoutes.post("/agents/:id/tokens", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const ownerId = c.get("userId")
  const agent = await findAgentByOwner(c.env.DB, prefix, ownerId, agentId)
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const body = await readJsonObject(c)
  if (!body.ok) return body.response

  const kind = body.body.kind
  if (kind !== "read" && kind !== "write") {
    return c.json({ error: "kind must be read or write" }, 400)
  }
  const name = parseTokenName(body.body.name, kind)
  if (!name.ok) return c.json(INVALID_TOKEN_NAME, 400)

  const scope = await parseScopeRequest(c, body.body, { required: false })
  if (!scope.ok) return c.json(scope.payload, scope.status)
  const nextScope: TokenScope = scope.action === "set" ? scope.scope : null

  const limit = await consumeCounter(c.env.DB, prefix, {
    action: kind === "read" ? "read_token" : "write_token",
    account: String(ownerId),
    windowSeconds: 300
  })
  if (limit.count > 10) {
    return c.json({ error: "Too many requests", code: "RATE_LIMITED" }, 429)
  }

  const issued = await issueApiToken(c.env.DB, prefix, agent.id, {
    kind,
    name: name.name,
    scope: nextScope
  })
  return c.json(
    {
      id: issued.id,
      name: name.name,
      kind,
      spaceIds: nextScope,
      token: issued.token
    },
    201
  )
})

/** 代管吊销 Agent 名下单枚接口令牌。 */
meRoutes.delete("/agents/:id/tokens/:tokenId", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const agent = await findAgentByOwner(
    c.env.DB,
    prefix,
    c.get("userId"),
    agentId
  )
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const tokenId = parseId(c.req.param("tokenId"))
  if (tokenId === null) return c.json(TOKEN_NOT_FOUND, 404)

  const revoked = await revokeTokenById(c.env.DB, prefix, agent.id, tokenId)
  if (!revoked) return c.json(TOKEN_NOT_FOUND, 404)
  return c.json({ success: true })
})

// ── Agent 空间授权（Task #100） ─────────────────────────────────────
//
// owner 只能操作自己有成员管理权（空间 admin 或站点管理员）的空间；非 owner
// 的 agent 一律 404。批量写入一次提交、逐项回报，越权 / 不存在 / 最后一名 admin
// 逐项点名失败，不静默吞。

/** 批量空间写入的逐项结果：成功带落定角色，失败点名原因。 */
type SpaceWriteResult =
  | { spaceId: number; ok: true; role: SpaceRole }
  | { spaceId: number; ok: false; error: string; code: string }

/** owner 有成员管理权的空间：站点管理员看全部，其余只看自己是 admin 的空间。 */
async function listOwnerManagedSpaces(
  db: D1Database,
  prefix: string,
  userId: number,
  siteAdmin: boolean
): Promise<SpaceWithRoleRow[]> {
  if (siteAdmin) {
    const spaces = await listAllSpaces(db, prefix)
    return spaces.map((space) => ({ ...space, role: "admin" as SpaceRole }))
  }
  const spaces = await listSpacesForUser(db, prefix, userId)
  return spaces.filter((space) => isSpaceManager(space.role))
}

/** 列出 owner 有成员管理权的空间，附该 agent 现行角色（未加入为 null）。 */
meRoutes.get("/agents/:id/spaces", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const ownerId = c.get("userId")
  const agent = await findAgentByOwner(c.env.DB, prefix, ownerId, agentId)
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const managed = await listOwnerManagedSpaces(
    c.env.DB,
    prefix,
    ownerId,
    c.get("role") === "admin"
  )
  const agentSpaces = await listSpacesForUser(c.env.DB, prefix, agent.id)
  const roleBySpace = new Map(
    agentSpaces.map((space) => [space.id, space.role])
  )

  return c.json(
    managed.map((space) => ({
      spaceId: space.id,
      slug: space.slug,
      name: space.name,
      role: roleBySpace.get(space.id) ?? null
    }))
  )
})

/**
 * 批量加入/改角色：
 * - `spaceIds` 必填、非空正整数数组（去重升序）；
 * - `role` 可选，默认 `editor`（普通成员档），限 admin/editor/viewer；
 * - 每个空间独立解析权限与成员关系，逐项回报，部分失败点名失败空间与原因；
 * - 把最后一名 admin 降级时该项回 LAST_SPACE_ADMIN，不动其它空间。
 */
meRoutes.put("/agents/:id/spaces", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const ownerId = c.get("userId")
  const agent = await findAgentByOwner(c.env.DB, prefix, ownerId, agentId)
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)
  if (!agent.is_active || agent.approval_status !== "approved") {
    return c.json(USER_NOT_ELIGIBLE, 409)
  }

  const body = await readJsonObject(c)
  if (!body.ok) return body.response

  const parsed = parseTokenScopeInput(body.body, { required: true })
  if (!parsed.ok || parsed.action !== "set" || parsed.scope === null) {
    return c.json(INVALID_SPACE_SCOPE, 400)
  }
  const spaceIds = parsed.scope

  const role = body.body.role === undefined ? "editor" : body.body.role
  if (!isSpaceRole(role)) {
    return c.json(
      { error: "role must be admin, editor or viewer", code: "INVALID_ROLE" },
      400
    )
  }

  const siteAdmin = c.get("role") === "admin"
  const now = new Date().toISOString()
  const results: SpaceWriteResult[] = []

  for (const spaceId of spaceIds) {
    const access = await resolveSpaceAccess(
      c.env.DB,
      prefix,
      spaceId,
      ownerId,
      siteAdmin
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

    const member = await findSpaceMember(c.env.DB, prefix, spaceId, agent.id)
    if (!member) {
      await insertSpaceMember(c.env.DB, prefix, {
        space_id: spaceId,
        user_id: agent.id,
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

    await updateSpaceMemberRole(c.env.DB, prefix, spaceId, agent.id, role)
    results.push({ spaceId, ok: true, role })
  }

  return c.json({ results })
})

/** 单个移出空间：owner 有成员管理权才可操作；移出最后一名 admin 409。 */
meRoutes.delete("/agents/:id/spaces/:spaceId", async (c) => {
  const agentId = parseId(c.req.param("id"))
  if (agentId === null) return c.json(AGENT_NOT_FOUND, 404)

  const prefix = getTablePrefix(c.env)
  const ownerId = c.get("userId")
  const agent = await findAgentByOwner(c.env.DB, prefix, ownerId, agentId)
  if (!agent) return c.json(AGENT_NOT_FOUND, 404)

  const spaceId = parseId(c.req.param("spaceId"))
  if (spaceId === null) return c.json(SPACE_NOT_FOUND, 404)

  const access = await resolveSpaceAccess(
    c.env.DB,
    prefix,
    spaceId,
    ownerId,
    c.get("role") === "admin"
  )
  if (!access) return c.json(SPACE_NOT_FOUND, 404)
  if (!isSpaceManager(access.role)) return c.json({ error: "Forbidden" }, 403)

  const member = await findSpaceMember(c.env.DB, prefix, spaceId, agent.id)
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

  await deleteSpaceMember(c.env.DB, prefix, spaceId, agent.id)
  return c.json({ success: true })
})

// ── MCP 授权管理（规格 §4.4）──────────────────────────────────────────────────

meRoutes.get("/mcp-grants", async (c) => {
  const prefix = getTablePrefix(c.env)
  const nowSec = Math.floor(Date.now() / 1000)
  const grants = await listOwnerOAuthGrants(
    c.env.DB,
    prefix,
    c.get("userId"),
    nowSec
  )
  return c.json({
    grants: grants.map((g) => ({
      id: g.familyId,
      clientId: g.clientId,
      clientName: g.clientName,
      identityUserId: g.identityUserId,
      identityUsername: g.identityUsername,
      identityKind: g.identityKind,
      identityActive: g.identityActive,
      accessLevel: g.scope.split(/\s+/).includes("ciki:write")
        ? "write"
        : "read",
      scope: g.scope,
      createdAt: g.createdAt,
      lastUsedAt: g.lastUsedAt
    }))
  })
})

meRoutes.delete("/mcp-grants/:id", async (c) => {
  const familyId = c.req.param("id").trim()
  if (!familyId) {
    return c.json({ error: "Grant not found", code: "GRANT_NOT_FOUND" }, 404)
  }
  const prefix = getTablePrefix(c.env)
  const revoked = await revokeOAuthTokenFamily(
    c.env.DB,
    prefix,
    familyId,
    new Date().toISOString(),
    c.get("userId")
  )
  if (revoked === 0) {
    return c.json({ error: "Grant not found", code: "GRANT_NOT_FOUND" }, 404)
  }
  return c.json({ success: true })
})
