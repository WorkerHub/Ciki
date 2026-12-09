import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ReadStickyBar } from "@/components/ReadStickyBar"
import { i18n } from "@/i18n"

function createScroller({
  clientHeight = 600,
  scrollHeight = 2400,
  scrollTop = 0
}: {
  clientHeight?: number
  scrollHeight?: number
  scrollTop?: number
} = {}) {
  const scroller = document.createElement("div")
  scroller.style.overflowY = "auto"
  let currentScrollTop = scrollTop

  Object.defineProperty(scroller, "clientHeight", {
    value: clientHeight,
    writable: true,
    configurable: true
  })
  Object.defineProperty(scroller, "scrollHeight", {
    value: scrollHeight,
    writable: true,
    configurable: true
  })
  Object.defineProperty(scroller, "scrollTop", {
    get() {
      return currentScrollTop
    },
    set(value: number) {
      currentScrollTop = value
    },
    configurable: true
  })

  return scroller
}

async function scrollTo(scroller: HTMLElement, top: number) {
  scroller.scrollTop = top
  await act(async () => {
    scroller.dispatchEvent(new Event("scroll"))
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => resolve())
    })
  })
}

describe("ReadStickyBar 读态上滑冻结菜单栏", () => {
  let scroller: HTMLElement
  let content: HTMLElement

  beforeEach(async () => {
    await i18n.changeLanguage("zh")
  })

  afterEach(() => {
    if (scroller?.parentNode) {
      scroller.parentNode.removeChild(scroller)
    }
  })

  it("短文（不可滚动）即使触发滚动事件也永不出现", async () => {
    scroller = createScroller({ clientHeight: 600, scrollHeight: 500 })
    content = document.createElement("div")
    scroller.appendChild(content)
    document.body.appendChild(scroller)

    render(
      <MemoryRouter>
        <ReadStickyBar
          title="短文标题"
          pageId={1}
          canWrite
          onRefresh={() => {}}
          contentRoot={content}
        />
      </MemoryRouter>
    )

    await scrollTo(scroller, 100)
    expect(screen.queryByRole("region", { name: "页内快捷栏" })).toBeNull()
  })

  it("向下滚动不出现；越过阈值后上滑立即出现，再下滑或回顶收起", async () => {
    scroller = createScroller({ clientHeight: 600, scrollHeight: 2400 })
    content = document.createElement("div")
    scroller.appendChild(content)
    document.body.appendChild(scroller)

    render(
      <MemoryRouter>
        <ReadStickyBar
          title="超长技术文档标题用于测试截断表现"
          pageId={7}
          canWrite
          onRefresh={() => {}}
          contentRoot={content}
        />
      </MemoryRouter>
    )

    // 向下滚动到中部：不应出现
    await scrollTo(scroller, 800)
    expect(screen.queryByRole("region", { name: "页内快捷栏" })).toBeNull()

    // 累计上滑超过阈值（分小步上滑同样能触发）：立即出现
    await scrollTo(scroller, 797)
    await scrollTo(scroller, 794)
    await scrollTo(scroller, 791)

    const region = await screen.findByRole("region", { name: "页内快捷栏" })
    const titleNode = within(region).getByText(
      "超长技术文档标题用于测试截断表现"
    )
    expect(titleNode).toHaveClass("truncate")
    const editLink = within(region).getByRole("link", { name: "编辑" })
    expect(editLink).toHaveAttribute("href", "/p/7/edit")
    // 刷新按钮随栏一起出现
    expect(
      within(region).getByRole("button", { name: "刷新" })
    ).toBeInTheDocument()
    expect(within(region).getAllByRole("button")).toHaveLength(1)

    // 再次向下滚动：收起
    await scrollTo(scroller, 810)
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "页内快捷栏" })).toBeNull()
    })

    // 重新上滑出现后，滚回页首区域：收起
    await scrollTo(scroller, 780)
    await screen.findByRole("region", { name: "页内快捷栏" })

    await scrollTo(scroller, 60)
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "页内快捷栏" })).toBeNull()
    })
  })

  it("依据原页首 header 几何位置判定进出，点击「编辑」触发回调", async () => {
    scroller = createScroller({ clientHeight: 600, scrollHeight: 2400 })
    const header = document.createElement("header")
    content = document.createElement("div")
    scroller.appendChild(header)
    scroller.appendChild(content)
    document.body.appendChild(scroller)

    let headerBottom = 140
    scroller.getBoundingClientRect = () =>
      ({ top: 48, bottom: 648, height: 600 }) as DOMRect
    header.getBoundingClientRect = () =>
      ({
        top: headerBottom - 100,
        bottom: headerBottom,
        height: 100
      }) as DOMRect

    const onEditClick = vi.fn()
    render(
      <MemoryRouter>
        <ReadStickyBar
          title="测试文档"
          pageId={12}
          canWrite
          onEditClick={onEditClick}
          onRefresh={() => {}}
          contentRoot={content}
          headerElement={header}
        />
      </MemoryRouter>
    )

    // header 还在视口内时即使上滑也不重复出现
    await scrollTo(scroller, 50)
    await scrollTo(scroller, 30)
    expect(screen.queryByRole("region", { name: "页内快捷栏" })).toBeNull()

    // header 滚出视口上方后，继续向下滚动仍不出现
    headerBottom = 20
    await scrollTo(scroller, 500)
    expect(screen.queryByRole("region", { name: "页内快捷栏" })).toBeNull()

    // 在中部向上滑动：出现，点击「编辑」触发回调
    headerBottom = 30
    await scrollTo(scroller, 460)
    const region = await screen.findByRole("region", { name: "页内快捷栏" })
    await userEvent.click(within(region).getByRole("link", { name: "编辑" }))
    expect(onEditClick).toHaveBeenCalledTimes(1)
  })

  it("刷新按钮在「编辑」左侧，点击走 onRefresh，进行中禁用防重复", async () => {
    scroller = createScroller({ clientHeight: 600, scrollHeight: 2400 })
    content = document.createElement("div")
    scroller.appendChild(content)
    document.body.appendChild(scroller)

    const onRefresh = vi.fn()
    const { rerender } = render(
      <MemoryRouter>
        <ReadStickyBar
          title="长文档"
          pageId={9}
          canWrite
          onRefresh={onRefresh}
          contentRoot={content}
        />
      </MemoryRouter>
    )

    await scrollTo(scroller, 500)
    await scrollTo(scroller, 460)

    const region = await screen.findByRole("region", { name: "页内快捷栏" })
    const refreshButton = within(region).getByRole("button", { name: "刷新" })
    const editLink = within(region).getByRole("link", { name: "编辑" })
    const titleNode = within(region).getByText("长文档")

    // 从左到右：标题 → 刷新 → 编辑
    expect(
      titleNode.compareDocumentPosition(refreshButton) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      refreshButton.compareDocumentPosition(editLink) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    await userEvent.click(refreshButton)
    expect(onRefresh).toHaveBeenCalledTimes(1)

    rerender(
      <MemoryRouter>
        <ReadStickyBar
          title="长文档"
          pageId={9}
          canWrite
          onRefresh={onRefresh}
          refreshing
          contentRoot={content}
        />
      </MemoryRouter>
    )

    const busyButton = within(
      screen.getByRole("region", { name: "页内快捷栏" })
    ).getByRole("button", { name: "刷新" })
    expect(busyButton).toBeDisabled()
    expect(busyButton).toHaveAttribute("aria-busy", "true")
    expect(busyButton.querySelector("svg")).toHaveClass("animate-spin")
  })

  it("只读成员不展示「编辑」按钮，但仍可刷新", async () => {
    scroller = createScroller({ clientHeight: 600, scrollHeight: 2400 })
    content = document.createElement("div")
    scroller.appendChild(content)
    document.body.appendChild(scroller)

    render(
      <MemoryRouter>
        <ReadStickyBar
          title="只读页面标题"
          pageId={3}
          canWrite={false}
          onRefresh={() => {}}
          contentRoot={content}
        />
      </MemoryRouter>
    )

    await scrollTo(scroller, 500)
    await scrollTo(scroller, 450)

    const region = await screen.findByRole("region", { name: "页内快捷栏" })
    expect(within(region).getByText("只读页面标题")).toBeInTheDocument()
    expect(within(region).queryByRole("link", { name: "编辑" })).toBeNull()
    expect(
      within(region).getByRole("button", { name: "刷新" })
    ).toBeInTheDocument()
  })
})
