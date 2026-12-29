import { create } from "zustand"
import {
  ApiError,
  describeApiError,
  type McpGrantSummary,
  meApi
} from "@/lib/api"

interface McpGrantsState {
  grants: McpGrantSummary[] | null
  loadingError: string
  busy: boolean
  load: () => Promise<void>
  revoke: (id: string) => Promise<"revoked" | "missing">
  reset: () => void
}

/**
 * MCP 授权共享 store：同时服务设置页「MCP 授权」卡与「我的 Agent 账号」展开面板，
 * 两处复用同一套拉取与吊销逻辑，任一入口吊销或停用/删除 Agent 后双方立即同步，
 * 避免状态不一致。
 */
export const useMcpGrantsStore = create<McpGrantsState>((set, get) => ({
  grants: null,
  loadingError: "",
  busy: false,

  load: async () => {
    set({ loadingError: "" })
    try {
      const res = await meApi.mcpGrants()
      set({ grants: res.grants, loadingError: "" })
    } catch (loadError) {
      set({ grants: null, loadingError: describeApiError(loadError) })
    }
  },

  revoke: async (id: string) => {
    set({ busy: true })
    try {
      await meApi.revokeMcpGrant(id)
      await get().load()
      return "revoked"
    } catch (revokeFailure) {
      if (revokeFailure instanceof ApiError && revokeFailure.status === 404) {
        await get().load()
        return "missing"
      }
      throw revokeFailure
    } finally {
      set({ busy: false })
    }
  },

  reset: () => set({ grants: null, loadingError: "", busy: false })
}))
