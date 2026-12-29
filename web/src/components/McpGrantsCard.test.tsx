import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { McpGrantsCard } from "@/components/McpGrantsCard"
import { i18n } from "@/i18n"
import { useMcpGrantsStore } from "@/stores/mcp-grants"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    meApi: {
      ...actual.meApi,
      mcpGrants: vi.fn(),
      revokeMcpGrant: vi.fn()
    }
  }
})

const { meApi } = await import("@/lib/api")

describe("McpGrantsCard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh")
    useMcpGrantsStore.getState().reset()
    vi.mocked(meApi.mcpGrants).mockReset()
    vi.mocked(meApi.revokeMcpGrant).mockReset()
  })

  it("展示 MCP 授权列表（含已停用 Agent 标注与可复制接入地址）并在确认后调用吊销接口", async () => {
    const user = userEvent.setup()
    vi.mocked(meApi.mcpGrants)
      .mockResolvedValueOnce({
        grants: [
          {
            id: "fam-1",
            clientId: "ciki_cli_abc",
            clientName: "Gemini",
            identityUserId: 2,
            identityUsername: "doc-sync-bot",
            identityKind: "agent",
            identityActive: false,
            accessLevel: "write",
            scope: "ciki:write",
            createdAt: "2026-12-29T10:00:00.000Z",
            lastUsedAt: "2026-12-29T11:00:00.000Z"
          }
        ]
      })
      .mockResolvedValueOnce({ grants: [] })
    vi.mocked(meApi.revokeMcpGrant).mockResolvedValue({ success: true })

    render(<McpGrantsCard />)

    expect(await screen.findByText("Gemini")).toBeInTheDocument()
    expect(screen.getByText("读写")).toBeInTheDocument()
    expect(screen.getByText("Agent：doc-sync-bot")).toBeInTheDocument()
    expect(screen.getByText("已停用")).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "复制 MCP 服务器地址" })
    ).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "吊销" }))
    await user.click(screen.getByRole("button", { name: "吊销授权" }))

    await waitFor(() => {
      expect(meApi.revokeMcpGrant).toHaveBeenCalledWith("fam-1")
    })
    expect(
      await screen.findByText("还没有已授权的 MCP 客户端")
    ).toBeInTheDocument()
    expect(
      screen.getByText(/在 MCP 客户端中添加服务器地址 .*\/mcp/)
    ).toBeInTheDocument()
  })
})
