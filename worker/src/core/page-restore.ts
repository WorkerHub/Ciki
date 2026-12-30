/**
 * 页面软删与回收站恢复的共享核心例程（R12 / R15）：
 *
 * - `softDeletePageSubtree`：软删整棵子树、记录 `deleted_by`、清理 FTS、记 `deleted` 变更事件；
 * - `restoreTrashedSubtree`：恢复同一删除批次的整棵子树、分批重建 FTS、记 `restored` 变更事件；
 *   支持 `fallbackToRoot`：原父页已不存在、已软删或跨空间时自动挂回原空间根级并返回 `restoredToRoot: true`。
 */
import {
  getPageRow,
  listSubtreeDeletedRows,
  maxSortOrder,
  restoreSubtree,
  softDeleteSubtree,
  type PageRow
} from "../db/queries/pages"
import { insertPageChangeStatement } from "../db/queries/page-changes"
import { indexPageStatements } from "../lib/fts"
import { pagesTable } from "../lib/tables"

const RESTORE_FTS_CHUNK_SIZE = 40

/** 软删页面及其子树，并同步写入一条 `deleted` 变更事件。 */
export async function softDeletePageSubtree(
  db: D1Database,
  prefix: string,
  page: PageRow,
  options: { userId: number; now: string; viaClientName?: string | null }
): Promise<void> {
  await db.batch([
    ...softDeleteSubtree(db, prefix, page.id, options.now, options.userId),
    insertPageChangeStatement(db, prefix, {
      pageId: page.id,
      spaceId: page.space_id,
      eventType: "deleted",
      actorId: options.userId,
      viaClientName: options.viaClientName ?? null,
      createdAt: options.now
    })
  ])
}

export type RestoreTrashedOutcome =
  | {
      ok: true
      page: PageRow
      restoredCount: number
      restoredToRoot: boolean
    }
  | { ok: false; error: "parent_deleted" }

/**
 * 恢复已软删除页面（含同一删除批次的全部后代子树）：
 * - `fallbackToRoot = false`（站内旧口径）：原父页已软删时返回 `parent_deleted`；
 * - `fallbackToRoot = true`（R12 API/MCP 口径）：原父页不存在、已软删或不在原空间时，
 *   自动恢复到原空间根级末尾，并置 `restoredToRoot = true`。
 */
export async function restoreTrashedSubtree(
  db: D1Database,
  prefix: string,
  page: PageRow & { deleted_at: string },
  options: {
    userId: number
    now: string
    fallbackToRoot: boolean
    viaClientName?: string | null
  }
): Promise<RestoreTrashedOutcome> {
  let restoredToRoot = false
  if (page.parent_id !== null) {
    const parent = await getPageRow(db, prefix, page.parent_id)
    const parentMissingOrDeleted =
      !parent || parent.deleted_at !== null || parent.space_id !== page.space_id
    if (parentMissingOrDeleted) {
      if (!options.fallbackToRoot) {
        if (parent?.deleted_at) {
          return { ok: false, error: "parent_deleted" }
        }
      } else {
        restoredToRoot = true
      }
    }
  }

  const deletedRows = await listSubtreeDeletedRows(
    db,
    prefix,
    page.id,
    page.deleted_at
  )
  const statements: D1PreparedStatement[] = [
    ...restoreSubtree(db, prefix, page.id, page.deleted_at, options.now)
  ]

  if (restoredToRoot) {
    const nextOrder = await maxSortOrder(db, prefix, page.space_id, null)
    statements.push(
      db
        .prepare(
          `UPDATE ${pagesTable(prefix)}
              SET parent_id = NULL, sort_order = ?, updated_at = ?
            WHERE id = ?`
        )
        .bind(nextOrder, options.now, page.id)
    )
  }

  statements.push(
    insertPageChangeStatement(db, prefix, {
      pageId: page.id,
      spaceId: page.space_id,
      eventType: "restored",
      actorId: options.userId,
      viaClientName: options.viaClientName ?? null,
      createdAt: options.now
    })
  )

  await db.batch(statements)

  // 分批重建 FTS 索引，避免大子树恢复一次性撑爆单个 db.batch。
  for (let i = 0; i < deletedRows.length; i += RESTORE_FTS_CHUNK_SIZE) {
    const chunk = deletedRows.slice(i, i + RESTORE_FTS_CHUNK_SIZE)
    await db.batch(
      chunk.flatMap((row) =>
        indexPageStatements(db, prefix, {
          id: row.id,
          title: row.title,
          contentText: row.content_text
        })
      )
    )
  }

  const refreshed = (await getPageRow(db, prefix, page.id)) ?? {
    ...page,
    parent_id: restoredToRoot ? null : page.parent_id,
    deleted_at: null,
    deleted_by: null,
    updated_at: options.now
  }

  return {
    ok: true,
    page: refreshed,
    restoredCount: Math.max(1, deletedRows.length),
    restoredToRoot
  }
}
