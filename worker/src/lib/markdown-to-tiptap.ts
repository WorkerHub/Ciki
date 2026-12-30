/**
 * Markdown → TipTap JSON 转换器（MCP 规格 §8.3，仅用于 MCP 写入入口）。
 *
 * 复用仓库已安装的 `marked` 词法分析器（纯 JS、无 DOM/Node 依赖，原生兼容 workerd），
 * 支持规格定版的全部 v1 Markdown 子集：
 * - ATX 标题（h1–h6）、段落、粗体、斜体、删除线、行内代码、链接、图片（含 `/api/files/` 相对路径）；
 * - 无序列表、有序列表、任务列表（支持嵌套）；
 * - 引用块、围栏/缩进代码块（带语言）、GFM 表格（无合并单元格）、分割线、硬换行。
 *
 * 子集外语法（内嵌 HTML、脚注、数学公式等）降级为纯文本段落或纯文本节点，不静默丢弃内容；
 * 最终结果必经 `parseTiptapDoc` 按编辑器 schema 校验，失败抛 {@link MarkdownConvertError} 且不落库。
 */
import type { JSONContent } from "@tiptap/core"
import { marked, type Token, type Tokens } from "marked"
import { parseTiptapDoc, TiptapRenderError } from "./tiptap-html"

export class MarkdownConvertError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "MarkdownConvertError"
  }
}

type MarkSpec = { type: string; attrs?: Record<string, unknown> }

const SAFE_LINK_SCHEME_RE = /^(https?:|mailto:)/i
const SAFE_IMAGE_SRC_RE = /^(https?:\/\/|\/api\/files\/)/i

function isSafeLinkHref(href: string): boolean {
  const trimmed = href.trim()
  if (!trimmed) return false
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true
  if (trimmed.startsWith("#")) return true
  return SAFE_LINK_SCHEME_RE.test(trimmed)
}

function isSafeImageSrc(src: string): boolean {
  const trimmed = src.trim()
  if (!trimmed) return false
  return SAFE_IMAGE_SRC_RE.test(trimmed)
}

/** 解码 marked 词法 token 中的常见 HTML 实体（text / codespan 等）。 */
function decodeBasicEntities(input: string): string {
  return input
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&#x2F;", "/")
}

function makeTextNode(text: string, marks: MarkSpec[]): JSONContent | null {
  if (text.length === 0) return null
  if (marks.length === 0) return { type: "text", text }
  return { type: "text", text, marks: marks.map((m) => ({ ...m })) }
}

function withMark(marks: MarkSpec[], next: MarkSpec): MarkSpec[] {
  if (marks.some((m) => m.type === next.type)) return marks
  return [...marks, next]
}

/**
 * 把一组行内 token 转成混合切片：普通行内节点聚合进段落，
 * 块级图片（TipTap `image` 为 block node）单独拆出，避免违反 ProseMirror schema。
 */
type InlineSlice =
  | { kind: "inline"; node: JSONContent }
  | { kind: "image"; node: JSONContent }

function convertInlineTokens(
  tokens: Token[] | undefined,
  marks: MarkSpec[],
  allowBlockImages: boolean
): InlineSlice[] {
  if (!tokens || tokens.length === 0) return []
  const out: InlineSlice[] = []

  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text
        if (t.tokens && t.tokens.length > 0) {
          out.push(...convertInlineTokens(t.tokens, marks, allowBlockImages))
        } else {
          const node = makeTextNode(decodeBasicEntities(t.text), marks)
          if (node) out.push({ kind: "inline", node })
        }
        break
      }
      case "escape": {
        const t = token as Tokens.Escape
        const node = makeTextNode(decodeBasicEntities(t.text), marks)
        if (node) out.push({ kind: "inline", node })
        break
      }
      case "strong": {
        const t = token as Tokens.Strong
        out.push(
          ...convertInlineTokens(
            t.tokens,
            withMark(marks, { type: "bold" }),
            allowBlockImages
          )
        )
        break
      }
      case "em": {
        const t = token as Tokens.Em
        out.push(
          ...convertInlineTokens(
            t.tokens,
            withMark(marks, { type: "italic" }),
            allowBlockImages
          )
        )
        break
      }
      case "del": {
        const t = token as Tokens.Del
        out.push(
          ...convertInlineTokens(
            t.tokens,
            withMark(marks, { type: "strike" }),
            allowBlockImages
          )
        )
        break
      }
      case "codespan": {
        const t = token as Tokens.Codespan
        // ProseMirror 的 code mark 与其他标记并存时保留简洁的 code mark
        const node = makeTextNode(decodeBasicEntities(t.text), [
          { type: "code" }
        ])
        if (node) out.push({ kind: "inline", node })
        break
      }
      case "br": {
        out.push({ kind: "inline", node: { type: "hardBreak" } })
        break
      }
      case "link": {
        const t = token as Tokens.Link
        const href = (t.href ?? "").trim()
        const nextMarks = isSafeLinkHref(href)
          ? withMark(marks, { type: "link", attrs: { href } })
          : marks
        if (t.tokens && t.tokens.length > 0) {
          out.push(
            ...convertInlineTokens(t.tokens, nextMarks, allowBlockImages)
          )
        } else {
          const node = makeTextNode(
            decodeBasicEntities(t.text || href),
            nextMarks
          )
          if (node) out.push({ kind: "inline", node })
        }
        break
      }
      case "image": {
        const t = token as Tokens.Image
        const src = (t.href ?? "").trim()
        const alt = decodeBasicEntities(t.text ?? "")
        if (allowBlockImages && isSafeImageSrc(src)) {
          out.push({
            kind: "image",
            node: {
              type: "image",
              attrs: {
                src,
                alt: alt || null,
                ...(t.title ? { title: decodeBasicEntities(t.title) } : {})
              }
            }
          })
        } else {
          // 标题内或非法协议图片降级为纯文本，不静默丢失内容
          const fallback = alt || src || t.raw
          const node = makeTextNode(fallback, marks)
          if (node) out.push({ kind: "inline", node })
        }
        break
      }
      case "html": {
        // 子集外内嵌 HTML：降级为纯文本，不丢内容（规格 §8.3）
        const raw = (token as Tokens.HTML).raw ?? ""
        const node = makeTextNode(raw, marks)
        if (node) out.push({ kind: "inline", node })
        break
      }
      default: {
        const raw = typeof token.raw === "string" ? token.raw : ""
        const node = makeTextNode(raw, marks)
        if (node) out.push({ kind: "inline", node })
        break
      }
    }
  }

  return out
}

/** 把行内切片打包成一个或多个段落/图片块（保证 TipTap image 为块级节点）。 */
function slicesToParagraphBlocks(slices: InlineSlice[]): JSONContent[] {
  const blocks: JSONContent[] = []
  let inlineBuf: JSONContent[] = []

  const flushParagraph = () => {
    if (inlineBuf.length === 0) return
    blocks.push({ type: "paragraph", content: inlineBuf })
    inlineBuf = []
  }

  for (const slice of slices) {
    if (slice.kind === "image") {
      flushParagraph()
      blocks.push(slice.node)
    } else {
      inlineBuf.push(slice.node)
    }
  }
  flushParagraph()
  return blocks
}

function inlineOnlyNodes(tokens: Token[] | undefined): JSONContent[] {
  const slices = convertInlineTokens(tokens, [], false)
  const nodes: JSONContent[] = []
  for (const slice of slices) {
    if (slice.kind === "inline") nodes.push(slice.node)
  }
  return nodes
}

function convertListItem(
  item: Tokens.ListItem,
  isTaskList: boolean
): JSONContent {
  const itemBlocks: JSONContent[] = []
  const tokens = item.tokens ?? []

  // marked 的紧凑列表项常把正文放在 type="text" token 中，须包装成 paragraph
  let pendingTextTokens: Token[] = []
  const flushPendingText = () => {
    if (pendingTextTokens.length === 0) return
    const slices = convertInlineTokens(pendingTextTokens, [], true)
    itemBlocks.push(...slicesToParagraphBlocks(slices))
    pendingTextTokens = []
  }

  for (const tok of tokens) {
    if (tok.type === "checkbox") {
      // marked 为任务列表项在 tokens 中额外插入 checkbox token；勾选态已由 item.checked 承载
      continue
    }
    if (tok.type === "text") {
      const t = tok as Tokens.Text
      if (t.tokens && t.tokens.length > 0) {
        pendingTextTokens.push(...t.tokens)
      } else {
        pendingTextTokens.push(tok)
      }
    } else if (tok.type === "space") {
      flushPendingText()
    } else {
      flushPendingText()
      itemBlocks.push(...convertBlockToken(tok))
    }
  }
  flushPendingText()

  if (itemBlocks.length === 0) {
    itemBlocks.push({ type: "paragraph" })
  }

  // TipTap TaskItem 的首子节点必须是 paragraph（ProseMirror content: "paragraph block*"）
  if (isTaskList && itemBlocks[0].type !== "paragraph") {
    itemBlocks.unshift({ type: "paragraph" })
  }

  if (isTaskList) {
    return {
      type: "taskItem",
      attrs: { checked: Boolean(item.checked) },
      content: itemBlocks
    }
  }
  return {
    type: "listItem",
    content: itemBlocks
  }
}

function convertTableCell(
  cell: Tokens.TableCell,
  isHeader: boolean
): JSONContent {
  const slices = convertInlineTokens(cell.tokens, [], true)
  const blocks = slicesToParagraphBlocks(slices)
  return {
    type: isHeader ? "tableHeader" : "tableCell",
    attrs: { colspan: 1, rowspan: 1, colwidth: null },
    content: blocks.length > 0 ? blocks : [{ type: "paragraph" }]
  }
}

function convertBlockToken(token: Token): JSONContent[] {
  switch (token.type) {
    case "space":
      return []

    case "heading": {
      const t = token as Tokens.Heading
      const level = Math.min(Math.max(t.depth || 1, 1), 6)
      const content = inlineOnlyNodes(t.tokens)
      return [
        {
          type: "heading",
          attrs: { level },
          ...(content.length > 0 ? { content } : {})
        }
      ]
    }

    case "paragraph": {
      const t = token as Tokens.Paragraph
      const slices = convertInlineTokens(t.tokens, [], true)
      const blocks = slicesToParagraphBlocks(slices)
      return blocks.length > 0 ? blocks : [{ type: "paragraph" }]
    }

    case "text": {
      const t = token as Tokens.Text
      const slices = convertInlineTokens(
        t.tokens && t.tokens.length > 0 ? t.tokens : [t],
        [],
        true
      )
      return slicesToParagraphBlocks(slices)
    }

    case "blockquote": {
      const t = token as Tokens.Blockquote
      const blocks = convertBlockTokens(t.tokens ?? [])
      return [
        {
          type: "blockquote",
          content: blocks.length > 0 ? blocks : [{ type: "paragraph" }]
        }
      ]
    }

    case "code": {
      const t = token as Tokens.Code
      const language = t.lang ? t.lang.trim().split(/\s+/)[0] || null : null
      const text = t.text ?? ""
      return [
        {
          type: "codeBlock",
          attrs: { language },
          ...(text.length > 0 ? { content: [{ type: "text", text }] } : {})
        }
      ]
    }

    case "hr":
      return [{ type: "horizontalRule" }]

    case "list": {
      const t = token as Tokens.List
      if (!t.items || t.items.length === 0) return []
      const isTaskList = !t.ordered && t.items.some((item) => item.task)
      const items = t.items.map((item) => convertListItem(item, isTaskList))
      if (isTaskList) {
        return [{ type: "taskList", content: items }]
      }
      if (t.ordered) {
        const start =
          typeof t.start === "number" &&
          Number.isInteger(t.start) &&
          t.start > 0
            ? t.start
            : 1
        return [{ type: "orderedList", attrs: { start }, content: items }]
      }
      return [{ type: "bulletList", content: items }]
    }

    case "table": {
      const t = token as Tokens.Table
      const rows: JSONContent[] = []
      if (t.header && t.header.length > 0) {
        rows.push({
          type: "tableRow",
          content: t.header.map((cell) => convertTableCell(cell, true))
        })
      }
      for (const bodyRow of t.rows ?? []) {
        rows.push({
          type: "tableRow",
          content: bodyRow.map((cell) => convertTableCell(cell, false))
        })
      }
      if (rows.length === 0) return []
      return [{ type: "table", content: rows }]
    }

    case "html": {
      // 子集外内嵌 HTML 块：降级为纯文本段落，不得静默丢失内容（规格 §8.3）
      const raw = ((token as Tokens.HTML).raw ?? "").trim()
      if (!raw) return []
      return [{ type: "paragraph", content: [{ type: "text", text: raw }] }]
    }

    case "def": {
      // 脚注定义（如 `[^1]: 说明`）会被 marked 归为 def；保留其原文降级为纯文本段落，
      // 不静默丢内容；普通引用链接定义则已被 marked 展开进 link token，无需重复输出。
      const defToken = token as Tokens.Def
      if (defToken.tag?.startsWith("^")) {
        const raw = (defToken.raw ?? "").trim()
        if (raw) {
          return [{ type: "paragraph", content: [{ type: "text", text: raw }] }]
        }
      }
      return []
    }

    default: {
      const raw = typeof token.raw === "string" ? token.raw.trim() : ""
      if (!raw) return []
      return [{ type: "paragraph", content: [{ type: "text", text: raw }] }]
    }
  }
}

function convertBlockTokens(tokens: Token[]): JSONContent[] {
  const out: JSONContent[] = []
  for (const token of tokens) {
    out.push(...convertBlockToken(token))
  }
  return out
}

/** 将 Markdown 转为块级节点数组（用于 `append_content` 追加到既有文档末尾）。 */
export function markdownToTiptapBlocks(markdown: string): JSONContent[] {
  const normalized = markdown.replace(/\r\n?/g, "\n")
  let tokens: Token[]
  try {
    tokens = marked.lexer(normalized, { gfm: true, breaks: false })
  } catch (err) {
    throw new MarkdownConvertError("Failed to parse Markdown", { cause: err })
  }
  const blocks = convertBlockTokens(tokens)
  if (blocks.length === 0) {
    return [{ type: "paragraph" }]
  }
  return blocks
}

/** 将 Markdown 转为完整 TipTap `doc` JSON，并通过 ProseMirror schema 校验。 */
export function markdownToTiptapDoc(markdown: string): JSONContent {
  const doc: JSONContent = {
    type: "doc",
    content: markdownToTiptapBlocks(markdown)
  }
  try {
    parseTiptapDoc(doc)
  } catch (err) {
    if (err instanceof TiptapRenderError) {
      throw new MarkdownConvertError(
        `Converted Markdown failed schema validation: ${err.message}`,
        { cause: err }
      )
    }
    throw new MarkdownConvertError("Failed to validate converted Markdown", {
      cause: err
    })
  }
  return doc
}

/**
 * 将 Markdown 转换后的块追加到既有 TipTap 文档末尾（规格 §8.2 `append_content`）：
 * 不触碰任何既有节点（包括 excalidraw / htmlEmbed / 合并表格等富节点）。
 */
export function appendMarkdownToTiptapDoc(
  existingJson: string | JSONContent,
  markdown: string
): JSONContent {
  let existingDoc: unknown = existingJson
  if (typeof existingJson === "string") {
    try {
      existingDoc = JSON.parse(existingJson)
    } catch (err) {
      throw new MarkdownConvertError("Existing page contentJson is invalid", {
        cause: err
      })
    }
  }
  if (
    typeof existingDoc !== "object" ||
    existingDoc === null ||
    Array.isArray(existingDoc) ||
    (existingDoc as JSONContent).type !== "doc"
  ) {
    throw new MarkdownConvertError("Existing page contentJson must be a doc")
  }

  const prevContent = Array.isArray((existingDoc as JSONContent).content)
    ? ((existingDoc as JSONContent).content as JSONContent[])
    : []
  const appended = markdownToTiptapBlocks(markdown)

  // 若原文档仅有一个空段落，保留它以免意外改动既有结构，直接追加在末尾
  const merged: JSONContent = {
    ...(existingDoc as JSONContent),
    type: "doc",
    content: [...prevContent, ...appended]
  }

  try {
    parseTiptapDoc(merged)
  } catch (err) {
    if (err instanceof TiptapRenderError) {
      throw new MarkdownConvertError(
        `Appended Markdown failed schema validation: ${err.message}`,
        { cause: err }
      )
    }
    throw new MarkdownConvertError("Failed to validate appended document", {
      cause: err
    })
  }
  return merged
}

/**
 * 将 TipTap JSON 片段（完整 `doc`、块级节点数组或单个块级节点，支持对象或 JSON 字符串）
 * 追加到既有 TipTap 文档末尾，不触碰任何既有节点（含 excalidraw / htmlEmbed / 合并表格）。
 */
export function appendNodesToTiptapDoc(
  existingJson: string | JSONContent,
  fragment: unknown
): JSONContent {
  let existingDoc: unknown = existingJson
  if (typeof existingJson === "string") {
    try {
      existingDoc = JSON.parse(existingJson)
    } catch (err) {
      throw new MarkdownConvertError("Existing page contentJson is invalid", {
        cause: err
      })
    }
  }
  if (
    typeof existingDoc !== "object" ||
    existingDoc === null ||
    Array.isArray(existingDoc) ||
    (existingDoc as JSONContent).type !== "doc"
  ) {
    throw new MarkdownConvertError("Existing page contentJson must be a doc")
  }

  let parsedFragment: unknown = fragment
  if (typeof fragment === "string") {
    try {
      parsedFragment = JSON.parse(fragment)
    } catch (err) {
      throw new MarkdownConvertError("content_json must be valid JSON", {
        cause: err
      })
    }
  }

  let blocks: JSONContent[]
  if (Array.isArray(parsedFragment)) {
    blocks = parsedFragment as JSONContent[]
  } else if (typeof parsedFragment === "object" && parsedFragment !== null) {
    const obj = parsedFragment as JSONContent
    if (obj.type === "doc") {
      if (!Array.isArray(obj.content)) {
        throw new MarkdownConvertError(
          "content_json doc must have a non-empty content array"
        )
      }
      blocks = obj.content
    } else if (typeof obj.type === "string" && obj.type.length > 0) {
      blocks = [obj]
    } else {
      throw new MarkdownConvertError(
        "content_json must be a TipTap node, array of nodes, or doc"
      )
    }
  } else {
    throw new MarkdownConvertError(
      "content_json must be a TipTap node, array of nodes, or doc"
    )
  }

  if (
    blocks.length === 0 ||
    blocks.some(
      (item) =>
        typeof item !== "object" ||
        item === null ||
        Array.isArray(item) ||
        typeof item.type !== "string" ||
        item.type === "doc"
    )
  ) {
    throw new MarkdownConvertError(
      "content_json must contain one or more valid TipTap block nodes"
    )
  }

  const prevContent = Array.isArray((existingDoc as JSONContent).content)
    ? ((existingDoc as JSONContent).content as JSONContent[])
    : []
  const merged: JSONContent = {
    ...(existingDoc as JSONContent),
    type: "doc",
    content: [...prevContent, ...blocks]
  }

  try {
    parseTiptapDoc(merged)
  } catch (err) {
    if (err instanceof TiptapRenderError) {
      throw new MarkdownConvertError(
        `Appended content_json failed schema validation: ${err.message}`,
        { cause: err }
      )
    }
    throw new MarkdownConvertError("Failed to validate appended document", {
      cause: err
    })
  }
  return merged
}
