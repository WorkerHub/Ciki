/**
 * 图片：png/jpg/jpeg/gif/webp（按魔数校验）与经服务端白名单净化的 svg（正文/导入 ≤2MB），
 * 栅格图单张默认 ≤10MB（可在系统管理配置 1–100MB），存 R2 bucket ciki-assets；
 * 读取必须带会话，并做空间/引用归属校验，不给公开直链（规格 §2.4）；SVG 下发叠加强 CSP 沙箱。
 *
 * 上传的校验与落盘在 lib/upload.ts（导入接口共用同一份实现）。
 */
import type { Context } from "hono"
import { Hono } from "hono"
import { canEditPages, resolveSpaceRole } from "../core/space-access"
import { listEditableSpaces } from "../db/queries/spaces"
import { parseId } from "../lib/http"
import { getTablePrefix } from "../lib/table-prefix"
import { pagesTable, spaceMembersTable } from "../lib/tables"
import {
  EMBED_CONTENT_SECURITY_POLICY,
  EMBED_CONTENT_TYPE,
  EMBED_KEY_RE,
  SVG_CONTENT_SECURITY_POLICY,
  SVG_CONTENT_TYPE,
  UPLOAD_KEY_RE,
  handleEmbedUpload,
  handleImageUpload,
  injectEmbedHeightScript
} from "../lib/upload"
import type { HonoEnv } from "../types"

export const fileRoutes = new Hono<HonoEnv>()

/**
 * 校验上传写权限：
 * - 站点管理员始终可写；
 * - 若显式传入 `?spaceId=`，须对该空间具备 `editor` / `admin` 写权；
 * - 未传 `spaceId` 时，须至少在一个空间具备写权（挡住纯 `viewer` 或无空间用户任意写 R2）。
 */
async function requireUploadWriteAccess(
  c: Context<HonoEnv>
): Promise<Response | null> {
  if (c.get("role") === "admin") return null
  const prefix = getTablePrefix(c.env)
  const userId = c.get("userId")
  const rawSpaceId = c.req.query("spaceId")
  if (rawSpaceId !== undefined) {
    const spaceId = parseId(rawSpaceId)
    if (spaceId === null) {
      return c.json({ error: "Invalid spaceId" }, 400)
    }
    const role = await resolveSpaceRole(
      c.env.DB,
      prefix,
      spaceId,
      userId,
      false
    )
    if (!canEditPages(role)) {
      return c.json({ error: "Forbidden" }, 403)
    }
    return null
  }
  const editable = await listEditableSpaces(c.env.DB, prefix, userId)
  if (editable.length === 0) {
    return c.json({ error: "Forbidden" }, 403)
  }
  return null
}

/**
 * 校验普通登录用户对非头像文件的空间/引用读权：
 * 只要该 key 被当前用户所在空间内至少一篇未删页面（正文 HTML/MD）引用，即允许读取。
 */
async function hasSessionFileReadAccess(
  c: Context<HonoEnv>,
  key: string
): Promise<boolean> {
  const prefix = getTablePrefix(c.env)
  const fileRef = `/api/files/${key}`
  const quotedKey = `"${key}"`
  const row = await c.env.DB.prepare(
    `SELECT 1 AS hit
       FROM ${pagesTable(prefix)} p
       JOIN ${spaceMembersTable(prefix)} m
         ON m.space_id = p.space_id AND m.user_id = ?
      WHERE p.deleted_at IS NULL
        AND (
          instr(p.content_md, ?) > 0
          OR instr(p.content_html, ?) > 0
          OR instr(p.content_html, ?) > 0
        )
      LIMIT 1`
  )
    .bind(c.get("userId"), fileRef, fileRef, quotedKey)
    .first<{ hit: number }>()
  return row !== null
}

fileRoutes.post("/", async (c) => {
  const denied = await requireUploadWriteAccess(c)
  if (denied) return denied
  return handleImageUpload(c, c.get("userId"), "pages")
})

// embed 上传（规格 §2）：会话路径，与图片上传同一写权限校验。
fileRoutes.post("/embeds", async (c) => {
  const denied = await requireUploadWriteAccess(c)
  if (denied) return denied
  return handleEmbedUpload(c, c.get("userId"))
})

// key 带类别前缀（`pages/<uuid>.png`、`embeds/<uuid>.html`），所以用正则参数而非
// 单段参数；解码后的值仍要过 UPLOAD_KEY_RE / EMBED_KEY_RE，非法形状与未知前缀一律 404。
fileRoutes.get("/:key{.+}", async (c) => {
  const key = c.req.param("key")
  const isEmbed = EMBED_KEY_RE.test(key)
  if (!isEmbed && !UPLOAD_KEY_RE.test(key)) {
    return c.json({ error: "File not found" }, 404)
  }

  const object = await c.env.R2.get(key)
  if (!object) {
    return c.json({ error: "File not found" }, 404)
  }

  const isAvatar =
    key.startsWith("avatars/") || object.customMetadata?.category === "avatars"
  const isSiteAdmin = c.get("role") === "admin"
  const isUploader =
    object.customMetadata?.uploaderId !== undefined &&
    object.customMetadata.uploaderId === String(c.get("userId"))

  if (!isAvatar && !isSiteAdmin && !isUploader) {
    const allowed = await hasSessionFileReadAccess(c, key)
    if (!allowed) {
      return c.json({ error: "File not found" }, 404)
    }
  }

  const headers = new Headers()
  headers.set("X-Content-Type-Options", "nosniff")
  if (isEmbed) {
    // embed 下发（规格 §3 安全硬要求）：CSP sandbox 逼成 opaque origin，
    // nosniff 防止 MIME 嗅探，Content-Type 带字符集逐字下发。
    // 高度自适应（规格 §1/§2）：仅在下发响应末尾（</body> 前，无 body 时追加到末尾）
    // 注入高度上报脚本，R2 存储的原文件不改，导出 zip 仍保持原文件逐字字节。
    headers.set("Content-Type", EMBED_CONTENT_TYPE)
    headers.set("Content-Security-Policy", EMBED_CONTENT_SECURITY_POLICY)
    const rawHtml = await object.text()
    const injectedHtml = injectEmbedHeightScript(rawHtml)
    const encoded = new TextEncoder().encode(injectedHtml)
    headers.set("Content-Length", String(encoded.byteLength))
    // embed 下发内容已被动态注入脚本，与 R2 底层原文件字节不再一致；
    // 不透传原文件的 httpEtag，避免客户端以原文件标识缓存动态注入内容。
    headers.set("Cache-Control", "private, max-age=3600")
    return new Response(encoded, { headers })
  }
  if (key.endsWith(".svg")) {
    // SVG 双层防御第二道闸：即使顶层打开也强制 opaque origin 沙箱且禁止脚本与外链。
    headers.set("Content-Type", SVG_CONTENT_TYPE)
    headers.set("Content-Security-Policy", SVG_CONTENT_SECURITY_POLICY)
  } else {
    headers.set(
      "Content-Type",
      object.httpMetadata?.contentType ?? "application/octet-stream"
    )
  }
  headers.set("Content-Length", String(object.size))
  if (object.httpEtag) headers.set("ETag", object.httpEtag)
  headers.set("Cache-Control", "private, max-age=3600")
  return new Response(object.body, { headers })
})
