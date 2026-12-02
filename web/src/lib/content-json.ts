import type { JSONContent } from "@tiptap/core"

/** 解析编辑器存储的 TipTap JSON 字符串；空串或损坏 JSON 返回 null。 */
export function parseContentJson(contentJson: string): JSONContent | null {
  if (!contentJson.trim()) return null
  try {
    return JSON.parse(contentJson) as JSONContent
  } catch {
    return null
  }
}
