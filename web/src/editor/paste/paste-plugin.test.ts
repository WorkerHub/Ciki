import { Editor } from "@tiptap/core"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { createExtensions } from "@/editor/extensions"
import { ConfluencePaste } from "@/editor/paste/paste-plugin"
import { installTiptapJsdomShims } from "@/test/tiptap-jsdom"
import { docJson } from "@/test/tiptap-json"

/**
 * 粘贴管线（缺陷二）：
 * 光标在代码块内时一律按纯文本插入，换行保留为块内换行、不溢出到块外；
 * 非代码块位置的三路粘贴（图片/HTML/纯文本）维持现行行为。
 */

const editors: Editor[] = []

function cleanupEditors() {
  while (editors.length) {
    const ed = editors.pop()
    const el = ed?.options.element
    if (el instanceof Element) el.remove()
    ed?.destroy()
  }
}

function makeEditor(content: string): Editor {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const editor = new Editor({
    element: host,
    extensions: [...createExtensions("edit"), ConfluencePaste],
    content
  })
  editors.push(editor)
  return editor
}

interface PasteInput {
  text?: string
  html?: string
  files?: File[]
}

function pasteInto(editor: Editor, input: PasteInput) {
  const event = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (type: string) =>
        type === "text/plain"
          ? (input.text ?? "")
          : type === "text/html"
            ? (input.html ?? "")
            : "",
      files: input.files ?? []
    }
  })
  editor.view.dom.dispatchEvent(event)
}

function codeBlockText(editor: Editor): string {
  const code = docJson(editor).content?.find((n) => n.type === "codeBlock")
  return (code?.content ?? [])
    .map((child) => ("text" in child ? child.text : ""))
    .join("")
}

describe("代码块内粘贴", () => {
  beforeAll(() => {
    installTiptapJsdomShims()
  })

  afterEach(() => {
    cleanupEditors()
  })

  it("空代码块内粘贴多行纯文本：全部进块内、行数一致，块外不新增块", () => {
    const editor = makeEditor("<pre><code></code></pre>")
    editor.commands.setTextSelection(1)

    pasteInto(editor, { text: "a\nb\nc" })

    expect(codeBlockText(editor)).toBe("a\nb\nc")
    // 恰好一个 codeBlock，且块外没有承载内容的块（空占位段落不算新增块）
    const blocks = docJson(editor).content ?? []
    expect(blocks.filter((n) => n.type === "codeBlock")).toHaveLength(1)
    expect(
      blocks.filter((n) => n.type !== "codeBlock" && n.content?.length)
    ).toHaveLength(0)
  })

  it("已有代码块中间粘贴（不带选区）：插入到光标处，不溢出到块外", () => {
    const editor = makeEditor("<pre><code>aaa\nbbb\nccc</code></pre>")
    // 光标在 "aa" 之后（文本第 2 个字符后）
    editor.commands.setTextSelection(3)

    pasteInto(editor, { text: "X\nY" })

    expect(codeBlockText(editor)).toBe("aaX\nYa\nbbb\nccc")
    const blocks = docJson(editor).content ?? []
    expect(blocks.filter((n) => n.type === "codeBlock")).toHaveLength(1)
  })

  it("已有代码块中间粘贴（带选区）：替换选区，不溢出到块外", () => {
    const editor = makeEditor("<pre><code>aaa\nbbb\nccc</code></pre>")
    // 选中第二行 "bbb"（pos 5..8）
    editor.commands.setTextSelection({ from: 5, to: 8 })

    pasteInto(editor, { text: "Z" })

    expect(codeBlockText(editor)).toBe("aaa\nZ\nccc")
    const blocks = docJson(editor).content ?? []
    expect(blocks.filter((n) => n.type === "codeBlock")).toHaveLength(1)
  })

  it("代码块内粘贴同时带 text/html 与 text/plain：按纯文本插入，且不做 HTML 解析", () => {
    const editor = makeEditor("<pre><code>line1</code></pre>")
    editor.commands.setTextSelection(2)

    pasteInto(editor, {
      text: "x<b>&amp;</b>",
      html: "<h2>不应出现</h2>"
    })

    // 尖括号按字面量进块，不解析成标签；HTML 分支不触发
    expect(codeBlockText(editor)).toBe("lx<b>&amp;</b>ine1")
    expect(editor.getJSON().content?.some((n) => n.type === "heading")).toBe(
      false
    )
  })
})

describe("非代码块位置粘贴维持现行行为", () => {
  beforeAll(() => {
    installTiptapJsdomShims()
  })

  afterEach(() => {
    cleanupEditors()
  })

  it("普通段落粘贴 Confluence 样本：走 HTML 清洗管线插入", () => {
    const editor = makeEditor("<p>普通段落</p>")
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)

    pasteInto(editor, {
      html: '<div class="wiki-content"><h2>标题</h2><p>正文 <strong>加粗</strong></p></div>'
    })

    const doc = docJson(editor)
    expect(doc.content?.some((n) => n.type === "heading")).toBe(true)
    expect(doc.content?.some((n) => n.type === "paragraph")).toBe(true)
    expect(editor.getHTML()).toContain("标题")
    expect(editor.getHTML()).toContain("加粗")
  })

  it("普通段落粘贴纯文本：交 ProseMirror 原生处理", () => {
    const editor = makeEditor("<p>普通段落</p>")
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)

    pasteInto(editor, { text: "追加文字" })

    expect(editor.getText()).toContain("追加文字")
  })
})
