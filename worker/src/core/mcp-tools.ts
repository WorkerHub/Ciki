/**
 * MCP 11 个工具的 Schema 定义与执行器（规格 §5 / §7 / §8）。
 *
 * 权限链（每次工具调用均独立执行，不信任前端或列表隐藏）：
 * 1. 写工具先校验 token scope 含 `ciki:write`；
 * 2. 空间可见性按操作身份（`identityUserId` / `identityRole`）判定，
 *    bot 未加入的空间完全不可见、不可搜、不可读、不可写，且统一报不泄露存在性的错；
 * 3. 读工具需 viewer 及以上角色；写工具需 editor 及以上角色（站点人类管理员恒为 admin）。
 *
 * 写入全部复用站内唯一写路径（`normalizeImportedContent` → `createPage` / `savePageContent` /
 * `renamePage` / `applyPageMove` / `softDeleteSubtree` / `insertComment` + `createCommentNotifications`），
 * 并把每次 MCP 写操作记入 `oauth_mcp_audit`（承载版本历史与评论区「操作身份 via 客户端名」）。
 */
import { createCommentNotifications } from "./comment-notifications"
import { readContent } from "./content-store"
import { scopeIncludesWrite } from "./oauth"
import { applyPageMove } from "./page-move"
import { createPage, savePageContent } from "./page-write"
import { readRetentionLimit } from "./revision-retention"
import { canEditPages, resolveSpaceRole } from "./space-access"
import { insertComment } from "../db/queries/comments"
import {
  findAuditClientsByCommentIds,
  insertMcpAuditRecord,
  type OAuthActiveTokenIdentity
} from "../db/queries/oauth"
import {
  getPageRow,
  softDeleteSubtree,
  updatePageTitle,
  type PageRow
} from "../db/queries/pages"
import {
  insertRevision,
  trimPageRevisionStatement
} from "../db/queries/revisions"
import {
  findDefaultSpace,
  listAllSpaces,
  listSpacesForUser
} from "../db/queries/spaces"
import { normalizeCommentBody } from "../lib/comment-input"
import { indexPageStatements, makeSnippet, toMatchQuery } from "../lib/fts"
import {
  appendMarkdownToTiptapDoc,
  MarkdownConvertError,
  markdownToTiptapDoc
} from "../lib/markdown-to-tiptap"
import { normalizeImportedContent, normalizePageTitle } from "../lib/page-input"
import { inspectRichNodes } from "../lib/rich-nodes"
import { toPlainText } from "../lib/sanitize"
import {
  commentsTable,
  pagesFtsTable,
  pagesTable,
  revisionsTable,
  spaceMembersTable,
  usersTable
} from "../lib/tables"
import { derivePageMarkdown } from "../lib/tiptap-markdown"
import type { Env } from "../types"

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolContext {
  env: Env
  prefix: string
  origin: string
  auth: OAuthActiveTokenIdentity
}

export interface McpToolResult {
  isError?: boolean
  payload: Record<string, unknown>
}

const READ_TOOLS: McpToolDefinition[] = [
  {
    name: "list_spaces",
    description:
      "List all spaces visible to the active Ciki identity along with its role in each space.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "get_tree",
    description:
      "List non-deleted pages as a flat tree (use parent_id to build hierarchy). Paginated with limit/offset and has_more.",
    inputSchema: {
      type: "object",
      properties: {
        space_id: {
          type: "integer",
          minimum: 1,
          description: "Optional space ID filter."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          default: 500,
          description: "Page size (default 500, max 2000)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset (default 0)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "search_pages",
    description:
      "Full-text search pages visible to the active identity. Returns plain-text snippets and has_more pagination.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "Search keywords."
        },
        space_id: {
          type: "integer",
          minimum: 1,
          description: "Optional space ID filter."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 20,
          description: "Page size (default 20, max 50)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset (default 0)."
        }
      },
      required: ["query"],
      additionalProperties: false
    }
  },
  {
    name: "get_page",
    description:
      "Read a single page by ID. Returns markdown by default (or TipTap JSON when format='json'), plus markdown_writable, rich_node_types, version_no, updated_at, and url.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: {
          type: "integer",
          minimum: 1,
          description: "Page ID."
        },
        format: {
          type: "string",
          enum: ["markdown", "json"],
          default: "markdown",
          description: "Output body format: 'markdown' (default) or 'json'."
        }
      },
      required: ["page_id"],
      additionalProperties: false
    }
  },
  {
    name: "list_comments",
    description:
      "List non-deleted comments on a page with pagination (limit/offset and has_more).",
    inputSchema: {
      type: "object",
      properties: {
        page_id: {
          type: "integer",
          minimum: 1,
          description: "Page ID."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description: "Page size (default 50, max 200)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset (default 0)."
        }
      },
      required: ["page_id"],
      additionalProperties: false
    }
  }
]

const WRITE_TOOLS: McpToolDefinition[] = [
  {
    name: "create_page",
    description:
      "Create a new page in the specified space (or default space). Provide either markdown or content_json (mutually exclusive; omit both for an empty page).",
    inputSchema: {
      type: "object",
      properties: {
        space_id: {
          type: "integer",
          minimum: 1,
          description: "Target space ID (defaults to default space)."
        },
        parent_id: {
          type: ["integer", "null"],
          minimum: 1,
          description: "Optional parent page ID (null for root level)."
        },
        title: {
          type: "string",
          minLength: 1,
          description: "Page title (1-255 chars)."
        },
        markdown: {
          type: "string",
          description:
            "Page body in Markdown (mutually exclusive with content_json)."
        },
        content_json: {
          description:
            "Page body as TipTap JSON object or JSON string (mutually exclusive with markdown)."
        }
      },
      required: ["title"],
      additionalProperties: false
    }
  },
  {
    name: "update_page",
    description:
      "Update a page's title and/or body (markdown or content_json, mutually exclusive). Passing only title renames without touching body (works on rich-node pages). Markdown overwrite is rejected on rich-node pages (use append_content, title-only update, or content_json instead). Pass expected_version_no (preferred) or expected_updated_at for optimistic concurrency; omitting both uses last-write-wins.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer", minimum: 1 },
        title: { type: "string", minLength: 1 },
        markdown: { type: "string" },
        content_json: {},
        expected_version_no: {
          type: "integer",
          minimum: 1,
          description:
            "Optional optimistic lock on current version_no; omit for last-write-wins."
        },
        expected_updated_at: {
          type: "string",
          description:
            "Optional optimistic lock on current ISO updated_at; omit for last-write-wins."
        }
      },
      required: ["page_id"],
      additionalProperties: false
    }
  },
  {
    name: "append_content",
    description:
      "Append Markdown blocks to the end of an existing page without altering existing nodes (safe for rich-node pages containing excalidraw/htmlEmbed/merged tables). Pass expected_version_no (preferred) or expected_updated_at for optimistic concurrency; omitting both uses last-write-wins.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer", minimum: 1 },
        markdown: { type: "string", minLength: 1 },
        expected_version_no: { type: "integer", minimum: 1 },
        expected_updated_at: { type: "string" }
      },
      required: ["page_id", "markdown"],
      additionalProperties: false
    }
  },
  {
    name: "move_page",
    description:
      "Move a page to a new parent, space, and/or sibling index. Cross-space move requires editor/admin permission in both source and target spaces. Pass expected_version_no (preferred) or expected_updated_at for optimistic concurrency; omitting both uses last-write-wins.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer", minimum: 1 },
        parent_id: { type: ["integer", "null"], minimum: 1 },
        space_id: { type: "integer", minimum: 1 },
        index: { type: "integer", minimum: 0 },
        expected_version_no: { type: "integer", minimum: 1 },
        expected_updated_at: { type: "string" }
      },
      required: ["page_id"],
      additionalProperties: false
    }
  },
  {
    name: "delete_page",
    description:
      "Soft-delete a page and its subtree into the trash (recoverable from trash). Pass expected_version_no (preferred) or expected_updated_at for optimistic concurrency; omitting both uses last-write-wins.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer", minimum: 1 },
        expected_version_no: { type: "integer", minimum: 1 },
        expected_updated_at: { type: "string" }
      },
      required: ["page_id"],
      additionalProperties: false
    }
  },
  {
    name: "create_comment",
    description:
      "Post a Markdown comment on a page. Triggers existing human notification rules (never notifies agent accounts).",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer", minimum: 1 },
        markdown: { type: "string", minLength: 1 }
      },
      required: ["page_id", "markdown"],
      additionalProperties: false
    }
  }
]

const WRITE_TOOL_NAMES = new Set(WRITE_TOOLS.map((t) => t.name))

/** 只读授权下不列出写工具（规格 §4.3 / §9）。 */
export function listMcpTools(scope: string): McpToolDefinition[] {
  if (scopeIncludesWrite(scope)) {
    return [...READ_TOOLS, ...WRITE_TOOLS]
  }
  return [...READ_TOOLS]
}

// ── 辅助函数 ─────────────────────────────────────────────────────────────────

function toolOk(payload: Record<string, unknown>): McpToolResult {
  return { payload }
}

function toolError(
  code: string,
  message: string,
  extra?: Record<string, unknown>
): McpToolResult {
  return {
    isError: true,
    payload: {
      error: code,
      message,
      ...(extra ?? {})
    }
  }
}

function isSiteAdminIdentity(auth: OAuthActiveTokenIdentity): boolean {
  return auth.identityKind === "human" && auth.identityRole === "admin"
}

function pageUrl(origin: string, pageId: number): string {
  return `${origin}/p/${pageId}`
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return null
  }
  return value
}

function parseNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null
  }
  return value
}

function parseLimitOffset(
  args: Record<string, unknown>,
  defaultLimit: number,
  maxLimit: number
):
  | { ok: true; limit: number; offset: number }
  | { ok: false; result: McpToolResult } {
  let limit = defaultLimit
  if (args.limit !== undefined) {
    const parsed = parsePositiveInt(args.limit)
    if (parsed === null || parsed > maxLimit) {
      return {
        ok: false,
        result: toolError(
          "INVALID_ARGUMENT",
          `limit must be an integer between 1 and ${maxLimit}.`
        )
      }
    }
    limit = parsed
  }
  let offset = 0
  if (args.offset !== undefined) {
    const parsed = parseNonNegInt(args.offset)
    if (parsed === null) {
      return {
        ok: false,
        result: toolError(
          "INVALID_ARGUMENT",
          "offset must be a non-negative integer."
        )
      }
    }
    offset = parsed
  }
  return { ok: true, limit, offset }
}

async function latestRevisionMeta(
  db: D1Database,
  prefix: string,
  pageId: number
): Promise<{ id: number | null; versionNo: number }> {
  const row = await db
    .prepare(
      `SELECT id, version_no AS versionNo
         FROM ${revisionsTable(prefix)}
        WHERE page_id = ?
        ORDER BY version_no DESC
        LIMIT 1`
    )
    .bind(pageId)
    .first<{ id: number; versionNo: number }>()
  return row
    ? { id: row.id, versionNo: row.versionNo }
    : { id: null, versionNo: 1 }
}

function formatPageObject(
  origin: string,
  row: PageRow,
  versionNo: number
): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    parent_id: row.parent_id,
    title: toPlainText(row.title),
    updated_at: row.updated_at,
    version_no: versionNo,
    url: pageUrl(origin, row.id)
  }
}

async function checkConcurrencyPrecondition(
  ctx: McpToolContext,
  page: PageRow,
  args: Record<string, unknown>
): Promise<
  { ok: true; currentVersionNo: number } | { ok: false; result: McpToolResult }
> {
  const meta = await latestRevisionMeta(ctx.env.DB, ctx.prefix, page.id)
  if (args.expected_version_no !== undefined) {
    const expected = parsePositiveInt(args.expected_version_no)
    if (expected === null) {
      return {
        ok: false,
        result: toolError(
          "INVALID_ARGUMENT",
          "expected_version_no must be a positive integer."
        )
      }
    }
    if (expected !== meta.versionNo) {
      return {
        ok: false,
        result: toolError(
          "CONFLICT",
          `Version conflict: expected version_no=${expected}, but current version_no=${meta.versionNo} (updated_at=${page.updated_at}). Re-read the page with get_page before retrying.`,
          {
            current_version_no: meta.versionNo,
            current_updated_at: page.updated_at
          }
        )
      }
    }
  }
  if (args.expected_updated_at !== undefined) {
    if (typeof args.expected_updated_at !== "string") {
      return {
        ok: false,
        result: toolError(
          "INVALID_ARGUMENT",
          "expected_updated_at must be an ISO 8601 timestamp string."
        )
      }
    }
    if (args.expected_updated_at !== page.updated_at) {
      return {
        ok: false,
        result: toolError(
          "CONFLICT",
          `Timestamp conflict: expected updated_at=${args.expected_updated_at}, but current updated_at=${page.updated_at} (version_no=${meta.versionNo}). Re-read the page with get_page before retrying.`,
          {
            current_version_no: meta.versionNo,
            current_updated_at: page.updated_at
          }
        )
      }
    }
  }
  return { ok: true, currentVersionNo: meta.versionNo }
}

async function loadReadablePage(
  ctx: McpToolContext,
  pageId: number
): Promise<PageRow | null> {
  const page = await getPageRow(ctx.env.DB, ctx.prefix, pageId)
  if (!page || page.deleted_at) return null
  const role = await resolveSpaceRole(
    ctx.env.DB,
    ctx.prefix,
    page.space_id,
    ctx.auth.identityUserId,
    isSiteAdminIdentity(ctx.auth)
  )
  if (!role) return null
  return page
}

async function loadWritablePage(
  ctx: McpToolContext,
  pageId: number
): Promise<PageRow | null> {
  const page = await getPageRow(ctx.env.DB, ctx.prefix, pageId)
  if (!page || page.deleted_at) return null
  const role = await resolveSpaceRole(
    ctx.env.DB,
    ctx.prefix,
    page.space_id,
    ctx.auth.identityUserId,
    isSiteAdminIdentity(ctx.auth)
  )
  if (!canEditPages(role)) return null
  return page
}

const NOT_FOUND_ERROR = () =>
  toolError(
    "NOT_FOUND",
    "Page or space not found, or active identity does not have permission. Verify the ID with list_spaces or get_tree."
  )

// ── 工具实现 ─────────────────────────────────────────────────────────────────

async function handleListSpaces(ctx: McpToolContext): Promise<McpToolResult> {
  const siteAdmin = isSiteAdminIdentity(ctx.auth)
  if (siteAdmin) {
    const spaces = await listAllSpaces(ctx.env.DB, ctx.prefix)
    return toolOk({
      spaces: spaces.map((s) => ({
        id: s.id,
        name: s.name,
        slug: s.slug,
        role: "admin"
      }))
    })
  }
  const spaces = await listSpacesForUser(
    ctx.env.DB,
    ctx.prefix,
    ctx.auth.identityUserId
  )
  return toolOk({
    spaces: spaces.map((s) => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      role: s.role
    }))
  })
}

async function handleGetTree(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const paging = parseLimitOffset(args, 500, 2000)
  if (!paging.ok) return paging.result

  let spaceId: number | null = null
  if (args.space_id !== undefined) {
    spaceId = parsePositiveInt(args.space_id)
    if (spaceId === null) {
      return toolError(
        "INVALID_ARGUMENT",
        "space_id must be a positive integer."
      )
    }
  }

  const filters: string[] = []
  const binds: number[] = []
  if (!isSiteAdminIdentity(ctx.auth)) {
    filters.push(
      `AND p.space_id IN (SELECT space_id FROM ${spaceMembersTable(ctx.prefix)} WHERE user_id = ?)`
    )
    binds.push(ctx.auth.identityUserId)
  }
  if (spaceId !== null) {
    filters.push("AND p.space_id = ?")
    binds.push(spaceId)
  }

  const revs = revisionsTable(ctx.prefix)
  const rows = await ctx.env.DB.prepare(
    `SELECT p.id AS id,
            p.title AS title,
            p.parent_id AS parent_id,
            p.space_id AS space_id,
            p.sort_order AS sort_order,
            p.updated_at AS updated_at,
            COALESCE((SELECT MAX(r.version_no) FROM ${revs} r WHERE r.page_id = p.id), 1) AS version_no
       FROM ${pagesTable(ctx.prefix)} p
      WHERE p.deleted_at IS NULL
        ${filters.join("\n        ")}
      ORDER BY p.space_id, p.sort_order, p.created_at
      LIMIT ? OFFSET ?`
  )
    .bind(...binds, paging.limit + 1, paging.offset)
    .all<{
      id: number
      title: string
      parent_id: number | null
      space_id: number
      sort_order: number
      updated_at: string
      version_no: number
    }>()

  const hasMore = rows.results.length > paging.limit
  const slice = hasMore ? rows.results.slice(0, paging.limit) : rows.results

  return toolOk({
    pages: slice.map((r) => ({
      id: r.id,
      title: toPlainText(r.title),
      parent_id: r.parent_id,
      space_id: r.space_id,
      sort_order: r.sort_order,
      updated_at: r.updated_at,
      version_no: r.version_no,
      url: pageUrl(ctx.origin, r.id)
    })),
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore
  })
}

async function handleSearchPages(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  if (typeof args.query !== "string" || args.query.trim() === "") {
    return toolError("INVALID_ARGUMENT", "query must be a non-empty string.")
  }
  const paging = parseLimitOffset(args, 20, 50)
  if (!paging.ok) return paging.result

  let spaceId: number | null = null
  if (args.space_id !== undefined) {
    spaceId = parsePositiveInt(args.space_id)
    if (spaceId === null) {
      return toolError(
        "INVALID_ARGUMENT",
        "space_id must be a positive integer."
      )
    }
  }

  const query = args.query.trim()
  const match = toMatchQuery(query)
  if (!match) {
    return toolOk({
      pages: [],
      limit: paging.limit,
      offset: paging.offset,
      has_more: false
    })
  }

  const filters: string[] = []
  const binds: number[] = []
  if (!isSiteAdminIdentity(ctx.auth)) {
    filters.push(
      `AND p.space_id IN (SELECT space_id FROM ${spaceMembersTable(ctx.prefix)} WHERE user_id = ?)`
    )
    binds.push(ctx.auth.identityUserId)
  }
  if (spaceId !== null) {
    filters.push("AND p.space_id = ?")
    binds.push(spaceId)
  }

  const fts = pagesFtsTable(ctx.prefix)
  const revs = revisionsTable(ctx.prefix)
  const rows = await ctx.env.DB.prepare(
    `SELECT CAST(f.page_id AS INTEGER) AS id,
            p.space_id AS space_id,
            p.parent_id AS parent_id,
            p.title AS title,
            p.content_text AS content_text,
            p.updated_at AS updated_at,
            COALESCE((SELECT MAX(r.version_no) FROM ${revs} r WHERE r.page_id = p.id), 1) AS version_no
       FROM ${fts} f
       JOIN ${pagesTable(ctx.prefix)} p ON p.id = CAST(f.page_id AS INTEGER)
        AND p.deleted_at IS NULL
      WHERE ${fts} MATCH ?
        ${filters.join("\n        ")}
      ORDER BY bm25(${fts}, 0.0, 10.0, 1.0)
      LIMIT ? OFFSET ?`
  )
    .bind(match, ...binds, paging.limit + 1, paging.offset)
    .all<{
      id: number
      space_id: number
      parent_id: number | null
      title: string
      content_text: string
      updated_at: string
      version_no: number
    }>()

  const hasMore = rows.results.length > paging.limit
  const slice = hasMore ? rows.results.slice(0, paging.limit) : rows.results

  return toolOk({
    pages: slice.map((r) => ({
      id: r.id,
      space_id: r.space_id,
      parent_id: r.parent_id,
      title: toPlainText(r.title),
      snippet: makeSnippet(r.content_text, query),
      updated_at: r.updated_at,
      version_no: r.version_no,
      url: pageUrl(ctx.origin, r.id)
    })),
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore
  })
}

async function handleGetPage(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }
  const format = args.format === undefined ? "markdown" : args.format
  if (format !== "markdown" && format !== "json") {
    return toolError("INVALID_ARGUMENT", "format must be 'markdown' or 'json'.")
  }

  const page = await loadReadablePage(ctx, pageId)
  if (!page) return NOT_FOUND_ERROR()

  const [rev, rawJson] = await Promise.all([
    latestRevisionMeta(ctx.env.DB, ctx.prefix, page.id),
    readContent(ctx.env, page.content_hash)
  ])

  const inspection =
    rawJson !== null
      ? inspectRichNodes(rawJson)
      : { markdownWritable: false, richNodeTypes: ["unknown"] }

  const base = {
    ...formatPageObject(ctx.origin, page, rev.versionNo),
    markdown_writable: inspection.markdownWritable,
    rich_node_types: inspection.richNodeTypes
  }

  if (format === "json") {
    let parsedJson: unknown = null
    if (rawJson !== null) {
      try {
        parsedJson = JSON.parse(rawJson)
      } catch {
        parsedJson = null
      }
    }
    return toolOk({
      ...base,
      content_json: parsedJson
    })
  }

  const markdown =
    page.content_md ||
    (rawJson !== null
      ? derivePageMarkdown(rawJson, page.content_text)
      : page.content_text)

  return toolOk({
    ...base,
    markdown
  })
}

async function handleCreatePage(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  if (typeof args.title !== "string" || args.title.trim() === "") {
    return toolError("INVALID_ARGUMENT", "title is required.")
  }
  const hasMarkdown = args.markdown !== undefined
  const hasJson = args.content_json !== undefined
  if (hasMarkdown && hasJson) {
    return toolError(
      "INVALID_ARGUMENT",
      "Provide either markdown or content_json, not both."
    )
  }
  if (hasMarkdown && typeof args.markdown !== "string") {
    return toolError("INVALID_ARGUMENT", "markdown must be a string.")
  }

  let spaceId: number | null = null
  if (args.space_id !== undefined) {
    spaceId = parsePositiveInt(args.space_id)
    if (spaceId === null) {
      return toolError(
        "INVALID_ARGUMENT",
        "space_id must be a positive integer."
      )
    }
  } else {
    const def = await findDefaultSpace(ctx.env.DB, ctx.prefix)
    if (!def) {
      return toolError("SPACE_NOT_FOUND", "Default space is missing.")
    }
    spaceId = def.id
  }

  const role = await resolveSpaceRole(
    ctx.env.DB,
    ctx.prefix,
    spaceId,
    ctx.auth.identityUserId,
    isSiteAdminIdentity(ctx.auth)
  )
  if (!canEditPages(role)) return NOT_FOUND_ERROR()

  let parentId: number | null = null
  if (args.parent_id !== undefined && args.parent_id !== null) {
    parentId = parsePositiveInt(args.parent_id)
    if (parentId === null) {
      return toolError(
        "INVALID_ARGUMENT",
        "parent_id must be a positive integer or null."
      )
    }
    const parentRow = await getPageRow(ctx.env.DB, ctx.prefix, parentId)
    if (!parentRow || parentRow.deleted_at) return NOT_FOUND_ERROR()
    const parentRole = await resolveSpaceRole(
      ctx.env.DB,
      ctx.prefix,
      parentRow.space_id,
      ctx.auth.identityUserId,
      isSiteAdminIdentity(ctx.auth)
    )
    if (!canEditPages(parentRole)) return NOT_FOUND_ERROR()
    if (parentRow.space_id !== spaceId) {
      return toolError(
        "SPACE_MISMATCH",
        "parent_id belongs to a different space than space_id."
      )
    }
  }

  let contentJson: unknown
  if (hasMarkdown) {
    try {
      contentJson = markdownToTiptapDoc(args.markdown as string)
    } catch (err) {
      const msg =
        err instanceof MarkdownConvertError
          ? err.message
          : "Markdown conversion failed."
      return toolError("MARKDOWN_CONVERT_FAILED", msg)
    }
  } else if (hasJson) {
    contentJson = args.content_json
  } else {
    contentJson = { type: "doc", content: [{ type: "paragraph" }] }
  }

  const normalized = normalizeImportedContent({
    title: args.title,
    contentJson
  })
  if (!normalized.ok) {
    return toolError(normalized.code ?? "INVALID_CONTENT", normalized.error)
  }

  const now = new Date().toISOString()
  const created = await createPage(ctx.env, ctx.prefix, {
    spaceId,
    parentId,
    content: normalized.value,
    userId: ctx.auth.identityUserId,
    now
  })
  const rev = await latestRevisionMeta(ctx.env.DB, ctx.prefix, created.id)
  await insertMcpAuditRecord(ctx.env.DB, ctx.prefix, {
    ownerUserId: ctx.auth.ownerUserId,
    identityUserId: ctx.auth.identityUserId,
    clientId: ctx.auth.clientId,
    clientName: ctx.auth.clientName,
    toolName: "create_page",
    pageId: created.id,
    revisionId: rev.id,
    createdAt: now
  })

  return toolOk(formatPageObject(ctx.origin, created, rev.versionNo))
}

async function handleUpdatePage(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }

  const hasTitle = args.title !== undefined
  const hasMarkdown = args.markdown !== undefined
  const hasJson = args.content_json !== undefined

  if (!hasTitle && !hasMarkdown && !hasJson) {
    return toolError(
      "INVALID_ARGUMENT",
      "Provide at least one of title, markdown, or content_json."
    )
  }
  if (hasMarkdown && hasJson) {
    return toolError(
      "INVALID_ARGUMENT",
      "Provide either markdown or content_json, not both."
    )
  }
  if (hasTitle && typeof args.title !== "string") {
    return toolError("INVALID_ARGUMENT", "title must be a string.")
  }
  if (hasMarkdown && typeof args.markdown !== "string") {
    return toolError("INVALID_ARGUMENT", "markdown must be a string.")
  }

  const existing = await loadWritablePage(ctx, pageId)
  if (!existing) return NOT_FOUND_ERROR()

  const precondition = await checkConcurrencyPrecondition(ctx, existing, args)
  if (!precondition.ok) return precondition.result

  const now = new Date().toISOString()

  // 纯改标题：不碰正文，富节点页面亦可用；同时按规格 §8.2 写入一条修订并递增 version_no，
  // 保证可回滚、审计可显 `via 客户端名`，且旧 expected_version_no 会在并发写入时被拒。
  if (!hasMarkdown && !hasJson) {
    const plainTitle = normalizePageTitle(args.title as string)
    if (!plainTitle) {
      return toolError("INVALID_ARGUMENT", "Title must be 1-255 characters.")
    }
    if (plainTitle === existing.title) {
      return toolOk(
        formatPageObject(ctx.origin, existing, precondition.currentVersionNo)
      )
    }

    const db = ctx.env.DB
    const statements: D1PreparedStatement[] = [
      updatePageTitle(db, ctx.prefix, {
        id: existing.id,
        title: plainTitle,
        updated_by: ctx.auth.identityUserId,
        updated_at: now
      }),
      insertRevision(db, ctx.prefix, {
        page_id: existing.id,
        title: plainTitle,
        content_hash: existing.content_hash,
        editor_id: ctx.auth.identityUserId,
        created_at: now
      }),
      ...indexPageStatements(db, ctx.prefix, {
        id: existing.id,
        title: plainTitle,
        contentText: existing.content_text
      })
    ]
    const limit = await readRetentionLimit(db, ctx.prefix)
    if (limit !== null) {
      statements.push(
        trimPageRevisionStatement(db, ctx.prefix, existing.id, limit)
      )
    }
    const results = await db.batch(statements)
    if (results[0]?.meta?.changes === 0) {
      await db
        .prepare(`DELETE FROM ${pagesFtsTable(ctx.prefix)} WHERE page_id = ?`)
        .bind(existing.id)
        .run()
      return NOT_FOUND_ERROR()
    }

    const updated: PageRow = {
      ...existing,
      title: plainTitle,
      updated_by: ctx.auth.identityUserId,
      updated_at: now
    }
    const rev = await latestRevisionMeta(db, ctx.prefix, updated.id)
    await insertMcpAuditRecord(db, ctx.prefix, {
      ownerUserId: ctx.auth.ownerUserId,
      identityUserId: ctx.auth.identityUserId,
      clientId: ctx.auth.clientId,
      clientName: ctx.auth.clientName,
      toolName: "update_page",
      pageId: updated.id,
      revisionId: rev.id,
      createdAt: now
    })
    return toolOk(formatPageObject(ctx.origin, updated, rev.versionNo))
  }

  let nextContentJson: unknown
  if (hasMarkdown) {
    // 富节点守卫（规格 §8.2）：markdown_writable=false 时拒绝整篇覆盖并给退路指引
    const currentRawJson = await readContent(ctx.env, existing.content_hash)
    const inspection =
      currentRawJson !== null
        ? inspectRichNodes(currentRawJson)
        : { markdownWritable: false, richNodeTypes: ["unknown"] }
    if (!inspection.markdownWritable) {
      return toolError(
        "RICH_NODE_CONFLICT",
        `Cannot overwrite page ${existing.id} with Markdown because it contains rich nodes (${inspection.richNodeTypes.join(", ")}) that cannot be represented in Markdown. Use append_content to append Markdown at the end, update_page with only title to rename, or get_page(format='json') + update_page(content_json=...) to edit the TipTap JSON directly.`,
        {
          rich_node_types: inspection.richNodeTypes,
          alternatives: [
            "append_content",
            "update_page (title only)",
            "update_page (content_json)"
          ]
        }
      )
    }
    try {
      nextContentJson = markdownToTiptapDoc(args.markdown as string)
    } catch (err) {
      const msg =
        err instanceof MarkdownConvertError
          ? err.message
          : "Markdown conversion failed."
      return toolError("MARKDOWN_CONVERT_FAILED", msg)
    }
  } else {
    nextContentJson = args.content_json
  }

  const nextTitle = hasTitle ? (args.title as string) : existing.title
  const normalized = normalizeImportedContent({
    title: nextTitle,
    contentJson: nextContentJson
  })
  if (!normalized.ok) {
    return toolError(normalized.code ?? "INVALID_CONTENT", normalized.error)
  }

  const updated = await savePageContent(ctx.env, ctx.prefix, existing, {
    content: normalized.value,
    userId: ctx.auth.identityUserId,
    now
  })
  const rev = await latestRevisionMeta(ctx.env.DB, ctx.prefix, updated.id)
  await insertMcpAuditRecord(ctx.env.DB, ctx.prefix, {
    ownerUserId: ctx.auth.ownerUserId,
    identityUserId: ctx.auth.identityUserId,
    clientId: ctx.auth.clientId,
    clientName: ctx.auth.clientName,
    toolName: "update_page",
    pageId: updated.id,
    revisionId: rev.versionNo > precondition.currentVersionNo ? rev.id : null,
    createdAt: now
  })

  return toolOk(formatPageObject(ctx.origin, updated, rev.versionNo))
}

async function handleAppendContent(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }
  if (typeof args.markdown !== "string" || args.markdown.trim() === "") {
    return toolError("INVALID_ARGUMENT", "markdown must be a non-empty string.")
  }

  const existing = await loadWritablePage(ctx, pageId)
  if (!existing) return NOT_FOUND_ERROR()

  const precondition = await checkConcurrencyPrecondition(ctx, existing, args)
  if (!precondition.ok) return precondition.result

  const existingJson = await readContent(ctx.env, existing.content_hash)
  if (existingJson === null) {
    return toolError(
      "CONTENT_MISSING",
      "Existing page content could not be loaded from storage."
    )
  }

  let mergedDoc: unknown
  try {
    mergedDoc = appendMarkdownToTiptapDoc(existingJson, args.markdown)
  } catch (err) {
    const msg =
      err instanceof MarkdownConvertError
        ? err.message
        : "Failed to append Markdown content."
    return toolError("MARKDOWN_CONVERT_FAILED", msg)
  }

  const normalized = normalizeImportedContent({
    title: existing.title,
    contentJson: mergedDoc
  })
  if (!normalized.ok) {
    return toolError(normalized.code ?? "INVALID_CONTENT", normalized.error)
  }

  const now = new Date().toISOString()
  const updated = await savePageContent(ctx.env, ctx.prefix, existing, {
    content: normalized.value,
    userId: ctx.auth.identityUserId,
    now
  })
  const rev = await latestRevisionMeta(ctx.env.DB, ctx.prefix, updated.id)
  await insertMcpAuditRecord(ctx.env.DB, ctx.prefix, {
    ownerUserId: ctx.auth.ownerUserId,
    identityUserId: ctx.auth.identityUserId,
    clientId: ctx.auth.clientId,
    clientName: ctx.auth.clientName,
    toolName: "append_content",
    pageId: updated.id,
    revisionId: rev.versionNo > precondition.currentVersionNo ? rev.id : null,
    createdAt: now
  })

  return toolOk(formatPageObject(ctx.origin, updated, rev.versionNo))
}

async function handleMovePage(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }

  const existing = await loadWritablePage(ctx, pageId)
  if (!existing) return NOT_FOUND_ERROR()

  const precondition = await checkConcurrencyPrecondition(ctx, existing, args)
  if (!precondition.ok) return precondition.result

  let targetSpaceId = existing.space_id
  if (args.space_id !== undefined) {
    const parsedSpace = parsePositiveInt(args.space_id)
    if (parsedSpace === null) {
      return toolError(
        "INVALID_ARGUMENT",
        "space_id must be a positive integer."
      )
    }
    targetSpaceId = parsedSpace
  }

  // 跨空间移动：源空间（已由 loadWritablePage 校验）与目标空间均须有写权限
  if (targetSpaceId !== existing.space_id) {
    const targetRole = await resolveSpaceRole(
      ctx.env.DB,
      ctx.prefix,
      targetSpaceId,
      ctx.auth.identityUserId,
      isSiteAdminIdentity(ctx.auth)
    )
    if (!canEditPages(targetRole)) return NOT_FOUND_ERROR()
  }

  let parentId: number | null =
    targetSpaceId === existing.space_id ? existing.parent_id : null
  if (args.parent_id !== undefined) {
    if (args.parent_id === null) {
      parentId = null
    } else {
      const parsedParent = parsePositiveInt(args.parent_id)
      if (parsedParent === null) {
        return toolError(
          "INVALID_ARGUMENT",
          "parent_id must be a positive integer or null."
        )
      }
      parentId = parsedParent
    }
  }

  let index: number | null = null
  if (args.index !== undefined) {
    const parsedIndex = parseNonNegInt(args.index)
    if (parsedIndex === null) {
      return toolError(
        "INVALID_ARGUMENT",
        "index must be a non-negative integer."
      )
    }
    index = parsedIndex
  }

  const now = new Date().toISOString()
  const outcome = await applyPageMove(ctx.env, ctx.prefix, existing, {
    targetSpaceId,
    parentId,
    index,
    now,
    actor: {
      userId: ctx.auth.identityUserId,
      siteAdmin: isSiteAdminIdentity(ctx.auth)
    }
  })
  if (!outcome.ok) {
    if (
      outcome.error === "parent_not_visible" ||
      outcome.error === "parent_not_found"
    ) {
      return NOT_FOUND_ERROR()
    }
    if (outcome.error === "page_move_cycle") {
      return toolError(
        "PAGE_MOVE_CYCLE",
        "Cannot move a page into its own subtree."
      )
    }
    if (outcome.error === "parent_in_other_space") {
      return toolError(
        "SPACE_MISMATCH",
        "Target parent_id belongs to a different space."
      )
    }
    return toolError("PARENT_DELETED", "Target parent page is deleted.")
  }

  await insertMcpAuditRecord(ctx.env.DB, ctx.prefix, {
    ownerUserId: ctx.auth.ownerUserId,
    identityUserId: ctx.auth.identityUserId,
    clientId: ctx.auth.clientId,
    clientName: ctx.auth.clientName,
    toolName: "move_page",
    pageId: existing.id,
    createdAt: now
  })

  const refreshed =
    (await getPageRow(ctx.env.DB, ctx.prefix, existing.id)) ?? existing
  const rev = await latestRevisionMeta(ctx.env.DB, ctx.prefix, existing.id)
  return toolOk(formatPageObject(ctx.origin, refreshed, rev.versionNo))
}

async function handleDeletePage(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }

  const existing = await loadWritablePage(ctx, pageId)
  if (!existing) return NOT_FOUND_ERROR()

  const precondition = await checkConcurrencyPrecondition(ctx, existing, args)
  if (!precondition.ok) return precondition.result

  const now = new Date().toISOString()
  await ctx.env.DB.batch(
    softDeleteSubtree(ctx.env.DB, ctx.prefix, existing.id, now)
  )

  await insertMcpAuditRecord(ctx.env.DB, ctx.prefix, {
    ownerUserId: ctx.auth.ownerUserId,
    identityUserId: ctx.auth.identityUserId,
    clientId: ctx.auth.clientId,
    clientName: ctx.auth.clientName,
    toolName: "delete_page",
    pageId: existing.id,
    createdAt: now
  })

  return toolOk({
    id: existing.id,
    title: toPlainText(existing.title),
    deleted: true
  })
}

async function handleListComments(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }
  const paging = parseLimitOffset(args, 50, 200)
  if (!paging.ok) return paging.result

  const page = await loadReadablePage(ctx, pageId)
  if (!page) return NOT_FOUND_ERROR()

  const rows = await ctx.env.DB.prepare(
    `SELECT c.id AS id,
            c.parent_id AS parent_id,
            c.body_md AS body_md,
            c.created_at AS created_at,
            u.username AS author_username
       FROM ${commentsTable(ctx.prefix)} c
       LEFT JOIN ${usersTable(ctx.prefix)} u ON u.id = c.author_id
      WHERE c.page_id = ? AND c.deleted_at IS NULL
      ORDER BY c.created_at, c.rowid
      LIMIT ? OFFSET ?`
  )
    .bind(page.id, paging.limit + 1, paging.offset)
    .all<{
      id: number
      parent_id: number | null
      body_md: string
      created_at: string
      author_username: string | null
    }>()

  const hasMore = rows.results.length > paging.limit
  const slice = hasMore ? rows.results.slice(0, paging.limit) : rows.results
  const viaMap = await findAuditClientsByCommentIds(
    ctx.env.DB,
    ctx.prefix,
    slice.map((r) => r.id)
  )

  return toolOk({
    comments: slice.map((r) => {
      const baseName = r.author_username ?? "已注销用户"
      const via = viaMap.get(r.id)
      return {
        id: r.id,
        parent_id: r.parent_id,
        author_name: via ? `${baseName} via ${via}` : baseName,
        body_markdown: r.body_md,
        created_at: r.created_at
      }
    }),
    limit: paging.limit,
    offset: paging.offset,
    has_more: hasMore
  })
}

async function handleCreateComment(
  ctx: McpToolContext,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const pageId = parsePositiveInt(args.page_id)
  if (pageId === null) {
    return toolError("INVALID_ARGUMENT", "page_id must be a positive integer.")
  }
  if (typeof args.markdown !== "string") {
    return toolError("INVALID_ARGUMENT", "markdown must be a non-empty string.")
  }

  const page = await loadWritablePage(ctx, pageId)
  if (!page) return NOT_FOUND_ERROR()

  const parsed = normalizeCommentBody(args.markdown)
  if (!parsed.ok) {
    return toolError(parsed.code ?? "INVALID_COMMENT", parsed.error)
  }

  const now = new Date().toISOString()
  const commentId = await insertComment(ctx.env.DB, ctx.prefix, {
    pageId: page.id,
    parentId: null,
    authorId: ctx.auth.identityUserId,
    bodyMd: parsed.value.bodyMd,
    createdAt: now
  })

  await insertMcpAuditRecord(ctx.env.DB, ctx.prefix, {
    ownerUserId: ctx.auth.ownerUserId,
    identityUserId: ctx.auth.identityUserId,
    clientId: ctx.auth.clientId,
    clientName: ctx.auth.clientName,
    toolName: "create_comment",
    pageId: page.id,
    commentId,
    createdAt: now
  })

  try {
    await createCommentNotifications({
      db: ctx.env.DB,
      prefix: ctx.prefix,
      page,
      commentId,
      commenterId: ctx.auth.identityUserId,
      html: parsed.value.html,
      parentAuthorId: null
    })
  } catch (err) {
    console.error("Failed to create MCP comment notifications:", err)
  }

  return toolOk({
    id: commentId,
    page_id: page.id,
    author_name: `${ctx.auth.identityUsername} via ${ctx.auth.clientName}`,
    body_markdown: parsed.value.bodyMd,
    created_at: now
  })
}

// ── 分发入口 ─────────────────────────────────────────────────────────────────

export async function callMcpTool(
  ctx: McpToolContext,
  name: string,
  rawArgs: unknown
): Promise<McpToolResult> {
  const args =
    rawArgs === undefined || rawArgs === null
      ? {}
      : typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : null
  if (args === null) {
    return toolError(
      "INVALID_ARGUMENT",
      "Tool arguments must be a JSON object."
    )
  }

  // 写工具二次硬校验：只读 token 即使绕过 tools/list 直调也一律拒绝（规格 §4.3 / §9）
  if (WRITE_TOOL_NAMES.has(name) && !scopeIncludesWrite(ctx.auth.scope)) {
    return toolError(
      "FORBIDDEN_SCOPE",
      `Tool '${name}' requires 'ciki:write' scope, but this token only has '${ctx.auth.scope}'. Re-authorize with write permission to perform modifications.`
    )
  }

  switch (name) {
    case "list_spaces":
      return handleListSpaces(ctx)
    case "get_tree":
      return handleGetTree(ctx, args)
    case "search_pages":
      return handleSearchPages(ctx, args)
    case "get_page":
      return handleGetPage(ctx, args)
    case "list_comments":
      return handleListComments(ctx, args)
    case "create_page":
      return handleCreatePage(ctx, args)
    case "update_page":
      return handleUpdatePage(ctx, args)
    case "append_content":
      return handleAppendContent(ctx, args)
    case "move_page":
      return handleMovePage(ctx, args)
    case "delete_page":
      return handleDeletePage(ctx, args)
    case "create_comment":
      return handleCreateComment(ctx, args)
    default:
      return toolError(
        "UNKNOWN_TOOL",
        `Unknown tool '${name}'. Call tools/list to see available tools.`
      )
  }
}
