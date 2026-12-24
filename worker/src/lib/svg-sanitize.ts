/**
 * 服务端 SVG 图片安全净化器（仅用于正文图片 `pages/` / `imports/`）。
 *
 * SVG 本质上是可执行 XML 文档；即使下发层已强制叠加 `CSP: sandbox`，
 * 导出 Markdown/空间 ZIP 后在本地双击打开仍会脱离服务端响应头。因此必须在
 * 上传入库前完成严格的白名单 DOM 净化并重新做规范 XML 序列化：
 * - 拒绝 DTD（`<!DOCTYPE` / `<!ENTITY`）与非 `<?xml?>` 处理指令（防 XXE / 实体炸弹 / XSLT）；
 * - 仅允许静态矢量绘图元素，剔除 `<script>`、`<foreignObject>`、`<a>`、动画元素与嵌入式 HTML；
 * - 仅允许白名单属性，剔除全部 `on*` 事件属性与任意命名空间走私；
 * - `<use>` 等引用仅允许页内 `#id`，`<image>` 仅允许栅格 base64 data URI（拒绝外链与嵌套 SVG）；
 * - `<style>` 与 `style` 属性剥除 `@import`、脚本协议及非 `#id` 的 `url(...)`。
 */
import { GlobalWindow } from "happy-dom"

export const MAX_SVG_BYTES = 2 * 1024 * 1024
export const SVG_CONTENT_TYPE = "image/svg+xml; charset=utf-8"

/**
 * SVG 下发 CSP（比 HTML Embed 更严格：不授予 `allow-scripts`）。
 * 顶层打开时强制 opaque origin，禁止脚本、表单、外链资源加载。
 */
export const SVG_CONTENT_SECURITY_POLICY =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"

const MAX_SVG_NODES = 10_000
const MAX_SVG_DEPTH = 64

const SVG_NS = "http://www.w3.org/2000/svg"
const XLINK_NS = "http://www.w3.org/1999/xlink"

/**
 * 仅允许剥离无内部子集的标准 W3C SVG 1.0/1.1 PUBLIC DOCTYPE（常见于 Graphviz / PlantUML / Illustrator）。
 * 任何含 `[...]` 内部子集、SYSTEM 外部 DTD 或 `<!ENTITY` 的声明仍一律拒绝。
 */
const SAFE_W3C_SVG_DOCTYPE_RE =
  /<!DOCTYPE\s+svg\s+PUBLIC\s+["']-\/\/W3C\/\/DTD SVG 1\.[01](?:\s+(?:Full|Basic|Tiny))?\/\/EN["']\s+["']https?:\/\/www\.w3\.org\/Graphics\/SVG\/1\.[01]\/DTD\/svg1[01](?:-[a-z]+)?\.dtd["']\s*>/gi

const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/
const RASTER_DATA_URI_RE =
  /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i

/** 允许的静态 SVG 元素（lowercase → 规范大小写标签名）。 */
const ALLOWED_ELEMENTS = new Map<string, string>(
  [
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "title",
    "desc",
    "metadata",
    "style",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "text",
    "tspan",
    "textPath",
    "image",
    "clipPath",
    "mask",
    "pattern",
    "marker",
    "linearGradient",
    "radialGradient",
    "stop",
    "filter",
    "feBlend",
    "feColorMatrix",
    "feComponentTransfer",
    "feComposite",
    "feConvolveMatrix",
    "feDiffuseLighting",
    "feDisplacementMap",
    "feDistantLight",
    "feDropShadow",
    "feFlood",
    "feFuncA",
    "feFuncB",
    "feFuncG",
    "feFuncR",
    "feGaussianBlur",
    "feMerge",
    "feMergeNode",
    "feMorphology",
    "feOffset",
    "fePointLight",
    "feSpecularLighting",
    "feSpotLight",
    "feTile",
    "feTurbulence",
    "switch"
  ].map((name) => [name.toLowerCase(), name])
)

/** 元素内容包含非渲染脚本/外部载体时整棵子树丢弃（不保留内部文本）。 */
const DROP_SUBTREE_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "audio",
  "video",
  "canvas",
  "template"
])

/** 允许的 SVG 属性（lowercase → 规范大小写属性名）。 */
const ALLOWED_ATTRS = new Map<string, string>(
  [
    "id",
    "class",
    "style",
    "lang",
    "tabindex",
    "xml:space",
    "xml:lang",
    "xmlns",
    "xmlns:xlink",
    "version",
    "viewBox",
    "preserveAspectRatio",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "fx",
    "fy",
    "fr",
    "dx",
    "dy",
    "width",
    "height",
    "d",
    "points",
    "pathLength",
    "transform",
    "transform-origin",
    "gradientUnits",
    "gradientTransform",
    "spreadMethod",
    "patternUnits",
    "patternContentUnits",
    "patternTransform",
    "clipPathUnits",
    "maskUnits",
    "maskContentUnits",
    "filterUnits",
    "primitiveUnits",
    "refX",
    "refY",
    "markerUnits",
    "markerWidth",
    "markerHeight",
    "orient",
    "offset",
    "stop-color",
    "stop-opacity",
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-opacity",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "opacity",
    "color",
    "color-interpolation",
    "color-interpolation-filters",
    "display",
    "visibility",
    "overflow",
    "clip-path",
    "clip-rule",
    "mask",
    "filter",
    "marker-start",
    "marker-mid",
    "marker-end",
    "paint-order",
    "shape-rendering",
    "text-rendering",
    "image-rendering",
    "vector-effect",
    "mix-blend-mode",
    "isolation",
    "font-family",
    "font-size",
    "font-style",
    "font-weight",
    "font-variant",
    "font-stretch",
    "letter-spacing",
    "word-spacing",
    "text-anchor",
    "text-decoration",
    "dominant-baseline",
    "alignment-baseline",
    "baseline-shift",
    "direction",
    "unicode-bidi",
    "writing-mode",
    "textLength",
    "lengthAdjust",
    "startOffset",
    "method",
    "spacing",
    "rotate",
    "role",
    "aria-label",
    "aria-labelledby",
    "aria-describedby",
    "aria-hidden",
    // Filter primitives
    "in",
    "in2",
    "result",
    "mode",
    "type",
    "values",
    "stdDeviation",
    "edgeMode",
    "operator",
    "k1",
    "k2",
    "k3",
    "k4",
    "order",
    "kernelMatrix",
    "divisor",
    "bias",
    "targetX",
    "targetY",
    "preserveAlpha",
    "surfaceScale",
    "diffuseConstant",
    "specularConstant",
    "specularExponent",
    "scale",
    "xChannelSelector",
    "yChannelSelector",
    "azimuth",
    "elevation",
    "z",
    "pointsAtX",
    "pointsAtY",
    "pointsAtZ",
    "limitingConeAngle",
    "flood-color",
    "flood-opacity",
    "lighting-color",
    "radius",
    "baseFrequency",
    "numOctaves",
    "seed",
    "stitchTiles",
    "tableValues",
    "slope",
    "intercept",
    "amplitude",
    "exponent",
    // Local fragment / raster image href (further validated per element)
    "href",
    "xlink:href"
  ].map((name) => [name.toLowerCase(), name])
)

/** 允许使用 `#id` 本地碎片引用的元素集合。 */
const LOCAL_HREF_ELEMENTS = new Set([
  "use",
  "lineargradient",
  "radialgradient",
  "pattern",
  "textpath",
  "filter"
])

/** 可能包含 `url(...)` 的绘制属性：其中所有 `url(...)` 必须只指向页内 `#id`。 */
const URL_BEARING_ATTRS = new Set([
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end"
])

let cachedWindow: InstanceType<typeof GlobalWindow> | null = null

function getParserWindow(): InstanceType<typeof GlobalWindow> {
  if (!cachedWindow) {
    cachedWindow = new GlobalWindow({
      settings: {
        disableJavaScriptEvaluation: true,
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
        disableIframePageLoading: true,
        disableComputedStyleRendering: true
      }
    })
  }
  return cachedWindow
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

/**
 * 校验并清洗 SVG 内的 CSS（`<style>` 块与 `style` 属性）：
 * - 拒绝/移除 `@import`、`@charset`、`expression(`、`javascript:`、`vbscript:`、`-moz-binding`、`behavior`；
 * - 所有 `url(...)` 只允许指向页内 `#id` 引用，外链 / data URI 一律替换为 `none`。
 */
function sanitizeSvgCss(css: string): string {
  // 去掉 CSS 注释，避免用注释拆字绕过关键字检测（如 `j/**/avascript:`）
  let cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "")
  // 剥除 @import 与 @charset 规则
  cleaned = cleaned.replace(/@(?:import|charset)\b[^;]*(?:;|$)/gi, "")
  // 阻断旧式脚本/绑定指令
  if (
    /(?:expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behavior\s*:)/i.test(
      cleaned
    )
  ) {
    return ""
  }
  // 仅保留指向页内 #id 的 url(...)，其它全部置为 none
  cleaned = cleaned.replace(
    /url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi,
    (_, _q, target) => {
      const trimmed = String(target).trim()
      return LOCAL_FRAGMENT_RE.test(trimmed) ? `url(${trimmed})` : "none"
    }
  )
  return cleaned.trim()
}

function hasOnlyLocalUrls(value: string): boolean {
  if (!/url\s*\(/i.test(value)) return true
  const matches = value.matchAll(/url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi)
  let found = false
  for (const match of matches) {
    found = true
    const target = (match[2] ?? "").trim()
    if (!LOCAL_FRAGMENT_RE.test(target)) return false
  }
  // 含 `url(` 但语法不完整/嵌套括号，按不安全拒绝
  return found
}

/** 快速判断一段文本剥离前导 BOM / XML 声明 / 注释后是否以 `<svg` 开头。 */
export function looksLikeSvg(raw: string): boolean {
  let rest = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  for (;;) {
    rest = rest.trimStart()
    if (rest.startsWith("<?xml")) {
      const end = rest.indexOf("?>")
      if (end < 0) return false
      rest = rest.slice(end + 2)
      continue
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->")
      if (end < 0) return false
      rest = rest.slice(end + 3)
      continue
    }
    break
  }
  return /^<svg(?=[\s/>])/i.test(rest)
}

interface SanitizeState {
  nodeCount: number
  usesXlink: boolean
  overflow: boolean
}

function sanitizeAttribute(
  tagLower: string,
  rawName: string,
  rawValue: string,
  state: SanitizeState
): [string, string] | null {
  const nameLower = rawName.toLowerCase()
  if (nameLower.startsWith("on")) return null
  const canonicalName = ALLOWED_ATTRS.get(nameLower)
  if (!canonicalName) return null

  const value = rawValue.trim()

  if (nameLower === "xmlns") {
    return value === SVG_NS ? ["xmlns", SVG_NS] : null
  }
  if (nameLower === "xmlns:xlink") {
    return value === XLINK_NS ? ["xmlns:xlink", XLINK_NS] : null
  }
  if (nameLower === "href" || nameLower === "xlink:href") {
    if (tagLower === "image") {
      if (!RASTER_DATA_URI_RE.test(value)) return null
      if (nameLower === "xlink:href") state.usesXlink = true
      return [canonicalName, value]
    }
    if (LOCAL_HREF_ELEMENTS.has(tagLower)) {
      if (!LOCAL_FRAGMENT_RE.test(value)) return null
      if (nameLower === "xlink:href") state.usesXlink = true
      return [canonicalName, value]
    }
    return null
  }
  if (nameLower === "style") {
    const safeCss = sanitizeSvgCss(value)
    return safeCss ? ["style", safeCss] : null
  }
  if (URL_BEARING_ATTRS.has(nameLower)) {
    if (!hasOnlyLocalUrls(value)) return null
  }
  if (/javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i.test(value)) {
    return null
  }

  return [canonicalName, rawValue]
}

interface MinimalNode {
  nodeType: number
  nodeValue?: string | null
  tagName?: string
  attributes?: Iterable<{ name: string; value: string }>
  childNodes?: Iterable<MinimalNode>
}

function serializeElement(
  el: MinimalNode,
  depth: number,
  state: SanitizeState,
  isRoot = false
): string {
  if (state.overflow || depth > MAX_SVG_DEPTH) {
    state.overflow = true
    return ""
  }
  state.nodeCount += 1
  if (state.nodeCount > MAX_SVG_NODES) {
    state.overflow = true
    return ""
  }

  const tagLower = (el.tagName ?? "").toLowerCase()
  if (tagLower === "parsererror") {
    state.overflow = true
    return ""
  }
  if (DROP_SUBTREE_ELEMENTS.has(tagLower)) return ""

  const canonicalTag = ALLOWED_ELEMENTS.get(tagLower)
  if (!canonicalTag) {
    // 未知/不允许的容器元素（如 <a>）剥除自身外壳，继续递归清理安全子图形（如 <a><rect/></a>）
    let inner = ""
    for (const child of el.childNodes ?? []) {
      inner += serializeNode(child, depth + 1, state)
      if (state.overflow) return ""
    }
    return inner
  }

  const attrs = new Map<string, string>()
  for (const attr of el.attributes ?? []) {
    const safe = sanitizeAttribute(tagLower, attr.name, attr.value, state)
    if (safe) {
      attrs.set(safe[0], safe[1])
    }
  }

  let childrenXml = ""
  if (tagLower === "style") {
    let rawCss = ""
    for (const child of el.childNodes ?? []) {
      // Text (3) or CDATA (4)
      if (child.nodeType === 3 || child.nodeType === 4) {
        rawCss += child.nodeValue ?? ""
      }
    }
    const safeCss = sanitizeSvgCss(rawCss)
    if (!safeCss) return ""
    childrenXml = escapeXmlText(safeCss)
  } else {
    for (const child of el.childNodes ?? []) {
      childrenXml += serializeNode(child, depth + 1, state)
      if (state.overflow) return ""
    }
  }

  if (isRoot) {
    attrs.set("xmlns", SVG_NS)
    if (state.usesXlink) {
      attrs.set("xmlns:xlink", XLINK_NS)
    }
  }

  let attrText = ""
  for (const [k, v] of attrs) {
    attrText += ` ${k}="${escapeXmlAttr(v)}"`
  }

  if (!childrenXml) {
    return `<${canonicalTag}${attrText}/>`
  }
  return `<${canonicalTag}${attrText}>${childrenXml}</${canonicalTag}>`
}

function serializeNode(
  node: MinimalNode,
  depth: number,
  state: SanitizeState
): string {
  if (state.overflow) return ""
  // Element node
  if (node.nodeType === 1) {
    return serializeElement(node, depth, state, false)
  }
  // Text (3) or CDATA (4)
  if (node.nodeType === 3 || node.nodeType === 4) {
    const text = node.nodeValue ?? ""
    return text ? escapeXmlText(text) : ""
  }
  // 注释 (8)、处理指令 (7)、文档类型 (10) 一律丢弃
  return ""
}

/**
 * 校验并净化 SVG 源码：
 * - 非法/不安全/超限返回 `null`；
 * - 合法返回净化并规范 XML 序列化后的 `<svg ...>...</svg>` 字符串。
 */
export function sanitizeSvg(raw: string): string | null {
  if (!raw || raw.includes("\0")) return null
  const inputBytes = new TextEncoder().encode(raw).byteLength
  if (inputBytes > MAX_SVG_BYTES) return null

  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  const cleaned = withoutBom.replace(SAFE_W3C_SVG_DOCTYPE_RE, "")

  // 拒绝其余一切 DTD / 实体声明（防 XXE、外部 SYSTEM DTD 与实体扩展炸弹）
  if (/<!(?:doctype|entity)\b/i.test(cleaned)) return null

  // 拒绝非 <?xml ...?> 的处理指令（如 <?xml-stylesheet ...?>）
  for (const match of cleaned.matchAll(/<\?([A-Za-z_][A-Za-z0-9._:-]*)/g)) {
    if (match[1].toLowerCase() !== "xml") return null
  }

  if (!looksLikeSvg(cleaned)) return null

  const window = getParserWindow()
  const parser = new window.DOMParser()
  const doc = parser.parseFromString(cleaned, "image/svg+xml")
  if (doc.querySelector("parsererror")) return null
  const root = doc.documentElement as unknown as MinimalNode | null
  if (!root || (root.tagName ?? "").toLowerCase() !== "svg") return null

  const state: SanitizeState = {
    nodeCount: 0,
    usesXlink: false,
    overflow: false
  }
  const output = serializeElement(root, 0, state, true)
  if (state.overflow || !output) return null
  if (new TextEncoder().encode(output).byteLength > MAX_SVG_BYTES) return null

  return output
}
