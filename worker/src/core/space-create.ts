/**
 * 空间创建单一核心例程：落 space 行 → 派生/校验唯一 slug → 绑定创始人 admin 成员。
 *
 * 会话建空间（`POST /api/spaces`）与外部 write 令牌建空间（`POST /api/write/spaces`）
 * 均复用此例程，保证空间归属、成员身份口径与 slug 递增冲突处理完全一致。
 */
import {
  deleteSpaceStatements,
  insertSpace,
  insertSpaceMember,
  isSpaceSlugTaken,
  listSpaceSlugs,
  updateSpaceSlug,
  type SpaceRow
} from "../db/queries/spaces"
import { isSpaceSlugConflict, uniqueSpaceSlug } from "../lib/slug"

export interface CreateSpaceOptions {
  name: string
  description?: string
  slug?: string | null
  userId: number
  now?: string
}

export type CreateSpaceResult =
  | { ok: true; space: SpaceRow }
  | { ok: false; error: "SPACE_SLUG_TAKEN" }

export async function createSpace(
  db: D1Database,
  prefix: string,
  options: CreateSpaceOptions
): Promise<CreateSpaceResult> {
  const customSlug = options.slug ?? null
  if (customSlug !== null) {
    const taken = await isSpaceSlugTaken(db, prefix, customSlug)
    if (taken) {
      return { ok: false, error: "SPACE_SLUG_TAKEN" }
    }
  }

  const now = options.now ?? new Date().toISOString()
  const description = options.description ?? ""

  // 先落行拿自增 id：slug 的兜底形态 `space-<id>` 要等 id 出来才知道。
  const inserted = await db.batch([
    insertSpace(db, prefix, {
      name: options.name,
      description,
      is_default: 0,
      created_by: options.userId,
      created_at: now,
      updated_at: now
    })
  ])
  const id = inserted[0].meta.last_row_id
  const maxAttempts = customSlug !== null ? 1 : 4
  let slug = ""

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (customSlug !== null) {
      slug = customSlug
    } else {
      const usedSlugs = new Set(await listSpaceSlugs(db, prefix))
      slug = uniqueSpaceSlug(options.name, id, (candidate) =>
        usedSlugs.has(candidate)
      )
    }

    try {
      await db.batch([
        updateSpaceSlug(db, prefix, id, slug),
        insertSpaceMember(db, prefix, {
          space_id: id,
          user_id: options.userId,
          role: "admin",
          created_at: now
        })
      ])
      return {
        ok: true,
        space: {
          id,
          slug,
          name: options.name,
          description,
          is_default: 0,
          created_by: options.userId,
          created_at: now,
          updated_at: now
        }
      }
    } catch (err) {
      if (isSpaceSlugConflict(err)) {
        // 自动派生 slug 发生并发冲突时重新拉取已占用集合并换下一个后缀重试。
        if (customSlug === null && attempt + 1 < maxAttempts) {
          continue
        }
        await db.batch(deleteSpaceStatements(db, prefix, id)).catch(() => {})
        return { ok: false, error: "SPACE_SLUG_TAKEN" }
      }
      // 非 slug 错误同样清理已插入的临时行，避免残留 tmp-* 孤儿空间。
      await db.batch(deleteSpaceStatements(db, prefix, id)).catch(() => {})
      throw err
    }
  }

  await db.batch(deleteSpaceStatements(db, prefix, id)).catch(() => {})
  return { ok: false, error: "SPACE_SLUG_TAKEN" }
}
