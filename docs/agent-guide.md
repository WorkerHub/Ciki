> 契约版本：{{CONTRACT_VERSION}} | 构建版本：{{BUILD_VERSION}}

# Ciki Agent 接入与操作指引

本指引面向使用 API 令牌与 Ciki 实例对接的自动化 Agent（如写文档、维护知识库的智能体）。只需获取目标 Ciki 实例的公网访问地址（下文以 `https://ciki.example.com` 示例）以及被授予相应权限的 API 令牌（Token），即可通过标准 HTTP API 完成空间读取、页面创作、文件上传与页尾评论。

---

## 一、接入与鉴权

### 1.1 携带令牌

所有令牌请求必须在 HTTP Header 中携带 Bearer 令牌：

```http
Authorization: Bearer <你的_API_TOKEN>
```

### 1.2 令牌类型与权限边界

Ciki 采用专表与职责分离设计，API 令牌分为两种类型（`kind`）：

- **只读令牌（`read`）**：仅可调用 `/api/read/*` 系列端点。
- **读写令牌（`write`）**：可调用 `/api/write/*` 系列端点，以及支持 Agent 操作的评论写端点（`/api/pages/:id/comments*`）。

> [!IMPORTANT]
> 令牌类型严格隔离：只读令牌无法调用写端点；导入令牌或交互式会话 Cookie 也无法访问 `/api/read/*` 或 `/api/write/*`。

### 1.3 权限校验链（一句话版）

每次请求的权限校验依次执行：**请求携带有效令牌 → 解析归属账号（必须有效且已启用） → 校验空间是否在令牌允许范围（`token_space_scopes`） → 校验归属账号在目标空间的角色**（读操作需成员角色 `read` 及以上；写操作需 `editor` 及以上）。任何一环不满足均直接响应 `404 Not Found`，不泄露空间或页面的存在性。

---

## 二、读接口（只读端点）

使用只读或读写令牌，通过 `/api/read/*` 查询文档内容与结构。

### 2.0 令牌身份自查

- **请求**：`GET /api/read/me`
- **响应示例**：返回当前令牌的操作身份（含 Agent 归属）、令牌类型与空间范围，以及可见空间与各自角色：
```json
{
  "user": {
    "id": 2,
    "username": "muse",
    "kind": "agent",
    "role": "user",
    "owner_user_id": 1,
    "owner_username": "pama"
  },
  "token": {
    "id": 5,
    "kind": "write",
    "name": "Muse Token",
    "space_ids": null
  },
  "spaces": [
    { "id": 1, "name": "工程技术", "slug": "engineering", "role": "editor" }
  ]
}
```

### 2.1 获取可见空间列表

- **请求**：`GET /api/read/spaces`
- **响应示例**：
```json
{
  "spaces": [
    { "id": 1, "name": "工程技术", "slug": "engineering" },
    { "id": 2, "name": "产品规划", "slug": "product" }
  ]
}
```

### 2.2 获取页面树

- **请求**：`GET /api/read/tree?space_id=1&parent_id=101&updated_after=2026-12-01T00:00:00Z`（`space_id`、`parent_id` 子树、`updated_after` 增量拉取均可选）
- **响应示例**：返回未删除页面的扁平列表，调用方通过 `parent_id` 组装父子层级：
```json
[
  {
    "id": 101,
    "title": "架构总览",
    "parent_id": null,
    "space_id": 1,
    "sort_order": 0,
    "updated_at": "2026-11-26T08:00:00.000Z"
  },
  {
    "id": 102,
    "title": "服务清单",
    "parent_id": 101,
    "space_id": 1,
    "sort_order": 1,
    "updated_at": "2026-11-26T08:30:00.000Z"
  }
]
```

### 2.3 全文检索

- **请求**：`GET /api/read/search?q=架构设计&space_id=1&limit=20&offset=0`（`limit` 1–50 默认 20，`offset` 默认 0；响应头附带 `X-Has-More`、`X-Limit`、`X-Offset`）
- **响应示例**：返回匹配的页面（含 `space_id`）及纯文本匹配摘要（`snippet`，不含 HTML，由调用方自行高亮）：
```json
[
  {
    "id": 101,
    "space_id": 1,
    "title": "架构总览",
    "snippet": "本文介绍系统的整体…",
    "updated_at": "2026-11-26T08:00:00.000Z"
  }
]
```

### 2.4 获取页面正文详情

- **请求**：`GET /api/read/pages/:id`
- **默认响应**：返回元数据（含 `version_no`、`markdown_writable`、`rich_node_types`，语义与 MCP `get_page` 对齐）与只读 Markdown（`markdown` 字段）：
```json
{
  "id": 101,
  "title": "架构总览",
  "parent_id": null,
  "space_id": 1,
  "sort_order": 0,
  "version_no": 3,
  "markdown_writable": true,
  "rich_node_types": [],
  "created_at": "2026-11-20T00:00:00.000Z",
  "updated_at": "2026-11-26T08:00:00.000Z",
  "markdown": "## 架构设计\n\n系统由以下核心模块组成…"
}
```

- **获取 TipTap JSON 正文**：编辑或修改页面前，附带参数 `?format=json`：
  `GET /api/read/pages/:id?format=json`
  响应包含完整 `content_json` 字符串以及 `version_no`、`markdown_writable`、`rich_node_types`。

### 2.5 获取页面评论列表

- **请求**：`GET /api/read/pages/:id/comments?limit=50&offset=0`（`limit` 1–200 默认 50，`offset` 默认 0）
- **响应示例**：按时间升序返回未删除评论：
```json
{
  "comments": [
    {
      "id": 1,
      "parent_id": null,
      "author_id": 2,
      "author_name": "alice",
      "is_agent": false,
      "owner_name": null,
      "via_client_name": null,
      "body_markdown": "补充了并发保护说明",
      "created_at": "2026-12-30T01:00:00.000Z",
      "edited_at": null
    }
  ],
  "limit": 50,
  "offset": 0,
  "has_more": false
}
```

### 2.6 获取页面版本历史

- **请求**：`GET /api/read/pages/:id/versions?limit=20&offset=0&include_content=1&format=markdown`
- 支持已软删除页面（供恢复前核对），`limit` 1–50 默认 20，响应头带 `X-Has-More` / `X-Limit` / `X-Offset`。
- 默认不带正文；`include_content=1` 时附带正文（`format=json` 切 TipTap JSON）。

### 2.7 获取回收站列表

- **请求**：`GET /api/read/trash?space_id=1&limit=20&offset=0`
- 分页返回可见空间内的已软删除页面子树根（含 `deleted_at`、`deleted_by`、`deleted_by_name`、`child_count`），响应头带 `X-Has-More` / `X-Limit` / `X-Offset`。

### 2.8 获取页面变更通知流

- **请求**：`GET /api/read/changes?since=2026-12-29T00:00:00Z&limit=20`（续页传 `&cursor=<next_cursor>`）
- 返回 `since` 之后的可见空间变更事件（`created` / `updated` / `moved` / `deleted` / `restored`），按时间与单调 ID 升序排列；使用 `next_cursor` 翻页不重不漏。
- 保留期 30 天，超出返回 `410`（`code: "RETENTION_EXCEEDED"`）。

### 2.9 获取页面渲染预览 HTML

- **请求**：`GET /api/read/pages/:id/preview`（仅 API 侧，无 MCP 工具）
- 返回 `Content-Type: text/html; charset=utf-8` 的内联样式自包含 HTML，供 Agent 自检标题、表格与图片结构；`excalidraw` 与 `htmlEmbed` 渲染为带类型标注的占位块。
- 响应附带严格 `Content-Security-Policy: sandbox`（不带 `allow-scripts`）与 `X-Content-Type-Options: nosniff`；无权或已删页面返回 404。

---

## 三、写接口（建页与改页）

使用读写令牌，通过 `/api/write/*` 执行创作与维护。请求体与响应字段统一为 `snake_case`。

### 3.1 创建页面

- **请求**：`POST /api/write/pages`
- **请求体**：
```json
{
  "space_id": 1,
  "parent_id": null,
  "title": "新特性设计方案",
  "content_json": {
    "type": "doc",
    "content": [
      {
        "type": "paragraph",
        "content": [{ "type": "text", "text": "本方案详细说明新特性设计。" }]
      }
    ]
  }
}
```
`space_id` 省略时将落入实例的默认空间；`parent_id` 省略时位于空间根级。成功返回 201 及元数据信息。

### 3.2 修改页面（含乐观锁）

- **请求**：`PUT /api/write/pages/:id`
- **请求体**：`{"content_json": ..., "expected_version_no": 3}` 或 `{"title": "新标题", "expected_updated_at": "..."}`。
  - 支持可选乐观锁 `expected_version_no`（正整数，首选）与 `expected_updated_at`（ISO 时间串）；不匹配时返回 `409 Conflict`（`code: "VERSION_CONFLICT"`，附 `current_version_no` 与 `current_updated_at`）且不修改页面。
  - 纯改标题同样会写入一条版本记录并递增 `version_no`（与 MCP `update_page` 对齐）。
  - 响应返回包含最新 `version_no` 的页面元数据。

> [!CAUTION]
> **写操作铁律**：
> 1. **整篇覆盖只传 `content_json`，禁止走 Markdown 中转**：`PUT /api/write/pages/:id` 不收 Markdown；如需在文末追加内容（尤其对含画布/Embed 的富节点页），请使用 `POST /api/write/pages/:id/append`。
> 2. **更新标题**：仅当确实需要重命名时才传入 `title`；省略 `title` 时服务端自动沿用现存标题。
> 3. **安全操作步骤**：写入前先读回 `version_no`，携带 `expected_version_no` 防止覆盖他人并发编辑。

### 3.3 文末追加内容

- **请求**：`POST /api/write/pages/:id/append`
- **请求体**：传 `markdown`（非空字符串）或 `content_json`（TipTap 块节点、节点数组或 `doc`）二选一，支持可选 `expected_version_no` / `expected_updated_at`。
- 不触碰既有节点，含 `excalidraw` / `htmlEmbed` / 合并表格等富节点的页面均可安全追加；返回含最新 `version_no` 的页面元数据。

### 3.4 移动页面（支持跨空间）

- **请求**：`POST /api/write/pages/:id/move`
- **请求体**：`{"parent_id": 2, "index": 0, "space_id": 1, "expected_version_no": 3}`
  跨空间移动要求源与目标空间均在令牌权限范围内且有写权限（无权限返回 404 不泄露存在性）；`index` 为目标父级下从 0 起算的同级序号。
- **响应**：`{"success": true, "id": 101, "space_id": 1, "parent_id": 2, "sort_order": 0, "updated_at": "..."}`。

### 3.5 软删除页面

- **请求**：`DELETE /api/write/pages/:id`
  页面将被移入空间回收站，其子页面一并被软删除，可在站内回收站中恢复。

### 3.6 批量移动与批量删除

- **批量移动**：`POST /api/write/pages/batch-move`，请求体 `{"items": [{"id": 101, "space_id": 2, "parent_id": null, "index": 0}, ...]}`（单批最多 100 项）。
- **批量软删**：`POST /api/write/pages/batch-delete`，请求体 `{"ids": [101, 102]}`（单批最多 100 项）。
- 均按提交顺序逐项执行，部分失败不回滚已成功项，响应 `{"results": [...]}` 逐项返回成败与原因。

### 3.7 创建空间

- **请求**：`POST /api/write/spaces`
- **鉴权要求**：仅**不限范围**（`spaceIds` 为 `null`）的 write 令牌可调用，新空间归属令牌所属账号并自动成为空间管理员；受限令牌回 403 Forbidden；read 令牌与导入令牌回 401。
- **请求体**：
```json
{
  "name": "新建知识库空间",
  "slug": "optional-custom-slug",
  "description": "可选的空间描述"
}
```
（兼容 `title` 字段作为 `name` 别名；`slug` 可选，传入时冲突返回 409 `SPACE_SLUG_TAKEN`，省略时由服务端自动派生并保证唯一。）

- **响应**：201 Created
```json
{
  "id": 2,
  "slug": "optional-custom-slug",
  "title": "新建知识库空间",
  "name": "新建知识库空间"
}
```

### 3.8 恢复历史版本

- **请求**：`POST /api/write/pages/:id/versions/:version_no/restore`
- 请求体可选 `{"expected_version_no": 3}` / `{"expected_updated_at": "..."}`。恢复本身生成新版本记录（不回滚 `version_no`），返回最新 `version_no`、`updated_at`、`url`、`deleted`；对已软删页恢复版本不自动取消软删。

### 3.9 回收站恢复与彻底删除

- **恢复页面**：`POST /api/write/pages/:id/restore`（恢复整棵子树；原父页缺失或已删时恢复至原空间根级并返回 `restored_to_root: true`）。
- **彻底删除（不可逆）**：`DELETE /api/write/pages/:id/permanent`（仅对已软删除页面有效，未删页面返回 409 `PAGE_NOT_DELETED`；连带清理版本与评论，返回 `deleted_count`）。

### 3.10 复制页面与子树

- **请求**：`POST /api/write/pages/:id/duplicate`
- 请求体可选 `{"include_subtree": false, "title": "原标题 副本", "space_id": 1, "parent_id": null, "index": 0}`。直接复制 TipTap JSON（不经 Markdown 中转），富节点完整保留，不复制 R2 对象与评论；返回新根页元数据（`version_no: 1`）、`url` 与 `copied_count`。

---

## 四、文件与 Embed 上传

所有上传接口均使用 `multipart/form-data`，表单字段名必须固定为 `file`。

### 4.1 三类上传入口与 Key 规则

| 资源类型            | 上传端点                       | 接受文件类型                             | 单文件上限                             | 返回 Key 规范        |
| ------------------- | ------------------------------ | ---------------------------------------- | -------------------------------------- | -------------------- |
| **正文图片**        | `POST /api/write/files`        | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` | 默认 10MB，可在系统管理配置（1–100MB） | `pages/<uuid>.<ext>` |
| **画布场景 JSON**   | `POST /api/write/files`        | `.json`（Excalidraw 场景文件）           | 2 MB                                   | `pages/<uuid>.json`  |
| **Embed 嵌入 HTML** | `POST /api/write/files/embeds` | `.html`                                  | 1 MB                                   | `embeds/<uuid>.html` |

### 4.2 响应格式

上传成功返回 201 及以下四字段结构：

```json
{
  "key": "pages/550e8400-e29b-41d4-a716-446655440000.png",
  "url": "/api/files/pages/550e8400-e29b-41d4-a716-446655440000.png",
  "contentType": "image/png",
  "size": 18230
}
```

### 4.3 文件读回与授权规则（引用授权与上传者授权）

通过 `GET /api/read/files/:key` 读取文件（支持正文图片、画布场景 JSON 及 Embed 嵌入 HTML，key 须匹配 `pages/<uuid>.<ext>` 或 `embeds/<uuid>.html` 等合法形状）时，服务端支持两条并列授权（任一成立即放行）：

1. **引用授权**：该 key 被至少一个未删页面引用，且当前令牌所属账号对该页面所在空间有读权限，且该空间在令牌授权范围内；
2. **上传者授权**：对象元数据 `uploaderId` 等于当前令牌主人 userId（覆盖尚未被任何页面引用的暂存文件，如刚上传待插入的场景文件）。

头像文件（`avatars/`）不走引用授权。若两条均不成立或 key 形状不合法，接口一律返回 404，不泄露文件是否存在。

Embed 文件读回的 `Content-Type` 为 `application/octet-stream`，返回字节即 R2 原文件真身（无 CF challenge 注入），Agent 按字节原样重传即可。

---

## 五、画布写入规范（两步法）

Agent 向页面插入 Excalidraw 画布时，采用标准**两步法写入**，无需在本地生成或上传预览图片：

1. **第一步**：调用 `POST /api/write/files` 上传 `.json` 场景文件，获取 `sceneKey`（例如 `pages/1b3e5a7d-890f-4e3b-b21c-4f8a9e0d1c2b.json`）。
2. **第二步**：在 `content_json` 中构造 `excalidraw` 节点，**直接省略 `previewKey`**（或置为 `null`）：
```json
{
  "type": "excalidraw",
  "attrs": {
    "sceneKey": "pages/1b3e5a7d-890f-4e3b-b21c-4f8a9e0d1c2b.json"
  }
}
```
阅读态下，Ciki 网页端会在浏览器端按标准尺寸（2x、带背景）自动现场渲染，并将生成的 `previewKey` 回填至服务端，无需外部 Agent 打包无头浏览器。

### 5.1 校验规则与兼容性

- **`sceneKey` 必填**：必须严格匹配正则 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$`，缺失或格式非法回 400 `code:"INVALID_CONTENT_JSON"`。
- **`previewKey` 可选**：推荐直接省略（或置为 `null` / 空串）；若调用方已自行渲染并携带，必须匹配正则 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$`，服务端继续完全兼容接收、直接落库；格式非法同样回 400 `code:"INVALID_CONTENT_JSON"`。

---

## 六、Embed 作者契约

通过 `POST /api/write/files/embeds` 上传并在正文中引用的 HTML 嵌入部件，需遵循以下平台契约：

### 6.1 单文件自包含与安全沙箱

- 嵌入页面运行于 `sandbox allow-scripts` 隔离沙箱中，无法读取宿主 Cookie 或发起同源 API 请求。
- 嵌入文件必须单文件自包含：脚本与样式内联，图片与字体采用 `data:` 或 `blob:` 格式内联。
- 高度自适应：Ciki 会在下发 HTML 时注入高度上报脚本，根据内容尺寸自动伸缩 iframe 高度，作者无需手写高度上报逻辑。

### 6.2 主题跟随协议

嵌入部件支持随 Ciki 主题（风格与明暗）实时切换：

1. **URL 参数（首帧直出）**：父页在加载 iframe 时会在 `src` 中追加参数 `?mode=<light|dark>&style=<nova|paper|natural|eink|notion|sketch>`。
2. **DOM 契约**：页面启动时应解析参数，并设置根元素：
   - 风格：`document.documentElement.setAttribute("data-theme", "nova" | "paper" | "natural" | "eink" | "notion" | "sketch")`
   - 明暗：暗色时添加 `.dark` 类（`document.documentElement.classList.add("dark")`），浅色时移除。
3. **实时消息监听**：监听宿主下发的 postMessage 消息更新主题：
```javascript
window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return
  const data = event.data
  if (data?.type === "ciki-embed-theme") {
    // data.mode: "light" | "dark"
    // data.style: "nova" | "paper" | "natural" | "eink" | "notion" | "sketch"
    document.documentElement.setAttribute("data-theme", data.style)
    document.documentElement.classList.toggle("dark", data.mode === "dark")
  }
})
```
> [!WARNING]
> 旧版使用的 `data-theme-style`、`data-theme="light|dark"` 属性以及消息体中的 `theme` 字段已彻底废弃，请统一按照上述新契约对接。

---

## 七、主题配色真值表

为方便嵌入式内容（Embed iframe 组件、图表、SVG 画布等）单文件自包含实现与宿主设计语言无缝对齐，下表收录六套风格共十二组核心语义色彩令牌的实际色值（与 `web/src/index.css` 同源、逐字对照一致）。

| 语义色彩令牌           | Nova 浅版 (`:root`)     | Nova 暗版 (`.dark`)         | Paper 浅版 (`html[data-theme="paper"]`) | Paper 暗版 (`html[data-theme="paper"].dark`) | Natural 浅版 (`html[data-theme="natural"]`) | Natural 暗版 (`html[data-theme="natural"].dark`) | Eink 浅版 (`html[data-theme="eink"]`) | Eink 暗版 (`html[data-theme="eink"].dark`) | Notion 浅版 (`html[data-theme="notion"]`) | Notion 暗版 (`html[data-theme="notion"].dark`) | Sketch 浅版 (`html[data-theme="sketch"]`) | Sketch 暗版 (`html[data-theme="sketch"].dark`) |
| ---------------------- | ----------------------- | --------------------------- | --------------------------------------- | -------------------------------------------- | ------------------------------------------- | ------------------------------------------------ | ------------------------------------- | ------------------------------------------ | ----------------------------------------- | ---------------------------------------------- | ----------------------------------------- | ---------------------------------------------- |
| `theme-color (meta)`   | `#ffffff`               | `#0a0a0a`                   | `#f7f4ee`                               | `#0b0c0e`                                    | `#e9eee0`                                   | `#17211a`                                        | `#f5f3ea`                             | `#171814`                                  | `#ffffff`                                 | `#191919`                                      | `#f5f0e8`                                 | `#262420`                                      |
| `background`           | `oklch(1 0 0)`          | `oklch(0.145 0 0)`          | `#f7f4ee`                               | `#0b0c0e`                                    | `#e9eee0`                                   | `#17211a`                                        | `#f5f3ea`                             | `#171814`                                  | `#ffffff`                                 | `#191919`                                      | `#f5f0e8`                                 | `#262420`                                      |
| `foreground`           | `oklch(0.145 0 0)`      | `oklch(0.985 0 0)`          | `#2a2b2f`                               | `#f2f0eb`                                    | `#26301f`                                   | `#e6ecdd`                                        | `#20211e`                             | `#eceade`                                  | `#37352f`                                 | `#e8e8e6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `card`                 | `oklch(1 0 0)`          | `oklch(0.205 0 0)`          | `#f9f7f2`                               | `#1a1b1f`                                    | `#f3f5ec`                                   | `#1f2d22`                                        | `#faf8f1`                             | `#1f201c`                                  | `#ffffff`                                 | `#212121`                                      | `#faf5ed`                                 | `#2e2b26`                                      |
| `card-foreground`      | `oklch(0.145 0 0)`      | `oklch(0.985 0 0)`          | `#2a2b2f`                               | `#f2f0eb`                                    | `#26301f`                                   | `#e6ecdd`                                        | `#20211e`                             | `#eceade`                                  | `#37352f`                                 | `#e8e8e6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `popover`              | `oklch(1 0 0)`          | `oklch(0.205 0 0)`          | `#f9f7f2`                               | `#1a1b1f`                                    | `#f3f5ec`                                   | `#1f2d22`                                        | `#faf8f1`                             | `#1f201c`                                  | `#ffffff`                                 | `#262626`                                      | `#faf5ed`                                 | `#2e2b26`                                      |
| `popover-foreground`   | `oklch(0.145 0 0)`      | `oklch(0.985 0 0)`          | `#2a2b2f`                               | `#f2f0eb`                                    | `#26301f`                                   | `#e6ecdd`                                        | `#20211e`                             | `#eceade`                                  | `#37352f`                                 | `#e8e8e6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `primary`              | `oklch(0.205 0 0)`      | `oklch(0.922 0 0)`          | `var(--coral)` (`#b94c37`)              | `var(--coral)` (`#c94c33`)                   | `var(--sage-deep)` (`#5f7050`)              | `var(--sage-deep)` (`#8b9d77`)                   | `#20211e`                             | `#eceade`                                  | `#1f76cb`                                 | `#5aa9d6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `primary-foreground`   | `oklch(0.985 0 0)`      | `oklch(0.205 0 0)`          | `var(--coral-ink)` (`#ffffff`)          | `var(--coral-ink)` (`#ffffff`)               | `#ffffff`                                   | `#10160e`                                        | `#f5f3ea`                             | `#171814`                                  | `#ffffff`                                 | `#10222b`                                      | `#f5f0e8`                                 | `#262420`                                      |
| `secondary`            | `oklch(0.97 0 0)`       | `oklch(0.269 0 0)`          | `#e9e3da`                               | `#24262b`                                    | `#e2e9d4`                                   | `#223126`                                        | `#e6e4da`                             | `#262720`                                  | `#f7f6f3`                                 | `#262626`                                      | `#e8e2d8`                                 | `#3a372f`                                      |
| `secondary-foreground` | `oklch(0.205 0 0)`      | `oklch(0.985 0 0)`          | `#434247`                               | `#c8c5bf`                                    | `#26301f`                                   | `#e6ecdd`                                        | `#20211e`                             | `#eceade`                                  | `#37352f`                                 | `#e8e8e6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `muted`                | `oklch(0.97 0 0)`       | `oklch(0.269 0 0)`          | `#e9e3da`                               | `#24262b`                                    | `#d9e1cb`                                   | `#243427`                                        | `#e6e4da`                             | `#262720`                                  | `#f7f6f3`                                 | `#262626`                                      | `#e8e2d8`                                 | `#3a372f`                                      |
| `muted-foreground`     | `oklch(0.54 0 0)`       | `oklch(0.708 0 0)`          | `#676561`                               | `#908d87`                                    | `#4a5943`                                   | `#9db08f`                                        | `#555750`                             | `#a9a89d`                                  | `#6e6d68`                                 | `#9b9b97`                                      | `#646464`                                 | `#a89f8d`                                      |
| `accent`               | `oklch(0.97 0 0)`       | `oklch(0.269 0 0)`          | `#e9e3da`                               | `#24262b`                                    | `#c3cfb2`                                   | `#2c4231`                                        | `#e6e4da`                             | `#262720`                                  | `#efedea`                                 | `#2f2f2f`                                      | `#e8e2d8`                                 | `#3a372f`                                      |
| `accent-foreground`    | `oklch(0.205 0 0)`      | `oklch(0.985 0 0)`          | `#2a2b2f`                               | `#f2f0eb`                                    | `#26301f`                                   | `#e6ecdd`                                        | `#20211e`                             | `#eceade`                                  | `#37352f`                                 | `#e8e8e6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `destructive`          | `oklch(0.44 0.17 25.5)` | `oklch(0.704 0.191 22.216)` | `oklch(0.44 0.17 25.5)`                 | `oklch(0.704 0.191 22.216)`                  | `oklch(0.46 0.245 27.325)`                  | `oklch(0.704 0.191 22.216)`                      | `oklch(0.44 0.17 25.5)`               | `oklch(0.704 0.191 22.216)`                | `oklch(0.44 0.17 25.5)`                   | `oklch(0.704 0.191 22.216)`                    | `oklch(0.44 0.17 25.5)`                   | `oklch(0.75 0.18 22.216)`                      |
| `border`               | `oklch(0.922 0 0)`      | `oklch(1 0 0 / 10%)`        | `#dfdbd2`                               | `#26282d`                                    | `#b3c39c`                                   | `#3a5240`                                        | `#bab9b0`                             | `#44453f`                                  | `#e9e9e7`                                 | `#2f2f2f`                                      | `#b8b0a0`                                 | `#575344`                                      |
| `input`                | `oklch(0.922 0 0)`      | `oklch(1 0 0 / 15%)`        | `#dfdbd2`                               | `#26282d`                                    | `#b3c39c`                                   | `#3a5240`                                        | `#bab9b0`                             | `#44453f`                                  | `#e9e9e7`                                 | `#2f2f2f`                                      | `#b8b0a0`                                 | `#575344`                                      |
| `ring`                 | `oklch(0.708 0 0)`      | `oklch(0.556 0 0)`          | `#f3bcae`                               | `#94402e`                                    | `var(--sage-300)` (`#c3cfb2`)               | `var(--sage-deep)` (`#8b9d77`)                   | `#20211e`                             | `#eceade`                                  | `#9fc6ee`                                 | `#5aa9d6`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `chart-1`              | `oklch(0.87 0 0)`       | `oklch(0.87 0 0)`           | `oklch(0.87 0 0)`                       | `oklch(0.87 0 0)`                            | `#8b9d77`                                   | `#a3b18a`                                        | `#555750`                             | `#eceade`                                  | `#2eaadc`                                 | `#2eaadc`                                      | `#2c2c2c`                                 | `#ece5d8`                                      |
| `chart-2`              | `oklch(0.556 0 0)`      | `oklch(0.556 0 0)`          | `oklch(0.556 0 0)`                      | `oklch(0.556 0 0)`                           | `#d4a373`                                   | `#d4a373`                                        | `#8a8b83`                             | `#bab9b0`                                  | `#eb5757`                                 | `#eb5757`                                      | `var(--pencil-red)` (`#c0392b`)           | `var(--pencil-red)` (`#e5735f`)                |
| `chart-3`              | `oklch(0.439 0 0)`      | `oklch(0.439 0 0)`          | `oklch(0.439 0 0)`                      | `oklch(0.439 0 0)`                           | `#75a191`                                   | `#75a191`                                        | `#20211e`                             | `#8a8b83`                                  | `#0f7b6c`                                 | `#4ec9a2`                                      | `var(--pencil-blue)` (`#2471a3`)          | `var(--pencil-blue)` (`#6fb3e0`)               |
| `chart-4`              | `oklch(0.371 0 0)`      | `oklch(0.371 0 0)`          | `oklch(0.371 0 0)`                      | `oklch(0.371 0 0)`                           | `#5f7050`                                   | `#8b9d77`                                        | `#bab9b0`                             | `#555750`                                  | `#e3a008`                                 | `#e3a008`                                      | `var(--pencil-green)` (`#1e8449`)         | `var(--pencil-green)` (`#58b368`)              |
| `chart-5`              | `oklch(0.269 0 0)`      | `oklch(0.269 0 0)`          | `oklch(0.269 0 0)`                      | `oklch(0.269 0 0)`                           | `#292524`                                   | `#e9e0d4`                                        | `#44453f`                             | `#44453f`                                  | `#7c5cd6`                                 | `#a083ff`                                      | `var(--pencil-orange)` (`#b9770e`)        | `var(--pencil-orange)` (`#f0b429`)             |

> [!NOTE]
> 1. **风格真源与私有色阶对照**：
>    - **Paper**：`web/src/index.css` 中 Paper 主题的 `primary` 声明为 `var(--coral)`、`primary-foreground` 声明为 `var(--coral-ink)`；其实测常量珊瑚色在浅版为 `--coral: #b94c37`、暗版为 `--coral: #c94c33`（文字/链接专用浅珊瑚 `--coral-light: #f2856d`），墨色均为 `--coral-ink: #ffffff`；`chart-1`–`chart-5` 未在 Paper 作用域覆盖，继承自全局 `:root` / `.dark`。
>    - **Natural**：`primary` 声明为 `var(--sage-deep)`（浅版 `#5f7050` / 暗版 `#8b9d77`）；`ring` 声明为 `var(--sage-300)`（浅版 `#c3cfb2`）/ `var(--sage-deep)`（暗版 `#8b9d77`）。
>    - **Eink**：采用纯灰阶有限墨阶设计，无彩色令牌；层级主要靠 1px 边框与墨阶表达。
>    - **Sketch**：图表令牌声明为 `var(--pencil-*)` 私有铅笔色系；浅版为 `--pencil-red: #c0392b`、`--pencil-blue: #2471a3`、`--pencil-green: #1e8449`、`--pencil-orange: #b9770e`；暗版为 `--pencil-red: #e5735f`、`--pencil-blue: #6fb3e0`、`--pencil-green: #58b368`、`--pencil-orange: #f0b429`。
>    - **Notion**：各语义令牌直接落地为固定 HEX 常量。
> 2. **嵌入部件使用方式**：iframe 运行于沙箱隔离环境中，无法直接继承宿主的 CSS 变量。作者可通过第 6 节的 `ciki-embed-theme` 消息或 URL 查询参数（`?mode=&style=`）获知当前激活的主题，在组件内联样式表中选用上述真值，实现首帧无感跟随。

---

## 八、页尾评论操作

持 `write` 令牌的 Agent 可代表自身账号发表与维护页面评论（展示为 Agent 身份并标注所属 owner）：

### 8.1 预览评论 Markdown 渲染

- **请求**：`POST /api/pages/:id/comments/preview`
- **请求体**：`{"bodyMd": "## 分析结论\n数据已核对完成。"}`
- **响应**：`{"html": "<h2>分析结论</h2><p>数据已核对完成。</p>"}`

### 8.2 发表评论

- **请求**：`POST /api/pages/:id/comments`
- **请求体**：`{"bodyMd": "## 分析结论", "parentId": null}`（回复某评论时传其 `id`；Ciki 仅支持一级串结构，回复子评论会自动归一到顶层评论下）。

### 8.3 编辑评论

- **请求**：`PUT /api/pages/:id/comments/:commentId`
- **请求体**：`{"bodyMd": "## 修改后的正文"}`（仅作者本人有权修改）。

### 8.4 删除评论

- **请求**：`DELETE /api/pages/:id/comments/:commentId`
  软删除评论。如果该评论存在存活的回复，评论将转为占位保留；无回复时彻底移除。

---

## 九、常见错误与排查

| 状态码                       | 常见原因                     | 排查方向                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **401 Unauthorized**         | 令牌未带、令牌失效或路由混淆 | 1. 检查请求头是否携带 `Authorization: Bearer <token>`；<br>2. **核对端点路径**：外部 Agent 必须调用 `/api/read/*` 与 `/api/write/*`，严禁使用真人前端的会话端点（如 `/api/pages` 等会话端点不接受 API 令牌）；<br>3. 检查令牌是否已在管理后台被吊销，或所属 Agent 账号是否停用。                       |
| **403 Forbidden**            | 权限不足或令牌范围受限       | 调用 `POST /api/write/spaces` 时使用了限定空间范围的 write 令牌（仅不限范围令牌可新建空间）。                                                                                                                                                                                                          |
| **404 Not Found**            | 资源不存在或无权访问         | 1. 页面确实不存在或已放入回收站；<br>2. 令牌归属账号在目标空间中无对应成员角色（读需成员，写需 editor）；<br>3. 该空间未被包含在令牌授权的空间范围列表中；<br>4. 读文件时，该文件既未被当前令牌可见的未删页面引用，且非当前令牌所属账号上传。                                                          |
| **400 INVALID_CONTENT_JSON** | TipTap JSON 格式不合规       | 1. `content_json` 必须包含合法的 `type: "doc"` 顶层对象；<br>2. `excalidraw` 节点的 `sceneKey` 必须必填且匹配 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$`；若提供 `previewKey` 则须匹配 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$`。 |
| **413 PAYLOAD_TOO_LARGE**    | 内容或文件超限               | 1. 正文 JSON 体积超限（单页上限 1,000,000 字节）；<br>2. 上传文件超过相应类型大小限制（图片默认 10MB，可在系统管理配置（1–100MB）、场景 2 MB、Embed 1 MB）。                                                                                                                                           |
| **429 RATE_LIMITED**         | 触发频控限流                 | 单用户写接口频控为 600 次 / 5 分钟，认证失败为 20 次 / 5 分钟。请遵循响应中的 `retryAfter` 秒数进行退避重试。                                                                                                                                                                                          |

---

## 十、自述端点

- **OpenAPI 3.1 规范**：`GET /api/openapi.json`（公开免鉴权，返回同源完整 API 规范元数据）。
- **Agent 指引页**：`GET /api/public/agent-guide`（公开免鉴权，返回本指引 Markdown 原文）。
- **发现入口**：`GET /api/public`（返回实例版本与上述端点发现字段）。

---

## 十一、空间导出/导入组装协议

本节提供标准化轻端点编排协议，供外部 Agent 在不新增专属服务端批处理端点的前提下，通过客户端管道流水线完成空间的全量导出与导入。

### 11.1 端点序列

空间导出与导入由标准端点序列组合完成：

```
导出流水线：
  [GET /api/read/spaces]                  --> 获取源空间信息 (id, name, slug)
    │
  [GET /api/read/tree]                    --> 获取未删页面树 (扁平列表，按响应中的 space_id 在客户端过滤出目标空间，保留 parent_id / sort_order)
    │
  [GET /api/read/pages/:id?format=json]   --> 逐页拉取完整 content_json (严禁 Markdown 中转)
    │
  [GET /api/read/files/:key]              --> 解析正文引用的图片/场景/Embed，基于引用授权拉取字节

导入流水线：
  [POST /api/write/spaces]                --> 创建目标新空间 { title }，获得新空间 { id, slug, title }
    │
  [POST /api/write/files(*)]              --> 上传图片、场景 JSON 与 Embed HTML，建立 Key 映射
    │
  [POST /api/write/pages] (第一遍建页)     --> 按拓扑序建页（骨架或初始正文），建立 Page ID 映射
    │
  [PUT /api/write/pages/:id] (第二遍更新)  --> 重映射页面链接与文件 Key，提交最终定稿正文
```

「拉取字节」一步注意：Embed（`embeds/*.html`）的读回 `Content-Type` 为 `application/octet-stream`，返回字节即 R2 真身（无 CF challenge 注入），Agent 按字节原样重传即可，不要按 HTML 解码/重编码。

### 11.2 并发与重试

- **频控限额**：写端点为单账号 600 次 / 5 分钟，认证失败为 20 次 / 5 分钟；读端点为单账号 3000 次 / 5 分钟。
- **客户端并发建议**：
  - 导出正文与下载文件：建议并发度保持在 3–5，平稳拉取；
  - 导入上传文件与建页：建议并发度保持在 2–4，避免瞬时并发触发限流。
- **重试与退避机制**：
  - **429 RATE_LIMITED**：响应体包含 `retryAfter` 字段（秒数），客户端必须严格等待对应秒数后再发起重试；
  - **网络抖动与 5xx 临时错误**：采用指数退避（1s、2s、4s）进行有限重试（最多 3 次）。

### 11.3 检查点字段（断点续跑）

外部 Agent 必须在本地维护断点续跑检查点（Checkpoint State），确保在网络中断或异常恢复后无需从头重新执行：

```json
{
  "version": "1.0.0",
  "source_space_id": 1,
  "target_space_id": 2,
  "stage": "importing_pages",
  "file_mapping": {
    "pages/old-uuid.png": "pages/new-uuid.png",
    "embeds/old-uuid.html": "embeds/new-uuid.html"
  },
  "page_mapping": {
    "101": 201,
    "102": 202
  },
  "processed_pages": [101, 102],
  "processed_files": ["pages/old-uuid.png"],
  "updated_at": "2026-11-28T09:00:00.000Z"
}
```

阶段定义：`exporting_metadata` → `exporting_pages` → `exporting_files` → `importing_files` → `creating_pages` → `remapping_content` → `completed`。

### 11.4 两遍重映射机制

正文之间常有跨页面互链（如页面 A 链接页面 B，页面 B 又链接页面 A），一次写入无法同时满足所有依赖。必须执行两遍写入：

1. **第一遍（拓扑建页）**：
   - 按照树的层级结构（父节点优先于子节点）依次调用 `POST /api/write/pages` 创建页面；
   - 若父页面已在前序创建，带上对应 `parent_id`；若存在复杂循环依赖，可先创建空骨架页记录 `oldPageId -> newPageId` 映射关系。
2. **第二遍（链接与引用重映射）**：
   - 遍历每个页面的 `content_json`，替换其中的两类引用：
     - **站内页面超链接**：匹配 `/p/<oldPageId>`、`/s/<oldSlug>/<oldPageId>`，替换为目标空间对应的新页面路径；
     - **资产文件 Key**：
       - 图片 `src`: `/api/files/<oldKey>` → `/api/files/<newKey>`
       - 画布 `sceneKey`: `<oldKey>` → `<newKey>`
       - 画布 `previewKey`: `<oldKey>` → `<newKey>`（如省略，阅读态将自动回填）
       - Embed `key`: `<oldKey>` → `<newKey>`
   - 调用 `PUT /api/write/pages/:newPageId` 将定稿正文写回服务端。

### 11.5 报告字段

导出/导入流程全部结束后，Agent 应输出结构化迁移汇总报告：

```json
{
  "status": "success",
  "source_space": {
    "id": 1,
    "slug": "engineering",
    "title": "工程技术"
  },
  "target_space": {
    "id": 2,
    "slug": "engineering-backup",
    "title": "工程技术备份"
  },
  "pages_total": 42,
  "pages_migrated": 42,
  "files_total": 18,
  "files_migrated": 18,
  "errors": [],
  "duration_ms": 12850
}
```

若存在部分失败，`status` 标记为 `"partial_failure"` 或 `"failed"`，并在 `errors` 中附带失败项详情（`item`, `stage`, `error`）。

---

## 十二、MCP 接入（Streamable HTTP + OAuth 2.1）

除上述基于 API 令牌的 `/api/read/*` 与 `/api/write/*` REST 接口外，Ciki 内置符合 MCP（Streamable HTTP）与 OAuth 2.1 + DCR（RFC 7591）标准的接入点，供 Gemini Agent 等支持 OAuth 2.1 的 MCP 客户端直接连接。

### 12.1 端点与发现

| 端点                                      | 方法       | 说明                                                                                                            |
| ----------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------- |
| `/.well-known/oauth-protected-resource`   | GET        | RFC 9728 资源元数据，声明 `resource: "<origin>/mcp"`                                                            |
| `/.well-known/oauth-authorization-server` | GET        | RFC 8414 授权服务器元数据                                                                                       |
| `/oauth/register`                         | POST       | RFC 7591 动态客户端注册（DCR，同 IP 每小时限 10 次）                                                            |
| `/oauth/authorize`                        | GET / POST | OAuth 2.1 授权页（强制 PKCE `S256`；owner 选择本人或名下启用中的 Agent 身份与 `ciki:read` / `ciki:write` 权限） |
| `/oauth/token`                            | POST       | `authorization_code` 换令牌（access 1 小时 / refresh 30 天）、`refresh_token` 轮换（重放旧 refresh 吊销全族）   |
| `/oauth/revoke`                           | POST       | RFC 7009 令牌吊销（吊销 refresh 连带家族 access）                                                               |
| `/mcp`                                    | POST       | MCP Streamable HTTP（JSON-RPC 2.0，无状态）；未授权回 401 与 `WWW-Authenticate`；`GET /mcp` 回 405              |

### 12.2 与 API Token 通道的区别

- **凭证严格隔离**：MCP 颁发的 OAuth access token 不能访问 `/api/read/*`、`/api/write/*` 或 `/api/import/*`；现有 API 令牌也不能访问 `/mcp`。
- **空间范围模型**：MCP 授权不逐空间勾选，空间范围直接跟随授权时所选操作身份（默认名下首个启用中的 Agent 账户）的空间成员角色；Agent 未加入的空间对 MCP 完全不可见。
- **内容格式**：API Token 通道（`/api/write/*`）继续严格只收 TipTap JSON（严禁 Markdown 中转）；**MCP 通道**支持混合格式——读默认返回 Markdown（可切 `format="json"`），写支持 Markdown 或 `content_json` 二选一。

### 12.3 工具清单（共 18 个）

- **只读工具（`ciki:read`，8 个）**：`list_spaces`、`get_tree`、`search_pages`、`get_page`、`list_comments`、`list_versions`、`list_trash`、`list_changes`。只读授权下 `tools/list` **不列出**写工具，直调写工具亦被拒绝。
- **写工具（`ciki:write`，蕴含读，10 个）**：`create_page`、`update_page`、`append_content`、`move_page`、`delete_page`、`create_comment`、`restore_version`、`restore_page`、`permanent_delete_page`（不可逆）、`duplicate_page`。
- `update_page`、`append_content`、`move_page`、`delete_page`、`restore_version`、`restore_page`、`permanent_delete_page` 支持可选并发前置条件 `expected_version_no`（首选）或 `expected_updated_at`（省略则最后写入胜出）。

### 12.4 Markdown 子集与富节点退路

- **v1 支持的 Markdown 写入子集**：ATX 标题、段落、粗体、斜体、删除线、行内代码、链接、图片（含 `/api/files/...` 相对路径）、无序/有序/任务列表（可嵌套）、引用块、带语言代码块、无合并单元格的 GFM 表格、分割线；子集外语法（内嵌 HTML、脚注、公式等）降级为纯文本段落，不静默丢内容。
- **富节点保护**：`get_page` 返回 `markdown_writable` 与 `rich_node_types`。页面含 `excalidraw`、`htmlEmbed`、合并单元格/底色表格、带折叠状态代码块、文字颜色/字号/高亮/下划线或自定义宽图片等富节点时，`markdown_writable=false`，`update_page(markdown=...)` 会被拒绝；请改用 `append_content` 追加文末、只传 `title` 改名、或通过 `get_page(format="json")` + `update_page(content_json=...)` 精确更新。
- **审计与回收站**：MCP 写入的版本历史与评论均标注「操作身份 via 客户端名」；`delete_page` 仅软删除进回收站，可随时恢复。
