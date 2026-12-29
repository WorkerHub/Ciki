/**
 * 页面：树、详情、新建、保存、移动、软删/恢复/彻底删、版本与回滚。
 *
 * 权限以空间角色为准（规格「Ciki Space」）：`editor` 及以上可新建/编辑/移动/
 * 删除/恢复/回滚，`viewer` 只读；非成员访问页面一律按不存在处理（404），
 * 不泄露该空间的存在性。站点管理员不受成员表限制。
 *
 * id 一律是整数（`/p/<id>` 的同一套数字）；旧的 UUID 地址不再识别，按不存在回 404。
 *
 * 正文分工（规格「读写路径」）：读页 HTML / MD 下载只读 D1 的派生件，热路径不碰 R2；
 * 编辑器要的 JSON 走 `GET /api/pages/:id?format=json`，按 `content_hash` 从内容桶取。
 *
 * - 页面父子关系只能在同一空间内；跨空间移动通过 move 的可选 `spaceId` 完成，
 *   未指定父页时挂到目标空间根。
 * - 新建/保存/有实际改动时追加一条版本，并在同一个 db.batch() 里同步 FTS；
 *   内容与现存行全等的保存是空操作（不写行、不上传对象、不追加版本）。
 */
import { Hono } from "hono"
import type { Context } from "hono"
import { getTablePrefix } from "../lib/table-prefix"
import {
  getPageRow,
  listPageRows,
  listSubtreeDeletedRows,
  listTrashRoots,
  permanentDeleteSubtree,
  restoreSubtree,
  softDeleteSubtree,
  updatePageCanvasPreview,
  type PageRow,
  type PageSummaryRow,
  type TrashRow
} from "../db/queries/pages"
import { findUsersByIds, type UserAuthorSummary } from "../db/queries/users"
import { findDefaultSpace, listSpacesForUser } from "../db/queries/spaces"
import { findAuditClientsByRevisionIds } from "../db/queries/oauth"
import {
  deleteRevision,
  getRevision,
  latestVersionNo,
  listRevisions,
  trimPageRevisionStatement
} from "../db/queries/revisions"
import {
  canEditPages,
  resolveSpaceAccess,
  resolveSpaceRole,
  type SpaceRole
} from "../core/space-access"
import {
  hashContent,
  putContentHashed,
  readContent
} from "../core/content-store"
import { indexPageStatements } from "../lib/fts"
import { parseId, readJsonBody, readParentId, readSpaceId } from "../lib/http"
import {
  MAX_JSON_BYTES,
  PREVIEW_KEY_RE,
  SCENE_KEY_RE,
  sanitizePageHtml,
  toPlainText
} from "../lib/sanitize"
import {
  docToPlainText,
  parseTiptapDoc,
  renderTiptapDoc
} from "../lib/tiptap-html"
import { derivePageMarkdown } from "../lib/tiptap-markdown"
import {
  cleanPageFilename,
  contentDisposition,
  embedEntryNames,
  embedLink,
  embedNames,
  imageEntryNames,
  imageLink,
  markdownDocument,
  rewriteSiteEmbedLinks,
  rewriteSiteImageLinks,
  siteEmbedKeys,
  siteImageKeys
} from "../lib/markdown-download"
import {
  checkOutputSize,
  normalizePageInput,
  utf8Length,
  type PageContentResult
} from "../lib/page-input"
import { zipStream } from "../lib/zip-stream"
import { createPage, savePageContent } from "../core/page-write"
import { applyPageMove } from "../core/page-move"
import { DELETED_AUTHOR_NAME } from "./comments"
import {
  revisionContent,
  type RevisionContentResult
} from "../lib/revision-content"
import type { HonoEnv } from "../types"

export const pageRoutes = new Hono<HonoEnv>()

function toSummary(row: PageSummaryRow) {
  return {
    id: row.id,
    parentId: row.parent_id,
    title: row.title,
    sortOrder: row.sort_order,
    updatedAt: row.updated_at
  }
}

function resolveAuthor(
  userId: number,
  userMap: Map<number, UserAuthorSummary>
): {
  name: string | null
  avatarUrl: string | null
  isAgent: boolean
  ownerName: string | null
} {
  if (userId === 0) {
    return { name: null, avatarUrl: null, isAgent: false, ownerName: null }
  }
  const user = userMap.get(userId)
  if (!user) {
    return {
      name: DELETED_AUTHOR_NAME,
      avatarUrl: null,
      isAgent: false,
      ownerName: null
    }
  }
  const isAgent = user.kind === "agent"
  return {
    name: user.username,
    avatarUrl: user.avatar_key ? `/api/files/${user.avatar_key}` : null,
    isAgent,
    ownerName: isAgent ? (user.owner_name ?? null) : null
  }
}

/**
 * 页面详情。
 *
 * **不含正文 JSON**：阅读页只吃 HTML / 纯文本 / MD（派生物，D1 里就有），
 * 打开编辑器或要原文时加 `?format=json` 走 R2。
 */
async function toDetail(db: D1Database, prefix: string, row: PageRow) {
  const userIds = [row.created_by, row.updated_by].filter((id) => id > 0)
  const userMap = await findUsersByIds(db, prefix, userIds)
  const createdAuthor = resolveAuthor(row.created_by, userMap)
  const updatedAuthor = resolveAuthor(row.updated_by, userMap)

  return {
    ...toSummary(row),
    spaceId: row.space_id,
    contentHtml: row.content_html,
    contentText: row.content_text,
    contentMd: row.content_md,
    createdBy: row.created_by,
    createdById: row.created_by,
    createdByName: createdAuthor.name,
    createdByAvatarUrl: createdAuthor.avatarUrl,
    createdByIsAgent: createdAuthor.isAgent,
    createdByOwnerName: createdAuthor.ownerName,
    updatedBy: row.updated_by,
    updatedById: row.updated_by,
    updatedByName: updatedAuthor.name,
    updatedByAvatarUrl: updatedAuthor.avatarUrl,
    updatedByIsAgent: updatedAuthor.isAgent,
    updatedByOwnerName: updatedAuthor.ownerName,
    createdAt: row.created_at
  }
}

function isSiteAdmin(c: Context<HonoEnv>): boolean {
  return c.get("role") === "admin"
}

function pageNotFound(c: Context<HonoEnv>) {
  return c.json({ error: "Page not found" }, 404)
}

/** 正文取不到（对象被误删/内容桶不可用/字节坏）：明确 5xx，不把空正文当成正常结果。 */
function contentUnavailable(c: Context<HonoEnv>) {
  return c.json(
    { error: "Page content unavailable", code: "CONTENT_MISSING" },
    500
  )
}

function spaceNotFound(c: Context<HonoEnv>) {
  return c.json({ error: "Space not found", code: "SPACE_NOT_FOUND" }, 404)
}

function forbidden(c: Context<HonoEnv>) {
  return c.json({ error: "Forbidden" }, 403)
}

function defaultSpaceMissing(c: Context<HonoEnv>) {
  return c.json(
    { error: "Default space missing", code: "DEFAULT_SPACE_MISSING" },
    409
  )
}

/** 校验失败 → 契约里的状态码（体积超限 413，其余 400）。 */
function badInput(parsed: Extract<PageContentResult, { ok: false }>) {
  const status = parsed.code === "PAYLOAD_TOO_LARGE" ? 413 : 400
  return {
    status,
    body: {
      error: parsed.error,
      ...(parsed.code ? { code: parsed.code } : {}),
      ...(parsed.limit ? { limit: parsed.limit } : {}),
      ...(parsed.limitBytes !== undefined
        ? { limitBytes: parsed.limitBytes }
        : {}),
      ...(parsed.actualBytes !== undefined
        ? { actualBytes: parsed.actualBytes }
        : {})
    }
  } as const
}

/**
 * 版本正文取不出来的两种口径（查看与回滚共用）：
 * 正文取不到（对象缺失/内容桶不可用/字节坏）→ 500 `CONTENT_MISSING`，与阅读接口同一口径；
 * 正文取到了但渲染不了 → 422 `REVISION_UNRENDERABLE`。
 */
function revisionContentFailed(
  c: Context<HonoEnv>,
  result: Extract<RevisionContentResult, { ok: false }>
) {
  if (result.kind === "unavailable") return contentUnavailable(c)
  return unrenderableRevision(c, result.error)
}

/** 版本的 JSON 能取到、但无法按当前编辑器 schema 渲染 → 422（查看与回滚同一口径）。 */
function unrenderableRevision(c: Context<HonoEnv>, reason: string) {
  return c.json(
    {
      error: `Revision content cannot be rendered: ${reason}`,
      code: "REVISION_UNRENDERABLE"
    },
    422
  )
}

type SpaceTarget =
  | { ok: true; spaceId: number; role: SpaceRole }
  | { ok: false; response: Response }

/** 解析请求里的空间（缺省 = 默认空间），并给出当前用户在该空间的有效角色。 */
async function spaceTarget(
  c: Context<HonoEnv>,
  raw: unknown
): Promise<SpaceTarget> {
  const parsed = readSpaceId(raw)
  if (!parsed.ok) {
    return {
      ok: false,
      response: c.json({ error: "spaceId must be an integer or null" }, 400)
    }
  }

  const prefix = getTablePrefix(c.env)
  let spaceId = parsed.value
  if (!spaceId) {
    const fallback = await findDefaultSpace(c.env.DB, prefix)
    if (!fallback) return { ok: false, response: defaultSpaceMissing(c) }
    spaceId = fallback.id
  }

  const access = await resolveSpaceAccess(
    c.env.DB,
    prefix,
    spaceId,
    c.get("userId"),
    isSiteAdmin(c)
  )
  if (!access) return { ok: false, response: spaceNotFound(c) }
  return { ok: true, spaceId, role: access.role }
}

async function pageSpaceRole(
  c: Context<HonoEnv>,
  page: PageRow
): Promise<SpaceRole | null> {
  return resolveSpaceRole(
    c.env.DB,
    getTablePrefix(c.env),
    page.space_id,
    c.get("userId"),
    isSiteAdmin(c)
  )
}

// ── 列表 ────────────────────────────────────────────────────────────────────

pageRoutes.get("/", async (c) => {
  const target = await spaceTarget(c, c.req.query("spaceId"))
  if (!target.ok) return target.response

  const prefix = getTablePrefix(c.env)
  const rows = await listPageRows(c.env.DB, prefix, target.spaceId)
  const nodes = new Map<
    number,
    ReturnType<typeof toSummary> & { children: unknown[] }
  >()
  for (const row of rows) {
    nodes.set(row.id, { ...toSummary(row), children: [] })
  }
  const roots: unknown[] = []
  for (const row of rows) {
    const node = nodes.get(row.id)
    if (!node) continue
    const parent = row.parent_id ? nodes.get(row.parent_id) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return c.json(roots)
})

interface BatchTrashBody {
  action?: unknown
  ids?: unknown
}

interface BatchTrashResultItem {
  id: number
  ok: boolean
  error?: string
  code?: string
}

// 必须注册在 /:id 之前，否则会被当成 id=trash。
pageRoutes.get("/trash", async (context) => {
  const prefix = getTablePrefix(context.env)
  const rawSpaceId = context.req.query("spaceId")

  let rows: TrashRow[]
  if (rawSpaceId !== undefined && rawSpaceId.trim() !== "") {
    const parsed = readSpaceId(rawSpaceId)
    if (!parsed.ok || parsed.value === null) {
      return context.json({ error: "spaceId must be an integer or null" }, 400)
    }
    const access = await resolveSpaceAccess(
      context.env.DB,
      prefix,
      parsed.value,
      context.get("userId"),
      isSiteAdmin(context)
    )
    if (!access) return spaceNotFound(context)
    rows = await listTrashRoots(context.env.DB, prefix, parsed.value)
  } else if (isSiteAdmin(context)) {
    rows = await listTrashRoots(context.env.DB, prefix)
  } else {
    const userSpaces = await listSpacesForUser(
      context.env.DB,
      prefix,
      context.get("userId")
    )
    if (userSpaces.length === 0) {
      return context.json([])
    }
    const spaceIds = userSpaces.map((space) => space.id)
    rows = await listTrashRoots(context.env.DB, prefix, spaceIds)
  }

  return context.json(
    rows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      title: row.title,
      deletedAt: row.deleted_at,
      updatedAt: row.updated_at,
      spaceId: row.space_id,
      spaceName: row.space_name,
      createdAt: row.created_at,
      childCount: row.child_count ?? 0
    }))
  )
})

const MAX_TRASH_BATCH_IDS = 100
const RESTORE_FTS_CHUNK_SIZE = 40

async function restoreSubtreeWithFts(
  database: D1Database,
  prefix: string,
  pageId: number,
  deletedAt: string,
  now: string
): Promise<void> {
  const rows = await listSubtreeDeletedRows(database, prefix, pageId, deletedAt)
  await database.batch(restoreSubtree(database, prefix, pageId, deletedAt, now))
  // 分批重建 FTS 索引，避免大子树恢复一次性把所有 content_text 塞进单个 db.batch 触发 D1 上限。
  for (let i = 0; i < rows.length; i += RESTORE_FTS_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + RESTORE_FTS_CHUNK_SIZE)
    await database.batch(
      chunk.flatMap((row) =>
        indexPageStatements(database, prefix, {
          id: row.id,
          title: row.title,
          contentText: row.content_text
        })
      )
    )
  }
}

pageRoutes.post("/trash/batch", async (context) => {
  const body = await readJsonBody<BatchTrashBody>(context)
  if (
    !body ||
    (body.action !== "restore" && body.action !== "purge") ||
    !Array.isArray(body.ids)
  ) {
    return context.json(
      { error: "action must be restore or purge, and ids must be an array" },
      400
    )
  }
  if (body.ids.length > MAX_TRASH_BATCH_IDS) {
    return context.json(
      {
        error: `At most ${MAX_TRASH_BATCH_IDS} ids allowed per batch`,
        code: "TOO_MANY_IDS"
      },
      400
    )
  }

  const prefix = getTablePrefix(context.env)
  const database = context.env.DB
  const results: BatchTrashResultItem[] = []

  for (const rawId of body.ids) {
    const pageId =
      typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
        ? rawId
        : typeof rawId === "string"
          ? parseId(rawId)
          : null

    if (pageId === null) {
      const fallbackId =
        typeof rawId === "number" && Number.isSafeInteger(rawId) ? rawId : 0
      results.push({ id: fallbackId, ok: false, error: "Page not found" })
      continue
    }

    const page = await getPageRow(database, prefix, pageId)

    if (body.action === "restore") {
      if (!page?.deleted_at) {
        results.push({ id: pageId, ok: false, error: "Page not found" })
        continue
      }

      const role = await pageSpaceRole(context, page)
      if (!role) {
        results.push({ id: pageId, ok: false, error: "Page not found" })
        continue
      }
      if (!canEditPages(role)) {
        results.push({
          id: pageId,
          ok: false,
          error: "Forbidden",
          code: "FORBIDDEN"
        })
        continue
      }

      if (page.parent_id !== null) {
        const parent = await getPageRow(database, prefix, page.parent_id)
        if (parent?.deleted_at) {
          results.push({
            id: pageId,
            ok: false,
            error: "Restore the parent page first",
            code: "PARENT_DELETED"
          })
          continue
        }
      }

      const now = new Date().toISOString()
      await restoreSubtreeWithFts(
        database,
        prefix,
        page.id,
        page.deleted_at,
        now
      )
      results.push({ id: pageId, ok: true })
    } else {
      if (!page) {
        results.push({ id: pageId, ok: false, error: "Page not found" })
        continue
      }

      const role = await pageSpaceRole(context, page)
      if (!role) {
        results.push({ id: pageId, ok: false, error: "Page not found" })
        continue
      }
      if (!canEditPages(role)) {
        results.push({
          id: pageId,
          ok: false,
          error: "Forbidden",
          code: "FORBIDDEN"
        })
        continue
      }

      if (!page.deleted_at) {
        results.push({
          id: pageId,
          ok: false,
          error: "Page is not in trash",
          code: "PAGE_NOT_DELETED"
        })
        continue
      }

      await database.batch(permanentDeleteSubtree(database, prefix, page.id))
      results.push({ id: pageId, ok: true })
    }
  }

  return context.json({ results })
})

/**
 * 下载 .md（规格 v1.0）：按页面 MD 里有没有**站内图**自动分流。
 *
 * - 无站内图 → 与一期前端产物逐字节一致的 `.md`；
 * - 有站内图 → zip 包：根目录 `<标题>.md` + `images/<basename>`。图从 R2 按 key
 *   直读、逐块流式入包（不读整图），MD 里的站内图链接改写成 `images/<basename>`。
 *
 * 存储版 `content_md` 一字不动（相对化只发生在组装 zip 时）；站外图不抓取、不改写；
 * R2 里已不存在的图不入包、其链接保留原绝对地址，不因个别缺图让整包失败。
 *
 * 权限与 `GET /:id` 同一口径：非成员、页面不存在、已软删一律 404（不泄露空间存在性）。
 */
pageRoutes.get("/:id/download", async (c) => {
  const prefix = getTablePrefix(c.env)
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const row = await getPageRow(c.env.DB, prefix, id)
  if (!row || row.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, row)
  if (!role) return pageNotFound(c)

  const siteOrigin = new URL(c.req.url).origin
  const document = markdownDocument({
    title: row.title,
    contentMd: row.content_md
  })
  const name = cleanPageFilename(row.title)
  const imageKeys = siteImageKeys(document, siteOrigin)
  const embedKeys = siteEmbedKeys(document, siteOrigin)

  if (imageKeys.length === 0 && embedKeys.length === 0) {
    return new Response(document, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": contentDisposition(name, ".md")
      }
    })
  }

  // embed 文件名取自 attrs.name（不是 key 的 basename）：按 content_hash 读内容 JSON
  // 拿 key→name 映射。内容对象缺失时退回 key 的 basename，不因个别 embed 让整包失败。
  let names = new Map<string, string>()
  if (embedKeys.length > 0) {
    try {
      names = embedNames(await readContent(c.env, row.content_hash))
    } catch {
      // 忽略：embedEntryNames 缺 name 时会退回 key 的 basename。
    }
  }

  const imageEntries = imageEntryNames(imageKeys)
  const embedEntries = embedEntryNames(embedKeys, names)
  // 真的进了包的资产：R2 里已经没有的（孤儿清理过）不入包，链接也保持绝对地址。
  const includedImages = new Set<string>()
  const includedEmbeds = new Set<string>()
  const body = zipStream(async (zip) => {
    // 图与 embed 在前、MD 在后：包内 MD 要按「哪些资产真的取到了」决定改写哪些链接，
    // 取不到的资产必须原样保留绝对地址，所以它的字节只能最后写。
    for (const key of imageKeys) {
      const object = await c.env.R2.get(key)
      if (!object) continue
      includedImages.add(key)
      await zip.addBinary(imageLink(imageEntries.get(key)!), object.body)
    }
    for (const key of embedKeys) {
      const object = await c.env.R2.get(key)
      if (!object) continue
      includedEmbeds.add(key)
      await zip.addBinary(embedLink(embedEntries.get(key)!), object.body)
    }
    const markdown = rewriteSiteEmbedLinks(
      rewriteSiteImageLinks(
        document,
        (key) => {
          const entry = imageEntries.get(key)
          return entry && includedImages.has(key) ? entry : null
        },
        siteOrigin
      ),
      (key) => {
        const entry = embedEntries.get(key)
        return entry && includedEmbeds.has(key) ? entry : null
      },
      siteOrigin
    )
    await zip.addText(`${name}.md`, markdown)
  })

  return new Response(body, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition(name, ".zip")
    }
  })
})

pageRoutes.get("/:id", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const row = await getPageRow(db, prefix, id)
  if (!row || row.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, row)
  if (!role) return pageNotFound(c)

  // `?format=json`：编辑器/外部调用要原文，按 content_hash 从内容桶取（热路径不走这里）。
  if (c.req.query("format") === "json") {
    let contentJson: string
    try {
      contentJson = await readContent(c.env, row.content_hash)
    } catch {
      return contentUnavailable(c)
    }
    const detail = await toDetail(db, prefix, row)
    return c.json({ ...detail, contentJson })
  }
  return c.json(await toDetail(db, prefix, row))
})

// ── 写入 ────────────────────────────────────────────────────────────────────

pageRoutes.post("/", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  const parsed = normalizePageInput(body)
  if (!parsed.ok) {
    const { status, body: errorBody } = badInput(parsed)
    return c.json(errorBody, status)
  }

  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  // 根页 = null；空串/纯空白同样按根页处理，绝不把 "" 写进 parent_id。
  const parent = readParentId(body?.parentId)
  if (!parent.ok) {
    return c.json({ error: "parentId must be an integer or null" }, 400)
  }
  const requestedSpace = readSpaceId(body?.spaceId)
  if (!requestedSpace.ok) {
    return c.json({ error: "spaceId must be an integer or null" }, 400)
  }

  let spaceId: number
  const parentId = parent.value
  if (parentId !== null) {
    const parentRow = await getPageRow(db, prefix, parentId)
    // 先判存在性与成员归属再判软删：非成员与不存在统一 404，避免通过 409/404 差异探测父页存在性。
    if (!parentRow) return pageNotFound(c)
    const role = await pageSpaceRole(c, parentRow)
    if (!role) return pageNotFound(c)
    if (!canEditPages(role)) return forbidden(c)
    if (parentRow.deleted_at) {
      return c.json(
        { error: "Parent page is deleted", code: "PARENT_DELETED" },
        409
      )
    }
    if (
      requestedSpace.value !== null &&
      requestedSpace.value !== parentRow.space_id
    ) {
      return c.json(
        {
          error: "Parent page is in another space",
          code: "SPACE_MISMATCH"
        },
        409
      )
    }
    spaceId = parentRow.space_id
  } else {
    const target = await spaceTarget(c, body?.spaceId)
    if (!target.ok) return target.response
    if (!canEditPages(target.role)) return forbidden(c)
    spaceId = target.spaceId
  }

  const row = await createPage(c.env, prefix, {
    spaceId,
    parentId,
    content: parsed.value,
    userId: c.get("userId"),
    now: new Date().toISOString()
  })

  return c.json(await toDetail(db, prefix, row), 201)
})

pageRoutes.put("/:id", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  const parsed = normalizePageInput(body)
  if (!parsed.ok) {
    const { status, body: errorBody } = badInput(parsed)
    return c.json(errorBody, status)
  }

  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const existing = await getPageRow(db, prefix, id)
  if (!existing || existing.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, existing)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  const saved = await savePageContent(c.env, prefix, existing, {
    content: parsed.value,
    userId: c.get("userId"),
    now: new Date().toISOString()
  })
  return c.json(await toDetail(db, prefix, saved))
})

interface TipTapNodeLike {
  type?: unknown
  attrs?: Record<string, unknown>
  content?: unknown
  [key: string]: unknown
}

function findExcalidrawNodes(
  node: unknown,
  sceneKey: string
): Array<Record<string, unknown>> {
  const matches: Array<Record<string, unknown>> = []
  function traverse(curr: unknown) {
    if (!curr || typeof curr !== "object") return
    if (Array.isArray(curr)) {
      for (const item of curr) traverse(item)
      return
    }
    const n = curr as TipTapNodeLike
    if (n.type === "excalidraw" && n.attrs?.sceneKey === sceneKey) {
      if (!n.attrs || typeof n.attrs !== "object") {
        n.attrs = { sceneKey }
      }
      matches.push(n.attrs)
    }
    if (Array.isArray(n.content)) {
      for (const child of n.content) {
        traverse(child)
      }
    }
  }
  traverse(node)
  return matches
}

pageRoutes.post("/:id/canvas-preview", async (c) => {
  const body = await readJsonBody<{
    sceneKey?: unknown
    previewKey?: unknown
  }>(c)
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json(
      { error: "Invalid request body", code: "INVALID_REQUEST_BODY" },
      400
    )
  }
  const { sceneKey, previewKey } = body
  if (typeof sceneKey !== "string" || !SCENE_KEY_RE.test(sceneKey)) {
    return c.json({ error: "Invalid sceneKey", code: "INVALID_SCENE_KEY" }, 400)
  }
  if (typeof previewKey !== "string" || !PREVIEW_KEY_RE.test(previewKey)) {
    return c.json(
      { error: "Invalid previewKey", code: "INVALID_PREVIEW_KEY" },
      400
    )
  }

  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)

  const existing = await getPageRow(db, prefix, id)
  if (!existing || existing.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, existing)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  for (let attempt = 0; attempt < 2; attempt++) {
    const page = attempt === 0 ? existing : await getPageRow(db, prefix, id)
    if (!page || page.deleted_at) return pageNotFound(c)

    let contentJsonStr: string
    try {
      contentJsonStr = await readContent(c.env, page.content_hash)
    } catch {
      return contentUnavailable(c)
    }

    let doc: unknown
    try {
      doc = JSON.parse(contentJsonStr)
    } catch {
      return contentUnavailable(c)
    }

    const matches = findExcalidrawNodes(doc, sceneKey)
    if (matches.length === 0) {
      return c.json(
        { error: "Canvas block not found in page", code: "CANVAS_NOT_FOUND" },
        404
      )
    }

    const allFilled = matches.every(
      (attrs) =>
        typeof attrs.previewKey === "string" && attrs.previewKey.length > 0
    )
    if (allFilled) {
      return c.json({
        ok: true,
        status: "already_filled",
        sceneKey,
        previewKey: String(matches[0].previewKey)
      })
    }

    for (const attrs of matches) {
      attrs.previewKey = previewKey
    }

    const newJson = JSON.stringify(doc)
    const jsonBytes = utf8Length(newJson)
    if (jsonBytes > MAX_JSON_BYTES) {
      const { status, body: errorBody } = badInput({
        ok: false,
        error: "Payload too large",
        code: "PAYLOAD_TOO_LARGE",
        limit: "MAX_JSON_BYTES",
        limitBytes: MAX_JSON_BYTES,
        actualBytes: jsonBytes
      })
      return c.json(errorBody, status)
    }

    let safeHtml: string
    let plainText: string
    let newMd: string
    try {
      const parsedDoc = parseTiptapDoc(doc)
      safeHtml = sanitizePageHtml(renderTiptapDoc(parsedDoc))
      plainText = toPlainText(docToPlainText(parsedDoc))
      newMd = derivePageMarkdown(newJson, plainText)
    } catch (err) {
      return c.json(
        {
          error: `Content cannot be rendered: ${err instanceof Error ? err.message : String(err)}`,
          code: "INVALID_CONTENT_JSON"
        },
        400
      )
    }

    const oversized = checkOutputSize(safeHtml, plainText, newMd)
    if (oversized && !oversized.ok) {
      const { status, body: errorBody } = badInput(oversized)
      return c.json(errorBody, status)
    }

    const newHash = await hashContent(newJson)
    await putContentHashed(c.env, newHash, newJson)

    const updateRes = await updatePageCanvasPreview(db, prefix, {
      id: page.id,
      oldHash: page.content_hash,
      newHash,
      contentHtml: safeHtml,
      contentMd: newMd
    }).run()

    if (updateRes.meta.changes > 0) {
      return c.json({
        ok: true,
        status: "updated",
        sceneKey,
        previewKey
      })
    }
  }

  return c.json(
    { error: "Concurrent update collision", code: "CONCURRENT_COLLISION" },
    409
  )
})

pageRoutes.post("/:id/move", async (c) => {
  const body = await readJsonBody<{
    parentId?: unknown
    sortOrder?: number
    spaceId?: unknown
  }>(c)
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page || page.deleted_at) return pageNotFound(c)

  const sourceRole = await pageSpaceRole(c, page)
  if (!sourceRole) return pageNotFound(c)
  if (!canEditPages(sourceRole)) return forbidden(c)

  // move 的 spaceId 缺省是「当前页面所在空间」，不是默认空间。
  const requestedSpace = readSpaceId(body?.spaceId)
  if (!requestedSpace.ok) {
    return c.json({ error: "spaceId must be an integer or null" }, 400)
  }
  const targetSpaceId = requestedSpace.value ?? page.space_id
  const targetAccess = await resolveSpaceAccess(
    c.env.DB,
    prefix,
    targetSpaceId,
    c.get("userId"),
    isSiteAdmin(c)
  )
  if (!targetAccess) return spaceNotFound(c)
  if (!canEditPages(targetAccess.role)) return forbidden(c)

  // 跨空间且未指定父页 → 挂到目标空间根；同空间缺省 → 保持当前父页。
  const rawParent =
    body?.parentId === undefined
      ? targetSpaceId === page.space_id
        ? page.parent_id
        : null
      : body.parentId
  const parent = readParentId(rawParent)
  if (!parent.ok) {
    return c.json({ error: "parentId must be an integer or null" }, 400)
  }

  const requested =
    typeof body?.sortOrder === "number" && Number.isFinite(body.sortOrder)
      ? Math.trunc(body.sortOrder)
      : null

  const outcome = await applyPageMove(c.env, prefix, page, {
    targetSpaceId,
    parentId: parent.value,
    index: requested,
    now: new Date().toISOString(),
    actor: { userId: c.get("userId"), siteAdmin: isSiteAdmin(c) }
  })
  if (!outcome.ok) {
    switch (outcome.error) {
      case "parent_not_visible":
        return pageNotFound(c)
      case "parent_not_found":
      case "parent_deleted":
        return c.json(
          { error: "Parent page is deleted", code: "PARENT_DELETED" },
          409
        )
      case "parent_in_other_space":
        return c.json(
          {
            error: "Parent page is in another space",
            code: "SPACE_MISMATCH"
          },
          409
        )
      case "page_move_cycle":
        return c.json(
          {
            error: "Cannot move a page into its own subtree",
            code: "PAGE_MOVE_CYCLE"
          },
          409
        )
    }
  }

  return c.json({ success: true })
})

// ── 删除 / 恢复 ─────────────────────────────────────────────────────────────

pageRoutes.delete("/:id", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page || page.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  const now = new Date().toISOString()
  await db.batch(softDeleteSubtree(db, prefix, page.id, now))
  return c.json({ success: true })
})

pageRoutes.post("/:id/restore", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page?.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  if (page.parent_id !== null) {
    const parent = await getPageRow(db, prefix, page.parent_id)
    if (parent?.deleted_at) {
      return c.json(
        { error: "Restore the parent page first", code: "PARENT_DELETED" },
        409
      )
    }
  }

  const now = new Date().toISOString()
  await restoreSubtreeWithFts(db, prefix, page.id, page.deleted_at, now)
  return c.json({ success: true })
})

pageRoutes.delete("/:id/permanent", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  if (!page.deleted_at) {
    return c.json(
      { error: "Page is not in trash", code: "PAGE_NOT_DELETED" },
      409
    )
  }
  await db.batch(permanentDeleteSubtree(db, prefix, page.id))
  return c.json({ success: true })
})

// ── 版本 ────────────────────────────────────────────────────────────────────

pageRoutes.get("/:id/revisions", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)

  const rows = await listRevisions(db, prefix, page.id)
  const viaByRevId = await findAuditClientsByRevisionIds(
    db,
    prefix,
    rows.map((r) => r.id)
  )
  return c.json(
    rows.map((row) => ({
      versionNo: row.version_no,
      title: row.title,
      editorId: row.editor_id,
      editorName: row.editor_username ?? null,
      viaClientName: viaByRevId.get(row.id) ?? null,
      createdAt: row.created_at
    }))
  )
})

pageRoutes.get("/:id/revisions/:versionNo", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  const versionNo = parseId(c.req.param("versionNo"))
  if (id === null || versionNo === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)

  const revision = await getRevision(db, prefix, page.id, versionNo)
  if (!revision) return c.json({ error: "Revision not found" }, 404)

  // 版本行只有 JSON 指针，HTML/纯文本在这里按需生成。
  const content = await revisionContent(c.env, revision)
  if (!content.ok) return revisionContentFailed(c, content)
  return c.json({
    versionNo: revision.version_no,
    pageId: revision.page_id,
    title: revision.title,
    contentJson: content.value.contentJson,
    contentHtml: content.value.contentHtml,
    contentText: content.value.contentText,
    editorId: revision.editor_id,
    createdAt: revision.created_at
  })
})

pageRoutes.post("/:id/revisions/:versionNo/restore", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  const versionNo = parseId(c.req.param("versionNo"))
  if (id === null || versionNo === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page || page.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  const revision = await getRevision(db, prefix, page.id, versionNo)
  if (!revision) return c.json({ error: "Revision not found" }, 404)

  const content = await revisionContent(c.env, revision)
  if (!content.ok) return revisionContentFailed(c, content)

  // 回滚写回同一份内容：哈希不变（同对象复用，不复制字节），只追加一条新版本。
  const saved = await savePageContent(c.env, prefix, page, {
    content: content.value,
    userId: c.get("userId"),
    now: new Date().toISOString()
  })
  return c.json(await toDetail(db, prefix, saved))
})

/**
 * 删一条历史版本（按「第 N 版」寻址）。
 *
 * 权限与回滚同档（`canEditPages`）——只读成员连入口带接口一起掉；非成员按不存在处
 * 理（404，不泄露该页属于哪个空间）。每页最新一条是当前内容的快照，一律拒删。
 * 删的只是版本行：`pages` 当前内容、FTS、内容对象都不动（孤儿对象归月度 GC 判定）。
 */
pageRoutes.delete("/:id/revisions/:versionNo", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  const versionNo = parseId(c.req.param("versionNo"))
  if (id === null || versionNo === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page || page.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  // 「最新一条不许删」写在 DELETE 自己的 WHERE 里（见 deleteRevision）：不存在先读后写的
  // 时间窗，并发保存/回滚也删不到刚写进去的那条。删 0 行才回头查一次，只为在 409
  // 与 404 之间选一个准确答复。
  const deleted = await deleteRevision(db, prefix, page.id, versionNo)
  if (deleted > 0) return c.json({ success: true })

  const latest = await latestVersionNo(db, prefix, page.id)
  if (latest === versionNo) {
    return c.json(
      {
        error: "Cannot delete the latest revision",
        code: "REVISION_IS_LATEST"
      },
      409
    )
  }
  return c.json({ error: "Revision not found" }, 404)
})

/**
 * 按页批量删版本：只留最新一条，其余全删（与保留数同一套排序口径）。
 */
pageRoutes.post("/:id/revisions/prune", async (c) => {
  const prefix = getTablePrefix(c.env)
  const db = c.env.DB
  const id = parseId(c.req.param("id"))
  if (id === null) return pageNotFound(c)
  const page = await getPageRow(db, prefix, id)
  if (!page || page.deleted_at) return pageNotFound(c)

  const role = await pageSpaceRole(c, page)
  if (!role) return pageNotFound(c)
  if (!canEditPages(role)) return forbidden(c)

  const result = await trimPageRevisionStatement(db, prefix, page.id, 1).run()
  return c.json({ deleted: result.meta.changes })
})
