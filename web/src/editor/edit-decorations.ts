import { type Editor, Extension } from "@tiptap/core"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import { TOC_MIN_ITEMS } from "@/lib/toc"

export const ANCHOR_HIGHLIGHT_CLASS = "wiki-anchor-highlight"

const headingIdsPluginKey = new PluginKey<DecorationSet>("wikiHeadingIds")
const anchorHighlightPluginKey = new PluginKey<DecorationSet>(
  "wikiAnchorHighlight"
)

function buildHeadingIdDecorations(doc: ProseMirrorNode): DecorationSet {
  const headings: { pos: number; size: number }[] = []
  let pos = 0
  for (let index = 0; index < doc.childCount; index += 1) {
    const child = doc.child(index)
    if (child.type.name === "heading") {
      const level = Number(child.attrs?.level)
      if (
        Number.isInteger(level) &&
        level >= 1 &&
        level <= 3 &&
        child.textContent.trim().length > 0
      ) {
        headings.push({ pos, size: child.nodeSize })
      }
    }
    pos += child.nodeSize
  }
  if (headings.length < TOC_MIN_ITEMS) return DecorationSet.empty
  return DecorationSet.create(
    doc,
    headings.map((heading, index) =>
      Decoration.node(heading.pos, heading.pos + heading.size, {
        id: `heading-${index + 1}`
      })
    )
  )
}

function buildAnchorHighlightDecorations(
  doc: ProseMirrorNode,
  blockIndex: number | null
): DecorationSet {
  if (blockIndex === null || blockIndex < 0 || blockIndex >= doc.childCount) {
    return DecorationSet.empty
  }
  let pos = 0
  for (let index = 0; index < blockIndex; index += 1) {
    pos += doc.child(index).nodeSize
  }
  const target = doc.child(blockIndex)
  return DecorationSet.create(doc, [
    Decoration.node(pos, pos + target.nodeSize, {
      class: ANCHOR_HIGHLIGHT_CLASS
    })
  ])
}

/**
 * 编辑态 TOC 锚点装饰：由 ProseMirror 直接维护顶层 1–3 级非空标题的 `heading-N` id，
 * 既不写进文档 JSON/HTML，也不会因外部改属性触发 DOMObserver 回滚。
 */
export const WikiHeadingIds = Extension.create({
  name: "wikiHeadingIds",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: headingIdsPluginKey,
        state: {
          init: (_config, state) => buildHeadingIdDecorations(state.doc),
          apply: (tr, prev) =>
            tr.docChanged ? buildHeadingIdDecorations(tr.doc) : prev
        },
        props: {
          decorations(state) {
            return this.getState(state)
          }
        }
      })
    ]
  }
})

/**
 * 编辑态锚点块一次性高亮装饰：不改文档模型、不入撤销栈、不触发 dirty。
 */
export const WikiAnchorHighlight = Extension.create({
  name: "wikiAnchorHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: anchorHighlightPluginKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, prev) => {
            const meta = tr.getMeta(anchorHighlightPluginKey) as
              | { blockIndex: number | null }
              | undefined
            if (meta !== undefined) {
              return buildAnchorHighlightDecorations(tr.doc, meta.blockIndex)
            }
            return prev.map(tr.mapping, tr.doc)
          }
        },
        props: {
          decorations(state) {
            return this.getState(state)
          }
        }
      })
    ]
  }
})

/** 为编辑态顶层块设置（或传入 null 清除）一次性锚点高亮，不触发内容变更。 */
export function setAnchorHighlightBlock(
  editor: Editor,
  blockIndex: number | null
): void {
  if (editor.isDestroyed) return
  const tr = editor.state.tr
    .setMeta(anchorHighlightPluginKey, { blockIndex })
    .setMeta("addToHistory", false)
    .setMeta("preventUpdate", true)
    .setMeta("skipTrailingNode", true)
  editor.view.dispatch(tr)
}
