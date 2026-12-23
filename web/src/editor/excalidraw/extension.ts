import { Node, mergeAttributes } from "@tiptap/core"
import { ReactNodeViewRenderer } from "@tiptap/react"
import { insertBlockAfterNodeSelection } from "@/editor/block-insert"
import { imageWidth } from "@/editor/image-attributes"
import { ExcalidrawBlockView } from "./ExcalidrawBlockView"
import type { ExcalidrawNodeAttrs } from "./types"

export interface ExcalidrawOptions {
  HTMLAttributes: Record<string, unknown>
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    excalidraw: {
      setExcalidraw: (attrs?: Partial<ExcalidrawNodeAttrs>) => ReturnType
    }
  }
}

function stopForInteractive({ event }: { event: Event }): boolean {
  const target = event.target
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.closest("button, input, a, select, [data-excalidraw-action]")
  )
}

const SAFE_CANVAS_KEY_RE =
  /^(?:(?:avatars|pages|imports)\/)?[A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp|json)$/i

function safeCanvasKey(raw: unknown): string {
  if (typeof raw !== "string") return ""
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes("..")) return ""
  return SAFE_CANVAS_KEY_RE.test(trimmed) ? trimmed : ""
}

export const WikiExcalidraw = Node.create<ExcalidrawOptions>({
  name: "excalidraw",
  priority: 1000,
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,

  addOptions() {
    return {
      HTMLAttributes: {}
    }
  },

  addAttributes() {
    return {
      sceneKey: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-scene-key") ?? "",
        renderHTML: (attributes) => {
          if (!attributes.sceneKey) return {}
          return { "data-scene-key": attributes.sceneKey }
        }
      },
      previewKey: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-preview-key") ?? "",
        renderHTML: (attributes) => {
          const safeKey = safeCanvasKey(attributes.previewKey)
          if (!safeKey) return {}
          return {
            "data-preview-key": safeKey,
            src: `/api/files/${safeKey}`
          }
        }
      },
      extractedText: {
        default: "",
        parseHTML: (element) => element.getAttribute("alt") ?? "",
        renderHTML: (attributes) => {
          return attributes.extractedText
            ? { alt: attributes.extractedText }
            : { alt: "" }
        }
      },
      width: {
        default: null,
        parseHTML: (element) => {
          const raw = element.getAttribute("width")?.trim() ?? ""
          return /^\d+$/.test(raw) ? Number(raw) : null
        },
        renderHTML: (attributes) => {
          const width = imageWidth(attributes)
          return width === null ? {} : { width: String(width) }
        }
      }
    }
  },

  parseHTML() {
    return [
      {
        tag: 'img[data-type="excalidraw"]'
      }
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "img",
      mergeAttributes(
        this.options.HTMLAttributes,
        { "data-type": "excalidraw" },
        HTMLAttributes
      )
    ]
  },

  renderText({ node }) {
    return node.attrs.extractedText ? `${node.attrs.extractedText}\n` : ""
  },

  addCommands() {
    return {
      setExcalidraw: (attrs) => (props) => {
        return insertBlockAfterNodeSelection(props, {
          type: this.name,
          attrs: {
            sceneKey: "",
            previewKey: "",
            extractedText: "",
            width: null,
            ...attrs
          }
        })
      }
    }
  },

  addNodeView() {
    return ReactNodeViewRenderer(ExcalidrawBlockView, {
      stopEvent: stopForInteractive
    })
  }
})
