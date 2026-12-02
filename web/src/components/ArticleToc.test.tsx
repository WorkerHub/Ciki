import { act, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ArticleToc } from "@/components/ArticleToc"
import { i18n } from "@/i18n"
import type { TocItem } from "@/lib/toc"

const items: TocItem[] = [
  { id: "heading-1", level: 2, text: "部署" },
  { id: "heading-2", level: 3, text: "配置表" },
  { id: "heading-3", level: 2, text: "回滚" }
]

/** 只关心断点匹配：xl 以上为 true，以下为 false。 */
function mockViewport(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: wide,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia
}

function rect(top: number, height = 20): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 0,
    width: 0,
    height,
    toJSON: () => ({})
  } as DOMRect
}

class FakeObserver {
  static instances: FakeObserver[] = []
  callback: IntersectionObserverCallback
  observed: Element[] = []
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    FakeObserver.instances.push(this)
  }
  observe(target: Element) {
    this.observed.push(target)
  }
  unobserve() {}
  disconnect() {
    this.observed = []
  }
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
  trigger() {
    this.callback([], this as unknown as IntersectionObserver)
  }
}

/** 造一个正文根元素：每个标题的位置由 tests 控制（jsdom 没有布局）。 */
function makeContent(tops: number[], list: TocItem[] = items): HTMLElement {
  const root = document.createElement("div")
  tops.forEach((top, index) => {
    const heading = document.createElement("h2")
    heading.id = list[index].id
    heading.textContent = list[index].text
    heading.getBoundingClientRect = () => rect(top)
    root.appendChild(heading)
  })
  return root
}

beforeEach(() => {
  FakeObserver.instances = []
  window.IntersectionObserver =
    FakeObserver as unknown as typeof IntersectionObserver
  // rAF 同步执行，观察器回调的结果在 act 里立刻可见
  window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0)
    return 1
  }) as typeof window.requestAnimationFrame
  window.cancelAnimationFrame = () => {}
  mockViewport(true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("阅读页右侧索引轨", () => {
  it("渲染无可见标题的 nav，每项是单行原生锚点", () => {
    render(<ArticleToc items={items} contentRoot={null} />)

    const nav = screen.getByRole("navigation", { name: "本页索引" })
    expect(nav).toBeInTheDocument()
    expect(screen.queryByText("目录")).toBeNull()

    const links = within(nav).getAllByRole("link")
    expect(links).toHaveLength(3)
    expect(links[0]).toHaveAttribute("href", "#heading-1")
    expect(links[0]).toHaveAttribute("title", "部署")
    expect(links[0].className).toContain("truncate")
    expect(links[0]).toHaveAttribute("aria-current", "location")
  })

  it("缩进以本文最浅层级为基准：2 级不缩进，3 级递进", () => {
    render(<ArticleToc items={items} contentRoot={null} />)

    const links = within(
      screen.getByRole("navigation", { name: "本页索引" })
    ).getAllByRole("link")
    expect(links[0].style.paddingInlineStart).toBe("8px")
    expect(links[1].style.paddingInlineStart).toBe("20px")
    expect(links[2].style.paddingInlineStart).toBe("8px")
  })

  it("少于 2 条或视口不到 1280px 时不渲染整轨", () => {
    const first = render(<ArticleToc items={[items[0]]} contentRoot={null} />)
    expect(screen.queryByRole("navigation")).toBeNull()
    first.unmount()

    render(<ArticleToc items={items} contentRoot={null} />)
    expect(screen.getByRole("navigation", { name: "本页索引" })).toBeTruthy()

    // 断点按挂载时读到的 matchMedia 决定：窄视口下重新进场就是整轨不渲染
    document.body.innerHTML = ""
    mockViewport(false)
    render(<ArticleToc items={items} contentRoot={null} />)
    expect(screen.queryByRole("navigation")).toBeNull()
  })

  it("滚动越过判定线时高亮切到对应小节", () => {
    const root = makeContent([-200, 100, 400])
    render(<ArticleToc items={items} contentRoot={root} />)

    const observer = FakeObserver.instances.at(-1)
    expect(observer?.observed).toHaveLength(3)

    act(() => observer?.trigger())
    expect(screen.getByRole("link", { name: "部署" })).toHaveAttribute(
      "aria-current",
      "location"
    )

    root.children[1].getBoundingClientRect = () => rect(10)
    act(() => observer?.trigger())
    expect(screen.getByRole("link", { name: "配置表" })).toHaveAttribute(
      "aria-current",
      "location"
    )
    expect(screen.getByRole("link", { name: "部署" })).not.toHaveAttribute(
      "aria-current"
    )
  })

  it("切到另一篇文章时高亮从第一项重新开始", () => {
    const first = makeContent([-200, 100, 400])
    const { rerender } = render(
      <ArticleToc items={items} contentRoot={first} />
    )
    const observer = FakeObserver.instances.at(-1)
    first.children[2].getBoundingClientRect = () => rect(10)
    act(() => observer?.trigger())
    expect(screen.getByRole("link", { name: "回滚" })).toHaveAttribute(
      "aria-current",
      "location"
    )

    // 新页位置式 id 与上一页同名：不重置的话 heading-3 会直接“继承”高亮
    const nextItems: TocItem[] = [
      { id: "heading-1", level: 2, text: "新页甲" },
      { id: "heading-2", level: 3, text: "新页乙" },
      { id: "heading-3", level: 2, text: "新页丙" }
    ]
    const next = makeContent([-200, 100, 400], nextItems)
    rerender(<ArticleToc items={nextItems} contentRoot={next} />)

    expect(screen.getByRole("link", { name: "新页甲" })).toHaveAttribute(
      "aria-current",
      "location"
    )
    expect(screen.getByRole("link", { name: "新页丙" })).not.toHaveAttribute(
      "aria-current"
    )
  })

  it("轨超高时只滚动轨自身，当前项保持可见", () => {
    const root = makeContent([-200, 10, 400])
    render(<ArticleToc items={items} contentRoot={root} />)
    const observer = FakeObserver.instances.at(-1)
    const nav = screen.getByRole("navigation", { name: "本页索引" })
    Object.defineProperty(nav, "clientHeight", {
      value: 40,
      configurable: true
    })
    const active = screen.getByRole("link", { name: "配置表" })
    Object.defineProperty(active, "offsetTop", {
      value: 200,
      configurable: true
    })
    Object.defineProperty(active, "offsetHeight", {
      value: 20,
      configurable: true
    })

    act(() => observer?.trigger())

    expect(nav.scrollTop).toBe(180)
  })

  it("点击目录项拦截原生跳转、不写 hash、立即高亮并滚动到目标标题", () => {
    const root = makeContent([-200, 100, 400])
    const scroller = document.createElement("div")
    scroller.style.overflowY = "auto"
    scroller.getBoundingClientRect = () => rect(48, 700)
    scroller.appendChild(root)
    document.body.appendChild(scroller)

    render(<ArticleToc items={items} contentRoot={root} />)
    const targetLink = screen.getByRole("link", { name: "配置表" })

    window.location.hash = ""
    const clickEvent = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0
    })
    let prevented = false
    act(() => {
      prevented = !targetLink.dispatchEvent(clickEvent)
    })

    // 原生跳转被 preventDefault 拦截
    expect(prevented).toBe(true)
    // URL hash 保持不变
    expect(window.location.hash).toBe("")
    // 目录立即高亮该项
    expect(targetLink).toHaveAttribute("aria-current", "location")
    // 容器产生了滚动位移，标题对齐判定线 (48 + 24 = 72)
    // heading-2 top was 100, parent top 48 + ACTIVE_LINE 24 = 72, offset = 100 - 72 = 28
    expect(scroller.scrollTop).toBe(28)
  })

  it("中键或带修饰键点击不拦截，保留浏览器新标签页打开能力", () => {
    const root = makeContent([-200, 100, 400])
    render(<ArticleToc items={items} contentRoot={root} />)
    const link = screen.getByRole("link", { name: "配置表" })

    // Cmd/Meta 点击
    const metaClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      metaKey: true
    })
    expect(!link.dispatchEvent(metaClick)).toBe(false)

    // 中键点击 (button: 1)
    const middleClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 1
    })
    expect(!link.dispatchEvent(middleClick)).toBe(false)
  })

  it("传入 getScrollInset 时点击跳转与滚动高亮都计入吸顶条高度", () => {
    const root = makeContent([-200, 120, 400])
    const scroller = document.createElement("div")
    scroller.style.overflowY = "auto"
    scroller.getBoundingClientRect = () => rect(48, 700)
    scroller.appendChild(root)
    document.body.appendChild(scroller)

    render(
      <ArticleToc items={items} contentRoot={root} getScrollInset={() => 52} />
    )
    const observer = FakeObserver.instances.at(-1)

    // 判定线 = 48 + 24 + 52 = 124；heading-2 在 120 <= 125，因此高亮应切到 heading-2
    act(() => observer?.trigger())
    expect(screen.getByRole("link", { name: "配置表" })).toHaveAttribute(
      "aria-current",
      "location"
    )

    // 点击 heading-3 (top=400)：offset = 400 - 124 = 276
    act(() => {
      screen.getByRole("link", { name: "回滚" }).click()
    })
    expect(scroller.scrollTop).toBe(276)
  })

  it("仅在传入 getScrollInset 时挂滚动监听，未传时保持阅读页零滚动监听", () => {
    const root = makeContent([-200, 10, 400])
    const scroller = document.createElement("div")
    scroller.style.overflowY = "auto"
    scroller.getBoundingClientRect = () => rect(0, 700)
    scroller.appendChild(root)
    document.body.appendChild(scroller)
    const addSpy = vi.spyOn(scroller, "addEventListener")

    const { rerender } = render(<ArticleToc items={items} contentRoot={root} />)
    expect(addSpy.mock.calls.some(([type]) => type === "scroll")).toBe(false)

    rerender(
      <ArticleToc items={items} contentRoot={root} getScrollInset={() => 52} />
    )
    expect(addSpy.mock.calls.some(([type]) => type === "scroll")).toBe(true)
  })

  it("同一正文根内编辑更新标题列表时保留当前激活项，不跳回第一项", () => {
    const root = makeContent([-200, 10, 400])
    const { rerender } = render(<ArticleToc items={items} contentRoot={root} />)
    const observer = FakeObserver.instances.at(-1)
    act(() => observer?.trigger())
    expect(screen.getByRole("link", { name: "配置表" })).toHaveAttribute(
      "aria-current",
      "location"
    )

    const updatedItems: TocItem[] = [
      items[0],
      { id: "heading-2", level: 3, text: "配置表（已修改）" },
      items[2]
    ]
    rerender(<ArticleToc items={updatedItems} contentRoot={root} />)

    expect(
      screen.getByRole("link", { name: "配置表（已修改）" })
    ).toHaveAttribute("aria-current", "location")
  })
})

/** 英文界面：导航的无障碍名走 locale，标题本身（用户内容）不动。 */
describe("阅读页右侧索引轨：英文界面", () => {
  it("导航名是英文，条目仍是原文标题", async () => {
    await i18n.changeLanguage("en")
    render(<ArticleToc items={items} contentRoot={null} />)

    const nav = screen.getByRole("navigation", { name: "On this page" })
    expect(nav).toBeInTheDocument()
    expect(within(nav).getAllByRole("link")[0]).toHaveAttribute("title", "部署")
    expect(screen.queryByRole("navigation", { name: "本页索引" })).toBeNull()
  })
})
