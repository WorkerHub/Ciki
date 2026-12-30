import { describe, expect, it } from "vitest"
import {
  adminSession,
  createApiToken,
  initializedContext,
  jsonRequest,
  request,
  userSession
} from "./support/app"
import type { Env } from "../src/types"

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input)
  )
  let binary = ""
  for (const byte of new Uint8Array(digest)) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}

function doc(text: string) {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }]
  }
}

function bearer(
  env: Env,
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json"
  }
  return request(env, path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
}

async function createSpaceViaSession(
  env: Env,
  cookie: string,
  name: string
): Promise<{ id: number; slug: string; name: string }> {
  const res = await jsonRequest(env, "POST", "/api/spaces", { name }, cookie)
  expect(res.status).toBe(201)
  return (await res.json()) as { id: number; slug: string; name: string }
}

/** 复用 OAuth 2.1 + DCR 流程给测试用户/Agent 签发一枚 MCP 读写令牌。 */
async function issueMcpToken(
  env: Env,
  ownerCookie: string,
  identityUserId: number,
  clientName = "Test MCP Client"
): Promise<{ accessToken: string }> {
  const regRes = await request(env, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none"
    })
  })
  expect(regRes.status).toBe(201)
  const { client_id: clientId } = (await regRes.json()) as {
    client_id: string
  }

  const verifier =
    "round2-test-pkce-verifier-with-sufficient-entropy-0123456789"
  const challenge = await sha256Base64Url(verifier)
  const authorizeUrl =
    `/oauth/authorize?response_type=code` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}` +
    `&scope=${encodeURIComponent("ciki:read ciki:write")}` +
    `&state=st-r2` +
    `&code_challenge=${encodeURIComponent(challenge)}` +
    `&code_challenge_method=S256` +
    `&resource=${encodeURIComponent("http://localhost/mcp")}`

  const getRes = await request(env, authorizeUrl, {
    headers: { cookie: ownerCookie }
  })
  expect(getRes.status).toBe(200)
  const html = await getRes.text()
  const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/)
  expect(csrfMatch).not.toBeNull()

  const form = new URLSearchParams({
    decision: "approve",
    response_type: "code",
    csrf_token: csrfMatch![1],
    client_id: clientId,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    scope: "ciki:read ciki:write",
    state: "st-r2",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "http://localhost/mcp",
    identity_user_id: String(identityUserId),
    granted_scope: "ciki:write"
  })

  const postRes = await request(env, "/oauth/authorize", {
    method: "POST",
    headers: {
      cookie: ownerCookie,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  })
  expect(postRes.status).toBe(200)
  const redirectHtml = await postRes.text()
  const hrefMatch = redirectHtml.match(/href="([^"]+)"/)
  expect(hrefMatch).not.toBeNull()
  const redirectTarget = hrefMatch![1].replaceAll("&amp;", "&")
  const code = new URL(redirectTarget).searchParams.get("code")
  expect(code).toBeTruthy()

  const tokenRes = await request(env, "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      client_id: clientId,
      code_verifier: verifier,
      resource: "http://localhost/mcp"
    }).toString()
  })
  expect(tokenRes.status).toBe(200)
  const tok = (await tokenRes.json()) as { access_token: string }
  return { accessToken: tok.access_token }
}

async function callMcpTool(
  env: Env,
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {}
) {
  const res = await request(env, "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args }
    })
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> }
  }
  return {
    isError: Boolean(body.result.isError),
    data: JSON.parse(body.result.content[0].text) as Record<string, unknown>
  }
}

describe("第二轮 API Token 与 MCP 缺口：R11 版本 / R12 回收站 / R13 复制 / R15 变更流", () => {
  it("R11：版本列表（含正文切换与软删可读）+ 版本恢复（新版本、乐观锁、软删页保持软删态）", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")

    // 创建第 1 版，再改两次标题 → 至少 3 条版本
    const created = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        title: "初版标题",
        content_json: doc("初版正文内容")
      })
    ).json()) as { id: number; version_no: number }
    expect(created.version_no).toBe(1)

    await bearer(env, token, "PUT", `/api/write/pages/${created.id}`, {
      title: "第二版标题"
    })
    await bearer(env, token, "PUT", `/api/write/pages/${created.id}`, {
      title: "第三版标题"
    })

    // 分页列出版本（limit=2）
    const list1Res = await bearer(
      env,
      token,
      "GET",
      `/api/read/pages/${created.id}/versions?limit=2&offset=0`
    )
    expect(list1Res.status).toBe(200)
    expect(list1Res.headers.get("x-has-more")).toBe("true")
    expect(list1Res.headers.get("x-limit")).toBe("2")
    expect(list1Res.headers.get("x-offset")).toBe("0")
    const list1 = (await list1Res.json()) as {
      versions: Array<{
        version_no: number
        title: string
        markdown?: string
        content_json?: string
      }>
      has_more: boolean
    }
    expect(list1.has_more).toBe(true)
    expect(list1.versions.map((v) => v.version_no)).toEqual([3, 2])
    expect(list1.versions[0].markdown).toBeUndefined()

    // include_content=1（默认 markdown，format=json 切 TipTap JSON）
    const withMd = (await (
      await bearer(
        env,
        token,
        "GET",
        `/api/read/pages/${created.id}/versions?include_content=1`
      )
    ).json()) as { versions: Array<{ version_no: number; markdown: string }> }
    expect(withMd.versions).toHaveLength(3)
    expect(withMd.versions[2]).toMatchObject({
      version_no: 1,
      markdown: "初版正文内容"
    })

    const withJson = (await (
      await bearer(
        env,
        token,
        "GET",
        `/api/read/pages/${created.id}/versions?include_content=1&format=json`
      )
    ).json()) as {
      versions: Array<{ version_no: number; content_json: string }>
    }
    expect(JSON.parse(withJson.versions[0].content_json)).toMatchObject({
      type: "doc"
    })

    // 过期 expected_version_no 恢复返回 409 且内容不变
    const conflictRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${created.id}/versions/1/restore`,
      { expected_version_no: 1 }
    )
    expect(conflictRes.status).toBe(409)
    expect(await conflictRes.json()).toMatchObject({
      code: "VERSION_CONFLICT",
      current_version_no: 3
    })

    // 正常恢复到第 1 版：生成新版本 version_no=4，标题回到「初版标题」
    const restoreRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${created.id}/versions/1/restore`,
      { expected_version_no: 3 }
    )
    expect(restoreRes.status).toBe(200)
    const restored = (await restoreRes.json()) as {
      title: string
      version_no: number
      url: string
      deleted: boolean
    }
    expect(restored).toMatchObject({
      title: "初版标题",
      version_no: 4,
      url: `http://localhost/p/${created.id}`,
      deleted: false
    })

    // 软删除后版本列表仍可读；恢复版本不自动取消软删除
    await bearer(env, token, "DELETE", `/api/write/pages/${created.id}`)
    const deletedVersions = await bearer(
      env,
      token,
      "GET",
      `/api/read/pages/${created.id}/versions`
    )
    expect(deletedVersions.status).toBe(200)
    expect(
      ((await deletedVersions.json()) as { versions: unknown[] }).versions
    ).toHaveLength(4)

    const restoreWhileDeleted = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${created.id}/versions/2/restore`,
      { expected_version_no: 4 }
    )
    expect(restoreWhileDeleted.status).toBe(200)
    expect(await restoreWhileDeleted.json()).toMatchObject({
      title: "第二版标题",
      version_no: 5,
      deleted: true
    })
    // 页面仍处于软删除态（不可直接读）
    expect(
      (await bearer(env, token, "GET", `/api/read/pages/${created.id}`)).status
    ).toBe(404)
  })

  it("R12：回收站仅列子树根、恢复整棵子树、父页缺失恢复到根级、彻底删除校验与计数", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")
    const spaceB = await createSpaceViaSession(env, admin, "回收站空间B")

    // 创建两层子树（parent -> child）
    const parent = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        space_id: spaceB.id,
        title: "父目录",
        content_json: doc("父正文")
      })
    ).json()) as { id: number }
    const child = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        space_id: spaceB.id,
        parent_id: parent.id,
        title: "子页面",
        content_json: doc("子正文")
      })
    ).json()) as { id: number }

    // 对未删页面调用 permanent 返回 409 PAGE_NOT_DELETED
    const permActive = await bearer(
      env,
      token,
      "DELETE",
      `/api/write/pages/${parent.id}/permanent`
    )
    expect(permActive.status).toBe(409)
    expect(await permActive.json()).toMatchObject({ code: "PAGE_NOT_DELETED" })

    // 软删两层子树：trash 仅出现根页 1 条，child_count=1，带 deleted_by_name
    expect(
      (await bearer(env, token, "DELETE", `/api/write/pages/${parent.id}`))
        .status
    ).toBe(200)

    const trashRes = await bearer(
      env,
      token,
      "GET",
      `/api/read/trash?space_id=${spaceB.id}`
    )
    expect(trashRes.status).toBe(200)
    expect(trashRes.headers.get("x-has-more")).toBe("false")
    const trashBody = (await trashRes.json()) as {
      pages: Array<{
        id: number
        title: string
        space_id: number
        child_count: number
        deleted_by_name: string | null
      }>
    }
    expect(trashBody.pages).toHaveLength(1)
    expect(trashBody.pages[0]).toMatchObject({
      id: parent.id,
      title: "父目录",
      space_id: spaceB.id,
      child_count: 1
    })
    expect(trashBody.pages[0].deleted_by_name).toBeTruthy()

    // 恢复整棵子树：父子结构完整读回
    const restoreRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${parent.id}/restore`
    )
    expect(restoreRes.status).toBe(200)
    expect(await restoreRes.json()).toMatchObject({
      success: true,
      id: parent.id,
      restored_count: 2,
      restored_to_root: false
    })
    expect(
      await (
        await bearer(env, token, "GET", `/api/read/pages/${child.id}`)
      ).json()
    ).toMatchObject({ id: child.id, parent_id: parent.id })

    // 先删子页，再删父页 → 单独恢复子页时原父页已删，自动恢复到原空间根级且 restored_to_root=true
    await bearer(env, token, "DELETE", `/api/write/pages/${child.id}`)
    await bearer(env, token, "DELETE", `/api/write/pages/${parent.id}`)

    const orphanRestore = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${child.id}/restore`
    )
    expect(orphanRestore.status).toBe(200)
    expect(await orphanRestore.json()).toMatchObject({
      success: true,
      id: child.id,
      space_id: spaceB.id,
      parent_id: null,
      restored_to_root: true
    })

    // 彻底删除已软删的 parent：成功返回 deleted_count，不再出现在 trash 且读回 404
    const permRes = await bearer(
      env,
      token,
      "DELETE",
      `/api/write/pages/${parent.id}/permanent`
    )
    expect(permRes.status).toBe(200)
    expect(await permRes.json()).toMatchObject({
      success: true,
      id: parent.id,
      deleted_count: 1
    })

    const trashAfter = (await (
      await bearer(env, token, "GET", `/api/read/trash?space_id=${spaceB.id}`)
    ).json()) as { pages: unknown[] }
    expect(trashAfter.pages).toHaveLength(0)
    expect(
      (await bearer(env, token, "GET", `/api/read/pages/${parent.id}`)).status
    ).toBe(404)
  })

  it("R13：复制含富节点页面保留完整节点与不复制评论；include_subtree 递归复制子树并支持跨空间", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")
    const targetSpace = await createSpaceViaSession(env, admin, "副本目标空间")

    const sceneKey = "pages/33333333-3333-4333-8333-333333333333.json"
    const embedKey = "embeds/44444444-4444-4444-8444-444444444444.html"
    const richDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "模板页正文" }] },
        { type: "excalidraw", attrs: { sceneKey } },
        {
          type: "htmlEmbed",
          attrs: { key: embedKey, name: "anim.html", height: 240 }
        }
      ]
    }

    const src = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        title: "架构模板",
        content_json: richDoc
      })
    ).json()) as { id: number; space_id: number; sort_order: number }

    const child = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        parent_id: src.id,
        title: "模板子页",
        content_json: doc("子页内容")
      })
    ).json()) as { id: number }

    // 给源页加一条评论（验证复制时不复制评论）
    await bearer(env, token, "POST", `/api/pages/${src.id}/comments`, {
      bodyMd: "源页评论不应被复制"
    })

    // 1) 单页默认复制：标题「架构模板 副本」，排在源页下一位，富节点完整，评论为空
    const dupSingleRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${src.id}/duplicate`
    )
    expect(dupSingleRes.status).toBe(201)
    const dupSingle = (await dupSingleRes.json()) as {
      id: number
      title: string
      sort_order: number
      version_no: number
      copied_count: number
    }
    expect(dupSingle).toMatchObject({
      title: "架构模板 副本",
      sort_order: src.sort_order + 1,
      version_no: 1,
      copied_count: 1
    })

    const dupRead = (await (
      await bearer(
        env,
        token,
        "GET",
        `/api/read/pages/${dupSingle.id}?format=json`
      )
    ).json()) as {
      markdown_writable: boolean
      rich_node_types: string[]
      content_json: string
    }
    expect(dupRead.markdown_writable).toBe(false)
    expect(dupRead.rich_node_types).toEqual(["excalidraw", "htmlEmbed"])
    expect(JSON.parse(dupRead.content_json)).toMatchObject(richDoc)

    const dupComments = (await (
      await bearer(
        env,
        token,
        "GET",
        `/api/read/pages/${dupSingle.id}/comments`
      )
    ).json()) as { comments: unknown[] }
    expect(dupComments.comments).toHaveLength(0)

    // 2) include_subtree=true 跨空间复制
    const dupSubRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${src.id}/duplicate`,
      {
        include_subtree: true,
        space_id: targetSpace.id,
        title: "跨空间子树副本"
      }
    )
    expect(dupSubRes.status).toBe(201)
    const dupSub = (await dupSubRes.json()) as {
      id: number
      space_id: number
      copied_count: number
    }
    expect(dupSub).toMatchObject({
      space_id: targetSpace.id,
      copied_count: 2
    })

    const treeB = (await (
      await bearer(
        env,
        token,
        "GET",
        `/api/read/tree?space_id=${targetSpace.id}`
      )
    ).json()) as Array<{ id: number; parent_id: number | null; title: string }>
    expect(treeB).toHaveLength(2)
    const copiedChild = treeB.find((n) => n.title === "模板子页")
    expect(copiedChild).toBeDefined()
    expect(copiedChild?.id).not.toBe(child.id)
    expect(copiedChild?.parent_id).toBe(dupSub.id)
  })

  it("R15：变更通知流按序捕获建/改/移/删/恢复（含真人 PWA 编辑），next_cursor 翻页不重不漏，超 30 天回 410", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")
    const otherSpace = await createSpaceViaSession(env, admin, "变更空间")

    const sinceBefore = new Date(Date.now() - 1000).toISOString()

    // 1. created
    const page = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        title: "事件测试页",
        content_json: doc("初始")
      })
    ).json()) as { id: number }

    // 2. updated（真人会话 PWA 改写也必须进变更流）
    expect(
      (
        await jsonRequest(
          env,
          "PUT",
          `/api/pages/${page.id}`,
          {
            title: "真人编辑后",
            contentJson: JSON.stringify(doc("真人新内容")),
            contentHtml: "<p>真人新内容</p>",
            contentText: "真人新内容"
          },
          admin
        )
      ).status
    ).toBe(200)

    // 3. moved
    expect(
      (
        await bearer(env, token, "POST", `/api/write/pages/${page.id}/move`, {
          space_id: otherSpace.id,
          parent_id: null,
          index: 0
        })
      ).status
    ).toBe(200)

    // 4. deleted
    expect(
      (await bearer(env, token, "DELETE", `/api/write/pages/${page.id}`)).status
    ).toBe(200)

    // 5. restored
    expect(
      (await bearer(env, token, "POST", `/api/write/pages/${page.id}/restore`))
        .status
    ).toBe(200)

    // 用 limit=2 + next_cursor 逐页拉完，校验严格不重不漏且顺序为 5 类事件
    const collected: Array<{
      id: number
      page_id: number
      event_type: string
    }> = []
    let cursor: string | null = null
    for (let guard = 0; guard < 10; guard += 1) {
      const qs = cursor
        ? `cursor=${encodeURIComponent(cursor)}&limit=2`
        : `since=${encodeURIComponent(sinceBefore)}&limit=2`
      const res = await bearer(env, token, "GET", `/api/read/changes?${qs}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        events: Array<{ id: number; page_id: number; event_type: string }>
        next_cursor: string | null
        has_more: boolean
      }
      collected.push(...body.events)
      if (!body.has_more) {
        expect(body.next_cursor).toBeNull()
        break
      }
      expect(body.next_cursor).toBeTruthy()
      cursor = body.next_cursor
    }

    const pageEvents = collected.filter((e) => e.page_id === page.id)
    expect(pageEvents.map((e) => e.event_type)).toEqual([
      "created",
      "updated",
      "moved",
      "deleted",
      "restored"
    ])
    // 严格单调无重复 ID
    const ids = pageEvents.map((e) => e.id)
    expect(new Set(ids).size).toBe(5)
    expect([...ids].sort((a, b) => a - b)).toEqual(ids)

    // 超出 30 天保留期的 since 返回 410 RETENTION_EXCEEDED
    const tooOld = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
    const expiredRes = await bearer(
      env,
      token,
      "GET",
      `/api/read/changes?since=${encodeURIComponent(tooOld)}`
    )
    expect(expiredRes.status).toBe(410)
    expect(await expiredRes.json()).toMatchObject({
      code: "RETENTION_EXCEEDED",
      retention_days: 30
    })
  })

  it("MCP 侧 7 个新工具全链路验收（list_versions / restore_version / list_trash / restore_page / permanent_delete_page / duplicate_page / list_changes）", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const ownerCookie = await userSession(env, admin)
    const space = await createSpaceViaSession(env, ownerCookie, "MCP Round2")

    const me = (await (
      await jsonRequest(env, "GET", "/api/me", undefined, ownerCookie)
    ).json()) as { id: number }

    const { accessToken } = await issueMcpToken(
      env,
      ownerCookie,
      me.id,
      "Gemini Round2"
    )

    // 校验 tools/list 包含 18 个工具且 permanent_delete_page 标注不可逆
    const listRes = await request(env, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    })
    const tools = (
      (await listRes.json()) as {
        result: { tools: Array<{ name: string; description: string }> }
      }
    ).result.tools
    expect(tools).toHaveLength(18)
    const permTool = tools.find((t) => t.name === "permanent_delete_page")
    expect(permTool?.description).toContain("IRREVERSIBLE")

    const sinceBefore = new Date(Date.now() - 1000).toISOString()

    // 建页 + 改标题 → list_versions → restore_version
    const created = await callMcpTool(env, accessToken, "create_page", {
      space_id: space.id,
      title: "MCP 原标题",
      markdown: "第一版内容"
    })
    const pageId = Number(created.data.id)
    await callMcpTool(env, accessToken, "update_page", {
      page_id: pageId,
      title: "MCP 改名后"
    })

    const versions = await callMcpTool(env, accessToken, "list_versions", {
      page_id: pageId,
      include_content: true
    })
    expect(versions.isError).toBe(false)
    expect(
      (versions.data.versions as Array<{ editor_name: string }>)[0].editor_name
    ).toContain("via Gemini Round2")

    const restoredVer = await callMcpTool(env, accessToken, "restore_version", {
      page_id: pageId,
      version_no: 1,
      expected_version_no: 2
    })
    expect(restoredVer.isError).toBe(false)
    expect(restoredVer.data).toMatchObject({
      title: "MCP 原标题",
      version_no: 3
    })

    // duplicate_page
    const dup = await callMcpTool(env, accessToken, "duplicate_page", {
      page_id: pageId
    })
    expect(dup.isError).toBe(false)
    expect(dup.data).toMatchObject({
      title: "MCP 原标题 副本",
      copied_count: 1
    })
    const dupId = Number(dup.data.id)

    // delete_page → list_trash → restore_page → delete_page → permanent_delete_page
    await callMcpTool(env, accessToken, "delete_page", { page_id: dupId })
    const trash = await callMcpTool(env, accessToken, "list_trash", {
      space_id: space.id
    })
    expect(
      (trash.data.pages as Array<{ id: number }>).map((p) => p.id)
    ).toEqual([dupId])

    const restoredPage = await callMcpTool(env, accessToken, "restore_page", {
      page_id: dupId
    })
    expect(restoredPage.isError).toBe(false)
    expect(restoredPage.data.restored_count).toBe(1)

    // 未删页调用 permanent_delete_page 报错 PAGE_NOT_DELETED
    const badPerm = await callMcpTool(
      env,
      accessToken,
      "permanent_delete_page",
      { page_id: dupId }
    )
    expect(badPerm.isError).toBe(true)
    expect(badPerm.data.error).toBe("PAGE_NOT_DELETED")

    await callMcpTool(env, accessToken, "delete_page", { page_id: dupId })
    const okPerm = await callMcpTool(
      env,
      accessToken,
      "permanent_delete_page",
      { page_id: dupId }
    )
    expect(okPerm.isError).toBe(false)
    expect(okPerm.data).toMatchObject({
      id: dupId,
      deleted_count: 1,
      permanently_deleted: true
    })

    // list_changes：可见所有事件且标注 via Gemini Round2
    const changes = await callMcpTool(env, accessToken, "list_changes", {
      since: sinceBefore,
      space_id: space.id
    })
    expect(changes.isError).toBe(false)
    const events = changes.data.events as Array<{
      event_type: string
      actor_name: string
    }>
    expect(events.map((e) => e.event_type)).toEqual(
      expect.arrayContaining(["created", "updated", "deleted", "restored"])
    )
    expect(events[0].actor_name).toContain("via Gemini Round2")
  })

  it("R16：GET /api/read/pages/:id/preview 返回带严格 sandbox CSP 的自包含 HTML 预览，含表格/图片与富节点占位", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")
    const otherUser = await userSession(env, admin)
    const { token: otherToken } = await createApiToken(env, otherUser, "read")
    const privateSpace = await createSpaceViaSession(env, admin, "私有预览空间")

    const imgKey = "pages/55555555-5555-4555-8555-555555555555.png"
    const sceneKey = "pages/66666666-6666-4666-8666-666666666666.json"
    const embedKey = "embeds/77777777-7777-4777-8777-777777777777.html"

    const previewDoc = {
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "排版验收章节" }]
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "指标" }]
                    }
                  ]
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "结果" }]
                    }
                  ]
                }
              ]
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "延迟" }]
                    }
                  ]
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "12ms" }]
                    }
                  ]
                }
              ]
            }
          ]
        },
        {
          type: "image",
          attrs: { src: `/api/files/${imgKey}`, alt: "架构截图" }
        },
        {
          type: "excalidraw",
          attrs: { sceneKey }
        },
        {
          type: "htmlEmbed",
          attrs: { key: embedKey, name: "chart.html", height: 360 }
        }
      ]
    }

    const created = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        space_id: privateSpace.id,
        title: "渲染预览测试页",
        content_json: previewDoc
      })
    ).json()) as { id: number }

    const res = await bearer(
      env,
      token,
      "GET",
      `/api/read/pages/${created.id}/preview`
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("sandbox")
    expect(csp).not.toContain("allow-scripts")
    expect(csp).toContain("default-src 'none'")

    const html = await res.text()
    expect(html).toContain("<!DOCTYPE html>")
    expect(html).toContain("<style>")
    expect(html).toContain("<h1>渲染预览测试页</h1>")
    expect(html).toContain("<h2>排版验收章节</h2>")
    expect(html).toContain("<table>")
    expect(html).toContain("12ms")
    expect(html).toContain(`/api/files/${imgKey}`)
    expect(html).toContain('data-node-type="excalidraw"')
    expect(html).toContain(sceneKey)
    expect(html).toContain('data-node-type="htmlEmbed"')
    expect(html).toContain("chart.html")

    // 无权访问者回 404 不泄露存在性
    expect(
      (
        await bearer(
          env,
          otherToken,
          "GET",
          `/api/read/pages/${created.id}/preview`
        )
      ).status
    ).toBe(404)

    // 软删除后回 404
    await bearer(env, token, "DELETE", `/api/write/pages/${created.id}`)
    expect(
      (await bearer(env, token, "GET", `/api/read/pages/${created.id}/preview`))
        .status
    ).toBe(404)
  })
})
