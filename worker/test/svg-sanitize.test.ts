import { describe, expect, it } from "vitest"
import { sanitizePageHtml } from "../src/lib/sanitize"
import { MAX_SVG_BYTES, sanitizeSvg } from "../src/lib/svg-sanitize"

describe("svg-sanitize: SVG 白名单净化器", () => {
  it("保留合法静态矢量图形、渐变、页内 #id 引用、安全 style 与栅格 data URI", () => {
    const raw = `<?xml version="1.0" encoding="UTF-8"?>
<!-- comment should be dropped -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 80">
  <defs>
    <linearGradient id="g1"><stop offset="0%" stop-color="#ff0000"/><stop offset="100%" stop-color="#0000ff"/></linearGradient>
    <circle id="dot" cx="10" cy="10" r="5"/>
  </defs>
  <style>.box { fill: url(#g1); stroke: #333; }</style>
  <rect class="box" x="2" y="2" width="100" height="60" rx="4"/>
  <use xlink:href="#dot" x="20" y="20"/>
  <image width="16" height="16" href="data:image/png;base64,iVBORw0KGgo="/>
  <text x="10" y="40">A &amp; B &lt; 3</text>
</svg>`

    const cleaned = sanitizeSvg(raw)
    expect(cleaned).not.toBeNull()
    expect(cleaned).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(cleaned).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"')
    expect(cleaned).toContain('viewBox="0 0 120 80"')
    expect(cleaned).toContain("<linearGradient")
    expect(cleaned).toContain('xlink:href="#dot"')
    expect(cleaned).toContain('href="data:image/png;base64,iVBORw0KGgo="')
    expect(cleaned).toContain("fill: url(#g1)")
    expect(cleaned).toContain("A &amp; B &lt; 3")
    expect(cleaned).not.toContain("comment should be dropped")
  })

  it("兼容标准 W3C SVG 1.1 PUBLIC DOCTYPE（剥除后正常净化），仍拒绝 SYSTEM/内部子集 DTD", () => {
    const withW3cDoctype = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`

    const cleaned = sanitizeSvg(withW3cDoctype)
    expect(cleaned).not.toBeNull()
    expect(cleaned).not.toContain("DOCTYPE")
    expect(cleaned).toContain('<rect width="10" height="10"/>')

    expect(
      sanitizeSvg(
        '<!DOCTYPE svg SYSTEM "https://evil.test/x.dtd"><svg><rect/></svg>'
      )
    ).toBeNull()
  })

  it("剥除 script、foreignObject、事件属性、动画元素、外链引用与危险 CSS", () => {
    const malicious = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
      <script>alert("xss")</script>
      <foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)"/></body></foreignObject>
      <style>@import url("https://evil.test/a.css"); .a { fill: url("https://evil.test/x.svg#p"); stroke: #111; }</style>
      <a href="javascript:alert(3)"><rect width="20" height="20" onclick="alert(4)" fill="url(https://evil.test/f#1)" style="background:url(https://evil.test/b.png);stroke:#222"/></a>
      <use href="https://evil.test/sprite.svg#icon"/>
      <image href="https://evil.test/tracker.png"/>
      <image href="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+"/>
      <animate attributeName="href" to="javascript:alert(5)"/>
    </svg>`

    const cleaned = sanitizeSvg(malicious)
    expect(cleaned).not.toBeNull()
    expect(cleaned).not.toContain("<script")
    expect(cleaned).not.toContain("alert(")
    expect(cleaned).not.toContain("onload")
    expect(cleaned).not.toContain("onclick")
    expect(cleaned).not.toContain("foreignObject")
    expect(cleaned).not.toContain("<a ")
    expect(cleaned).not.toContain("<animate")
    expect(cleaned).not.toContain("@import")
    expect(cleaned).not.toContain("https://evil.test")
    expect(cleaned).not.toContain("data:image/svg+xml")
    // 合法的内部 <rect> 仍保留
    expect(cleaned).toContain("<rect")
    expect(cleaned).toContain('width="20"')
  })

  it("拒绝 DTD/ENTITY、非 xml 处理指令、非 SVG 文档、NUL 字节与超限大小/深度", () => {
    expect(
      sanitizeSvg(
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>'
      )
    ).toBeNull()
    expect(
      sanitizeSvg(
        '<?xml-stylesheet type="text/xsl" href="https://evil.test/x.xsl"?><svg><rect/></svg>'
      )
    ).toBeNull()
    expect(sanitizeSvg("<html><body>not svg</body></html>")).toBeNull()
    expect(sanitizeSvg("<svg><rect width=10></svg>")).toBeNull()
    expect(sanitizeSvg("<svg><rect/>\0</svg>")).toBeNull()
    expect(
      sanitizeSvg(`<svg>${"a".repeat(MAX_SVG_BYTES + 1)}</svg>`)
    ).toBeNull()

    const tooDeep =
      "<svg>" + "<g>".repeat(70) + "<rect/>" + "</g>".repeat(70) + "</svg>"
    expect(sanitizeSvg(tooDeep)).toBeNull()
  })

  it("正文 HTML 消毒放行站内 /api/files/pages/*.svg，仍拒绝 data:image/svg+xml 与 avatars/*.svg", () => {
    const uuid = "0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b"
    const hosted = sanitizePageHtml(
      `<p><img src="/api/files/pages/${uuid}.svg" alt="架构图"></p>`
    )
    expect(hosted).toContain(`src="/api/files/pages/${uuid}.svg"`)

    const avatarSvg = sanitizePageHtml(
      `<p><img src="/api/files/avatars/${uuid}.svg"></p>`
    )
    expect(avatarSvg).not.toContain(` src="/api/files/avatars/${uuid}.svg"`)
    expect(avatarSvg).toContain('data-confluence-img="true"')

    const inlineSvg = sanitizePageHtml(
      '<p><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="></p>'
    )
    expect(inlineSvg).not.toContain("data:image/svg+xml")
  })
})
