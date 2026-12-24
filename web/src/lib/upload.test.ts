import { describe, expect, it } from "vitest"
import {
  ACCEPTED_RASTER_IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  MAX_SVG_BYTES,
  validateAvatarFile,
  validateImageFile
} from "@/lib/upload"

describe("upload.ts: validateImageFile / validateAvatarFile", () => {
  it("接受支持的栅格图片格式且不再由客户端写死阻拦大于 10MB 的图片（交由服务端及生效值判定）", () => {
    for (const type of ACCEPTED_RASTER_IMAGE_TYPES) {
      const file11Mb = new File(["test"], "test.png", { type })
      Object.defineProperty(file11Mb, "size", { value: 11 * 1024 * 1024 })
      expect(validateImageFile(file11Mb)).toBeNull()
    }
  })

  it("正文图片接受 ≤2MB 的 SVG，超过 2MB 或不支持的格式返回清晰报错", () => {
    const svgFile = new File(["<svg></svg>"], "test.svg", {
      type: "image/svg+xml"
    })
    expect(validateImageFile(svgFile)).toBeNull()

    const bigSvg = new File(["<svg></svg>"], "big.svg", {
      type: "image/svg+xml"
    })
    Object.defineProperty(bigSvg, "size", { value: MAX_SVG_BYTES + 1 })
    expect(validateImageFile(bigSvg)).toBe("SVG 图片不能超过 2MB")

    const textFile = new File(["hello"], "test.txt", { type: "text/plain" })
    expect(validateImageFile(textFile)).toBe(
      "只支持 PNG / JPG / GIF / WebP / SVG 图片"
    )
  })

  it("头像校验依然拒收 SVG", () => {
    const svgFile = new File(["<svg></svg>"], "avatar.svg", {
      type: "image/svg+xml"
    })
    expect(validateAvatarFile(svgFile)).toBe(
      "只支持 PNG / JPG / GIF / WebP 图片（SVG 不收）"
    )
  })

  it("常量 MAX_IMAGE_BYTES 与 MAX_SVG_BYTES 保持预期默认值", () => {
    expect(MAX_IMAGE_BYTES).toBe(10 * 1024 * 1024)
    expect(MAX_SVG_BYTES).toBe(2 * 1024 * 1024)
  })
})
