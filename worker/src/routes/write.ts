/**
 * 写接口（二期规格 §3.2 + 三期 §4）：外部连接器用的四个写端点与一个图片上传端点。
 *
 * 鉴权只认读写令牌（`Authorization: Bearer`，见 middleware/write-token.ts）；会话
 * Cookie、只读令牌与导入令牌在这里一律 401（表隔离）。
 *
 * 权限与站内同一口径，再叠一层令牌空间范围：目标空间内令牌主人须有 `editor` 及以上
 * 角色（站点管理员恒算空间 admin）且该空间在令牌范围内；任何不满足一律 404，不泄露
 * 存在性（规格 §2.5）。写入全部复用站内唯一写路径：`normalizeImportedContent` →
 * `createPage` / `savePageContent` / `renamePage`，移动与软删复用 `applyPageMove` /
 * `softDeleteSubtree`——没有第二套写法。
 *
 * 正文只收 TipTap JSON（`content_json`，字符串或对象均可），**本期不收 Markdown**
 * （规格 §3.3）：服务端没有 md→JSON 转换链，调用方自行转换。
 *
 * 请求体与响应字段一律 snake_case：这是本仓 camelCase 通则的唯一例外，按冻结契约
 * 逐字使用（见 docs/api-contract.md「读写接口」），别在实现里顺手改成 camelCase。
 */
import { Hono } from "hono"
import type { Context } from "hono"
import {
  getPageRow,
  softDeleteSubtree,
  type PageRow
} from "../db/queries/pages"
import { latestVersionNo } from "../db/queries/revisions"
import { findDefaultSpace, isSpaceSlugTaken } from "../db/queries/spaces"
import { readContent } from "../core/content-store"
import {
  canEditPages,
  normalizeSpaceDescription,
  normalizeSpaceName,
  resolveSpaceRole
} from "../core/space-access"
import { tokenScopeAllows, type TokenScope } from "../core/token-scope"
import { createSpace } from "../core/space-create"
import {
  createPage,
  renamePageWithRevision,
  savePageContent
} from "../core/page-write"
import { applyPageMove } from "../core/page-move"
import {
  appendMarkdownToTiptapDoc,
  appendNodesToTiptapDoc,
  MarkdownConvertError
} from "../lib/markdown-to-tiptap"
import {
  normalizeImportedContent,
  normalizePageTitle,
  type PageContentResult
} from "../lib/page-input"
import { toPlainText } from "../lib/sanitize"
import { isValidSpaceSlug } from "../lib/slug"
import {
  parseId,
  readIdInput,
  readJsonBody,
  readParentId,
  readSpaceId
} from "../lib/http"
import { handleEmbedUpload, handleImageUpload } from "../lib/upload"
import { getTablePrefix } from "../lib/table-prefix"
import { writeTokenMiddleware } from "../middleware/write-token"
import type { HonoEnv } from "../types"

export const writeRoutes = new Hono<HonoEnv>()

/** 批量移动 / 批量删除单次请求上限。 */
export const MAX_WRITE_BATCH_ITEMS = 100

// 整段只认读写令牌：会话 Cookie 与另外两种令牌都进不来（职责分离 + 表隔离）。
writeRoutes.use("*", writeTokenMiddleware)

function pageNotFound(c: Context<HonoEnv>) {
  return c.json({ error: "Page not found" }, 404)
}

function spaceNotFound(c: Context<HonoEnv>) {
  return c.json({ error: "Space not found", code: "SPACE_NOT_FOUND" }, 404)
}

function invalidBody(c: Context<HonoEnv>) {
  return c.json({ error: "Invalid request body" }, 400)
}

/** 建页/改页/追加的元信息（含 version_no，与 MCP 对齐）。 */
function pageMeta(row: PageRow, versionNo: number) {
  return {
    id: row.id,
    space_id: row.space_id,
    parent_id: row.parent_id,
    sort_order: row.sort_order,
    title: toPlainText(row.title),
    version_no: versionNo,
    updated_at: row.updated_at
  }
}

async function currentPageVersionNo(
  db: D1Database,
  prefix: string,
  pageId: number
): Promise<number> {
  return (await latestVersionNo(db, prefix, pageId)) ?? 1
}

/**
 * 乐观锁前置条件校验（R3，语义与 MCP 对齐）：
 * 支持可选 `expected_version_no`（正整数）与 `expected_updated_at`（字符串）；
 * 均省略则走最后写入胜出；任一不匹配回 409 并携带当前 `current_version_no` 与
 * `current_updated_at`，不修改页面。
 */
async function checkConcurrencyPrecondition(
  c: Context<HonoEnv>,
  prefix: string,
  row: PageRow,
  body: Record<string, unknown>
): Promise<
  { ok: true; currentVersionNo: number } | { ok: false; response: Response }
> {
  const hasExpectedVersion = body.expected_version_no !== undefined
  const hasExpectedUpdatedAt = body.expected_updated_at !== undefined

  let expectedVersion: number | null = null
  if (hasExpectedVersion) {
    const raw = body.expected_version_no
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
      return {
        ok: false,
        response: c.json(
          { error: "expected_version_no must be a positive integer" },
          400
        )
      }
    }
    expectedVersion = raw
  }

  let expectedUpdatedAt: string | null = null
  if (hasExpectedUpdatedAt) {
    if (
      typeof body.expected_updated_at !== "string" ||
      body.expected_updated_at.trim() === ""
    ) {
      return {
        ok: false,
        response: c.json(
          { error: "expected_updated_at must be a non-empty string" },
          400
        )
      }
    }
    expectedUpdatedAt = body.expected_updated_at
  }

  const currentVersionNo = await currentPageVersionNo(c.env.DB, prefix, row.id)

  if (expectedVersion !== null && expectedVersion !== currentVersionNo) {
    return {
      ok: false,
      response: c.json(
        {
          error: "Version conflict",
          code: "VERSION_CONFLICT",
          current_version_no: currentVersionNo,
          current_updated_at: row.updated_at
        },
        409
      )
    }
  }

  if (expectedUpdatedAt !== null && expectedUpdatedAt !== row.updated_at) {
    return {
      ok: false,
      response: c.json(
        {
          error: "Version conflict",
          code: "VERSION_CONFLICT",
          current_version_no: currentVersionNo,
          current_updated_at: row.updated_at
        },
        409
      )
    }
  }

  return { ok: true, currentVersionNo }
}

/** 校验失败 → 契约状态码（体积超限 413，其余 400），与站内同一映射。 */
function contentError(
  c: Context<HonoEnv>,
  parsed: Extract<PageContentResult, { ok: false }>
) {
  const status = parsed.code === "PAYLOAD_TOO_LARGE" ? 413 : 400
  return c.json(
    {
      error: parsed.error,
      ...(parsed.code ? { code: parsed.code } : {}),
      ...(parsed.limit ? { limit: parsed.limit } : {}),
      ...(parsed.limitBytes !== undefined
        ? { limitBytes: parsed.limitBytes }
        : {}),
      ...(parsed.actualBytes !== undefined
        ? { actualBytes: parsed.actualBytes }
        : {})
    },
    status
  )
}

/** 当前请求的令牌范围（`null` = 不限制；中间件已按令牌行读好）。 */
function tokenScope(c: Context<HonoEnv>): TokenScope {
  return c.get("tokenScope")
}

/** 空间可写 = 在令牌范围内 + 令牌主人有 `editor` 及以上角色；两者缺一按不存在处理。 */
async function canWriteSpace(
  c: Context<HonoEnv>,
  scope: TokenScope,
  spaceId: number
): Promise<boolean> {
  if (!tokenScopeAllows(scope, spaceId)) return false
  const role = await resolveSpaceRole(
    c.env.DB,
    getTablePrefix(c.env),
    spaceId,
    c.get("userId"),
    c.get("role") === "admin"
  )
  return canEditPages(role)
}

interface WritablePage {
  row: PageRow
  scope: TokenScope
}

/** 取当前令牌可写的页面：不存在/已软删/范围外/无写权一律 null（调用方回 404）。 */
async function loadWritablePage(
  c: Context<HonoEnv>,
  rawId: string | undefined
): Promise<WritablePage | null> {
  const id = parseId(rawId)
  if (id === null) return null
  const row = await getPageRow(c.env.DB, getTablePrefix(c.env), id)
  if (!row || row.deleted_at) return null
  const scope = tokenScope(c)
  if (!(await canWriteSpace(c, scope, row.space_id))) return null
  return { row, scope }
}

/**
 * POST /api/write/files：写接口的图片上传。
 *
 * - 校验与 R2 落盘复用 `lib/upload.ts` 的 `handleImageUpload`（与 `/api/import/files`
 *   同一份实现、同一响应形状），不另写一套；落 `pages/`（正文图目录）——与插件的
 *   `imports/` 分开，且该前缀已在图片白名单内，页面正文引用不会被消毒剥掉。
 * - 上传没有空间维度，不查令牌范围（引用它的页面写入仍走页面级范围与角色校验）。
 * - 鉴权与限流零改动：整段已挂 `writeTokenMiddleware`，只认 `kind = write` 的令牌，
 *   调用计入现有 `write` 桶。
 */
writeRoutes.post("/files", (c) =>
  handleImageUpload(c, c.get("userId"), "pages")
)

/**
 * POST /api/write/files/embeds：写接口的 embed 上传。
 *
 * - 校验与 R2 落盘复用 `lib/upload.ts` 的 `handleEmbedUpload`（与会话路径
 *   `/api/files/embeds` 同一份实现、同一响应形状），落 `embeds/` 目录；
 *   `.html` ≤1MB、UUID key，不做消毒——安全在「下发 + 渲染隔离」两层。
 * - 上传没有空间维度，不查令牌范围（引用它的页面写入仍走页面级范围与角色校验）。
 * - 鉴权与限流零改动：整段已挂 `writeTokenMiddleware`，只认 `kind = write` 的令牌，
 *   调用计入现有 `write` 桶；read 令牌、无编辑角色照旧被中间件拒之门外。
 */
writeRoutes.post("/files/embeds", (c) => handleEmbedUpload(c, c.get("userId")))

/**
 * POST /api/write/pages：建页。
 *
 * `space_id` 缺省落默认空间（与导入接口同口径），`parent_id` 缺省为根级；新页永远
 * 排同级末尾（`createPage` 里的 `maxSortOrder` + 1）。父页必须与目标空间一致。
 */
writeRoutes.post("/pages", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return invalidBody(c)
  }

  // 便宜的入参归一先做：类型错直接 400，不付查询与渲染成本。
  const parent = readParentId(body.parent_id)
  if (!parent.ok) {
    return c.json({ error: "parent_id must be an integer or null" }, 400)
  }
  const requestedSpace = readSpaceId(body.space_id)
  if (!requestedSpace.ok) {
    return c.json({ error: "space_id must be an integer" }, 400)
  }

  const prefix = getTablePrefix(c.env)
  const scope = tokenScope(c)

  let spaceId = requestedSpace.value
  if (spaceId === null) {
    const fallback = await findDefaultSpace(c.env.DB, prefix)
    if (!fallback) {
      return c.json(
        { error: "Default space missing", code: "DEFAULT_SPACE_MISSING" },
        409
      )
    }
    spaceId = fallback.id
  }
  if (!(await canWriteSpace(c, scope, spaceId))) return spaceNotFound(c)

  const parentId = parent.value
  if (parentId !== null) {
    const parentRow = await getPageRow(c.env.DB, prefix, parentId)
    // 不存在 / 范围外 / 看不见的父页一律按不存在处理，不泄露它属于哪个空间。
    if (!parentRow) return pageNotFound(c)
    if (!(await canWriteSpace(c, scope, parentRow.space_id))) {
      return pageNotFound(c)
    }
    if (parentRow.deleted_at) {
      return c.json(
        { error: "Parent page is deleted", code: "PARENT_DELETED" },
        409
      )
    }
    if (parentRow.space_id !== spaceId) {
      return c.json(
        { error: "Parent page is in another space", code: "SPACE_MISMATCH" },
        409
      )
    }
  }

  const parsed = normalizeImportedContent({
    title: body.title,
    contentJson: body.content_json
  })
  if (!parsed.ok) return contentError(c, parsed)

  const row = await createPage(c.env, prefix, {
    spaceId,
    parentId,
    content: parsed.value,
    userId: c.get("userId"),
    now: new Date().toISOString()
  })
  return c.json(pageMeta(row, 1), 201)
})

interface BatchMoveResultItem {
  id: number
  ok: boolean
  space_id?: number
  parent_id?: number | null
  sort_order?: number
  updated_at?: string
  status?: number
  error?: string
  code?: string
}

/**
 * POST /api/write/pages/batch-move：批量移动页面（R7）。
 *
 * 按提交顺序逐项执行（支持同空间排序与跨空间移动），部分失败不回滚已成功项，
 * 并在 `results` 中逐项返回成功结果或失败原因。单批最多 100 项。
 */
writeRoutes.post("/pages/batch-move", async (c) => {
  const body = await readJsonBody<{ items?: unknown }>(c)
  if (
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !Array.isArray(body.items) ||
    body.items.length === 0
  ) {
    return c.json({ error: "items must be a non-empty array" }, 400)
  }
  if (body.items.length > MAX_WRITE_BATCH_ITEMS) {
    return c.json(
      {
        error: `At most ${MAX_WRITE_BATCH_ITEMS} items allowed per batch`,
        code: "TOO_MANY_ITEMS"
      },
      400
    )
  }

  const prefix = getTablePrefix(c.env)
  const scope = tokenScope(c)
  const actor = {
    userId: c.get("userId"),
    siteAdmin: c.get("role") === "admin"
  }
  const results: BatchMoveResultItem[] = []

  for (const rawItem of body.items) {
    if (
      rawItem === null ||
      typeof rawItem !== "object" ||
      Array.isArray(rawItem)
    ) {
      results.push({
        id: 0,
        ok: false,
        status: 400,
        error: "Invalid move item"
      })
      continue
    }
    const item = rawItem as Record<string, unknown>
    const id = readIdInput(item.id)
    if (!id) {
      const fallbackId =
        typeof item.id === "number" && Number.isSafeInteger(item.id)
          ? item.id
          : 0
      results.push({
        id: fallbackId,
        ok: false,
        status: 400,
        error: "id must be a positive integer"
      })
      continue
    }

    if (item.parent_id === undefined) {
      results.push({
        id,
        ok: false,
        status: 400,
        error: "parent_id is required"
      })
      continue
    }
    const parent = readParentId(item.parent_id)
    if (!parent.ok) {
      results.push({
        id,
        ok: false,
        status: 400,
        error: "parent_id must be an integer or null"
      })
      continue
    }
    const index = item.index
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      results.push({
        id,
        ok: false,
        status: 400,
        error: "index must be a non-negative integer"
      })
      continue
    }
    const requestedSpace = readSpaceId(item.space_id)
    if (!requestedSpace.ok) {
      results.push({
        id,
        ok: false,
        status: 400,
        error: "space_id must be an integer"
      })
      continue
    }

    const row = await getPageRow(c.env.DB, prefix, id)
    if (
      !row ||
      row.deleted_at ||
      !(await canWriteSpace(c, scope, row.space_id))
    ) {
      results.push({ id, ok: false, status: 404, error: "Page not found" })
      continue
    }

    const targetSpaceId = requestedSpace.value ?? row.space_id
    if (!(await canWriteSpace(c, scope, targetSpaceId))) {
      results.push({
        id,
        ok: false,
        status: 404,
        error: "Space not found",
        code: "SPACE_NOT_FOUND"
      })
      continue
    }

    if (parent.value !== null) {
      const parentRow = await getPageRow(c.env.DB, prefix, parent.value)
      if (parentRow && !tokenScopeAllows(scope, parentRow.space_id)) {
        results.push({ id, ok: false, status: 404, error: "Page not found" })
        continue
      }
    }

    const outcome = await applyPageMove(c.env, prefix, row, {
      targetSpaceId,
      parentId: parent.value,
      index,
      now: new Date().toISOString(),
      actor
    })
    if (!outcome.ok) {
      switch (outcome.error) {
        case "parent_not_visible":
          results.push({ id, ok: false, status: 404, error: "Page not found" })
          break
        case "parent_not_found":
        case "parent_deleted":
          results.push({
            id,
            ok: false,
            status: 409,
            error: "Parent page is deleted",
            code: "PARENT_DELETED"
          })
          break
        case "parent_in_other_space":
          results.push({
            id,
            ok: false,
            status: 409,
            error: "Parent page is in another space",
            code: "SPACE_MISMATCH"
          })
          break
        case "page_move_cycle":
          results.push({
            id,
            ok: false,
            status: 409,
            error: "Cannot move a page into its own subtree",
            code: "PAGE_MOVE_CYCLE"
          })
          break
      }
      continue
    }

    const moved = (await getPageRow(c.env.DB, prefix, row.id)) ?? row
    results.push({
      id: moved.id,
      ok: true,
      space_id: moved.space_id,
      parent_id: moved.parent_id,
      sort_order: moved.sort_order,
      updated_at: moved.updated_at
    })
  }

  return c.json({ results })
})

interface BatchDeleteResultItem {
  id: number
  ok: boolean
  status?: number
  error?: string
}

/**
 * POST /api/write/pages/batch-delete：批量软删除页面（R7）。
 *
 * 按提交顺序逐项软删（连同子树进回收站），部分失败不回滚已成功项，
 * 并在 `results` 中逐项标明成败原因。单批最多 100 项。
 */
writeRoutes.post("/pages/batch-delete", async (c) => {
  const body = await readJsonBody<{ ids?: unknown }>(c)
  if (
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !Array.isArray(body.ids) ||
    body.ids.length === 0
  ) {
    return c.json({ error: "ids must be a non-empty array" }, 400)
  }
  if (body.ids.length > MAX_WRITE_BATCH_ITEMS) {
    return c.json(
      {
        error: `At most ${MAX_WRITE_BATCH_ITEMS} ids allowed per batch`,
        code: "TOO_MANY_ITEMS"
      },
      400
    )
  }

  const prefix = getTablePrefix(c.env)
  const scope = tokenScope(c)
  const results: BatchDeleteResultItem[] = []

  for (const rawId of body.ids) {
    const id = readIdInput(rawId)
    if (!id) {
      const fallbackId =
        typeof rawId === "number" && Number.isSafeInteger(rawId) ? rawId : 0
      results.push({
        id: fallbackId,
        ok: false,
        status: 400,
        error: "id must be a positive integer"
      })
      continue
    }

    const row = await getPageRow(c.env.DB, prefix, id)
    if (
      !row ||
      row.deleted_at ||
      !(await canWriteSpace(c, scope, row.space_id))
    ) {
      results.push({ id, ok: false, status: 404, error: "Page not found" })
      continue
    }

    const now = new Date().toISOString()
    await c.env.DB.batch(softDeleteSubtree(c.env.DB, prefix, row.id, now))
    results.push({ id, ok: true })
  }

  return c.json({ results })
})

/**
 * PUT /api/write/pages/:id：改标题和/或改正文。
 *
 * - 支持可选乐观锁 `expected_version_no` / `expected_updated_at`（不匹配回 409，带当前版本信息）。
 * - 只给 `title` 走 `renamePageWithRevision`（不读 R2、不碰正文，富节点安全；标题确有变化时
 *   写入一条版本记录并递增 `version_no`，与 MCP `update_page` 对齐）。
 * - 只给 `content_json` 沿用现存标题；正文与标题均无变化时不写库、不追加版本。
 */
writeRoutes.put("/pages/:id", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return invalidBody(c)
  }

  const loaded = await loadWritablePage(c, c.req.param("id"))
  if (!loaded) return pageNotFound(c)
  const { row } = loaded

  const hasTitle = body.title !== undefined
  const hasContent = body.content_json !== undefined
  if (!hasTitle && !hasContent) {
    return c.json({ error: "title or content_json required" }, 400)
  }

  const prefix = getTablePrefix(c.env)
  const precondition = await checkConcurrencyPrecondition(c, prefix, row, body)
  if (!precondition.ok) return precondition.response

  const userId = c.get("userId")
  const now = new Date().toISOString()

  if (!hasContent) {
    if (typeof body.title !== "string") {
      return c.json({ error: "Title required" }, 400)
    }
    const title = normalizePageTitle(body.title)
    if (!title) {
      return c.json({ error: "Title must be 1-255 characters" }, 400)
    }
    const renamed = await renamePageWithRevision(c.env, prefix, row, {
      title,
      userId,
      now
    })
    if (renamed.notFound) return pageNotFound(c)
    const versionNo = renamed.changed
      ? await currentPageVersionNo(c.env.DB, prefix, renamed.page.id)
      : precondition.currentVersionNo
    return c.json(pageMeta(renamed.page, versionNo))
  }

  const parsed = normalizeImportedContent({
    title: hasTitle ? body.title : row.title,
    contentJson: body.content_json
  })
  if (!parsed.ok) return contentError(c, parsed)

  const saved = await savePageContent(c.env, prefix, row, {
    content: parsed.value,
    userId,
    now,
    recordTitleOnlyRevision: true
  })
  const versionNo = await currentPageVersionNo(c.env.DB, prefix, saved.id)
  return c.json(pageMeta(saved, versionNo))
})

/**
 * POST /api/write/pages/:id/append：文末追加（R6，语义与 MCP `append_content` 对齐）。
 *
 * - 请求体传 `markdown`（非空字符串）或 `content_json`（TipTap 块节点、节点数组或 doc）二选一；
 * - 支持可选乐观锁 `expected_version_no` / `expected_updated_at`（冲突回 409）；
 * - 不触碰既有节点，含 excalidraw / htmlEmbed / 合并表格等富节点的页面均可安全追加。
 */
writeRoutes.post("/pages/:id/append", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return invalidBody(c)
  }

  const loaded = await loadWritablePage(c, c.req.param("id"))
  if (!loaded) return pageNotFound(c)
  const { row } = loaded

  const hasMarkdown = body.markdown !== undefined
  const hasJson = body.content_json !== undefined
  if (!hasMarkdown && !hasJson) {
    return c.json({ error: "markdown or content_json required" }, 400)
  }
  if (hasMarkdown && hasJson) {
    return c.json(
      { error: "Provide either markdown or content_json, not both" },
      400
    )
  }
  if (
    hasMarkdown &&
    (typeof body.markdown !== "string" || body.markdown.trim() === "")
  ) {
    return c.json({ error: "markdown must be a non-empty string" }, 400)
  }

  const prefix = getTablePrefix(c.env)
  const precondition = await checkConcurrencyPrecondition(c, prefix, row, body)
  if (!precondition.ok) return precondition.response

  let existingJson: string
  try {
    existingJson = await readContent(c.env, row.content_hash)
  } catch {
    return c.json(
      { error: "Page content unavailable", code: "CONTENT_MISSING" },
      500
    )
  }

  let mergedDoc: unknown
  try {
    mergedDoc = hasMarkdown
      ? appendMarkdownToTiptapDoc(existingJson, body.markdown as string)
      : appendNodesToTiptapDoc(existingJson, body.content_json)
  } catch (err) {
    const message =
      err instanceof MarkdownConvertError
        ? err.message
        : "Failed to append content"
    return c.json(
      {
        error: message,
        code: hasMarkdown ? "MARKDOWN_CONVERT_FAILED" : "INVALID_CONTENT_JSON"
      },
      400
    )
  }

  const parsed = normalizeImportedContent({
    title: row.title,
    contentJson: mergedDoc
  })
  if (!parsed.ok) return contentError(c, parsed)

  const saved = await savePageContent(c.env, prefix, row, {
    content: parsed.value,
    userId: c.get("userId"),
    now: new Date().toISOString()
  })
  const versionNo = await currentPageVersionNo(c.env.DB, prefix, saved.id)
  return c.json(pageMeta(saved, versionNo))
})

/**
 * POST /api/write/pages/:id/move：移动（含跨空间移动，R1）。
 *
 * 语义与站内 move 完全一致（`applyPageMove` 同一份代码）。`space_id` 缺省为当前页
 * 所在空间；跨空间移动要求源、目标空间都通过写权判定（无权限一律 404，不泄露存在性），
 * 整棵后代子树一起改空间。支持可选 `expected_version_no` / `expected_updated_at`。
 * 成功返回 `{ success: true, id, space_id, parent_id, sort_order, updated_at }`。
 */
writeRoutes.post("/pages/:id/move", async (c) => {
  const body = await readJsonBody<Record<string, unknown>>(c)
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return invalidBody(c)
  }

  const loaded = await loadWritablePage(c, c.req.param("id"))
  if (!loaded) return pageNotFound(c)
  const { row, scope } = loaded

  if (body.parent_id === undefined) {
    return c.json({ error: "parent_id is required" }, 400)
  }
  const parent = readParentId(body.parent_id)
  if (!parent.ok) {
    return c.json({ error: "parent_id must be an integer or null" }, 400)
  }
  const index = body.index
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
    return c.json({ error: "index must be a non-negative integer" }, 400)
  }
  const requestedSpace = readSpaceId(body.space_id)
  if (!requestedSpace.ok) {
    return c.json({ error: "space_id must be an integer" }, 400)
  }

  const prefix = getTablePrefix(c.env)
  const precondition = await checkConcurrencyPrecondition(c, prefix, row, body)
  if (!precondition.ok) return precondition.response

  const targetSpaceId = requestedSpace.value ?? row.space_id
  if (!(await canWriteSpace(c, scope, targetSpaceId))) {
    return spaceNotFound(c)
  }

  // 父页在范围外时按不存在处理（不泄露它属于哪个空间）；其余结构校验交给 core。
  if (parent.value !== null) {
    const parentRow = await getPageRow(c.env.DB, prefix, parent.value)
    if (parentRow && !tokenScopeAllows(scope, parentRow.space_id)) {
      return pageNotFound(c)
    }
  }

  const outcome = await applyPageMove(c.env, prefix, row, {
    targetSpaceId,
    parentId: parent.value,
    index,
    now: new Date().toISOString(),
    actor: { userId: c.get("userId"), siteAdmin: c.get("role") === "admin" }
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

  const moved = (await getPageRow(c.env.DB, prefix, row.id)) ?? row
  return c.json({
    success: true,
    id: moved.id,
    space_id: moved.space_id,
    parent_id: moved.parent_id,
    sort_order: moved.sort_order,
    updated_at: moved.updated_at
  })
})

/** DELETE /api/write/pages/:id：软删（进回收站、可恢复），与站内删除同一例程。 */
writeRoutes.delete("/pages/:id", async (c) => {
  const loaded = await loadWritablePage(c, c.req.param("id"))
  if (!loaded) return pageNotFound(c)
  const { row } = loaded
  const now = new Date().toISOString()
  await c.env.DB.batch(
    softDeleteSubtree(c.env.DB, getTablePrefix(c.env), row.id, now)
  )
  return c.json({ success: true })
})

/**
 * POST /api/write/spaces：写接口建空间（R2）。
 *
 * - 鉴权只认 write 令牌，且仅限不限范围（`spaceIds` 为 null）的 write 令牌；
 *   受限令牌回 403；read 令牌、导入令牌、会话 Cookie 一律 401（中间件已保证）。
 * - 请求体 `{ title | name, slug?, description? }`；
 * - 传入非空 `slug` 时校验合法性（400 `INVALID_SPACE_SLUG`）与唯一性（409 `SPACE_SLUG_TAKEN`）；
 *   省略 `slug` 时由服务端按现行唯一性规则自动生成并递增去重；
 * - 新空间归属令牌所属账号（成为 admin 成员，口径同会话建空间）。
 * - 响应 201 `{ id, slug, title, name }`（同时保留 `title` 与 `name` 兼顾向后兼容）。
 * - 实现复用会话建空间的同一核心例程（`createSpace`）。
 */
writeRoutes.post("/spaces", async (c) => {
  const scope = tokenScope(c)
  if (scope !== null) {
    return c.json({ error: "Forbidden" }, 403)
  }

  const body = await readJsonBody<{
    title?: unknown
    name?: unknown
    slug?: unknown
    description?: unknown
  }>(c)
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return invalidBody(c)
  }

  const title = normalizeSpaceName(body.title ?? body.name)
  if (!title) {
    return c.json(
      {
        error: "Space title must be 1-64 characters without control characters",
        code: "INVALID_SPACE_NAME"
      },
      400
    )
  }

  let description = ""
  if (body.description !== undefined) {
    const normalized = normalizeSpaceDescription(body.description)
    if (normalized === null) {
      return c.json(
        {
          error: "Description must be at most 500 characters",
          code: "INVALID_SPACE_DESCRIPTION"
        },
        400
      )
    }
    description = normalized
  }

  const prefix = getTablePrefix(c.env)
  let customSlug: string | null = null
  if (body.slug !== undefined && body.slug !== null && body.slug !== "") {
    if (!isValidSpaceSlug(body.slug)) {
      return c.json(
        {
          error:
            "Space slug must be 1-48 characters of lowercase letters, numbers and hyphens",
          code: "INVALID_SPACE_SLUG"
        },
        400
      )
    }
    const taken = await isSpaceSlugTaken(c.env.DB, prefix, body.slug)
    if (taken) {
      return c.json(
        {
          error: "Space slug is already taken",
          code: "SPACE_SLUG_TAKEN"
        },
        409
      )
    }
    customSlug = body.slug
  }

  const outcome = await createSpace(c.env.DB, prefix, {
    name: title,
    description,
    slug: customSlug,
    userId: c.get("userId")
  })

  if (!outcome.ok) {
    return c.json(
      {
        error: "Space slug is already taken",
        code: "SPACE_SLUG_TAKEN"
      },
      409
    )
  }

  return c.json(
    {
      id: outcome.space.id,
      slug: outcome.space.slug,
      title: outcome.space.name,
      name: outcome.space.name
    },
    201
  )
})
