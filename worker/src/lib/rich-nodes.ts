/**
 * 富节点 / 富属性检测（MCP 规格 §8.1）：
 * 判定一篇 TipTap JSON 文档是否允许被 Markdown 整篇覆盖而不丢失信息。
 *
 * 判定准绳：任何「JSON → Markdown 派生会丢失结构或属性」的节点或标记都视为富节点，
 * 返回 `markdownWritable: false` 与去重后的 `richNodeTypes` 列表；
 * 仅含纯 Markdown 可无损表达的标准节点/标记时返回 `markdownWritable: true` 与空数组。
 */

export interface RichNodeInspection {
  markdownWritable: boolean
  richNodeTypes: string[]
}

const MARKDOWN_SAFE_NODES = new Set([
  "doc",
  "paragraph",
  "heading",
  "text",
  "hardBreak",
  "blockquote",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "codeBlock",
  "horizontalRule",
  "image",
  "table",
  "tableRow",
  "tableHeader",
  "tableCell"
])

const MARKDOWN_SAFE_MARKS = new Set([
  "bold",
  "italic",
  "strike",
  "code",
  "link"
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasPositivePixelWidth(raw: unknown): boolean {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    return /^\d+$/.test(trimmed) && Number(trimmed) > 0
  }
  return false
}

function inspectNode(node: unknown, found: Set<string>, depth: number): void {
  if (depth > 128) {
    found.add("unknown")
    return
  }
  if (!isPlainObject(node) || typeof node.type !== "string") {
    found.add("unknown")
    return
  }

  const type = node.type
  const attrs = isPlainObject(node.attrs) ? node.attrs : {}

  if (type === "excalidraw") {
    found.add("excalidraw")
  } else if (type === "htmlEmbed") {
    found.add("htmlEmbed")
  } else if (!MARKDOWN_SAFE_NODES.has(type)) {
    found.add(type || "unknown")
  } else if (type === "codeBlock") {
    if (typeof attrs.collapsed === "boolean") {
      found.add("codeBlock(collapsed)")
    }
  } else if (type === "tableCell" || type === "tableHeader") {
    const colspan = typeof attrs.colspan === "number" ? attrs.colspan : 1
    const rowspan = typeof attrs.rowspan === "number" ? attrs.rowspan : 1
    if (colspan > 1 || rowspan > 1) {
      found.add("table")
    }
    if (
      typeof attrs.backgroundColor === "string" &&
      attrs.backgroundColor.trim() !== ""
    ) {
      found.add("tableCellBackground")
    }
    if (
      Array.isArray(attrs.colwidth) &&
      attrs.colwidth.some(
        (w) => typeof w === "number" && Number.isFinite(w) && w > 0
      )
    ) {
      found.add("tableColwidth")
    }
  } else if (type === "image") {
    const hasSrc = typeof attrs.src === "string" && attrs.src.trim() !== ""
    const hasOriginalSrc =
      typeof attrs.originalSrc === "string" && attrs.originalSrc.trim() !== ""
    if (
      hasPositivePixelWidth(attrs.width) ||
      attrs.confluenceImg === true ||
      (hasOriginalSrc && !hasSrc)
    ) {
      found.add("image(custom)")
    }
  }

  if (Array.isArray(node.marks)) {
    for (const mark of node.marks) {
      if (!isPlainObject(mark) || typeof mark.type !== "string") {
        found.add("unknown")
        continue
      }
      const markType = mark.type
      if (MARKDOWN_SAFE_MARKS.has(markType)) continue
      if (markType === "highlight") {
        found.add("highlight")
      } else if (markType === "underline") {
        found.add("underline")
      } else if (markType === "textStyle") {
        const mAttrs = isPlainObject(mark.attrs) ? mark.attrs : {}
        let classified = false
        if (typeof mAttrs.color === "string" && mAttrs.color.trim() !== "") {
          found.add("textColor")
          classified = true
        }
        if (
          typeof mAttrs.fontSize === "string" &&
          mAttrs.fontSize.trim() !== ""
        ) {
          found.add("fontSize")
          classified = true
        }
        if (!classified) {
          found.add("textStyle")
        }
      } else {
        found.add(markType || "unknown")
      }
    }
  }

  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      inspectNode(child, found, depth + 1)
    }
  }
}

/**
 * 检视 TipTap JSON（字符串或已解析对象）是否含富节点/富标记。
 * 若 JSON 本身无法解析，fail-safe 返回 `markdownWritable: false`（`["unknown"]`）。
 */
export function inspectRichNodes(
  contentJson: string | unknown
): RichNodeInspection {
  let parsed: unknown = contentJson
  if (typeof contentJson === "string") {
    try {
      parsed = JSON.parse(contentJson)
    } catch {
      return { markdownWritable: false, richNodeTypes: ["unknown"] }
    }
  }
  if (!isPlainObject(parsed) || parsed.type !== "doc") {
    return { markdownWritable: false, richNodeTypes: ["unknown"] }
  }
  const found = new Set<string>()
  inspectNode(parsed, found, 0)
  const richNodeTypes = Array.from(found)
  return {
    markdownWritable: richNodeTypes.length === 0,
    richNodeTypes
  }
}
