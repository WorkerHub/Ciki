import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, useSearchParams } from "react-router"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Space } from "@/lib/api"
import { SearchPage } from "@/pages/SearchPage"
import { useSpacesStore } from "@/stores/spaces"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    searchApi: { ...actual.searchApi, query: vi.fn() }
  }
})

const { searchApi } = await import("@/lib/api")

const defaultSpace: Space = {
  id: 1,
  slug: "default",
  name: "默认空间",
  description: "",
  myRole: "admin",
  isDefault: true,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z"
}

const paySpace: Space = {
  id: 2,
  slug: "pay",
  name: "支付团队",
  description: "",
  myRole: "editor",
  isDefault: false,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z"
}

function LocationMonitor() {
  const [params] = useSearchParams()
  return (
    <div data-testid="search-params">space={params.get("space") ?? "none"}</div>
  )
}

describe("搜索结果的空间标注", () => {
  beforeEach(() => {
    vi.mocked(searchApi.query).mockReset()
    useSpacesStore.setState({
      spaces: [],
      currentId: null,
      status: "ready"
    })
  })

  it("全空间搜索时每条结果显示所属空间名", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "部署",
      results: [
        {
          pageId: 1,
          title: "部署手册",
          snippet: "支付服务的部署步骤",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 2,
          spaceName: "支付团队",
          ancestors: []
        },
        {
          pageId: 2,
          title: "默认空间的部署说明",
          snippet: "站点级部署",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 1,
          spaceName: "默认空间",
          ancestors: []
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/default/search?q=部署"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const links = await screen.findAllByRole("link")
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveTextContent("支付团队")
    expect(links[1]).toHaveTextContent("默认空间")
  })

  it("旧响应缺空间名时不渲染空徽章", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "部署",
      results: [
        {
          pageId: 1,
          title: "部署手册",
          snippet: "支付服务的部署步骤",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 1,
          spaceName: "",
          ancestors: []
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/default/search?q=部署"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const link = await screen.findByRole("link")
    expect(link.textContent).not.toContain("默认空间")
  })
})

describe("搜索结果行的祖先面包屑与空片段", () => {
  beforeEach(() => {
    vi.mocked(searchApi.query).mockReset()
    useSpacesStore.setState({
      spaces: [paySpace],
      currentId: null,
      status: "ready"
    })
  })

  it("有父页时在空间徽章之后渲染根到直接父页的面包屑，且为纯文本不增加链接", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "数据域",
      results: [
        {
          pageId: 3,
          title: "5.1 数据域",
          snippet: "数据域的正文片段",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 2,
          spaceName: "支付团队",
          ancestors: [
            { id: 10, title: "10. 大数据数仓与建模面试题" },
            { id: 5, title: "5. 数据仓库主题域与数据域" }
          ]
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/pay/search?q=数据域"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const link = await screen.findByRole("link")
    expect(link).toHaveTextContent("10. 大数据数仓与建模面试题")
    expect(link).toHaveTextContent("5. 数据仓库主题域与数据域")
    // 根在前、直接父页在后
    expect(
      link.textContent?.indexOf("10. 大数据数仓与建模面试题")
    ).toBeLessThan(link.textContent?.indexOf("5. 数据仓库主题域与数据域") ?? -1)
    // 面包屑是纯文本，不新增可点链接
    expect(screen.getAllByRole("link")).toHaveLength(1)
  })

  it("顶层页（空祖先）不渲染面包屑", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "部署",
      results: [
        {
          pageId: 1,
          title: "部署手册",
          snippet: "部署步骤",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 1,
          spaceName: "默认空间",
          ancestors: []
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/pay/search?q=部署"]}>
        <SearchPage />
      </MemoryRouter>
    )

    await screen.findByRole("link")
    expect(document.querySelector("[data-slot='breadcrumb-list']")).toBeNull()
  })

  it("响应缺 ancestors 字段时降级为不渲染面包屑、页面不崩", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "部署",
      results: [
        {
          pageId: 1,
          title: "部署手册",
          snippet: "部署步骤",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 1,
          spaceName: "默认空间"
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/pay/search?q=部署"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const link = await screen.findByRole("link")
    expect(link).toHaveTextContent("部署手册")
    expect(document.querySelector("[data-slot='breadcrumb-list']")).toBeNull()
  })

  it("空片段不渲染预览行", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "数据域",
      results: [
        {
          pageId: 3,
          title: "5.1 数据域",
          snippet: "",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 2,
          spaceName: "支付团队",
          ancestors: [{ id: 5, title: "5. 数据仓库主题域与数据域" }]
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/pay/search?q=数据域"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const link = await screen.findByRole("link")
    expect(link.querySelector("p")).toBeNull()
    // 标题仍照常渲染一行，预览行被整行移除
    expect(link).toHaveTextContent("5.1 数据域")
  })

  it("非空片段照旧渲染预览行", async () => {
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "数据域",
      results: [
        {
          pageId: 3,
          title: "5.1 数据域",
          snippet: "谈谈你对主题域和数据域的理解",
          updatedAt: "2026-11-08T00:00:00.000Z",
          spaceId: 2,
          spaceName: "支付团队",
          ancestors: [{ id: 5, title: "5. 数据仓库主题域与数据域" }]
        }
      ]
    })
    render(
      <MemoryRouter initialEntries={["/s/pay/search?q=数据域"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const link = await screen.findByRole("link")
    expect(link.querySelector("p")).toHaveTextContent(
      "谈谈你对主题域和数据域的理解"
    )
  })
})

describe("搜索页空间过滤下拉与 URL 参数联动", () => {
  beforeEach(() => {
    vi.mocked(searchApi.query).mockReset()
    vi.mocked(searchApi.query).mockResolvedValue({
      query: "部署",
      results: []
    })
    useSpacesStore.setState({
      spaces: [defaultSpace, paySpace],
      currentId: 1,
      status: "ready"
    })
  })

  it("默认全部空间：URL 无 space 时默认全部空间，不按路由 slug 预选", async () => {
    render(
      <MemoryRouter initialEntries={["/s/pay/search?q=部署"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const trigger = await screen.findByRole("combobox")
    expect(trigger).toHaveTextContent("全部空间")
    expect(searchApi.query).toHaveBeenCalledWith("部署", 20, undefined)
  })

  it("URL 带合法 space 参数时选中对应空间并传 spaceId 查询", async () => {
    render(
      <MemoryRouter initialEntries={["/s/default/search?q=部署&space=2"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const trigger = await screen.findByRole("combobox")
    expect(trigger).toHaveTextContent("支付团队")
    expect(searchApi.query).toHaveBeenCalledWith("部署", 20, 2)
  })

  it("URL 里的 space 不在可见空间列表中时回退到全部空间处理并展示全部空间", async () => {
    render(
      <MemoryRouter initialEntries={["/s/default/search?q=部署&space=999"]}>
        <SearchPage />
      </MemoryRouter>
    )

    const trigger = await screen.findByRole("combobox")
    expect(trigger).toHaveTextContent("全部空间")
    expect(searchApi.query).toHaveBeenCalledWith("部署", 20, undefined)
  })

  it("下拉切换空间更新 URL 并以对应 spaceId 重新查询，切回全部空间清除 URL space 参数", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={["/s/default/search?q=部署"]}>
        <SearchPage />
        <LocationMonitor />
      </MemoryRouter>
    )

    expect(searchApi.query).toHaveBeenCalledWith("部署", 20, undefined)
    expect(screen.getByTestId("search-params")).toHaveTextContent("space=none")

    // 切换到「支付团队」
    const trigger = screen.getByRole("combobox")
    await user.click(trigger)
    const payOption = await screen.findByRole("option", { name: "支付团队" })
    await user.click(payOption)

    expect(searchApi.query).toHaveBeenLastCalledWith("部署", 20, 2)
    expect(screen.getByTestId("search-params")).toHaveTextContent("space=2")
    expect(trigger).toHaveTextContent("支付团队")

    // 切回「全部空间」
    await user.click(trigger)
    const allOption = await screen.findByRole("option", { name: "全部空间" })
    await user.click(allOption)

    expect(searchApi.query).toHaveBeenLastCalledWith("部署", 20, undefined)
    expect(screen.getByTestId("search-params")).toHaveTextContent("space=none")
    expect(trigger).toHaveTextContent("全部空间")
  })

  it("无 query 时不触发 searchApi.query 但空间下拉正常渲染", async () => {
    render(
      <MemoryRouter initialEntries={["/s/default/search"]}>
        <SearchPage />
      </MemoryRouter>
    )

    expect(searchApi.query).not.toHaveBeenCalled()
    expect(screen.getByRole("combobox")).toHaveTextContent("全部空间")
  })
})
