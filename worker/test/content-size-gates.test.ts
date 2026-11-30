/**
 * 正文尺寸门核算回归与重平衡边界。
 *
 * 根因回归（JSON 不计入行合计）：用 `normalizePageInput` 让 contentHtml/contentText
 * 与 contentJson 各自独立，构造「旧口径 html+json+text+md > 1,900,000、新口径
 * html+text+md ≤ 1,900,000」的场景——三件套若很小，旧代码也能过，测不出本次根因。
 *
 * 其余边界：HTML 800K~1M 可存、>1M 413；纯文本 300K~600K 可存、>600K 413；
 * 三件套合计 >1.9M 413；JSON >1M 413（不变）。每个 413 断言命中门三个诊断字段。
 */
import { describe, expect, it } from "vitest"
import {
  MAX_ROW_BYTES,
  normalizeImportedContent,
  normalizePageInput,
  utf8Length
} from "../src/lib/page-input"
import {
  MAX_HTML_BYTES,
  MAX_JSON_BYTES,
  MAX_TEXT_BYTES
} from "../src/lib/sanitize"

/** 大量空段落撑起 JSON 体积，空段落的 html/纯文本/MD 都为极小。 */
function emptyParagraphDoc(n: number) {
  return {
    type: "doc",
    content: Array.from({ length: n }, () => ({ type: "paragraph" }))
  }
}

/** 单段纯文本 doc：渲染 HTML、纯文本、MD 三者都近似等于正文长度。 */
function textDoc(text: string) {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }]
  }
}

describe("正文尺寸门：JSON 剔除 D1 行合计", () => {
  it("JSON 900K~1M 且三件套在新门内可保存（旧口径 html+json+text+md >1.9M 会 413）", () => {
    // 空段落 doc 的 JSON 长度 = 21n + 26：n=47617 → 999,983 字节。
    const json = JSON.stringify(emptyParagraphDoc(47_617))
    expect(utf8Length(json)).toBeGreaterThan(900_000)
    expect(utf8Length(json)).toBeLessThanOrEqual(1_000_000)

    const html = "a".repeat(950_000)
    const res = normalizePageInput({
      title: "大正文",
      contentJson: json,
      contentHtml: html,
      contentText: ""
    })

    // 旧口径 950,000 + 999,983 + 0 + 0 = 1,949,983 > 1,900,000 → 旧代码 413；
    // 新口径三件套 = 950,000 + 0 + 0，远低于 1,900,000 → 可保存。
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(utf8Length(res.value.contentJson)).toBeGreaterThan(900_000)
      expect(utf8Length(res.value.contentJson)).toBeLessThanOrEqual(1_000_000)
      expect(utf8Length(res.value.contentHtml)).toBeGreaterThan(900_000)
      expect(utf8Length(res.value.contentHtml)).toBeLessThanOrEqual(1_000_000)
    }
  })

  it("三件套合计 >1.9M 返回 413 + MAX_ROW_BYTES（单项门均未超）", () => {
    // html ≈ 999,900、text ≈ 599,900、md ≈ 400,000，三件套 ≈ 1,999,800 > 1,900,000；
    // 单项 html < 1M、text < 600K、json ≈ 400K，均不触发单项门。
    const json = JSON.stringify(textDoc("c".repeat(400_000)))
    const res = normalizePageInput({
      title: "超大正文",
      contentJson: json,
      contentHtml: "a".repeat(999_900),
      contentText: "b".repeat(599_900)
    })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
      expect(res.limit).toBe("MAX_ROW_BYTES")
      expect(res.limitBytes).toBe(MAX_ROW_BYTES)
      expect(res.actualBytes).toBeGreaterThan(1_900_000)
    }
  })
})

describe("正文尺寸门：单项门重平衡", () => {
  it("HTML 800K~1M 可保存", () => {
    const res = normalizePageInput({
      title: "大正文",
      contentJson: JSON.stringify(textDoc("x")),
      contentHtml: "a".repeat(900_000),
      contentText: ""
    })
    expect(res.ok).toBe(true)
  })

  it("HTML >1M 返回 413 + MAX_HTML_BYTES", () => {
    const res = normalizePageInput({
      title: "超大正文",
      contentJson: JSON.stringify(textDoc("x")),
      contentHtml: "a".repeat(1_000_001),
      contentText: ""
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
      expect(res.limit).toBe("MAX_HTML_BYTES")
      expect(res.limitBytes).toBe(MAX_HTML_BYTES)
      expect(res.actualBytes).toBeGreaterThan(1_000_000)
    }
  })

  it("纯文本 300K~600K 可保存", () => {
    const res = normalizePageInput({
      title: "大正文",
      contentJson: JSON.stringify(textDoc("x")),
      contentHtml: "<p>x</p>",
      contentText: "b".repeat(500_000)
    })
    expect(res.ok).toBe(true)
  })

  it("纯文本 >600K 返回 413 + MAX_TEXT_BYTES", () => {
    const res = normalizePageInput({
      title: "超大正文",
      contentJson: JSON.stringify(textDoc("x")),
      contentHtml: "<p>x</p>",
      contentText: "b".repeat(600_001)
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
      expect(res.limit).toBe("MAX_TEXT_BYTES")
      expect(res.limitBytes).toBe(MAX_TEXT_BYTES)
      expect(res.actualBytes).toBeGreaterThan(600_000)
    }
  })
})

describe("正文尺寸门：JSON 单门不变", () => {
  it("normalizePageInput：JSON >1M 返回 413 + MAX_JSON_BYTES", () => {
    // n=47618 → 1,000,004 字节（首个超限值）。
    const res = normalizePageInput({
      title: "超大正文",
      contentJson: JSON.stringify(emptyParagraphDoc(47_618)),
      contentHtml: "<p>x</p>",
      contentText: ""
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
      expect(res.limit).toBe("MAX_JSON_BYTES")
      expect(res.limitBytes).toBe(MAX_JSON_BYTES)
      expect(res.actualBytes).toBeGreaterThan(1_000_000)
    }
  })

  it("normalizeImportedContent：JSON >1M 返回 413 + MAX_JSON_BYTES", () => {
    const res = normalizeImportedContent({
      title: "超大正文",
      contentJson: JSON.stringify(emptyParagraphDoc(47_618))
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toBe("Payload too large")
      expect(res.code).toBe("PAYLOAD_TOO_LARGE")
      expect(res.limit).toBe("MAX_JSON_BYTES")
      expect(res.limitBytes).toBe(MAX_JSON_BYTES)
      expect(res.actualBytes).toBeGreaterThan(1_000_000)
    }
  })
})
