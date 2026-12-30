import {
  commentsTable,
  pagesFtsTable,
  pagesTable,
  revisionsTable,
  spacesTable,
  usersTable
} from "../../lib/tables"

/**
 * 页面行（新基线：id 全站整数自增，正文只留 `content_hash` 指针）。
 *
 * 正文 JSON 不在 D1：`content_hash` 指向 `ciki-content` 里的 `content/<sha256>` 对象，
 * 需要原文的入口（编辑器 `?format=json`、版本查看/回滚、只读接口 `?format=json`）
 * 经 `core/content-store.ts` 按哈希取回。热路径（读页 HTML、搜索、MD 下载）只读本表。
 */
export interface PageRow {
  id: number
  space_id: number
  parent_id: number | null
  title: string
  sort_order: number
  content_hash: string
  content_html: string
  content_text: string
  content_md: string
  created_by: number
  updated_by: number
  created_at: string
  updated_at: string
  deleted_at: string | null
  deleted_by?: number | null
}

/** 列表/树只用元数据，避免把每页的派生正文读进 D1 结果集。 */
export type PageSummaryRow = Pick<
  PageRow,
  "id" | "parent_id" | "title" | "sort_order" | "updated_at"
>
export type PageChildRow = Pick<
  PageRow,
  "id" | "parent_id" | "sort_order" | "created_at"
>
export interface TrashRow {
  id: number
  space_id: number
  space_name: string
  parent_id: number | null
  title: string
  created_at: string
  updated_at: string
  deleted_at: string
  deleted_by: number | null
  deleted_by_name: string | null
  child_count: number
}
/** 恢复时重建 FTS 索引只需要这几个字段。 */
export type RestoreRow = Pick<PageRow, "id" | "title" | "content_text">

/** 递归树查询的最大深度上限，防异常环导致 SQLite 无限递归。 */
const MAX_TREE_DEPTH = 100

/** 递归子树 CTE（含根，不按删除状态过滤；内置深度与路径去重，防环死循环）。 */
function subtreeCte(prefix: string): string {
  return `WITH RECURSIVE sub(id, depth, path) AS (
    SELECT id, 0, ',' || id || ',' FROM ${pagesTable(prefix)} WHERE id = ?
    UNION ALL
    SELECT p.id, sub.depth + 1, sub.path || p.id || ','
      FROM ${pagesTable(prefix)} p
      JOIN sub ON p.parent_id = sub.id
     WHERE sub.depth < ${MAX_TREE_DEPTH}
       AND instr(sub.path, ',' || p.id || ',') = 0
  )`
}

export async function listPageRows(
  db: D1Database,
  prefix: string,
  spaceId: number
): Promise<PageSummaryRow[]> {
  const rows = await db
    .prepare(
      `SELECT id, parent_id, title, sort_order, updated_at
         FROM ${pagesTable(prefix)}
        WHERE deleted_at IS NULL AND space_id = ?
        ORDER BY sort_order, created_at`
    )
    .bind(spaceId)
    .all<PageSummaryRow>()
  return rows.results
}

export async function getPageRow(
  db: D1Database,
  prefix: string,
  id: number
): Promise<PageRow | null> {
  return db
    .prepare(`SELECT * FROM ${pagesTable(prefix)} WHERE id = ?`)
    .bind(id)
    .first<PageRow>()
}

export interface AncestorRow {
  id: number
  title: string
}

/**
 * 向上取祖先链（不含自身，根 → 直接父页）。顶层页（`parent_id` 为 NULL）
 * 返回空数组。递归每一步都要求节点未软删且同空间：遇到软删、跨空间或
 * `parent_id` 悬空（指向不存在的 id）时链路在该点截断，不报错。
 */
export async function listAncestors(
  db: D1Database,
  prefix: string,
  pageId: number,
  spaceId: number
): Promise<AncestorRow[]> {
  const table = pagesTable(prefix)
  const rows = await db
    .prepare(
      `WITH RECURSIVE anc(id, title, parent_id, depth, path) AS (
         SELECT id, title, parent_id, 0, ',' || id || ','
           FROM ${table}
          WHERE id = ? AND space_id = ? AND deleted_at IS NULL
         UNION ALL
         SELECT p.id, p.title, p.parent_id, anc.depth + 1, anc.path || p.id || ','
           FROM anc
           JOIN ${table} p
             ON p.id = anc.parent_id
            AND p.space_id = ?
            AND p.deleted_at IS NULL
          WHERE anc.depth < ${MAX_TREE_DEPTH}
            AND instr(anc.path, ',' || p.id || ',') = 0
       )
       SELECT id, title
         FROM anc
        WHERE id != ?
        ORDER BY depth DESC`
    )
    .bind(pageId, spaceId, spaceId, pageId)
    .all<AncestorRow>()
  return rows.results
}

/**
 * 批量向上取多篇页面的祖先链（单次递归 CTE 消除搜索结果的 N+1 查询）。
 * 返回 `Map<pageId, AncestorRow[]>`（根 → 直接父页顺序），与 `listAncestors` 口径完全一致。
 */
export async function listAncestorsBatch(
  db: D1Database,
  prefix: string,
  targets: Array<{ pageId: number; spaceId: number }>
): Promise<Map<number, AncestorRow[]>> {
  const result = new Map<number, AncestorRow[]>()
  const unique = Array.from(
    new Map(targets.map((item) => [item.pageId, item])).values()
  )
  if (unique.length === 0) return result

  const table = pagesTable(prefix)
  const CHUNK = 90
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK)
    const placeholders = chunk.map(() => "?").join(", ")
    const rows = await db
      .prepare(
        `WITH RECURSIVE anc(origin_id, origin_space_id, id, title, parent_id, depth, path) AS (
           SELECT id, space_id, id, title, parent_id, 0, ',' || id || ','
             FROM ${table}
            WHERE id IN (${placeholders}) AND deleted_at IS NULL
           UNION ALL
           SELECT anc.origin_id, anc.origin_space_id, p.id, p.title, p.parent_id,
                  anc.depth + 1, anc.path || p.id || ','
             FROM anc
             JOIN ${table} p
               ON p.id = anc.parent_id
              AND p.space_id = anc.origin_space_id
              AND p.deleted_at IS NULL
            WHERE anc.depth < ${MAX_TREE_DEPTH}
              AND instr(anc.path, ',' || p.id || ',') = 0
         )
         SELECT origin_id AS originId, id, title
           FROM anc
          WHERE id != origin_id
          ORDER BY origin_id, depth DESC`
      )
      .bind(...chunk.map((item) => item.pageId))
      .all<{ originId: number; id: number; title: string }>()

    for (const row of rows.results) {
      const list = result.get(row.originId)
      if (list) list.push({ id: row.id, title: row.title })
      else result.set(row.originId, [{ id: row.id, title: row.title }])
    }
  }
  return result
}

export async function listChildren(
  db: D1Database,
  prefix: string,
  spaceId: number,
  parentId: number | null
): Promise<PageChildRow[]> {
  const table = pagesTable(prefix)
  const columns = "id, parent_id, sort_order, created_at"
  const sql =
    parentId === null
      ? `SELECT ${columns} FROM ${table} WHERE space_id = ? AND parent_id IS NULL AND deleted_at IS NULL ORDER BY sort_order, created_at`
      : `SELECT ${columns} FROM ${table} WHERE space_id = ? AND parent_id = ? AND deleted_at IS NULL ORDER BY sort_order, created_at`
  const stmt = db.prepare(sql)
  const rows =
    parentId === null
      ? await stmt.bind(spaceId).all<PageChildRow>()
      : await stmt.bind(spaceId, parentId).all<PageChildRow>()
  return rows.results
}

export async function maxSortOrder(
  db: D1Database,
  prefix: string,
  spaceId: number,
  parentId: number | null
): Promise<number> {
  const table = pagesTable(prefix)
  const sql =
    parentId === null
      ? `SELECT MAX(sort_order) AS max FROM ${table} WHERE space_id = ? AND parent_id IS NULL`
      : `SELECT MAX(sort_order) AS max FROM ${table} WHERE space_id = ? AND parent_id = ?`
  const stmt = db.prepare(sql)
  const row =
    parentId === null
      ? await stmt.bind(spaceId).first<{ max: number | null }>()
      : await stmt.bind(spaceId, parentId).first<{ max: number | null }>()
  return (row?.max ?? -1) + 1
}

/**
 * 同父级下的同名未删页面（导入 conflict="update" 的冲突判定）：
 * 同名多页时取排序最前的一条。
 */
export async function findSiblingByTitle(
  db: D1Database,
  prefix: string,
  spaceId: number,
  parentId: number | null,
  title: string
): Promise<PageRow | null> {
  const table = pagesTable(prefix)
  const sql =
    parentId === null
      ? `SELECT * FROM ${table} WHERE space_id = ? AND parent_id IS NULL AND title = ? AND deleted_at IS NULL ORDER BY sort_order, created_at LIMIT 1`
      : `SELECT * FROM ${table} WHERE space_id = ? AND parent_id = ? AND title = ? AND deleted_at IS NULL ORDER BY sort_order, created_at LIMIT 1`
  const stmt = db.prepare(sql)
  const row =
    parentId === null
      ? await stmt.bind(spaceId, title).first<PageRow>()
      : await stmt.bind(spaceId, parentId, title).first<PageRow>()
  return row ?? null
}

/** 新建页面行（id 由 SQLite 自增发号，调用方回读拿到它）。 */
export function insertPage(
  db: D1Database,
  prefix: string,
  page: Omit<PageRow, "id">
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO ${pagesTable(prefix)}
        (space_id, parent_id, title, sort_order, content_hash, content_html,
         content_text, content_md, created_by, updated_by, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    )
    .bind(
      page.space_id,
      page.parent_id,
      page.title,
      page.sort_order,
      page.content_hash,
      page.content_html,
      page.content_text,
      page.content_md,
      page.created_by,
      page.updated_by,
      page.created_at,
      page.updated_at
    )
}

export function updatePageContent(
  db: D1Database,
  prefix: string,
  page: {
    id: number
    title: string
    content_hash: string
    content_html: string
    content_text: string
    content_md: string
    updated_by: number
    updated_at: string
  }
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ${pagesTable(prefix)}
          SET title = ?, content_hash = ?, content_html = ?, content_text = ?,
              content_md = ?, updated_by = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`
    )
    .bind(
      page.title,
      page.content_hash,
      page.content_html,
      page.content_text,
      page.content_md,
      page.updated_by,
      page.updated_at,
      page.id
    )
}

/**
 * 允许更新已软删除页面的正文（R11：对已软删除页面恢复历史版本时不自动取消软删、不写 FTS）。
 */
export function updateDeletedPageContent(
  db: D1Database,
  prefix: string,
  page: {
    id: number
    title: string
    content_hash: string
    content_html: string
    content_text: string
    content_md: string
    updated_by: number
    updated_at: string
  }
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ${pagesTable(prefix)}
          SET title = ?, content_hash = ?, content_html = ?, content_text = ?,
              content_md = ?, updated_by = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NOT NULL`
    )
    .bind(
      page.title,
      page.content_hash,
      page.content_html,
      page.content_text,
      page.content_md,
      page.updated_by,
      page.updated_at,
      page.id
    )
}

/**
 * 画布预览回填：CAS 条件更新 content_hash、content_html、content_md。
 * 零版本增长：不修改 versionNo、page_revisions、updated_by、updated_at、FTS。
 */
export function updatePageCanvasPreview(
  db: D1Database,
  prefix: string,
  params: {
    id: number
    oldHash: string
    newHash: string
    contentHtml: string
    contentMd: string
  }
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ${pagesTable(prefix)}
          SET content_hash = ?, content_html = ?, content_md = ?
        WHERE id = ? AND content_hash = ? AND deleted_at IS NULL`
    )
    .bind(
      params.newHash,
      params.contentHtml,
      params.contentMd,
      params.id,
      params.oldHash
    )
}

/**
 * 只改标题（页级元数据，不参与版本增长）：正文列与 `content_hash` 一律不动。
 */
export function updatePageTitle(
  db: D1Database,
  prefix: string,
  page: { id: number; title: string; updated_by: number; updated_at: string }
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ${pagesTable(prefix)}
          SET title = ?, updated_by = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`
    )
    .bind(page.title, page.updated_by, page.updated_at, page.id)
}

export function updatePagePlacement(
  db: D1Database,
  prefix: string,
  id: number,
  spaceId: number,
  parentId: number | null,
  sortOrder: number,
  updatedAt: string
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ${pagesTable(prefix)} SET space_id = ?, parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`
    )
    .bind(spaceId, parentId, sortOrder, updatedAt, id)
}

/**
 * 跨空间移动：整棵后代子树的 space_id 一起改，保持「父子关系只在同空间内」
 * 的不变量。子树的 parent_id 不变，只改归属空间。
 */
export function updateSubtreeSpace(
  db: D1Database,
  prefix: string,
  rootId: number,
  spaceId: number
): D1PreparedStatement {
  return db
    .prepare(
      `${subtreeCte(prefix)} UPDATE ${pagesTable(prefix)} SET space_id = ? WHERE id IN (SELECT id FROM sub)`
    )
    .bind(rootId, spaceId)
}

export function updatePageSortOrder(
  db: D1Database,
  prefix: string,
  id: number,
  sortOrder: number
): D1PreparedStatement {
  return db
    .prepare(`UPDATE ${pagesTable(prefix)} SET sort_order = ? WHERE id = ?`)
    .bind(sortOrder, id)
}

/** 子树全部 id（含根，含已删除节点）。 */
export async function listSubtreeIds(
  db: D1Database,
  prefix: string,
  rootId: number
): Promise<number[]> {
  const rows = await db
    .prepare(`${subtreeCte(prefix)} SELECT id FROM sub`)
    .bind(rootId)
    .all<{ id: number }>()
  return rows.results.map((row) => row.id)
}

/** 子树里指定删除批次的页面（恢复时用）。 */
export async function listSubtreeDeletedRows(
  db: D1Database,
  prefix: string,
  rootId: number,
  deletedAt: string
): Promise<RestoreRow[]> {
  const rows = await db
    .prepare(
      `${subtreeCte(prefix)} SELECT id, title, content_text FROM ${pagesTable(prefix)} WHERE id IN (SELECT id FROM sub) AND deleted_at = ? ORDER BY sort_order`
    )
    .bind(rootId, deletedAt)
    .all<RestoreRow>()
  return rows.results
}

/** 软删整棵子树：一次 UPDATE 统一写同一个 deleted_at 与 deleted_by，再清 FTS。 */
export function softDeleteSubtree(
  db: D1Database,
  prefix: string,
  rootId: number,
  deletedAt: string,
  deletedBy?: number | null
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `${subtreeCte(prefix)} UPDATE ${pagesTable(prefix)} SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id IN (SELECT id FROM sub) AND deleted_at IS NULL`
      )
      .bind(rootId, deletedAt, deletedBy ?? null, deletedAt),
    db
      .prepare(
        `${subtreeCte(prefix)} DELETE FROM ${pagesFtsTable(prefix)} WHERE page_id IN (SELECT id FROM sub)`
      )
      .bind(rootId)
  ]
}

/** 恢复同一批删除的子树。 */
export function restoreSubtree(
  db: D1Database,
  prefix: string,
  rootId: number,
  deletedAt: string,
  now: string
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `${subtreeCte(prefix)} UPDATE ${pagesTable(prefix)} SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id IN (SELECT id FROM sub) AND deleted_at = ?`
      )
      .bind(rootId, now, deletedAt)
  ]
}

/**
 * 彻底删除：页面 + 全部 revision + FTS 行 + 该页全部评论。
 *
 * 评论随父页硬删（规格「页尾评论」§二）：软删只是页面 404 让评论不可达，
 * 评论行必须活到页面被真正删掉那一刻，回收站里恢复后才会原样回来。
 */
export function permanentDeleteSubtree(
  db: D1Database,
  prefix: string,
  rootId: number
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `${subtreeCte(prefix)} DELETE FROM ${revisionsTable(prefix)} WHERE page_id IN (SELECT id FROM sub)`
      )
      .bind(rootId),
    db
      .prepare(
        `${subtreeCte(prefix)} DELETE FROM ${commentsTable(prefix)} WHERE page_id IN (SELECT id FROM sub)`
      )
      .bind(rootId),
    db
      .prepare(
        `${subtreeCte(prefix)} DELETE FROM ${pagesFtsTable(prefix)} WHERE page_id IN (SELECT id FROM sub)`
      )
      .bind(rootId),
    db
      .prepare(
        `${subtreeCte(prefix)} DELETE FROM ${pagesTable(prefix)} WHERE id IN (SELECT id FROM sub)`
      )
      .bind(rootId)
  ]
}

/** 回收站根：父页未删、父页为空，或父页属于更早的另一批删除。 */
export async function listTrashRoots(
  db: D1Database,
  prefix: string,
  spaceIds?: number | number[]
): Promise<TrashRow[]> {
  const table = pagesTable(prefix)
  const spaces = spacesTable(prefix)
  const users = usersTable(prefix)

  const runChunk = async (chunkIds?: number[]): Promise<TrashRow[]> => {
    const spaceFilter =
      chunkIds !== undefined
        ? `AND p.space_id IN (${chunkIds.map(() => "?").join(", ")})`
        : ""
    const query = `SELECT
      p.id,
      p.space_id,
      COALESCE(s.name, '') AS space_name,
      p.parent_id,
      p.title,
      p.created_at,
      p.updated_at,
      p.deleted_at,
      COALESCE(p.deleted_by, p.updated_by) AS deleted_by,
      u.username AS deleted_by_name,
      (
        WITH RECURSIVE sub(id, depth, path) AS (
          SELECT p.id, 0, ',' || p.id || ','
          UNION ALL
          SELECT c.id, sub.depth + 1, sub.path || c.id || ','
            FROM ${table} c
            JOIN sub ON c.parent_id = sub.id
           WHERE c.deleted_at = p.deleted_at
             AND sub.depth < ${MAX_TREE_DEPTH}
             AND instr(sub.path, ',' || c.id || ',') = 0
        )
        SELECT COUNT(*) - 1 FROM sub
      ) AS child_count
    FROM ${table} p
    LEFT JOIN ${spaces} s ON s.id = p.space_id
    LEFT JOIN ${users} u ON u.id = COALESCE(p.deleted_by, p.updated_by)
    WHERE p.deleted_at IS NOT NULL
      ${spaceFilter}
      AND (
        p.parent_id IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM ${table} parent
           WHERE parent.id = p.parent_id
             AND parent.deleted_at IS NOT NULL
             AND parent.deleted_at = p.deleted_at
        )
      )
    ORDER BY p.deleted_at DESC, p.sort_order`
    const stmt = db.prepare(query)
    const rows =
      chunkIds !== undefined
        ? await stmt.bind(...chunkIds).all<TrashRow>()
        : await stmt.all<TrashRow>()
    return rows.results
  }

  if (spaceIds === undefined) {
    return runChunk()
  }
  const ids = Array.from(
    new Set(Array.isArray(spaceIds) ? spaceIds : [spaceIds])
  )
  if (ids.length === 0) return []
  const CHUNK = 90
  if (ids.length <= CHUNK) {
    return runChunk(ids)
  }
  const merged: TrashRow[] = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    merged.push(...(await runChunk(ids.slice(i, i + CHUNK))))
  }
  merged.sort((a, b) => b.deleted_at.localeCompare(a.deleted_at))
  return merged
}
