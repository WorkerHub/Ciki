/**
 * MAX_JSON_BYTES 边界回归：800,001～1,000,000 字节正文可保存，>1,000,000 字节返回 413。
 *
 * 夹具用大量「空段落」撑起 JSON 体积，而不是拿 1MB 纯文本当正文：
 * 空段落渲染成 `<p></p>`（7 字节/个）、纯文本与 MD 都为空，这样把 contentJson 顶到
 * 1,000,000 字节附近时，消毒后 HTML、纯文本、三件套合计仍远低于各自的独立上限
 * （MAX_HTML_BYTES / MAX_TEXT_BYTES / MAX_ROW_BYTES），413 只可能来自 MAX_JSON_BYTES。
 *
 * 空段落 doc 的 JSON 长度 = 21n + 26（n 为段落数）：n=47617 → 999,983 字节（区间内），
 * n=47618 → 1,000,004 字节（首个超限值）。用区间断言而非死磕精确字节，读作契约。
 */
import { describe, expect, it } from "vitest"
import {
  normalizeImportedContent,
  normalizePageInput,
  utf8Length
} from "../src/lib/page-input"

function emptyParagraphDoc(n: number) {
  return {
    type: "doc",
    content: Array.from({ length: n }, () => ({ type: "paragraph" }))
  }
}

describe("MAX_JSON_BYTES 边界", () => {
  it("normalizeImportedContent：≤1,000,000 字节正文可保存", () => {
    const json = JSON.stringify(emptyParagraphDoc(47_617))
    const bytes = utf8Length(json)
    expect(bytes).toBeGreaterThan(800_000)
    expect(bytes).toBeLessThanOrEqual(1_000_000)

    const res = normalizeImportedContent({ title: "大正文", contentJson: json })
    expect(res.ok).toBe(true)
    if (res.ok) {
      // 夹具是空段落：渲染后 HTML 与纯文本都极小，绝不撞其它独立上限。
      expect(utf8Length(res.value.contentHtml)).toBeLessThanOrEqual(800_000)
      expect(utf8Length(res.value.contentText)).toBeLessThanOrEqual(300_000)
    }
  })

  it("normalizeImportedContent：>1,000,000 字节正文返回 413", () => {
    const json = JSON.stringify(emptyParagraphDoc(47_618))
    expect(utf8Length(json)).toBeGreaterThan(1_000_000)

    const res = normalizeImportedContent({
      title: "超大正文",
      contentJson: json
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
    }
  })

  it("normalizePageInput：≤1,000,000 字节正文可保存", () => {
    const json = JSON.stringify(emptyParagraphDoc(47_617))
    const bytes = utf8Length(json)
    expect(bytes).toBeGreaterThan(800_000)
    expect(bytes).toBeLessThanOrEqual(1_000_000)

    const res = normalizePageInput({
      title: "大正文",
      contentJson: json,
      contentHtml: "<p></p>",
      contentText: ""
    })
    expect(res.ok).toBe(true)
  })

  it("normalizePageInput：>1,000,000 字节正文返回 413", () => {
    const json = JSON.stringify(emptyParagraphDoc(47_618))
    expect(utf8Length(json)).toBeGreaterThan(1_000_000)

    const res = normalizePageInput({
      title: "超大正文",
      contentJson: json,
      contentHtml: "<p></p>",
      contentText: ""
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
    }
  })
})
