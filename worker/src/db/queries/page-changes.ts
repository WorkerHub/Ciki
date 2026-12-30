/**
 * 页面变更事件表（`page_changes`，R15 变更通知）：
 *
 * - 记录全站页面变更：`created` / `updated` / `moved` / `deleted` / `restored`；
 * - 主键 `id` 为单调自增整数，配合 `created_at` 构成严格全序 `(created_at, id)`，
 *   确保同一毫秒内的多条事件经 `next_cursor` 翻页不重不漏；
 * - 保留期 30 天（`PAGE_CHANGES_RETENTION_DAYS`）：查询 `since` 早于保留窗口起点时
 *   返回明确错误码 `RETENTION_EXCEEDED`；过期行由定时清理任务回收。
 */
import {
  pageChangesTable,
  revisionsTable,
  spaceMembersTable,
  tokenSpaceScopesTable,
  usersTable
} from "../../lib/tables"
import type { TokenScope } from "../../core/token-scope"

export const PAGE_CHANGES_RETENTION_DAYS = 30
const RETENTION_MS = PAGE_CHANGES_RETENTION_DAYS * 24 * 60 * 60 * 1000

export type PageChangeEventType =
  | "created"
  | "updated"
  | "moved"
  | "deleted"
  | "restored"

export interface PageChangeEventRow {
  id: number
  page_id: number
  space_id: number
  event_type: PageChangeEventType
  version_no: number | null
  actor_id: number
  actor_name: string | null
  actor_kind: string | null
  via_client_name: string | null
  created_at: string
}

export interface InsertPageChangeOptions {
  pageId: number
  spaceId: number
  eventType: PageChangeEventType
  /**
   * 版本号：传正整数时直接写入；传 `null` 或省略时用 SQL 子查询取该页当前最新
   * `version_no`（可在与 `insertRevision` 同一个 `db.batch()` 内原子读取刚插入的版本号）。
   */
  versionNo?: number | null
  actorId: number
  viaClientName?: string | null
  createdAt: string
}

/** 构造一条变更事件插入语句（可放入 `db.batch()` 与页面写操作原子提交）。 */
export function insertPageChangeStatement(
  db: D1Database,
  prefix: string,
  options: InsertPageChangeOptions
): D1PreparedStatement {
  const table = pageChangesTable(prefix)
  if (typeof options.versionNo === "number") {
    return db
      .prepare(
        `INSERT INTO ${table}
          (page_id, space_id, event_type, version_no, actor_id, via_client_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        options.pageId,
        options.spaceId,
        options.eventType,
        options.versionNo,
        options.actorId,
        options.viaClientName ?? null,
        options.createdAt
      )
  }

  return db
    .prepare(
      `INSERT INTO ${table}
        (page_id, space_id, event_type, version_no, actor_id, via_client_name, created_at)
       VALUES (?, ?, ?,
               (SELECT COALESCE(MAX(version_no), 1) FROM ${revisionsTable(prefix)} WHERE page_id = ?),
               ?, ?, ?)`
    )
    .bind(
      options.pageId,
      options.spaceId,
      options.eventType,
      options.pageId,
      options.actorId,
      options.viaClientName ?? null,
      options.createdAt
    )
}

/** 清理超过 30 天保留期的历史变更事件，返回删除条数。 */
export async function pruneExpiredPageChanges(
  db: D1Database,
  prefix: string,
  nowMs: number = Date.now()
): Promise<number> {
  const cutoff = new Date(nowMs - RETENTION_MS).toISOString()
  const res = await db
    .prepare(`DELETE FROM ${pageChangesTable(prefix)} WHERE created_at < ?`)
    .bind(cutoff)
    .run()
  return res.meta.changes ?? 0
}

/** 计算当前允许的最早 `since` 时间戳（30 天前）。 */
export function earliestSupportedSinceIso(nowMs: number = Date.now()): string {
  return new Date(nowMs - RETENTION_MS).toISOString()
}

export interface DecodedChangeCursor {
  createdAt: string
  id: number
}

/** 编码游标：`<id>:<ISO8601>` → base64url（纯 ASCII、URL 安全、不依赖 Node Buffer）。 */
export function encodeChangeCursor(createdAt: string, id: number): string {
  const raw = `${id}:${createdAt}`
  const bytes = new TextEncoder().encode(raw)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}

/** 解码游标；格式不合法返回 `null`。 */
export function decodeChangeCursor(cursor: string): DecodedChangeCursor | null {
  const trimmed = cursor.trim()
  if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) return null
  try {
    const padded =
      trimmed.replaceAll("-", "+").replaceAll("_", "/") +
      "=".repeat((4 - (trimmed.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const raw = new TextDecoder().decode(bytes)
    const sep = raw.indexOf(":")
    if (sep <= 0) return null
    const idStr = raw.slice(0, sep)
    const createdAt = raw.slice(sep + 1)
    if (!/^[1-9]\d*$/.test(idStr)) return null
    const id = Number(idStr)
    if (!Number.isSafeInteger(id) || id < 1) return null
    if (!createdAt || Number.isNaN(Date.parse(createdAt))) return null
    return { createdAt, id }
  } catch {
    return null
  }
}

export interface ListPageChangesOptions {
  userId: number
  isSiteAdmin: boolean
  tokenScope?: TokenScope
  tokenId?: number
  spaceId?: number | null
  sinceIso: string
  cursor?: DecodedChangeCursor | null
  limit: number
  offset?: number
}

export interface ListPageChangesResult {
  events: PageChangeEventRow[]
  hasMore: boolean
  nextCursor: string | null
}

/**
 * 查询操作身份可见范围内的变更事件（按 `created_at ASC, id ASC` 稳定排序）。
 *
 * - 首次调用（无 `cursor`）：`created_at >= sinceIso`（配合 `offset` 或 `next_cursor` 翻页）；
 * - 续页调用（带 `cursor`）：`(created_at > cursor.createdAt OR (created_at = cursor.createdAt AND id > cursor.id))`，
 *   严格避免同毫秒多事件漏读或重复。
 */
export async function listPageChanges(
  db: D1Database,
  prefix: string,
  options: ListPageChangesOptions
): Promise<ListPageChangesResult> {
  const filters: string[] = []
  const binds: Array<number | string> = []

  if (!options.isSiteAdmin) {
    filters.push(
      `AND c.space_id IN (SELECT space_id FROM ${spaceMembersTable(prefix)} WHERE user_id = ?)`
    )
    binds.push(options.userId)
  }

  const scope = options.tokenScope ?? null
  if (scope !== null) {
    if (scope.length === 0) {
      filters.push("AND 1 = 0")
    } else if (typeof options.tokenId === "number") {
      filters.push(
        `AND c.space_id IN (SELECT space_id FROM ${tokenSpaceScopesTable(prefix)} WHERE token_id = ?)`
      )
      binds.push(options.tokenId)
    } else {
      filters.push(`AND c.space_id IN (${scope.map(() => "?").join(", ")})`)
      binds.push(...scope)
    }
  }

  if (options.spaceId !== undefined && options.spaceId !== null) {
    filters.push("AND c.space_id = ?")
    binds.push(options.spaceId)
  }

  if (options.cursor) {
    filters.push("AND (c.created_at > ? OR (c.created_at = ? AND c.id > ?))")
    binds.push(
      options.cursor.createdAt,
      options.cursor.createdAt,
      options.cursor.id
    )
  } else {
    filters.push("AND c.created_at >= ?")
    binds.push(options.sinceIso)
  }

  const offset = options.cursor ? 0 : Math.max(0, options.offset ?? 0)
  const rows = await db
    .prepare(
      `SELECT c.id AS id,
              c.page_id AS page_id,
              c.space_id AS space_id,
              c.event_type AS event_type,
              c.version_no AS version_no,
              c.actor_id AS actor_id,
              u.username AS actor_name,
              u.kind AS actor_kind,
              c.via_client_name AS via_client_name,
              c.created_at AS created_at
         FROM ${pageChangesTable(prefix)} c
         LEFT JOIN ${usersTable(prefix)} u ON u.id = c.actor_id
        WHERE 1 = 1
          ${filters.join("\n          ")}
        ORDER BY c.created_at ASC, c.id ASC
        LIMIT ? OFFSET ?`
    )
    .bind(...binds, options.limit + 1, offset)
    .all<PageChangeEventRow>()

  const hasMore = rows.results.length > options.limit
  const slice = hasMore ? rows.results.slice(0, options.limit) : rows.results
  const last = slice.at(-1)
  const nextCursor =
    hasMore && last ? encodeChangeCursor(last.created_at, last.id) : null

  return { events: slice, hasMore, nextCursor }
}
