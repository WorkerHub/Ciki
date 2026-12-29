/**
 * MCP Streamable HTTP 入口（`POST /mcp`，无状态 JSON-RPC 2.0，规格 §3 / §6）。
 *
 * - 鉴权只认 `oauth_tokens`（`kind = 'access'`），与 `api_tokens` / `import_tokens` 物理隔离；
 * - 未带或带无效 access token → 401 + `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`；
 * - `GET /mcp` → 405（v1 无服务端推送流，不发 `Mcp-Session-Id`）；
 * - 支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`；
 * - `tools/call` 按 token family 限流（120 次 / 分钟），超限返回 MCP tool error。
 */
import type { Context } from "hono"
import { Hono } from "hono"
import { sha256Hex } from "../core/auth"
import { consumeCounter, readCounterWindow } from "../core/counters"
import { callMcpTool, listMcpTools } from "../core/mcp-tools"
import {
  MCP_RATE_LIMIT_MAX,
  MCP_RATE_LIMIT_WINDOW_SECONDS
} from "../core/oauth"
import { findActiveOAuthToken, touchOAuthToken } from "../db/queries/oauth"
import { utf8Length } from "../lib/page-input"
import { MAX_JSON_BYTES } from "../lib/sanitize"
import { getTablePrefix } from "../lib/table-prefix"
import type { HonoEnv } from "../types"
import { UNKNOWN_VERSION } from "./public"

export const mcpRoutes = new Hono<HonoEnv>()

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
] as const
const DEFAULT_PROTOCOL_VERSION = "2025-03-26"

/** 请求体大小上限：沿用页面 JSON 上限加 JSON-RPC 包装余量。 */
const MAX_MCP_REQUEST_BYTES = MAX_JSON_BYTES + 65_536

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  params?: unknown
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {})
    }
  }
}

function jsonRpcResult(id: string | number | null, result: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    result
  }
}

function unauthorizedMcp(c: Context<HonoEnv>) {
  const origin = new URL(c.req.url).origin
  c.header(
    "WWW-Authenticate",
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
  )
  c.header("Cache-Control", "no-store")
  return c.json({ error: "Unauthorized" }, 401)
}

function extractBearer(header: string | undefined): string | null {
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1] : null
}

// v1 不做服务端推送流（规格 §3）
mcpRoutes.get("/", (c) => {
  c.header("Allow", "POST")
  c.header("Cache-Control", "no-store")
  return c.json({ error: "Method not allowed" }, 405)
})

mcpRoutes.post("/", async (c) => {
  c.header("Cache-Control", "no-store")

  const bearer = extractBearer(c.req.header("authorization"))
  if (!bearer) return unauthorizedMcp(c)

  const prefix = getTablePrefix(c.env)
  const nowSec = Math.floor(Date.now() / 1000)
  const tokenHash = await sha256Hex(bearer)
  const auth = await findActiveOAuthToken(
    c.env.DB,
    prefix,
    tokenHash,
    "access",
    nowSec
  )
  if (!auth) return unauthorizedMcp(c)

  // 请求体大小检查（先粗筛 Content-Length，再验实际 UTF-8 字节数）
  const contentLength = Number(c.req.header("content-length") ?? "0")
  if (Number.isFinite(contentLength) && contentLength > MAX_MCP_REQUEST_BYTES) {
    return c.json(
      jsonRpcError(null, -32600, "Request body exceeds maximum allowed size"),
      413
    )
  }

  const rawText = await c.req.text().catch(() => null)
  if (rawText === null) {
    return c.json(
      jsonRpcError(null, -32700, "Failed to read request body"),
      400
    )
  }
  if (utf8Length(rawText) > MAX_MCP_REQUEST_BYTES) {
    return c.json(
      jsonRpcError(null, -32600, "Request body exceeds maximum allowed size"),
      413
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return c.json(jsonRpcError(null, -32700, "Parse error: invalid JSON"), 400)
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return c.json(
      jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC object"),
      400
    )
  }

  const req = parsed as JsonRpcRequest
  const hasId = req.id !== undefined
  const id: string | number | null =
    typeof req.id === "string" || typeof req.id === "number" || req.id === null
      ? req.id
      : null

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return c.json(
      jsonRpcError(
        id,
        -32600,
        "Invalid Request: missing jsonrpc 2.0 or method"
      ),
      400
    )
  }

  // 更新最近使用时间（不阻塞协议响应异常）
  await touchOAuthToken(
    c.env.DB,
    prefix,
    auth.tokenId,
    new Date().toISOString()
  ).catch(() => {})

  // 通知消息（如 notifications/initialized）：无 id，返回 202
  if (
    req.method === "notifications/initialized" ||
    (!hasId && req.method.startsWith("notifications/"))
  ) {
    return c.body(null, 202)
  }

  if (req.method === "initialize") {
    const params =
      typeof req.params === "object" && req.params !== null
        ? (req.params as Record<string, unknown>)
        : {}
    const requestedVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : ""
    const protocolVersion = (
      SUPPORTED_PROTOCOL_VERSIONS as readonly string[]
    ).includes(requestedVersion)
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION
    const appVersion = (c.env.APP_VERSION ?? "").trim() || UNKNOWN_VERSION

    return c.json(
      jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: "ciki",
          version: appVersion
        }
      })
    )
  }

  if (req.method === "ping") {
    return c.json(jsonRpcResult(id, {}))
  }

  if (req.method === "tools/list") {
    return c.json(
      jsonRpcResult(id, {
        tools: listMcpTools(auth.scope)
      })
    )
  }

  if (req.method === "tools/call") {
    const params =
      typeof req.params === "object" && req.params !== null
        ? (req.params as Record<string, unknown>)
        : null
    if (!params || typeof params.name !== "string" || !params.name.trim()) {
      return c.json(
        jsonRpcError(id, -32602, "Invalid params: 'name' is required")
      )
    }

    // 单 token 家族限流（规格 §6：每分钟 ≤ 120 次，超限返回 tool error）
    const rate = await readCounterWindow(
      c.env.DB,
      prefix,
      { action: "mcp_call", account: auth.familyId },
      MCP_RATE_LIMIT_WINDOW_SECONDS
    )
    if (rate.count >= MCP_RATE_LIMIT_MAX) {
      return c.json(
        jsonRpcResult(id, {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "RATE_LIMITED",
                message: `Rate limit exceeded (${MCP_RATE_LIMIT_MAX} calls/minute). Retry after ${rate.retryAfter} seconds.`,
                retry_after: rate.retryAfter
              })
            }
          ]
        })
      )
    }
    await consumeCounter(c.env.DB, prefix, {
      action: "mcp_call",
      account: auth.familyId,
      windowSeconds: MCP_RATE_LIMIT_WINDOW_SECONDS
    })

    const origin = new URL(c.req.url).origin
    const outcome = await callMcpTool(
      { env: c.env, prefix, origin, auth },
      params.name.trim(),
      params.arguments
    )

    return c.json(
      jsonRpcResult(id, {
        ...(outcome.isError ? { isError: true } : {}),
        content: [
          {
            type: "text",
            text: JSON.stringify(outcome.payload, null, 2)
          }
        ]
      })
    )
  }

  return c.json(jsonRpcError(id, -32601, `Method not found: ${req.method}`))
})
