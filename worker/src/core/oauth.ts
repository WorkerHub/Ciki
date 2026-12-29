/**
 * OAuth 2.1 + DCR 核心规则与密码学校验（规格 §3 / §4 / §9）。
 *
 * 职责划分：本文件只做协议校验、PKCE S256、redirect_uri 校验、scope 收窄、
 * 客户端认证与 consent CSRF 签名；HTTP 路由在 routes/oauth.ts，SQL 在 db/queries/oauth.ts。
 */
import type { OAuthAuthMethod, OAuthClientRow } from "../db/queries/oauth"
import { safeEqual, sha256Hex } from "./auth"

export const OAUTH_SCOPE_READ = "ciki:read"
export const OAUTH_SCOPE_WRITE = "ciki:write"
export const OAUTH_SCOPES = [OAUTH_SCOPE_READ, OAUTH_SCOPE_WRITE] as const
export type OAuthScope = (typeof OAUTH_SCOPES)[number]

export const OAUTH_GRANT_TYPES = [
  "authorization_code",
  "refresh_token"
] as const
export const OAUTH_RESPONSE_TYPES = ["code"] as const
export const OAUTH_AUTH_METHODS: readonly OAuthAuthMethod[] = [
  "none",
  "client_secret_basic",
  "client_secret_post"
]

export const AUTH_CODE_TTL_SECONDS = 300 // 5 分钟（规格 §4.3）
export const ACCESS_TOKEN_TTL_SECONDS = 3600 // 1 小时（规格 §4.3）
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 86_400 // 30 天（规格 §4.3）
export const UNUSED_CLIENT_MAX_AGE_MS = 30 * 86_400 * 1000 // 30 天惰性清理（规格 §4.1）

export const DCR_RATE_LIMIT_MAX = 10
export const DCR_RATE_LIMIT_WINDOW_SECONDS = 3600
export const OAUTH_AUTHORIZE_GET_RATE_LIMIT_MAX = 60
export const OAUTH_AUTHORIZE_POST_RATE_LIMIT_MAX = 30
export const OAUTH_AUTHORIZE_RATE_LIMIT_WINDOW_SECONDS = 60
export const OAUTH_TOKEN_RATE_LIMIT_MAX = 60
export const OAUTH_TOKEN_RATE_LIMIT_WINDOW_SECONDS = 60
export const MCP_RATE_LIMIT_MAX = 120
export const MCP_RATE_LIMIT_WINDOW_SECONDS = 60

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/

/** RFC 9728 受保护资源元数据（规格 §3.1）。 */
export function buildProtectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"]
  }
}

/** RFC 8414 授权服务器元数据（规格 §3.1）。 */
export function buildAuthorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: [...OAUTH_RESPONSE_TYPES],
    grant_types_supported: [...OAUTH_GRANT_TYPES],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...OAUTH_AUTH_METHODS],
    scopes_supported: [...OAUTH_SCOPES]
  }
}

/**
 * 校验单个 `redirect_uri`（规格定版 §4.1）：
 * - 仅允许 `https`，回环地址（`localhost` / `127.0.0.1` / `[::1]`）允许 `http`；
 * - 禁止通配符（`*`）、禁止 fragment（`#`）、禁止 userinfo（`user:pass@`）。
 */
export function validateRedirectUri(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) return null
  if (trimmed.includes("*") || trimmed.includes("#")) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.username !== "" || parsed.password !== "") return null
  if (parsed.hash !== "") return null

  const protocol = parsed.protocol.toLowerCase()
  const host = parsed.hostname.toLowerCase()
  if (protocol === "https:") {
    if (!host) return null
    return trimmed
  }
  if (protocol === "http:" && LOOPBACK_HOSTS.has(host)) {
    return trimmed
  }
  return null
}

/** 解析空格分隔的 scope 列表；出现未知 scope 返回 null。 */
export function parseOAuthScopes(raw: string): OAuthScope[] | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return []
  const seen = new Set<OAuthScope>()
  for (const part of parts) {
    if (part !== OAUTH_SCOPE_READ && part !== OAUTH_SCOPE_WRITE) {
      return null
    }
    seen.add(part)
  }
  return Array.from(seen)
}

export function scopeIncludesWrite(scope: string): boolean {
  return scope.split(/\s+/).includes(OAUTH_SCOPE_WRITE)
}

/**
 * 归一化单条授权 scope：
 * - `ciki:write` 蕴含读，统一存 `"ciki:write"`（若同时带 `ciki:read` 亦可，这里以是否含 write 判定）；
 * - 否则存 `"ciki:read"`。
 */
export function canonicalScope(hasWrite: boolean): OAuthScope {
  return hasWrite ? OAUTH_SCOPE_WRITE : OAUTH_SCOPE_READ
}

/**
 * 收窄 consent 最终授予的 scope（规格 §4.2）：
 * 绝不允许放大到客户端未请求的 scope。
 */
export function clampGrantedScope(
  requestedAllowsWrite: boolean,
  selected: string
): OAuthScope {
  if (!requestedAllowsWrite) return OAUTH_SCOPE_READ
  return selected === OAUTH_SCOPE_WRITE ? OAUTH_SCOPE_WRITE : OAUTH_SCOPE_READ
}

export function isValidCodeChallenge(value: string): boolean {
  return CHALLENGE_RE.test(value)
}

/** 计算 PKCE S256 挑战值：`BASE64URL(SHA-256(ASCII(verifier)))`。 */
export async function computePkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  )
  const bytes = new Uint8Array(digest)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export async function verifyPkceS256(
  verifier: string,
  expectedChallenge: string
): Promise<boolean> {
  if (!PKCE_RE.test(verifier)) return false
  if (!CHALLENGE_RE.test(expectedChallenge)) return false
  const computed = await computePkceS256(verifier)
  return safeEqual(computed, expectedChallenge)
}

/** 生成 consent 表单 CSRF HMAC（绑定当前会话与授权请求参数）。 */
export async function signConsentCsrf(
  secretKey: string,
  payload: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`ciki-oauth-csrf:${secretKey}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload)
  )
  const bytes = new Uint8Array(sig)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export async function verifyConsentCsrf(
  secretKey: string,
  payload: string,
  token: string
): Promise<boolean> {
  if (!token) return false
  const expected = await signConsentCsrf(secretKey, payload)
  return safeEqual(expected, token)
}

/** 从 Authorization Basic 头解析 client_id / client_secret（RFC 6749 §2.3.1）。 */
export function parseBasicAuth(
  header: string | undefined
): { clientId: string; clientSecret: string } | null {
  if (!header) return null
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim())
  if (!match) return null
  let decoded: string
  try {
    decoded = atob(match[1])
  } catch {
    return null
  }
  const colonIdx = decoded.indexOf(":")
  if (colonIdx <= 0) return null
  const rawId = decoded.slice(0, colonIdx)
  const rawSecret = decoded.slice(colonIdx + 1)
  try {
    return {
      clientId: decodeURIComponent(rawId.replace(/\+/g, "%20")),
      clientSecret: decodeURIComponent(rawSecret.replace(/\+/g, "%20"))
    }
  } catch {
    return { clientId: rawId, clientSecret: rawSecret }
  }
}

export type ClientAuthResult =
  | { ok: true; clientId: string }
  | { ok: false; error: "invalid_client"; status: 401 }

/**
 * 校验客户端凭证（同时支持 `none`、`client_secret_basic`、`client_secret_post`）。
 */
export async function verifyClientCredentials(
  client: OAuthClientRow | null,
  credentials: {
    authMethodUsed: "none" | "basic" | "post" | "both"
    clientSecret: string | null
  }
): Promise<ClientAuthResult> {
  if (!client || credentials.authMethodUsed === "both") {
    return { ok: false, error: "invalid_client", status: 401 }
  }
  const method = client.token_endpoint_auth_method
  if (method === "none") {
    if (credentials.authMethodUsed !== "none" && credentials.clientSecret) {
      return { ok: false, error: "invalid_client", status: 401 }
    }
    return { ok: true, clientId: client.client_id }
  }
  if (
    method === "client_secret_basic" &&
    credentials.authMethodUsed !== "basic"
  ) {
    return { ok: false, error: "invalid_client", status: 401 }
  }
  if (
    method === "client_secret_post" &&
    credentials.authMethodUsed !== "post"
  ) {
    return { ok: false, error: "invalid_client", status: 401 }
  }
  if (!credentials.clientSecret || !client.client_secret_hash) {
    return { ok: false, error: "invalid_client", status: 401 }
  }
  const incomingHash = await sha256Hex(credentials.clientSecret)
  if (!(await safeEqual(incomingHash, client.client_secret_hash))) {
    return { ok: false, error: "invalid_client", status: 401 }
  }
  return { ok: true, clientId: client.client_id }
}

/** 构造带 OAuth 查询参数的重定向地址（保留 redirect_uri 已有查询参数）。 */
export function buildOAuthRedirectUrl(
  redirectUri: string,
  params: Record<string, string | undefined>
): string {
  const url = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") {
      url.searchParams.set(k, v)
    }
  }
  return url.toString()
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

/** 从客户端 `redirect_uris` JSON 字段安全反序列化数组。 */
export function parseStoredRedirectUris(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string")
    }
  } catch {
    // ignore malformed
  }
  return []
}

/** 从客户端 `grant_types` JSON 字段安全反序列化数组。 */
export function parseStoredGrantTypes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string")
    }
  } catch {
    // ignore malformed
  }
  return []
}
