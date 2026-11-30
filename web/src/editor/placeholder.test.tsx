import { render, waitFor } from "@testing-library/react"
import type { Editor } from "@tiptap/core"
import { EditorContent, useEditor } from "@tiptap/react"
import { useEffect, useRef } from "react"
import { beforeAll, describe, expect, it } from "vitest"
import { createExtensions } from "@/editor/extensions"
import { installTiptapJsdomShims } from "@/test/tiptap-jsdom"

/**
 * 空节点占位装饰（Placeholder 扩展）的落点回归：
 * 空段落照常挂 is-empty + data-placeholder；空代码块是 NodeView 块，
 * 占位装饰落在 React 渲染器外层 wrapper 会压住块头行，必须排除。
 */

function Harness({
  content,
  onEditor
}: {
  content: object
  onEditor?: (editor: Editor) => void
}) {
  const editor = useEditor({
    extensions: createExtensions("edit", "开始输入，或直接粘贴内容…"),
    content
  })
  const ref = useRef(onEditor)
  ref.current = onEditor
  useEffect(() => {
    if (editor) ref.current?.(editor)
  }, [editor])
  return <EditorContent editor={editor} />
}

describe("空节点占位装饰", () => {
  beforeAll(() => {
    installTiptapJsdomShims()
  })

  it("空段落照常挂占位提示", async () => {
    const { container } = render(
      <Harness content={{ type: "doc", content: [{ type: "paragraph" }] }} />
    )
    await waitFor(() => {
      const empty = container.querySelector(".is-empty")
      expect(empty).toHaveAttribute(
        "data-placeholder",
        "开始输入，或直接粘贴内容…"
      )
    })
  })

  it("空代码块不挂 is-empty（占位伪元素不落到块头行上）", async () => {
    const { container } = render(
      <Harness content={{ type: "doc", content: [{ type: "codeBlock" }] }} />
    )
    await waitFor(() => {
      // React 渲染器外层 wrapper（占位装饰的真实落点）
      const wrapper = container.querySelector(".node-codeBlock")
      expect(wrapper).toBeTruthy()
      expect(wrapper).not.toHaveClass("is-empty")
      // 块头行（语言名/语言选择器）仍在
      expect(container.querySelector("[data-code-header]")).toBeTruthy()
    })
  })
})
