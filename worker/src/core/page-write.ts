/**
 * 页面写入的单一写路径：正文上 R2 + 衍生件/版本/FTS 落 D1。
 *
 * `/api/pages` 的新建/保存/回滚与 `/api/import/pages` 的导入都走这里，
 * 保证「导入更新同名页 = 与正常保存同一路径」：有改动都追加一条版本、都同步
 * 搜索索引，没有第二套写法。
 *
 * 顺序定死（规格「读写路径」）：算 JSON → 算哈希 → PUT 对象 → 单次 `db.batch()`
 * 落衍生件 + `content_hash` + 新版本行（新建页例外：先插入页面行拿到自增 id，再用
 * 一次 batch 写版本与索引，见 `createPage`）。先 R2 后 D1，失败只产孤儿对象（由月度内容 GC
 * 收），绝不允许 D1 指针悬空。正文全等的保存在 PUT 之前就返回：不写行、不追加版本；
 * 只有标题变则原地更新标题与搜索索引（同样不追加版本、不新增对象）。
 *
 * 正文只以 `content/<sha256>` 对象存在（`core/content-store.ts`）；D1 留
 * `content_html` / `content_text` / `content_md` 三件派生件，读页、搜索、MD 下载
 * 全走 D1，热路径不碰 R2。
 *
 * 保留数修剪（规格「保留数设置」）在 `savePageContent` 里落地：新增版本之后，把该页
 * 超出上限的最旧版本删掉，与其他写入语句在同一个 `db.batch()` 事务里。
 */
import {
  insertPage,
  maxSortOrder,
  permanentDeleteSubtree,
  updateDeletedPageContent,
  updatePageContent,
  updatePageTitle,
  type PageRow
} from "../db/queries/pages"
import { insertPageChangeStatement } from "../db/queries/page-changes"
import {
  insertRevision,
  trimPageRevisionStatement,
  type RevisionRow
} from "../db/queries/revisions"
import { hashContent, putContent, putContentHashed } from "./content-store"
import { indexPageStatements } from "../lib/fts"
import { pagesFtsTable } from "../lib/tables"
import type { PageContent } from "../lib/page-input"
import {
  revisionContent,
  type RevisionContentResult
} from "../lib/revision-content"
import type { Env } from "../types"
import { readRetentionLimit } from "./revision-retention"

export interface PageWriteOptions {
  content: PageContent
  userId: number
  now: string
  /**
   * 正文全等但标题变化时是否生成一条新版本记录（默认 `false`，保持站内保存口径；
   * 外部 API 写接口与 MCP 传 `true`，保证改名也能递增 `version_no` 与触发乐观锁）。
   */
  recordTitleOnlyRevision?: boolean
  /** 若经 MCP 客户端触发，记录客户端名以便变更流审计。 */
  viaClientName?: string | null
}

/**
 * 正文部分（哈希 + HTML + 纯文本）是否全等 = 本次保存是否不需要新版本。
 *
 * **标题不参与**：改名是页级元数据变更，不能长版本（用户口径「改名应零版本增长」）。
 * 比对口径是「服务端归一化后的值」对「上次归一化落库的值」，逐字节严格比较。
 * 不比较 `parent_id` / `space_id` / `sort_order`（这三项不归保存管）。宁可多记一条
 * 版本，也不吞掉真实正文改动。
 */
export function bodyUnchanged(
  existing: PageRow,
  content: PageContent,
  hash: string
): boolean {
  return (
    existing.content_hash === hash &&
    existing.content_html === content.contentHtml &&
    existing.content_text === content.contentText
  )
}

/** 新建页面（追加到同级末尾），同时写首条版本与 FTS。 */
export async function createPage(
  env: Env,
  prefix: string,
  options: PageWriteOptions & { parentId: number | null; spaceId: number }
): Promise<PageRow> {
  const { content, userId, now, parentId, spaceId } = options
  const db = env.DB
  const hash = await putContent(env, content.contentJson)

  const row = {
    space_id: spaceId,
    parent_id: parentId,
    title: content.title,
    sort_order: await maxSortOrder(db, prefix, spaceId, parentId),
    content_hash: hash,
    content_html: content.contentHtml,
    content_text: content.contentText,
    content_md: content.contentMd,
    created_by: userId,
    updated_by: userId,
    created_at: now,
    updated_at: now,
    deleted_at: null
  }

  // 页面 id 只认 INSERT 返回的 `last_row_id`：自增 id 由 SQLite 当场发号，这是唯一
  // 可信的来源。首条版本与索引行都按这个显式 id 写，绝不从语句在 batch 里的位置
  // 推断——`last_insert_rowid()` 会被上一条 INSERT（版本行）覆盖，正是索引行写成
  // 版本 rowid、搜索命中错页的成因。
  const pageInsert = await insertPage(db, prefix, row).run()
  const id = pageInsert.meta.last_row_id

  try {
    // 版本 + 索引同一个事务：不会出现「有版本、没索引」的半套。
    await db.batch([
      insertRevision(db, prefix, {
        page_id: id,
        title: content.title,
        content_hash: hash,
        editor_id: userId,
        created_at: now
      }),
      ...indexPageStatements(db, prefix, {
        id,
        title: content.title,
        contentText: content.contentText
      }),
      insertPageChangeStatement(db, prefix, {
        pageId: id,
        spaceId,
        eventType: "created",
        versionNo: 1,
        actorId: userId,
        viaClientName: options.viaClientName ?? null,
        createdAt: now
      })
    ])
  } catch (error) {
    // 页面行已经落地而这一步失败：把该行收回（此时没有版本、评论或索引行可删），
    // 保持「要么整页建好、要么什么都没建」；正文对象成孤儿，由月度 GC 收。
    // 收回本身失败不掩盖原错误。
    await db
      .batch(permanentDeleteSubtree(db, prefix, id))
      .catch(() => undefined)
    throw error
  }

  return { id, ...row }
}

/**
 * 只改标题（页级元数据）：不产新版本、不新增/不改 R2 对象，只把标题与 FTS 同批改写。
 * 标题相同是空操作（不写库、不涨 `updated_at`），与「无改动保存」同一口径。
 *
 * 抽出来给 `/api/write/pages/:id` 的 title-only 更新用：那条入口没有正文可重算，
 * 不能为了复用 `savePageContent` 去 R2 取一遍 JSON。
 */
export async function renamePage(
  env: Env,
  prefix: string,
  existing: PageRow,
  options: {
    title: string
    userId: number
    now: string
    viaClientName?: string | null
  }
): Promise<PageRow> {
  if (existing.title === options.title) return existing
  const db = env.DB
  const results = await db.batch([
    updatePageTitle(db, prefix, {
      id: existing.id,
      title: options.title,
      updated_by: options.userId,
      updated_at: options.now
    }),
    ...indexPageStatements(db, prefix, {
      id: existing.id,
      title: options.title,
      contentText: existing.content_text
    }),
    insertPageChangeStatement(db, prefix, {
      pageId: existing.id,
      spaceId: existing.space_id,
      eventType: "updated",
      actorId: options.userId,
      viaClientName: options.viaClientName ?? null,
      createdAt: options.now
    })
  ])
  if (results[0]?.meta?.changes === 0) {
    // 并发软删兜底：页行未改到（已进回收站），清除刚写入的 FTS 幽灵行。
    await db
      .prepare(`DELETE FROM ${pagesFtsTable(prefix)} WHERE page_id = ?`)
      .bind(existing.id)
      .run()
  }
  return {
    ...existing,
    title: options.title,
    updated_by: options.userId,
    updated_at: options.now
  }
}

/**
 * 只改标题并生成一条版本记录（供 `/api/write/pages/:id` 与 MCP `update_page` 共用）：
 * 不碰正文对象（富节点页面安全可用），但与正文修改一样递增 `version_no`、同步 FTS
 * 并执行保留数修剪，确保改名可回滚且旧 `expected_version_no` 会触发并发冲突。
 * 标题相同仍是空操作（不写库、不涨版本）。
 *
 * 若页面在并发下已被软删，返回 `notFound: true`。
 */
export async function renamePageWithRevision(
  env: Env,
  prefix: string,
  existing: PageRow,
  options: {
    title: string
    userId: number
    now: string
    viaClientName?: string | null
  }
): Promise<{ page: PageRow; changed: boolean; notFound?: boolean }> {
  if (existing.title === options.title) {
    return { page: existing, changed: false }
  }
  const db = env.DB
  const statements: D1PreparedStatement[] = [
    updatePageTitle(db, prefix, {
      id: existing.id,
      title: options.title,
      updated_by: options.userId,
      updated_at: options.now
    }),
    insertRevision(db, prefix, {
      page_id: existing.id,
      title: options.title,
      content_hash: existing.content_hash,
      editor_id: options.userId,
      created_at: options.now
    }),
    ...indexPageStatements(db, prefix, {
      id: existing.id,
      title: options.title,
      contentText: existing.content_text
    }),
    insertPageChangeStatement(db, prefix, {
      pageId: existing.id,
      spaceId: existing.space_id,
      eventType: "updated",
      actorId: options.userId,
      viaClientName: options.viaClientName ?? null,
      createdAt: options.now
    })
  ]
  const limit = await readRetentionLimit(db, prefix)
  if (limit !== null) {
    statements.push(trimPageRevisionStatement(db, prefix, existing.id, limit))
  }
  const results = await db.batch(statements)
  if (results[0]?.meta?.changes === 0) {
    await db
      .prepare(`DELETE FROM ${pagesFtsTable(prefix)} WHERE page_id = ?`)
      .bind(existing.id)
      .run()
    return { page: existing, changed: false, notFound: true }
  }
  return {
    page: {
      ...existing,
      title: options.title,
      updated_by: options.userId,
      updated_at: options.now
    },
    changed: true
  }
}

/**
 * 覆盖既有页面的内容（保存/回滚/导入更新共用）。
 *
 * 正文全等（哈希 + HTML + 纯文本）即不产新版本、不上传对象：
 * - 标题也没变 → 完全无改动，直接返回现存行；
 * - 只有标题变了 → 页级元数据原地更新（只写 title + 更新时间，同步 FTS），不写版本行。
 *
 * 正文有改动 → 先 PUT 内容对象，再在一个事务里写页面行 + 新版本 + FTS + 修剪。
 */
export async function savePageContent(
  env: Env,
  prefix: string,
  existing: PageRow,
  options: PageWriteOptions
): Promise<PageRow> {
  const { content, userId, now } = options
  const db = env.DB
  const hash = await hashContent(content.contentJson)

  if (bodyUnchanged(existing, content, hash)) {
    if (existing.title === content.title) return existing
    if (options.recordTitleOnlyRevision) {
      const renamed = await renamePageWithRevision(env, prefix, existing, {
        title: content.title,
        userId,
        now,
        viaClientName: options.viaClientName ?? null
      })
      return renamed.page
    }
    // 改名：不产新版本、不新增 R2 对象，只把标题当元数据改写（搜索索引跟着换标题）。
    return renamePage(env, prefix, existing, {
      title: content.title,
      userId,
      now,
      viaClientName: options.viaClientName ?? null
    })
  }

  // 先 R2 后 D1：对象写成功才动库，指针永不悬空。
  await putContentHashed(env, hash, content.contentJson)

  const statements = [
    updatePageContent(db, prefix, {
      id: existing.id,
      title: content.title,
      content_hash: hash,
      content_html: content.contentHtml,
      content_text: content.contentText,
      content_md: content.contentMd,
      updated_by: userId,
      updated_at: now
    }),
    insertRevision(db, prefix, {
      page_id: existing.id,
      title: content.title,
      content_hash: hash,
      editor_id: userId,
      created_at: now
    }),
    ...indexPageStatements(db, prefix, {
      id: existing.id,
      title: content.title,
      contentText: content.contentText
    }),
    insertPageChangeStatement(db, prefix, {
      pageId: existing.id,
      spaceId: existing.space_id,
      eventType: "updated",
      actorId: userId,
      viaClientName: options.viaClientName ?? null,
      createdAt: now
    })
  ]

  // 修剪与插入同一个事务：要么「新版本进、超出的最旧版本出」一起生效，要么都不生效。
  const limit = await readRetentionLimit(db, prefix)
  if (limit !== null) {
    statements.push(trimPageRevisionStatement(db, prefix, existing.id, limit))
  }

  const results = await db.batch(statements)
  if (results[0]?.meta?.changes === 0) {
    // 并发软删兜底：避免已软删页面残留在 FTS 索引里。
    await db
      .prepare(`DELETE FROM ${pagesFtsTable(prefix)} WHERE page_id = ?`)
      .bind(existing.id)
      .run()
  }

  return {
    ...existing,
    title: content.title,
    content_hash: hash,
    content_html: content.contentHtml,
    content_text: content.contentText,
    content_md: content.contentMd,
    updated_by: userId,
    updated_at: now
  }
}

export type RestoreVersionOutcome =
  | { ok: true; page: PageRow }
  | Extract<RevisionContentResult, { ok: false }>

/**
 * 恢复页面到指定历史版本（R11，REST `/api/write/pages/:id/versions/:version_no/restore`
 * 与 MCP `restore_version` 共用）：
 * - 始终追加一条新版本记录（不回滚 `version_no` 计数），复用内容对象哈希；
 * - 若页面未软删，同步更新页面正文与 FTS 索引；
 * - 若页面已软删，仅更新页面正文并追加版本，**不自动取消软删、不回填 FTS**。
 */
export async function restorePageVersion(
  env: Env,
  prefix: string,
  existing: PageRow,
  revision: RevisionRow,
  options: { userId: number; now: string; viaClientName?: string | null }
): Promise<RestoreVersionOutcome> {
  const loaded = await revisionContent(env, revision)
  if (!loaded.ok) return loaded

  const content = loaded.value
  const db = env.DB
  const hash = await hashContent(content.contentJson)
  await putContentHashed(env, hash, content.contentJson)

  const isDeleted = existing.deleted_at !== null
  const statements: D1PreparedStatement[] = [
    isDeleted
      ? updateDeletedPageContent(db, prefix, {
          id: existing.id,
          title: content.title,
          content_hash: hash,
          content_html: content.contentHtml,
          content_text: content.contentText,
          content_md: content.contentMd,
          updated_by: options.userId,
          updated_at: options.now
        })
      : updatePageContent(db, prefix, {
          id: existing.id,
          title: content.title,
          content_hash: hash,
          content_html: content.contentHtml,
          content_text: content.contentText,
          content_md: content.contentMd,
          updated_by: options.userId,
          updated_at: options.now
        }),
    insertRevision(db, prefix, {
      page_id: existing.id,
      title: content.title,
      content_hash: hash,
      editor_id: options.userId,
      created_at: options.now
    })
  ]

  if (!isDeleted) {
    statements.push(
      ...indexPageStatements(db, prefix, {
        id: existing.id,
        title: content.title,
        contentText: content.contentText
      })
    )
  }

  statements.push(
    insertPageChangeStatement(db, prefix, {
      pageId: existing.id,
      spaceId: existing.space_id,
      eventType: "updated",
      actorId: options.userId,
      viaClientName: options.viaClientName ?? null,
      createdAt: options.now
    })
  )

  const limit = await readRetentionLimit(db, prefix)
  if (limit !== null) {
    statements.push(trimPageRevisionStatement(db, prefix, existing.id, limit))
  }

  await db.batch(statements)

  return {
    ok: true,
    page: {
      ...existing,
      title: content.title,
      content_hash: hash,
      content_html: content.contentHtml,
      content_text: content.contentText,
      content_md: content.contentMd,
      updated_by: options.userId,
      updated_at: options.now
    }
  }
}
