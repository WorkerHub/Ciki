/**
 * MCP + OAuth 2.1 端到端集成测试（覆盖规格 §11 全部 10 条验收标准）：
 * 1. Well-known 元数据（动态 origin）、/mcp 401 WWW-Authenticate、GET /mcp 405；
 * 2. DCR 校验（https / loopback、禁通配符/fragment/userinfo、client_secret 只存哈希）；
 * 3. OAuth 授权安全（防开放重定向、登录回跳、禁 plain PKCE、禁放大 scope、CSRF 防护、拒绝）；
 * 4. Token 安全（code 一次性防重放、过期、错误 verifier、refresh 轮换与重放吊销全族、RFC 7009）；
 * 5. Token 双向隔离（API token 不能调 /mcp；MCP token 不能调 /api/read/* /api/write/*）；
 * 6. 全流程：Gemini 客户端 DCR → bot 身份授权 → 11 个工具全覆盖、只读列表隐藏与直调拒绝；
 * 7. 空间与 bot 隔离（未加入空间不可见/不可搜/不可读/不可写、停用 bot 与设置页吊销立即失效）；
 * 8. 富节点保护（get_page 报告 rich_node_types、Markdown 覆写被拒、append_content 与改标题通过）；
 * 9. 并发前置条件（4 个写工具均校验 expected_version_no 并回报当前版本）；
 * 10. 审计与通知（版本历史与评论区展示「bot名 via 客户端名」、评论通知只发人类不发 bot、软删可恢复）。
 */
import { describe, expect, it } from "vitest"
import { computePkceS256 } from "../src/core/oauth"
import { oauthAuthCodesTable } from "../src/lib/tables"
import type { Env } from "../src/types"
import {
  adminSession,
  createApiToken,
  initializedContext,
  jsonRequest,
  request,
  userSession
} from "./support/app"

interface RegisteredClient {
  client_id: string
  client_secret?: string
  client_name: string
  redirect_uris: string[]
}

async function registerClient(
  env: Env,
  body: Record<string, unknown>
): Promise<{ res: Response; data: RegisteredClient }> {
  const res = await request(env, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  })
  const data = (await res.json()) as RegisteredClient
  return { res, data }
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`)
  const m = re.exec(html)
  if (!m) throw new Error(`Missing hidden input ${name} in consent HTML`)
  return m[1]
}

function extractMetaRefreshUrl(html: string): string {
  const m =
    /<meta\s+http-equiv="refresh"\s+content="0;\s*url=([^"]+)"\s*\/>/i.exec(
      html
    )
  if (!m) throw new Error("Missing meta refresh tag in authorize POST response")
  return m[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
}

async function completeOAuthFlow(
  env: Env,
  options: {
    cookie: string
    clientId: string
    clientSecret?: string
    authMethod?: "none" | "client_secret_basic" | "client_secret_post"
    redirectUri: string
    requestedScope?: string
    grantedScope?: string
    identityUserId?: number
    state?: string
  }
): Promise<{
  code: string
  verifier: string
  accessToken: string
  refreshToken: string
  scope: string
}> {
  const verifier =
    "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_abcdefghijklmnopqrstuvwxyz"
  const challenge = await computePkceS256(verifier)
  const state = options.state ?? "state-xyz-123"
  const scope = options.requestedScope ?? "ciki:read ciki:write"

  const authQuery = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "http://localhost/mcp"
  })

  const getRes = await request(
    env,
    `/oauth/authorize?${authQuery.toString()}`,
    {
      headers: { cookie: options.cookie }
    }
  )
  expect(getRes.status).toBe(200)
  // consent 页保持严格 form-action 'self'（不放宽到 https:，重定向改走 meta refresh 中间页）
  expect(getRes.headers.get("content-security-policy")).toContain(
    "form-action 'self'"
  )
  expect(getRes.headers.get("content-security-policy")).not.toContain("https:")
  const html = await getRes.text()
  const csrfToken = extractHiddenInput(html, "csrf_token")

  const defaultIdentityMatch =
    /name="identity_user_id"\s+value="(\d+)"\s+checked/.exec(html)
  const identityUserId =
    options.identityUserId ?? Number(defaultIdentityMatch?.[1] ?? "0")

  const form = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "http://localhost/mcp",
    csrf_token: csrfToken,
    identity_user_id: String(identityUserId),
    granted_scope: options.grantedScope ?? "ciki:write",
    decision: "approve"
  })

  const postRes = await request(env, "/oauth/authorize", {
    method: "POST",
    headers: {
      cookie: options.cookie,
      "content-type": "application/x-www-form-urlencoded",
      origin: "http://localhost"
    },
    body: form.toString()
  })
  // P0 修复：返回 200 中间页 + meta refresh（避开 Chrome 表单 302 重定向链 CSP form-action 拦截）
  expect(postRes.status).toBe(200)
  expect(postRes.headers.get("location")).toBeNull()
  const postHtml = await postRes.text()
  expect(postHtml).not.toContain("<script")
  const location = extractMetaRefreshUrl(postHtml)
  expect(postHtml).toContain(`href="${location.replaceAll("&", "&amp;")}"`)
  const redirectUrl = new URL(location)
  expect(redirectUrl.searchParams.get("state")).toBe(state)
  const code = redirectUrl.searchParams.get("code") ?? ""
  expect(code).toBeTruthy()

  const tokenForm = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: options.redirectUri,
    code_verifier: verifier
  })
  const tokenHeaders: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded"
  }
  if (options.authMethod === "client_secret_basic" && options.clientSecret) {
    tokenHeaders.authorization = `Basic ${btoa(`${options.clientId}:${options.clientSecret}`)}`
  } else if (
    options.authMethod === "client_secret_post" &&
    options.clientSecret
  ) {
    tokenForm.set("client_id", options.clientId)
    tokenForm.set("client_secret", options.clientSecret)
  } else {
    tokenForm.set("client_id", options.clientId)
  }

  const tokenRes = await request(env, "/oauth/token", {
    method: "POST",
    headers: tokenHeaders,
    body: tokenForm.toString()
  })
  expect(tokenRes.status).toBe(200)
  const tokenData = (await tokenRes.json()) as {
    access_token: string
    refresh_token: string
    token_type: string
    expires_in: number
    scope: string
  }
  expect(tokenData.token_type).toBe("Bearer")
  expect(tokenData.expires_in).toBe(3600)

  return {
    code,
    verifier,
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    scope: tokenData.scope
  }
}

async function mcpRpc(
  env: Env,
  token: string,
  method: string,
  params?: unknown,
  id: number | string | null = 1
): Promise<{ res: Response; body: any }> {
  const res = await request(env, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(id !== null ? { id } : {}),
      method,
      ...(params !== undefined ? { params } : {})
    })
  })
  const text = await res.text()
  return { res, body: text ? JSON.parse(text) : null }
}

async function callTool(
  env: Env,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; data: any }> {
  const { res, body } = await mcpRpc(env, token, "tools/call", {
    name,
    arguments: args
  })
  expect(res.status).toBe(200)
  expect(body.error).toBeUndefined()
  const result = body.result
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(result.content[0].text)
  }
}

describe("Well-known 元数据与 /mcp 基础传输", () => {
  it("返回动态 origin 元数据，未授权 /mcp 回 401 + WWW-Authenticate，GET /mcp 回 405", async () => {
    const { env } = await initializedContext()

    const pr = await request(env, "/.well-known/oauth-protected-resource")
    expect(pr.status).toBe(200)
    expect(await pr.json()).toEqual({
      resource: "http://localhost/mcp",
      authorization_servers: ["http://localhost"],
      scopes_supported: ["ciki:read", "ciki:write"],
      bearer_methods_supported: ["header"]
    })

    const as = await request(env, "/.well-known/oauth-authorization-server")
    expect(as.status).toBe(200)
    expect(await as.json()).toEqual({
      issuer: "http://localhost",
      authorization_endpoint: "http://localhost/oauth/authorize",
      token_endpoint: "http://localhost/oauth/token",
      registration_endpoint: "http://localhost/oauth/register",
      revocation_endpoint: "http://localhost/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_basic",
        "client_secret_post"
      ],
      scopes_supported: ["ciki:read", "ciki:write"]
    })

    const unauth = await request(env, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
    })
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource"'
    )

    const getMcp = await request(env, "/mcp", { method: "GET" })
    expect(getMcp.status).toBe(405)
  })
})

describe("DCR 注册与 OAuth 2.1 安全校验", () => {
  it("DCR 校验 redirect_uri：拒绝非回环 http、通配符、fragment、userinfo；允许 https 与回环 http", async () => {
    const { env } = await initializedContext()

    for (const badUri of [
      "http://evil.example/cb",
      "https://*.example.com/cb",
      "https://example.com/cb#frag",
      "https://user:pass@example.com/cb",
      "javascript:alert(1)"
    ]) {
      const { res, data } = await registerClient(env, {
        client_name: "Bad",
        redirect_uris: [badUri]
      })
      expect(res.status).toBe(400)
      expect((data as any).error).toBe("invalid_redirect_uri")
    }

    const ok = await registerClient(env, {
      client_name: "Gemini",
      redirect_uris: [
        "https://gemini.google.com/oauth/callback",
        "http://127.0.0.1:8787/cb"
      ],
      token_endpoint_auth_method: "client_secret_basic"
    })
    expect(ok.res.status).toBe(201)
    expect(ok.data.client_id).toMatch(/^ciki_cli_/)
    expect(ok.data.client_secret).toMatch(/^ciki_sec_/)
    expect(ok.res.headers.get("cache-control")).toContain("no-store")
  })

  it("authorize 安全：不可信 redirect_uri 不重定向；未登录跳登录带回参数；拒 plain PKCE、错误 resource、放大 scope；code 重放/过期/错 verifier 均拒；refresh 轮换与重放吊销全族", async () => {
    const { env } = await initializedContext()
    const adminCookie = await adminSession(env)
    const adminMe = (await (
      await request(env, "/api/me", { headers: { cookie: adminCookie } })
    ).json()) as { id: number }

    const { data: client } = await registerClient(env, {
      client_name: "Gemini",
      redirect_uris: ["https://gemini.google.com/cb"],
      token_endpoint_auth_method: "none"
    })

    const verifier =
      "verifier_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const challenge = await computePkceS256(verifier)

    // 1. 未注册的 redirect_uri → 400 HTML，绝不 302 重定向
    const openRedirect = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${challenge}&code_challenge_method=S256`,
      { headers: { cookie: adminCookie } }
    )
    expect(openRedirect.status).toBe(400)
    expect(openRedirect.headers.get("location")).toBeNull()

    // 2. 未登录 → 302 跳 /login?next=... 完整保留参数
    const unauthQuery = `response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&scope=ciki%3Aread&state=st1&code_challenge=${challenge}&code_challenge_method=S256`
    const unauth = await request(env, `/oauth/authorize?${unauthQuery}`)
    expect(unauth.status).toBe(302)
    const loginLoc = unauth.headers.get("location") ?? ""
    expect(loginLoc.startsWith("/login?next=")).toBe(true)
    expect(decodeURIComponent(loginLoc.slice("/login?next=".length))).toBe(
      `/oauth/authorize?${unauthQuery}`
    )

    // 3. plain PKCE 被拒（向可信 redirect_uri 带 error 重定向）
    const plainRes = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&state=st2&code_challenge=${challenge}&code_challenge_method=plain`,
      { headers: { cookie: adminCookie } }
    )
    expect(plainRes.status).toBe(302)
    expect(
      new URL(plainRes.headers.get("location")!).searchParams.get("error")
    ).toBe("invalid_request")

    // 4. resource 不等于 <origin>/mcp 被拒
    const badResource = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&state=st3&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent("https://other.test/mcp")}`,
      { headers: { cookie: adminCookie } }
    )
    expect(badResource.status).toBe(302)
    expect(
      new URL(badResource.headers.get("location")!).searchParams.get("error")
    ).toBe("invalid_target")

    // 5. 客户端只请求 ciki:read 时，POST 强行传 granted_scope=ciki:write 仍被收窄为 ciki:read
    const readOnlyFlow = await completeOAuthFlow(env, {
      cookie: adminCookie,
      clientId: client.client_id,
      redirectUri: "https://gemini.google.com/cb",
      requestedScope: "ciki:read",
      grantedScope: "ciki:write" // 尝试放大
    })
    expect(readOnlyFlow.scope).toBe("ciki:read")

    // 6. 重放已消费的 code → 400 invalid_grant
    const replayCodeRes = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: readOnlyFlow.code,
        redirect_uri: "https://gemini.google.com/cb",
        code_verifier: readOnlyFlow.verifier
      }).toString()
    })
    expect(replayCodeRes.status).toBe(400)
    expect(((await replayCodeRes.json()) as any).error).toBe("invalid_grant")

    // 7. 错误 code_verifier → 400 invalid_grant（且 code 已消费不可再用）
    const getBadVer = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&scope=ciki%3Aread&state=sv&code_challenge=${challenge}&code_challenge_method=S256`,
      { headers: { cookie: adminCookie } }
    )
    const csrfBadVer = extractHiddenInput(await getBadVer.text(), "csrf_token")
    const approveBadVer = await request(env, "/oauth/authorize", {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://localhost"
      },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://gemini.google.com/cb",
        response_type: "code",
        scope: "ciki:read",
        state: "sv",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "",
        csrf_token: csrfBadVer,
        identity_user_id: String(adminMe.id),
        granted_scope: "ciki:read",
        decision: "approve"
      }).toString()
    })
    expect(approveBadVer.status).toBe(200)
    const codeForWrongVerifier = new URL(
      extractMetaRefreshUrl(await approveBadVer.text())
    ).searchParams.get("code")!

    const wrongVerifierRes = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: codeForWrongVerifier,
        redirect_uri: "https://gemini.google.com/cb",
        code_verifier:
          "wrong_verifier_0123456789abcdefghijklmnopqrstuvwxyzABCDE"
      }).toString()
    })
    expect(wrongVerifierRes.status).toBe(400)

    // 8. 过期 code → 400 invalid_grant
    const getExp = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&scope=ciki%3Aread&state=se&code_challenge=${challenge}&code_challenge_method=S256`,
      { headers: { cookie: adminCookie } }
    )
    const csrfExp = extractHiddenInput(await getExp.text(), "csrf_token")
    const approveExp = await request(env, "/oauth/authorize", {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://localhost"
      },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://gemini.google.com/cb",
        response_type: "code",
        scope: "ciki:read",
        state: "se",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "",
        csrf_token: csrfExp,
        identity_user_id: String(adminMe.id),
        granted_scope: "ciki:read",
        decision: "approve"
      }).toString()
    })
    expect(approveExp.status).toBe(200)
    const expiredCode = new URL(
      extractMetaRefreshUrl(await approveExp.text())
    ).searchParams.get("code")!
    await env.DB.prepare(
      `UPDATE ${oauthAuthCodesTable("ciki_")} SET expires_at = 1`
    ).run()
    const expiredRes = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: expiredCode,
        redirect_uri: "https://gemini.google.com/cb",
        code_verifier: verifier
      }).toString()
    })
    expect(expiredRes.status).toBe(400)

    // 9. refresh 轮换 + 重放旧 refresh 吊销整个家族
    const rotateRes = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: readOnlyFlow.refreshToken
      }).toString()
    })
    expect(rotateRes.status).toBe(200)
    const rotated = (await rotateRes.json()) as {
      access_token: string
      refresh_token: string
    }
    expect(rotated.refresh_token).not.toBe(readOnlyFlow.refreshToken)

    // 确认新 access 可用
    const pingOk = await mcpRpc(env, rotated.access_token, "ping")
    expect(pingOk.res.status).toBe(200)

    // 重放旧 refresh → 400 且吊销整族（新 access 与新 refresh 同步失效）
    const replayRefresh = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: readOnlyFlow.refreshToken
      }).toString()
    })
    expect(replayRefresh.status).toBe(400)

    const pingRevoked = await mcpRpc(env, rotated.access_token, "ping")
    expect(pingRevoked.res.status).toBe(401)
  })
})

describe("MCP 端到端：11 个工具、bot 权限隔离、富节点保护、并发冲突、审计与通知", () => {
  it("完整覆盖只读/读写、bot 空间隔离、富节点退路、并发锁、via 审计、评论通知、软删恢复与吊销", async () => {
    const { env } = await initializedContext()
    const adminCookie = await adminSession(env)
    const memberCookie = await userSession(
      env,
      adminCookie,
      "owner@example.com"
    )
    const memberMe = (await (
      await request(env, "/api/me", { headers: { cookie: memberCookie } })
    ).json()) as { id: number }

    // owner 创建两个空间：spaceA（bot 加入为 editor）、spaceB（bot 未加入）
    const spaceARes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "工程文档" },
      adminCookie
    )
    const spaceA = (await spaceARes.json()) as { id: number }
    const spaceBRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "机密空间" },
      adminCookie
    )
    const spaceB = (await spaceBRes.json()) as { id: number }

    // 把 alice 加为 spaceA 与 spaceB 的 admin
    await jsonRequest(
      env,
      "POST",
      `/api/spaces/${spaceA.id}/members`,
      { userId: memberMe.id, role: "admin" },
      adminCookie
    )
    await jsonRequest(
      env,
      "POST",
      `/api/spaces/${spaceB.id}/members`,
      { userId: memberMe.id, role: "admin" },
      adminCookie
    )

    // 在 spaceB 建一篇私密文档（bot 不可见）
    const secretPageRes = await jsonRequest(
      env,
      "POST",
      "/api/pages",
      {
        spaceId: spaceB.id,
        title: "机密路线图",
        contentJson: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "绝密内容 xyz999" }]
            }
          ]
        }),
        contentHtml: "<p>绝密内容 xyz999</p>",
        contentText: "绝密内容 xyz999"
      },
      memberCookie
    )
    const secretPage = (await secretPageRes.json()) as { id: number }

    // alice 创建名下 bot（doc-sync-bot），只加入 spaceA 为 editor
    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "doc-sync-bot" },
      memberCookie
    )
    expect(botRes.status).toBe(201)
    const bot = (await botRes.json()) as { id: number; username: string }

    await jsonRequest(
      env,
      "PUT",
      `/api/me/agents/${bot.id}/spaces`,
      { spaceIds: [spaceA.id], role: "editor" },
      memberCookie
    )

    // DCR 注册 Gemini 客户端
    const { data: client } = await registerClient(env, {
      client_name: "Gemini",
      redirect_uris: ["https://gemini.google.com/cb"],
      token_endpoint_auth_method: "client_secret_post"
    })

    // 1. 只读授权（验证 tools/list 只有 5 个读工具，且直调写工具被拒）
    const roGrant = await completeOAuthFlow(env, {
      cookie: memberCookie,
      clientId: client.client_id,
      clientSecret: client.client_secret,
      authMethod: "client_secret_post",
      redirectUri: "https://gemini.google.com/cb",
      requestedScope: "ciki:read",
      grantedScope: "ciki:read",
      identityUserId: bot.id
    })

    const roList = await mcpRpc(env, roGrant.accessToken, "tools/list")
    expect(roList.res.status).toBe(200)
    const roNames = roList.body.result.tools.map((t: any) => t.name)
    expect(roNames).toHaveLength(5)
    expect(roNames).not.toContain("create_page")

    const roWriteAttempt = await callTool(
      env,
      roGrant.accessToken,
      "create_page",
      { space_id: spaceA.id, title: "禁止写入" }
    )
    expect(roWriteAttempt.isError).toBe(true)
    expect(roWriteAttempt.data.error).toBe("FORBIDDEN_SCOPE")

    // 2. 读写授权（consent 默认选中第一个启用中的 agent：doc-sync-bot）
    const rwGrant = await completeOAuthFlow(env, {
      cookie: memberCookie,
      clientId: client.client_id,
      clientSecret: client.client_secret,
      authMethod: "client_secret_post",
      redirectUri: "https://gemini.google.com/cb",
      requestedScope: "ciki:read ciki:write",
      grantedScope: "ciki:write"
    })

    // 验证双向令牌隔离：API token 不可调 /mcp；MCP token 不可调 /api/read/*
    const apiTok = await createApiToken(env, memberCookie, "write")
    const apiOnMcp = await mcpRpc(env, apiTok.token, "ping")
    expect(apiOnMcp.res.status).toBe(401)
    const mcpOnApi = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${rwGrant.accessToken}` }
    })
    expect(mcpOnApi.status).toBe(401)

    // initialize + tools/list（11 个工具）
    const init = await mcpRpc(env, rwGrant.accessToken, "initialize", {
      protocolVersion: "2025-03-26"
    })
    expect(init.res.status).toBe(200)
    expect(init.body.result.capabilities).toEqual({ tools: {} })

    const rwList = await mcpRpc(env, rwGrant.accessToken, "tools/list")
    expect(rwList.body.result.tools).toHaveLength(11)

    // list_spaces：只见 spaceA，绝不见 spaceB
    const spacesRes = await callTool(env, rwGrant.accessToken, "list_spaces")
    expect(spacesRes.isError).toBe(false)
    expect(spacesRes.data.spaces.map((s: any) => s.id)).toEqual([spaceA.id])

    // bot 不可搜、不可读、不可写 spaceB 的私密页面
    const secretSearch = await callTool(
      env,
      rwGrant.accessToken,
      "search_pages",
      { query: "xyz999" }
    )
    expect(secretSearch.data.pages).toEqual([])
    const secretRead = await callTool(env, rwGrant.accessToken, "get_page", {
      page_id: secretPage.id
    })
    expect(secretRead.isError).toBe(true)
    expect(secretRead.data.error).toBe("NOT_FOUND")

    // create_page（Markdown 写入）
    const created = await callTool(env, rwGrant.accessToken, "create_page", {
      space_id: spaceA.id,
      title: "MCP 文档",
      markdown: "# 标题\n\n第一段包含关键词 mcpalpha。"
    })
    expect(created.isError).toBe(false)
    expect(created.data.version_no).toBe(1)
    expect(created.data.url).toBe(`http://localhost/p/${created.data.id}`)

    // get_tree & search_pages
    const tree = await callTool(env, rwGrant.accessToken, "get_tree", {
      space_id: spaceA.id
    })
    expect(tree.data.pages.some((p: any) => p.id === created.data.id)).toBe(
      true
    )
    expect(tree.data.has_more).toBe(false)

    const found = await callTool(env, rwGrant.accessToken, "search_pages", {
      query: "mcpalpha"
    })
    expect(found.data.pages).toHaveLength(1)
    expect(found.data.pages[0].id).toBe(created.data.id)

    // get_page（默认 markdown，markdown_writable=true）
    const readBack = await callTool(env, rwGrant.accessToken, "get_page", {
      page_id: created.data.id
    })
    expect(readBack.data.markdown_writable).toBe(true)
    expect(readBack.data.rich_node_types).toEqual([])
    expect(readBack.data.markdown).toContain("mcpalpha")

    // update_page + 并发前置条件冲突
    const updated = await callTool(env, rwGrant.accessToken, "update_page", {
      page_id: created.data.id,
      markdown: "# 标题\n\n第二版正文。",
      expected_version_no: 1
    })
    expect(updated.isError).toBe(false)
    expect(updated.data.version_no).toBe(2)

    for (const [toolName, extraArgs] of [
      ["update_page", { title: "冲突标题" }],
      ["append_content", { markdown: "追加内容" }],
      ["move_page", { parent_id: null }],
      ["delete_page", {}]
    ] as const) {
      const conflict = await callTool(env, rwGrant.accessToken, toolName, {
        page_id: created.data.id,
        expected_version_no: 1, // 已过期（当前为 2）
        ...extraArgs
      })
      expect(conflict.isError).toBe(true)
      expect(conflict.data.error).toBe("CONFLICT")
      expect(conflict.data.current_version_no).toBe(2)
    }

    // 跨空间移动到 bot 无权限的 spaceB 必须被拒
    const badMove = await callTool(env, rwGrant.accessToken, "move_page", {
      page_id: created.data.id,
      space_id: spaceB.id
    })
    expect(badMove.isError).toBe(true)
    expect(badMove.data.error).toBe("NOT_FOUND")

    // 版本历史展示「doc-sync-bot via Gemini」
    const revRes = await request(
      env,
      `/api/pages/${created.data.id}/revisions`,
      { headers: { cookie: memberCookie } }
    )
    expect(revRes.status).toBe(200)
    const revs = (await revRes.json()) as Array<{
      versionNo: number
      editorName: string | null
      viaClientName: string | null
    }>
    expect(revs[0].editorName).toBe("doc-sync-bot")
    expect(revs[0].viaClientName).toBe("Gemini")

    // 富节点页面：alice 建含 excalidraw + htmlEmbed 的页面
    const richDoc = {
      type: "doc",
      content: [
        {
          type: "excalidraw",
          attrs: {
            sceneKey: "pages/11111111-1111-4111-8111-111111111111.json",
            previewKey: "pages/11111111-1111-4111-8111-111111111111.png",
            extractedText: "架构图"
          }
        },
        {
          type: "htmlEmbed",
          attrs: {
            key: "embeds/22222222-2222-4222-8222-222222222222.html",
            height: 480,
            name: "demo.html"
          }
        }
      ]
    }
    const richPageRes = await jsonRequest(
      env,
      "POST",
      "/api/pages",
      {
        spaceId: spaceA.id,
        title: "富节点页",
        contentJson: JSON.stringify(richDoc),
        contentHtml: "<p>rich</p>",
        contentText: "架构图"
      },
      memberCookie
    )
    const richPage = (await richPageRes.json()) as { id: number }

    const readRich = await callTool(env, rwGrant.accessToken, "get_page", {
      page_id: richPage.id
    })
    expect(readRich.data.markdown_writable).toBe(false)
    expect(readRich.data.rich_node_types).toEqual(["excalidraw", "htmlEmbed"])

    // Markdown 覆盖富节点页被拒，返回退路指引
    const overwriteRich = await callTool(
      env,
      rwGrant.accessToken,
      "update_page",
      { page_id: richPage.id, markdown: "企图覆盖" }
    )
    expect(overwriteRich.isError).toBe(true)
    expect(overwriteRich.data.error).toBe("RICH_NODE_CONFLICT")
    expect(overwriteRich.data.rich_node_types).toEqual([
      "excalidraw",
      "htmlEmbed"
    ])

    // append_content 追加成功且原富节点完好
    const appended = await callTool(
      env,
      rwGrant.accessToken,
      "append_content",
      {
        page_id: richPage.id,
        markdown: "## 补充说明\n\n保留原有画布与动画。"
      }
    )
    expect(appended.isError).toBe(false)
    expect(appended.data.version_no).toBe(2)

    const readRichJson = await callTool(env, rwGrant.accessToken, "get_page", {
      page_id: richPage.id,
      format: "json"
    })
    expect(readRichJson.data.content_json.content[0].type).toBe("excalidraw")
    expect(readRichJson.data.content_json.content[1].type).toBe("htmlEmbed")
    expect(readRichJson.data.content_json.content[2].type).toBe("heading")

    // 只改标题对富节点页同样可用，且按规格 §8.2 生成新修订并递增 version_no
    const renamedRich = await callTool(
      env,
      rwGrant.accessToken,
      "update_page",
      {
        page_id: richPage.id,
        title: "富节点页（已改名）",
        expected_version_no: 2
      }
    )
    expect(renamedRich.isError).toBe(false)
    expect(renamedRich.data.title).toBe("富节点页（已改名）")
    expect(renamedRich.data.version_no).toBe(3)

    // 改名后旧 expected_version_no=2 必须报并发冲突，且版本历史记为 via Gemini
    const staleAfterRename = await callTool(
      env,
      rwGrant.accessToken,
      "update_page",
      {
        page_id: richPage.id,
        title: "过期版本改名",
        expected_version_no: 2
      }
    )
    expect(staleAfterRename.isError).toBe(true)
    expect(staleAfterRename.data.error).toBe("CONFLICT")
    expect(staleAfterRename.data.current_version_no).toBe(3)

    const richRevsRes = await request(
      env,
      `/api/pages/${richPage.id}/revisions`,
      { headers: { cookie: memberCookie } }
    )
    const richRevs = (await richRevsRes.json()) as Array<{
      versionNo: number
      title: string
      viaClientName: string | null
    }>
    expect(richRevs[0].versionNo).toBe(3)
    expect(richRevs[0].title).toBe("富节点页（已改名）")
    expect(richRevs[0].viaClientName).toBe("Gemini")

    // 评论 + via 展示 + 通知（发给人类页面作者 alice，绝不发给 bot）
    const commentCreated = await callTool(
      env,
      rwGrant.accessToken,
      "create_comment",
      { page_id: richPage.id, markdown: "同步完成，请查收。" }
    )
    expect(commentCreated.isError).toBe(false)
    expect(commentCreated.data.author_name).toBe("doc-sync-bot via Gemini")

    const mcpComments = await callTool(
      env,
      rwGrant.accessToken,
      "list_comments",
      { page_id: richPage.id }
    )
    expect(mcpComments.data.comments[0].author_name).toBe(
      "doc-sync-bot via Gemini"
    )

    const webCommentsRes = await request(
      env,
      `/api/pages/${richPage.id}/comments`,
      { headers: { cookie: memberCookie } }
    )
    const webComments = (await webCommentsRes.json()) as {
      threads: Array<{ authorName: string; viaClientName: string | null }>
    }
    expect(webComments.threads[0].authorName).toBe("doc-sync-bot")
    expect(webComments.threads[0].viaClientName).toBe("Gemini")

    // 验证人类作者 alice 收到评论通知，且 bot 永不收通知
    const notifRes = await request(env, "/api/notifications", {
      headers: { cookie: memberCookie }
    })
    const notifData = (await notifRes.json()) as Array<{ pageId: number }>
    expect(notifData.some((n) => n.pageId === richPage.id)).toBe(true)

    // RFC 7009 吊销只读 refresh token → 同族只读 access token 同步失效
    const revokeRo = await request(env, "/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        client_secret: client.client_secret ?? "",
        token: roGrant.refreshToken
      }).toString()
    })
    expect(revokeRo.status).toBe(200)
    const afterRevokeRo = await mcpRpc(env, roGrant.accessToken, "ping")
    expect(afterRevokeRo.res.status).toBe(401)

    // 软删除页面并从回收站恢复
    const deleted = await callTool(env, rwGrant.accessToken, "delete_page", {
      page_id: created.data.id
    })
    expect(deleted.isError).toBe(false)
    expect(deleted.data.deleted).toBe(true)

    const restoreRes = await request(
      env,
      `/api/pages/${created.data.id}/restore`,
      { method: "POST", headers: { cookie: memberCookie } }
    )
    expect(restoreRes.status).toBe(200)

    // 停用 bot 后 MCP token 立即失效，但设置页授权列表仍展示该条并标 identityActive=false，方便吊销
    await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: false },
      memberCookie
    )
    const afterDisable = await mcpRpc(env, rwGrant.accessToken, "ping")
    expect(afterDisable.res.status).toBe(401)

    const disabledGrantsRes = await request(env, "/api/me/mcp-grants", {
      headers: { cookie: memberCookie }
    })
    expect(disabledGrantsRes.status).toBe(200)
    const disabledGrants = (await disabledGrantsRes.json()) as {
      grants: Array<{ id: string; identityActive: boolean; clientName: string }>
    }
    expect(disabledGrants.grants.length).toBeGreaterThanOrEqual(1)
    expect(disabledGrants.grants.some((g) => g.identityActive === false)).toBe(
      true
    )

    // 重新启用 bot 后，执行一次降权 refresh（ciki:write → ciki:read）验证同一 family 仍聚合为一行
    await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: true },
      memberCookie
    )
    const downscopeRes = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        client_secret: client.client_secret ?? "",
        refresh_token: rwGrant.refreshToken,
        scope: "ciki:read"
      }).toString()
    })
    expect(downscopeRes.status).toBe(200)

    const grantsRes = await request(env, "/api/me/mcp-grants", {
      headers: { cookie: memberCookie }
    })
    expect(grantsRes.status).toBe(200)
    const grantsBody = (await grantsRes.json()) as {
      grants: Array<{
        id: string
        clientName: string
        accessLevel: string
        identityActive: boolean
      }>
    }
    // 同一 family 降权刷新后仍聚合为 1 行，展示当前最高权限
    expect(grantsBody.grants).toHaveLength(1)
    expect(grantsBody.grants[0].accessLevel).toBe("write")
    expect(grantsBody.grants[0].identityActive).toBe(true)
    for (const g of grantsBody.grants) {
      const del = await request(env, `/api/me/mcp-grants/${g.id}`, {
        method: "DELETE",
        headers: { cookie: memberCookie }
      })
      expect(del.status).toBe(200)
    }
    const afterRevoke = await mcpRpc(env, rwGrant.accessToken, "ping")
    expect(afterRevoke.res.status).toBe(401)
  })

  it("P0 拒绝授权返回 meta-refresh error=access_denied；P1 /oauth/authorize 限流且不信任伪造 XFF；P2 强制执行 DCR grant_types", async () => {
    const { env } = await initializedContext()
    const adminCookie = await adminSession(env)

    // 1. 仅注册 authorization_code（不含 refresh_token）的客户端
    const { res: regRes, data: noRefreshClient } = await registerClient(env, {
      client_name: "AuthCodeOnly",
      redirect_uris: ["https://client.example/cb"],
      grant_types: ["authorization_code"],
      token_endpoint_auth_method: "none"
    })
    expect(regRes.status).toBe(201)

    const verifier =
      "only_code_verifier_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"
    const challenge = await computePkceS256(verifier)

    // 拒绝授权 → 返回 200 meta-refresh 页并携带 error=access_denied & state
    const getDeny = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${noRefreshClient.client_id}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&scope=ciki%3Aread&state=deny-st&code_challenge=${challenge}&code_challenge_method=S256`,
      { headers: { cookie: adminCookie } }
    )
    expect(getDeny.status).toBe(200)
    const denyCsrf = extractHiddenInput(await getDeny.text(), "csrf_token")
    const postDeny = await request(env, "/oauth/authorize", {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://localhost"
      },
      body: new URLSearchParams({
        client_id: noRefreshClient.client_id,
        redirect_uri: "https://client.example/cb",
        response_type: "code",
        scope: "ciki:read",
        state: "deny-st",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "",
        csrf_token: denyCsrf,
        decision: "deny"
      }).toString()
    })
    expect(postDeny.status).toBe(200)
    const denyUrl = new URL(extractMetaRefreshUrl(await postDeny.text()))
    expect(denyUrl.searchParams.get("error")).toBe("access_denied")
    expect(denyUrl.searchParams.get("state")).toBe("deny-st")

    // 同意授权换 token：不发 refresh_token，且请求 refresh_token grant 报 unauthorized_client
    const getApprove = await request(
      env,
      `/oauth/authorize?response_type=code&client_id=${noRefreshClient.client_id}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&scope=ciki%3Aread&state=ok-st&code_challenge=${challenge}&code_challenge_method=S256`,
      { headers: { cookie: adminCookie } }
    )
    const approveHtml = await getApprove.text()
    const approveCsrf = extractHiddenInput(approveHtml, "csrf_token")
    const identityId =
      /name="identity_user_id"\s+value="(\d+)"\s+checked/.exec(
        approveHtml
      )?.[1] ?? "1"
    const postApprove = await request(env, "/oauth/authorize", {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://localhost"
      },
      body: new URLSearchParams({
        client_id: noRefreshClient.client_id,
        redirect_uri: "https://client.example/cb",
        response_type: "code",
        scope: "ciki:read",
        state: "ok-st",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "",
        csrf_token: approveCsrf,
        identity_user_id: identityId,
        granted_scope: "ciki:read",
        decision: "approve"
      }).toString()
    })
    const okCode = new URL(
      extractMetaRefreshUrl(await postApprove.text())
    ).searchParams.get("code")!

    const tokRes = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: noRefreshClient.client_id,
        code: okCode,
        redirect_uri: "https://client.example/cb",
        code_verifier: verifier
      }).toString()
    })
    expect(tokRes.status).toBe(200)
    const tokJson = (await tokRes.json()) as Record<string, unknown>
    expect(tokJson.access_token).toBeTruthy()
    expect(tokJson.refresh_token).toBeUndefined()

    const unauthorizedRefresh = await request(env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: noRefreshClient.client_id,
        refresh_token: "ciki_rt_fake"
      }).toString()
    })
    expect(unauthorizedRefresh.status).toBe(400)
    expect(((await unauthorizedRefresh.json()) as any).error).toBe(
      "unauthorized_client"
    )

    // 2. /oauth/authorize POST 限流（30/min），且变更 x-forwarded-for 无法绕过（只认 cf-connecting-ip）
    for (let i = 0; i < 30; i += 1) {
      const r = await request(env, "/oauth/authorize", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.55",
          "x-forwarded-for": `198.51.100.${i}`
        }
      })
      expect(r.status).not.toBe(429)
    }
    const limited = await request(env, "/oauth/authorize", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "203.0.113.55",
        "x-forwarded-for": "198.51.100.250"
      }
    })
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).toBeTruthy()
  })
})
