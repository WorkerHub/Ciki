/**
 * 复制页面与子树的核心实现（R13，REST `/api/write/pages/:id/duplicate` 与 MCP `duplicate_page` 共用）：
 *
 * - 直接复用源页的 TipTap JSON（校验 R2 内容对象存在后直接复用 `content_hash` 与派生列），
 *   绝不经 Markdown 中转，保证 `excalidraw`、`htmlEmbed`、合并表格、列宽等富节点 100% 完整保留；
 * - 文件与画布资产只复用引用关系，不复制 R2 文件对象；
 * - 副本生成全新页面 ID、独立版本记录（`version_no` 从 1 起）与 FTS 索引，不复制评论；
 * - `includeSubtree = true` 时按广度优先递归复制全部未删后代，保持原父子层级与同级顺序。
 */
import {
  getPageRow,
  insertPage,
  listChildren,
  updatePageSortOrder,
  type PageRow
} from "../db/queries/pages"
import { insertPageChangeStatement } from "../db/queries/page-changes"
import { insertRevision } from "../db/queries/revisions"
import { readContent } from "./content-store"
import { resolveSpaceRole } from "./space-access"
import { indexPageStatements } from "../lib/fts"
import { normalizePageTitle } from "../lib/page-input"
import { toPlainText } from "../lib/sanitize"
import { pagesTable } from "../lib/tables"
import type { Env } from "../types"

/** 单次子树复制的页面数量上限，防超大子树超时或撞 D1 限额。 */
export const MAX_DUPLICATE_SUBTREE_PAGES = 200
const MAX_DUPLICATE_DEPTH = 100

export type DuplicatePageFailure =
  | "invalid_title"
  | "parent_not_found"
  | "parent_not_visible"
  | "parent_deleted"
  | "parent_in_other_space"
  | "content_unavailable"
  | "subtree_too_large"

export type DuplicatePageOutcome =
  | { ok: true; root: PageRow; copiedCount: number }
  | { ok: false; error: DuplicatePageFailure }

export interface DuplicatePageOptions {
  targetSpaceId: number
  parentId: number | null
  /** 目标同级插入位置（0 起）；省略时同空间同父级插在原页之后，其余插在末尾。 */
  index: number | null
  /** 自定义副本根标题；省略时默认 `${原标题} 副本`（超 255 字符时截断原题以留出后缀）。 */
  title?: string
  includeSubtree: boolean
  userId: number
  siteAdmin: boolean
  now: string
  viaClientName?: string | null
}

/** 构造默认副本标题：「原标题 + ` 副本`」，严格满足 1–255 字符上限。 */
export function buildDefaultDuplicateTitle(sourceTitle: string): string {
  const suffix = " 副本"
  const base = toPlainText(sourceTitle) || "未命名"
  const maxBaseLen = 255 - suffix.length
  const clipped =
    base.length > maxBaseLen ? base.slice(0, maxBaseLen).trimEnd() : base
  return `${clipped || "未命名"}${suffix}`
}

async function listActiveSubtreeRows(
  db: D1Database,
  prefix: string,
  root: PageRow
): Promise<
  { ok: true; rows: PageRow[] } | { ok: false; error: "subtree_too_large" }
> {
  const table = pagesTable(prefix)
  const collected: PageRow[] = [root]
  const seen = new Set<number>([root.id])
  let frontier: number[] = [root.id]

  for (
    let depth = 0;
    depth < MAX_DUPLICATE_DEPTH && frontier.length > 0;
    depth += 1
  ) {
    const nextFrontier: number[] = []
    for (let i = 0; i < frontier.length; i += 80) {
      const chunk = frontier.slice(i, i + 80)
      const placeholders = chunk.map(() => "?").join(", ")
      const rows = await db
        .prepare(
          `SELECT * FROM ${table}
            WHERE parent_id IN (${placeholders})
              AND space_id = ?
              AND deleted_at IS NULL
            ORDER BY parent_id, sort_order, created_at`
        )
        .bind(...chunk, root.space_id)
        .all<PageRow>()

      for (const child of rows.results) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        collected.push(child)
        if (collected.length > MAX_DUPLICATE_SUBTREE_PAGES) {
          return { ok: false, error: "subtree_too_large" }
        }
        nextFrontier.push(child.id)
      }
    }
    frontier = nextFrontier
  }

  return { ok: true, rows: collected }
}

export async function duplicatePageSubtree(
  env: Env,
  prefix: string,
  source: PageRow,
  options: DuplicatePageOptions
): Promise<DuplicatePageOutcome> {
  const db = env.DB
  const { targetSpaceId, parentId, userId, siteAdmin, now } = options

  const rootTitle =
    options.title !== undefined
      ? normalizePageTitle(options.title)
      : buildDefaultDuplicateTitle(source.title)
  if (!rootTitle) {
    return { ok: false, error: "invalid_title" }
  }

  if (parentId !== null) {
    const parentRow = await getPageRow(db, prefix, parentId)
    if (!parentRow) return { ok: false, error: "parent_not_found" }
    const parentRole = await resolveSpaceRole(
      db,
      prefix,
      parentRow.space_id,
      userId,
      siteAdmin
    )
    if (!parentRole) return { ok: false, error: "parent_not_visible" }
    if (parentRow.deleted_at) return { ok: false, error: "parent_deleted" }
    if (parentRow.space_id !== targetSpaceId) {
      return { ok: false, error: "parent_in_other_space" }
    }
  }

  let rowsToCopy: PageRow[] = [source]
  if (options.includeSubtree) {
    const sub = await listActiveSubtreeRows(db, prefix, source)
    if (!sub.ok) return sub
    rowsToCopy = sub.rows
  }

  // 逐页校验 R2 正文对象可读（保证不产生悬空 content_hash 指针；不复制字节，不经 Markdown 中转）。
  const verifiedHashes = new Set<string>()
  for (const item of rowsToCopy) {
    if (verifiedHashes.has(item.content_hash)) continue
    try {
      await readContent(env, item.content_hash)
      verifiedHashes.add(item.content_hash)
    } catch {
      return { ok: false, error: "content_unavailable" }
    }
  }

  // 计算副本根在目标同级里的插入位置（默认：同空间同父级放在原页之后，其余放在末尾）。
  const targetSiblings = await listChildren(db, prefix, targetSpaceId, parentId)
  let insertIndex: number
  if (options.index !== null) {
    insertIndex = Math.min(Math.max(options.index, 0), targetSiblings.length)
  } else if (
    targetSpaceId === source.space_id &&
    parentId === source.parent_id
  ) {
    const sourcePos = targetSiblings.findIndex((row) => row.id === source.id)
    insertIndex = sourcePos >= 0 ? sourcePos + 1 : targetSiblings.length
  } else {
    insertIndex = targetSiblings.length
  }

  const idMap = new Map<number, number>()
  let newRoot: PageRow | null = null

  for (let i = 0; i < rowsToCopy.length; i += 1) {
    const orig = rowsToCopy[i]
    const isRoot = i === 0
    const nextParentId = isRoot
      ? parentId
      : (idMap.get(orig.parent_id ?? -1) ?? parentId)
    const nextTitle = isRoot ? rootTitle : orig.title
    const nextSortOrder = isRoot ? insertIndex : orig.sort_order

    const inserted = await insertPage(db, prefix, {
      space_id: targetSpaceId,
      parent_id: nextParentId,
      title: nextTitle,
      sort_order: nextSortOrder,
      content_hash: orig.content_hash,
      content_html: orig.content_html,
      content_text: orig.content_text,
      content_md: orig.content_md,
      created_by: userId,
      updated_by: userId,
      created_at: now,
      updated_at: now,
      deleted_at: null
    }).run()

    const newId = inserted.meta.last_row_id
    idMap.set(orig.id, newId)

    const createdRow: PageRow = {
      id: newId,
      space_id: targetSpaceId,
      parent_id: nextParentId,
      title: nextTitle,
      sort_order: nextSortOrder,
      content_hash: orig.content_hash,
      content_html: orig.content_html,
      content_text: orig.content_text,
      content_md: orig.content_md,
      created_by: userId,
      updated_by: userId,
      created_at: now,
      updated_at: now,
      deleted_at: null
    }
    if (isRoot) newRoot = createdRow

    const batchStatements: D1PreparedStatement[] = [
      insertRevision(db, prefix, {
        page_id: newId,
        title: nextTitle,
        content_hash: orig.content_hash,
        editor_id: userId,
        created_at: now
      }),
      ...indexPageStatements(db, prefix, {
        id: newId,
        title: nextTitle,
        contentText: orig.content_text
      }),
      insertPageChangeStatement(db, prefix, {
        pageId: newId,
        spaceId: targetSpaceId,
        eventType: "created",
        versionNo: 1,
        actorId: userId,
        viaClientName: options.viaClientName ?? null,
        createdAt: now
      })
    ]

    // 根副本插入到同级中间时，同步稠密重排该层同级顺序。
    if (isRoot) {
      const ordered = targetSiblings.map((row) => ({
        id: row.id,
        order: row.sort_order
      }))
      ordered.splice(insertIndex, 0, { id: newId, order: insertIndex })
      ordered.forEach((row, order) => {
        if (row.id !== newId && row.order !== order) {
          batchStatements.push(updatePageSortOrder(db, prefix, row.id, order))
        }
      })
    }

    await db.batch(batchStatements)
  }

  return {
    ok: true,
    root: newRoot!,
    copiedCount: rowsToCopy.length
  }
}
