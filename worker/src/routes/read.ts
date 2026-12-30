/**
 * 只读接口（二期）：供 Muse 的自定义连接器接入，**只有读，没有任何写接口**。
 *
 * 鉴权只认 `Authorization: Bearer`，可以是**只读令牌**或**读写令牌**（二期 §3.1，两种令牌
 * 都计入 `read` 桶），见 middleware/read-token.ts。权限 = 令牌所属用户本人的读权限
 * **∩ 令牌空间范围**（§2.5）：站点管理员可见全部空间、其余人只见自己是成员的空间，
 * 与站内页面树/搜索同一口径（SQL 层过滤，非成员空间连标题都不会出现在响应里）；范围是
 * 叠在成员过滤之上的一层，只收窄不放大，且对站点管理员同样生效。
 *
 * 四个接口（`spaces` / `tree` / `search` / `pages/:id`）的字段是**冻结契约**，按规格逐字
 * 使用 snake_case（`parent_id` / `space_id` / `sort_order` / `updated_at` / `created_at` /
 * `content_json`）——这是本仓「响应字段一律 camelCase」通则的唯一例外，连接器按此对接，
 * 别在实现里顺手改成 camelCase。id 已随 ID 重构改为整数。
 *
 * 正文分工：默认 `markdown` 与树/搜索都只读 D1；`?format=json` 按 `content_hash`
 * 从内容桶取（连接器要原文时才走这一步）。
 *
 * 软删页面（`deleted_at` 非空）在三处一律排除：树、搜索、单页。
 * 范围外的页面与空间一律按不存在处理（四接口一致）：tree / search 不返回该空间的行，
 * `pages/:id` 回 404，`/spaces` 不列出，均不泄露存在性。
 */
import { Hono } from "hono"
import type { Context } from "hono"
import { getPageRow, listTrashRoots } from "../db/queries/pages"
import {
  decodeChangeCursor,
  earliestSupportedSinceIso,
  listPageChanges,
  PAGE_CHANGES_RETENTION_DAYS
} from "../db/queries/page-changes"
import {
  findAuditClientsByCommentIds,
  findAuditClientsByRevisionIds
} from "../db/queries/oauth"
import {
  latestVersionNo,
  listRevisionsPaginated
} from "../db/queries/revisions"
import { findUserById } from "../db/queries/users"
import { readContent } from "../core/content-store"
import { resolveSpaceRole } from "../core/space-access"
import {
  listTokenVisibleSpaces,
  listTokenVisibleSpacesWithRole,
  tokenScopeAllows
} from "../core/token-scope"
import { makeSnippet, toMatchQuery } from "../lib/fts"
import { parseId } from "../lib/http"
import {
  PREVIEW_CONTENT_SECURITY_POLICY,
  renderPagePreviewHtml
} from "../lib/page-preview"
import { inspectRichNodes } from "../lib/rich-nodes"
import { toPlainText } from "../lib/sanitize"
import { derivePageMarkdown } from "../lib/tiptap-markdown"
import {
  apiTokensTable,
  commentsTable,
  pagesFtsTable,
  pagesTable,
  spaceMembersTable,
  tokenSpaceScopesTable,
  usersTable
} from "../lib/tables"
import { getTablePrefix } from "../lib/table-prefix"
import { readTokenMiddleware } from "../middleware/read-token"
import {
  EMBED_KEY_RE,
  SVG_CONTENT_SECURITY_POLICY,
  UPLOAD_KEY_RE
} from "../lib/upload"
import type { HonoEnv } from "../types"

export const readRoutes = new Hono<HonoEnv>()

// 整段只认令牌（只读令牌或读写令牌）：会话 Cookie 在这里无效（职责分离，见中间件注释）。
readRoutes.use("*", readTokenMiddleware)

/** 搜索 / 版本 / 回收站 / 变更流通用分页口径（默认 20，上限 50）。 */
export const READ_SEARCH_LIMIT = 20
export const READ_SEARCH_MAX_LIMIT = 50
export const READ_PAGE_DEFAULT_LIMIT = 20
export const READ_PAGE_MAX_LIMIT = 50
export const READ_COMMENTS_DEFAULT_LIMIT = 50
export const READ_COMMENTS_MAX_LIMIT = 200

/** 一段 WHERE 片段 + 它自己的绑定值（树的成员过滤与范围过滤各一段）。 */
interface SpaceFilter {
  sql: string
  binds: number[]
}

/**
 * 树 / 搜索共用的空间过滤（§2.5：「在现行权限过滤之外再叠一层范围过滤」）。
 *
 * 返回两段：①成员过滤（现行口径，站点管理员为空）；②令牌范围过滤
 * （`null` = 不限制，SQL 原样、零额外查询；数组 = `space_id IN (...)`）。
 * 两者用 `AND` 叠加，范围只收窄、不替代成员过滤。
 */
function spaceFilters(c: Context<HonoEnv>, prefix: string): SpaceFilter[] {
  const filters: SpaceFilter[] = []

  if (c.get("role") !== "admin") {
    filters.push({
      sql: `AND p.space_id IN (
         SELECT space_id FROM ${spaceMembersTable(prefix)} WHERE user_id = ?
       )`,
      binds: [c.get("userId")]
    })
  }

  const scope = c.get("tokenScope")
  if (scope !== null) {
    // 空集不会落库（getTokenScope 无行即回 null），防御性地当作「什么都看不见」。
    // 使用单参数子查询替代展开 `IN (?,?,...)`，避免令牌绑定超百个空间时撞穿 D1 100 参数上限。
    const tokenId = c.get("tokenId")
    filters.push(
      scope.length === 0
        ? { sql: "AND 1 = 0", binds: [] }
        : typeof tokenId === "number"
          ? {
              sql: `AND p.space_id IN (
                SELECT space_id FROM ${tokenSpaceScopesTable(prefix)} WHERE token_id = ?
              )`,
              binds: [tokenId]
            }
          : {
              sql: `AND p.space_id IN (${scope.map(() => "?").join(", ")})`,
              binds: scope
            }
    )
  }

  return filters
}

/** 过滤段的绑定值摊平成一次 `bind` 要的数组（顺序与 SQL 里出现的顺序一致）。 */
function filterBinds(filters: SpaceFilter[]): number[] {
  return filters.flatMap((filter) => filter.binds)
}

/**
 * GET /api/read/me：令牌身份自查（R10）。
 *
 * 返回当前令牌的操作身份（含 Agent 归属）、令牌自身属性（id/kind/name/space_ids）
 * 及有效可见空间与各空间角色，便于调用方一次性诊断权限边界。
 */
readRoutes.get("/me", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const userId = c.get("userId")
  const tokenId = c.get("tokenId")
  const scope = c.get("tokenScope")
  const isSiteAdmin = c.get("role") === "admin"

  const [user, tokenRow, spaces] = await Promise.all([
    findUserById(db, prefix, userId),
    db
      .prepare(
        `SELECT id, kind, name FROM ${apiTokensTable(prefix)} WHERE id = ?`
      )
      .bind(tokenId)
      .first<{ id: number; kind: string; name: string }>(),
    listTokenVisibleSpacesWithRole(db, prefix, {
      userId,
      isSiteAdmin,
      scope
    })
  ])

  if (!user) {
    return c.json({ error: "Unauthorized" }, 401)
  }

  let ownerUsername: string | null = null
  if (user.kind === "agent" && user.owner_user_id !== null) {
    const owner = await findUserById(db, prefix, user.owner_user_id)
    ownerUsername = owner?.username ?? null
  }

  return c.json({
    user: {
      id: user.id,
      username: user.username,
      kind: user.kind,
      role: user.role,
      owner_user_id: user.kind === "agent" ? user.owner_user_id : null,
      owner_username: ownerUsername
    },
    token: {
      id: tokenRow?.id ?? tokenId,
      kind: tokenRow?.kind ?? c.get("tokenKind"),
      name: tokenRow?.name ?? "",
      space_ids: scope
    },
    spaces: spaces.map((space) => ({
      id: space.id,
      name: space.name,
      slug: space.slug,
      role: space.role
    }))
  })
})

/**
 * 令牌的**有效可见空间**（§1）：主人可见空间 ∩ 令牌范围，排序沿用站内空间列表的
 * `SPACE_ORDER`（默认空间在前 → 名称大小写不敏感 → 创建时间）。
 *
 * 每项只给 `id` / `name` / `slug` 三个键（精确键集合，接入方按此对接）；`slug` 用来拼
 * 站内地址 `/s/<slug>/…`。
 */
readRoutes.get("/spaces", async (c) => {
  const spaces = await listTokenVisibleSpaces(c.env.DB, getTablePrefix(c.env), {
    userId: c.get("userId"),
    isSiteAdmin: c.get("role") === "admin",
    scope: c.get("tokenScope")
  })
  return c.json({
    spaces: spaces.map((space) => ({
      id: space.id,
      name: space.name,
      slug: space.slug
    }))
  })
})

interface TreeRow {
  id: number
  title: string
  parent_id: number | null
  space_id: number
  sort_order: number
  updated_at: string
}

/**
 * 解析可选的正整数查询参数（未传或空串 → null；其余非法值 → 400）。
 */
function parseOptionalPositiveIntQuery(
  c: Context<HonoEnv>,
  name: string
): { ok: true; value: number | null } | { ok: false; response: Response } {
  const raw = c.req.query(name)
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, value: null }
  }
  const parsed = parseId(raw.trim())
  if (parsed === null) {
    return {
      ok: false,
      response: c.json({ error: `${name} must be a positive integer` }, 400)
    }
  }
  return { ok: true, value: parsed }
}

/** 解析可选的 `limit` / `offset` 分页参数。 */
function parseOptionalLimitOffset(
  c: Context<HonoEnv>,
  defaultLimit: number,
  maxLimit: number
):
  | { ok: true; limit: number; offset: number }
  | { ok: false; response: Response } {
  let limit = defaultLimit
  const rawLimit = c.req.query("limit")
  if (rawLimit !== undefined && rawLimit.trim() !== "") {
    const parsed = parseId(rawLimit.trim())
    if (parsed === null || parsed > maxLimit) {
      return {
        ok: false,
        response: c.json(
          { error: `limit must be an integer between 1 and ${maxLimit}` },
          400
        )
      }
    }
    limit = parsed
  }

  let offset = 0
  const rawOffset = c.req.query("offset")
  if (rawOffset !== undefined && rawOffset.trim() !== "") {
    const trimmed = rawOffset.trim()
    if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) {
      return {
        ok: false,
        response: c.json(
          { error: "offset must be a non-negative integer" },
          400
        )
      }
    }
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        response: c.json(
          { error: "offset must be a non-negative integer" },
          400
        )
      }
    }
    offset = parsed
  }

  return { ok: true, limit, offset }
}

/** 解析可选的 ISO 8601 `updated_after` 查询参数并归一到 UTC ISO 字符串。 */
function parseOptionalUpdatedAfter(
  c: Context<HonoEnv>
): { ok: true; value: string | null } | { ok: false; response: Response } {
  const raw = c.req.query("updated_after")
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, value: null }
  }
  const trimmed = raw.trim()
  const ms = Date.parse(trimmed)
  if (Number.isNaN(ms)) {
    return {
      ok: false,
      response: c.json(
        { error: "updated_after must be a valid ISO 8601 timestamp" },
        400
      )
    }
  }
  return { ok: true, value: new Date(ms).toISOString() }
}

/**
 * 全部未删页面的扁平表（不分页、不建树）：`parent_id` 给调用方自己拼层级。
 * 支持可选过滤参数：
 * - `?space_id=<id>`：过滤单空间（与成员权及令牌范围求交）；
 * - `?parent_id=<id>`：仅返回该父页（未删且可见）下的全部后代子树；
 * - `?updated_after=<ISO8601>`：仅返回 `updated_at` 晚于指定时间的页面（增量拉取）。
 *
 * 排序按「空间 → 同级顺序 → 创建时间」，与站内页面树一致，连接器拿到的顺序稳定。
 */
readRoutes.get("/tree", async (c) => {
  const spaceParam = parseOptionalPositiveIntQuery(c, "space_id")
  if (!spaceParam.ok) return spaceParam.response
  const parentParam = parseOptionalPositiveIntQuery(c, "parent_id")
  if (!parentParam.ok) return parentParam.response
  const updatedAfterParam = parseOptionalUpdatedAfter(c)
  if (!updatedAfterParam.ok) return updatedAfterParam.response

  const prefix = getTablePrefix(c.env)
  const pages = pagesTable(prefix)
  const filters = spaceFilters(c, prefix)
  if (spaceParam.value !== null) {
    filters.push({ sql: "AND p.space_id = ?", binds: [spaceParam.value] })
  }

  let cteSql = ""
  const binds: Array<number | string> = []
  if (parentParam.value !== null) {
    // 先校验父页自身未删且落在可读空间范围内，再递归展开其全部未删后代（不含父页自身）。
    const parentWhere = filters.map((filter) => filter.sql).join("\n        ")
    const parentBinds = filterBinds(filters)
    cteSql = `WITH RECURSIVE subtree(id) AS (
      SELECT p.id
        FROM ${pages} p
       WHERE p.parent_id = ?
         AND p.deleted_at IS NULL
         AND EXISTS (
           SELECT 1
             FROM ${pages} root
            WHERE root.id = ?
              AND root.deleted_at IS NULL
              ${parentWhere.replaceAll("p.space_id", "root.space_id")}
         )
      UNION ALL
      SELECT child.id
        FROM ${pages} child
        JOIN subtree s ON child.parent_id = s.id
       WHERE child.deleted_at IS NULL
    )
    `
    binds.push(parentParam.value, parentParam.value, ...parentBinds)
  }

  const whereParts = filters.map((filter) => filter.sql)
  binds.push(...filterBinds(filters))

  if (parentParam.value !== null) {
    whereParts.push("AND p.id IN (SELECT id FROM subtree)")
  }
  if (updatedAfterParam.value !== null) {
    whereParts.push("AND p.updated_at > ?")
    binds.push(updatedAfterParam.value)
  }

  const where = whereParts.join("\n        ")
  const stmt = c.env.DB.prepare(
    `${cteSql}SELECT p.id AS id, p.title AS title, p.parent_id AS parent_id,
            p.space_id AS space_id, p.sort_order AS sort_order,
            p.updated_at AS updated_at
       FROM ${pages} p
      WHERE p.deleted_at IS NULL
        ${where}
      ORDER BY p.space_id, p.sort_order, p.created_at`
  )
  const rows = await (binds.length > 0
    ? stmt.bind(...binds)
    : stmt
  ).all<TreeRow>()

  return c.json(
    rows.results.map((row) => ({
      id: row.id,
      title: toPlainText(row.title),
      parent_id: row.parent_id,
      space_id: row.space_id,
      sort_order: row.sort_order,
      updated_at: row.updated_at
    }))
  )
})

interface SearchHitRow {
  id: number
  spaceId: number
  title: string
  contentText: string
  updatedAt: string
}

/**
 * 全文搜索：复用 FTS5 索引、同一支查询构造与 bm25 排序（`routes/search.ts` 的口径）。
 * 支持可选 `?space_id=<id>` 过滤单空间，以及 `?limit=1..50`（默认 20）与 `?offset=0..` 分页；
 * 响应体保持数组形态（向后兼容），结果项附带 `space_id`，并通过响应头
 * `X-Has-More` / `X-Limit` / `X-Offset` 暴露分页元信息。
 * 命中片段是纯文本（不含 HTML），由调用方自行高亮。
 */
readRoutes.get("/search", async (c) => {
  const spaceParam = parseOptionalPositiveIntQuery(c, "space_id")
  if (!spaceParam.ok) return spaceParam.response
  const paging = parseOptionalLimitOffset(
    c,
    READ_SEARCH_LIMIT,
    READ_SEARCH_MAX_LIMIT
  )
  if (!paging.ok) return paging.response

  c.header("X-Limit", String(paging.limit))
  c.header("X-Offset", String(paging.offset))

  const query = (c.req.query("q") ?? "").trim()
  const match = toMatchQuery(query)
  if (!match) {
    c.header("X-Has-More", "false")
    return c.json([])
  }

  const prefix = getTablePrefix(c.env)
  const fts = pagesFtsTable(prefix)
  const filters = spaceFilters(c, prefix)
  if (spaceParam.value !== null) {
    filters.push({ sql: "AND p.space_id = ?", binds: [spaceParam.value] })
  }
  const where = filters.map((filter) => filter.sql).join("\n        ")
  const stmt = c.env.DB.prepare(
    `SELECT CAST(f.page_id AS INTEGER) AS id,
            p.space_id AS spaceId,
            p.title AS title,
            p.content_text AS contentText,
            p.updated_at AS updatedAt
       FROM ${fts} f
       JOIN ${pagesTable(prefix)} p ON p.id = CAST(f.page_id AS INTEGER)
        AND p.deleted_at IS NULL
      WHERE ${fts} MATCH ?
        ${where}
      ORDER BY bm25(${fts}, 0.0, 10.0, 1.0)
      LIMIT ? OFFSET ?`
  )
  const rows = await stmt
    .bind(match, ...filterBinds(filters), paging.limit + 1, paging.offset)
    .all<SearchHitRow>()

  const hasMore = rows.results.length > paging.limit
  const slice = hasMore ? rows.results.slice(0, paging.limit) : rows.results
  c.header("X-Has-More", hasMore ? "true" : "false")

  return c.json(
    slice.map((row) => ({
      id: row.id,
      space_id: row.spaceId,
      title: toPlainText(row.title),
      snippet: makeSnippet(row.contentText || row.title, query),
      updated_at: row.updatedAt
    }))
  )
})

/**
 * 单页正文。
 *
 * 默认给 `markdown`（即落库的 `content_md`）；`?format=json` 时改给 `content_json`
 * （按 `content_hash` 从内容桶取原文），两者不并存。
 * 两种格式均附带 `version_no`、`markdown_writable`、`rich_node_types`（语义与 MCP `get_page` 对齐）。
 *
 * 不存在、已软删、或所在空间不在令牌的有效可见范围（非成员或范围外），一律 404——
 * 不泄露页面存在性，与站内页面直链口径一致。先判范围（纯谓词、不查库），再算成员角色。
 */
readRoutes.get("/pages/:id", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return c.json({ error: "Page not found" }, 404)
  const row = await getPageRow(db, prefix, id)
  if (!row || row.deleted_at) return c.json({ error: "Page not found" }, 404)
  if (!tokenScopeAllows(c.get("tokenScope"), row.space_id)) {
    return c.json({ error: "Page not found" }, 404)
  }

  const role = await resolveSpaceRole(
    db,
    prefix,
    row.space_id,
    c.get("userId"),
    c.get("role") === "admin"
  )
  if (!role) return c.json({ error: "Page not found" }, 404)

  const wantsJson = c.req.query("format") === "json"
  const [latestVer, rawJsonResult] = await Promise.all([
    latestVersionNo(db, prefix, row.id),
    readContent(c.env, row.content_hash)
      .then((json) => ({ ok: true as const, json }))
      .catch(() => ({ ok: false as const }))
  ])

  if (wantsJson && !rawJsonResult.ok) {
    return c.json(
      { error: "Page content unavailable", code: "CONTENT_MISSING" },
      500
    )
  }

  const inspection = rawJsonResult.ok
    ? inspectRichNodes(rawJsonResult.json)
    : { markdownWritable: false, richNodeTypes: ["unknown"] }

  const base = {
    id: row.id,
    title: toPlainText(row.title),
    parent_id: row.parent_id,
    space_id: row.space_id,
    sort_order: row.sort_order,
    version_no: latestVer ?? 1,
    markdown_writable: inspection.markdownWritable,
    rich_node_types: inspection.richNodeTypes,
    created_at: row.created_at,
    updated_at: row.updated_at
  }
  if (wantsJson && rawJsonResult.ok) {
    return c.json({
      ...base,
      content_json: rawJsonResult.json
    })
  }
  return c.json({ ...base, markdown: row.content_md })
})

/**
 * GET /api/read/trash：回收站列表（R12，分页、仅列子树根）。
 *
 * 仅返回操作身份可见空间内（成员空间 ∩ 令牌范围）的已软删页面子树根；
 * 支持可选 `?space_id=` 过滤及 `?limit=1..50`（默认 20）/`?offset=0..` 分页，
 * 响应头附带 `X-Has-More` / `X-Limit` / `X-Offset`。
 */
readRoutes.get("/trash", async (c) => {
  const spaceParam = parseOptionalPositiveIntQuery(c, "space_id")
  if (!spaceParam.ok) return spaceParam.response
  const paging = parseOptionalLimitOffset(
    c,
    READ_PAGE_DEFAULT_LIMIT,
    READ_PAGE_MAX_LIMIT
  )
  if (!paging.ok) return paging.response

  const prefix = getTablePrefix(c.env)
  const visibleSpaces = await listTokenVisibleSpaces(c.env.DB, prefix, {
    userId: c.get("userId"),
    isSiteAdmin: c.get("role") === "admin",
    scope: c.get("tokenScope")
  })
  let spaceIds = visibleSpaces.map((s) => s.id)
  if (spaceParam.value !== null) {
    spaceIds = spaceIds.filter((id) => id === spaceParam.value)
  }

  c.header("X-Limit", String(paging.limit))
  c.header("X-Offset", String(paging.offset))

  if (spaceIds.length === 0) {
    c.header("X-Has-More", "false")
    return c.json({
      pages: [],
      limit: paging.limit,
      offset: paging.offset,
      has_more: false
    })
  }

  const allRoots = await listTrashRoots(c.env.DB, prefix, spaceIds)
  const slice = allRoots.slice(paging.offset, paging.offset + paging.limit)
  const hasMore = paging.offset + paging.limit < allRoots.length
  c.header("X-Has-More", hasMore ? "true" : "false")

  return c.json({
    pages: slice.map((row) => ({
      id: row.id,
      title: toPlainText(row.title),
      space_id: row.space_id,
      parent_id: row.parent_id,
      deleted_at: row.deleted_at,
      deleted_by: row.deleted_by,
      deleted_by_name: row.deleted_by_name ?? null,
      child_count: row.child_count ?? 0
    })),
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore
  })
})

/**
 * GET /api/read/changes：页面变更通知流（R15）。
 *
 * - 必传 `since=<ISO8601>`（或续页传 `cursor`），返回该时间之后的可见空间变更事件；
 * - 事件类型：`created` / `updated` / `moved` / `deleted` / `restored`；
 * - 保留期 30 天：`since` 早于保留窗口起点时回 `410 RETENTION_EXCEEDED`；
 * - 支持 `?space_id=` 过滤、`?limit=1..50`（默认 20）、`?offset=` 与单调游标 `?cursor=`，
 *   响应体带 `next_cursor` 与 `has_more`，响应头带 `X-Has-More` / `X-Limit` / `X-Offset`。
 */
readRoutes.get("/changes", async (c) => {
  const spaceParam = parseOptionalPositiveIntQuery(c, "space_id")
  if (!spaceParam.ok) return spaceParam.response
  const paging = parseOptionalLimitOffset(
    c,
    READ_PAGE_DEFAULT_LIMIT,
    READ_PAGE_MAX_LIMIT
  )
  if (!paging.ok) return paging.response

  const rawCursor = c.req.query("cursor")
  let decodedCursor: ReturnType<typeof decodeChangeCursor> = null
  if (rawCursor !== undefined && rawCursor.trim() !== "") {
    decodedCursor = decodeChangeCursor(rawCursor)
    if (!decodedCursor) {
      return c.json({ error: "cursor is invalid", code: "INVALID_CURSOR" }, 400)
    }
  }

  const rawSince = c.req.query("since")
  let sinceIso: string
  if (rawSince !== undefined && rawSince.trim() !== "") {
    const ms = Date.parse(rawSince.trim())
    if (Number.isNaN(ms)) {
      return c.json({ error: "since must be a valid ISO 8601 timestamp" }, 400)
    }
    sinceIso = new Date(ms).toISOString()
  } else if (decodedCursor) {
    sinceIso = decodedCursor.createdAt
  } else {
    return c.json(
      { error: "since query parameter is required (ISO 8601 timestamp)" },
      400
    )
  }

  const nowMs = Date.now()
  const earliest = earliestSupportedSinceIso(nowMs)
  if (Date.parse(sinceIso) < Date.parse(earliest)) {
    return c.json(
      {
        error: `since is older than the ${PAGE_CHANGES_RETENTION_DAYS}-day retention window`,
        code: "RETENTION_EXCEEDED",
        retention_days: PAGE_CHANGES_RETENTION_DAYS,
        earliest_supported_since: earliest
      },
      410
    )
  }

  const prefix = getTablePrefix(c.env)
  const result = await listPageChanges(c.env.DB, prefix, {
    userId: c.get("userId"),
    isSiteAdmin: c.get("role") === "admin",
    tokenScope: c.get("tokenScope"),
    tokenId: c.get("tokenId"),
    spaceId: spaceParam.value,
    sinceIso,
    cursor: decodedCursor,
    limit: paging.limit,
    offset: paging.offset
  })

  c.header("X-Limit", String(paging.limit))
  c.header("X-Offset", String(decodedCursor ? 0 : paging.offset))
  c.header("X-Has-More", result.hasMore ? "true" : "false")

  return c.json({
    events: result.events.map((ev) => ({
      id: ev.id,
      page_id: ev.page_id,
      space_id: ev.space_id,
      event_type: ev.event_type,
      version_no: ev.version_no,
      updated_at: ev.created_at,
      actor_id: ev.actor_id,
      actor_name: ev.actor_name ?? "已注销用户",
      via_client_name: ev.via_client_name ?? null
    })),
    next_cursor: result.nextCursor,
    limit: paging.limit,
    offset: decodedCursor ? 0 : paging.offset,
    has_more: result.hasMore
  })
})

/**
 * GET /api/read/pages/:id/preview：页面渲染预览 HTML（R16，仅 API 侧）。
 *
 * - 返回内联样式的自包含 HTML，表格与图片引用保留原结构，`excalidraw`/`htmlEmbed`
 *   富节点渲染为标注节点类型的占位块；
 * - 强制下发严格 `Content-Security-Policy: sandbox`（无 `allow-scripts`）与 `nosniff`，
 *   防止预览 HTML 被当作站内页面执行；
 * - 无权限、不存在或已软删页面一律返回 404，不泄露存在性。
 */
readRoutes.get("/pages/:id/preview", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return c.json({ error: "Page not found" }, 404)
  const row = await getPageRow(db, prefix, id)
  if (!row || row.deleted_at) return c.json({ error: "Page not found" }, 404)
  if (!tokenScopeAllows(c.get("tokenScope"), row.space_id)) {
    return c.json({ error: "Page not found" }, 404)
  }

  const role = await resolveSpaceRole(
    db,
    prefix,
    row.space_id,
    c.get("userId"),
    c.get("role") === "admin"
  )
  if (!role) return c.json({ error: "Page not found" }, 404)

  const html = renderPagePreviewHtml({
    pageId: row.id,
    spaceId: row.space_id,
    title: toPlainText(row.title),
    contentHtml: row.content_html,
    updatedAt: row.updated_at
  })

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": PREVIEW_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store"
    }
  })
})

/**
 * GET /api/read/pages/:id/versions：页面版本列表（R11）。
 *
 * - 支持已软删除页面（供 R12 恢复前核对），无权限或页面不存在回 404；
 * - 分页 `limit`（1–50 默认 20）/`offset`，响应头带 `X-Has-More` / `X-Limit` / `X-Offset`；
 * - 默认不带正文；`?include_content=1` 时附带该版本正文（默认 `markdown`，`?format=json` 切 `content_json`）。
 */
readRoutes.get("/pages/:id/versions", async (c) => {
  const paging = parseOptionalLimitOffset(
    c,
    READ_PAGE_DEFAULT_LIMIT,
    READ_PAGE_MAX_LIMIT
  )
  if (!paging.ok) return paging.response

  const format = c.req.query("format") ?? "markdown"
  if (format !== "markdown" && format !== "json") {
    return c.json({ error: "format must be 'markdown' or 'json'" }, 400)
  }
  const rawInclude = c.req.query("include_content")
  const includeContent = rawInclude === "1" || rawInclude === "true"

  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return c.json({ error: "Page not found" }, 404)
  const row = await getPageRow(db, prefix, id)
  if (!row) return c.json({ error: "Page not found" }, 404)
  if (!tokenScopeAllows(c.get("tokenScope"), row.space_id)) {
    return c.json({ error: "Page not found" }, 404)
  }

  const role = await resolveSpaceRole(
    db,
    prefix,
    row.space_id,
    c.get("userId"),
    c.get("role") === "admin"
  )
  if (!role) return c.json({ error: "Page not found" }, 404)

  const { rows, hasMore } = await listRevisionsPaginated(db, prefix, row.id, {
    limit: paging.limit,
    offset: paging.offset
  })
  const viaMap = await findAuditClientsByRevisionIds(
    db,
    prefix,
    rows.map((rev) => rev.id)
  )

  const versions = await Promise.all(
    rows.map(async (rev) => {
      const viaClientName = viaMap.get(rev.id) ?? null
      const base = {
        version_no: rev.version_no,
        title: toPlainText(rev.title),
        editor_id: rev.editor_id,
        editor_name: rev.editor_username ?? "已注销用户",
        via_client_name: viaClientName,
        created_at: rev.created_at
      }
      if (!includeContent) return base

      const rawJson = await readContent(c.env, rev.content_hash).catch(
        () => null
      )
      if (format === "json") {
        return { ...base, content_json: rawJson }
      }
      return {
        ...base,
        markdown: rawJson !== null ? derivePageMarkdown(rawJson, "") : null
      }
    })
  )

  c.header("X-Limit", String(paging.limit))
  c.header("X-Offset", String(paging.offset))
  c.header("X-Has-More", hasMore ? "true" : "false")

  return c.json({
    versions,
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore
  })
})

/**
 * GET /api/read/pages/:id/comments：页面评论列表（R14，与 MCP `list_comments` 对齐）。
 *
 * 支持 `?limit=1..200`（默认 50）与 `?offset=0..` 分页，仅返回未软删评论，
 * 按创建时间升序排列。无权或不存在页面统一 404，不泄露存在性。
 */
readRoutes.get("/pages/:id/comments", async (c) => {
  const paging = parseOptionalLimitOffset(
    c,
    READ_COMMENTS_DEFAULT_LIMIT,
    READ_COMMENTS_MAX_LIMIT
  )
  if (!paging.ok) return paging.response

  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return c.json({ error: "Page not found" }, 404)
  const row = await getPageRow(db, prefix, id)
  if (!row || row.deleted_at) return c.json({ error: "Page not found" }, 404)
  if (!tokenScopeAllows(c.get("tokenScope"), row.space_id)) {
    return c.json({ error: "Page not found" }, 404)
  }

  const role = await resolveSpaceRole(
    db,
    prefix,
    row.space_id,
    c.get("userId"),
    c.get("role") === "admin"
  )
  if (!role) return c.json({ error: "Page not found" }, 404)

  const rows = await db
    .prepare(
      `SELECT cm.id AS id,
              cm.parent_id AS parent_id,
              cm.author_id AS author_id,
              cm.body_md AS body_md,
              cm.created_at AS created_at,
              cm.edited_at AS edited_at,
              u.username AS author_username,
              u.kind AS author_kind,
              o.username AS author_owner_name
         FROM ${commentsTable(prefix)} cm
         LEFT JOIN ${usersTable(prefix)} u ON u.id = cm.author_id
         LEFT JOIN ${usersTable(prefix)} o
           ON u.kind = 'agent' AND o.id = u.owner_user_id
        WHERE cm.page_id = ? AND cm.deleted_at IS NULL
        ORDER BY cm.created_at, cm.rowid
        LIMIT ? OFFSET ?`
    )
    .bind(row.id, paging.limit + 1, paging.offset)
    .all<{
      id: number
      parent_id: number | null
      author_id: number
      body_md: string
      created_at: string
      edited_at: string | null
      author_username: string | null
      author_kind: string | null
      author_owner_name: string | null
    }>()

  const hasMore = rows.results.length > paging.limit
  const slice = hasMore ? rows.results.slice(0, paging.limit) : rows.results
  const viaMap = await findAuditClientsByCommentIds(
    db,
    prefix,
    slice.map((item) => item.id)
  )

  return c.json({
    comments: slice.map((item) => {
      const isAgent = item.author_kind === "agent"
      const viaClientName = viaMap.get(item.id) ?? null
      return {
        id: item.id,
        parent_id: item.parent_id,
        author_id: item.author_id,
        author_name: item.author_username ?? "已注销用户",
        is_agent: isAgent,
        owner_name: isAgent ? (item.author_owner_name ?? null) : null,
        via_client_name: viaClientName,
        body_markdown: item.body_md,
        created_at: item.created_at,
        edited_at: item.edited_at
      }
    }),
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore
  })
})

/**
 * 校验 key 是否被当前令牌所属用户在有效范围内可读的未删页面引用。
 *
 * 引用关系的判定走 D1 内现行派生列（`content_md`/`content_html` 含 `/api/files/<key>` 绝对地址）
 * 按 key 检索候选页，再按现行读权校验链核候选页空间；检索先按令牌可读空间收窄候选集（复用
 * `spaceFilters`），不全表扫描后逐个试（规格 §三.2）。
 */
async function hasReferencedPageReadAccess(
  c: Context<HonoEnv>,
  key: string
): Promise<boolean> {
  const prefix = getTablePrefix(c.env)
  const filters = spaceFilters(c, prefix)
  const where = filters.map((filter) => filter.sql).join("\n        ")
  const binds = filterBinds(filters)
  const fileRef = `/api/files/${key}`
  const stmt = c.env.DB.prepare(
    `SELECT p.id AS id, p.space_id AS space_id
       FROM ${pagesTable(prefix)} p
      WHERE p.deleted_at IS NULL
        ${where}
        AND (
          instr(p.content_md, ?) > 0
          OR instr(p.content_html, ?) > 0
          OR instr(p.content_html, ?) > 0
        )
      LIMIT 1`
  )
  const row = await stmt
    .bind(...binds, fileRef, fileRef, key)
    .first<{ id: number; space_id: number }>()

  if (!row) return false

  if (!tokenScopeAllows(c.get("tokenScope"), row.space_id)) {
    return false
  }

  const role = await resolveSpaceRole(
    c.env.DB,
    prefix,
    row.space_id,
    c.get("userId"),
    c.get("role") === "admin"
  )
  return role !== null
}

/**
 * GET /api/read/files/:key：接口令牌文件读回端点。
 *
 * 供外部连接器（如 Agent 导出/自验）读回文件字节。
 *
 * - 鉴权已由中间件覆盖：只认 Authorization: Bearer，kind 为 read 或 write 均可；
 *   会话 Cookie 与导入令牌拒 401（带 Cache-Control: no-store）。
 * - key 形状严格校验：命中 UPLOAD_KEY_RE 或 EMBED_KEY_RE 即通过形状关，形状不符回 404。
 * - 授权规则（原则修正，2026-11-28 用户拍板）：
 *   两条并列，任一成立即放行：
 *   A. 引用授权：该 key 被至少一个未删页面引用、且令牌所属账号对该页面所在空间有读权、且该空间在令牌范围内；
 *   B. 上传者授权：对象 customMetadata.uploaderId = 令牌主人 userId（覆盖尚未被任何页面引用的暂存文件）；
 *   两条都不成立仍 404 不泄露存在性。
 *   头像文件（avatars/ 类别）不走引用授权，维持现行口径不变。
 * - 成功：200 返回文件字节。embed（`embeds/*.html`）强制 `application/octet-stream`，
 *   其余图片/场景 JSON 沿用 R2 `httpMetadata.contentType`；均带 Content-Length + ETag + Cache-Control。
 */
readRoutes.get("/files/:key{.+}", async (c) => {
  const key = c.req.param("key")
  if (!UPLOAD_KEY_RE.test(key) && !EMBED_KEY_RE.test(key)) {
    return c.json({ error: "File not found" }, 404)
  }

  const object = await c.env.R2.get(key)
  if (!object) {
    return c.json({ error: "File not found" }, 404)
  }

  const uploaderId = object.customMetadata?.uploaderId
  const isUploader =
    uploaderId !== undefined && uploaderId === String(c.get("userId"))

  let authorized = isUploader

  if (!authorized && !key.startsWith("avatars/")) {
    authorized = await hasReferencedPageReadAccess(c, key)
  }

  if (!authorized) {
    return c.json({ error: "File not found" }, 404)
  }

  // 缺陷 #286：embed 原存 R2 的 contentType 是 text/html，CF 会对 text/html 响应注入
  // challenge 脚本，非浏览器客户端（curl/Node fetch）无 cf_clearance 必被污染。这里对
  // embed 强制 octet-stream，让读回的字节即 R2 真身；图片/场景 JSON 本就非 text/html 不受影响。
  const headers = new Headers()
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set(
    "Content-Type",
    EMBED_KEY_RE.test(key)
      ? "application/octet-stream"
      : (object.httpMetadata?.contentType ?? "application/octet-stream")
  )
  if (key.endsWith(".svg")) {
    headers.set("Content-Security-Policy", SVG_CONTENT_SECURITY_POLICY)
  }
  headers.set("Content-Length", String(object.size))
  if (object.httpEtag) headers.set("ETag", object.httpEtag)
  headers.set("Cache-Control", "private, max-age=3600")
  return new Response(object.body, { headers })
})
