import { describe, expect, it } from "vitest"
import {
  adminSession,
  initializedContext,
  jsonRequest,
  userSession
} from "./support/app"

interface SearchResult {
  query: string
  results: Array<{
    pageId: string
    title: string
    snippet: string
    ancestors: Array<{ id: number; title: string }>
    updatedAt: string
    spaceId: string
    spaceName: string
  }>
}

async function createPage(
  env: Parameters<typeof adminSession>[0],
  cookie: string,
  title: string,
  contentText: string,
  spaceId?: string
) {
  const res = await jsonRequest(
    env,
    "POST",
    "/api/pages",
    {
      title,
      ...(spaceId ? { spaceId } : {}),
      parentId: null,
      contentJson: JSON.stringify({ type: "doc" }),
      contentHtml: `<p>${contentText}</p>`,
      contentText
    },
    cookie
  )
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string; title: string }
}

async function createChildPage(
  env: Parameters<typeof adminSession>[0],
  cookie: string,
  title: string,
  contentText: string,
  parentId: string,
  spaceId?: string
) {
  const res = await jsonRequest(
    env,
    "POST",
    "/api/pages",
    {
      title,
      ...(spaceId ? { spaceId } : {}),
      parentId,
      contentJson: JSON.stringify({ type: "doc" }),
      contentHtml: `<p>${contentText}</p>`,
      contentText
    },
    cookie
  )
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string; title: string }
}

async function search(
  env: Parameters<typeof adminSession>[0],
  cookie: string,
  query: string,
  limit?: number,
  spaceId?: number | string
): Promise<SearchResult> {
  const res = await jsonRequest(
    env,
    "GET",
    `/api/search?q=${encodeURIComponent(query)}${limit ? `&limit=${limit}` : ""}${spaceId !== undefined ? `&spaceId=${encodeURIComponent(String(spaceId))}` : ""}`,
    undefined,
    cookie
  )
  expect(res.status).toBe(200)
  return (await res.json()) as SearchResult
}

describe("搜索：CJK 两字命中、改名/改文更新、软删排除", () => {
  it("保存后可用两字中文搜到，片段为纯文本", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(
      env,
      admin,
      "团队知识库",
      "这是团队协作与知识沉淀的正文内容"
    )

    const result = await search(env, admin, "团队")
    expect(result.query).toBe("团队")
    expect(result.results.map((item) => item.pageId)).toEqual([page.id])
    expect(result.results[0].title).toBe("团队知识库")
    expect(result.results[0].snippet).toContain("团队")
    expect(result.results[0].snippet).not.toContain("<")
  })

  it("拉丁词按前缀命中", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    await createPage(env, admin, "API Guide", "ciki search works fine")

    const result = await search(env, admin, "cik")
    expect(result.results).toHaveLength(1)
    expect(result.results[0].title).toBe("API Guide")
  })

  it("改名/改文后索引更新；不再匹配旧内容", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(env, admin, "旧标题", "旧的正文内容")
    expect((await search(env, admin, "旧标题")).results).toHaveLength(1)

    const update = await jsonRequest(
      env,
      "PUT",
      `/api/pages/${page.id}`,
      {
        title: "新标题",
        contentJson: JSON.stringify({ type: "doc" }),
        contentHtml: "<p>新的正文</p>",
        contentText: "新的正文"
      },
      admin
    )
    expect(update.status).toBe(200)

    expect((await search(env, admin, "旧标题")).results).toHaveLength(0)
    expect((await search(env, admin, "新标题")).results).toHaveLength(1)
    expect((await search(env, admin, "新的正文")).results).toHaveLength(1)
  })

  it("软删后不出现；恢复后重现", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(env, admin, "可恢复页面", "可恢复的正文")

    await jsonRequest(env, "DELETE", `/api/pages/${page.id}`, undefined, admin)
    expect((await search(env, admin, "可恢复页面")).results).toHaveLength(0)

    await jsonRequest(
      env,
      "POST",
      `/api/pages/${page.id}/restore`,
      undefined,
      admin
    )
    expect((await search(env, admin, "可恢复页面")).results).toHaveLength(1)
  })

  it("空词或只有标点返回空结果", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    expect((await search(env, admin, "   ")).results).toEqual([])
    expect((await search(env, admin, "!!!")).results).toEqual([])
  })
})

describe("搜索：片段与标题必须是纯文本", () => {
  it("恶意 contentText / title 不会以 HTML 形式回显", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    await createPage(
      env,
      admin,
      "团队页面",
      "<img src=x onerror=alert(1)>团队知识"
    )

    const result = await search(env, admin, "团队")
    expect(result.results).toHaveLength(1)
    const hit = result.results[0]
    expect(hit.snippet).not.toContain("<")
    expect(hit.snippet).not.toContain(">")
    expect(hit.snippet).not.toContain("onerror")
    expect(hit.snippet).toContain("团队知识")
    expect(hit.title).not.toContain("<")
  })
})

describe("搜索：空间过滤与标注", () => {
  it("非成员空间的命中不出现；成员结果带 spaceId/spaceName", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const user = await userSession(env, admin)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "机密空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }

    const pageRes = await jsonRequest(
      env,
      "POST",
      "/api/pages",
      {
        title: "机密标题",
        spaceId: space.id,
        parentId: null,
        contentJson: JSON.stringify({ type: "doc" }),
        contentHtml: "<p>专属关键词</p>",
        contentText: "专属关键词"
      },
      admin
    )
    expect(pageRes.status).toBe(201)

    const invisible = await search(env, user, "专属关键词")
    expect(invisible.results).toEqual([])
    expect(JSON.stringify(invisible)).not.toContain("机密标题")

    const visible = await search(env, admin, "专属关键词")
    expect(visible.results).toHaveLength(1)
    expect(visible.results[0]).toMatchObject({
      title: "机密标题",
      spaceId: space.id,
      spaceName: "机密空间"
    })
  })
})

describe("搜索：新建页的索引行按页面 id 写入", () => {
  it("先保存一页让版本 rowid 与页面 id 错位，再新建的页面仍按自己的标题搜到自己", async () => {
    const { env, db } = await initializedContext()
    const admin = await adminSession(env)
    const older = await createPage(env, admin, "旧页面", "旧的正文")
    // 保存一次：该页产生第二条版本，此后新建页面的版本 rowid 会领先于页面 id。
    const saved = await jsonRequest(
      env,
      "PUT",
      `/api/pages/${older.id}`,
      {
        title: "旧页面",
        contentJson: JSON.stringify({ type: "doc" }),
        contentHtml: "<p>旧的正文改</p>",
        contentText: "旧的正文改"
      },
      admin
    )
    expect(saved.status).toBe(200)
    const fresh = await createPage(env, admin, "新页面", "新的正文")

    // 新页按自己的标题搜到自己，且只命中自己。
    expect(
      (await search(env, admin, "新页面")).results.map((hit) => hit.pageId)
    ).toEqual([fresh.id])
    // 旧页仍按自己的标题搜到自己。
    expect(
      (await search(env, admin, "旧页面")).results.map((hit) => hit.pageId)
    ).toEqual([older.id])

    // 索引行的 page_id 必须等于真实页面 id，且没有指向不存在页面的行。
    const rows = db.db
      .prepare("SELECT page_id FROM ciki_pages_fts")
      .all() as Array<{ page_id: number }>
    expect(
      rows.map((row) => Number(row.page_id)).sort((a, b) => a - b)
    ).toEqual([Number(older.id), Number(fresh.id)].sort((a, b) => a - b))
    const orphans = db.db
      .prepare(
        "SELECT COUNT(*) AS count FROM ciki_pages_fts WHERE page_id NOT IN (SELECT id FROM ciki_pages)"
      )
      .get() as { count: number }
    expect(orphans.count).toBe(0)
  })
})

describe("搜索：纯数字按页面编号置顶", () => {
  it("编号命中置顶，即使标题与正文都不含这串数字", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(env, admin, "发布流程", "与编号无关的正文")

    const result = await search(env, admin, page.id)
    expect(result.results.map((item) => item.pageId)).toEqual([page.id])
    expect(result.results[0]).toMatchObject({
      title: "发布流程",
      spaceName: "默认空间"
    })

    // 置顶不越界：总数仍不超过 limit
    const single = await search(env, admin, page.id, 1)
    expect(single.results.map((item) => item.pageId)).toEqual([page.id])
  })

  it("与 FTS 命中重合时只出现一次，且编号命中在最前", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const target = await createPage(env, admin, "周会纪要", "无关正文")
    // 标题里带上目标页的编号：这条会被 FTS 词法命中，编号查也命中
    const other = await createPage(
      env,
      admin,
      `${target.id} 号笔记`,
      "编号出现在标题里"
    )

    const result = await search(env, admin, target.id)
    const ids = result.results.map((item) => item.pageId)
    expect(ids[0]).toBe(target.id)
    expect(ids.filter((id) => id === target.id)).toHaveLength(1)
    expect(ids).toContain(other.id)
  })

  it("无权空间的页面按编号也查不到", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const user = await userSession(env, admin)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "机密空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }
    const secret = await createPage(
      env,
      admin,
      "机密编号页",
      "专属正文",
      space.id
    )

    const invisible = await search(env, user, secret.id)
    expect(invisible.results).toEqual([])
    expect(JSON.stringify(invisible)).not.toContain("机密编号页")

    const visible = await search(env, admin, secret.id)
    expect(visible.results[0]).toMatchObject({
      pageId: secret.id,
      title: "机密编号页",
      spaceName: "机密空间"
    })
  })

  it("已软删的页面按编号查不到", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(env, admin, "待删除页", "待删除正文")

    await jsonRequest(env, "DELETE", `/api/pages/${page.id}`, undefined, admin)
    const result = await search(env, admin, page.id)
    expect(result.results.map((item) => item.pageId)).not.toContain(page.id)
  })

  it("非数字查询不受编号规则影响", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const first = await createPage(env, admin, "部署手册", "部署的正文")
    const second = await createPage(env, admin, "部署记录", "部署的历史")

    const result = await search(env, admin, "部署")
    expect(result.results.map((item) => item.pageId).sort()).toEqual(
      [first.id, second.id].sort()
    )
  })
})

describe("搜索：可选 spaceId 过滤", () => {
  it("默认未传 spaceId 时搜索全部可见空间（跨空间命中）", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "工程空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }

    const pageDefault = await createPage(
      env,
      admin,
      "通用架构指南",
      "默认空间里的微服务架构"
    )
    const pageCustom = await createPage(
      env,
      admin,
      "专项架构指南",
      "工程空间里的存储架构",
      space.id
    )

    const result = await search(env, admin, "架构")
    expect(result.results).toHaveLength(2)
    const ids = result.results.map((item) => item.pageId)
    expect(ids).toContain(pageDefault.id)
    expect(ids).toContain(pageCustom.id)
  })

  it("传合法 spaceId 时结果仅限该空间页面", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "研发空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }

    const defaultPage = await createPage(
      env,
      admin,
      "规范总则",
      "默认空间团队规范"
    )
    const spacePage = await createPage(
      env,
      admin,
      "研发规范",
      "研发空间团队规范",
      space.id
    )

    const defaultOnly = await search(env, admin, "规范", undefined, 1)
    expect(defaultOnly.results.map((item) => item.pageId)).toEqual([
      defaultPage.id
    ])
    expect(defaultOnly.results[0].spaceName).toBe("默认空间")

    const spaceOnly = await search(env, admin, "规范", undefined, space.id)
    expect(spaceOnly.results.map((item) => item.pageId)).toEqual([spacePage.id])
    expect(spaceOnly.results[0].spaceName).toBe("研发空间")
  })

  it("编号精确查 + 选了编号所属空间置顶，选了其他空间则不置顶、不出现", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "运维空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }

    const targetPage = await createPage(
      env,
      admin,
      "服务器巡检",
      "无编号正文",
      space.id
    )

    // 选了编号所属空间：置顶命中
    const hit = await search(env, admin, targetPage.id, undefined, space.id)
    expect(hit.results.map((item) => item.pageId)).toEqual([targetPage.id])
    expect(hit.results[0].title).toBe("服务器巡检")

    // 选了默认空间：该编号不出现、不置顶
    const miss = await search(env, admin, targetPage.id, undefined, 1)
    expect(miss.results).toEqual([])
  })

  it("纯数字编号在其他空间有编号而在目标空间有 FTS 命中时正确定向", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "安全空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }

    const pageInDefault = await createPage(env, admin, "基础配置", "无编号内容")
    const pageInSpace = await createPage(
      env,
      admin,
      `${pageInDefault.id} 号应急响应`,
      "标题包含默认空间页面的编号",
      space.id
    )

    // 搜索安全空间：pageInDefault 不出现，pageInSpace 由 FTS 命中
    const inSpace = await search(
      env,
      admin,
      pageInDefault.id,
      undefined,
      space.id
    )
    expect(inSpace.results.map((item) => item.pageId)).toEqual([pageInSpace.id])

    // 搜索默认空间：pageInDefault 编号置顶，pageInSpace 不出现
    const inDefault = await search(env, admin, pageInDefault.id, undefined, 1)
    expect(inDefault.results.map((item) => item.pageId)).toEqual([
      pageInDefault.id
    ])
  })

  it("不可见空间的 spaceId 传参返回空结果，不泄露标题与片段", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const user = await userSession(env, admin)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "机密私密空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const secretSpace = (await spaceRes.json()) as { id: string }

    const secretPage = await createPage(
      env,
      admin,
      "核心商业机密",
      "机密正文数据与审计日志",
      secretSpace.id
    )

    // 普通用户传不可见空间的 spaceId（无论是 FTS 查词还是精确查编号）
    const ftsResult = await search(
      env,
      user,
      "商业机密",
      undefined,
      secretSpace.id
    )
    expect(ftsResult.results).toEqual([])
    expect(JSON.stringify(ftsResult)).not.toContain("核心商业机密")

    const exactResult = await search(
      env,
      user,
      secretPage.id,
      undefined,
      secretSpace.id
    )
    expect(exactResult.results).toEqual([])
    expect(JSON.stringify(exactResult)).not.toContain("核心商业机密")

    // 管理员传该 spaceId 可见
    const adminResult = await search(
      env,
      admin,
      "商业机密",
      undefined,
      secretSpace.id
    )
    expect(adminResult.results.map((item) => item.pageId)).toEqual([
      secretPage.id
    ])
  })

  it("宽容解析：未传、空串、非法字符串、0、负数退化为全部可见空间，不报 400", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "测试空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }

    const page1 = await createPage(env, admin, "测试用例A", "正文内容A")
    const page2 = await createPage(
      env,
      admin,
      "测试用例B",
      "正文内容B",
      space.id
    )

    const invalidInputs = ["", "   ", "abc", "0", "-1", "1.5", "01"]
    for (const invalid of invalidInputs) {
      const res = await search(env, admin, "测试用例", undefined, invalid)
      const ids = res.results.map((item) => item.pageId)
      expect(ids).toContain(page1.id)
      expect(ids).toContain(page2.id)
    }
  })
})

describe("搜索：祖先链 ancestors 与空正文片段", () => {
  it("有父页的结果给出根到直接父页的完整祖先链", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const root = await createPage(env, admin, "根页面", "根正文")
    const mid = await createChildPage(env, admin, "中间页", "中间正文", root.id)
    const leaf = await createChildPage(env, admin, "叶子页", "叶子正文", mid.id)

    const result = await search(env, admin, "叶子页")
    expect(result.results.map((item) => item.pageId)).toEqual([leaf.id])
    expect(result.results[0].ancestors).toEqual([
      { id: Number(root.id), title: "根页面" },
      { id: Number(mid.id), title: "中间页" }
    ])
  })

  it("顶层页 ancestors 为空数组", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    await createPage(env, admin, "顶层页", "顶层正文")

    const result = await search(env, admin, "顶层页")
    expect(result.results).toHaveLength(1)
    expect(result.results[0].ancestors).toEqual([])
  })

  it("同名页可凭 ancestors 区分归属", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const parentA = await createPage(env, admin, "父甲", "甲正文")
    const parentB = await createPage(env, admin, "父乙", "乙正文")
    const childA = await createChildPage(
      env,
      admin,
      "同名页",
      "子甲正文",
      parentA.id
    )
    const childB = await createChildPage(
      env,
      admin,
      "同名页",
      "子乙正文",
      parentB.id
    )

    const result = await search(env, admin, "同名页")
    const byId = new Map(result.results.map((item) => [item.pageId, item]))
    expect(byId.get(childA.id)?.ancestors).toEqual([
      { id: Number(parentA.id), title: "父甲" }
    ])
    expect(byId.get(childB.id)?.ancestors).toEqual([
      { id: Number(parentB.id), title: "父乙" }
    ])
  })

  it("编号置顶命中同样带 ancestors，空间过滤后不变", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)

    const spaceRes = await jsonRequest(
      env,
      "POST",
      "/api/spaces",
      { name: "祖先空间" },
      admin
    )
    expect(spaceRes.status).toBe(201)
    const space = (await spaceRes.json()) as { id: string }
    const root = await createPage(env, admin, "空间根", "根正文", space.id)
    const child = await createChildPage(
      env,
      admin,
      "空间子页",
      "子正文",
      root.id,
      space.id
    )

    const exact = await search(env, admin, child.id, undefined, space.id)
    expect(exact.results[0]).toMatchObject({
      pageId: child.id,
      ancestors: [{ id: Number(root.id), title: "空间根" }]
    })
  })

  it("空正文页面命中标题时片段为空，不重复标题", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(env, admin, "空正文父页", "")

    const result = await search(env, admin, "空正文父页")
    expect(result.results.map((item) => item.pageId)).toEqual([page.id])
    expect(result.results[0].snippet).toBe("")
  })

  it("空正文页面被编号置顶命中时置顶在、片段为空", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(env, admin, "空正文编号页", "")

    const result = await search(env, admin, page.id)
    expect(result.results[0].pageId).toBe(page.id)
    expect(result.results[0].snippet).toBe("")
  })

  it("FTS5 防护：含 NUL 字节不 500，独立标点词（- / &）不归零正常多词搜索", async () => {
    const { env } = await initializedContext()
    const admin = await adminSession(env)
    const page = await createPage(
      env,
      admin,
      "API Guide",
      "Authentication and Foo Bar reference"
    )

    // NUL 字节不能抛 500
    const nulOnly = await jsonRequest(
      env,
      "GET",
      "/api/search?q=%00",
      undefined,
      admin
    )
    expect(nulOnly.status).toBe(200)
    expect(await nulOnly.json()).toEqual({ query: "\u0000", results: [] })

    const nulInside = await jsonRequest(
      env,
      "GET",
      "/api/search?q=API%00Guide",
      undefined,
      admin
    )
    expect(nulInside.status).toBe(200)

    // 独立连字符/符号不把多词 AND 搜成 0 条
    const withDash = await search(env, admin, "API - Guide")
    expect(withDash.results.map((item) => item.pageId)).toContain(page.id)
    const withAmp = await search(env, admin, "Foo & Bar")
    expect(withAmp.results.map((item) => item.pageId)).toContain(page.id)
  })
})
