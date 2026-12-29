/**
 * OAuth 2.1 + MCP 数据访问层（规格 §4.5 / §5 / §9）。
 *
 * 所有令牌与授权码在库中只存 SHA-256 哈希；本文件只管 SQL 事实与原子状态变更，
 * 协议校验、PKCE 验证与安全策略在 core/oauth.ts 中执行。
 */
import {
  oauthAuthCodesTable,
  oauthClientsTable,
  oauthMcpAuditTable,
  oauthTokensTable,
  usersTable
} from "../../lib/tables"

export type OAuthTokenKind = "access" | "refresh"
export type OAuthAuthMethod =
  | "none"
  | "client_secret_basic"
  | "client_secret_post"

export interface OAuthClientRow {
  client_id: string
  client_secret_hash: string | null
  client_name: string
  redirect_uris: string
  grant_types: string
  response_types: string
  token_endpoint_auth_method: OAuthAuthMethod
  scope: string
  created_at: string
}

export interface OAuthAuthCodeRow {
  code_hash: string
  client_id: string
  owner_user_id: number
  identity_user_id: number
  scope: string
  redirect_uri: string
  code_challenge: string
  resource: string | null
  expires_at: number
  used_at: number | null
  created_at: string
}

export interface OAuthTokenRow {
  id: number
  token_hash: string
  kind: OAuthTokenKind
  family_id: string
  client_id: string
  owner_user_id: number
  identity_user_id: number
  scope: string
  expires_at: number
  revoked_at: string | null
  last_used_at: string | null
  created_at: string
}

export interface OAuthActiveTokenIdentity {
  tokenId: number
  kind: OAuthTokenKind
  familyId: string
  clientId: string
  clientName: string
  ownerUserId: number
  identityUserId: number
  identityUsername: string
  identityRole: string
  identityKind: "human" | "agent"
  scope: string
  expiresAt: number
}

export interface OAuthGrantSummary {
  familyId: string
  clientId: string
  clientName: string
  identityUserId: number
  identityUsername: string
  identityKind: "human" | "agent"
  identityActive: boolean
  scope: string
  createdAt: string
  lastUsedAt: string | null
}

// ── Clients ──────────────────────────────────────────────────────────────────

export async function insertOAuthClient(
  db: D1Database,
  prefix: string,
  row: OAuthClientRow
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO ${oauthClientsTable(prefix)}
        (client_id, client_secret_hash, client_name, redirect_uris, grant_types,
         response_types, token_endpoint_auth_method, scope, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      row.client_id,
      row.client_secret_hash,
      row.client_name,
      row.redirect_uris,
      row.grant_types,
      row.response_types,
      row.token_endpoint_auth_method,
      row.scope,
      row.created_at
    )
    .run()
}

export async function findOAuthClient(
  db: D1Database,
  prefix: string,
  clientId: string
): Promise<OAuthClientRow | null> {
  const row = await db
    .prepare(`SELECT * FROM ${oauthClientsTable(prefix)} WHERE client_id = ?`)
    .bind(clientId)
    .first<OAuthClientRow>()
  return row ?? null
}

/** 惰性清理超过 maxAgeDays 且从未被授权过的匿名注册客户端（规格 §4.1）。 */
export async function pruneUnusedOAuthClients(
  db: D1Database,
  prefix: string,
  cutoffIso: string
): Promise<number> {
  const clients = oauthClientsTable(prefix)
  const codes = oauthAuthCodesTable(prefix)
  const tokens = oauthTokensTable(prefix)
  const res = await db
    .prepare(
      `DELETE FROM ${clients}
        WHERE created_at < ?
          AND NOT EXISTS (SELECT 1 FROM ${codes} c WHERE c.client_id = ${clients}.client_id)
          AND NOT EXISTS (SELECT 1 FROM ${tokens} t WHERE t.client_id = ${clients}.client_id)`
    )
    .bind(cutoffIso)
    .run()
  return res.meta.changes ?? 0
}

// ── Authorization Codes ──────────────────────────────────────────────────────

export async function insertOAuthAuthCode(
  db: D1Database,
  prefix: string,
  row: Omit<OAuthAuthCodeRow, "used_at">
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO ${oauthAuthCodesTable(prefix)}
        (code_hash, client_id, owner_user_id, identity_user_id, scope,
         redirect_uri, code_challenge, resource, expires_at, used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(
      row.code_hash,
      row.client_id,
      row.owner_user_id,
      row.identity_user_id,
      row.scope,
      row.redirect_uri,
      row.code_challenge,
      row.resource,
      row.expires_at,
      row.created_at
    )
    .run()
}

/**
 * 原子消费一次性授权码（规格 §4.3：用后即删，防并发重放）。
 * 先按 hash 读行，再以 `DELETE ... WHERE code_hash = ?` 竞争消费；仅当删掉 1 行时返回原行。
 */
export async function consumeOAuthAuthCode(
  db: D1Database,
  prefix: string,
  codeHash: string
): Promise<OAuthAuthCodeRow | null> {
  const table = oauthAuthCodesTable(prefix)
  const row = await db
    .prepare(`SELECT * FROM ${table} WHERE code_hash = ?`)
    .bind(codeHash)
    .first<OAuthAuthCodeRow>()
  if (!row) return null
  const del = await db
    .prepare(`DELETE FROM ${table} WHERE code_hash = ?`)
    .bind(codeHash)
    .run()
  if ((del.meta.changes ?? 0) !== 1) return null
  return row
}

/** 清理已过期的授权码。 */
export async function pruneExpiredOAuthAuthCodes(
  db: D1Database,
  prefix: string,
  nowSec: number
): Promise<void> {
  await db
    .prepare(`DELETE FROM ${oauthAuthCodesTable(prefix)} WHERE expires_at <= ?`)
    .bind(nowSec)
    .run()
}

// ── Tokens ───────────────────────────────────────────────────────────────────

export async function insertOAuthAccessToken(
  db: D1Database,
  prefix: string,
  access: Omit<OAuthTokenRow, "id" | "revoked_at" | "last_used_at">
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO ${oauthTokensTable(prefix)}
        (token_hash, kind, family_id, client_id, owner_user_id, identity_user_id,
         scope, expires_at, revoked_at, last_used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
    )
    .bind(
      access.token_hash,
      access.kind,
      access.family_id,
      access.client_id,
      access.owner_user_id,
      access.identity_user_id,
      access.scope,
      access.expires_at,
      access.created_at
    )
    .run()
}

export async function insertOAuthTokenPair(
  db: D1Database,
  prefix: string,
  access: Omit<OAuthTokenRow, "id" | "revoked_at" | "last_used_at">,
  refresh: Omit<OAuthTokenRow, "id" | "revoked_at" | "last_used_at">
): Promise<void> {
  const table = oauthTokensTable(prefix)
  const sql = `INSERT INTO ${table}
    (token_hash, kind, family_id, client_id, owner_user_id, identity_user_id,
     scope, expires_at, revoked_at, last_used_at, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
  await db.batch([
    db
      .prepare(sql)
      .bind(
        access.token_hash,
        access.kind,
        access.family_id,
        access.client_id,
        access.owner_user_id,
        access.identity_user_id,
        access.scope,
        access.expires_at,
        access.created_at
      ),
    db
      .prepare(sql)
      .bind(
        refresh.token_hash,
        refresh.kind,
        refresh.family_id,
        refresh.client_id,
        refresh.owner_user_id,
        refresh.identity_user_id,
        refresh.scope,
        refresh.expires_at,
        refresh.created_at
      )
  ])
}

/**
 * 按哈希查令牌（含已吊销/过期行，用于 refresh 重放检测与 RFC 7009 吊销）。
 */
export async function findOAuthTokenByHash(
  db: D1Database,
  prefix: string,
  tokenHash: string
): Promise<OAuthTokenRow | null> {
  const row = await db
    .prepare(`SELECT * FROM ${oauthTokensTable(prefix)} WHERE token_hash = ?`)
    .bind(tokenHash)
    .first<OAuthTokenRow>()
  return row ?? null
}

/**
 * 校验有效的 access / refresh 令牌并联动校验 owner 与操作身份账号状态（规格 §4.3 / §4.4）：
 * - 令牌未吊销且未过期；
 * - 操作身份账号有效、已激活、已批准；
 * - owner 账号有效、已激活、已批准且为人类；若操作身份是 agent，其 owner_user_id 必须仍等于 owner。
 */
export async function findActiveOAuthToken(
  db: D1Database,
  prefix: string,
  tokenHash: string,
  kind: OAuthTokenKind,
  nowSec: number
): Promise<OAuthActiveTokenIdentity | null> {
  const row = await db
    .prepare(
      `SELECT t.id AS tokenId,
              t.kind AS kind,
              t.family_id AS familyId,
              t.client_id AS clientId,
              COALESCE(c.client_name, t.client_id) AS clientName,
              t.owner_user_id AS ownerUserId,
              t.identity_user_id AS identityUserId,
              t.scope AS scope,
              t.expires_at AS expiresAt,
              u.username AS identityUsername,
              u.role AS identityRole,
              u.kind AS identityKind,
              u.is_active AS identityActive,
              u.approval_status AS identityApproval,
              u.owner_user_id AS identityOwnerId,
              o.is_active AS ownerActive,
              o.approval_status AS ownerApproval,
              o.kind AS ownerKind
         FROM ${oauthTokensTable(prefix)} t
         JOIN ${usersTable(prefix)} u ON u.id = t.identity_user_id
         JOIN ${usersTable(prefix)} o ON o.id = t.owner_user_id
         LEFT JOIN ${oauthClientsTable(prefix)} c ON c.client_id = t.client_id
        WHERE t.token_hash = ?
          AND t.kind = ?
          AND t.revoked_at IS NULL
          AND t.expires_at > ?`
    )
    .bind(tokenHash, kind, nowSec)
    .first<{
      tokenId: number
      kind: OAuthTokenKind
      familyId: string
      clientId: string
      clientName: string
      ownerUserId: number
      identityUserId: number
      scope: string
      expiresAt: number
      identityUsername: string
      identityRole: string
      identityKind: "human" | "agent"
      identityActive: number
      identityApproval: string
      identityOwnerId: number | null
      ownerActive: number
      ownerApproval: string
      ownerKind: "human" | "agent"
    }>()

  if (!row) return null
  if (!row.identityActive || row.identityApproval !== "approved") return null
  if (
    !row.ownerActive ||
    row.ownerApproval !== "approved" ||
    row.ownerKind !== "human"
  ) {
    return null
  }
  if (row.identityKind === "agent" && row.identityOwnerId !== row.ownerUserId) {
    return null
  }
  return {
    tokenId: row.tokenId,
    kind: row.kind,
    familyId: row.familyId,
    clientId: row.clientId,
    clientName: row.clientName,
    ownerUserId: row.ownerUserId,
    identityUserId: row.identityUserId,
    identityUsername: row.identityUsername,
    identityRole: row.identityRole,
    identityKind: row.identityKind,
    scope: row.scope,
    expiresAt: row.expiresAt
  }
}

/** 原子吊销单枚令牌（用于 refresh 轮换竞争保护：返回是否成功标记为本次首次吊销）。 */
export async function revokeOAuthTokenById(
  db: D1Database,
  prefix: string,
  tokenId: number,
  nowIso: string
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE ${oauthTokensTable(prefix)}
          SET revoked_at = ?
        WHERE id = ? AND revoked_at IS NULL`
    )
    .bind(nowIso, tokenId)
    .run()
  return (res.meta.changes ?? 0) > 0
}

/** 吊销整个 token 家族（refresh 重放检测 / 吊销 refresh / 设置页吊销授权）。 */
export async function revokeOAuthTokenFamily(
  db: D1Database,
  prefix: string,
  familyId: string,
  nowIso: string,
  ownerUserId?: number
): Promise<number> {
  const sql =
    ownerUserId !== undefined
      ? `UPDATE ${oauthTokensTable(prefix)}
            SET revoked_at = ?
          WHERE family_id = ? AND owner_user_id = ? AND revoked_at IS NULL`
      : `UPDATE ${oauthTokensTable(prefix)}
            SET revoked_at = ?
          WHERE family_id = ? AND revoked_at IS NULL`
  const stmt =
    ownerUserId !== undefined
      ? db.prepare(sql).bind(nowIso, familyId, ownerUserId)
      : db.prepare(sql).bind(nowIso, familyId)
  const res = await stmt.run()
  return res.meta.changes ?? 0
}

export async function touchOAuthToken(
  db: D1Database,
  prefix: string,
  tokenId: number,
  nowIso: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE ${oauthTokensTable(prefix)} SET last_used_at = ? WHERE id = ?`
    )
    .bind(nowIso, tokenId)
    .run()
}

/**
 * 某 owner 名下全部未吊销且未过期的 MCP 授权（按家族严格聚合为一行，供设置页展示与吊销）：
 * - 即使 bot 已被停用仍保留展示并标记 `identityActive=false`，方便 owner 主动清理/吊销；
 * - 同一家族在 refresh 收窄 scope 后仍只显示一行，展示该家族当前有效令牌中的最高权限。
 */
export async function listOwnerOAuthGrants(
  db: D1Database,
  prefix: string,
  ownerUserId: number,
  nowSec: number
): Promise<OAuthGrantSummary[]> {
  const rows = await db
    .prepare(
      `SELECT t.family_id AS familyId,
              t.client_id AS clientId,
              COALESCE(c.client_name, t.client_id) AS clientName,
              t.identity_user_id AS identityUserId,
              u.username AS identityUsername,
              u.kind AS identityKind,
              CASE WHEN u.is_active = 1 AND u.approval_status = 'approved' THEN 1 ELSE 0 END AS identityActive,
              CASE WHEN MAX(CASE WHEN t.scope LIKE '%ciki:write%' THEN 1 ELSE 0 END) = 1
                   THEN 'ciki:write' ELSE 'ciki:read' END AS scope,
              MIN(t.created_at) AS createdAt,
              MAX(t.last_used_at) AS lastUsedAt
         FROM ${oauthTokensTable(prefix)} t
         JOIN ${usersTable(prefix)} u ON u.id = t.identity_user_id
         LEFT JOIN ${oauthClientsTable(prefix)} c ON c.client_id = t.client_id
        WHERE t.owner_user_id = ?
          AND t.revoked_at IS NULL
          AND t.expires_at > ?
        GROUP BY t.family_id, t.client_id, c.client_name,
                 t.identity_user_id, u.username, u.kind, u.is_active, u.approval_status
        ORDER BY MIN(t.created_at) DESC`
    )
    .bind(ownerUserId, nowSec)
    .all<
      Omit<OAuthGrantSummary, "identityActive"> & { identityActive: number }
    >()
  return rows.results.map((r) => ({
    ...r,
    identityActive: r.identityActive === 1
  }))
}

/** 删除某用户（owner 或 agent）名下的全部 OAuth 授权码与令牌（账号彻底删除级联，规格 §4.4）。 */
export async function deleteUserOAuthRecords(
  db: D1Database,
  prefix: string,
  userId: number
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `DELETE FROM ${oauthAuthCodesTable(prefix)}
          WHERE owner_user_id = ? OR identity_user_id = ?`
      )
      .bind(userId, userId),
    db
      .prepare(
        `DELETE FROM ${oauthTokensTable(prefix)}
          WHERE owner_user_id = ? OR identity_user_id = ?`
      )
      .bind(userId, userId)
  ])
}

// ── Audit & `via 客户端名` ────────────────────────────────────────────────────

export interface NewMcpAuditRecord {
  ownerUserId: number
  identityUserId: number
  clientId: string
  clientName: string
  toolName: string
  pageId?: number | null
  revisionId?: number | null
  commentId?: number | null
  createdAt: string
}

export async function insertMcpAuditRecord(
  db: D1Database,
  prefix: string,
  record: NewMcpAuditRecord
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO ${oauthMcpAuditTable(prefix)}
        (owner_user_id, identity_user_id, client_id, client_name,
         tool_name, page_id, revision_id, comment_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      record.ownerUserId,
      record.identityUserId,
      record.clientId,
      record.clientName,
      record.toolName,
      record.pageId ?? null,
      record.revisionId ?? null,
      record.commentId ?? null,
      record.createdAt
    )
    .run()
}

const AUDIT_LOOKUP_BATCH = 50

/** 按版本 id 列表批量反查 MCP 客户端名（供版本历史展示「bot名 via 客户端名」）。 */
export async function findAuditClientsByRevisionIds(
  db: D1Database,
  prefix: string,
  revisionIds: number[]
): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (revisionIds.length === 0) return result
  for (let i = 0; i < revisionIds.length; i += AUDIT_LOOKUP_BATCH) {
    const chunk = revisionIds.slice(i, i + AUDIT_LOOKUP_BATCH)
    const placeholders = chunk.map(() => "?").join(", ")
    const rows = await db
      .prepare(
        `SELECT revision_id AS revisionId, client_name AS clientName
           FROM ${oauthMcpAuditTable(prefix)}
          WHERE revision_id IN (${placeholders})`
      )
      .bind(...chunk)
      .all<{ revisionId: number; clientName: string }>()
    for (const row of rows.results) {
      result.set(row.revisionId, row.clientName)
    }
  }
  return result
}

/** 按评论 id 列表批量反查 MCP 客户端名（供评论列表展示「bot名 via 客户端名」）。 */
export async function findAuditClientsByCommentIds(
  db: D1Database,
  prefix: string,
  commentIds: number[]
): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (commentIds.length === 0) return result
  for (let i = 0; i < commentIds.length; i += AUDIT_LOOKUP_BATCH) {
    const chunk = commentIds.slice(i, i + AUDIT_LOOKUP_BATCH)
    const placeholders = chunk.map(() => "?").join(", ")
    const rows = await db
      .prepare(
        `SELECT comment_id AS commentId, client_name AS clientName
           FROM ${oauthMcpAuditTable(prefix)}
          WHERE comment_id IN (${placeholders})`
      )
      .bind(...chunk)
      .all<{ commentId: number; clientName: string }>()
    for (const row of rows.results) {
      result.set(row.commentId, row.clientName)
    }
  }
  return result
}
