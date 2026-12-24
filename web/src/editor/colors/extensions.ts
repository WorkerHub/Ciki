/**
 * 颜色能力（文字颜色 / 高亮 / 单元格背景）的扩展覆盖 —— 编辑态与阅读态共用这一套。
 *
 * 约定：颜色在 HTML 里一律走 data 载具（`data-text-color` / `data-color` / `data-cell-bg`），
 * 值只认 `#rrggbb`。原因见 docs/api-contract.md「服务端消毒规则」：落库前的服务端消毒
 * 只认这套 data 载具、`style` 一律剥掉（插件导入路径首当其冲），只有普通属性三路一致。
 * 浏览器里仍然输出内联样式（`renderHTML` 同时给 data 属性与 style），所以编辑与阅读的
 * 观感就是 TipTap 原生的样子；落库前消毒层把 style 剥掉、留下 data 属性。
 */
import { type Attributes, Extension, type GlobalAttributes } from "@tiptap/core"
import Color from "@tiptap/extension-color"
import Highlight from "@tiptap/extension-highlight"
import TableCell from "@tiptap/extension-table-cell"
import TableHeader from "@tiptap/extension-table-header"
import { TextStyle } from "@tiptap/extension-text-style"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import { normalizeColor } from "@/lib/color"
import {
  adaptBackgroundColorForDark,
  adaptJointTextColorForDark,
  adaptTextColorForDark
} from "@/lib/color-adapt"
import { normalizeFontSize } from "@/lib/font-size"

/**
 * 文字样式：TextStyle 的原生规则只认「带 style 的 span」，所以额外加两条
 * `span[data-text-color]` 与 `span[data-font-size]`——入库 HTML 里颜色与字号只存在 data 属性上。
 * 仅当属性值合法时才匹配为 textStyle，避免无合规属性的 span 制造空 mark。
 */
export const WikiTextStyle = TextStyle.extend({
  parseHTML() {
    return [
      {
        tag: "span[data-text-color]",
        consuming: false,
        getAttrs: (element) =>
          normalizeColor(
            (element as HTMLElement).getAttribute("data-text-color")
          )
            ? {}
            : false
      },
      {
        tag: "span[data-font-size]",
        consuming: false,
        getAttrs: (element) =>
          normalizeFontSize(
            (element as HTMLElement).getAttribute("data-font-size")
          )
            ? {}
            : false
      },
      ...(this.parent?.() ?? [])
    ]
  }
})

/**
 * 颜色 mark（TextStyle + Color）：解析时先读 data 载具，再退回内联样式
 * （浏览器把 hex 序列化成 rgb()，统一归一回 `#rrggbb`），渲染时两者都给。
 */
export const WikiColor = Color.extend({
  addGlobalAttributes() {
    const groups = (this.parent?.() ?? []) as GlobalAttributes
    return groups.map((group) => {
      if (!group.types.includes("textStyle")) return group
      return {
        ...group,
        attributes: {
          ...group.attributes,
          color: {
            ...group.attributes.color,
            parseHTML: (element: HTMLElement) =>
              normalizeColor(element.getAttribute("data-text-color")) ??
              normalizeColor(element.style.color),
            renderHTML: (attributes: Attributes) => {
              const color = attributes.color as string | null
              if (!color) return {}
              const darkColor = adaptTextColorForDark(color) ?? color
              return {
                "data-text-color": color,
                style: `color: ${color}; --dark-text-color: ${darkColor};`
              }
            }
          }
        }
      }
    })
  }
})

/**
 * 高亮：原生行为就是 `mark[data-color]`（multicolor），只是把解析到的颜色归一成
 * `#rrggbb`，免得同一种颜色在 JSON 里有 rgb() 与 hex 两种写法。
 */
export const WikiHighlight = Highlight.extend({
  addAttributes() {
    const parent = (this.parent?.() ?? {}) as Attributes
    if (!parent.color) return parent
    return {
      ...parent,
      color: {
        ...parent.color,
        parseHTML: (element: HTMLElement) =>
          normalizeColor(element.getAttribute("data-color")) ??
          normalizeColor(element.style.backgroundColor),
        renderHTML: (attributes: Attributes) => {
          const color = attributes.color as string | null
          if (!color) return {}
          const darkBg = adaptBackgroundColorForDark(color) ?? color
          return {
            "data-color": color,
            style: `background-color: ${color}; color: inherit; --dark-bg-color: ${darkBg};`
          }
        }
      }
    }
  }
})

/** 单元格底色：TipTap 的表格 schema 没有这个属性，按契约挂 `backgroundColor`。 */
function backgroundColorAttribute() {
  return {
    backgroundColor: {
      default: null,
      parseHTML: (element: HTMLElement) =>
        normalizeColor(element.getAttribute("data-cell-bg")) ??
        normalizeColor(element.style.backgroundColor),
      renderHTML: (attributes: Attributes) => {
        const color = attributes.backgroundColor as string | null
        if (!color) return {}
        const darkBg = adaptBackgroundColorForDark(color) ?? color
        return {
          "data-cell-bg": color,
          style: `background-color: ${color}; --dark-bg-color: ${darkBg};`
        }
      }
    }
  }
}

export const WikiTableCell = TableCell.extend({
  addAttributes() {
    return { ...this.parent?.(), ...backgroundColorAttribute() }
  }
})

export const WikiTableHeader = TableHeader.extend({
  addAttributes() {
    return { ...this.parent?.(), ...backgroundColorAttribute() }
  }
})

export const jointColorPluginKey = new PluginKey("jointColorAdaptation")

/**
 * 联合背景文字颜色夜间自适应插件：
 * 改用 ProseMirror Decoration（Inline Decoration）纯状态驱动机制：
 * 当文字处于高亮背景或单元格底色内时，以有效深底为基准计算并在视图绘制阶段生成带 --dark-text-color
 * 的行内装饰器，解决独立对齐默认背景导致的对比度塌陷（维持「浅底深字 → 深底浅字」配对）。
 * 不在 view()/update() 里直接写 DOM，彻底杜绝 ProseMirror DOMObserver 看到 style mutation 产生的自激死循环。
 */
function buildJointColorDecorations(
  doc: Parameters<typeof DecorationSet.create>[0]
): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
    if (!node.isText) return

    const textStyle = node.marks.find(
      (m) => m.type.name === "textStyle" && m.attrs.color
    )
    const textColor = textStyle?.attrs?.color as string | undefined
    if (!textColor) return

    const highlight = node.marks.find(
      (m) => m.type.name === "highlight" && m.attrs.color
    )
    let effectiveBg = highlight?.attrs?.color as string | undefined

    if (!effectiveBg) {
      const $pos = doc.resolve(pos)
      for (let d = $pos.depth; d > 0; d--) {
        const ancestor = $pos.node(d)
        if (
          ancestor.type.name === "tableCell" ||
          ancestor.type.name === "tableHeader"
        ) {
          effectiveBg = ancestor.attrs.backgroundColor as string | undefined
          if (effectiveBg) break
        }
      }
    }

    if (effectiveBg) {
      const darkColor = adaptJointTextColorForDark(textColor, effectiveBg)
      if (darkColor) {
        decos.push(
          Decoration.inline(pos, pos + node.nodeSize, {
            style: `--dark-text-color: ${darkColor};`,
            class: "wiki-joint-text"
          })
        )
      }
    }
  })
  return DecorationSet.create(doc, decos)
}

export const WikiJointColorAdaptation = Extension.create({
  name: "jointColorAdaptation",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: jointColorPluginKey,
        state: {
          init(_, state) {
            return buildJointColorDecorations(state.doc)
          },
          apply(tr, prev, _oldState, newState) {
            // 仅在文档内容变化时重算装饰，光标移动/选区变更零开销复用缓存。
            return tr.docChanged
              ? buildJointColorDecorations(newState.doc)
              : prev
          }
        },
        props: {
          decorations(state) {
            return jointColorPluginKey.getState(state) ?? DecorationSet.empty
          }
        }
      })
    ]
  }
})
