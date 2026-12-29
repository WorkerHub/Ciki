/**
 * Markdown → TipTap JSON 转换器与富节点判定单测（MCP 规格 §8 / §11 #5-#6）。
 */
import { describe, expect, it } from "vitest"
import {
  appendMarkdownToTiptapDoc,
  markdownToTiptapDoc
} from "../src/lib/markdown-to-tiptap"
import { normalizeImportedContent } from "../src/lib/page-input"
import { inspectRichNodes } from "../src/lib/rich-nodes"
import { serializeTiptapMarkdown } from "../src/lib/tiptap-markdown"

describe("markdownToTiptapDoc：v1 Markdown 子集与降级", () => {
  it("完整转换 v1 规格子集并通过服务端 normalizeImportedContent 校验", () => {
    const md = [
      "# 一级标题",
      "",
      "## 二级标题",
      "",
      "普通段落，含 **粗体**、*斜体*、~~删除线~~、`行内代码` 与 [链接](https://example.com)。",
      "",
      "![站内图](/api/files/pages/11111111-1111-4111-8111-111111111111.png)",
      "",
      "- 无序项 A",
      "  - 嵌套无序项 A1",
      "- 无序项 B",
      "",
      "1. 有序项 1",
      "2. 有序项 2",
      "",
      "- [x] 已完成任务",
      "- [ ] 待办任务",
      "",
      "> 引用块内容",
      "",
      "```ts",
      "const x: number = 42",
      "```",
      "",
      "| 列一 | 列二 |",
      "| --- | --- |",
      "| 值1 | **值2** |",
      "",
      "---"
    ].join("\n")

    const doc = markdownToTiptapDoc(md)
    const normalized = normalizeImportedContent({
      title: "Markdown 子集测试",
      contentJson: doc
    })

    expect(normalized.ok).toBe(true)
    if (!normalized.ok) return

    // 转出的文档不含任何富节点，可再次用 Markdown 安全覆写
    const rich = inspectRichNodes(doc)
    expect(rich.markdownWritable).toBe(true)
    expect(rich.richNodeTypes).toEqual([])

    // 渲染后的 HTML 包含各类元素
    expect(normalized.value.contentHtml).toContain("<h1>一级标题</h1>")
    expect(normalized.value.contentHtml).toContain("<strong>粗体</strong>")
    expect(normalized.value.contentHtml).toContain("<em>斜体</em>")
    expect(normalized.value.contentHtml).toContain("<code>行内代码</code>")
    expect(normalized.value.contentHtml).toContain(
      "/api/files/pages/11111111-1111-4111-8111-111111111111.png"
    )
    expect(normalized.value.contentHtml).toContain('data-checked="true"')
    expect(normalized.value.contentHtml).toContain('data-checked="false"')
    expect(normalized.value.contentHtml).toContain("language-ts")
    expect(normalized.value.contentHtml).toContain("<table")
    expect(normalized.value.contentHtml).toContain("<hr")

    // 读回派生 Markdown 语义不丢
    const roundtrip = serializeTiptapMarkdown(doc)
    expect(roundtrip).toContain("# 一级标题")
    expect(roundtrip).toContain("**粗体**")
    expect(roundtrip).toContain("const x: number = 42")
    expect(roundtrip).toContain("[x] 已完成任务")
    expect(roundtrip).toContain("值1")
  })

  it("子集外语法（内嵌 HTML、脚注、公式）降级为纯文本段落，不静默丢内容", () => {
    const md = [
      '<div class="custom">内嵌 HTML 保留文本</div>',
      "",
      "正文带脚注引用[^1]与公式 $E=mc^2$。",
      "",
      "[^1]: 脚注说明内容"
    ].join("\n")

    const doc = markdownToTiptapDoc(md)
    const normalized = normalizeImportedContent({
      title: "降级测试",
      contentJson: doc
    })
    expect(normalized.ok).toBe(true)
    if (!normalized.ok) return

    expect(normalized.value.contentText).toContain("内嵌 HTML 保留文本")
    expect(normalized.value.contentText).toContain("E=mc^2")
    expect(normalized.value.contentText).toContain("脚注说明内容")
  })

  it("非法链接/图片协议（javascript:）降级为纯文本且不进入 href/src", () => {
    const md = "[点我](javascript:alert(1)) 与 ![坏图](javascript:alert(2))"
    const doc = markdownToTiptapDoc(md)
    const normalized = normalizeImportedContent({
      title: "协议消毒",
      contentJson: doc
    })
    expect(normalized.ok).toBe(true)
    if (!normalized.ok) return
    expect(normalized.value.contentHtml).not.toContain("javascript:")
    expect(normalized.value.contentText).toContain("点我")
  })
})

describe("inspectRichNodes 与 appendMarkdownToTiptapDoc", () => {
  it("准确检出 excalidraw、htmlEmbed、合并单元格表格、折叠代码块、颜色/字号/高亮/下划线与未知节点", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "excalidraw",
          attrs: {
            sceneKey: "pages/11111111-1111-4111-8111-111111111111.json",
            previewKey: "pages/11111111-1111-4111-8111-111111111111.png",
            extractedText: "架构图"
          }
        },
        {
          type: "htmlEmbed",
          attrs: {
            key: "embeds/22222222-2222-4222-8222-222222222222.html",
            height: 480,
            name: "demo.html"
          }
        },
        {
          type: "codeBlock",
          attrs: { language: "js", collapsed: true },
          content: [{ type: "text", text: "console.log(1)" }]
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: {
                    colspan: 2,
                    rowspan: 1,
                    colwidth: [240],
                    backgroundColor: "#eef2ff"
                  },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "合并表头" }]
                    }
                  ]
                }
              ]
            }
          ]
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "富样式文字",
              marks: [
                { type: "highlight", attrs: { color: "#fef08a" } },
                { type: "underline" },
                {
                  type: "textStyle",
                  attrs: { color: "#dc2626", fontSize: "20px" }
                }
              ]
            }
          ]
        },
        {
          type: "customWidget",
          attrs: {}
        }
      ]
    }

    const inspection = inspectRichNodes(doc)
    expect(inspection.markdownWritable).toBe(false)
    expect(inspection.richNodeTypes).toEqual(
      expect.arrayContaining([
        "excalidraw",
        "htmlEmbed",
        "codeBlock(collapsed)",
        "table",
        "tableCellBackground",
        "tableColwidth",
        "highlight",
        "underline",
        "textColor",
        "fontSize",
        "customWidget"
      ])
    )
  })

  it("appendMarkdownToTiptapDoc 追加到文末且不改动既有富节点", () => {
    const richDoc = {
      type: "doc",
      content: [
        {
          type: "excalidraw",
          attrs: {
            sceneKey: "pages/11111111-1111-4111-8111-111111111111.json",
            previewKey: "pages/11111111-1111-4111-8111-111111111111.png",
            extractedText: "原始画布"
          }
        },
        {
          type: "htmlEmbed",
          attrs: {
            key: "embeds/22222222-2222-4222-8222-222222222222.html",
            height: 400,
            name: "anim.html"
          }
        }
      ]
    }

    const merged = appendMarkdownToTiptapDoc(
      richDoc,
      "## 追加章节\n\n这是通过 MCP 追加的段落。"
    )
    expect(merged.content?.length).toBe(4)
    expect(merged.content?.[0]).toEqual(richDoc.content[0])
    expect(merged.content?.[1]).toEqual(richDoc.content[1])
    expect(merged.content?.[2]?.type).toBe("heading")
    expect(merged.content?.[3]?.type).toBe("paragraph")
  })
})
