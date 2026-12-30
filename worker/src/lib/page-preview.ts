/**
 * 页面渲染预览 HTML 构造器（R16 `GET /api/read/pages/:id/preview`）：
 *
 * - 复用 D1 中已经过服务端消毒（`sanitizePageHtml`）的 `content_html`，套入内联样式的自包含 HTML 文档，
 *   便于 Agent 直接自检标题层级、表格排版、代码块与图片引用；
 * - 将 `excalidraw` 与 `htmlEmbed` 富节点替换为清晰标注节点类型与资源信息的占位块
 *   （不尝试渲染 Excalidraw 场景或执行 embed 脚本）；
 * - 下发严格 `Content-Security-Policy: sandbox`（不带 `allow-scripts`），
 *   阻断脚本执行与同源访问，防止预览 HTML 被当作站内页面执行。
 */

export const PREVIEW_CONTENT_SECURITY_POLICY =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https: http:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function readAttr(tag: string, name: string): string {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i")
  const match = re.exec(tag)
  return match ? (match[1] ?? match[2] ?? "") : ""
}

function renderExcalidrawPlaceholder(tag: string): string {
  const sceneKey = readAttr(tag, "data-scene-key")
  const previewKey = readAttr(tag, "data-preview-key")
  const src = readAttr(tag, "src")
  const alt = readAttr(tag, "alt")
  const details = [
    sceneKey ? `scene: ${escapeHtml(sceneKey)}` : "",
    previewKey ? `preview: ${escapeHtml(previewKey)}` : "",
    alt ? `text: ${escapeHtml(alt)}` : ""
  ]
    .filter(Boolean)
    .join(" · ")
  const previewImg = src
    ? `<img class="ciki-placeholder-preview" src="${escapeHtml(src)}" alt="${escapeHtml(alt || "Excalidraw preview")}" />`
    : ""
  return `<figure class="ciki-rich-placeholder" data-node-type="excalidraw"${sceneKey ? ` data-scene-key="${escapeHtml(sceneKey)}"` : ""}><div class="ciki-placeholder-badge">[excalidraw] 画布占位块</div>${details ? `<figcaption class="ciki-placeholder-meta">${details}</figcaption>` : ""}${previewImg}</figure>`
}

function renderHtmlEmbedPlaceholder(tag: string): string {
  const key = readAttr(tag, "data-key")
  const name = readAttr(tag, "data-name")
  const height = readAttr(tag, "data-height")
  const details = [
    name ? `name: ${escapeHtml(name)}` : "",
    key ? `key: ${escapeHtml(key)}` : "",
    height ? `height: ${escapeHtml(height)}px` : ""
  ]
    .filter(Boolean)
    .join(" · ")
  return `<figure class="ciki-rich-placeholder" data-node-type="htmlEmbed"${key ? ` data-key="${escapeHtml(key)}"` : ""}><div class="ciki-placeholder-badge">[htmlEmbed] 交互嵌入占位块</div>${details ? `<figcaption class="ciki-placeholder-meta">${details}</figcaption>` : ""}</figure>`
}

/** 将已消毒正文 HTML 中的画布与 Embed 载具替换为带节点类型标注的占位块。 */
export function transformRichNodesForPreview(contentHtml: string): string {
  let out = contentHtml.replace(
    /<img\b[^>]*\bdata-type=(?:"excalidraw"|'excalidraw')[^>]*\/?>/gi,
    (match) => renderExcalidrawPlaceholder(match)
  )
  out = out.replace(
    /<div\b[^>]*\bdata-type=(?:"html-embed"|'html-embed')[^>]*>(?:\s*<\/div>)?/gi,
    (match) => renderHtmlEmbedPlaceholder(match)
  )
  return out
}

const PREVIEW_INLINE_STYLE = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px 16px 48px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 15px;
  line-height: 1.7;
  color: #1f2328;
  background: #ffffff;
}
main { max-width: 860px; margin: 0 auto; }
header { border-bottom: 1px solid #e5e7eb; padding-bottom: 12px; margin-bottom: 20px; }
header h1 { margin: 0 0 6px; font-size: 28px; line-height: 1.3; }
header .ciki-preview-meta { font-size: 12px; color: #6b7280; }
article h1, article h2, article h3, article h4, article h5, article h6 {
  margin: 1.4em 0 0.6em;
  line-height: 1.35;
}
article p { margin: 0.7em 0; }
article ul, article ol { padding-left: 1.6em; margin: 0.7em 0; }
article blockquote {
  margin: 1em 0;
  padding: 8px 14px;
  border-left: 3px solid #d1d5db;
  background: #f9fafb;
  color: #4b5563;
}
article pre {
  margin: 1em 0;
  padding: 12px 14px;
  border-radius: 6px;
  background: #f3f4f6;
  overflow-x: auto;
  font-size: 13px;
  line-height: 1.5;
}
article code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: #f3f4f6;
  padding: 2px 5px;
  border-radius: 4px;
  font-size: 0.9em;
}
article pre code { background: transparent; padding: 0; }
article img { max-width: 100%; height: auto; border-radius: 4px; }
article table {
  border-collapse: collapse;
  width: 100%;
  margin: 1em 0;
  font-size: 14px;
}
article th, article td {
  border: 1px solid #d1d5db;
  padding: 8px 10px;
  text-align: left;
  vertical-align: top;
}
article th { background: #f9fafb; font-weight: 600; }
article hr { border: 0; border-top: 1px solid #e5e7eb; margin: 1.5em 0; }
.ciki-rich-placeholder {
  margin: 1em 0;
  padding: 14px 16px;
  border: 1px dashed #9ca3af;
  border-radius: 8px;
  background: #f8fafc;
}
.ciki-placeholder-badge {
  font-weight: 600;
  font-size: 13px;
  color: #374151;
}
.ciki-placeholder-meta {
  margin-top: 4px;
  font-size: 12px;
  color: #6b7280;
  word-break: break-all;
}
.ciki-placeholder-preview {
  display: block;
  margin-top: 10px;
  max-width: 100%;
  border: 1px solid #e5e7eb;
}
`.trim()

export interface PagePreviewInput {
  pageId: number
  spaceId: number
  title: string
  contentHtml: string
  updatedAt: string
}

/** 生成自包含的页面渲染预览 HTML 文档。 */
export function renderPagePreviewHtml(input: PagePreviewInput): string {
  const safeTitle = escapeHtml(input.title || "Untitled")
  const bodyHtml = transformRichNodesForPreview(input.contentHtml)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} - Ciki Preview</title>
  <style>${PREVIEW_INLINE_STYLE}</style>
</head>
<body>
  <main data-page-id="${input.pageId}" data-space-id="${input.spaceId}">
    <header>
      <h1>${safeTitle}</h1>
      <div class="ciki-preview-meta">Page #${input.pageId} · Space #${input.spaceId} · Updated ${escapeHtml(input.updatedAt)}</div>
    </header>
    <article>${bodyHtml}</article>
  </main>
</body>
</html>`
}
