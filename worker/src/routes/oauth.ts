/**
 * OAuth 2.1 + DCR + Well-Known 端点（规格 §3 / §4 / §9）。
 *
 * - `/.well-known/oauth-protected-resource`（RFC 9728）
 * - `/.well-known/oauth-authorization-server`（RFC 8414）
 * - `POST /oauth/register`（RFC 7591 DCR，同 IP 限流 + 30 天未授权客户端惰性清理）
 * - `GET/POST /oauth/authorize`（强制 PKCE S256、防开放重定向、登录回跳、consent 授权页）
 * - `POST /oauth/token`（authorization_code + refresh_token 轮换与重放全家族吊销）
 * - `POST /oauth/revoke`（RFC 7009，吊销 refresh 连带家族 access）
 */
import type { Context } from "hono"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { randomToken, sha256Hex } from "../core/auth"
import { consumeCounter } from "../core/counters"
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  buildAuthorizationServerMetadata,
  buildOAuthRedirectUrl,
  buildProtectedResourceMetadata,
  canonicalScope,
  clampGrantedScope,
  DCR_RATE_LIMIT_MAX,
  DCR_RATE_LIMIT_WINDOW_SECONDS,
  escapeHtml,
  isValidCodeChallenge,
  OAUTH_AUTH_METHODS,
  OAUTH_AUTHORIZE_GET_RATE_LIMIT_MAX,
  OAUTH_AUTHORIZE_POST_RATE_LIMIT_MAX,
  OAUTH_AUTHORIZE_RATE_LIMIT_WINDOW_SECONDS,
  OAUTH_GRANT_TYPES,
  OAUTH_RESPONSE_TYPES,
  OAUTH_SCOPE_READ,
  OAUTH_SCOPE_WRITE,
  OAUTH_TOKEN_RATE_LIMIT_MAX,
  OAUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS,
  parseBasicAuth,
  parseOAuthScopes,
  parseStoredGrantTypes,
  parseStoredRedirectUris,
  REFRESH_TOKEN_TTL_SECONDS,
  scopeIncludesWrite,
  signConsentCsrf,
  UNUSED_CLIENT_MAX_AGE_MS,
  validateRedirectUri,
  verifyClientCredentials,
  verifyConsentCsrf,
  verifyPkceS256
} from "../core/oauth"
import { findSession, SESSION_COOKIE } from "../core/session"
import {
  consumeOAuthAuthCode,
  findActiveOAuthToken,
  findOAuthClient,
  findOAuthTokenByHash,
  insertOAuthAccessToken,
  insertOAuthAuthCode,
  insertOAuthClient,
  insertOAuthTokenPair,
  type OAuthAuthMethod,
  type OAuthClientRow,
  pruneExpiredOAuthAuthCodes,
  pruneUnusedOAuthClients,
  revokeOAuthTokenById,
  revokeOAuthTokenFamily
} from "../db/queries/oauth"
import { listAllSpaces, listSpacesForUser } from "../db/queries/spaces"
import {
  findAgentByOwner,
  findUserById,
  listAgentsByOwner
} from "../db/queries/users"
import { readJsonBody } from "../lib/http"
import { getTablePrefix } from "../lib/table-prefix"
import type { HonoEnv } from "../types"

export const wellKnownRoutes = new Hono<HonoEnv>()
export const oauthRoutes = new Hono<HonoEnv>()

const MAX_CLIENT_NAME_LENGTH = 100
const MAX_REDIRECT_URIS = 20

const CONSENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

/**
 * 仅信任 Cloudflare 边缘注入的 `cf-connecting-ip`；绝不信任可由客户端伪造的
 * `x-forwarded-for`，无边缘头（本地开发/单测）时统一落到 `"unknown"`。
 */
function clientIp(c: Context<HonoEnv>): string {
  const cfIp = c.req.header("cf-connecting-ip")?.trim()
  return cfIp || "unknown"
}

/** 原子限流：先自增再判定，消除并发「先读后写」超限窗口。 */
async function checkAtomicRateLimit(
  db: D1Database,
  prefix: string,
  options: {
    action: string
    ip?: string
    account?: string
    windowSeconds: number
    max: number
  }
): Promise<{ limited: false } | { limited: true; retryAfter: number }> {
  const state = await consumeCounter(db, prefix, {
    action: options.action,
    ip: options.ip,
    account: options.account,
    windowSeconds: options.windowSeconds
  })
  if (state.count > options.max) {
    const nowSec = Math.floor(Date.now() / 1000)
    return {
      limited: true,
      retryAfter: Math.max(
        1,
        state.windowStart + options.windowSeconds - nowSec
      )
    }
  }
  return { limited: false }
}

function oauthJson(
  c: Context<HonoEnv>,
  body: Record<string, unknown>,
  status: 200 | 201 | 400 | 401 | 429 | 500 = 200
) {
  c.header("Cache-Control", "no-store")
  c.header("Pragma", "no-cache")
  return c.json(body, status)
}

function renderHtml(
  c: Context<HonoEnv>,
  html: string,
  status: 200 | 400 | 401 | 403 | 429 = 200
) {
  return c.newResponse(html, status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Content-Security-Policy": CONSENT_CSP
  })
}

function renderErrorPage(
  c: Context<HonoEnv>,
  title: string,
  message: string,
  status: 400 | 401 | 403 | 429 = 400
) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)} · Ciki</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { max-width: 460px; width: 100%; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; box-shadow: 0 2px 10px rgba(15,23,42,.04); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #475569; margin: 0; line-height: 1.6; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`
  return renderHtml(c, html, status)
}

/**
 * 表单提交后的外部跳转中间页（P0 修复）：
 * Chrome 对 `<form>` 提交触发的 302 重定向链全程检查 CSP `form-action`（包括
 * Google/Gemini 侧二次跳转后的最终落点）。改为返回 200 中间页并通过
 * `<meta http-equiv="refresh">` 跳转（非表单提交，不受 `form-action` 限制、无需放行
 * inline script，同时提供手动「继续」兜底链接）。
 */
function renderMetaRedirectPage(
  c: Context<HonoEnv>,
  targetUrl: string,
  options: { title: string; message: string; buttonLabel: string }
) {
  const safeUrl = escapeHtml(targetUrl)
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="0; url=${safeUrl}" />
  <title>${escapeHtml(options.title)} · Ciki</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { max-width: 460px; width: 100%; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; box-shadow: 0 2px 10px rgba(15,23,42,.04); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #475569; margin: 0 0 18px; line-height: 1.6; }
    a.btn { display: inline-block; background: #0f172a; color: #fff; text-decoration: none; border-radius: 8px; padding: 10px 18px; font-size: 14px; font-weight: 600; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(options.title)}</h1>
    <p>${escapeHtml(options.message)}</p>
    <a class="btn" href="${safeUrl}">${escapeHtml(options.buttonLabel)}</a>
  </main>
</body>
</html>`
  return renderHtml(c, html, 200)
}

/** 读取 application/x-www-form-urlencoded 或 application/json 请求体。 */
async function readOAuthParams(
  c: Context<HonoEnv>
): Promise<Record<string, string> | null> {
  const contentType = (c.req.header("content-type") ?? "").toLowerCase()
  if (contentType.includes("application/json")) {
    const body = await readJsonBody<Record<string, unknown>>(c)
    if (!body || typeof body !== "object" || Array.isArray(body)) return null
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(body)) {
      if (typeof v === "string") out[k] = v
    }
    return out
  }
  const text = await c.req.text().catch(() => null)
  if (text === null) return null
  const params = new URLSearchParams(text)
  const out: Record<string, string> = {}
  for (const [k, v] of params.entries()) {
    out[k] = v
  }
  return out
}

// ── Well-Known 元数据（规格 §3.1）─────────────────────────────────────────────

wellKnownRoutes.get("/oauth-protected-resource", (c) => {
  const origin = new URL(c.req.url).origin
  c.header("Cache-Control", "no-store")
  return c.json(buildProtectedResourceMetadata(origin))
})

// RFC 9728 路径后缀形态兼容（部分客户端请求 `/.well-known/oauth-protected-resource/mcp`）
wellKnownRoutes.get("/oauth-protected-resource/mcp", (c) => {
  const origin = new URL(c.req.url).origin
  c.header("Cache-Control", "no-store")
  return c.json(buildProtectedResourceMetadata(origin))
})

wellKnownRoutes.get("/oauth-authorization-server", (c) => {
  const origin = new URL(c.req.url).origin
  c.header("Cache-Control", "no-store")
  return c.json(buildAuthorizationServerMetadata(origin))
})

// ── OAuth 中间件：统一 no-store ──────────────────────────────────────────────

oauthRoutes.use("*", async (c, next) => {
  await next()
  if (!c.res.headers.has("cache-control")) {
    c.res.headers.set("cache-control", "no-store")
  }
})

// ── POST /oauth/register（RFC 7591 DCR，规格 §4.1）────────────────────────────

oauthRoutes.post("/register", async (c) => {
  const prefix = getTablePrefix(c.env)
  const ip = clientIp(c)
  const rate = await checkAtomicRateLimit(c.env.DB, prefix, {
    action: "oauth_dcr",
    ip,
    windowSeconds: DCR_RATE_LIMIT_WINDOW_SECONDS,
    max: DCR_RATE_LIMIT_MAX
  })
  if (rate.limited) {
    c.header("Retry-After", String(rate.retryAfter))
    return oauthJson(
      c,
      {
        error: "too_many_requests",
        error_description:
          "Too many client registration requests; try again later."
      },
      429
    )
  }

  const body = await readJsonBody<Record<string, unknown>>(c)
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthJson(
      c,
      {
        error: "invalid_client_metadata",
        error_description: "Request body must be a JSON object."
      },
      400
    )
  }

  // redirect_uris 必填且逐条强校验
  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
    return oauthJson(
      c,
      {
        error: "invalid_redirect_uri",
        error_description:
          "redirect_uris must be a non-empty array of valid URIs."
      },
      400
    )
  }
  if (body.redirect_uris.length > MAX_REDIRECT_URIS) {
    return oauthJson(
      c,
      {
        error: "invalid_redirect_uri",
        error_description: `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed.`
      },
      400
    )
  }
  const redirectUris: string[] = []
  for (const rawUri of body.redirect_uris) {
    const valid = validateRedirectUri(rawUri)
    if (!valid) {
      return oauthJson(
        c,
        {
          error: "invalid_redirect_uri",
          error_description:
            "redirect_uri must be https (or http loopback), with no wildcards, fragments, or userinfo."
        },
        400
      )
    }
    if (!redirectUris.includes(valid)) redirectUris.push(valid)
  }

  // client_name
  let clientName = "MCP Client"
  if (body.client_name !== undefined) {
    if (typeof body.client_name !== "string") {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "client_name must be a string."
        },
        400
      )
    }
    const trimmed = body.client_name.trim()
    if (trimmed) {
      clientName = Array.from(trimmed).slice(0, MAX_CLIENT_NAME_LENGTH).join("")
    }
  }

  // grant_types
  let grantTypes: string[] = [...OAUTH_GRANT_TYPES]
  if (body.grant_types !== undefined) {
    if (!Array.isArray(body.grant_types) || body.grant_types.length === 0) {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "grant_types must be a non-empty array."
        },
        400
      )
    }
    const validGrants: string[] = []
    for (const g of body.grant_types) {
      if (
        typeof g !== "string" ||
        !(OAUTH_GRANT_TYPES as readonly string[]).includes(g)
      ) {
        return oauthJson(
          c,
          {
            error: "invalid_client_metadata",
            error_description: `Unsupported grant_type: ${String(g)}`
          },
          400
        )
      }
      if (!validGrants.includes(g)) validGrants.push(g)
    }
    if (!validGrants.includes("authorization_code")) {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "grant_types must include authorization_code."
        },
        400
      )
    }
    grantTypes = validGrants
  }

  // response_types
  let responseTypes: string[] = [...OAUTH_RESPONSE_TYPES]
  if (body.response_types !== undefined) {
    if (
      !Array.isArray(body.response_types) ||
      body.response_types.length === 0 ||
      !body.response_types.every(
        (r) =>
          typeof r === "string" &&
          (OAUTH_RESPONSE_TYPES as readonly string[]).includes(r)
      )
    ) {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "response_types must only contain 'code'."
        },
        400
      )
    }
    responseTypes = ["code"]
  }

  // token_endpoint_auth_method
  let authMethod: OAuthAuthMethod = "none"
  if (body.token_endpoint_auth_method !== undefined) {
    if (
      typeof body.token_endpoint_auth_method !== "string" ||
      !(OAUTH_AUTH_METHODS as readonly string[]).includes(
        body.token_endpoint_auth_method
      )
    ) {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "Unsupported token_endpoint_auth_method."
        },
        400
      )
    }
    authMethod = body.token_endpoint_auth_method as OAuthAuthMethod
  }

  // scope
  let registeredScope = `${OAUTH_SCOPE_READ} ${OAUTH_SCOPE_WRITE}`
  if (body.scope !== undefined) {
    if (typeof body.scope !== "string") {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "scope must be a space-delimited string."
        },
        400
      )
    }
    const parsedScopes = parseOAuthScopes(body.scope)
    if (parsedScopes === null) {
      return oauthJson(
        c,
        {
          error: "invalid_client_metadata",
          error_description: "Unsupported scope requested."
        },
        400
      )
    }
    if (parsedScopes.length > 0) {
      registeredScope = parsedScopes.join(" ")
    }
  }

  const clientId = `ciki_cli_${randomToken(24)}`
  const clientSecret =
    authMethod === "none" ? null : `ciki_sec_${randomToken(32)}`
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null
  const now = new Date()
  const issuedAtSec = Math.floor(now.getTime() / 1000)

  await insertOAuthClient(c.env.DB, prefix, {
    client_id: clientId,
    client_secret_hash: clientSecretHash,
    client_name: clientName,
    redirect_uris: JSON.stringify(redirectUris),
    grant_types: JSON.stringify(grantTypes),
    response_types: JSON.stringify(responseTypes),
    token_endpoint_auth_method: authMethod,
    scope: registeredScope,
    created_at: now.toISOString()
  })

  // 惰性清理超过 30 天且从未被授权过的客户端记录（规格 §4.1）
  const cutoffIso = new Date(
    now.getTime() - UNUSED_CLIENT_MAX_AGE_MS
  ).toISOString()
  await pruneUnusedOAuthClients(c.env.DB, prefix, cutoffIso).catch(() => {})

  return oauthJson(
    c,
    {
      client_id: clientId,
      client_id_issued_at: issuedAtSec,
      ...(clientSecret
        ? { client_secret: clientSecret, client_secret_expires_at: 0 }
        : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      scope: registeredScope
    },
    201
  )
})

// ── GET / POST /oauth/authorize（规格 §4.2）──────────────────────────────────

interface ValidatedAuthorizeRequest {
  client: OAuthClientRow
  redirectUri: string
  responseType: "code"
  requestedScope: string
  requestedAllowsWrite: boolean
  state: string
  codeChallenge: string
  codeChallengeMethod: "S256"
  resource: string | null
}

type AuthorizeValidation =
  | { ok: true; value: ValidatedAuthorizeRequest }
  | { ok: false; kind: "page"; title: string; message: string }
  | { ok: false; kind: "redirect"; location: string }

async function validateAuthorizeParams(
  c: Context<HonoEnv>,
  params: {
    clientId: string
    redirectUri: string
    responseType: string
    scope: string
    state: string
    codeChallenge: string
    codeChallengeMethod: string
    resource: string
  }
): Promise<AuthorizeValidation> {
  const prefix = getTablePrefix(c.env)
  const origin = new URL(c.req.url).origin

  // 第 1 步：校验 client_id 与 redirect_uri——任一不可信时绝不重定向（防开放重定向）
  if (!params.clientId) {
    return {
      ok: false,
      kind: "page",
      title: "无效的授权请求",
      message: "缺少 client_id 参数。"
    }
  }
  const client = await findOAuthClient(c.env.DB, prefix, params.clientId)
  if (!client) {
    return {
      ok: false,
      kind: "page",
      title: "未知的客户端",
      message: "未找到对应的 OAuth 客户端，请重新注册客户端后发起授权。"
    }
  }
  const allowedUris = parseStoredRedirectUris(client.redirect_uris)
  if (!params.redirectUri || !allowedUris.includes(params.redirectUri)) {
    return {
      ok: false,
      kind: "page",
      title: "回调地址不匹配",
      message: "redirect_uri 未在该客户端注册白名单内，已拒绝重定向。"
    }
  }

  // 至此 redirect_uri 可信，后续参数错误按 OAuth 格式带 error/state 重定向
  const failRedirect = (error: string, description: string) => ({
    ok: false as const,
    kind: "redirect" as const,
    location: buildOAuthRedirectUrl(params.redirectUri, {
      error,
      error_description: description,
      state: params.state
    })
  })

  if (params.responseType !== "code") {
    return failRedirect(
      "unsupported_response_type",
      "Only response_type=code is supported."
    )
  }

  if (params.codeChallengeMethod !== "S256") {
    return failRedirect(
      "invalid_request",
      "PKCE code_challenge_method=S256 is required."
    )
  }

  if (!isValidCodeChallenge(params.codeChallenge)) {
    return failRedirect(
      "invalid_request",
      "Valid PKCE code_challenge is required."
    )
  }

  const resource = params.resource.trim()
  if (resource && resource !== `${origin}/mcp`) {
    return failRedirect("invalid_target", `resource must equal ${origin}/mcp.`)
  }

  // 解析 scope：未传时沿用客户端注册范围；传了则不得超出支持集合与客户端注册范围
  const clientAllowed = parseOAuthScopes(client.scope) ?? [
    OAUTH_SCOPE_READ,
    OAUTH_SCOPE_WRITE
  ]
  const rawScope = params.scope.trim() || clientAllowed.join(" ")
  const parsedScope = parseOAuthScopes(rawScope)
  if (parsedScope === null || parsedScope.length === 0) {
    return failRedirect(
      "invalid_scope",
      "Requested scope is unsupported. Allowed: ciki:read, ciki:write."
    )
  }
  for (const s of parsedScope) {
    if (!clientAllowed.includes(s)) {
      return failRedirect(
        "invalid_scope",
        `Scope '${s}' is not registered for this client.`
      )
    }
  }
  const requestedAllowsWrite = parsedScope.includes(OAUTH_SCOPE_WRITE)

  return {
    ok: true,
    value: {
      client,
      redirectUri: params.redirectUri,
      responseType: "code",
      requestedScope: parsedScope.join(" "),
      requestedAllowsWrite,
      state: params.state,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: "S256",
      resource: resource || null
    }
  }
}

function csrfPayloadFor(
  sessionId: string,
  req: ValidatedAuthorizeRequest
): string {
  return JSON.stringify([
    sessionId,
    req.client.client_id,
    req.redirectUri,
    req.codeChallenge,
    req.requestedScope,
    req.state,
    req.resource ?? ""
  ])
}

interface IdentityOption {
  id: number
  username: string
  kind: "human" | "agent"
  spaces: string[]
}

async function loadIdentityOptions(
  db: D1Database,
  prefix: string,
  ownerId: number
): Promise<IdentityOption[]> {
  const owner = await findUserById(db, prefix, ownerId)
  if (!owner || !owner.is_active || owner.approval_status !== "approved") {
    return []
  }
  const agents = (await listAgentsByOwner(db, prefix, ownerId)).filter(
    (a) => a.is_active === 1 && a.approval_status === "approved"
  )

  const options: IdentityOption[] = []

  // Agent 排在前面，且默认选中第一个启用中的 agent（无 agent 时默认本人，规格 §4.2）
  for (const agent of agents) {
    const spaces = await listSpacesForUser(db, prefix, agent.id)
    options.push({
      id: agent.id,
      username: agent.username,
      kind: "agent",
      spaces: spaces.map((s) => `${s.name} (${s.role})`)
    })
  }

  const ownerSpaces =
    owner.role === "admin"
      ? (await listAllSpaces(db, prefix)).map((s) => `${s.name} (admin)`)
      : (await listSpacesForUser(db, prefix, owner.id)).map(
          (s) => `${s.name} (${s.role})`
        )
  options.push({
    id: owner.id,
    username: owner.username,
    kind: "human",
    spaces: ownerSpaces
  })

  return options
}

function renderConsentPage(
  req: ValidatedAuthorizeRequest,
  identities: IdentityOption[],
  csrfToken: string
): string {
  const defaultIdentityId = identities[0]?.id ?? 0

  const identityCards = identities
    .map((id) => {
      const checked = id.id === defaultIdentityId ? " checked" : ""
      const badge =
        id.kind === "agent"
          ? '<span class="badge badge-agent">Agent 账户</span>'
          : '<span class="badge badge-human">本人账户</span>'
      const spacesHtml =
        id.spaces.length > 0
          ? `<div class="spaces">可访问空间：${id.spaces
              .map((s) => `<span class="space-pill">${escapeHtml(s)}</span>`)
              .join(" ")}</div>`
          : '<div class="spaces empty">当前未加入任何空间（授权后 MCP 将不可见任何页面）</div>'
      return `<label class="option-card">
        <div class="option-head">
          <input type="radio" name="identity_user_id" value="${id.id}"${checked} required />
          <span class="option-name">${escapeHtml(id.username)}</span>
          ${badge}
        </div>
        ${spacesHtml}
      </label>`
    })
    .join("\n")

  const scopeSection = req.requestedAllowsWrite
    ? `<label class="scope-row">
        <input type="radio" name="granted_scope" value="${OAUTH_SCOPE_WRITE}" checked />
        <div>
          <div class="scope-title">读写权限（<code>ciki:write</code>）</div>
          <div class="scope-desc">允许读取、搜索、新建/编辑/追加/移动/软删页面及发表评论</div>
        </div>
      </label>
      <label class="scope-row">
        <input type="radio" name="granted_scope" value="${OAUTH_SCOPE_READ}" />
        <div>
          <div class="scope-title">仅只读权限（<code>ciki:read</code>）</div>
          <div class="scope-desc">仅允许浏览空间、页面树、搜索、读取页面与查看评论</div>
        </div>
      </label>`
    : `<input type="hidden" name="granted_scope" value="${OAUTH_SCOPE_READ}" />
      <div class="scope-row scope-readonly">
        <div>
          <div class="scope-title">仅只读权限（<code>ciki:read</code>）</div>
          <div class="scope-desc">该客户端仅请求了只读权限，不可放大为读写</div>
        </div>
      </div>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>授权 MCP 客户端 · Ciki</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { max-width: 540px; width: 100%; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px; box-shadow: 0 4px 20px rgba(15,23,42,.06); }
    h1 { font-size: 20px; margin: 0 0 6px; }
    .client-box { background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px 14px; margin: 16px 0 20px; }
    .client-name { font-size: 16px; font-weight: 600; color: #0f172a; word-break: break-word; }
    .client-note { font-size: 12px; color: #64748b; margin-top: 4px; }
    fieldset { border: none; padding: 0; margin: 0 0 20px; }
    legend { font-size: 13px; font-weight: 600; color: #334155; margin-bottom: 10px; padding: 0; }
    .scope-row, .option-card { display: block; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; cursor: pointer; }
    .scope-row { display: flex; align-items: flex-start; gap: 10px; }
    .scope-readonly { background: #f8fafc; cursor: default; }
    .scope-title { font-size: 14px; font-weight: 600; }
    .scope-desc { font-size: 12px; color: #64748b; margin-top: 3px; }
    .option-head { display: flex; align-items: center; gap: 8px; }
    .option-name { font-size: 14px; font-weight: 600; }
    .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; font-weight: 500; }
    .badge-agent { background: #dbeafe; color: #1d4ed8; }
    .badge-human { background: #e2e8f0; color: #334155; }
    .spaces { margin-top: 8px; padding-left: 22px; font-size: 12px; color: #475569; line-height: 1.7; }
    .spaces.empty { color: #b45309; }
    .space-pill { display: inline-block; background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 6px; padding: 1px 6px; margin: 2px 4px 2px 0; }
    .actions { display: flex; gap: 12px; justify-content: flex-end; margin-top: 24px; }
    button { border-radius: 8px; padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
    .btn-deny { background: #fff; color: #334155; border-color: #cbd5e1; }
    .btn-approve { background: #0f172a; color: #fff; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>授权接入 Ciki MCP</h1>
    <div class="client-box">
      <div class="client-name">${escapeHtml(req.client.client_name)}</div>
      <div class="client-note">该名称由客户端自报，请确认此次授权由你本人发起。</div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(req.client.client_id)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(req.redirectUri)}" />
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="scope" value="${escapeHtml(req.requestedScope)}" />
      <input type="hidden" name="state" value="${escapeHtml(req.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(req.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="resource" value="${escapeHtml(req.resource ?? "")}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />

      <fieldset>
        <legend>权限范围</legend>
        ${scopeSection}
      </fieldset>

      <fieldset>
        <legend>选择操作身份（空间范围跟随该身份的成员权限）</legend>
        ${identityCards}
      </fieldset>

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-deny">拒绝</button>
        <button type="submit" name="decision" value="approve" class="btn-approve">同意授权</button>
      </div>
    </form>
  </main>
</body>
</html>`
}

oauthRoutes.get("/authorize", async (c) => {
  const prefix = getTablePrefix(c.env)
  const ip = clientIp(c)
  const rate = await checkAtomicRateLimit(c.env.DB, prefix, {
    action: "oauth_authorize_get",
    ip,
    windowSeconds: OAUTH_AUTHORIZE_RATE_LIMIT_WINDOW_SECONDS,
    max: OAUTH_AUTHORIZE_GET_RATE_LIMIT_MAX
  })
  if (rate.limited) {
    c.header("Retry-After", String(rate.retryAfter))
    return renderErrorPage(
      c,
      "请求过于频繁",
      "授权页面访问次数过多，请稍后重试。",
      429
    )
  }

  const url = new URL(c.req.url)
  const validation = await validateAuthorizeParams(c, {
    clientId: url.searchParams.get("client_id") ?? "",
    redirectUri: url.searchParams.get("redirect_uri") ?? "",
    responseType: url.searchParams.get("response_type") ?? "",
    scope: url.searchParams.get("scope") ?? "",
    state: url.searchParams.get("state") ?? "",
    codeChallenge: url.searchParams.get("code_challenge") ?? "",
    codeChallengeMethod: url.searchParams.get("code_challenge_method") ?? "",
    resource: url.searchParams.get("resource") ?? ""
  })

  if (!validation.ok) {
    if (validation.kind === "redirect") {
      return c.redirect(validation.location, 302)
    }
    return renderErrorPage(c, validation.title, validation.message, 400)
  }

  // 未登录：跳现有登录页，登录成功后完整保留参数回到本授权请求
  const sessionToken = getCookie(c, SESSION_COOKIE)
  const session = sessionToken
    ? await findSession(c.env.DB, prefix, sessionToken)
    : null
  if (!session || session.restricted) {
    const returnTo = `${url.pathname}${url.search}`
    return c.redirect(`/login?next=${encodeURIComponent(returnTo)}`, 302)
  }

  const identities = await loadIdentityOptions(c.env.DB, prefix, session.userId)
  if (identities.length === 0) {
    return renderErrorPage(
      c,
      "账号不可用",
      "当前登录账号状态异常，无法授权。",
      403
    )
  }

  const csrfToken = await signConsentCsrf(
    c.env.ENCRYPTION_KEY,
    csrfPayloadFor(session.sessionId, validation.value)
  )
  return renderHtml(
    c,
    renderConsentPage(validation.value, identities, csrfToken),
    200
  )
})

oauthRoutes.post("/authorize", async (c) => {
  const prefix = getTablePrefix(c.env)
  const ip = clientIp(c)
  const rate = await checkAtomicRateLimit(c.env.DB, prefix, {
    action: "oauth_authorize_post",
    ip,
    windowSeconds: OAUTH_AUTHORIZE_RATE_LIMIT_WINDOW_SECONDS,
    max: OAUTH_AUTHORIZE_POST_RATE_LIMIT_MAX
  })
  if (rate.limited) {
    c.header("Retry-After", String(rate.retryAfter))
    return renderErrorPage(
      c,
      "请求过于频繁",
      "授权提交次数过多，请稍后重试。",
      429
    )
  }

  // 同源 CSRF 校验（沿用现有会话 CSRF 口径）
  const url = new URL(c.req.url)
  const originHeader = c.req.header("origin")
  if (originHeader && originHeader !== url.origin) {
    return renderErrorPage(
      c,
      "跨站请求被拒绝",
      "检测到非同源提交，已中止授权。",
      403
    )
  }
  const fetchSite = c.req.header("sec-fetch-site")
  if (fetchSite) {
    const normalized = fetchSite.trim().toLowerCase()
    if (normalized !== "same-origin" && normalized !== "none") {
      return renderErrorPage(
        c,
        "跨站请求被拒绝",
        "检测到非同源提交，已中止授权。",
        403
      )
    }
  }

  const sessionToken = getCookie(c, SESSION_COOKIE)
  const session = sessionToken
    ? await findSession(c.env.DB, prefix, sessionToken)
    : null
  if (!session || session.restricted) {
    return renderErrorPage(
      c,
      "登录已失效",
      "请重新登录 Ciki 后再次发起授权。",
      401
    )
  }

  const params = await readOAuthParams(c)
  if (!params) {
    return renderErrorPage(c, "无效的表单数据", "无法解析授权表单。", 400)
  }

  const validation = await validateAuthorizeParams(c, {
    clientId: params.client_id ?? "",
    redirectUri: params.redirect_uri ?? "",
    responseType: params.response_type ?? "",
    scope: params.scope ?? "",
    state: params.state ?? "",
    codeChallenge: params.code_challenge ?? "",
    codeChallengeMethod: params.code_challenge_method ?? "",
    resource: params.resource ?? ""
  })
  if (!validation.ok) {
    if (validation.kind === "redirect") {
      return renderMetaRedirectPage(c, validation.location, {
        title: "授权参数无效",
        message: "正在返回客户端以报告授权错误，如未自动跳转请点击下方按钮。",
        buttonLabel: "返回客户端"
      })
    }
    return renderErrorPage(c, validation.title, validation.message, 400)
  }

  const csrfValid = await verifyConsentCsrf(
    c.env.ENCRYPTION_KEY,
    csrfPayloadFor(session.sessionId, validation.value),
    params.csrf_token ?? ""
  )
  if (!csrfValid) {
    return renderErrorPage(
      c,
      "授权表单已失效",
      "CSRF 校验失败，请返回客户端重新发起授权。",
      403
    )
  }

  const decision = params.decision ?? "deny"
  if (decision !== "approve") {
    const denyTarget = buildOAuthRedirectUrl(validation.value.redirectUri, {
      error: "access_denied",
      error_description: "The user denied the authorization request.",
      state: validation.value.state
    })
    return renderMetaRedirectPage(c, denyTarget, {
      title: "已拒绝授权",
      message:
        "你已拒绝本次授权请求，正在返回客户端。如未自动跳转请点击下方按钮。",
      buttonLabel: "返回客户端"
    })
  }

  // 校验所选操作身份：必须是本人或本人名下启用中的 agent
  const identityId = Number.parseInt(params.identity_user_id ?? "", 10)
  if (!Number.isInteger(identityId) || identityId <= 0) {
    return renderErrorPage(c, "无效的操作身份", "请选择有效的操作身份。", 400)
  }
  if (identityId !== session.userId) {
    const agent = await findAgentByOwner(
      c.env.DB,
      prefix,
      session.userId,
      identityId
    )
    if (!agent || !agent.is_active || agent.approval_status !== "approved") {
      return renderErrorPage(
        c,
        "无效的操作身份",
        "所选 Agent 账户不存在、未启用或不属于当前登录用户。",
        403
      )
    }
  }

  // 严禁放大到客户端未请求的 scope
  const grantedScope = clampGrantedScope(
    validation.value.requestedAllowsWrite,
    params.granted_scope ?? ""
  )

  const code = `ciki_code_${randomToken(32)}`
  const codeHash = await sha256Hex(code)
  const now = new Date()
  const nowSec = Math.floor(now.getTime() / 1000)

  await insertOAuthAuthCode(c.env.DB, prefix, {
    code_hash: codeHash,
    client_id: validation.value.client.client_id,
    owner_user_id: session.userId,
    identity_user_id: identityId,
    scope: grantedScope,
    redirect_uri: validation.value.redirectUri,
    code_challenge: validation.value.codeChallenge,
    resource: validation.value.resource,
    expires_at: nowSec + AUTH_CODE_TTL_SECONDS,
    created_at: now.toISOString()
  })

  // 顺手清理过期授权码
  await pruneExpiredOAuthAuthCodes(c.env.DB, prefix, nowSec).catch(() => {})

  const approveTarget = buildOAuthRedirectUrl(validation.value.redirectUri, {
    code,
    state: validation.value.state
  })
  return renderMetaRedirectPage(c, approveTarget, {
    title: "授权成功",
    message: `正在返回 ${validation.value.client.client_name} 完成连接，如未自动跳转请点击下方按钮。`,
    buttonLabel: "继续返回客户端"
  })
})

// ── 客户端鉴权公共提取 ────────────────────────────────────────────────────────

async function authenticateOAuthClient(
  c: Context<HonoEnv>,
  params: Record<string, string>
): Promise<{ ok: true; client: OAuthClientRow } | { ok: false }> {
  const prefix = getTablePrefix(c.env)
  const basic = parseBasicAuth(c.req.header("authorization"))
  const bodyClientId = params.client_id?.trim() ?? ""
  const bodyClientSecret = params.client_secret ?? ""

  let authMethodUsed: "none" | "basic" | "post" | "both" = "none"
  let clientId = ""
  let clientSecret: string | null = null

  if (basic && bodyClientSecret) {
    authMethodUsed = "both"
  } else if (basic) {
    authMethodUsed = "basic"
    clientId = basic.clientId
    clientSecret = basic.clientSecret
    if (bodyClientId && bodyClientId !== basic.clientId) {
      return { ok: false }
    }
  } else if (bodyClientSecret) {
    authMethodUsed = "post"
    clientId = bodyClientId
    clientSecret = bodyClientSecret
  } else {
    authMethodUsed = "none"
    clientId = bodyClientId
  }

  if (!clientId) return { ok: false }
  const client = await findOAuthClient(c.env.DB, prefix, clientId)
  const verified = await verifyClientCredentials(client, {
    authMethodUsed,
    clientSecret
  })
  if (!verified.ok || !client) return { ok: false }
  return { ok: true, client }
}

// ── POST /oauth/token（规格 §4.3）────────────────────────────────────────────

oauthRoutes.post("/token", async (c) => {
  const prefix = getTablePrefix(c.env)
  const ip = clientIp(c)
  const rate = await checkAtomicRateLimit(c.env.DB, prefix, {
    action: "oauth_token",
    ip,
    windowSeconds: OAUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS,
    max: OAUTH_TOKEN_RATE_LIMIT_MAX
  })
  if (rate.limited) {
    c.header("Retry-After", String(rate.retryAfter))
    return oauthJson(
      c,
      {
        error: "too_many_requests",
        error_description: "Too many token requests; try again later."
      },
      429
    )
  }

  const params = await readOAuthParams(c)
  if (!params) {
    return oauthJson(
      c,
      {
        error: "invalid_request",
        error_description: "Malformed token request body."
      },
      400
    )
  }

  const clientAuth = await authenticateOAuthClient(c, params)
  if (!clientAuth.ok) {
    return oauthJson(
      c,
      {
        error: "invalid_client",
        error_description: "Client authentication failed."
      },
      401
    )
  }
  const client = clientAuth.client
  const grantType = params.grant_type ?? ""
  const allowedGrants = parseStoredGrantTypes(client.grant_types)
  const now = new Date()
  const nowSec = Math.floor(now.getTime() / 1000)
  const nowIso = now.toISOString()

  if (
    (grantType === "authorization_code" || grantType === "refresh_token") &&
    !allowedGrants.includes(grantType)
  ) {
    return oauthJson(
      c,
      {
        error: "unauthorized_client",
        error_description: `Client is not registered for grant_type '${grantType}'.`
      },
      400
    )
  }

  if (grantType === "authorization_code") {
    const code = params.code ?? ""
    const redirectUri = params.redirect_uri ?? ""
    const codeVerifier = params.code_verifier ?? ""
    if (!code || !redirectUri || !codeVerifier) {
      return oauthJson(
        c,
        {
          error: "invalid_request",
          error_description:
            "code, redirect_uri, and code_verifier are required."
        },
        400
      )
    }

    const codeHash = await sha256Hex(code)
    // 一次性消费：无论后续校验成败，授权码用后即删，杜绝重放
    const authCode = await consumeOAuthAuthCode(c.env.DB, prefix, codeHash)
    if (!authCode) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Authorization code is invalid or already used."
        },
        400
      )
    }
    if (authCode.expires_at <= nowSec) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Authorization code has expired."
        },
        400
      )
    }
    if (
      authCode.client_id !== client.client_id ||
      authCode.redirect_uri !== redirectUri
    ) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Authorization code binding mismatch."
        },
        400
      )
    }
    const pkceOk = await verifyPkceS256(codeVerifier, authCode.code_challenge)
    if (!pkceOk) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "PKCE code_verifier validation failed."
        },
        400
      )
    }

    // 签发前再次确认 owner 与操作身份仍启用
    const [owner, identity] = await Promise.all([
      findUserById(c.env.DB, prefix, authCode.owner_user_id),
      findUserById(c.env.DB, prefix, authCode.identity_user_id)
    ])
    if (
      !owner ||
      !owner.is_active ||
      owner.approval_status !== "approved" ||
      owner.kind !== "human" ||
      !identity ||
      !identity.is_active ||
      identity.approval_status !== "approved" ||
      (identity.kind === "agent" && identity.owner_user_id !== owner.id)
    ) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Associated user or agent account is inactive."
        },
        400
      )
    }

    const familyId = crypto.randomUUID()
    const accessToken = `ciki_at_${randomToken(32)}`
    const accessHash = await sha256Hex(accessToken)
    const issueRefresh = allowedGrants.includes("refresh_token")

    if (issueRefresh) {
      const refreshToken = `ciki_rt_${randomToken(32)}`
      const refreshHash = await sha256Hex(refreshToken)
      await insertOAuthTokenPair(
        c.env.DB,
        prefix,
        {
          token_hash: accessHash,
          kind: "access",
          family_id: familyId,
          client_id: client.client_id,
          owner_user_id: authCode.owner_user_id,
          identity_user_id: authCode.identity_user_id,
          scope: authCode.scope,
          expires_at: nowSec + ACCESS_TOKEN_TTL_SECONDS,
          created_at: nowIso
        },
        {
          token_hash: refreshHash,
          kind: "refresh",
          family_id: familyId,
          client_id: client.client_id,
          owner_user_id: authCode.owner_user_id,
          identity_user_id: authCode.identity_user_id,
          scope: authCode.scope,
          expires_at: nowSec + REFRESH_TOKEN_TTL_SECONDS,
          created_at: nowIso
        }
      )

      return oauthJson(
        c,
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
          scope: authCode.scope
        },
        200
      )
    }

    await insertOAuthAccessToken(c.env.DB, prefix, {
      token_hash: accessHash,
      kind: "access",
      family_id: familyId,
      client_id: client.client_id,
      owner_user_id: authCode.owner_user_id,
      identity_user_id: authCode.identity_user_id,
      scope: authCode.scope,
      expires_at: nowSec + ACCESS_TOKEN_TTL_SECONDS,
      created_at: nowIso
    })

    return oauthJson(
      c,
      {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        scope: authCode.scope
      },
      200
    )
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.refresh_token ?? ""
    if (!refreshToken) {
      return oauthJson(
        c,
        {
          error: "invalid_request",
          error_description: "refresh_token is required."
        },
        400
      )
    }
    const refreshHash = await sha256Hex(refreshToken)
    const stored = await findOAuthTokenByHash(c.env.DB, prefix, refreshHash)
    if (
      !stored ||
      stored.kind !== "refresh" ||
      stored.client_id !== client.client_id
    ) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Invalid refresh token."
        },
        400
      )
    }

    // 重放检测（规格 §4.3）：已失效的 refresh token 被重放 → 吊销整个 token 家族
    if (stored.revoked_at !== null) {
      await revokeOAuthTokenFamily(c.env.DB, prefix, stored.family_id, nowIso)
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description:
            "Refresh token reuse detected; token family has been revoked."
        },
        400
      )
    }

    if (stored.expires_at <= nowSec) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Refresh token has expired."
        },
        400
      )
    }

    const active = await findActiveOAuthToken(
      c.env.DB,
      prefix,
      refreshHash,
      "refresh",
      nowSec
    )
    if (!active) {
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description: "Associated user or agent account is inactive."
        },
        400
      )
    }

    // 校验可选 scope（只允许保持或收窄，禁止放大）
    let nextScope = stored.scope
    if (params.scope && params.scope.trim()) {
      const requested = parseOAuthScopes(params.scope)
      if (!requested || requested.length === 0) {
        return oauthJson(
          c,
          { error: "invalid_scope", error_description: "Invalid scope." },
          400
        )
      }
      const hadWrite = scopeIncludesWrite(stored.scope)
      const wantsWrite = requested.includes(OAUTH_SCOPE_WRITE)
      if (wantsWrite && !hadWrite) {
        return oauthJson(
          c,
          {
            error: "invalid_scope",
            error_description: "Cannot escalate scope during refresh."
          },
          400
        )
      }
      nextScope = canonicalScope(wantsWrite)
    }

    // 轮换：原子吊销旧 refresh；若并发抢占失败，按重放处理吊销整族
    const rotated = await revokeOAuthTokenById(
      c.env.DB,
      prefix,
      stored.id,
      nowIso
    )
    if (!rotated) {
      await revokeOAuthTokenFamily(c.env.DB, prefix, stored.family_id, nowIso)
      return oauthJson(
        c,
        {
          error: "invalid_grant",
          error_description:
            "Refresh token reuse detected; token family has been revoked."
        },
        400
      )
    }

    const newAccess = `ciki_at_${randomToken(32)}`
    const newRefresh = `ciki_rt_${randomToken(32)}`
    const [newAccessHash, newRefreshHash] = await Promise.all([
      sha256Hex(newAccess),
      sha256Hex(newRefresh)
    ])

    await insertOAuthTokenPair(
      c.env.DB,
      prefix,
      {
        token_hash: newAccessHash,
        kind: "access",
        family_id: stored.family_id,
        client_id: client.client_id,
        owner_user_id: stored.owner_user_id,
        identity_user_id: stored.identity_user_id,
        scope: nextScope,
        expires_at: nowSec + ACCESS_TOKEN_TTL_SECONDS,
        created_at: nowIso
      },
      {
        token_hash: newRefreshHash,
        kind: "refresh",
        family_id: stored.family_id,
        client_id: client.client_id,
        owner_user_id: stored.owner_user_id,
        identity_user_id: stored.identity_user_id,
        scope: nextScope,
        expires_at: nowSec + REFRESH_TOKEN_TTL_SECONDS,
        created_at: nowIso
      }
    )

    return oauthJson(
      c,
      {
        access_token: newAccess,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: newRefresh,
        scope: nextScope
      },
      200
    )
  }

  return oauthJson(
    c,
    {
      error: "unsupported_grant_type",
      error_description:
        "Only authorization_code and refresh_token grant types are supported."
    },
    400
  )
})

// ── POST /oauth/revoke（RFC 7009，规格 §4.4）─────────────────────────────────

oauthRoutes.post("/revoke", async (c) => {
  const prefix = getTablePrefix(c.env)
  const ip = clientIp(c)
  const rate = await checkAtomicRateLimit(c.env.DB, prefix, {
    action: "oauth_revoke",
    ip,
    windowSeconds: OAUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS,
    max: OAUTH_TOKEN_RATE_LIMIT_MAX
  })
  if (rate.limited) {
    c.header("Retry-After", String(rate.retryAfter))
    return oauthJson(
      c,
      {
        error: "too_many_requests",
        error_description: "Too many revocation requests; try again later."
      },
      429
    )
  }

  const params = await readOAuthParams(c)
  if (!params) {
    return oauthJson(
      c,
      {
        error: "invalid_request",
        error_description: "Malformed revocation request."
      },
      400
    )
  }

  const clientAuth = await authenticateOAuthClient(c, params)
  if (!clientAuth.ok) {
    return oauthJson(
      c,
      {
        error: "invalid_client",
        error_description: "Client authentication failed."
      },
      401
    )
  }

  const token = params.token ?? ""
  if (token) {
    const hash = await sha256Hex(token)
    const row = await findOAuthTokenByHash(c.env.DB, prefix, hash)
    if (row && row.client_id === clientAuth.client.client_id) {
      const nowIso = new Date().toISOString()
      if (row.kind === "refresh") {
        // 吊销 refresh 连带其家族 access（规格 §4.4）
        await revokeOAuthTokenFamily(c.env.DB, prefix, row.family_id, nowIso)
      } else {
        await revokeOAuthTokenById(c.env.DB, prefix, row.id, nowIso)
      }
    }
  }

  // RFC 7009：未知或已吊销令牌同样返回 200
  return oauthJson(c, { revoked: true }, 200)
})
