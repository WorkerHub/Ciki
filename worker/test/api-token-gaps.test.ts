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

async function createAgentWithToken(
  env: Env,
  ownerCookie: string,
  username: string,
  kind: "read" | "write",
  spaceIds?: number[] | null
): Promise<{ agentId: number; token: string; tokenId: number }> {
  const agentRes = await jsonRequest(
    env,
    "POST",
    "/api/me/agents",
    { username },
    ownerCookie
  )
  expect(agentRes.status).toBe(201)
  const agent = (await agentRes.json()) as { id: number }

  const tokRes = await jsonRequest(
    env,
    "POST",
    `/api/me/agents/${agent.id}/tokens`,
    {
      kind,
      name: `${username}-${kind}`,
      ...(spaceIds !== undefined ? { spaceIds } : {})
    },
    ownerCookie
  )
  expect(tokRes.status).toBe(201)
  const tok = (await tokRes.json()) as { id: number; token: string }
  return { agentId: agent.id, token: tok.token, tokenId: tok.id }
}

describe("API Token 缺口补齐：R1 / R2 / R3 / R5 / R6 / R7 / R8 / R9 / R10 / R14", () => {
  it("R1 & R2：创建带自定义 slug 的空间、在其中建页并跨空间移动（含子树与位置返回）", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")

    // R2: 用 name + 自定义 slug 创建暂存空间
    const createdSpace = await bearer(env, token, "POST", "/api/write/spaces", {
      name: "剪藏暂存",
      slug: "clip-staging"
    })
    expect(createdSpace.status).toBe(201)
    const staging = (await createdSpace.json()) as {
      id: number
      slug: string
      title: string
      name: string
    }
    expect(staging).toMatchObject({
      slug: "clip-staging",
      title: "剪藏暂存",
      name: "剪藏暂存"
    })

    // 重复 slug 返回 409 SPACE_SLUG_TAKEN
    const dupSlug = await bearer(env, token, "POST", "/api/write/spaces", {
      name: "另一个空间",
      slug: "clip-staging"
    })
    expect(dupSlug.status).toBe(409)
    expect(await dupSlug.json()).toMatchObject({ code: "SPACE_SLUG_TAKEN" })

    // 非法 slug 返回 400 INVALID_SPACE_SLUG
    const badSlug = await bearer(env, token, "POST", "/api/write/spaces", {
      name: "非法标识",
      slug: "UPPER_CASE!"
    })
    expect(badSlug.status).toBe(400)
    expect(await badSlug.json()).toMatchObject({ code: "INVALID_SPACE_SLUG" })

    // 目标课程空间 + 文件夹页
    const courseSpace = await createSpaceViaSession(env, admin, "大数据开发")
    const folderRes = await bearer(env, token, "POST", "/api/write/pages", {
      space_id: courseSpace.id,
      title: "Flink 专题",
      content_json: doc("目录页")
    })
    expect(folderRes.status).toBe(201)
    const folder = (await folderRes.json()) as { id: number }

    // 暂存空间建父页 + 子页
    const p1Res = await bearer(env, token, "POST", "/api/write/pages", {
      space_id: staging.id,
      title: "待归位笔记",
      content_json: doc("正文")
    })
    expect(p1Res.status).toBe(201)
    const p1 = (await p1Res.json()) as { id: number; version_no: number }
    expect(p1.version_no).toBe(1)

    const childRes = await bearer(env, token, "POST", "/api/write/pages", {
      space_id: staging.id,
      parent_id: p1.id,
      title: "子笔记",
      content_json: doc("子正文")
    })
    expect(childRes.status).toBe(201)
    const child = (await childRes.json()) as { id: number }

    // R1: 跨空间移动并返回最新 space_id / parent_id / sort_order
    const moveRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${p1.id}/move`,
      {
        space_id: courseSpace.id,
        parent_id: folder.id,
        index: 0,
        expected_version_no: p1.version_no
      }
    )
    expect(moveRes.status).toBe(200)
    const moved = (await moveRes.json()) as {
      success: boolean
      id: number
      space_id: number
      parent_id: number | null
      sort_order: number
      updated_at: string
    }
    expect(moved).toMatchObject({
      success: true,
      id: p1.id,
      space_id: courseSpace.id,
      parent_id: folder.id,
      sort_order: 0
    })

    // 读回确认父页与子页都已迁移至目标空间
    const readChild = await bearer(
      env,
      token,
      "GET",
      `/api/read/pages/${child.id}`
    )
    expect(readChild.status).toBe(200)
    expect(await readChild.json()).toMatchObject({
      id: child.id,
      space_id: courseSpace.id,
      parent_id: p1.id
    })

    // 过期 version_no 调用 move 触发 409 VERSION_CONFLICT
    const staleMove = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${p1.id}/move`,
      {
        parent_id: null,
        index: 0,
        expected_version_no: 99
      }
    )
    expect(staleMove.status).toBe(409)
    expect(await staleMove.json()).toMatchObject({
      code: "VERSION_CONFLICT",
      current_version_no: 1
    })
  })

  it("R3：PUT 乐观锁（expected_version_no / expected_updated_at）与纯改名生成版本记录", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")

    const createRes = await bearer(env, token, "POST", "/api/write/pages", {
      title: "初版标题",
      content_json: doc("第一版")
    })
    expect(createRes.status).toBe(201)
    const v1 = (await createRes.json()) as {
      id: number
      version_no: number
      updated_at: string
    }
    expect(v1.version_no).toBe(1)

    // 正确 expected_version_no 更新成功并递增到 2
    const okUpdate = await bearer(
      env,
      token,
      "PUT",
      `/api/write/pages/${v1.id}`,
      {
        content_json: doc("第二版"),
        expected_version_no: 1
      }
    )
    expect(okUpdate.status).toBe(200)
    const v2 = (await okUpdate.json()) as {
      version_no: number
      updated_at: string
    }
    expect(v2.version_no).toBe(2)

    // 过期 expected_version_no 返回 409 且不覆盖正文
    const staleVer = await bearer(
      env,
      token,
      "PUT",
      `/api/write/pages/${v1.id}`,
      {
        content_json: doc("不该写入的覆盖"),
        expected_version_no: 1
      }
    )
    expect(staleVer.status).toBe(409)
    expect(await staleVer.json()).toMatchObject({
      code: "VERSION_CONFLICT",
      current_version_no: 2,
      current_updated_at: v2.updated_at
    })

    // 过期 expected_updated_at 返回 409
    const staleTs = await bearer(
      env,
      token,
      "PUT",
      `/api/write/pages/${v1.id}`,
      {
        title: "不该写入的标题",
        expected_updated_at: "2020-01-01T00:00:00.000Z"
      }
    )
    expect(staleTs.status).toBe(409)
    expect(await staleTs.json()).toMatchObject({
      code: "VERSION_CONFLICT",
      current_version_no: 2
    })

    // 纯改名生成新版本（version_no: 2 -> 3），旧 version_no=2 随后再写必冲突
    const renamedRes = await bearer(
      env,
      token,
      "PUT",
      `/api/write/pages/${v1.id}`,
      {
        title: "改名后标题",
        expected_version_no: 2
      }
    )
    expect(renamedRes.status).toBe(200)
    const v3 = (await renamedRes.json()) as {
      version_no: number
      title: string
    }
    expect(v3.version_no).toBe(3)
    expect(v3.title).toBe("改名后标题")

    const conflictAfterRename = await bearer(
      env,
      token,
      "PUT",
      `/api/write/pages/${v1.id}`,
      {
        content_json: doc("基于改名前旧版本的写入"),
        expected_version_no: 2
      }
    )
    expect(conflictAfterRename.status).toBe(409)
    expect(await conflictAfterRename.json()).toMatchObject({
      code: "VERSION_CONFLICT",
      current_version_no: 3
    })

    // 确认页面内容未被冲突请求污染
    const readRes = await bearer(env, token, "GET", `/api/read/pages/${v1.id}`)
    expect(await readRes.json()).toMatchObject({
      title: "改名后标题",
      version_no: 3,
      markdown: "第二版"
    })
  })

  it("R5 & R6：读页面返回富节点元数据，文末追加 Markdown / content_json 不破坏富节点", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")

    const sceneKey = "pages/11111111-1111-4111-8111-111111111111.json"
    const embedKey = "embeds/22222222-2222-4222-8222-222222222222.html"
    const richDoc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "开篇说明" }] },
        { type: "excalidraw", attrs: { sceneKey } },
        {
          type: "htmlEmbed",
          attrs: { key: embedKey, name: "demo.html", height: 320 }
        }
      ]
    }

    const createdRes = await bearer(env, token, "POST", "/api/write/pages", {
      title: "富节点页面",
      content_json: richDoc
    })
    expect(createdRes.status).toBe(201)
    const page = (await createdRes.json()) as { id: number; version_no: number }

    // R5: 默认 markdown 与 ?format=json 均带 markdown_writable=false 与 rich_node_types
    const readMd = await bearer(env, token, "GET", `/api/read/pages/${page.id}`)
    expect(readMd.status).toBe(200)
    expect(await readMd.json()).toMatchObject({
      version_no: 1,
      markdown_writable: false,
      rich_node_types: ["excalidraw", "htmlEmbed"]
    })

    // R6: 追加 Markdown（带乐观锁）
    const appendMdRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${page.id}/append`,
      {
        markdown: "## 追加小节\n\n这是文末追加的段落。",
        expected_version_no: 1
      }
    )
    expect(appendMdRes.status).toBe(200)
    expect(await appendMdRes.json()).toMatchObject({
      id: page.id,
      version_no: 2
    })

    // R6: 过期 version_no 追加返回 409
    const staleAppend = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${page.id}/append`,
      {
        markdown: "不应写入",
        expected_version_no: 1
      }
    )
    expect(staleAppend.status).toBe(409)

    // R6: 追加 content_json 片段（节点数组）
    const appendJsonRes = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${page.id}/append`,
      {
        content_json: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "来自 JSON 片段的尾部" }]
          }
        ],
        expected_version_no: 2
      }
    )
    expect(appendJsonRes.status).toBe(200)
    expect(await appendJsonRes.json()).toMatchObject({ version_no: 3 })

    // 读回 JSON 验证原有 excalidraw 与 htmlEmbed 完好无损，新内容在文末
    const readJson = await bearer(
      env,
      token,
      "GET",
      `/api/read/pages/${page.id}?format=json`
    )
    expect(readJson.status).toBe(200)
    const body = (await readJson.json()) as {
      version_no: number
      markdown_writable: boolean
      rich_node_types: string[]
      content_json: string
    }
    expect(body.version_no).toBe(3)
    expect(body.markdown_writable).toBe(false)
    expect(body.rich_node_types).toEqual(["excalidraw", "htmlEmbed"])

    const parsed = JSON.parse(body.content_json) as {
      content: Array<{ type: string; attrs?: Record<string, unknown> }>
    }
    expect(parsed.content[0].type).toBe("paragraph")
    expect(parsed.content[1]).toMatchObject({
      type: "excalidraw",
      attrs: { sceneKey }
    })
    expect(parsed.content[2]).toMatchObject({
      type: "htmlEmbed",
      attrs: { key: embedKey }
    })
    expect(parsed.content[3].type).toBe("heading")
    expect(parsed.content.at(-1)?.type).toBe("paragraph")

    // 同时传 markdown 与 content_json 回 400
    const bothErr = await bearer(
      env,
      token,
      "POST",
      `/api/write/pages/${page.id}/append`,
      {
        markdown: "a",
        content_json: [{ type: "paragraph" }]
      }
    )
    expect(bothErr.status).toBe(400)
  })

  it("R7：批量移动与批量软删除（部分失败不回滚，逐项返回原因）", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")
    const targetSpace = await createSpaceViaSession(env, admin, "目标空间")

    const p1 = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        title: "批量页 1",
        content_json: doc("1")
      })
    ).json()) as { id: number }
    const p2 = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        title: "批量页 2",
        content_json: doc("2")
      })
    ).json()) as { id: number }

    // 批量移动：p1 跨空间成功，999999 不存在失败，p2 跨空间成功
    const moveRes = await bearer(
      env,
      token,
      "POST",
      "/api/write/pages/batch-move",
      {
        items: [
          { id: p1.id, space_id: targetSpace.id, parent_id: null, index: 0 },
          { id: 999999, space_id: targetSpace.id, parent_id: null, index: 1 },
          { id: p2.id, space_id: targetSpace.id, parent_id: null, index: 1 }
        ]
      }
    )
    expect(moveRes.status).toBe(200)
    const moveBody = (await moveRes.json()) as {
      results: Array<{
        id: number
        ok: boolean
        space_id?: number
        sort_order?: number
        status?: number
        error?: string
      }>
    }
    expect(moveBody.results).toHaveLength(3)
    expect(moveBody.results[0]).toMatchObject({
      id: p1.id,
      ok: true,
      space_id: targetSpace.id,
      sort_order: 0
    })
    expect(moveBody.results[1]).toMatchObject({
      id: 999999,
      ok: false,
      status: 404,
      error: "Page not found"
    })
    expect(moveBody.results[2]).toMatchObject({
      id: p2.id,
      ok: true,
      space_id: targetSpace.id,
      sort_order: 1
    })

    // 批量删除：p1 成功，999999 失败，p2 成功
    const delRes = await bearer(
      env,
      token,
      "POST",
      "/api/write/pages/batch-delete",
      { ids: [p1.id, 999999, p2.id] }
    )
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as {
      results: Array<{ id: number; ok: boolean; status?: number }>
    }
    expect(delBody.results).toEqual([
      { id: p1.id, ok: true },
      { id: 999999, ok: false, status: 404, error: "Page not found" },
      { id: p2.id, ok: true }
    ])

    // 验证已软删
    expect(
      (await bearer(env, token, "GET", `/api/read/pages/${p1.id}`)).status
    ).toBe(404)
    expect(
      (await bearer(env, token, "GET", `/api/read/pages/${p2.id}`)).status
    ).toBe(404)
  })

  it("R8 & R9：tree 支持 parent_id 子树与 updated_after；search 支持分页与返回 space_id", async () => {
    const { env, db } = await initializedContext()
    const admin = await adminSession(env)
    const { token } = await createApiToken(env, admin, "write")
    const spaceB = await createSpaceViaSession(env, admin, "空间 B")

    const root = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        title: "根目录",
        content_json: doc("分页检索专用词 根")
      })
    ).json()) as { id: number; space_id: number }
    const child = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        parent_id: root.id,
        title: "子目录",
        content_json: doc("分页检索专用词 子")
      })
    ).json()) as { id: number }
    const grandChild = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        parent_id: child.id,
        title: "孙节点",
        content_json: doc("分页检索专用词 孙")
      })
    ).json()) as { id: number }
    const otherSpacePage = (await (
      await bearer(env, token, "POST", "/api/write/pages", {
        space_id: spaceB.id,
        title: "空间 B 节点",
        content_json: doc("分页检索专用词 空间B")
      })
    ).json()) as { id: number }

    // R8: parent_id 子树查询只返回后代（child + grandChild），不含 root 与其他空间
    const subtreeRes = await bearer(
      env,
      token,
      "GET",
      `/api/read/tree?parent_id=${root.id}`
    )
    expect(subtreeRes.status).toBe(200)
    const subtree = (await subtreeRes.json()) as Array<{ id: number }>
    expect(subtree.map((item) => item.id).sort((a, b) => a - b)).toEqual(
      [child.id, grandChild.id].sort((a, b) => a - b)
    )

    // R8: updated_after 增量过滤
    db.db
      .prepare("UPDATE ciki_pages SET updated_at = ? WHERE id = ?")
      .run("2025-01-01T00:00:00.000Z", root.id)
    db.db
      .prepare("UPDATE ciki_pages SET updated_at = ? WHERE id = ?")
      .run("2026-06-01T00:00:00.000Z", grandChild.id)

    const incRes = await bearer(
      env,
      token,
      "GET",
      "/api/read/tree?updated_after=2026-01-01T00:00:00Z"
    )
    expect(incRes.status).toBe(200)
    const incIds = ((await incRes.json()) as Array<{ id: number }>).map(
      (x) => x.id
    )
    expect(incIds).not.toContain(root.id)
    expect(incIds).toContain(grandChild.id)

    // 非法 updated_after 回 400
    expect(
      (
        await bearer(
          env,
          token,
          "GET",
          "/api/read/tree?updated_after=not-a-date"
        )
      ).status
    ).toBe(400)

    // R9: search 分页（limit=2, offset=0 -> offset=2）且每条带 space_id
    const page1Res = await bearer(
      env,
      token,
      "GET",
      "/api/read/search?q=%E5%88%86%E9%A1%B5%E6%A3%80%E7%B4%A2%E4%B8%93%E7%94%A8%E8%AF%8D&limit=2&offset=0"
    )
    expect(page1Res.status).toBe(200)
    expect(page1Res.headers.get("x-has-more")).toBe("true")
    expect(page1Res.headers.get("x-limit")).toBe("2")
    expect(page1Res.headers.get("x-offset")).toBe("0")
    const hits1 = (await page1Res.json()) as Array<{
      id: number
      space_id: number
    }>
    expect(hits1).toHaveLength(2)

    const page2Res = await bearer(
      env,
      token,
      "GET",
      "/api/read/search?q=%E5%88%86%E9%A1%B5%E6%A3%80%E7%B4%A2%E4%B8%93%E7%94%A8%E8%AF%8D&limit=2&offset=2"
    )
    expect(page2Res.status).toBe(200)
    expect(page2Res.headers.get("x-has-more")).toBe("false")
    const hits2 = (await page2Res.json()) as Array<{
      id: number
      space_id: number
    }>
    expect(hits2).toHaveLength(2)

    const allHits = [...hits1, ...hits2]
    expect(new Set(allHits.map((h) => h.id))).toEqual(
      new Set([root.id, child.id, grandChild.id, otherSpacePage.id])
    )
    const spaceBHit = allHits.find((h) => h.id === otherSpacePage.id)
    expect(spaceBHit?.space_id).toBe(spaceB.id)

    // 非法 limit/offset 回 400
    expect(
      (await bearer(env, token, "GET", "/api/read/search?q=a&limit=99")).status
    ).toBe(400)
    expect(
      (await bearer(env, token, "GET", "/api/read/search?q=a&offset=-1")).status
    ).toBe(400)
  })

  it("R10 & R14：GET /api/read/me 返回身份/令牌/空间角色；GET /api/read/pages/:id/comments 分页返回评论", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const ownerCookie = await userSession(env, admin)

    const spaceA = await createSpaceViaSession(env, ownerCookie, "研发A")
    const spaceB = await createSpaceViaSession(env, ownerCookie, "产品B")

    // 创建 Agent，加入 spaceA (editor) 与 spaceB (viewer)
    const { agentId, token: agentWriteToken } = await createAgentWithToken(
      env,
      ownerCookie,
      "muse-bot",
      "write"
    )
    await jsonRequest(
      env,
      "POST",
      `/api/spaces/${spaceA.id}/members`,
      { userId: agentId, role: "editor" },
      admin
    )
    await jsonRequest(
      env,
      "POST",
      `/api/spaces/${spaceB.id}/members`,
      { userId: agentId, role: "viewer" },
      admin
    )

    // R10: 不限范围的 Agent write token 自查
    const meRes = await bearer(env, agentWriteToken, "GET", "/api/read/me")
    expect(meRes.status).toBe(200)
    const meBody = (await meRes.json()) as {
      user: {
        id: number
        username: string
        kind: string
        role: string
        owner_user_id: number | null
        owner_username: string | null
      }
      token: {
        id: number
        kind: string
        name: string
        space_ids: number[] | null
      }
      spaces: Array<{ id: number; name: string; slug: string; role: string }>
    }
    expect(meBody.user).toMatchObject({
      id: agentId,
      username: "muse-bot",
      kind: "agent",
      role: "user"
    })
    expect(meBody.user.owner_user_id).toBeTypeOf("number")
    expect(meBody.user.owner_username).toBeTruthy()
    expect(meBody.token).toMatchObject({
      kind: "write",
      name: "muse-bot-write",
      space_ids: null
    })
    expect(meBody.spaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: spaceA.id, role: "editor" }),
        expect.objectContaining({ id: spaceB.id, role: "viewer" })
      ])
    )

    // R10: 限定范围的只读 token 只返回交集空间
    const scopedRead = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${agentId}/tokens`,
      { kind: "read", name: "only-B", spaceIds: [spaceB.id] },
      ownerCookie
    )
    expect(scopedRead.status).toBe(201)
    const scopedToken = ((await scopedRead.json()) as { token: string }).token
    const scopedMeRes = await bearer(env, scopedToken, "GET", "/api/read/me")
    expect(scopedMeRes.status).toBe(200)
    const scopedMe = (await scopedMeRes.json()) as {
      token: { kind: string; space_ids: number[] }
      spaces: Array<{ id: number; role: string }>
    }
    expect(scopedMe.token).toMatchObject({
      kind: "read",
      space_ids: [spaceB.id]
    })
    expect(scopedMe.spaces).toHaveLength(1)
    expect(scopedMe.spaces[0]).toMatchObject({ id: spaceB.id, role: "viewer" })

    // R14: 在 spaceA 建页并发表 3 条评论，删除中间 1 条，通过 /api/read/pages/:id/comments 分页读回
    const page = (await (
      await bearer(env, agentWriteToken, "POST", "/api/write/pages", {
        space_id: spaceA.id,
        title: "评论测试页",
        content_json: doc("正文")
      })
    ).json()) as { id: number }

    const c1 = (await (
      await bearer(
        env,
        agentWriteToken,
        "POST",
        `/api/pages/${page.id}/comments`,
        { bodyMd: "第一条评论" }
      )
    ).json()) as { id: number }
    const c2 = (await (
      await bearer(
        env,
        agentWriteToken,
        "POST",
        `/api/pages/${page.id}/comments`,
        { bodyMd: "待删评论" }
      )
    ).json()) as { id: number }
    const c3 = (await (
      await bearer(
        env,
        agentWriteToken,
        "POST",
        `/api/pages/${page.id}/comments`,
        { bodyMd: "回复第一条", parentId: c1.id }
      )
    ).json()) as { id: number }

    // 软删 c2
    expect(
      (
        await bearer(
          env,
          agentWriteToken,
          "DELETE",
          `/api/pages/${page.id}/comments/${c2.id}`
        )
      ).status
    ).toBe(200)

    // 分页读回：limit=1 offset=0 -> has_more=true，然后 offset=1 -> has_more=false
    const list1Res = await bearer(
      env,
      agentWriteToken,
      "GET",
      `/api/read/pages/${page.id}/comments?limit=1&offset=0`
    )
    expect(list1Res.status).toBe(200)
    const list1 = (await list1Res.json()) as {
      comments: Array<{
        id: number
        parent_id: number | null
        author_name: string
        is_agent: boolean
        body_markdown: string
      }>
      limit: number
      offset: number
      has_more: boolean
    }
    expect(list1.has_more).toBe(true)
    expect(list1.comments).toHaveLength(1)
    expect(list1.comments[0]).toMatchObject({
      id: c1.id,
      parent_id: null,
      author_name: "muse-bot",
      is_agent: true,
      body_markdown: "第一条评论"
    })

    const list2Res = await bearer(
      env,
      agentWriteToken,
      "GET",
      `/api/read/pages/${page.id}/comments?limit=1&offset=1`
    )
    expect(list2Res.status).toBe(200)
    const list2 = (await list2Res.json()) as {
      comments: Array<{ id: number; parent_id: number | null }>
      has_more: boolean
    }
    expect(list2.has_more).toBe(false)
    expect(list2.comments).toHaveLength(1)
    expect(list2.comments[0]).toMatchObject({ id: c3.id, parent_id: c1.id })

    // 范围外 token 读评论回 404（不泄露存在性）
    expect(
      (
        await bearer(
          env,
          scopedToken,
          "GET",
          `/api/read/pages/${page.id}/comments`
        )
      ).status
    ).toBe(404)
  })
})
