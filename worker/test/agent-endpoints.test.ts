/**
 * Agent 账号管理与令牌代管端点测试（Task #75）
 *
 * 契约与边界：
 * 1. 均需会话鉴权，严格限定 owner 本人；
 * 2. 非 owner（他人的 agent、id 不存在、或不是 agent）一律 404（不泄露存在性）；
 * 3. 站点管理员亦不得跨账号代签或代管；
 * 4. 令牌代管的请求与响应 DTO 形状与现有 `/api/me/tokens` 严格一致；
 * 5. 停用 agent 账号或删除后，其名下 API 令牌立即失效。
 */
import { describe, expect, it } from "vitest"
import {
  adminSession,
  initializedContext,
  jsonRequest,
  request,
  userSession
} from "./support/app"
import type { Env } from "../src/types"

interface AgentSummary {
  id: number
  username: string
  avatarUrl: string | null
  isActive: boolean
  createdAt: string
}

interface TokenSummary {
  id: number
  name: string
  kind: "read" | "write"
  spaceIds: number[] | null
  createdAt: string
  lastUsedAt: string | null
}

interface IssuedToken {
  id: number
  name: string
  kind: "read" | "write"
  spaceIds: number[] | null
  token: string
}

/** 最小合法 PNG 魔数头部（沿用 identity.test.ts 的口径）。 */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52
])

function agentAvatarForm(bytes: Uint8Array, type = "image/png"): FormData {
  const form = new FormData()
  form.append("file", new File([bytes], "avatar.png", { type }))
  return form
}

async function postAgentAvatar(
  env: Env,
  cookie: string,
  agentId: number,
  form: FormData
): Promise<Response> {
  return request(env, `/api/me/agents/${agentId}/avatar`, {
    method: "POST",
    headers: cookie ? { cookie } : {},
    body: form
  })
}

async function createSpace(
  env: Env,
  cookie: string,
  name: string
): Promise<number> {
  const res = await jsonRequest(
    env,
    "POST",
    "/api/spaces",
    { name, description: "" },
    cookie
  )
  expect(res.status).toBe(201)
  return ((await res.json()) as { id: number }).id
}

describe("/api/me/agents 会话鉴权", () => {
  it("无会话统一回 401", async () => {
    const { env } = await initializedContext()

    const listRes = await jsonRequest(env, "GET", "/api/me/agents")
    expect(listRes.status).toBe(401)

    const createRes = await jsonRequest(env, "POST", "/api/me/agents", {
      username: "my-agent"
    })
    expect(createRes.status).toBe(401)

    const patchRes = await jsonRequest(env, "PATCH", "/api/me/agents/1", {
      isActive: false
    })
    expect(patchRes.status).toBe(401)

    const deleteRes = await jsonRequest(env, "DELETE", "/api/me/agents/1")
    expect(deleteRes.status).toBe(401)

    const tokenListRes = await jsonRequest(
      env,
      "GET",
      "/api/me/agents/1/tokens"
    )
    expect(tokenListRes.status).toBe(401)

    const tokenCreateRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents/1/tokens",
      { kind: "read" }
    )
    expect(tokenCreateRes.status).toBe(401)

    const tokenDeleteRes = await jsonRequest(
      env,
      "DELETE",
      "/api/me/agents/1/tokens/1"
    )
    expect(tokenDeleteRes.status).toBe(401)
  })
})

describe("/api/me/agents 基础 CRUD 与校验", () => {
  it("空列表、建号、排序、启停与彻底删除", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const user = await userSession(env, admin, "alice@example.com")

    // 1. 初始空列表
    const emptyRes = await jsonRequest(
      env,
      "GET",
      "/api/me/agents",
      undefined,
      user
    )
    expect(emptyRes.status).toBe(200)
    expect(await emptyRes.json()).toEqual([])

    // 2. 建第一个 Agent
    const createRes1 = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "bot-alpha" },
      user
    )
    expect(createRes1.status).toBe(201)
    const bot1 = (await createRes1.json()) as AgentSummary
    expect(bot1.username).toBe("bot-alpha")
    expect(bot1.isActive).toBe(true)
    expect(typeof bot1.id).toBe("number")
    expect(typeof bot1.createdAt).toBe("string")

    // 3. 建第二个 Agent
    const createRes2 = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "bot-beta" },
      user
    )
    expect(createRes2.status).toBe(201)
    const bot2 = (await createRes2.json()) as AgentSummary
    expect(bot2.username).toBe("bot-beta")

    // 4. 列表包含两者，按 created_at 升序
    const listRes = await jsonRequest(
      env,
      "GET",
      "/api/me/agents",
      undefined,
      user
    )
    expect(listRes.status).toBe(200)
    const list = (await listRes.json()) as AgentSummary[]
    expect(list.map((b) => b.id)).toEqual([bot1.id, bot2.id])
    expect(list.map((b) => b.username)).toEqual(["bot-alpha", "bot-beta"])

    // 5. 停用第一个 Agent
    const patchRes1 = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot1.id}`,
      { isActive: false },
      user
    )
    expect(patchRes1.status).toBe(200)
    const patched1 = (await patchRes1.json()) as AgentSummary
    expect(patched1.isActive).toBe(false)
    expect(patched1.id).toBe(bot1.id)

    // 验证列表中状态更新
    const listAfterPatch = (await (
      await jsonRequest(env, "GET", "/api/me/agents", undefined, user)
    ).json()) as AgentSummary[]
    expect(listAfterPatch.find((b) => b.id === bot1.id)?.isActive).toBe(false)

    // 6. 重新启用
    const patchRes2 = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot1.id}`,
      { isActive: true },
      user
    )
    expect(patchRes2.status).toBe(200)
    expect(((await patchRes2.json()) as AgentSummary).isActive).toBe(true)

    // 7. 删除第一个 Agent
    const deleteRes = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot1.id}`,
      undefined,
      user
    )
    expect(deleteRes.status).toBe(200)
    expect(await deleteRes.json()).toEqual({ success: true })

    // 验证列表中只剩 bot2
    const listAfterDelete = (await (
      await jsonRequest(env, "GET", "/api/me/agents", undefined, user)
    ).json()) as AgentSummary[]
    expect(listAfterDelete.map((b) => b.id)).toEqual([bot2.id])

    // 再次删除已被删的 Agent 回 404
    const deleteAgain = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot1.id}`,
      undefined,
      user
    )
    expect(deleteAgain.status).toBe(404)
    expect(await deleteAgain.json()).toEqual({ error: "Agent not found" })
  })

  it("输入校验：用户名格式校验与重名 409", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const user = await userSession(env, admin, "bob@example.com")

    // 空用户名
    const emptyRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "" },
      user
    )
    expect(emptyRes.status).toBe(400)
    expect(await emptyRes.json()).toEqual({
      error: "Invalid username",
      code: "INVALID_USERNAME"
    })

    // 空白字符
    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "    " },
      user
    )
    expect(spaceRes.status).toBe(400)

    // 超过 40 字符
    const longRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "a".repeat(41) },
      user
    )
    expect(longRes.status).toBe(400)

    // 正常建号
    const okRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "my-unique-bot" },
      user
    )
    expect(okRes.status).toBe(201)

    // 重名报 409 USERNAME_TAKEN
    const dupRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "my-unique-bot" },
      user
    )
    expect(dupRes.status).toBe(409)
    expect(await dupRes.json()).toEqual({
      error: "Username already taken",
      code: "USERNAME_TAKEN"
    })

    // 大小写不敏感冲突报 409
    const dupCaseRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "MY-UNIQUE-BOT" },
      user
    )
    expect(dupCaseRes.status).toBe(409)

    // PATCH isActive 非布尔值报 400
    const bot = (await okRes.json()) as AgentSummary
    const invalidPatch = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: "false" },
      user
    )
    expect(invalidPatch.status).toBe(400)
    expect(await invalidPatch.json()).toEqual({
      error: "isActive must be a boolean"
    })
  })
})

describe("/api/me/agents/:id/avatar 头像上传/更换/删除", () => {
  it("上传/更换/删除生效：落 avatar_key、复用现行存储与校验、删旧图", async () => {
    const { env, r2, db } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "avatar-owner@example.com")

    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "avatar-bot" },
      owner
    )
    expect(botRes.status).toBe(201)
    const bot = (await botRes.json()) as AgentSummary
    expect(bot.avatarUrl).toBeNull()

    // 1. 上传：响应含 avatars/ 前缀的 avatarUrl，R2 记 uploaderId=agent id、category=avatars
    const first = await postAgentAvatar(
      env,
      owner,
      bot.id,
      agentAvatarForm(PNG)
    )
    expect(first.status).toBe(200)
    const firstDto = (await first.json()) as AgentSummary
    const firstKey = (firstDto.avatarUrl ?? "").replace("/api/files/", "")
    expect(firstKey).toMatch(/^avatars\/[0-9a-f-]{36}\.png$/)
    expect(r2.store.get(firstKey)?.customMetadata).toMatchObject({
      uploaderId: String(bot.id),
      category: "avatars"
    })

    // avatar_key 落库
    const rowAfterFirst = db.db
      .prepare("SELECT avatar_key FROM ciki_users WHERE id = ?")
      .get(bot.id) as { avatar_key: string }
    expect(rowAfterFirst.avatar_key).toBe(firstKey)

    // 头像地址带会话可读
    const read = await request(env, firstDto.avatarUrl ?? "", {
      headers: { cookie: owner }
    })
    expect(read.status).toBe(200)

    // 2. 更换：旧图被删、新图落新 key、avatar_key 更新
    const second = await postAgentAvatar(
      env,
      owner,
      bot.id,
      agentAvatarForm(PNG)
    )
    expect(second.status).toBe(200)
    const secondDto = (await second.json()) as AgentSummary
    const secondKey = (secondDto.avatarUrl ?? "").replace("/api/files/", "")
    expect(secondKey).not.toBe(firstKey)
    expect(r2.store.has(firstKey)).toBe(false)
    expect(r2.store.has(secondKey)).toBe(true)

    // 3. 列表项同步带上最新头像地址
    const listRes = await jsonRequest(
      env,
      "GET",
      "/api/me/agents",
      undefined,
      owner
    )
    const list = (await listRes.json()) as AgentSummary[]
    expect(list.find((b) => b.id === bot.id)?.avatarUrl).toBe(
      secondDto.avatarUrl
    )

    // 4. 删除：avatarUrl 归 null、旧图被删、avatar_key 清空
    const del = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/avatar`,
      undefined,
      owner
    )
    expect(del.status).toBe(200)
    const delDto = (await del.json()) as AgentSummary
    expect(delDto.avatarUrl).toBeNull()
    expect(r2.store.has(secondKey)).toBe(false)

    const rowAfterDel = db.db
      .prepare("SELECT avatar_key FROM ciki_users WHERE id = ?")
      .get(bot.id) as { avatar_key: string }
    expect(rowAfterDel.avatar_key).toBe("")

    // 5. 无头像时再次删除仍 200（幂等）
    const delAgain = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/avatar`,
      undefined,
      owner
    )
    expect(delAgain.status).toBe(200)
    expect((await delAgain.json()) as AgentSummary).toMatchObject({
      avatarUrl: null
    })
  })

  it("校验口径与真人头像一致：非图片 400、超 2MB 413、未登录 401", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "avatar-validation@example.com")

    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "validation-bot" },
      owner
    )
    const bot = (await botRes.json()) as AgentSummary

    const fake = await postAgentAvatar(
      env,
      owner,
      bot.id,
      agentAvatarForm(new TextEncoder().encode("not really an image"))
    )
    expect(fake.status).toBe(400)

    const big = new Uint8Array(2 * 1024 * 1024 + 1)
    big.set(PNG)
    const tooLarge = await postAgentAvatar(
      env,
      owner,
      bot.id,
      agentAvatarForm(big)
    )
    expect(tooLarge.status).toBe(413)
    expect(await tooLarge.json()).toMatchObject({ code: "FILE_TOO_LARGE" })

    // 边界值：正好 2MB 允许上传
    const exact2Mb = new Uint8Array(2 * 1024 * 1024)
    exact2Mb.set(PNG)
    const exactOk = await postAgentAvatar(
      env,
      owner,
      bot.id,
      agentAvatarForm(exact2Mb)
    )
    expect(exactOk.status).toBe(200)

    const anonymous = await postAgentAvatar(
      env,
      "",
      bot.id,
      agentAvatarForm(PNG)
    )
    expect(anonymous.status).toBe(401)
  })

  it("严格 owner 边界：非 owner、管理员、非 Agent 或不存在 ID 一律 404", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "avatar-boundary@example.com")
    const intruder = await userSession(
      env,
      admin,
      "avatar-intruder@example.com"
    )

    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "boundary-bot" },
      owner
    )
    const bot = (await botRes.json()) as AgentSummary

    // 他人上传/删除 -> 404
    const intruderPost = await postAgentAvatar(
      env,
      intruder,
      bot.id,
      agentAvatarForm(PNG)
    )
    expect(intruderPost.status).toBe(404)
    expect(await intruderPost.json()).toEqual({ error: "Agent not found" })

    const intruderDelete = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/avatar`,
      undefined,
      intruder
    )
    expect(intruderDelete.status).toBe(404)
    expect(await intruderDelete.json()).toEqual({ error: "Agent not found" })

    // 站点管理员不代改 -> 404
    const adminPost = await postAgentAvatar(
      env,
      admin,
      bot.id,
      agentAvatarForm(PNG)
    )
    expect(adminPost.status).toBe(404)
    expect(await adminPost.json()).toEqual({ error: "Agent not found" })

    const adminDelete = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/avatar`,
      undefined,
      admin
    )
    expect(adminDelete.status).toBe(404)

    // 目标不是 Agent（真人用户 ID）或不存在 ID -> 404
    const meRes = await jsonRequest(env, "GET", "/api/me", undefined, owner)
    const me = (await meRes.json()) as { id: number }

    const humanPost = await postAgentAvatar(
      env,
      owner,
      me.id,
      agentAvatarForm(PNG)
    )
    expect(humanPost.status).toBe(404)
    expect(await humanPost.json()).toEqual({ error: "Agent not found" })

    const nonExistentPost = await postAgentAvatar(
      env,
      owner,
      999999,
      agentAvatarForm(PNG)
    )
    expect(nonExistentPost.status).toBe(404)
    expect(await nonExistentPost.json()).toEqual({ error: "Agent not found" })
  })
})

describe("/api/me/agents 严格 Owner 隔离边界（404 防探测）", () => {
  it("他人访问、站点管理员访问、非 Agent ID 或不存在 ID 一律 404", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "owner@example.com")
    const intruder = await userSession(env, admin, "intruder@example.com")

    // Owner 建一个 Agent
    const createRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "owner-bot" },
      owner
    )
    expect(createRes.status).toBe(201)
    const bot = (await createRes.json()) as AgentSummary

    // 1. 他人（intruder）列表看不到该 Agent
    const intruderListRes = await jsonRequest(
      env,
      "GET",
      "/api/me/agents",
      undefined,
      intruder
    )
    expect(intruderListRes.status).toBe(200)
    expect(await intruderListRes.json()).toEqual([])

    // 2. 他人尝试 PATCH / DELETE 该 Agent -> 404（含畸形 body 依然 404 先于参数校验）
    const intruderPatch = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: false },
      intruder
    )
    expect(intruderPatch.status).toBe(404)
    expect(await intruderPatch.json()).toEqual({ error: "Agent not found" })

    const intruderMalformedPatch = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: "not-a-bool" },
      intruder
    )
    expect(intruderMalformedPatch.status).toBe(404)
    expect(await intruderMalformedPatch.json()).toEqual({
      error: "Agent not found"
    })

    const intruderDelete = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}`,
      undefined,
      intruder
    )
    expect(intruderDelete.status).toBe(404)
    expect(await intruderDelete.json()).toEqual({ error: "Agent not found" })

    // 3. 他人尝试访问/签发/吊销该 Agent 的令牌 -> 404
    const intruderGetTokens = await jsonRequest(
      env,
      "GET",
      `/api/me/agents/${bot.id}/tokens`,
      undefined,
      intruder
    )
    expect(intruderGetTokens.status).toBe(404)
    expect(await intruderGetTokens.json()).toEqual({ error: "Agent not found" })

    const intruderPostToken = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read" },
      intruder
    )
    expect(intruderPostToken.status).toBe(404)
    expect(await intruderPostToken.json()).toEqual({ error: "Agent not found" })

    const intruderDeleteToken = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/tokens/1`,
      undefined,
      intruder
    )
    expect(intruderDeleteToken.status).toBe(404)
    expect(await intruderDeleteToken.json()).toEqual({
      error: "Agent not found"
    })

    // 4. 站点管理员（admin）亦不得跨账号代管或代签他人名下的 Agent
    const adminListRes = await jsonRequest(
      env,
      "GET",
      "/api/me/agents",
      undefined,
      admin
    )
    expect(adminListRes.status).toBe(200)
    expect(await adminListRes.json()).toEqual([])

    const adminPatch = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: false },
      admin
    )
    expect(adminPatch.status).toBe(404)
    expect(await adminPatch.json()).toEqual({ error: "Agent not found" })

    const adminDelete = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}`,
      undefined,
      admin
    )
    expect(adminDelete.status).toBe(404)
    expect(await adminDelete.json()).toEqual({ error: "Agent not found" })

    const adminPostToken = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read" },
      admin
    )
    expect(adminPostToken.status).toBe(404)
    expect(await adminPostToken.json()).toEqual({ error: "Agent not found" })

    // 5. 目标不是 Agent（传入真人用户的 ID）或不存在 ID -> 404
    const meRes = await jsonRequest(env, "GET", "/api/me", undefined, owner)
    const me = (await meRes.json()) as { id: number }

    const humanPatch = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${me.id}`,
      { isActive: false },
      owner
    )
    expect(humanPatch.status).toBe(404)
    expect(await humanPatch.json()).toEqual({ error: "Agent not found" })

    const nonExistentPatch = await jsonRequest(
      env,
      "PATCH",
      "/api/me/agents/999999",
      { isActive: false },
      owner
    )
    expect(nonExistentPatch.status).toBe(404)
    expect(await nonExistentPatch.json()).toEqual({ error: "Agent not found" })
  })
})

describe("/api/me/agents/:id/tokens 代管令牌功能", () => {
  it("签发、默认名、空间范围、列表与吊销", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "token-owner@example.com")

    const spaceId1 = await createSpace(env, owner, "空间一")
    const spaceId2 = await createSpace(env, owner, "空间二")

    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "token-bot" },
      owner
    )
    const bot = (await botRes.json()) as AgentSummary

    // 初始令牌列表为空
    const emptyTokens = await jsonRequest(
      env,
      "GET",
      `/api/me/agents/${bot.id}/tokens`,
      undefined,
      owner
    )
    expect(emptyTokens.status).toBe(200)
    expect(await emptyTokens.json()).toEqual({ tokens: [] })

    // 1. 签发自定义名称与限定空间范围的只读令牌
    const issueRes1 = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      {
        kind: "read",
        name: "Agent 只读凭证",
        spaceIds: [spaceId1, spaceId2]
      },
      owner
    )
    expect(issueRes1.status).toBe(201)
    const token1 = (await issueRes1.json()) as IssuedToken
    expect(token1.name).toBe("Agent 只读凭证")
    expect(token1.kind).toBe("read")
    expect(token1.spaceIds).toEqual([spaceId1, spaceId2])
    expect(typeof token1.token).toBe("string")
    expect(token1.token.length).toBeGreaterThan(20)

    // 2. 签发默认名称、不限制空间范围的读写令牌
    const issueRes2 = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "write" },
      owner
    )
    expect(issueRes2.status).toBe(201)
    const token2 = (await issueRes2.json()) as IssuedToken
    expect(token2.name).toBe("读写 Token")
    expect(token2.kind).toBe("write")
    expect(token2.spaceIds).toBeNull()
    expect(typeof token2.token).toBe("string")
    expect(token2.token.length).toBeGreaterThan(20)

    // 3. 校验输入合法性：非法 kind、非法 name、空空间列表或不可见空间
    const invalidKind = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "admin" },
      owner
    )
    expect(invalidKind.status).toBe(400)

    const invalidName = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read", name: "x".repeat(41) },
      owner
    )
    expect(invalidName.status).toBe(400)

    const emptySpaces = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read", spaceIds: [] },
      owner
    )
    expect(emptySpaces.status).toBe(400)

    const invisibleSpace = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read", spaceIds: [999999] },
      owner
    )
    expect(invisibleSpace.status).toBe(400)

    // 4. GET 令牌列表：精确匹配 tokenSummary DTO 字段
    const listRes = await jsonRequest(
      env,
      "GET",
      `/api/me/agents/${bot.id}/tokens`,
      undefined,
      owner
    )
    expect(listRes.status).toBe(200)
    const list = (await listRes.json()) as { tokens: TokenSummary[] }
    expect(list.tokens.length).toBe(2)
    expect(list.tokens.map((t) => t.id)).toEqual([token1.id, token2.id])
    expect(list.tokens[0]).toEqual({
      id: token1.id,
      name: "Agent 只读凭证",
      kind: "read",
      spaceIds: [spaceId1, spaceId2],
      createdAt: expect.any(String),
      lastUsedAt: null
    })

    // 5. 吊销 token1
    const deleteRes = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/tokens/${token1.id}`,
      undefined,
      owner
    )
    expect(deleteRes.status).toBe(200)
    expect(await deleteRes.json()).toEqual({ success: true })

    // 再次吊销同一个 token1 回 404
    const deleteAgain = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/tokens/${token1.id}`,
      undefined,
      owner
    )
    expect(deleteAgain.status).toBe(404)
    expect(await deleteAgain.json()).toEqual({ error: "Token not found" })

    // 吊销不存在的 token 回 404
    const deleteNonExistent = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}/tokens/999999`,
      undefined,
      owner
    )
    expect(deleteNonExistent.status).toBe(404)

    // 列表中只剩下 token2
    const listAfterDelete = (await (
      await jsonRequest(
        env,
        "GET",
        `/api/me/agents/${bot.id}/tokens`,
        undefined,
        owner
      )
    ).json()) as { tokens: TokenSummary[] }
    expect(listAfterDelete.tokens.map((t) => t.id)).toEqual([token2.id])
  })
})

describe("Agent 令牌调用与停用/删除即时失效", () => {
  it("正常调用 read API，Agent 停用即失效，重新启用恢复，删除即彻底失效", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "runner@example.com")

    // 建 Agent 并签发只读令牌
    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "working-bot" },
      owner
    )
    const bot = (await botRes.json()) as AgentSummary

    const tokenRes = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read" },
      owner
    )
    const issued = (await tokenRes.json()) as IssuedToken

    // 1. 使用该令牌正常调只读 API
    const readRes1 = await request(env, "/api/read/tree", {
      headers: { authorization: `Bearer ${issued.token}` }
    })
    expect(readRes1.status).toBe(200)

    // 2. 停用该 Agent
    const patchDeactivate = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: false },
      owner
    )
    expect(patchDeactivate.status).toBe(200)

    // 停用后令牌立即失效（401 Unauthorized）
    const readResDeactivated = await request(env, "/api/read/tree", {
      headers: { authorization: `Bearer ${issued.token}` }
    })
    expect(readResDeactivated.status).toBe(401)

    // 3. 重新启用该 Agent
    const patchReactivate = await jsonRequest(
      env,
      "PATCH",
      `/api/me/agents/${bot.id}`,
      { isActive: true },
      owner
    )
    expect(patchReactivate.status).toBe(200)

    // 重新启用后令牌恢复可用（200 OK）
    const readResReactivated = await request(env, "/api/read/tree", {
      headers: { authorization: `Bearer ${issued.token}` }
    })
    expect(readResReactivated.status).toBe(200)

    // 4. 彻底删除 Agent
    const deleteRes = await jsonRequest(
      env,
      "DELETE",
      `/api/me/agents/${bot.id}`,
      undefined,
      owner
    )
    expect(deleteRes.status).toBe(200)

    // 删除后令牌立即且永久失效（401 Unauthorized）
    const readResDeleted = await request(env, "/api/read/tree", {
      headers: { authorization: `Bearer ${issued.token}` }
    })
    expect(readResDeleted.status).toBe(401)
  })
})

describe("Agent 令牌空间范围端到端生效模型（双重约束：成员关系 ∩ 令牌范围）", () => {
  it("口径验证：代管签发限 owner 可见空间；实际生效以「Agent 空间成员 ∩ 范围」为准", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "scope-owner@example.com")

    // 1. Owner 拥有两个空间 spaceA 与 spaceB，并在各空间内建一页
    const spaceA = (
      (await (
        await jsonRequest(
          env,
          "POST",
          "/api/spaces",
          { name: "空间甲", description: "" },
          owner
        )
      ).json()) as { id: number }
    ).id

    const spaceB = (
      (await (
        await jsonRequest(
          env,
          "POST",
          "/api/spaces",
          { name: "空间乙", description: "" },
          owner
        )
      ).json()) as { id: number }
    ).id

    // 在空间 A 建一页
    const pageA = (
      (await (
        await jsonRequest(
          env,
          "POST",
          "/api/pages",
          {
            title: "空间甲文章",
            parentId: null,
            spaceId: String(spaceA),
            contentJson: JSON.stringify({
              type: "doc",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "甲" }] }
              ]
            }),
            contentHtml: "<p>甲</p>",
            contentText: "甲"
          },
          owner
        )
      ).json()) as { id: string }
    ).id

    // 在空间 B 建一页
    const pageB = (
      (await (
        await jsonRequest(
          env,
          "POST",
          "/api/pages",
          {
            title: "空间乙文章",
            parentId: null,
            spaceId: String(spaceB),
            contentJson: JSON.stringify({
              type: "doc",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "乙" }] }
              ]
            }),
            contentHtml: "<p>乙</p>",
            contentText: "乙"
          },
          owner
        )
      ).json()) as { id: string }
    ).id

    // 2. Owner 创建 Agent，为 Agent 签发仅限定空间 A 的只读令牌
    const botRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "scoped-agent" },
      owner
    )
    const bot = (await botRes.json()) as AgentSummary

    const tokenRes = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { kind: "read", spaceIds: [spaceA] },
      owner
    )
    const token = (await tokenRes.json()) as IssuedToken

    // 3. 【断言 1】：此时 Agent 尚未加入空间 A（不是空间成员）
    // 即使令牌 scope 包含了 spaceA，拿着令牌读树和读空间列表，也绝对读不到任何内容（返回空）
    const spacesBeforeJoin = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(spacesBeforeJoin.status).toBe(200)
    expect((await spacesBeforeJoin.json()) as { spaces: unknown[] }).toEqual({
      spaces: []
    })

    const treeBeforeJoin = await request(env, "/api/read/tree", {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(treeBeforeJoin.status).toBe(200)
    expect((await treeBeforeJoin.json()) as unknown[]).toEqual([])

    // 读空间 A 的文章亦返回 404（非成员按不存在处理）
    const pageBeforeJoin = await request(env, `/api/read/pages/${pageA}`, {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(pageBeforeJoin.status).toBe(404)

    // 4. 将 Agent 添加为空间 A 的成员（viewer）
    const addMemberRes = await jsonRequest(
      env,
      "POST",
      `/api/spaces/${spaceA}/members`,
      { userId: bot.id, role: "viewer" },
      owner
    )
    expect(addMemberRes.status).toBe(201)

    // 5. 【断言 2】：Agent 加入空间 A 后，令牌针对空间 A 的读能力正式生效！
    const spacesAfterJoin = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(spacesAfterJoin.status).toBe(200)
    const spacesList = (await spacesAfterJoin.json()) as {
      spaces: Array<{ id: number }>
    }
    expect(spacesList.spaces.map((s) => s.id)).toEqual([spaceA])

    const treeAfterJoin = await request(env, "/api/read/tree", {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(treeAfterJoin.status).toBe(200)
    const treeList = (await treeAfterJoin.json()) as Array<{ id: string }>
    expect(treeList.map((p) => p.id)).toEqual([pageA])

    const pageAfterJoin = await request(env, `/api/read/pages/${pageA}`, {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(pageAfterJoin.status).toBe(200)

    // 6. 【断言 3】：将 Agent 也加入空间 B（viewer）
    // 但因为该令牌的 scope 只有 [spaceA]，所以空间 B 依然被范围过滤掉，不会出现在令牌的读取结果中！
    const addMemberB = await jsonRequest(
      env,
      "POST",
      `/api/spaces/${spaceB}/members`,
      { userId: bot.id, role: "viewer" },
      owner
    )
    expect(addMemberB.status).toBe(201)

    const spacesWithB = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${token.token}` }
    })
    const spacesListWithB = (await spacesWithB.json()) as {
      spaces: Array<{ id: number }>
    }
    expect(spacesListWithB.spaces.map((s) => s.id)).toEqual([spaceA]) // 仍然只有 A，B 被 scope 过滤

    const pageBRes = await request(env, `/api/read/pages/${pageB}`, {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(pageBRes.status).toBe(404) // 空间 B 在 scope 之外，404 不泄露

    // 7. 【断言 4】：从空间 A 移除 Agent 成员，令牌在空间 A 的访问立刻失效
    const removeMemberA = await jsonRequest(
      env,
      "DELETE",
      `/api/spaces/${spaceA}/members/${bot.id}`,
      undefined,
      owner
    )
    expect(removeMemberA.status).toBe(200)

    const spacesAfterRemove = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${token.token}` }
    })
    expect(
      ((await spacesAfterRemove.json()) as { spaces: unknown[] }).spaces
    ).toEqual([])
  })

  it("停用或删除人类 owner 后，名下 Agent 令牌立即失效且删除 owner 时级联清理 Agent", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const owner = await userSession(env, admin, "owner-revoke@example.com")
    const ownerMe = (await (
      await jsonRequest(env, "GET", "/api/me", undefined, owner)
    ).json()) as { id: number }

    const createBotRes = await jsonRequest(
      env,
      "POST",
      "/api/me/agents",
      { username: "owner-bound-bot" },
      owner
    )
    expect(createBotRes.status).toBe(201)
    const bot = (await createBotRes.json()) as AgentSummary

    const tokenRes = await jsonRequest(
      env,
      "POST",
      `/api/me/agents/${bot.id}/tokens`,
      { name: "bot-read", kind: "read" },
      owner
    )
    expect(tokenRes.status).toBe(201)
    const { token } = (await tokenRes.json()) as IssuedToken

    // 初始有效
    const beforeDisable = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${token}` }
    })
    expect(beforeDisable.status).toBe(200)

    // 管理员停用人类 owner → Agent 令牌立刻 401
    const disableRes = await jsonRequest(
      env,
      "PUT",
      `/api/admin/users/${ownerMe.id}`,
      { isActive: false },
      admin
    )
    expect(disableRes.status).toBe(200)

    const afterDisable = await request(env, "/api/read/spaces", {
      headers: { authorization: `Bearer ${token}` }
    })
    expect(afterDisable.status).toBe(401)

    // 管理员删除人类 owner → 名下 Agent 账号被级联删除
    const deleteRes = await jsonRequest(
      env,
      "DELETE",
      `/api/admin/users/${ownerMe.id}`,
      undefined,
      admin
    )
    expect(deleteRes.status).toBe(200)

    const profileRes = await jsonRequest(
      env,
      "GET",
      `/api/users/${bot.id}/profile`,
      undefined,
      admin
    )
    expect(profileRes.status).toBe(404)
  })
})
