/**
 * MD 派生（规格一期 §一.4）：夹具驱动——每个用例一对 `fixtures/markdown/<case>.json`
 * 与 `<case>.md`，后者是期望快照，随代码进仓；断言逐字节相等。
 *
 * 覆盖规格点名的类型：标题层级、嵌套列表、任务列表、带语言代码块、含合并单元格表格、
 * 图片、面板（引用块），外加行内标记的保留/丢弃。
 *
 * 夹具目录被 biome 排除（见 biome.json 的 `files.includes`）：期望快照必须逐字节可比，
 * 不能被格式化器重排表格列宽或补结尾换行。
 */
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  SITE_FILE_PATH_PREFIX,
  derivePageMarkdown,
  serializeTiptapMarkdown
} from "../src/lib/tiptap-markdown"
import { TiptapRenderError } from "../src/lib/tiptap-html"

const fixtures = path.resolve(import.meta.dirname, "fixtures/markdown")

function cases(): string[] {
  return readdirSync(fixtures)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort()
}

function read(name: string, extension: string): string {
  return readFileSync(path.join(fixtures, `${name}.${extension}`), "utf8")
}

describe("TipTap JSON → Markdown 夹具", () => {
  it("规格点名的类型都有夹具", () => {
    const names = cases()
    for (const name of [
      "heading-levels",
      "nested-lists",
      "task-list",
      "code-block-language",
      "table-merged-cells",
      "image",
      "excalidraw",
      "panel-blockquote",
      "marks-dropped"
    ]) {
      expect(names).toContain(name)
    }
  })

  for (const name of cases()) {
    it(name, () => {
      const json = JSON.parse(read(name, "json"))
      expect(serializeTiptapMarkdown(json)).toBe(read(name, "md"))
    })
  }
})

describe("MD 派生的降级口径", () => {
  it("站内文件路径使用相对前缀，不硬编码域名", () => {
    expect(SITE_FILE_PATH_PREFIX).toBe("/api/files/")
  })

  it("严格版遇到非法文档抛 TiptapRenderError（与 HTML 渲染同一份校验）", () => {
    expect(() =>
      serializeTiptapMarkdown({ type: "doc", content: [{ type: "nope" }] })
    ).toThrow(TiptapRenderError)
  })

  it("派生版永不抛错：坏 JSON 退回纯文本", () => {
    expect(derivePageMarkdown("{不是 JSON", "正文纯文本")).toBe("正文纯文本")
    expect(
      derivePageMarkdown(JSON.stringify({ type: "nope" }), "正文纯文本")
    ).toBe("正文纯文本")
    expect(derivePageMarkdown("", "")).toBe("")
  })

  it("派生版对空文档返回空串（空页面就是空 MD，不是错误）", () => {
    expect(
      derivePageMarkdown(JSON.stringify({ type: "doc" }), "不该用到")
    ).toBe("")
  })
})

describe("Excalidraw 画布块 Markdown 派生", () => {
  it("extractedText 含换行（\\n\\n、\\r\\n）时归一为空格，避免 Markdown 断裂为裸链接", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "excalidraw",
          attrs: {
            previewKey: "pages/11111111-2222-3333-4444-555555555555.png",
            sceneKey: "pages/11111111-2222-3333-4444-555555555555.json",
            extractedText: "模块A：网关\n\n模块B：存储\r\n模块C：计算[核心]"
          }
        }
      ]
    }
    const md = serializeTiptapMarkdown(doc)
    expect(md).toBe(
      "![模块A：网关 模块B：存储 模块C：计算\\[核心\\]](/api/files/pages/11111111-2222-3333-4444-555555555555.png)"
    )
    expect(md).not.toContain("\n")
  })
})

describe("htmlEmbed 内容块 Markdown 派生", () => {
  it("name 转义方括号、归一换行，链接带前缀 [HTML 动画：<name>]", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "htmlEmbed",
          attrs: {
            key: "embeds/550e8400-e29b-41d4-a716-446655440000.html",
            height: 480,
            name: "物理引擎 [DEMO]\r\n分步动画"
          }
        }
      ]
    }
    const md = serializeTiptapMarkdown(doc)
    expect(md).toBe(
      "[HTML 动画：物理引擎 \\[DEMO\\] 分步动画](/api/files/embeds/550e8400-e29b-41d4-a716-446655440000.html)"
    )
  })
})

describe("表格极端合并单元格防护（防 OOM / CPU DoS）", () => {
  it("超大 colspan / rowspan 被安全截断，不会爆内存或卡死", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { colspan: 100000, rowspan: 1000 },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "boom" }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }
    const md = serializeTiptapMarkdown(doc)
    expect(md).toContain("boom")
    expect(md.length).toBeLessThan(100_000)
  })
})
