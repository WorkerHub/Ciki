import { i18n } from "@/i18n"
import { ApiError, api, meApi, type Me, type UploadedFile } from "@/lib/api"

/** 栅格图片白名单（头像与剪贴板 dataUrl 桥接严格限定栅格格式）。 */
export const ACCEPTED_RASTER_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp"
] as const

/** 正文图片白名单：png/jpg/jpeg/gif/webp（默认 ≤10MB，可配置 1–100MB）与经服务端净化的 svg（≤2MB）。 */
export const ACCEPTED_IMAGE_TYPES = [
  ...ACCEPTED_RASTER_IMAGE_TYPES,
  "image/svg+xml"
] as const

export const ACCEPT_RASTER_IMAGE_ATTR = ACCEPTED_RASTER_IMAGE_TYPES.join(",")
export const ACCEPT_IMAGE_ATTR = `${ACCEPTED_IMAGE_TYPES.join(",")},.svg`
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_SVG_BYTES = 2 * 1024 * 1024

/** Embed 规格 §2：仅收 .html、单文件 ≤1MB。 */
export const MAX_EMBED_BYTES = 1 * 1024 * 1024

function isRasterImageFile(file: File): boolean {
  return ACCEPTED_RASTER_IMAGE_TYPES.includes(
    file.type as (typeof ACCEPTED_RASTER_IMAGE_TYPES)[number]
  )
}

function isSvgImageFile(file: File): boolean {
  return (
    file.type === "image/svg+xml" ||
    (file.type === "" && file.name.toLowerCase().endsWith(".svg"))
  )
}

/** 校验 HTML Embed 文件：仅收 .html、单文件 ≤1MB，违规给清晰错误。 */
export function validateEmbedFile(file: File): string | null {
  if (!file.name.toLowerCase().endsWith(".html")) {
    return i18n.t("common.embed.unsupported")
  }
  if (file.size > MAX_EMBED_BYTES) {
    return i18n.t("common.embed.tooLarge")
  }
  return null
}

export async function uploadEmbed(file: File): Promise<UploadedFile> {
  const invalid = validateEmbedFile(file)
  if (invalid) throw new ApiError(400, invalid, "INVALID_EMBED")
  return api.uploadEmbed(file)
}

/** 正文图片校验（支持栅格图与 ≤2MB SVG）；通过校验返回 null。 */
export function validateImageFile(file: File): string | null {
  if (isSvgImageFile(file)) {
    if (file.size > MAX_SVG_BYTES) {
      return i18n.t("common.image.svgTooLarge")
    }
    return null
  }
  if (!isRasterImageFile(file)) {
    return i18n.t("common.image.unsupported")
  }
  return null
}

/** 头像图片校验（仅限栅格图片，拒收 SVG）；通过校验返回 null。 */
export function validateAvatarFile(file: File): string | null {
  if (!isRasterImageFile(file)) {
    return i18n.t("common.image.avatarUnsupported")
  }
  return null
}

export async function uploadImage(file: File): Promise<UploadedFile> {
  const invalid = validateImageFile(file)
  if (invalid) throw new ApiError(400, invalid, "INVALID_IMAGE")
  return api.upload(file)
}

/**
 * 头像专用上传口（规格 §1）：服务端落 avatars/ 并在同一请求里换掉本人头像、
 * 删旧图，所以返回的是更新后的完整资料（含新 avatarUrl），不再走
 * 「先上传拿 key、再 PUT /api/me/profile」两步。
 */
export async function uploadAvatar(file: File): Promise<Me> {
  const invalid = validateAvatarFile(file)
  if (invalid) throw new ApiError(400, invalid, "INVALID_IMAGE")
  return meApi.uploadAvatar(file)
}

/** 从剪贴板/拖拽事件里挑出图片文件。 */
export function imageFilesFrom(
  list: FileList | File[] | null | undefined
): File[] {
  if (!list) return []
  return Array.from(list).filter(
    (file) => isRasterImageFile(file) || isSvgImageFile(file)
  )
}
