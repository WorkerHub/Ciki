# ciki 后端 API 契约与数据模型（冻结）

本文件由后端实现单在计划确认后冻结，是前端实现单的接口依据。实现期如需变更，先上报 Chief 裁决，**不得单方面改动**；改动必须同步更新本文件。

## 零、本版变更（迁移版本号重置为 schema_v1 + 注册必须验证邮箱 + username 唯一）

本版三件事：**迁移版本号重置为单一条 `schema_v1`**（结构不变）、**自助注册后必须验证邮箱才能登录**、**`users.username` 有唯一索引（大小写不敏感、空串除外，就在 `schema_v1` 基线里）**。下表是上一版完成、本版不变的现行结构（整数 id + 内容上 R2），仍需按它对接：

| 位置                   | 旧                                    | 新                                                                                      |
| ---------------------- | ------------------------------------- | --------------------------------------------------------------------------------------- |
| 页面/空间/用户/评论 id | 36 位 UUID 字符串                     | 正整数（JSON number）                                                                   |
| 版本标识               | `revision.id`（UUID）                 | `versionNo`（页内 1,2,3…，`id` 不再对外）                                               |
| 空间入口               | `/s/:id`                              | `/s/:slug`（`slug` 创建时可指定、未指定时由名称派生、改名不自动变，可在空间设置中修改） |
| 页面入口               | `/p/:id`                              | `/p/:id`（id 现在是整数，路径形状不变）                                                 |
| 页面详情正文           | `GET /api/pages/:id` 带 `contentJson` | 详情**不含** `contentJson`；要正文（编辑态）加 `?format=json`                           |
| 用户对外身份           | `id` + `publicId`                     | 只剩 `username`（`publicId` 字段已删除，别读它）                                        |
| 页面正文存储           | D1 的 `content_json` 列               | 内容桶里的 `content/<sha256>` 对象（D1 只留 `content_hash` 指针）                       |

- **一次升级、不可回退**：升级前必须用 `cf d1 time-travel get-bookmark <database-id>` 记下当前 bookmark 作为回退点（D1 导出命令因库里的 FTS5 虚拟表不可用）；迁移失败不会改动任何旧数据（详见「schema_v1」）。
- **正文只在三种情况下读 R2**：`GET /api/pages/:id?format=json`（编辑器）、`GET /api/pages/:id/revisions/:versionNo`（版本查看）、回滚/导入覆盖（服务端读旧内容比对）。阅读页只读 D1 的 `contentHtml` / `contentText` / `contentMd`，不碰 R2。
- **写路径顺序固定「先 R2 再 D1」**：先上传正文对象拿到哈希，再在同一个 `db.batch()` 里写页面行 + 版本行 + FTS。上传成功而 D1 失败只会留一个无引用的孤儿对象，由月度内容 GC 在 30 天后收走（绝不出现「指针指向不存在的对象」）。
- **内容不重复存**：同一份正文（sha256 相同）全站只存一个对象；无改动保存既不上传也不写库。

### 路由映射表（前端改这里）

| 页面       | 旧路由                 | 新路由                  |
| ---------- | ---------------------- | ----------------------- |
| 空间首页   | `/s/:spaceId`          | `/s/:slug`              |
| 空间回收站 | `/s/:spaceId/trash`    | `/s/:slug/trash`        |
| 空间搜索   | `/s/:spaceId/search`   | `/s/:slug/search`       |
| 空间设置   | `/s/:spaceId/settings` | `/s/:slug/settings`     |
| 页面阅读   | `/p/:id`               | `/p/:id`（`id` 为整数） |
| 页面编辑   | `/p/:id/edit`          | `/p/:id/edit`           |

后端路径参数一律按整数解析：非**规范形态**的十进制正整数（旧 UUID、负数、小数、前导零如 `/p/01`、前后空白）一律按「不存在」处理（404），不回 400；同一实体只有一种地址写法，`/p/01` 与 `/p/1` 不并存。请求体/查询串里的 id 仍接受 JSON 数字与十进制字符串（前后空白忽略，但同样不许前导零）。

- 服务端入口：`worker/src/index.ts`（Hono），部署单元同时托管前端静态资源。
- 表名一律经 `worker/src/lib/tables.ts` 拼当前部署的 `TABLE_PREFIX`（默认 `ciki_`，可显式无前缀），本文只用逻辑表名。
- 响应字段一律 camelCase；数据库列名 snake_case，二者在路由层转换。**唯一例外**：外部令牌接口（`/api/read/*` 与 `/api/write/*`）按用户冻结的接入契约逐字使用 snake_case（`parent_id` / `space_id` / `sort_order` / `updated_at` / `created_at` / `content_json`），见「只读接口（只读令牌）」与「读写接口（读写令牌）」。

## 一、通用约定

- **鉴权**：全站登录后可见。除下列公开端点与 `/api/import/*` 外，所有 `/api/*` 都必须带会话 Cookie；未登录一律 `401 {"error":"Unauthorized"}`，且响应头 `Cache-Control: no-store`。`/api/import/*` 是插件专用入口，只认 `Authorization: Bearer <个人导入令牌>`，**不接受会话 Cookie**（见「导入（个人令牌）」）；`/api/read/*` 是外部连接器入口，只认 `Authorization: Bearer <接口令牌>`（`api_tokens.kind` 为 `read` 或 `write` 都行），同样不接受会话 Cookie，且与导入令牌互不通用（见「只读接口（只读令牌）」）；`/api/write/*` 只认 `Authorization: Bearer <kind = write 的接口令牌>`，会话 Cookie、`kind = read` 的令牌与导入令牌在这里一律 401（见「读写接口（读写令牌）」）；评论写端点（`POST /api/pages/:id/comments/preview`、`POST /api/pages/:id/comments`、`PUT /api/pages/:id/comments/:commentId`、`DELETE /api/pages/:id/comments/:commentId`）除会话 Cookie 外，亦支持 `Authorization: Bearer <kind = write 的接口令牌>` 并行鉴权（只认 write 令牌，见「评论」；列表接口仍仅限会话 Cookie）。
  - 公开：`GET /api/health`、`GET /api/public`、`GET /api/public/agent-guide`、`GET /api/openapi.json`、`GET /api/setup/state`、`POST /api/setup`、`GET /api/auth/config`、`POST /api/auth/register`、`POST /api/auth/login`、`POST /api/auth/logout`、`POST /api/auth/refresh`、`POST /api/auth/password/forgot`、`POST /api/auth/password/verify`、`POST /api/auth/password/reset`、`POST /api/auth/email/verify`、`POST /api/auth/email/resend`、`POST /api/auth/2fa/verify`、`POST /api/auth/2fa/passkey/authenticate/options`、`POST /api/auth/2fa/passkey/authenticate/verify`、`POST /api/auth/2fa/email-otp/send-login`、`POST /api/auth/passkey/login/options`、`POST /api/auth/passkey/login/verify`。
  - 另有不在 `/api` 下的公开入口：`POST /_waker/execute`（waker 回调，靠 HMAC 签名自证，不认会话 Cookie，见「waker 回调」）与 `GET /manifest.webmanifest`（PWA 安装清单）。
- **会话 Cookie**：名字 `ciki_session`，值为 32 字节随机不透明令牌（base64url）。属性：`HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`（7 天，`refresh` 会滑动续期）。服务端只存令牌的 SHA-256，不存原值；登出、改密、管理员停用/拒绝都会删会话行，删行即吊销。
- **空间可见性**：站点管理员可见全部空间；普通用户仅可见自己是成员的空间（`admin` / `editor` / `viewer`）。可见性过滤覆盖空间列表、页面树、页面直链、回收站与搜索；非成员访问空间/页面一律 404，不泄露存在性。页面写权限以空间角色为准：`editor` 及以上可写，`viewer` 只读。
- **错误体**：`{"error": string, "code"?: string, "retryAfter"?: number}`。常用状态码：400 校验失败、401 未登录/凭证错、403 权限或审批、404 不存在、409 冲突、413 体积超限、422 无法处理的存量内容（如版本 JSON 渲染不了）、429 限流/锁定、500 服务端错误（不回显堆栈）。
- **时间**：所有时间字段均为 ISO 8601 字符串（`2026-11-07T12:00:00.000Z`），会话过期等内部字段用 Unix 秒但不出现在 DTO 中。
- **分页**：页面树与用户列表不分页；搜索用 `limit`（默认 20，上限 50）。
- **内容上限**：标题 1–255 字符；`contentJson` ≤ 1,000,000 字节（这一份存 R2，不占 D1）；`contentHtml` 以**服务端消毒后**的字节数计 ≤ 1,000,000 字节；`contentText` 规范化后 ≤ 600,000 字节；D1 里的三列派生值（HTML + 纯文本 + MD）合计 ≤ 1,900,000 字节（页面行仍在 2 MB 上限内）。超限 `413 {"error":"Payload too large","code":"PAYLOAD_TOO_LARGE"}`；其中四道内容门（JSON/HTML/纯文本/行合计）超限时额外携带 `{"limit":"<命中门>","limitBytes":<上限字节数>,"actualBytes":<实际字节数>}`，`limit` 为 `MAX_JSON_BYTES` / `MAX_HTML_BYTES` / `MAX_TEXT_BYTES` / `MAX_ROW_BYTES` 之一。
- **纯文本字段**：`title` 与 `contentText` 保存时剥除 HTML 标签并折叠空白，入库与搜索片段都不含 HTML 语法。
- **脱敏**：任何 DTO 都不返回 `password_hash`、TOTP 密文、passkey `public_key`、会话令牌或挑战原值。
- **界面语言与邮件语言**：支持集 `zh` / `en`（ISO 639-1）。`users.language` 是账号偏好，`GET /api/me` 输出（历史脏值读作 `zh`）；注册入参、更新接口的校验口径见各端点。4 类验证码邮件（`register_verify` / `2fa_login` / `password_reset` / `2fa_enable`）按同一语言出文案：已注册用户按账号语言，注册首封按注册入参语言；中文文案逐字不变，英文为新增译文。首次 `POST /api/setup` 播种的默认空间名同样按 setup 请求语言（`zh` → 「默认空间」，`en` → `Default Space`），口径见「POST /api/setup」。

## 二、数据模型

迁移清单见下，账本表为 `_{prefix}schema_migrations`（记录 `name`、`applied_at`，已执行的迁移只做幂等检查、显示为 `skipped`）：

- `schema_v1`（基线迁移，冻结不可改）：**全新库**按定版 DDL 一次建出全部基线表——鉴权（`users` 含 `username` / `avatar_key` / `email_verified`、`user_2fa`、`passkey_credentials`、`sessions`、`auth_challenges`、`auth_counters`）、`system_settings`、页面（`pages` 含 `space_id` / `content_hash`、`page_revisions` 含 `version_no` / `content_hash`、`pages_fts`）、接口令牌、令牌空间范围、导入令牌、邮箱验证码、空间（`spaces` 含 `slug` / `space_members`）、评论、清理日志与回调账本，以及全部索引（含 `{prefix}users_username`：`username COLLATE NOCASE` 唯一、`WHERE username <> ''` 空串除外）。主键一律 `INTEGER PRIMARY KEY AUTOINCREMENT`。同一条迁移末尾播种默认空间（id `1`、slug `space-1`、名称按 setup 请求语言：`zh` → 「默认空间」、`en` → `Default Space`、`is_default=1`），**只在新库播种**：账本里已有任何记录就不写——即使默认空间已被删空，升级也不补行（升级只改账本、不动数据）；存量库与用户改过名的空间永远不被改名。全部 `CREATE … IF NOT EXISTS`，重复执行无副作用。
- 存量库（**唯一支持的升级源 = 当前生产形态**，即最终令牌形态——坍缩前的 `schema_v3`：整数 id、正文在 R2、`users` 三列已删、`username` 唯一索引在位、令牌三表已是最终形态）：`prepare` 只做**只读形态校验**，通过后结构与数据一字不动，唯一的动作是**账本手术**——把残留的 `schema_v1`–`schema_v3` 三行（连同历史 `schema_v4`–`schema_v8` 旧行）在同一个 `db.batch()`（事务）里清掉并写回一行 `schema_v1`。校验不过、或账本有 `schema_v2` 却没有 `schema_v3`（停在令牌合并那一步）：setup 以 409 `MIGRATION_REJECTED` 中止并把指路信息回显给管理员——**先用上一版（支持 v2 → v3 的发布）升到 `schema_v3`，再换本版升级**；若账本已记着 `schema_v3` 而结构对不上，说明结构在升级后被改动过——先按升级前记下的 Time Travel bookmark 还原（或修好不符项）再试。两种情况都是数据与账本一字未动，不猜测式修复、不部分执行。
- 更早的形态（`users` 还带 `base_currency`/`timezone`/`theme`、正文还在 `content_json`、`pages` 缺失、或删掉唯一索引冒充最终形态）**一律拒绝**：错误信息列出不符项并指路，一个表都不动。
- `schema_v2`–`schema_v8` 的旧增量定义已清除（含旧 `schema_v6` 的 UUID→整数全表重建路径与旧 `schema_v3` 的令牌合并路径）；升级时账本收敛为单条 `schema_v1`，执行器只认这一条。
- `schema_v9`：发信服务配置初始化迁移（若已配置过 `smtp_config` 且 host 非空，则将 `email_provider` 键设为 `smtp`，否则保持未配置 `none`）。
- `schema_v10`：为 `users` 表追加 `kind` 列（`TEXT NOT NULL DEFAULT 'human'`）和 `owner_user_id` 列（`INTEGER DEFAULT NULL`），引入 Agent 账号身份模型与归属关系。
- `schema_v11`：新增 `notifications` 表及 `(recipient_id, read_at)`、`(recipient_id, created_at)` 索引，支撑评论通知持久化与未读/分页查询。
- `schema_v12`：为 `users` 表追加 `bio` 列（`TEXT NOT NULL DEFAULT ''`），支持作者主页与个人资料展示一句话简介。
- `schema_v13`：为 `users` 表追加 `theme_style` 列（`TEXT NOT NULL DEFAULT 'nova'`），支持主题风格（Nova / 纸面 / 自然 / 墨纸 / Notion / 手绘）与用户账号绑定同步。
- `schema_v14`：为 `passkey_credentials` 表追加 `name` 列（`TEXT NOT NULL DEFAULT ''`，存量行按创建时间顺序回填「Passkey 1」「Passkey 2」…），为 `user_2fa` 表追加 `totp_name` 列（`TEXT NOT NULL DEFAULT ''`，存量已启用 TOTP 回填「TOTP」），支撑 Passkey 与 TOTP 自定义命名、展示与改名。
- `schema_v15`：新增 `content_ref_scan` 表（`content_hash TEXT PRIMARY KEY`、`file_keys TEXT NOT NULL`、`scanned_at TEXT NOT NULL`），用于缓存 R2 图片清理对历史版本内容对象的引用扫描结果。
- `schema_v16`：新增 `oauth_clients`、`oauth_authorization_codes`、`oauth_tokens`、`oauth_mcp_audit` 四表，支撑 Streamable HTTP MCP 与 OAuth 2.1 + DCR。
- `schema_v17`：新增 `page_changes` 表（单调自增事件游标、30 天保留期）并为 `pages` 表追加 `deleted_by` 列，支撑变更通知流（R15）与回收站删除者展示（R12）。
- 已是当前形态的库重复执行 `POST /api/setup` 只显示 `skipped`（空操作）；升级中断后重跑结果一致（校验全只读、建表全幂等、账本收敛）。

今后结构变化只在末尾追加新的 `schema_vN`（新表/新索引写进本条迁移自己的 sql，不改 `schema_v1` 基线清单），`schema_v1` 不得改名、改内容或调序。

**自动化迁移与回退点**：增量数据库迁移已移交部署流水线（`.github/workflows/deploy.yml`）自动执行——每次 Worker 部署成功后，CI 会携带 `X-Setup-Secret` 自动调用 `POST /api/setup` 完成迁移并校验账本（系统管理 UI 不再提供手动升级按钮）。涉及高风险结构变更前可先跑 `cf d1 time-travel get-bookmark <database-id>` 留档回退点（Time Travel 始终开启，回溯窗口为最近 30 天，Workers Free 套餐 7 天；注意 `cf d1` 接收 D1 Database ID）。不要再试 D1 SQL 导出：库里有 FTS5 虚拟表，Cloudflare 会拒绝（`cannot export databases with virtual tables (fts5)`）。回退只能按这个 bookmark 还原（`cf d1 time-travel restore <database-id> --bookmark=<bookmark>`，原地覆盖整库）；Time Travel 只管 D1，R2 里的正文对象不可变、不参与回退。

回滚方式（整库重置）：删掉该前缀下的全部业务表与索引，并从账本删掉对应行（`DELETE FROM _{prefix}schema_migrations`），即回到未初始化状态；生产库执行前必须经用户批准，UI 不提供删表/清库入口。**跑过 `schema_v1` 的库不能靠删表回到旧结构**——要回到升级前只能按升级前记下的 Time Travel bookmark 还原（`cf d1 time-travel restore <database-id> --bookmark=<bookmark>`）。

账本表名带前导下划线、排在业务表之前（如默认前缀下为 `_ciki_schema_migrations`，无前缀时为 `_schema_migrations`）。旧版部署用的账本名是 `{prefix}schema_migrations`（无前导下划线）：setup 在跑迁移之前先探旧账本，旧在/新不在则 `ALTER TABLE … RENAME TO …` 改名承接（已应用记录原样保留，迁移全显示 `skipped`，重复执行不会重复改名）；新旧都不在则按现行 DDL 新建。新旧账本同时存在（或旧账本表结构不符、不是 ciki 的账本）属异常，setup 以 409 `LEDGER_CONFLICT` 中止并回报，不自行合并或删除任何一边。

### users

| 列                     | 类型                             | 说明                                                                                                                                                                                                                                                 |
| ---------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                     | INTEGER PK AUTOINCREMENT         | 内部整数主键；`/api/me` 仍返回它（前端做「本人」判定用），但**不再是可复制给别人的对外 ID**                                                                                                                                                          |
| email                  | TEXT UNIQUE NOT NULL             | 写入前 trim + 小写；库内 UNIQUE 是唯一性的最终防线                                                                                                                                                                                                   |
| username               | TEXT NOT NULL DEFAULT ''         | 大小写不敏感唯一（空串除外）、1–40 码点；注册/建号时取邮箱前缀，重名自动加 `-2`/`-3` 后缀（后缀算在 40 码点内），之后可改；这是**唯一对外的用户身份**                                                                                                |
| avatar_key             | TEXT NOT NULL DEFAULT ''         | 头像在 R2 的 key：新上传为 `avatars/<uuid>.<ext>`，存量可为平铺 `<uuid>.<ext>`；读接口 `/api/files/:key`；空串 = 无头像                                                                                                                              |
| password_hash          | TEXT NOT NULL                    | PBKDF2-SHA256（100k 次），格式 `saltHex:hashHex`                                                                                                                                                                                                     |
| role                   | TEXT NOT NULL DEFAULT 'user'     | `admin` / `user`                                                                                                                                                                                                                                     |
| is_active              | INTEGER NOT NULL DEFAULT 1       | 0/1                                                                                                                                                                                                                                                  |
| approval_status        | TEXT NOT NULL DEFAULT 'approved' | `pending` / `approved` / `rejected`                                                                                                                                                                                                                  |
| email_verified         | INTEGER NOT NULL DEFAULT 0       | 1 = 邮箱已验证、可登录；自助注册为 0 并立即发验证码，首个管理员与管理员后台建号直接 1，存量用户在结构坍缩（`schema_v1` 之前那版）时已一律置 1                                                                                                        |
| language               | TEXT NOT NULL DEFAULT 'zh'       | 界面语言，取值仅 `zh` / `en`（支持集在前后端各一份常量）；缺省与管理员建号 `zh`，自助注册按注册入参写入，用户可自改（`PUT /api/me/profile`），非法值不落库。明暗模式等纯前端偏好维持现状只存本地（不进数据库），主题风格跟账号走（存 `theme_style`） |
| theme_style            | TEXT NOT NULL DEFAULT 'nova'     | 主题风格，取值仅 `nova` / `paper` / `natural` / `eink` / `notion` / `sketch`；默认 `nova`；通过 `PUT /api/me/theme` 修改，非法值不落库                                                                                                               |
| bio                    | TEXT NOT NULL DEFAULT ''         | 用户一句话简介（纯文本、上限 100 码点，人类用户可自改，Agent 账号恒为空串）                                                                                                                                                                          |
| kind                   | TEXT NOT NULL DEFAULT 'human'    | 账号类型：`human`（人类用户，默认） / `agent`（Agent 账号）                                                                                                                                                                                          |
| owner_user_id          | INTEGER DEFAULT NULL             | Agent 账号的所有者用户 ID（对应人类用户的 `id`）；人类用户此列固定为 `NULL`                                                                                                                                                                          |
| created_at, updated_at | TEXT NOT NULL                    | ISO 时间                                                                                                                                                                                                                                             |

索引：`username` 上有唯一索引 `{prefix}users_username`（`COLLATE NOCASE`：`alice` 与 `Alice` 视为重名；`WHERE username <> ''`：空串不参与），并发改重名由数据库兜底。撞名只在建号时按 `-2`/`-3` 规避（`insertWithUniqueUsername`），存量重名已在 `schema_v1` 之前那版消解完毕。`public_id` 已随整数化删除——对外身份只有 `username`，内部整数 `id` 不用于分享/复制。

#### Agent 账号身份口径

- **身份定位**：Agent 是系统内受人类用户（owner）代管的一等公民账号，有独立 `id`、`username`、`kind = 'agent'` 及自身在各空间的成员角色。
- **不能登录**：无法通过密码登录（`/api/auth/login` 一律 401 `Invalid credentials`）、找回密码（`/api/auth/password/forgot` 静默返回受理但不发信）、Passkey 等方式建立交互式会话；`findSession` 对 `kind = 'agent'` 账号一律返回 `null`（即使 `sessions` 表强行插入亦会被过滤阻断），对外不泄露账号类型。
- **不能成为站点管理员**：`role` 锁定为 `user`；管理员通过 `PUT /api/admin/users/:id` 尝试提升其为 `admin` 时将被 400 拒绝（`Agent cannot be granted admin role`）。
- **生而有效**：由 owner 创建后立即生效（`is_active = 1`、`approval_status = 'approved'`、`email_verified = 1`），无需管理员审批或邮箱验证；密码哈希为不可比对的专用占位串（`!agent-unusable-hash`）。
- **所有者关系**：Agent 必须由有效的人类用户创建并归属其名下（`owner_user_id` 指向其 owner；Agent 自身不能拥有 Agent）。
- **管理操作**：站点管理员可对 Agent 账号执行停用、启用或彻底删除操作。

### user_2fa（TOTP + 邮箱验证码开关）

| 列                | 类型                       | 说明                                                                      |
| ----------------- | -------------------------- | ------------------------------------------------------------------------- |
| user_id           | INTEGER PK                 |                                                                           |
| totp_secret       | TEXT NULL                  | AES-GCM 密文，格式 `v1.<ivB64url>.<ctB64url>`，AAD = `ciki:totp:<userId>` |
| totp_enabled      | INTEGER NOT NULL DEFAULT 0 |                                                                           |
| totp_name         | TEXT NOT NULL DEFAULT ''   | `schema_v14` 追加；用户自定义 TOTP 名称                                   |
| email_otp_enabled | INTEGER NOT NULL DEFAULT 0 | `schema_v1` 基线内；邮箱验证码作为第二因子的开关（端点见「2FA 管理」）    |
| updated_at        | TEXT NOT NULL              |                                                                           |

### passkey_credentials

| 列            | 类型                       | 说明                                       |
| ------------- | -------------------------- | ------------------------------------------ |
| id            | INTEGER PK AUTOINCREMENT   | 内部整数 id                                |
| user_id       | INTEGER NOT NULL           | 索引                                       |
| credential_id | TEXT NOT NULL              | 唯一索引                                   |
| public_key    | TEXT NOT NULL              | base64                                     |
| counter       | INTEGER NOT NULL DEFAULT 0 | 每次认证后更新                             |
| transports    | TEXT NOT NULL DEFAULT ''   | JSON 数组文本                              |
| name          | TEXT NOT NULL DEFAULT ''   | `schema_v14` 追加；用户自定义 Passkey 名称 |
| created_at    | TEXT NOT NULL              |                                            |
| last_used_at  | TEXT NULL                  |                                            |

passkey 是否可用由该用户是否有行推导，没有开关列。

### sessions

| 列                                   | 类型                       | 说明                                 |
| ------------------------------------ | -------------------------- | ------------------------------------ |
| id                                   | TEXT PK                    | 行 UUID（对外只作为会话列表的 `id`） |
| token_hash                           | TEXT NOT NULL UNIQUE       | Cookie 令牌的 SHA-256                |
| user_id                              | INTEGER NOT NULL           | 索引                                 |
| needs_2fa_setup                      | INTEGER NOT NULL DEFAULT 0 | 1 = 受限会话（强制配置 2FA）         |
| created_at, last_seen_at, expires_at | INTEGER NOT NULL           | Unix 秒                              |
| ip, user_agent                       | TEXT NOT NULL DEFAULT ''   |                                      |

### auth_challenges（一次性挑战）

| 列                     | 类型                     | 说明                                                                                              |
| ---------------------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| key                    | TEXT PK                  | `SHA-256(令牌)` 或 `SHA-256("<purpose>:<uid>")`，不存原值                                         |
| user_id                | INTEGER NOT NULL         |                                                                                                   |
| purpose                | TEXT NOT NULL            | `2fa_login` / `totp_setup` / `passkey_register` / `passkey_auth` / `totp_used` / `password_reset` |
| payload                | TEXT NOT NULL DEFAULT '' | 挑战原文 / 加密后的 TOTP 待确认密钥 / `password_reset` 的 userId                                  |
| expires_at, created_at | INTEGER NOT NULL         | 均为 5 分钟过期（`totp_used` 90 秒、`password_reset` 600 秒）                                     |

消费语义：先读后 `DELETE`，`meta.changes=0` 视为已被消费；过期行在写入时顺带清理。

### auth_counters（权威限流/锁定）

| 列           | 类型                     | 说明                      |
| ------------ | ------------------------ | ------------------------- |
| key          | TEXT PK                  | `<action>:<account>:<ip>` |
| action       | TEXT NOT NULL            | 见下表                    |
| account      | TEXT NOT NULL DEFAULT '' | 邮箱/用户 id/空           |
| ip           | TEXT NOT NULL DEFAULT '' | 客户端 IP                 |
| count        | INTEGER NOT NULL         |                           |
| window_start | INTEGER NOT NULL         | Unix 秒                   |
| locked_until | INTEGER NULL             | Unix 秒                   |
| updated_at   | INTEGER NOT NULL         |                           |

单条 `INSERT … ON CONFLICT(key) DO UPDATE` 原子自增，窗口过期自动重置；登录成功按账号删除失败/锁定行。

| action                | account                            | 上限 / 窗口      | 说明                                                                    |
| --------------------- | ---------------------------------- | ---------------- | ----------------------------------------------------------------------- |
| login                 | 空                                 | 10 次 / 5 分钟   | 每 IP                                                                   |
| login_fail            | 邮箱                               | 5 次 / 15 分钟   | 第 5 次起锁 15 分钟                                                     |
| register              | 空                                 | 5 次 / 5 分钟    | 每 IP                                                                   |
| 2fa_verify            | 空                                 | 5 次 / 5 分钟    | 每 IP；另按 tempToken 记失败，5 次作废令牌                              |
| password_change       | 用户 id                            | 5 次 / 5 分钟    |                                                                         |
| reauth                | 用户 id                            | 5 次 / 5 分钟    | 2FA 敏感操作（新增/启用/关闭因子、删 passkey）的密码重认证              |
| setup                 | 空                                 | 3 次 / 10 分钟   | 每 IP，初始化前也生效                                                   |
| email_code_cd         | `${purpose}:${account}`            | 1 次 / 60 秒     | 发码冷却；第 2 次在窗口内即拒绝，`retryAfter` 秒级                      |
| email_code_send       | `${purpose}:${account}`            | 5 次 / 1 小时    | 账号+用途的小时配额；找回密码的 account 是小写 trim 邮箱，2FA 是 userId |
| email_code_send_ip    | 空                                 | 20 次 / 1 小时   | 每 IP 发码总量，防遍历账号                                              |
| email_code_verify     | `${purpose}:${account}`            | 5 次 / 10 分钟   | 校验请求计数；成功后清零该账号+用途，第 5 次错误会删除该码              |
| email_code_verify_ip  | 空                                 | 20 次 / 10 分钟  | 每 IP 校验总量，防单 IP 爆破                                            |
| password_reset_submit | 有效 token 的 userId（无效时为空） | 5 次 / 5 分钟    | 设新密码接口（找回密码第三步）                                          |
| smtp_config           | 管理员 userId                      | 10 次 / 5 分钟   | `PUT /api/admin/system/smtp`                                            |
| smtp_test             | 管理员 userId                      | 5 次 / 5 分钟    | `POST /api/admin/system/smtp/test`                                      |
| import_token          | 用户 id                            | 10 次 / 5 分钟   | `POST /api/me/import-tokens`                                            |
| import_auth_fail      | 空                                 | 20 次 / 5 分钟   | 每 IP；导入令牌校验失败（先拒后验）                                     |
| import                | 用户 id                            | 3000 次 / 5 分钟 | 导入接口调用配额                                                        |
| read_token            | 用户 id                            | 10 次 / 5 分钟   | `POST /api/me/tokens`（`kind=read`）                                    |
| read_auth_fail        | 空                                 | 20 次 / 5 分钟   | 每 IP；读接口令牌校验失败（先拒后验）                                   |
| read                  | 用户 id                            | 3000 次 / 5 分钟 | 读接口调用配额（读写令牌调读接口也计入）                                |
| write_token           | 用户 id                            | 10 次 / 5 分钟   | `POST /api/me/tokens`（`kind=write`）                                   |
| write_auth_fail       | 空                                 | 20 次 / 5 分钟   | 每 IP；写接口令牌校验失败（先拒后验）                                   |
| write                 | 用户 id                            | 600 次 / 5 分钟  | 写接口调用配额                                                          |

### email_codes（邮箱验证码）

| 列         | 类型                       | 说明                                                                            |
| ---------- | -------------------------- | ------------------------------------------------------------------------------- |
| user_id    | INTEGER NOT NULL           | 复合主键之一                                                                    |
| purpose    | TEXT NOT NULL              | `password_reset` / `2fa_login` / `2fa_enable` / `register_verify`（CHECK 约束） |
| binding    | TEXT NOT NULL DEFAULT ''   | `2fa_login` 为 `SHA-256(tempToken)`；其余用途为空串                             |
| code_hash  | TEXT NOT NULL              | `SHA-256("<purpose>:<userId>:<code>")`，64 位 hex；不存明文码                   |
| attempts   | INTEGER NOT NULL DEFAULT 0 | 错误次数；第 5 次错误删除该行                                                   |
| created_at | INTEGER NOT NULL           | Unix 秒                                                                         |
| expires_at | INTEGER NOT NULL           | Unix 秒；TTL 600 秒                                                             |

主键 `(user_id, purpose, binding)`：同一账号同一用途（同一 tempToken）只保留最新一枚码，重发 UPSERT 覆盖旧码。验证码为 6 位数字（`crypto.getRandomValues`，100000–999999），单次消费；成功校验用 `DELETE … WHERE … AND code_hash=? AND expires_at>? AND attempts<5` 原子消费，`meta.changes=1` 才算成功；每次发码顺带 `DELETE … WHERE expires_at < now`。

### system_settings

`key` TEXT PK、`value` TEXT、`updated_at` TEXT。键与默认值：

| key                            | 值                                                                                  | 默认                           |
| ------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------ |
| site_name                      | 站点名称                                                                            | `Ciki`                         |
| setup_page_enabled             | `0` / `1`                                                                           | 初始化后写 `0`                 |
| registration_enabled           | `true` / `false`                                                                    | `true`                         |
| registration_approval_required | `true` / `false`                                                                    | `true`                         |
| require_2fa                    | `true` / `false`                                                                    | `false`                        |
| smtp_config                    | SMTP 配置 JSON                                                                      | 未设置                         |
| r2_cleanup_lock                | 清理互斥锁 JSON（`{"token","startedAt","trigger","dryRun"}`），运行期存在、跑完即删 | 无（只有一轮清理在跑时才存在） |

`site_name` 是站点作用域的单值（浏览器页签标题、品牌区文字、登录页标题），仅管理员可改，长度 1–32 字符、不含控制字符；未播种时读端回退 `Ciki`。

`smtp_config` 形状（#48 契约）：

```json
{
  "host": "smtp.example.com",
  "port": 587,
  "encryption": "starttls",
  "username": "mailer@example.com",
  "password": "v1.<iv>.<ct>",
  "from": "noreply@example.com",
  "fromName": "Ciki"
}
```

只有 `password` 是密文（AES-GCM，格式 `v1.<ivB64url>.<ctB64url>`，AAD = `ciki:smtp:password`），其余字段明文；未设置或 JSON 损坏视为未配置。`encryption` ∈ `tls`（465 隐式 TLS）/ `starttls`（STARTTLS，失败即报错不回退明文）/ `none`（明文）。`emailConfigured` 只看非密字段（host/port/encryption/from 合法），不解密、不探测网络、永不抛错；读写与测试端点见「管理」。

### api_tokens（接口令牌，读写合表）

`schema_v3` 起一个令牌一行，`kind` 在创建时固定、之后不可变更：

| 列           | 类型                     | 说明                                     |
| ------------ | ------------------------ | ---------------------------------------- |
| id           | INTEGER PK AUTOINCREMENT | 令牌行 id；空间范围按它关联              |
| user_id      | INTEGER NOT NULL         | 令牌主人                                 |
| kind         | TEXT NOT NULL            | `read` / `write`（带 CHECK 约束）        |
| name         | TEXT NOT NULL            | 显示名，trim 后 ≤40 码点；可改名         |
| token_hash   | TEXT NOT NULL            | 令牌的 SHA-256 hex，唯一索引             |
| created_at   | TEXT NOT NULL            | ISO 时间                                 |
| last_used_at | TEXT NULL                | 每次通过该令牌调用接口时更新（按令牌行） |
| revoked_at   | TEXT NULL                | 非空即吊销                               |

- 明文只存于生成响应一次，库内只有哈希；不设过期列。
- 失效条件：吊销、用户被停用或未批准。校验每次回表并连 `users` 查激活/审批状态，所以停用立即生效。
- **读接口接受 `read` 与 `write` 两种 kind；`/api/write/*` 只接受 `write`**（findApiToken 查询直接带 kind 过滤），`kind = read` 的令牌调写接口一律 401，计入原有 `write_auth_fail` / `write` 限流桶。
- `name` 规则：trim 后留空用默认名（新建时「只读 Token」/「读写 Token」；存量迁移的自动名见 `schema_v3`）；超过 40 码点拒绝。kind 创建后不可变更。
- 与导入令牌**分表**：`api_tokens` 的 hash 进不了 `/api/import/*`，导入凭证也进不了 read/write 接口，双向 401。

### import_tokens（个人导入令牌，多行）

| 列           | 类型                     | 说明                                             |
| ------------ | ------------------------ | ------------------------------------------------ |
| id           | INTEGER PK AUTOINCREMENT | 导入凭证行 id；吊销按行                          |
| user_id      | INTEGER NOT NULL         | 令牌主人                                         |
| name         | TEXT NOT NULL            | 显示名，trim 后 ≤40 码点；留空默认「浏览器插件」 |
| token_hash   | TEXT NOT NULL            | 令牌的 SHA-256 hex（与会话同口径），唯一索引     |
| created_at   | TEXT NOT NULL            | ISO 时间                                         |
| last_used_at | TEXT NULL                | 每次通过该令牌调用导入接口时更新（按令牌行）     |
| revoked_at   | TEXT NULL                | 非空即吊销                                       |

- 每个浏览器插件凭证一行：新建追加、吊销按行，互不影响；`schema_v3` 把存量单行搬成多行并自动命名「浏览器插件」。
- 明文只存于生成响应一次，库内只有哈希；不设过期列。
- 失效条件：吊销、用户被停用或未批准。校验每次回表并连 `users` 查激活/审批状态，所以停用立即生效。
- 令牌只用于 `/api/import/*`，权限等同本人；令牌管理本身仍要会话 Cookie。

### token_space_scopes（令牌空间范围）

`schema_v3` 起一行 = 「**该令牌**可见该空间」，每枚接口令牌各存各的范围：

| 列       | 类型    | 说明                                               |
| -------- | ------- | -------------------------------------------------- |
| token_id | INTEGER | `api_tokens.id`（迁移时由 `(user_id, kind)` 映射） |
| space_id | INTEGER | 空间 id；已删除的空间留行无妨，交集自然排除        |

- **两列联合主键** `(token_id, space_id)`；无行 = 不限制。
- 语义与端点见「接口令牌管理与空间范围」；范围只能收窄、不能放大，每次令牌校验都回表。

### spaces

| 列                     | 类型                       | 说明                                                                    |
| ---------------------- | -------------------------- | ----------------------------------------------------------------------- |
| id                     | INTEGER PK AUTOINCREMENT   | 空间 id（整数）                                                         |
| slug                   | TEXT NOT NULL              | 对外路由用的短名（`/s/<slug>`），唯一、改名不自动变，可在空间设置中修改 |
| name                   | TEXT NOT NULL              | 名称，1–64 码点、不含控制字符                                           |
| description            | TEXT NOT NULL DEFAULT ''   | 描述，≤500 码点（允许换行）                                             |
| is_default             | INTEGER NOT NULL DEFAULT 0 | 1 = 默认空间；部分唯一索引保证全库只有一条                              |
| created_by             | INTEGER NOT NULL DEFAULT 0 | 创建者用户 id；0 = 无（播种时还没有用户）                               |
| created_at, updated_at | TEXT NOT NULL              | ISO 时间                                                                |

`slug` 的派生规则：创建空间时可指定（`POST /api/spaces` 可选 `slug`），未指定时由名称生成（改名不自动变，可在空间设置中修改）：名称小写、非字母数字换成 `-`、去首尾 `-`、最多 48 字符；结果为空或已被占用时用 `space-<id>`（数字 id，天然唯一，冲突再追加 `-2`、`-3`…）。前端拿到 `slug` 拼 `/s/<slug>/…` 即可，**不要用 id 拼空间路由**。

默认空间不可删除；其它空间只有在没有任何页面行（含回收站）时才可删除。

### space_members

| 列         | 类型             | 说明                                   |
| ---------- | ---------------- | -------------------------------------- |
| space_id   | INTEGER NOT NULL | 空间 id                                |
| user_id    | INTEGER NOT NULL | 用户 id                                |
| role       | TEXT NOT NULL    | `admin` / `editor` / `viewer`（CHECK） |
| created_at | TEXT NOT NULL    | ISO 时间                               |

主键 `(space_id, user_id)`；索引 `(user_id)`。空间至少保留一名 `admin`（改角色/移除最后一名 admin → 409 `LAST_SPACE_ADMIN`）。

### pages

| 列                     | 类型                       | 说明                                                                                    |
| ---------------------- | -------------------------- | --------------------------------------------------------------------------------------- |
| id                     | INTEGER PK AUTOINCREMENT   | 页面 id（整数，对外即 `/p/<id>`）                                                       |
| space_id               | INTEGER NOT NULL DEFAULT 0 | 所属空间（整数）                                                                        |
| parent_id              | INTEGER NULL               | 根页为 NULL；父子关系只在同空间内                                                       |
| title                  | TEXT NOT NULL              |                                                                                         |
| sort_order             | INTEGER NOT NULL DEFAULT 0 | 同级 0..n-1                                                                             |
| content_hash           | TEXT NOT NULL              | 正文对象的 sha256（64 位 hex）：内容桶里 `content/<hash>` 就是 TipTap JSON 的 gzip 本体 |
| content_html           | TEXT NOT NULL DEFAULT ''   | 服务端消毒后的 HTML（阅读页直读，不碰 R2）                                              |
| content_text           | TEXT NOT NULL DEFAULT ''   | 供搜索/摘要                                                                             |
| content_md             | TEXT NOT NULL DEFAULT ''   | 从正文派生的 Markdown（导出/机读用，**永不反写正文**）                                  |
| created_by, updated_by | INTEGER NOT NULL           | 用户 id（0 = 播种时无用户；用户删除后保留原 id，不置 0）                                |
| created_at, updated_at | TEXT NOT NULL              | ISO 时间                                                                                |
| deleted_at             | TEXT NULL                  | 软删时间                                                                                |

索引：`(space_id, parent_id, sort_order)`、`(space_id, deleted_at)`、`(parent_id, sort_order)`、`(deleted_at)`、`(updated_at)`、`(content_hash)`。

正文 JSON 不在 D1：`content_hash` 指向 `ciki-content` 桶里的对象（key `content/<sha256>`，值 = gzip 后的 JSON UTF-8 字节）。同一份正文全站共用一个对象；`content_html` / `content_text` / `content_md` 是它的派生件，写路径同一次 `db.batch()` 落库，正常保存/导入覆盖/回滚三条入口共用。版本增长的判等只看正文：「正文哈希 + HTML + 纯文本」三项全等即无改动，既不上传对象也不写版本行；标题属页级元数据，单独变化只原地改标题与搜索索引（不改版本号）。将来调整派生规则要重刷时，直接按 `content_hash` 重算 HTML/文本/MD 即可（不需要碰正文对象）。

### page_revisions

| 列           | 类型                     | 说明                                                     |
| ------------ | ------------------------ | -------------------------------------------------------- |
| id           | INTEGER PK AUTOINCREMENT | 内部行 id，**不对外**（API 用 `versionNo` 寻址）         |
| page_id      | INTEGER NOT NULL         | 所属页面                                                 |
| version_no   | INTEGER NOT NULL         | 页内版本号，从 1 连续递增；`UNIQUE(page_id, version_no)` |
| title        | TEXT NOT NULL            | 保存时的标题快照                                         |
| content_hash | TEXT NOT NULL            | 正文对象哈希（与 `pages.content_hash` 同一套 key）       |
| editor_id    | INTEGER NOT NULL         | 编辑者用户 id（0 = 已彻底删除）                          |
| created_at   | TEXT NOT NULL            | ISO 时间                                                 |

索引 `(page_id, version_no DESC)`、`(content_hash)`。新建页面追加首条；之后只有**正文有实际改动**的保存/回滚才追加一条（正文哈希 + HTML + 纯文本全等 = 无改动，不追加）；仅改标题不追加（标题当页级元数据原地更新，版本的 `title` 保留保存当时的快照）。版本号只在插入时由 `MAX(version_no)+1` 生成，删中间版本不会重排编号。

- 正文只有一份：内容桶里的 `content/<content_hash>`（gzip 的 TipTap JSON）。版本的 HTML/纯文本**不落库**，查看版本时按需渲染；`pages` 表另存了当前内容的派生列，阅读页不读 R2。
- 版本的 JSON 取到了、但无法按当前编辑器 schema 渲染时，查看与回滚都回 `422 {"error":"Revision content cannot be rendered: …","code":"REVISION_UNRENDERABLE"}`，不写回页面；正文**取不到**（`content_hash` 指向的对象整个不存在、内容桶整体不可用、gzip 字节已损坏）一律回 `500 {"error":"Page content unavailable","code":"CONTENT_MISSING"}`，与 `GET /api/pages/:id?format=json` 取不到正文同一口径。
- 「新 → 旧」的唯一排序口径是 `version_no DESC`（列表、修剪、最新一条判定、删除护栏共用）；`created_at` 只是与保存时刻对齐的展示时间戳，不参与排序，也不维持单调递增。
- 保留数（每页保留多少条）的读写与两处修剪见「GET /api/admin/settings」「PUT /api/admin/settings」「GET /api/admin/revisions/retention」「POST /api/admin/revisions/prune」，以及下方页面版本接口：写入时按设置在同事务里删除该页超出上限的最旧版本。

### pages_fts（FTS5 虚拟表）

```sql
CREATE VIRTUAL TABLE {prefix}pages_fts USING fts5(page_id UNINDEXED, title, content_text)
```

**同步方式**（不做触发器）：新建/有实际改动的保存/回滚时在同一个 `db.batch()` 事务里写 pages → 插 revision → `DELETE FROM pages_fts WHERE page_id=?` → 插入新索引行；无改动的保存不写 pages、不插 revision，也不重建索引；软删/彻底删同批删除索引行；恢复同批重建。索引与查询都做 CJK 逐字空格化（`团队` → `团 队`）：CJK 词按短语 `"团 队"`、拉丁词按前缀 `"ciki"*`，多词 AND；排序 `bm25(fts, 0, 10, 1)`。

### comments（页尾评论）

| 列         | 类型                     | 说明                                                           |
| ---------- | ------------------------ | -------------------------------------------------------------- |
| id         | INTEGER PK AUTOINCREMENT | 评论 id（整数）                                                |
| page_id    | INTEGER NOT NULL         | 所属页面；评论挂页面不挂版本                                   |
| parent_id  | INTEGER NULL             | NULL = 顶层；回复恒指向其顶层评论 id（只一级，不产生二级嵌套） |
| author_id  | INTEGER NOT NULL         | 用户 id（用户被彻底删除后评论保留，展示名回落「已注销用户」）  |
| body_md    | TEXT NOT NULL            | Markdown 原文（唯一真源；HTML 不落库，读时现算）               |
| created_at | TEXT NOT NULL            | ISO 时间                                                       |
| edited_at  | TEXT NULL                | 首次编辑的时刻；未编辑为 NULL                                  |
| deleted_at | TEXT NULL                | 软删时刻；非空即「已删除」                                     |

索引：`(page_id, created_at)`、`(parent_id)`、`(author_id)`。

- 回复的目标若本身是回复，写库前归一到它所属的顶层评论：`parent_id` 永远是顶层 id。
- **硬删随父页**：页面彻底删除（回收站清空）时其评论一并删除；页面软删（回收站）不动评论——评论接口随页面 404，恢复后原样回来。
- 评论不进 FTS、不进只读接口（一期范围外，不留口子）。

### notifications（站内通知）

| 列           | 类型                     | 说明                                         |
| ------------ | ------------------------ | -------------------------------------------- |
| id           | INTEGER PK AUTOINCREMENT | 通知 id（整数）                              |
| recipient_id | INTEGER NOT NULL         | 接收人用户 id（永不为 Agent 账号）           |
| actor_id     | INTEGER NOT NULL         | 操作人用户 id（评论者，可为人类或 Agent）    |
| type         | TEXT NOT NULL            | 类型：`comment`（文档评论）/ `reply`（回复） |
| page_id      | INTEGER NOT NULL         | 目标页面 id                                  |
| comment_id   | INTEGER NOT NULL         | 目标评论 id                                  |
| page_title   | TEXT NOT NULL DEFAULT '' | 页面标题快照（评论/页面被删后通知仍可读）    |
| excerpt      | TEXT NOT NULL DEFAULT '' | 评论纯文本截断 100 字快照                    |
| created_at   | TEXT NOT NULL            | ISO 时间                                     |
| read_at      | TEXT NULL                | 首次标已读的 ISO 时间；未读为 NULL           |

索引：`(recipient_id, read_at)`、`(recipient_id, created_at)`。

- 产生逻辑：评论创建成功后同步写入（不走 waker、不走队列），覆盖会话与 write 令牌。
- 接收人集合 = { 页面创建者 } ∪ { 父评论作者（回复时） } − { 评论者本人 } − { agent 账号 }。同一人只写一条（其为父评论作者时 type 取 `reply`，否则 `comment`）。
- 评论者是 agent 时照常通知人类接收人；agent 账号永不作为接收人。
- 通知写入失败不影响评论创建本身（降级记日志）。

### r2_cleanup_runs

| 列                                                                  | 类型                           | 说明                                                                                   |
| ------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------- |
| id                                                                  | INTEGER PK AUTOINCREMENT       | 行 id                                                                                  |
| kind                                                                | TEXT NOT NULL DEFAULT 'images' | `images`（图片桶）/ `content`（内容桶）：两类清理各记各的账                            |
| started_at / finished_at                                            | TEXT NOT NULL                  | ISO 时间                                                                               |
| trigger                                                             | TEXT NOT NULL                  | `cron` / `waker` / `manual`                                                            |
| status                                                              | TEXT NOT NULL                  | `ok`（跑完）/ `skipped`（20 天幂等兜底命中，只有自动入口会有）/ `failed`（扫描期异常） |
| dry_run                                                             | INTEGER                        | 1 = 只算不删；dry_run 行不计入 20 天兜底、也不进「最近一轮」                           |
| scanned / referenced / deleted / young_skipped / failed / truncated | INTEGER                        | 扫描数 / 引用数 / 删除数 / 未满 30 天跳过数 / 失败数 / 是否因上限截断                  |

索引 `(started_at)`、`(kind, started_at)`。每轮每类各一行，不含任何对象内容；清理自身除本表外只写 `system_settings` 的清理锁行（每类一把锁，见「system_settings」与「POST /api/admin/r2-cleanup」），不动任何业务表。

### waker_executions

waker 客户端 SDK 的 `executionId` 幂等账本：`execution_id` TEXT PK、`job_id`、`job_name`、`scheduled_for` INTEGER、`status`（`claimed` / `succeeded`）、`response_json`、`claimed_at`、`completed_at`。平台重试同一次执行时带同一个 `executionId`，由 SDK 原子认领去重；ciki 只负责建表，不改实现。

## 三、API

### public

#### GET /api/public（公开，可缓存 60 秒）

公开版本自证与公开事实端点，免鉴权，无敏感信息泄露：

```json
{
  "name": "Ciki",
  "version": "v1.0.0-4-8227065",
  "openapi": "/api/openapi.json",
  "agentGuide": "/api/public/agent-guide"
}
```

响应头含 `Cache-Control: public, max-age=60`（不含私有字段，允许短期缓存；部署流水线自证时通过 `?t=<timestamp>` 穿透缓存）。防泄露铁律：严禁返回 `tablePrefix`、`setup_page_enabled`、数据库连接等任何内部配置。

#### GET /api/openapi.json（公开，可缓存 60 秒）

公开只读 OpenAPI 3.1 规范元数据，免鉴权，响应 `Content-Type: application/json` 与 `Cache-Control: public, max-age=60`。
涵盖对外开放的全部令牌读接口（`/api/read/*`）、令牌写接口（`/api/write/*`）、支持 Agent 令牌的评论写接口（`/api/pages/:id/comments*`）与公开端点（`/api/public`）。`info.version` 与部署版本同源（读 `APP_VERSION`），携带契约版本 `x-contract-version: "1.0.0"`。

#### GET /api/public/agent-guide（公开，可缓存 60 秒）

公开只读 Agent 接入指引说明页，免鉴权，响应 `Content-Type: text/markdown; charset=utf-8` 与 `Cache-Control: public, max-age=60`。
内容随构建打包自 `docs/agent-guide.md`，页首附带同源构建版本与契约版本行，详见 [agent-guide.md](agent-guide.md)。

### setup

#### GET /api/setup/state（公开，no-store）

```json
{ "initialized": false, "enabled": true }
```

`initialized` = `{prefix}system_settings` 表存在；`enabled` = 未初始化恒 `true`，否则 `setup_page_enabled !== "0"`。不含表前缀与任何密钥，客户端用 `enabled` 决定是否展示初始化入口。

#### POST /api/setup（公开）

- 请求头：`X-Setup-Secret: <SETUP_SECRET>`（**只认请求头**，URL 参数无效；`GET /api/setup` 及 `/api/setup/*` 的其它 GET 返回 405 JSON）。
- 请求体（可选）：`{"language":"en"}`。只用于**全新库**播种默认空间的名字：`zh` → 「默认空间」，`en` → `Default Space`。取值口径与界面语言链一致——显式合法值优先（初始化页传当前界面语言），否则看 `Accept-Language` 首个标签（`en` 开头取 `en`，其余 `zh`），再缺省 `zh`；非法值不报错、按后两级回落。不带请求体的老调用先看 `Accept-Language`、再按 `zh`。已有数据的库再调一次不会改名。
- 200：

```json
{
  "success": true,
  "tablePrefix": "ciki_",
  "migrations": [{ "name": "schema_v1", "status": "applied" }]
}
```

`status` 为 `applied` 或 `skipped`（已初始化后再调用只做幂等检查/迁移，全部 `skipped`）。

- 403 `{"error":"Invalid setup secret"}`；409：

```json
{
  "success": false,
  "code": "PREFIX_CONFLICT",
  "error": "…",
  "resolvedPrefix": "ciki_",
  "detectedPrefixes": ["other_"]
}
```

（检测到另一前缀下已初始化，或当前前缀被非 ciki 的 `users` 表占用时中止，绝不另建第二套表、也不静默复用别人的表）

- 409 的判定依据是 ciki 专属三件套 `users` + `pages` + `pages_fts`：另一前缀下三者齐备才算“已在本库初始化”；当前前缀已被一张非 ciki 结构的 `users` 表占用时同样 409（`code` 仍为 `PREFIX_CONFLICT`，`error` 说明冲突表），绝不静默复用别人的表。
- 409 账本冲突：新旧迁移账本同时存在（或旧账本表结构不符、不是 ciki 的账本）时以 409 中止，两张表一个都不动，等人工确认只保留一套后重试：

```json
{
  "success": false,
  "code": "LEDGER_CONFLICT",
  "error": "…",
  "resolvedPrefix": "ciki_",
  "ledgers": ["_ciki_schema_migrations", "ciki_schema_migrations"]
}
```

- 429：每 IP 每 10 分钟 3 次。
- 初始化完成时显式写 `setup_page_enabled=0`（只门控页面，不门控密钥接口）。

#### POST /api/admin/r2-cleanup（管理员会话）

手动触发一轮 R2 孤儿清理：入口在「系统管理 → 其他」页的两步 UI（第一步 dry run 预览、第二步实跑再确认；按钮与文案见前端单）。

请求体可选：`{"dryRun": true}` 只算不删；缺省或 `false` 为真实删除；`{"kind": "images"|"content"}` 选桶——`images`（缺省，扫 `ciki-assets`）或 `content`（扫 `ciki-content`，即正文对象 GC）。不传 `kind` 的老调用行为不变。

- **手动实跑不受 20 天幂等闸约束**（定版第 4 条：该闸只约束 Cron / waker 两个自动入口），30 天龄规则照旧——因此手动接口不会再回 `status:"skipped"`。
- **并发互斥按 `kind` 分区**：图片与内容各自一把锁，两类可以同时跑（互不依赖）；同一类同一时刻只许一轮在跑（自动或手动、真实或 dry run 都算）。已有在跑的一轮时回 `409 {"error":"Cleanup already running","code":"CLEANUP_IN_PROGRESS","retryAfter":<秒>}`，不扫、不删、不写日志行；`retryAfter` 是当前清理锁的剩余秒数（整数 ≥1），到点后以同样请求重试即可。
- **单轮真删上限沿用 200**：触顶即停止删除、`deleted` 停在 200、`truncated: true`（扫描照常跑完，计数完整）。
- 200 返回本轮摘要；扫描期异常时失败行已落库，接口回 `500 {"error":"Cleanup failed"}`。

`{"dryRun": true}` 的 200：

```json
{
  "kind": "images",
  "startedAt": "2026-11-08T17:00:00.000Z",
  "finishedAt": "2026-11-08T17:00:01.500Z",
  "trigger": "manual",
  "status": "ok",
  "dryRun": true,
  "scanned": 42,
  "referenced": 30,
  "deleted": 5,
  "youngSkipped": 7,
  "failed": 0,
  "truncated": false,
  "prunable": 5,
  "prunableBytes": 7340032
}
```

`{"dryRun": false}` 的 200 与上面逐字段相同，只是**不含** `prunable` / `prunableBytes`。

字段口径：`scanned` = **本 kind 那个桶**的对象总数（分页列全桶）；`referenced` = 引用集去重后的 key 数——`images` 为 `users.avatar_key` ∪ 全部页面 `content_html`/`content_md` ∪ 全部历史版本正文（从内容桶取回解压后扫）里的 `/api/files/<key>`，回收站页面与它们的版本同样计入；`content` 为全部 `pages.content_hash` ∪ 全部 `page_revisions.content_hash`（含回收站）；`deleted` = 本轮删除数（`dryRun` 时为「按 200 上限的将删数」，触顶同样置 `truncated`）；`youngSkipped` = 未被引用但 uploaded 距今不足 30 天而跳过的对象数；`failed` = 单个对象删除失败数（不中断整轮）；`truncated` = 是否因单轮删除上限（200）而停止删除；`prunable` = 满足「未被引用且 uploaded 距今 >30 天」的对象总数，**不受 200 上限截断**；`prunableBytes` = 上述对象的 R2 对象大小之和（字节）。
（注：`images` 清理范围覆盖 `ciki-assets` 桶全量资产，包含 `avatars/`、`pages/`、`imports/` 以及 `embeds/` 动画文件；引用扫描同时匹配 Excalidraw 画布块与 htmlEmbed 内容块的 `data-key`、`sceneKey` 与 TipTap JSON 中的 `key`，被引用的 embed 资产不误删，删页或删块后孤儿可清）。

`prunable` / `prunableBytes` 只出现在 dry run 响应里，不入日志表——实跑命中 200 上限时 `deleted` 会小于第一步看到的 `prunable`，这是「再点一次接着删」的正常状态（不是失败）：前端第二步据 `truncated: true` 提示「本轮已删 200 个，仍有剩余，可再跑一轮」。

**两类清理互不越界**：`images` 只 list/delete `ciki-assets`，`content` 只 list/delete `ciki-content`，代码与日志都分开；同一份数据不会因为另一类没引用就被删。

#### GET /api/admin/r2-cleanup?kind=images|content（管理员会话）

`kind` 缺省为 `images`，决定读哪一类的日志与锁（响应里回显 `kind`）：

```json
{
  "kind": "images",
  "lastRun": {
    "startedAt": "…",
    "finishedAt": "…",
    "trigger": "cron",
    "status": "ok",
    "dryRun": false,
    "scanned": 42,
    "referenced": 30,
    "deleted": 5,
    "youngSkipped": 7,
    "failed": 0,
    "truncated": false
  },
  "running": {
    "startedAt": "2026-11-08T17:00:00.000Z",
    "trigger": "manual",
    "dryRun": true,
    "retryAfter": 900
  }
}
```

`lastRun` 是最近一轮**真实**运行（`dry_run=0` 且 `status<>"skipped"`），从未跑过为 `null`。这是「系统管理 → 其他」页那一行摘要的唯一数据源。

`running` 是此刻的运行态，读该类清理在 `system_settings` 的锁行、按 30 分钟 TTL 判它是否仍有效（另一类在跑不影响本类）：

| 字段                 | 类型                              | 口径                                                                 |
| -------------------- | --------------------------------- | -------------------------------------------------------------------- |
| `running`            | object \| null                    | `null` = 没人持有有效清理锁（无锁行，或锁已过期）                    |
| `running.startedAt`  | string（ISO 8601）                | 持锁那一轮的起始时刻                                                 |
| `running.trigger`    | `"cron"` / `"waker"` / `"manual"` | 持锁入口                                                             |
| `running.dryRun`     | boolean                           | 持锁那一轮是否只算不删                                               |
| `running.retryAfter` | number（整数 ≥1，秒）             | 锁剩余有效期；与 POST 的 409 `retryAfter` 同一算法，同一时刻取值相同 |

`running` 与 `lastRun` 互不影响：前者只读锁行、后者只读日志表，有人正在跑也不会改变摘要行。前端在页面加载时按 `running` 禁用触发按钮并显示「清理进行中」，`null` 才可点。

#### POST /api/admin/r2-cleanup/all（管理员会话）

手动把两类清理各跑一轮（「全部清理」按钮）：请求体可选 `{"dryRun": true}`，200 返回 `{"runs": [...]}`，每项是该类的一轮摘要；某一类正被别的入口占着时该项为 `{"kind":…,"status":"busy","retryAfterSeconds":…}`，另一类照跑。

#### GET /api/admin/storage（管理员会话）

「系统管理 → 其他」页的体积与数量口径：

```json
{
  "pageCount": 128,
  "trashedPageCount": 6,
  "revisionCount": 342,
  "spaceCount": 3,
  "userCount": 9,
  "databaseSizeBytes": 10485760,
  "assetsSizeBytes": 5242880,
  "contentSizeBytes": 2097152,
  "assetsObjectCount": 64,
  "contentObjectCount": 342,
  "sizeScope": "own-database",
  "measure": "cloudflare-d1-api"
}
```

- `databaseSizeBytes` = Cloudflare D1 REST API 的 `result.file_size`（`GET /accounts/{account_id}/d1/database/{database_id}?fields=file_size`，服务端调用，令牌复用组织级共用的 `CLOUDFLARE_API_TOKEN`）。D1 运行时拒绝 `PRAGMA page_count`（`SQLITE_AUTH`），所以不再用页计数。
- `assetsSizeBytes` / `contentSizeBytes` = 两个 R2 桶（图片 `ciki-assets` 绑定 `R2`、正文 `ciki-content` 绑定 `CONTENT`）各自的字节总量：服务端用绑定分页 `list()`（每页 1000，循环到 `truncated: false`）累加对象 `size`，**每次打开管理页现算、不加缓存**，两桶分别统计、不合并。走绑定而非 Cloudflare 分析 API：`list()` 就是桶内真实对象的权威口径。
- `assetsObjectCount` / `contentObjectCount` = 与体积同一次遍历得到的对象数，**本期前端不显示**，随接口备用。
- 某一桶统计失败时该项为 `null`（另一桶照常给数）：`list()` 抛错、截断页不给游标、游标原地踏步或回到见过的值（防死循环）都算失败；**不返回扫了一半的求和**，也不用 0 顶替。前端对 `null` 一律不渲染该项（空桶的真 0 正常显示 `0 B`）。
- **`sizeScope` 恒为 `"own-database"`**：Ciki 的 D1 是本项目独占库（裸表名、无前缀），这个数字就是**本站整库**体积，前端照此标注即可（不要写成「共享库」）。
- 取不到时 `databaseSizeBytes: null`、`measure: "unavailable"`——**不用行数估算冒充体积**，前端显示「不可得」。取不到包括：令牌/账号/库 ID 未配置或仍是占位值（这时连请求都不发）、HTTP 失败（含令牌缺 D1 读的 401/403）、超时、响应里没有可用的 `file_size`。
- 服务端缓存：成功 5 分钟、失败 60 秒（isolate 内），避免管理页刷新反复调 API。**只缓存 D1 体积**，两个 R2 桶体积不缓存。
- 页数等计数都从 D1 现算，不含正文对象（正文在 R2，不占库体积）。

### waker 回调（`POST /_waker/execute`，不走会话）

月度清理的第二个触发入口：只看 `WAKER_SIGNING_KEY` 的取值（三态），不设 `WAKER_MODE`。

- 已配置（其余非空值）：waker 平台回调本入口，验签通过后执行一轮；Worker 内置 Cron 的 `scheduled()` 检测到真 key 直接跳过（若在 `cloudflare.config.ts` 中配置了 `triggers.scheduled`，靠取值让路）。
- 显式关闭（保留值 `false`，大小写敏感）：本入口与内置 Cron 都不自动跑；本入口 fail closed，回 `500 signing_key_missing`（`false` 绝不当验签钥）；`scheduled()` 跳过且不回落 Cron，只记一条「显式关闭」日志。管理员手动清理不受影响。
- 未配置（非字符串 / 空 / 空白 / `*_PLACEHOLDER`）：本入口 fail closed，回 `500 {"ok":false,"error":{"code":"signing_key_missing"}}`，不碰数据库、不进业务；清理走内置 Cron。

协议按 waker 客户端 SDK 的冻结契约（ciki 不另发明）：头 `X-Waker-Timestamp`（epoch 秒）、`X-Waker-Execution-Id`、`X-Waker-Job-Id`、`X-Waker-Signature`（`v2=<hex>`）；HMAC-SHA256 覆盖 `<timestamp>\n<executionId>\n<jobId>\n<rawBody>`；时间窗 300s；`executionId` 由 `{prefix}waker_executions` 去重，重复投递回 200 `duplicate` 且不再跑业务。

| 状态码 | `error.code`          | 含义                                                                                          |
| ------ | --------------------- | --------------------------------------------------------------------------------------------- |
| 400    | `invalid_request`     | 缺签名头 / 请求体非法 / id 与头不一致                                                         |
| 401    | `invalid_signature`   | 签名校验失败                                                                                  |
| 401    | `stale_timestamp`     | 时间戳超出 300s 窗口（防重放）                                                                |
| 404    | `unknown_job`         | 任务名不是 `monthly-r2-orphan-cleanup`                                                        |
| 500    | `job_failed`          | 业务抛错（平台按同一 executionId 重试）                                                       |
| 500    | `signing_key_missing` | 未配置 `WAKER_SIGNING_KEY`（含空值与占位值），或设为保留值 `false` 显式关闭（均 fail closed） |

**管理面一次性静态注册**（舰队侧动作，ciki 不代填、不调注册 API）：

| 项       | 值                                         |
| -------- | ------------------------------------------ |
| 回调 URL | `https://<站点域名>/_waker/execute`        |
| 任务名   | `monthly-r2-orphan-cleanup`                |
| cron     | `0 1 1 * *`                                |
| 时区     | `Asia/Shanghai`（= 每月 1 日 01:00，低峰） |

### 鉴权

#### GET /api/auth/config（公开）

```json
{
  "siteName": "Ciki",
  "registrationEnabled": true,
  "registrationApprovalRequired": true,
  "emailConfigured": false
}
```

`siteName` 未登录也可读（登录页标题要用），不含敏感信息。`emailConfigured` 是站点级公开事实（只说明 SMTP 非密字段是否配置好），用于登录页/找回密码入口判断是否展示邮件入口，不针对任何账号。

#### POST /api/auth/register

```json
{ "email": "a@b.c", "password": "至少 8 位", "language": "en" }
```

`language` 可选（注册页当前显示语言），只认 `zh` / `en`：缺失、非字符串或不支持的值一律回退 `zh`，**不阻断注册**。

- 201 `{"success":true,"approvalRequired":false,"emailVerificationRequired":false}`。
- 用户表为空时：首个用户为 `admin`、直接批准并激活、邮箱直接视为已验证（`emailVerificationRequired:false`）。其余用户按 `registration_approval_required` 落 `pending`（`approvalRequired:true`）或直接批准，邮箱一律未验证（`emailVerificationRequired:true`）：注册成功后在后台发一封 `register_verify` 验证码邮件（6 位、10 分钟、单次消费），响应不等发信。
  - 「注册首封」只写入 60 秒重发冷却（`email_code_cd`），**不占**每小时 5 封的发码配额（只有重发才占 `email_code_send`）：用户刚注册就能收到码，随即点重发也不会把刚发出的码作废。
- **站点未配置发信时，普通自助注册（非首个用户）直接 503 `{"error":"Email delivery is not configured","code":"EMAIL_NOT_CONFIGURED"}` 且不建号**——避免留下永远验证不了的账号。首个管理员与管理员后台建号不受此限。
- 服务端把 `username` 初始化为邮箱前缀（按码点截断 40，重名自动加 `-2`、`-3` 后缀——大小写不敏感，后缀算在 40 码点内），客户端不能在注册时指定它；同时改的并发请求由唯一索引兜底、撞键换下一个后缀重试，不回 500；`public_id` 已不存在。
- 400 校验失败；403 `code:"REGISTRATION_DISABLED"`；409 `code:"EMAIL_TAKEN"`（唯一约束冲突一律映射成这个 409，含并发撞键）；503 `code:"EMAIL_NOT_CONFIGURED"`（见上）。

#### POST /api/auth/email/verify（公开：注册邮箱验证）

```json
{ "email": "a@b.c", "code": "123456" }
```

不要求会话（未验证的账号还登录不了）。验证成功只把 `email_verified` 置 1、作废这枚码，**不自动登录、不下发 Cookie**；之后按正常流程登录。

- 成功 200 `{"success":true}`。
- 400 `{"error":"Invalid email format","code":"INVALID_EMAIL"}`；其余失败一律 400 `{"error":"Invalid or expired code","code":"INVALID_CODE"}`——未知邮箱、已停用/已拒绝账号、已验证账号、码错、过期、已用过全部同形（未知邮箱也跑一遍同成本哈希，不暴露账号状态）。
- 限频 `email_code_verify` / `email_code_verify_ip`（用途 `register_verify`、账号是小写 trim 后的邮箱）：5 次 / 10 分钟、每 IP 20 次 / 10 分钟，超限 429 `{"error":"Too many requests","code":"RATE_LIMITED","retryAfter":秒}`。错码让 `email_codes.attempts+1`，第 5 次错误删除该码；成功清零该邮箱的失败计数。

#### POST /api/auth/email/resend（公开：重发注册验证码）

```json
{ "email": "a@b.c" }
```

- 顺序固定：邮箱格式（400 `INVALID_EMAIL`）→ 站点发信（未配置 503 `EMAIL_NOT_CONFIGURED`，不写计数）→ 限频 → 查账号。
- **唯一受理响应是 200**，没有任何「账号不存在」之类的差异：

```json
{ "success": true, "cooldownSeconds": 60 }
```

- 账号不存在、已停用、已拒绝、已通过验证、发送失败、60 秒冷却期内重复请求：一律 200 但不发信（冷却期内也不重发）。
- 限频复用 `email_code_cd` / `email_code_send` / `email_code_send_ip`（用途 `register_verify`、账号为邮箱）：60 秒冷却、每小时 5 封、每 IP 每小时 20 封；小时配额用尽 429 `{"error":"Too many requests","code":"RATE_LIMITED","retryAfter":秒}`（冷却期仍是 200）。
- 限频在查账号**之前**消费：上面那些静默场景（含已验证账号、未知邮箱）同样计入冷却与每小时配额，只是响应形状不变——前端按 200 正常起倒计时即可，不要假设「已验证账号不计数」。

#### POST /api/auth/login

```json
{ "email": "a@b.c", "password": "…" }
```

响应之一：

```json
{ "success": true, "user": { "id": 1, "email": "…", "role": "admin" } }
```

```json
{
  "requires2fa": true,
  "tempToken": "…",
  "availableMethods": ["totp", "passkey", "email_otp"]
}
```

```json
{
  "success": true,
  "needs2faSetup": true,
  "user": { "id": 1, "email": "…", "role": "user" }
}
```

- 第一种与第三种同时下发 `ciki_session` Cookie；第三种是受限会话（`require_2fa` 打开且用户未配置任何方法），只能访问 `/api/me`、`/api/auth/logout`、`/api/auth/2fa/totp/*`、`/api/auth/2fa/passkey/*`、`/api/auth/2fa/email-otp/*`。
- `availableMethods` 顺序固定 `totp` → `passkey` → `email_otp`，只列真实可用的方式：`email_otp` 仅在用户 `email_otp_enabled=1` **且**站点 `emailConfigured` 时出现。若用户已启用的方式被过滤后一个不剩（只剩邮箱验证码、但站点发信不可用），登录以 403 `{"error":"Two-factor method unavailable","code":"2FA_METHOD_UNAVAILABLE"}` 失败关闭，**不静默降级为只验密码**、也不下发 Cookie。
- `tempToken` 是 5 分钟有效的一次性登录挑战，交给 2FA 验证步骤。
- 失败：401 `{"error":"Invalid credentials"}`；403 `{"error":"…","code":"ACCOUNT_PENDING_APPROVAL"|"ACCOUNT_REJECTED"|"EMAIL_NOT_VERIFIED"}`；429 `{"error":"Too many requests","code":"RATE_LIMITED"}` 或 `{"error":"Account locked","code":"ACCOUNT_LOCKED","retryAfter":秒}`。
- 邮箱未验证的账号不能登录：403 `{"error":"Email not verified","code":"EMAIL_NOT_VERIFIED"}`。判定顺序为「已拒绝 → **未验证** → 待审批 → 停用」：未验证排在待审批之前（用户自己能完成验证，登录页据此给出「重新发送验证码」），验证完仍未批准的再报 `ACCOUNT_PENDING_APPROVAL`。

#### POST /api/auth/2fa/verify

```json
{ "tempToken": "…", "method": "totp", "code": "123456" }
```

`method` 认 `totp` 与 `email_otp`（`passkey` 走下面两个 passkey 端点，传其它值 400）。

- `totp`：校验 TOTP 动态码，并用 `totp_used` 挑战行防同一枚码重放。
- `email_otp`：先确认该账号 `email_otp_enabled=1`（否则 400 `{"error":"Email code is not enabled for this account","code":"METHOD_NOT_ENABLED"}`）、站点仍 `emailConfigured`（两步之间被关掉发信则 503 `EMAIL_NOT_CONFIGURED`，纵深防御），再按用途 `2fa_login`、`binding = SHA-256(tempToken)` 原子消费验证码；错码/已消费的码一律 401 `{"error":"Invalid verification code"}`，用于登录第二步的验证码第 5 次错误删除。

成功：200 `{"success":true,"user":{…}}` + `ciki_session` Cookie。失败：401（挑战无效/过期/验证码错），同一 `tempToken` 失败 5 次后作废；每 IP `2fa_verify` 5 次/5 分钟，超过 429 带 `retryAfter`。

#### POST /api/auth/2fa/email-otp/send-login（公开）

登录第二步选了邮箱验证码时发码：

```json
{ "tempToken": "…" }
```

- 只认有效的 `2fa_login` 挑战；缺失 `tempToken` 400，无效/过期 401 `{"error":"Invalid or expired 2FA session"}`。
- 账号未启用邮箱验证码 400 `{"error":"Email code is not enabled for this account","code":"METHOD_NOT_ENABLED"}`；站点未配置发信 503 `EMAIL_NOT_CONFIGURED`；账号被停用/未批准 403 `{"error":"Account is disabled"}`。
- 通过后生成 6 位码（10 分钟有效、单次消费，`binding = SHA-256(tempToken)`），发到**账号邮箱**（v1 不支持另设收码邮箱）；重发覆盖旧码。
- 限频复用 `email_code_cd` / `email_code_send` / `email_code_send_ip`（用途 `2fa_login`、账号为 userId）：60 秒冷却、每小时 5 封、每 IP 每小时 20 封，超限 429 带 `retryAfter`。
- 成功 200 `{"success":true,"cooldownSeconds":60,"expiresInSeconds":600}`；发送失败 502 `{"error":"SMTP send failed: …","code":"SMTP_SEND_FAILED"}`（原因已脱敏、不含密码）。

#### POST /api/auth/2fa/passkey/authenticate/options

```json
{ "tempToken": "…" }
```

返回 `@simplewebauthn` 的 PublicKeyCredentialRequestOptions（含 `challenge`）。

#### POST /api/auth/2fa/passkey/authenticate/verify

请求体 = 上一步 `tempToken` + WebAuthn assertion 字段（`id`、`rawId`、`response`、`type` 等）。成功：200 `{"success":true,"user":{…}}` + Cookie。

#### POST /api/auth/logout

删除当前会话行并清 Cookie：`{"success":true}`。

#### POST /api/auth/refresh

用当前 Cookie 轮换令牌（换新 `token_hash`、过期推到 7 天后，回写 Cookie）：200 `{"success":true}`；无/过期/已吊销 401。

#### 找回密码（三步，均公开）

`发送验证码 → 校验验证码换一次性 resetToken → 用 resetToken 设新密码`。验证码与 resetToken 都一次性，任何一步超时都从发码重来。三条端点不需要会话：只认邮箱 + 验证码 / 令牌。

**(1) POST /api/auth/password/forgot**（发码）

```json
{ "email": "a@b.c" }
```

- 顺序固定：邮箱格式（缺失/非法 400 `{"error":"Invalid email format","code":"INVALID_EMAIL"}`）→ 站点发信（未配置 503 `{"error":"Email delivery is not configured","code":"EMAIL_NOT_CONFIGURED"}`，不写任何计数）→ 限频 → 查账号。
- 限频复用 `email_code_cd` / `email_code_send` / `email_code_send_ip`（用途 `password_reset`、账号是小写 trim 后的邮箱，未知邮箱也计数）：60 秒内重复请求返回 200 但不重发；每小时第 6 封或每 IP 每小时第 21 封 429 `{"error":"Too many requests","code":"RATE_LIMITED","retryAfter":秒}`。
- 账号存在、`is_active=1` 且 `approval_status='approved'` 才生成并投递 `password_reset` 验证码（6 位、10 分钟、单次消费）；发码与 SMTP 投递都在 `waitUntil` 里后台执行，响应不等发信。未知 / 已停用 / 未批准 / 发送失败一律静默成功，不发信、不写码。
- 成功（含冷却期内的静默不发）：200 `{"success":true,"cooldownSeconds":60}`。对外只有三种状态：400 格式错、503 站点未配置、200 成功（配额用尽时 429），防枚举。

**(2) POST /api/auth/password/verify**（验码换 resetToken）

```json
{ "email": "a@b.c", "code": "123456" }
```

- 限频 `email_code_verify` / `email_code_verify_ip`（用途 `password_reset`、账号为邮箱；5 次 / 10 分钟、每 IP 20 次 / 10 分钟），超限 429。
- 账号不存在、已停用、未批准、验证码不存在、过期、哈希不匹配——全部 400 `{"error":"Invalid or expired code","code":"INVALID_CODE"}`；未知账号也按固定假 userId 做一次同成本的 SHA-256。错码让 `email_codes.attempts+1`，第 5 次错误删除该码；成功清零该邮箱的验码失败计数并原子消费该码。
- 成功时在 `auth_challenges` 写一次性 resetToken：明文 32 字节 base64url（43 字符）只在响应里出现一次，库内只存 `SHA-256(令牌)`，`purpose='password_reset'`、`payload=userId`、TTL 600 秒。
- 成功 200 `{"success":true,"resetToken":"…","expiresIn":600}`。

**(3) POST /api/auth/password/reset**（只认 resetToken，不传邮箱）

```json
{ "resetToken": "…", "newPassword": "至少 8 位" }
```

- 令牌不存在/已过期/已用 400 `{"error":"Invalid or expired reset token","code":"INVALID_RESET_TOKEN"}`。
- 提交限流 `password_reset_submit`（能解析出用户时按 userId+IP，否则空账号+IP；5 次 / 5 分钟），超限 429。
- 强度校验沿用注册/改密口径（字符串且 ≥8 位），不满足 400 `{"error":"Password must be at least 8 characters","code":"WEAK_PASSWORD"}` 且**不消费令牌**。
- 用户已不存在 / 已停用 / 未批准按令牌无效处理（400 `INVALID_RESET_TOKEN`）。
- 成功在一个 `db.batch()` 事务里原子完成：消费令牌（`changes=1` 才算成功；写密码的 UPDATE 带令牌存在守卫，并发重放不会把失败那次的密码写进去）→ 更新 `password_hash` → 删除该用户**全部会话** → 删除其全部 `auth_challenges` 与 `email_codes`。
- 成功 200 `{"success":true}`，**不自动登录、不下发 Cookie**；旧密码与该账号全部既有会话立即失效（包括发起重置前已登录的会话），前端提示重新登录。2FA 配置（`user_2fa`）不受影响。
- 并发/重放：同一令牌第二次提交 400 `INVALID_RESET_TOKEN`。

改密联动：`PUT /api/me/password`（主动改密）与 `PUT /api/admin/users/:id` 带 `password`（管理员改密）的会话口径不变，但都会清掉该用户未使用的 `password_reset` 验证码与 resetToken。

### 我的

#### GET /api/me

```json
{
  "id": 1,
  "username": "alice",
  "email": "…",
  "role": "admin",
  "avatarUrl": "/api/files/avatars/<uuid>.png",
  "bio": "全栈开发者，专注知识库协作",
  "themeStyle": "nova",
  "language": "zh",
  "approvalStatus": "approved",
  "createdAt": "2026-11-07T12:00:00.000Z",
  "twofa": {
    "totpEnabled": false,
    "totpName": null,
    "passkeyEnabled": false,
    "passkeyCount": 0,
    "passkeys": [],
    "emailOtpEnabled": false
  }
}
```

`id` 是内部整数主键（前端判断「是不是我」可以用它，但不要展示或复制给别人）；对外身份只有 `username`，`publicId` 字段已删除。`avatarUrl` 未设置头像时为 `null`；图片本身要会话才能读。`bio` 是一句话简介（纯文本，人类用户原样输出，Agent 账号恒为空串 `""`）。`language` 是界面语言（`zh` / `en`），登录后前端以它为准。受限会话也可访问（前端据此跳 2FA 设置）。`twofa` 的四个字段并列：`totpEnabled` / `passkeyEnabled` / `passkeyCount` / `emailOtpEnabled`（邮箱验证码开关，前端设置页靠这个字段名显示「已开启」并判断重认证）。
`twofa` 扩展字段：`totpName`（开启时回显名字，未自定义时为 `"TOTP"`，未开启时为 `null`）；`passkeys` 为凭证列表数组（每项包含 `name`、`createdAt`、`lastUsedAt`、`credentialId`）。
`themeStyle` 是主题风格（`nova` / `paper` / `natural` / `eink` / `notion` / `sketch`，默认 `nova`），登录后前端以它为准；历史或非法值归一化兜底 `nova`；Agent 账号不作特殊处理（默认 `nova`）。

#### PUT /api/me/profile

```json
{
  "username": "观察者",
  "avatarKey": "<uuid>.png",
  "language": "en",
  "bio": "一句话简介"
}
```

- 字段均可选，但至少给一个，否则 400 `{"error":"Nothing to update"}`；200 返回与 `GET /api/me` 完全相同的对象。各字段互不影响、可单独提交，写入是一次 `UPDATE`：任一字段校验失败整单 400、一行都不写。
- `username`：trim 后 1–40 个码点、不含控制字符，否则 400 `code:"INVALID_USERNAME"`；**必须唯一（大小写不敏感，`Alice` 与 `alice` 算重名；改成自己当前名字含只改大小写不算撞名）**，撞名 409 `code:"USERNAME_TAKEN"`（并发下由库内唯一索引兜底，同样 409 而非 500）；不自动加后缀。
- `avatarKey`：**兼容保留，前端不再使用**（改头像走下面的 `POST /api/me/avatar`）。取值必须是本人上传过、且 R2 中仍存在的 key，**仅接受 `avatars/` 前缀**（其余类别如 `pages/`、`imports/` 或存量平铺 key 均回 400 `code:"INVALID_AVATAR"`，防止绕过头像归一化）；`null` 表示清除头像；其它 400 `code:"INVALID_AVATAR"`。换成新头像后旧对象被删除。
- `language`：只认精确的 `zh` / `en`（不 trim、不做大小写归一），其它值（含 `null`、数字）400 `{"error":"language must be zh or en","code":"INVALID_LANGUAGE"}`。只带语言不影响 username 与头像。
- `bio`：接受可选纯文本，去首尾空白，按 Unicode 码点（`Array.from(str).length`）计上限 100，超长或类型非字符串回 400 `{"error":"...","code":"INVALID_BIO"}`；人类用户原样保存，Agent 账号无资料编辑入口（`bio` 恒为空串 `""`）。
- `id` / `email` 只读：传了也不生效（只认上面四个字段）。

#### PUT /api/me/theme（需会话）

```json
{
  "themeStyle": "paper"
}
```

- 独立主题风格保存接口：只写 `users.theme_style` 一个字段，不连带其他资料字段。
- 入参接受 `themeStyle`（或兼容 `style`），取值严格为 `"nova"`、`"paper"`、`"natural"`、`"eink"`、`"notion"` 或 `"sketch"`。
- 非法值（如非字符串、未知风格等）返回 400 `{"error":"themeStyle must be nova, paper, natural, eink, notion or sketch","code":"INVALID_THEME_STYLE"}`。
- 成功返回与 `GET /api/me` 完全相同的对象（复用 `meDto`）。
- 同时提供 `PUT /api/me/theme-style` 作为别名端点。

#### POST /api/me/avatar（需会话）

头像专用上传口。`multipart/form-data`，字段名 `file`，单文件；校验类型与 `POST /api/files` 一致（仅 png/jpg/jpeg/gif/webp、按魔数校验、拒 svg 与伪装文件），但头像类别单独收紧体积上限为单张 ≤2MB（超限回 413 `code:"FILE_TOO_LARGE"`），落 `avatars/<uuid>.<ext>`，R2 `customMetadata` 记 `uploaderId` 与 `category:"avatars"`。

同一请求内完成「写入本人 `avatar_key` → 删除旧头像对象」（旧图删不掉只留孤儿对象，不影响响应）。200 返回与 `GET /api/me` 完全相同的对象，前端一次拿到新的 `avatarUrl`：

```json
{
  "id": 1,
  "username": "alice",
  "email": "…",
  "role": "admin",
  "avatarUrl": "/api/files/avatars/<uuid>.png",
  "language": "zh",
  "approvalStatus": "approved",
  "createdAt": "…",
  "twofa": {
    "totpEnabled": false,
    "passkeyEnabled": false,
    "passkeyCount": 0,
    "emailOtpEnabled": false
  }
}
```

400 缺少 `file` / 非图片；413 `code:"FILE_TOO_LARGE"`；401 未登录。

#### PUT /api/me/password

```json
{ "currentPassword": "…", "newPassword": "…" }
```

200 `{"success":true}`，删除该用户其它会话行（当前会话保留），并清掉该用户未使用的 `password_reset` 验证码与 resetToken（会话口径不变）。

#### GET /api/me/sessions

```json
[
  {
    "id": "会话行 id",
    "createdAt": "…",
    "lastSeenAt": "…",
    "ip": "…",
    "userAgent": "…",
    "current": true
  }
]
```

#### DELETE /api/me/sessions/:id

删行即吊销：200 `{"success":true}`；当前会话 400。

### 2FA 管理（均需会话）

| 端点                                          | 请求体                                    | 响应                                                                                                         |
| --------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `POST /api/auth/2fa/totp/setup`               | `password?`, `name?`                      | `{"secret":"BASE32","uri":"otpauth://…"}`（明文只回这一次，可填自定义名字作为 otpauth label，留空为邮箱）    |
| `POST /api/auth/2fa/totp/enable`              | `{"code":"123456","name"?,"password"?}`   | `{"success":true}`；消费挑战行、解密校验后把密文与 totp_name 落 `user_2fa`，并把当前受限会话标记清零         |
| `POST /api/auth/2fa/totp/disable`             | `{"password":"…"}`                        | `{"success":true}`，清空密文与开关                                                                           |
| `POST /api/auth/2fa/passkey/register/options` | `password?`（见下）                       | WebAuthn 注册 options（写 `passkey_register` 挑战行）                                                        |
| `POST /api/auth/2fa/passkey/register/verify`  | WebAuthn response + `name?` + `password?` | `{"success":true}`；消费挑战行、插 `passkey_credentials`（带名字，留空默认 Passkey N），并把受限会话标记清零 |
| `PATCH /api/auth/2fa/passkey/:credentialId`   | `{"name":"…"}`                            | `{"success":true,"name":"…"}`；Passkey 改名（trim 后 1–50 字符；仅需登录会话，不要求密码重认证）             |
| `DELETE /api/auth/2fa/passkey/:credentialId`  | `{"password":"…"}`                        | `{"success":true}`；删除该凭证行                                                                             |
| `POST /api/auth/2fa/passkey/disable`          | `{"password":"…"}`                        | `{"success":true}`；删除该用户全部凭证                                                                       |
| `POST /api/auth/2fa/email-otp/send-verify`    | `password?`（见下）                       | `{"success":true,"cooldownSeconds":60,"expiresInSeconds":600}`；向账号邮箱发 `2fa_enable` 验证码             |
| `POST /api/auth/2fa/email-otp/enable`         | `{"code":"123456","password"?}`           | `{"success":true}`；消费 `2fa_enable` 验证码后置 `email_otp_enabled=1`，并清受限会话标记                     |
| `POST /api/auth/2fa/email-otp/disable`        | `{"password":"…"}`                        | `{"success":true}`；置 `email_otp_enabled=0` 并删除未用的 `2fa_enable` 验证码                                |

**密码重认证规则（新增/启用因子）**：账号**已有任何因子**（`totp_enabled` 为真、存在 `passkey_credentials` 行，或 `email_otp_enabled=1`）时，上表六个「新增/启用」端点（`totp/setup`、`totp/enable`、`passkey/register/options`、`passkey/register/verify`、`email-otp/send-verify`、`email-otp/enable`）必须带 `password`；缺密码 400 `{"error":"Password required"}`、密码错 403 `{"error":"Password is incorrect"}`、失败 5 次/5 分钟 429 `{"error":"Too many requests","code":"RATE_LIMITED"}`，成功清零。**没有任何因子时免密码**（首次设置、刚用密码登录过的账号直接走会话）。前端可用 `GET /api/me` 的 `twofa.totpEnabled` / `twofa.passkeyCount` / `twofa.emailOtpEnabled` 判断是否需要弹密码框。关闭 TOTP、删除/关闭 passkey、关闭邮箱验证码始终要求 `password`。

**邮箱验证码（`email-otp/*`）细则**：

- 收码邮箱就是**账号邮箱**（v1 不支持另设）；启用一律走「发码 → 输码」一次真实往返，验过才开，启用/停用即时生效。
- 三个会话端点在**受限会话**（`needs_2fa_setup=1`）下同样放行（白名单 `/api/auth/2fa/email-otp/*`）。
- `send-verify`：先看站点 `emailConfigured`（未配置 503 `EMAIL_NOT_CONFIGURED`，不写任何计数）→ 密码重认证（规则同上）→ `email_code_cd` / `email_code_send` / `email_code_send_ip` 限频（用途 `2fa_enable`、账号为 userId；60 秒冷却、每小时 5 封、每 IP 每小时 20 封，超限 429 带 `retryAfter`）→ 发信（失败 502 `SMTP_SEND_FAILED`）。
- `enable`：同样先检查 `emailConfigured`（503 且**不消费验证码**），再密码重认证，再 `email_code_verify` 限频（5 次/10 分钟，超限 429），最后校验 `2fa_enable` 用途、`binding=''` 的验证码；错码/无码/过期一律 400 `{"error":"Invalid code","code":"INVALID_CODE"}`，第 5 次错误删除该码。成功只写 `email_otp_enabled` 一列（TOTP 字段原样保留），并清除当前受限会话的 `needs_2fa_setup`。
- `disable`：**不看 SMTP 是否可用**（发信坏掉时用户仍必须能关掉，否则被锁死），不改 TOTP/Passkey、不吊销会话。

### Agent 账号与令牌代管（均需会话）

用于人类用户（owner）管理其名下的 Agent 账号及代管签发/吊销其 API 令牌。非 owner（访问他人 Agent、目标不存在、或目标不是 Agent）一律 404 `{"error":"Agent not found"}`，不泄露存在性；站点管理员亦不可跨账号代签或代管他人名下的 Agent。

#### GET /api/me/agents

返回当前登录用户名下的全部 Agent 账号，按创建时间升序：

```json
[
  {
    "id": 10,
    "username": "doc-sync-bot",
    "avatarUrl": null,
    "isActive": true,
    "createdAt": "2026-11-20T10:00:00.000Z"
  }
]
```

- `avatarUrl`：该 Agent 的头像地址（`/api/files/<key>`），未设置头像时为 `null`；图片本身要会话才能读。

#### POST /api/me/agents

创建 Agent 账号：

```json
{
  "username": "doc-sync-bot"
}
```

- `username`：必填，1–40 字符，自动去控制字符并规范化。非法 400 `code:"INVALID_USERNAME"`；重名 409 `code:"USERNAME_TAKEN"`。
- 创建成功 201，返回与 `GET /api/me/agents` 单项结构相同的 DTO：`{ id, username, avatarUrl, isActive, createdAt }`（新建 Agent 无头像，`avatarUrl` 为 `null`）。
- 新建 Agent 初始为启用状态（`is_active = 1`），`approval_status = 'approved'`，`email_verified = 1`，`owner_user_id` 指向当前登录用户。

#### PATCH /api/me/agents/:id

启停本人名下的 Agent 账号：

```json
{
  "isActive": false
}
```

- `isActive` 必须为布尔值，否则 400 `{"error":"isActive must be a boolean"}`。
- 非本人名下或非 Agent 返回 404。
- 成功返回更新后的 `{ id, username, avatarUrl, isActive, createdAt }`。停用 Agent 时，其名下持有的 API 令牌在调用鉴权时立即连带失效。

#### DELETE /api/me/agents/:id

彻底删除本人名下的 Agent 账号：成功 200 `{"success":true}`。级联清理其会话、Passkey、TOTP、验证码、所有空间成员关系（`space_members`）与用户行。非本人名下或非 Agent 返回 404。

#### POST /api/me/agents/:id/avatar

为本人名下的 Agent 上传/更换头像。`multipart/form-data`，字段名 `file`，单文件；校验与存储口径与 `POST /api/me/avatar` 完全一致（仅 png/jpg/jpeg/gif/webp、按魔数校验、拒 svg 与伪装文件、单张 ≤2MB），落 `avatars/<uuid>.<ext>`，R2 `customMetadata` 记 `uploaderId`（该 Agent 的用户 id）与 `category:"avatars"`。同一请求内完成「写入该 Agent 的 `avatar_key` → 删除旧头像对象」（旧图删不掉只留孤儿对象，不影响响应）。

成功 200 返回该 Agent 的 DTO（与 `GET /api/me/agents` 单项同结构，含最新 `avatarUrl`），前端一次拿到新的头像地址：

```json
{
  "id": 10,
  "username": "doc-sync-bot",
  "avatarUrl": "/api/files/avatars/<uuid>.png",
  "isActive": true,
  "createdAt": "2026-11-20T10:00:00.000Z"
}
```

- 头像读路径复用 `/api/files/:key`（会话即可读，无归属校验），显示面零新增逻辑。
- 非本人名下 / 目标不存在 / 目标不是 Agent 一律 404 `{"error":"Agent not found"}`，不泄露存在性；站点管理员亦不可代改他人名下 Agent 的头像。
- 校验失败与 `POST /api/me/avatar` 同口径：非图片 400、单张 >2MB 413 `code:"FILE_TOO_LARGE"`、未登录 401。

#### DELETE /api/me/agents/:id/avatar

删除本人名下 Agent 的头像：清空其 `avatar_key` 并 best-effort 删除旧头像对象。成功 200 返回该 Agent 的 DTO（`avatarUrl` 为 `null`）：

```json
{
  "id": 10,
  "username": "doc-sync-bot",
  "avatarUrl": null,
  "isActive": true,
  "createdAt": "2026-11-20T10:00:00.000Z"
}
```

- 无头像时删除仍 200（幂等）；非本人名下 / 目标不存在 / 目标不是 Agent 一律 404。

#### GET /api/me/agents/:id/tokens

代管查询本人名下 Agent 的全部**未吊销** API 令牌，按创建时间升序：

```json
{
  "tokens": [
    {
      "id": 5,
      "name": "只读 Token",
      "kind": "read",
      "spaceIds": [1, 2],
      "createdAt": "2026-11-20T10:05:00.000Z",
      "lastUsedAt": null
    }
  ]
}
```

#### POST /api/me/agents/:id/tokens

代管为本人名下的 Agent 签发接口令牌（**令牌代管例外**）：

```json
{
  "kind": "write",
  "name": "写入流水线",
  "spaceIds": [1]
}
```

- **权限约束**：只有 owner 本人可签发（管理员亦不可代管他人名下的 Agent）。
- **参数规格**：`kind` 必填（`"read"` 或 `"write"`）；`name` 可选（缺省用默认名）；`spaceIds` 可选（`null` 表示不限制，数组表示限定空间）。
- **空间范围校验**：`spaceIds` 中的每一个空间 ID 必须在 **owner 当前可见的空间范围内**（防止越权代签 owner 不可见的空间）；包含不可见空间时 400 `code:"INVALID_SPACE_SCOPE"`。
- **生效模型**：端到端读写生效范围遵循「**Agent 自身空间成员 ∩ 令牌 scope**」。即 Agent 必须已被添加为对应空间的成员（且具备对应角色权限），该令牌在对应空间的操作才会生效；若 Agent 尚未加入该空间，即使令牌 scope 包含该空间，读接口亦不可见（返回空）、写接口亦报 404。
- **限流**：按 owner 账号计入 `read_token` / `write_token` 限流桶（10 次 / 5 分钟），超限 429。
- **明文只返回一次**，201：

```json
{
  "id": 6,
  "name": "写入流水线",
  "kind": "write",
  "spaceIds": [1],
  "token": "ciki_wt_…"
}
```

#### DELETE /api/me/agents/:id/tokens/:tokenId

代管吊销本人名下 Agent 的单枚接口令牌：成功 200 `{"success":true}`，该令牌立即失效。非本人名下 / 目标不存在 / 已吊销均 404。

#### GET /api/me/agents/:id/spaces

列出 owner 有成员管理权的空间，附该 Agent 现行角色（未加入为 `null`）：

```json
[
  { "spaceId": 2, "slug": "team", "name": "团队", "role": "editor" },
  { "spaceId": 5, "slug": "notes", "name": "笔记", "role": null }
]
```

- 仅返回 owner 可管理的空间：常规用户是其中 `admin` 的空间；站点管理员是全部空间（有效 `myRole` 均为 `admin`）。
- `role` 是该 Agent 在此空间的现行成员角色（`admin` / `editor` / `viewer`），尚未加入为 `null`。
- 非本人名下 / 目标不存在 / 非 Agent 一律 404 `{"error":"Agent not found"}`（不泄露存在性）。

#### PUT /api/me/agents/:id/spaces

批量加入 / 改角色，一次提交、逐项回报：

```json
{ "spaceIds": [2, 5], "role": "editor" }
```

- `spaceIds` 必填：正整数数组（去重、升序），为空 / 非数组 / 含非法项回 400 `code:"INVALID_SPACE_SCOPE"`。
- `role` 可选，默认 `editor`（普通成员档）；取值仅 `admin` / `editor` / `viewer`，非法回 400 `code:"INVALID_ROLE"`。
- 每个空间独立校验 owner 的管理权与成员关系，**部分失败不影响其余空间写入**，逐项回报：

```json
{
  "results": [
    { "spaceId": 2, "ok": true, "role": "editor" },
    {
      "spaceId": 5,
      "ok": false,
      "error": "Space forbidden",
      "code": "SPACE_FORBIDDEN"
    },
    {
      "spaceId": 999,
      "ok": false,
      "error": "Space not found",
      "code": "SPACE_NOT_FOUND"
    }
  ]
}
```

- 单项成功：`{ "spaceId": n, "ok": true, "role": "…" }`（未加入则加入，已加入则改角色）。
- 单项失败逐一点名，不静默吞：
  - `code:"SPACE_NOT_FOUND"`：空间不存在，或 owner 非该空间成员（对 owner 视为不可见）。
  - `code:"SPACE_FORBIDDEN"`：owner 是该空间成员但无管理权（`editor` / `viewer`）。
  - `code:"LAST_SPACE_ADMIN"`：把该空间最后一名 `admin` 降级。
- 非本人名下 / 目标不存在 / 非 Agent 一律 404 `{"error":"Agent not found"}`。
- Agent 已停用 / 未批准一律 409 `{"error":"User cannot join a space","code":"USER_NOT_ELIGIBLE"}`（与既有 POST /api/spaces/:id/members 对齐）。

#### DELETE /api/me/agents/:id/spaces/:spaceId

将 Agent 移出单个空间，成功 200 `{"success":true}`。仅 owner 有成员管理权的空间可操作：

- 非本人名下 / 目标不存在 / 非 Agent 一律 404 `{"error":"Agent not found"}`。
- 空间不存在或 owner 非成员 404 `code:"SPACE_NOT_FOUND"`；owner 是成员但无管理权 403 `{"error":"Forbidden"}`。
- Agent 非该空间成员 404 `code:"MEMBER_NOT_FOUND"`；移除最后一名 `admin` 409 `code:"LAST_SPACE_ADMIN"`。

### 管理（全部需管理员，非管理员 403）

#### GET /api/admin/users?status=all|pending

```json
[
  {
    "id": 1,
    "email": "…",
    "username": "alice",
    "role": "admin",
    "isActive": true,
    "approvalStatus": "approved",
    "isAgent": false,
    "kind": "human",
    "ownerUserId": null,
    "owner": null,
    "ownerName": null,
    "createdAt": "…"
  },
  {
    "id": 2,
    "email": "agent-xxx@internal",
    "username": "doc-bot",
    "role": "user",
    "isActive": true,
    "approvalStatus": "approved",
    "isAgent": true,
    "kind": "agent",
    "ownerUserId": 1,
    "owner": {
      "id": 1,
      "username": "alice"
    },
    "ownerName": "alice",
    "createdAt": "…"
  }
]
```

- `id` 是整数（管理接口的 `:id` 路径参数同样是整数）；响应不含 `publicId`（已删除），`username` 是唯一对外身份。
- 包含 `isAgent: boolean`（`kind === 'agent'`）与 `kind: "human" | "agent"`。
- 包含 `ownerUserId: number | null` 与 `owner: { id: number, username: string } | null`（当且仅当该用户为 Agent 且其所有者存在时展开，人类用户均为 `null`）。
- 包含 `ownerName: string | null`（作者为 Agent 时为 owner 当前显示名，真人恒为 `null`；owner 账号已注销或不存在时返回 `null`）。

#### POST /api/admin/users

```json
{ "email": "…", "password": "…", "role": "user" }
```

201，直接批准并激活；`username` 默认取邮箱前缀（重名自动加 `-2`、`-3` 后缀，口径同注册）。邮箱已存在 → 409 `code:"EMAIL_TAKEN"`。

#### PUT /api/admin/users/:id

```json
{ "role": "admin", "isActive": true, "email": "…", "password": "…" }
```

字段均可选。不能改自己的角色、不能停用自己。改角色/停用/改密码后吊销该用户全部会话；改密码时同样清掉该用户未使用的 `password_reset` 凭据（验证码与 resetToken）。邮箱撞已有账号 → 409 `code:"EMAIL_TAKEN"`（并发下也不回 500）。改邮箱时一并删除该用户全部 `email_codes`（旧邮箱收到的码立即作废）。`username` / 头像不在此接口里改（改显示名走 `PUT /api/me/profile`）。Agent 账号的角色锁定为 `user`，禁止赋予 `admin` 角色；传入 `{ "role": "admin" }` 时返回 400 `{"error":"Agent cannot be granted admin role"}`。管理员可正常启停或删除 Agent 账号。

#### DELETE /api/admin/users/:id

不能删自己；删除用户及其 2FA/passkey/会话/邮箱验证码行。

#### POST /api/admin/users/:id/approve

把用户置为 `approved` + `isActive: true`。

#### POST /api/admin/users/:id/reject

把用户置为 `rejected` + `isActive: false`，吊销其全部会话。

#### GET /api/admin/users/:id/spaces

列出全站空间，附目标真人用户在各空间的现行角色（未加入为 `null`）：

```json
[
  { "spaceId": 1, "slug": "default", "name": "默认空间", "role": "admin" },
  { "spaceId": 2, "slug": "team", "name": "团队空间", "role": null }
]
```

- 站点管理员鉴权（非管理员 403 `{"error":"Forbidden"}`）。
- 仅允许对真人用户操作；目标用户不存在或为 Agent 账号一律 404 `{"error":"User not found"}`（不泄露存在性）。
- 返回全站全部空间；`role` 为该用户在此空间的现行成员角色（`admin` / `editor` / `viewer`），未加入为 `null`。

#### PUT /api/admin/users/:id/spaces

批量加入 / 改角色，一次提交、逐项回报（与 Agent 空间授权端点同构）：

```json
{ "spaceIds": [1, 2], "role": "editor" }
```

- 站点管理员鉴权（非管理员 403 `{"error":"Forbidden"}`）。
- 仅允许对真人用户操作；目标用户不存在或为 Agent 账号一律 404 `{"error":"User not found"}`（不泄露存在性）。
- `spaceIds` 必填：正整数数组（去重、升序），为空 / 非数组 / 含非法项回 400 `code:"INVALID_SPACE_SCOPE"`。
- `role` 可选，默认 `editor`（普通成员档）；取值仅 `admin` / `editor` / `viewer`，非法回 400 `code:"INVALID_ROLE"`。
- 每个空间独立校验与写入，部分失败不影响其余空间，逐项回报：

```json
{
  "results": [
    { "spaceId": 1, "ok": true, "role": "editor" },
    {
      "spaceId": 999,
      "ok": false,
      "error": "Space not found",
      "code": "SPACE_NOT_FOUND"
    }
  ]
}
```

- 单项成功：`{ "spaceId": n, "ok": true, "role": "…" }`（未加入则加入，已加入则改角色）。
- 单项失败逐一点名：
  - `code:"SPACE_NOT_FOUND"`：空间不存在。
  - `code:"SPACE_FORBIDDEN"`：操作者无管理权。
  - `code:"LAST_SPACE_ADMIN"`：把该空间最后一名 `admin` 降级。
  - `code:"USER_NOT_ELIGIBLE"`：目标用户未激活 / 未批准，无法加入新空间（仅加入新空间时校验，已是成员改角色不加此限制；与空间成员管理 `POST /api/spaces/:id/members` 同源）。

#### DELETE /api/admin/users/:id/spaces/:spaceId

将真人用户移出单个空间，成功 200 `{"success":true}`：

- 站点管理员鉴权（非管理员 403 `{"error":"Forbidden"}`）。
- 仅允许对真人用户操作；目标用户不存在或为 Agent 账号一律 404 `{"error":"User not found"}`（不泄露存在性）。
- 空间不存在 404 `code:"SPACE_NOT_FOUND"`；无管理权 403 `{"error":"Forbidden"}`。
- 目标用户非该空间成员 404 `code:"MEMBER_NOT_FOUND"`；移除最后一名 `admin` 409 `code:"LAST_SPACE_ADMIN"`。
- 允许移出停用状态的用户（同源校验：DELETE 允许移出停用用户）。

#### GET /api/admin/spaces

站点管理员的空间总览：

```json
[
  {
    "id": 1,
    "slug": "space-1",
    "name": "默认空间",
    "description": "",
    "isDefault": true,
    "createdBy": "…",
    "createdAt": "…",
    "updatedAt": "…",
    "memberCount": 3,
    "pageCount": 12,
    "trashedPageCount": 1
  }
]
```

`pageCount` 只数未删页面、`trashedPageCount` 数回收站页面（两者只要有一项 >0，该空间不可删除）。

#### GET /api/admin/settings

```json
{
  "siteName": "Ciki",
  "tablePrefix": "ciki_",
  "setupPageEnabled": false,
  "registrationEnabled": true,
  "registrationApprovalRequired": true,
  "require2fa": false,
  "revisionRetentionLimit": 3,
  "maxImageUploadMb": 10,
  "emailConfigured": false
}
```

`revisionRetentionLimit`：每页保留的历史版本数，`number | null`，**`null` = 不限**（缺行与空串同义，这是唯一内部口径；下限 1）。

`maxImageUploadMb`：通用图片单张上传上限（MB），`number`，默认 10，范围 1–100（整数）。

`emailConfigured` 与 `GET /api/auth/config` 同口径（只看 SMTP 非密字段），供系统管理页展示发信可用状态。

#### PUT /api/admin/settings

同一对象的任意子集：布尔项照旧，`siteName` 为字符串（trim 后 1–32 字符、不含控制字符，否则 400 `siteName must be 1-32 characters`）；`emailConfigured` 只读，不在写入字段里。200 `{"success":true}`。

`revisionRetentionLimit`：整数 ≥1 直接保存；`null` / `0` / 空串按「不限」落库（读出来一律是 `null`）；负数、非整数、非数字 → 400 `{"error":"revisionRetentionLimit must be a positive integer or null"}`。改设置不触碰任何存量版本，修剪只发生在「后续保存」与「手动全站修剪」两处。

`maxImageUploadMb`：1–100 整数（数字或数字字符串）直接保存；`null` / 空串按默认值 10 重置（落库为空串）；其余非法输入回 400 `{"error":"maxImageUploadMb must be an integer between 1 and 100 or null"}`。

#### GET /api/admin/system/smtp

```json
{
  "emailConfigured": true,
  "config": {
    "host": "smtp.example.com",
    "port": 587,
    "encryption": "starttls",
    "username": "mailer@example.com",
    "passwordSet": true,
    "from": "noreply@example.com",
    "fromName": "Ciki"
  }
}
```

- **永不返回密码**，只给 `passwordSet`；密文本身也不出现在任何 DTO 里。
- 未配置或 `smtp_config` JSON 损坏时 `config: null`、`emailConfigured: false`；JSON 合法但非密字段非法时仍回显 `config`（便于管理员修正），但 `emailConfigured: false`。

#### PUT /api/admin/system/smtp

请求体是全量替换的非密字段 + 密码语义：

```json
{
  "host": "smtp.example.com",
  "port": 587,
  "encryption": "starttls",
  "username": "mailer@example.com",
  "password": "新密码，或省略",
  "from": "noreply@example.com",
  "fromName": "Ciki"
}
```

- `password`：缺省 / 空串 / 纯 `•` 掩码 = 保留原密文（前端回传掩码不会变成新密码）；`null` = 清空；其它非空字符串 = 重新加密（每次新 IV）。
- 字段规则：`host` 非空 ≤253、不含空白/CR/LF/`:`/`@`；`port` 整数 1–65535；`encryption` ∈ `tls|starttls|none`；`username` ≤320 且与「生效的 password 是否有值」同时有或同时空；`from` 合法邮箱；`fromName` ≤64 且剥除 CR/LF。
- 成功 200 `{"success":true,"emailConfigured":true}`；校验失败 400 `{"error":"Invalid SMTP config: …","code":"INVALID_SMTP_CONFIG"}`；限流 429（`smtp_config`，见 auth_counters 表）。
- 密码只以 AES-GCM 密文落 `system_settings.smtp_config`，AAD 固定 `ciki:smtp:password`；日志与错误不回显明文密码或其 base64。

#### POST /api/admin/system/smtp/test

请求体被忽略（即使传 `to` 也不生效），**只发给当前管理员自己的邮箱**：200 `{"success":true}`。

- 未配置：503 `{"error":"Email delivery is not configured","code":"EMAIL_NOT_CONFIGURED"}`。
- 发送失败：502 `{"error":"SMTP send failed: …","code":"SMTP_SEND_FAILED"}`，原因为已脱敏的 SMTP 错误（不含密码；`ENCRYPTION_KEY` 轮换后旧密文解不开时也会返回可操作原因）。
- 限流：`smtp_test` 5 次 / 5 分钟，429 带 `retryAfter`。

#### GET /api/admin/revisions/retention（管理员会话）

全站修剪的只读预告，供二次确认文案使用：

```json
{ "limit": 3, "totalRevisions": 128, "prunableRevisions": 42 }
```

`prunableRevisions` 是「按当前设置点一次修剪会删掉的条数」，与执行时实际删除数同口径（每页 `COUNT(*) - limit` 之和，只算超出的页）；不限时为 `0`。

#### POST /api/admin/revisions/prune（管理员会话）

按当前设置修剪全部页面（含回收站页面的版本行），200 `{"limit":3,"deleted":42}`，`deleted` 即实际删除数（单条 set-based DELETE，原子）。只删 `page_revisions` 行：`pages` 当前内容、FTS、R2 对象都不动。不限时 409 `{"error":"Revision retention is unlimited","code":"RETENTION_UNLIMITED"}`，一条也不删。重复调用幂等（没有超出上限的版本时 `deleted: 0`）。

### 用户与作者主页（需会话）

读者在文档页点击作者头像或用户名，可进入该作者的公开主页。仅限登录会话访问，不开放公开访问。

#### GET /api/users/:id/profile

返回该用户的公开资料：

```json
{
  "id": 1,
  "username": "alice",
  "avatarUrl": "/api/files/avatars/alice.png",
  "bio": "一句话简介",
  "docCount": 5,
  "commentCount": 12,
  "isAgent": false,
  "ownerName": null,
  "ownerId": null,
  "createdAt": "2026-11-24T10:00:00.000Z"
}
```

- 字段：`id`（数字 ID）、`username`（用户名）、`avatarUrl`（头像文件地址或 null）、`bio`（一句话简介，人类用户返回原文，agent 恒空串 `""`）、`docCount`（文档数，按查看者可见口径统计）、`commentCount`（评论数，按查看者可见口径统计）、`isAgent`（是否为 Agent 账号）、`ownerName`（归属人用户名，仅 agent 时有值；人类用户或 owner 不存在时为 null）、`ownerId`（归属人用户 id，仅 agent 时有值；人类用户或 owner 不存在时为 null）、`createdAt`（注册加入时间）。
- 计数口径：`docCount` 与 `commentCount` 均只统计当前查看者有权访问空间内的文档与评论（站点管理员看全空间；普通用户看所属空间），且已软删除页面（`deleted_at IS NOT NULL`）、已软删除评论及所属页面已软删除的评论均不计入。绝不向无权用户泄露无权空间的数据量。
- 绝不返回邮箱（email）、密码哈希（password_hash）、站点角色（role）、邮箱验证状态（email_verified）等敏感字段。
- 用户不存在或 `:id` 非规范正整数回 404 `{"error":"User not found"}`。

#### GET /api/users/:id/activity

该用户的动态流，**仅含当前查看者有权访问的空间内的文档相关事件**（无权空间的文档标题、评论内容一律不得出现）。

入参（Query 参数）：

- `limit`：每页条数（正整数，缺省 20，范围 1–100）
- `page`：页码（正整数，缺省 1）
- `offset`：可选偏移量（传入时优先于 page 计算）

```json
{
  "events": [
    {
      "id": "revision-42",
      "type": "page_edited",
      "pageId": 12,
      "pageTitle": "页面标题",
      "spaceName": "默认空间",
      "createdAt": "2026-11-24T12:00:00.000Z"
    },
    {
      "id": "comment-10",
      "type": "comment",
      "pageId": 12,
      "pageTitle": "页面标题",
      "spaceName": "默认空间",
      "commentId": 10,
      "excerpt": "评论纯文本摘要...",
      "createdAt": "2026-11-24T11:00:00.000Z"
    },
    {
      "id": "page-12",
      "type": "page_created",
      "pageId": 12,
      "pageTitle": "页面标题",
      "spaceName": "默认空间",
      "createdAt": "2026-11-24T10:00:00.000Z"
    }
  ],
  "hasMore": false
}
```

- 事件三类：新建文档（`page_created`）、编辑文档（`page_edited`，版本号 `version_no > 1`）、发表评论（`comment`）。
- 字段说明：
  - `id`：稳定且区分来源的唯一字符串（如 `"page-12"`、`"revision-42"`、`"comment-10"`）。
  - `type`：事件类型，`"page_created" | "page_edited" | "comment"`。
  - `pageId`、`pageTitle`、`spaceName`：所属页面的 ID、标题及空间名称。
  - `commentId`：仅 `comment` 事件返回，评论的数字 ID（用于前端定位到具体评论）。
  - `excerpt`：仅 `comment` 事件返回，评论正文转纯文本后截断 100 个 Unicode 码点的摘要。
  - `createdAt`：事件产生时间（ISO 字符串）。
- 权限过滤（硬线）：只出现当前查看者有权访问空间内的文档相关事件；无权空间的文档标题、评论内容一律不得出现。
- 软删除过滤：已软删文档（`deleted_at IS NOT NULL`）排除；已软删评论排除；所属文档已软删的评论亦排除。
- 排序：合并三类事件按 `createdAt DESC, id DESC` 稳定倒序，保证增量加载与翻页不重不漏。
- 用户不存在或 `:id` 非规范正整数回 404 `{"error":"User not found"}`。

#### GET /api/users/:id/pages

该用户创建的页面列表，**仅含当前查看者有权访问的空间内的页面**（复用现行空间可见性判定，无权空间的页面连标题不得出现）。必须分页，按 `updatedAt` 倒序。

入参（Query 参数）：

- `page`：页码（正整数，缺省 1）
- `limit`：每页条数（正整数，缺省 20，范围 1–100）
- `offset`：可选偏移量（传入时优先于 page 计算）

```json
{
  "pages": [
    {
      "id": 12,
      "title": "页面标题",
      "spaceName": "默认空间",
      "createdAt": "2026-11-24T10:00:00.000Z",
      "updatedAt": "2026-11-24T10:30:00.000Z"
    }
  ],
  "total": 1,
  "page": 1,
  "limit": 20,
  "hasMore": false
}
```

- 空间可见性过滤：站点管理员可见全部空间内该用户创建的页面；非管理员仅可见当前查看者在 `space_members` 中所属空间内该用户创建的页面。
- 软删除过滤：`deleted_at IS NOT NULL` 的页面排除，不泄露标题且不计入 `total`。
- 排序：按 `updatedAt` 倒序（相同时按 `id` 倒序稳定分页）。
- 用户不存在或 `:id` 非规范正整数回 404 `{"error":"User not found"}`。

### 空间与成员

权限：站点管理员可见/可管理全部空间；普通用户只看得见自己是成员的空间。列表/详情/树/直链/回收站/搜索对非成员一律 404。空间信息与成员管理仅空间 `admin` 或站点管理员可调用（`editor` / `viewer` → 403）。任何登录用户都能建空间，创建者自动成为该空间 `admin`。

```text
Space        = { id, slug, name, description, myRole: "admin"|"editor"|"viewer",
                 isDefault, createdAt, updatedAt }
SpaceMember  = { userId, username, email, role, avatarUrl, isAgent, ownerName, createdAt }
SpaceCandidate = { userId, username, email, isAgent, ownerName }
```

站点管理员对每个空间的有效 `myRole` 都是 `admin`（不要求是成员）。

#### GET /api/spaces

当前用户可见的空间，默认空间在前：

```json
[
  {
    "id": 1,
    "slug": "space-1",
    "name": "默认空间",
    "description": "",
    "myRole": "editor",
    "isDefault": true,
    "createdAt": "…",
    "updatedAt": "…"
  }
]
```

#### POST /api/spaces

```json
{
  "name": "研发空间",
  "description": "可选，≤500 字符",
  "slug": "可选，自定义 slug"
}
```

201 返回 `Space`（`myRole: "admin"`）。名称 trim 后 1–64 码点、不含控制字符（400 `code:"INVALID_SPACE_NAME"`），描述 ≤500 码点、只允许换行（400 `code:"INVALID_SPACE_DESCRIPTION"`）。可选 `slug`：未传或传空串时由服务端按名称派生（规则见「spaces」表）；传非空值时校验格式（`^[a-z0-9]+(-[a-z0-9]+)*$`，1–48 字符，不合法 400 `code:"INVALID_SPACE_SLUG"`）与唯一性（已被占用 409 `code:"SPACE_SLUG_TAKEN"`，不自动加后缀）。空间名不要求唯一，改名不自动变、可在空间设置中修改；前端应拿响应里的 `slug` 拼 `/s/<slug>/…`。

#### GET /api/spaces/:id

返回 `Space`；空间不存在或非成员 404 `code:"SPACE_NOT_FOUND"`。

#### PUT /api/spaces/:id

```json
{ "name": "新名称", "description": "新描述", "slug": "new-slug" }
```

字段均可选（`name`、`description`、`slug`）但至少给一个（否则 400 `Nothing to update`）。仅空间 `admin` / 站点管理员；返回更新后的 `Space`。

- `slug`：可选。缺省不改动；带了且与现值相同视为无操作、正常成功；改动时校验格式（`^[a-z0-9]+(-[a-z0-9]+)*$`，1–48 字符，不合法 400 `code:"INVALID_SPACE_SLUG"`）与唯一性（排除自身，冲突 409 `code:"SPACE_SLUG_TAKEN"`）。
- 任一字段校验失败整单拒绝，原有数据保持不变。

#### DELETE /api/spaces/:id

仅空间 `admin` / 站点管理员。默认空间 409 `code:"SPACE_DEFAULT_PROTECTED"`；空间内还有任何页面（含回收站）409 `code:"SPACE_NOT_EMPTY"`；成功后删除空间与全部成员行，返回 `{"success":true}`。

#### GET /api/spaces/:id/members

仅空间 `admin` / 站点管理员，返回 `SpaceMember[]`（按 admin → editor → viewer、再按显示名排序）。成员非管理员 403，非成员 404。

- 包含 `avatarUrl: string | null`，口径与 `GET /api/me` 一致（`avatar_key ? "/api/files/" + avatar_key : null`，无头像为 `null`）。

#### POST /api/spaces/:id/members

```json
{ "userId": 3, "role": "viewer" }
```

201 返回 `SpaceMember`。只能添加已激活且已批准的现有注册用户。错误：400 `code:"INVALID_ROLE"`；404 `code:"USER_NOT_FOUND"`；409 `code:"USER_NOT_ELIGIBLE"` / `code:"ALREADY_MEMBER"`。

#### PUT /api/spaces/:id/members/:userId

```json
{ "role": "editor" }
```

200 返回更新后的 `SpaceMember`。成员不存在 404 `code:"MEMBER_NOT_FOUND"`；把最后一名 `admin` 降级 409 `code:"LAST_SPACE_ADMIN"`。

#### DELETE /api/spaces/:id/members/:userId

`{"success":true}`。移除最后一名 `admin` 409 `code:"LAST_SPACE_ADMIN"`；成员不存在 404 `code:"MEMBER_NOT_FOUND"`。

#### GET /api/spaces/:id/member-candidates?q=

仅空间 `admin` / 站点管理员。候选用户（已激活、已批准、尚未加入该空间），按显示名/邮箱模糊匹配，最多 20 条：

```json
[
  {
    "userId": 3,
    "username": "alice",
    "email": "…",
    "isAgent": false,
    "ownerName": null
  }
]
```

### 页面

页面读写权限以页面所属空间为准：`editor` 及以上可写，`viewer` 只读；非成员对页面/版本一律 404。站点管理员不受成员表限制。页面父子关系只在同一空间内。

#### GET /api/pages

页面树（不含正文，不含回收站）。`spaceId` 可选（整数），空串/缺省表示默认空间；不是成员或空间不存在 404：

```json
[
  {
    "id": 12,
    "parentId": null,
    "title": "首页",
    "sortOrder": 0,
    "updatedAt": "…",
    "children": []
  }
]
```

#### GET /api/pages/trash?spaceId=

只列该空间（`spaceId` 缺省 = 默认空间）的回收站根（父页仍可见或已在更早批次删除的不重复列出）；非成员 404：

```json
[
  {
    "id": 12,
    "parentId": null,
    "title": "…",
    "deletedAt": "…",
    "updatedAt": "…"
  }
]
```

#### GET /api/pages/:id

```json
{
  "id": 12,
  "spaceId": 1,
  "parentId": null,
  "title": "…",
  "sortOrder": 0,
  "contentHash": "3f2c…（64 位 hex）",
  "contentHtml": "<p>…</p>",
  "contentText": "…",
  "contentMd": "## 小节\n\n正文",
  "createdBy": 1,
  "createdById": 1,
  "createdByName": "张三",
  "createdByAvatarUrl": "/api/files/avatars/….png",
  "createdByIsAgent": false,
  "createdByOwnerName": null,
  "updatedBy": 1,
  "updatedById": 1,
  "updatedByName": "张三",
  "updatedByAvatarUrl": "/api/files/avatars/….png",
  "updatedByIsAgent": false,
  "updatedByOwnerName": null,
  "createdAt": "…",
  "updatedAt": "…"
}
```

- **作者展示信息解析**：详情响应包含 `createdByName`、`createdByAvatarUrl`、`createdByIsAgent`、`createdByOwnerName`、`updatedByName`、`updatedByAvatarUrl`、`updatedByIsAgent`、`updatedByOwnerName` 等字段，保留原数字 `createdBy` 与 `updatedBy`。
  - 新增 `createdById` 与 `updatedById` 别名（值等同于 `createdBy` 与 `updatedBy`），供前端署名行跳转作者主页；
  - `created_by` / `updated_by` 为 `0`（播种页面）：名字与头像皆为 `null`，`isAgent` 为 `false`，`ownerName` 为 `null`；
  - 用户在 `users` 表已不存在（已被彻底注销删除的用户）：名字回退为 `"已注销用户"`（`DELETED_AUTHOR_NAME`），头像为 `null`，`isAgent` 为 `false`，`ownerName` 为 `null`；
  - 正常用户：名字为 `users.username`，头像为 `user.avatar_key ? "/api/files/" + key : null`，`isAgent` 为布尔值（`user.kind === 'agent'`），`ownerName` 为其 owner 当前显示名（仅当 `isAgent` 为 true 且 owner 账号存在时非空，真人与 owner 注销/不存在时恒为 `null`）。

**阅读热路径不读 R2**：详情默认**不含** `contentJson`，`contentHtml` / `contentText` / `contentMd` 都是 D1 里的派生列（`contentMd` 是库里的值，空正文页为空串，绝不会是 `null`）。

要编辑态正文时加 `?format=json`：响应在上面的字段之外多一个 `"contentJson": "{\"type\":\"doc\",…}"`（从内容桶按 `contentHash` 取回、解压、原样返回）。前端只有编辑器/回滚预览需要它，列表、树、阅读页都不要带这个参数。内容对象缺失（升级未完成或底座被误删）→ 500 `{"error":"Page content unavailable","code":"CONTENT_MISSING"}`，不要当成 404 处理。

`GET /api/pages/:id/download` 取的是同一份 `contentMd`，不经过只读令牌接口。

已软删、非成员或所属空间不可见均返回 404；路径里的 `:id` 必须是十进制正整数（旧 UUID 一律 404）。

#### GET /api/pages/:id/download

阅读页「下载 .md」的服务端入口：按页面 MD 里有没有**站内图或 htmlEmbed 动画**自动分流，含站内图或 embed 动画的页面下 zip 包（入口与按钮文案不变）。权限与 `GET /api/pages/:id` 同一口径：非成员、页面不存在、已软删一律 404；走 `/api/pages` 的会话中间件，只读令牌与导入令牌都进不来。

- **站内图**（分流依据）= MD 里形如 `![alt](/api/files/<key>)` 的图片引用，且 `<key>` 满足 `/api/files` 的 key 形状（`pages|imports|avatars/<uuid>.<ext>` 或存量平铺 `<uuid>.<ext>`）。站外图、形状不合规的本站地址（`svg`、非 UUID 等）都不算。
- **站内 embed**（分流依据）= MD 里形如 `[HTML 动画：<name>](/api/files/<key>)` 的链接引用，且 `<key>` 满足 `embeds/<uuid>.html`。
- **产物口径**：文件名主名沿用一期 `markdownFilename` 的规则（丢控制字符 → `[\\/:*?"<>|]` 换 `-` → 连续 `-` 折成一个 → 去首尾 `-` / `.` / 空白 → 空则「未命名页面」），中文原样由 `filename*` 承载；`filename` 给 ASCII 兜底（非 ASCII 字符换 `-` 后折叠，折叠后为空用 `page`）。
- 正文取值与只读接口一致：库里有 `content_md` 就用，没有就按需现生成。

**无站内图且无 embed → 200 `.md`**：`Content-Type: text/markdown; charset=utf-8`，`Content-Disposition: attachment; filename="<ASCII兜底>.md"; filename*=UTF-8''<百分号编码>`。正文与一期前端产物逐字节一致：`# <title.trim()>\n\n<contentMd.trimEnd()>\n`，正文为空时只有 `# <title.trim()>\n`。

**有站内图或 embed → 200 zip**：`Content-Type: application/zip`，主名同 `.md`、扩展名换 `.zip`。包结构：

```text
<标题>.md           # 与 .md 产物同款：标题行 + 空行 + 正文
images/<basename>   # 每张被引用站内图一份；同图被多次引用只入一份
embeds/<filename>   # 每个被引用的 htmlEmbed 动画正文一份；名字取自 attrs.name
```

- `images/` 下的文件名取 key 的 basename（`pages/<uuid>.png` → `<uuid>.png`）；真撞名（如 `pages/<uuid>.png` 与 `imports/<uuid>.png`）按 key 全路径下划线化兜底。
- `embeds/` 下的文件名取自节点的 `attrs.name`（原始文件名），清洗控制字符与非法字符、空白折叠为 `-`；同名冲突按序号递增（`<stem>-2.html`，`<stem>-3.html`），绝不覆盖；缺 name 时退回 key 的 basename。
- 包内条目按 Unix 语义写：中央目录的 `version made by` = 3（Unix）、外部属性含 `0644` 权限位，非 ASCII 条目名带 UTF-8 标志位（bit 11）。因此 macOS 的系统 `/usr/bin/unzip`、Finder 与其它标准实现都能正确解出中文标题的 `.md`（不置 Unix 语义时 Info-ZIP 会按 DOS 代码页解码中文名而失败）。
- 包内 MD 改写站内图链接为 `images/<basename>`，改写 embed 链接为 `[HTML 动画：<name>](embeds/<filename>)`：alt 原样、站外图地址原样，其余内容与 `.md` 产物逐字一致。MD 导入不还原 embed 块（相对链接当普通链接，超出范围）。
- 引用的图或 embed 在 R2 已不存在（如已被孤儿清理）：该资产不入包，链接保留原绝对地址，不因个别缺失让整包失败。分流只看引用，所以全部缺失时仍是 zip（包内只有 MD）。
- 只动下载产物：库里 `content_md` 仍是绝对地址版（`GET /api/pages/:id` 的 `contentMd` 口径不变），相对化只发生在组装 zip 时。
- 组装是流式的：图从 R2 按 key 直读（与 `/api/files` 同源）、逐块写入 zip 响应，不把整包或整图先读进内存；zip 由 fflate 生成。

#### POST /api/pages

```json
{
  "title": "新页面",
  "spaceId": 1,
  "parentId": null,
  "contentJson": "…",
  "contentHtml": "<p>…</p>",
  "contentText": "…"
}
```

201 返回完整详情（含 `spaceId`）；新页追加到同级末尾；首次创建同时生成一条 revision。`contentHtml` 由服务端二次消毒后入库。

`spaceId` 可选：不带 `parentId` 时缺省落默认空间；带 `parentId` 时空间以父页为准，显式 `spaceId` 与父页空间不一致 409 `code:"SPACE_MISMATCH"`。目标空间不可见 404、`viewer` 403。`parentId` 缺省、`null` 或空串都表示根页（不会把空串写进 `parent_id`）。

#### PUT /api/pages/:id

```json
{ "title": "…", "contentJson": "…", "contentHtml": "…", "contentText": "…" }
```

200 完整详情。空间 `editor` 及以上可编辑；`viewer` 403、非成员 404。两档判定：

- **正文没变**（`contentJson` 归一化后的哈希 + `contentHtml` 消毒后 + `contentText` 规范化后与库里全等）：不追加 revision、不上传对象。标题也没变 → 不写任何行（`updatedAt`、`updatedBy` 不动）；只有标题变了 → 只原地更新 `title` / `updatedAt` / `updatedBy` 并同步搜索索引（标题在 FTS 里），**不产新版本、不新增 R2 对象**——这是前端「改名」的唯一入口，改名零版本增长；
- **正文变了**：先 PUT 内容对象，再在同一个 `db.batch()` 里写页面行 + 追加一条 revision + 重建 FTS + 按保留数修剪。

两种情形都返回与正常保存同形的完整详情。

#### POST /api/pages/:id/canvas-preview

画布预览图后台回填端点（阅读态或后台检测到画布缺预览图时自动回填）：

```json
{
  "sceneKey": "pages/1b3e5a7d-890f-4e3b-b21c-4f8a9e0d1c2b.json",
  "previewKey": "pages/7fa3c5b1-e221-4d1a-8c90-9f201b1a3e45.png"
}
```

- **鉴权**：Session Cookie，需当前页所属空间的 `editor` 及以上角色。未登录 401；`viewer` 403；页面不存在、已软删或空间不可见 404（不泄露存在性）。
- **零版本增长与只读时间戳语义**：
  - **绝不递增** `versionNo`，**绝不追加** `page_revisions` 表记录，不触发版本保留数修剪；
  - **保持原状**：`updated_at`、`updated_by`、`created_at`、`created_by` 与 `title` 严格保持不变，页面不会在文档树或最近列表发生跳顶；
  - **不重写 FTS**：全文检索索引 `fts_pages` 仅索引标题与纯文本（`contentText`），回填 `previewKey` 不影响纯文本，不重建 FTS；
  - **改写范围**：仅原子更新 `pages` 行的 `content_hash`、`content_html`、`content_md`，并在 R2 内容桶（`ciki-content`）上传新的 `content/<hash>` 对象。
- **节点匹配与幂等性**：
  - 服务端遍历 TipTap JSON 树，根据 `sceneKey` 精准匹配所有 `type="excalidraw"` 节点（同页面多处相同场景文件时批量更新）；
  - 若匹配节点已全部包含非空 `previewKey`，直接返回 200 `{"ok":true,"status":"already_filled","sceneKey":"…","previewKey":"…"}`，不产生任何 D1 与 R2 写入；
  - 若页面中不存在任何匹配该 `sceneKey` 的画布节点，返回 404 `{"error":"Canvas block not found in page","code":"CANVAS_NOT_FOUND"}`。
- **并发控制（CAS）**：
  - 更新使用 CAS 条件更新（`WHERE id = ? AND content_hash = ? AND deleted_at IS NULL`）；
  - 若发生并发冲突（例如其他用户恰好在此时更新了正文），自动重新拉取最新页面重试 1 次；若 2 次皆冲突返回 409 `{"error":"Concurrent update collision","code":"CONCURRENT_COLLISION"}`。
- **成功响应**：200 `{"ok":true,"status":"updated","sceneKey":"…","previewKey":"…"}`。
- **参数错误**：
  - 请求体非合法 JSON 对象：400 `code:"INVALID_REQUEST_BODY"`；
  - `sceneKey` 缺失或不符合 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$`：400 `code:"INVALID_SCENE_KEY"`；
  - `previewKey` 缺失或不符合 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$`：400 `code:"INVALID_PREVIEW_KEY"`。

#### POST /api/pages/:id/move

```json
{
  "spaceId": "目标空间（缺省 = 当前空间）",
  "parentId": "目标父页或 null",
  "sortOrder": 0
}
```

`sortOrder` 可省略（追加到末尾）。`spaceId` / `parentId` 都是整数或 `null`。只改层级/排序，不生成 revision。跨空间移动时改 `space_id`（整棵后代子树一起改，保持父子同空间）：未给 `parentId` 就重挂到目标空间根；给了父页则父页必须属于目标空间（否则 409 `code:"SPACE_MISMATCH"`）。源空间与目标空间都要 `editor` 及以上（目标不可见 404、`viewer` 403）。移入自身子树 409 `code:"PAGE_MOVE_CYCLE"`；父页已删 409 `code:"PARENT_DELETED"`。

#### DELETE /api/pages/:id

软删整棵子树（同一个 `deletedAt`）：`{"success":true}`。需所属空间 `editor` 及以上；`viewer` 403、非成员 404。

#### POST /api/pages/:id/restore

恢复同一批被删的子树：`{"success":true}`。需所属空间 `editor` 及以上。父页仍在回收站时 409 `code:"PARENT_DELETED"`。

#### DELETE /api/pages/:id/permanent

仅对已软删页面生效；删页面、其全部 revision 与 FTS 行：`{"success":true}`；未软删 409 `code:"PAGE_NOT_DELETED"`。需所属空间 `editor` 及以上。

#### GET /api/pages/:id/revisions

```json
[{ "versionNo": 3, "title": "…", "editorId": 1, "createdAt": "…" }]
```

新 → 旧（`versionNo` 降序）。**版本用 `versionNo` 寻址，不是内部行 id**；`viewer` 可读；非成员 404。

#### GET /api/pages/:id/revisions/:versionNo

```json
{
  "versionNo": 3,
  "pageId": 12,
  "title": "…",
  "contentJson": "…",
  "contentHtml": "…",
  "contentText": "…",
  "editorId": 1,
  "createdAt": "…"
}
```

`contentJson` 是从内容桶取回并解压的原文，`contentHtml` / `contentText` 由服务端按需渲染（详见「page_revisions」）。`viewer` 可读；非成员 404；该页没有这个版本号 → 404 `{"error":"Revision not found"}`。该版本的 JSON 取到了、但无法按当前编辑器 schema 渲染时 422 `code:"REVISION_UNRENDERABLE"`；正文取不到（指针指向的对象整个不存在、内容桶不可用、gzip 字节损坏）时 500 `code:"CONTENT_MISSING"`（两种失败都不返回正文，与 `?format=json` 同口径）。

#### DELETE /api/pages/:id/revisions/:versionNo

删一条历史版本，200 `{"success":true}`。权限与回滚同档（所属空间 `editor` 及以上）：非成员 404、`viewer` 403、页面在回收站 404、版本号不存在于该页 404 `{"error":"Revision not found"}`。

每页最新一条是当前内容的快照，**不许删**：409 `{"error":"Cannot delete the latest revision","code":"REVISION_IS_LATEST"}`。删中间版本不影响其余版本的查看与回滚；只删版本行本身——页面当前内容、FTS、图片对象都不动（孤儿图归月度清理判定；被删版本独占的正文对象由月度内容 GC 判定）。

#### POST /api/pages/:id/revisions/prune

按页批量删版本：只留最新一条，其余全删，200 `{"deleted":3}`。权限与 404 口径同上。重复调用幂等（已是 1 条时 `deleted: 0`）。

#### POST /api/pages/:id/revisions/:versionNo/restore

以该快照写回页面并生成新 revision（`versionNo` = 当前最大 +1），返回 200 完整页面详情。快照内容由该版本的 JSON 重渲染（HTML/纯文本与「查看单个版本」同一路径）再写回；正文与当前全等（即回滚到当前版本）→ 不新增 revision（标题不同则按改名口径原地更新），响应仍是 200 完整页面详情。需所属空间 `editor` 及以上；`viewer` 403、非成员 404。渲染失败 422 `code:"REVISION_UNRENDERABLE"`、正文取不到 500 `code:"CONTENT_MISSING"`，两种情况下页面内容保持原样。

### 评论

评论挂在页面维度下（`/api/pages/:id/comments…`）。鉴权采用双轨路径：

- 列表接口（`GET /api/pages/:id/comments`）仅限已登录的人类会话 Cookie（外部令牌拦截 401）。
- 四个写端点（发表、预览、编辑、删除）支持真人会话 Cookie 与 `Authorization: Bearer <kind = write 的接口令牌>` 并行鉴权。持 `write` 令牌的 Agent 以其自身账号身份操作，作者归属为该 Agent 账号（`isAgent: true`，`ownerName` 为其 owner 显示名）。
- 若同时携带 `Authorization` 头与会话 Cookie，严格按令牌校验判定，令牌无效直接 401（带 `Cache-Control: no-store`），不回落会话。
- 权限口径与真人完全同一把尺：所属空间内 `resolveSpaceRole` 拿到角色（`admin`/`editor`/`viewer`）即可发表与预览；非成员与页面不存在/已软删同口径 404（不泄露存在性）；不叠加 `token_space_scopes` 限制与 `editor` 门槛。
- 编辑仅作者本人（Agent 亦仅能编辑自己发表的评论）；删除限作者本人、所属空间 `admin` 或站点管理员（空间管理员可删除 Agent 发表的评论）。
- Agent 停用（`is_active = 0`）或删除、或令牌被吊销后即时失效（401）；已发表评论保留，展示按既有口径。

正文只存 Markdown 原文，HTML 由服务端现算：`marked`（GFM，`breaks: true`）→ 站内消毒器（与正文同一份白名单，只放开 `img[src]` 的判定，见「服务端消毒规则」）。列表、预览、发表/编辑的响应共用同一条链，**前端不做二次渲染、不引前端 MD 库**。

#### GET /api/pages/:id/comments

整页一次返回（不分页）：

```json
{
  "total": 3,
  "threads": [
    {
      "id": 1,
      "parentId": null,
      "authorId": 1,
      "authorName": "张三",
      "authorAvatarUrl": "/api/files/avatars/….png",
      "isAgent": false,
      "ownerName": null,
      "bodyMd": "## Markdown 原文",
      "html": "<h2>Markdown 原文</h2>",
      "createdAt": "…",
      "editedAt": null,
      "deletedAt": null,
      "canEdit": true,
      "canDelete": true,
      "replies": [{ "id": 2, "parentId": 1, "bodyMd": "…", "html": "…" }]
    }
  ]
}
```

- `replies` 里每条字段与顶层同形（不含 `replies`），`parentId` 恒为所属顶层评论 id（回复只一级，按 `createdAt` 正序平铺）。顶层按 `createdAt` 正序。
- `total` = 未删除的顶层 + 未删除的回复条数（评论区标题的条数就用它；为 0 时前端只显示标题）。
- 软删呈现：无存活回复的评论（顶层或回复）整条不返回；**有存活回复的顶层评论保留占位**——`deletedAt` 非空、`bodyMd` / `html` 为空串、`canEdit` / `canDelete` 为 `false`，其回复照常返回，串结构不断。
- `authorName` / `authorAvatarUrl` 与 `GET /api/me` 同口径（`username`、`avatar_key` → `/api/files/<key>`，无头像为 `null`）；包含 `isAgent: boolean` 与 `ownerName: string | null`（作者为 Agent 时为 owner 当前显示名，真人恒为 `null`；owner 账号已注销或不存在时返回 `null`）；作者已被彻底删除时 `authorName` 回落「已注销用户」，`isAgent` 为 `false`，`ownerName` 为 `null`。
- `canEdit` = 当前用户是作者且未删除；`canDelete` = 未删除且（作者本人、该页所属空间 `admin`、站点管理员）。前端直接用这两位移操作入口，不自行重算。

#### POST /api/pages/:id/comments

鉴权：支持会话 Cookie 或 `Authorization: Bearer <kind = write 的接口令牌>`。

```json
{ "bodyMd": "## 正文", "parentId": 1 }
```

201 返回新评论 DTO（同列表里的单条形状，不含 `replies`）。`parentId` 缺省 / `null` / 空串 = 顶层评论。

- 回复的目标若本身是回复，先归一到其顶层评论再落库（响应里的 `parentId` 是顶层 id）。
- **`parentId` 指向已软删的评论仍接受**，不报错：对着「该评论已删除」占位点回复时，前端提交的正是这个已删的顶层 id；新回复照旧挂在该串下，串结构因此保留（占位因多了一条存活回复而继续保留）。这一点对已软删的回复 id 同样成立（归一到它的顶层）。
- 只有「不存在 / 不属于本页」是 404 `code:"COMMENT_NOT_FOUND"`；空正文（trim 后为空）400 `code:"COMMENT_EMPTY"`；正文超限 413 `code:"PAYLOAD_TOO_LARGE"`。

#### POST /api/pages/:id/comments/preview

鉴权：支持会话 Cookie 或 `Authorization: Bearer <kind = write 的接口令牌>`。

`{ "bodyMd": "…" }` → 200 `{ "html": "…" }`，与列表同一条渲染净化链，不写库。空正文回 `{"html":""}`（不报错）；权限同 GET。预览必须走这个端点——前端不得自己渲染出第二套结果。

#### PUT /api/pages/:id/comments/:commentId

鉴权：支持会话 Cookie 或 `Authorization: Bearer <kind = write 的接口令牌>`。

`{ "bodyMd": "…" }` → 200 更新后的 DTO。**仅作者本人**（空间 `admin` / 站点管理员也不行）：非作者 403，评论不存在 404，已删除 409 `code:"COMMENT_DELETED"`。只改正文与 `editedAt`（首次编辑起非空，前端据此显示「已编辑」）、`createdAt` 不动。

#### DELETE /api/pages/:id/comments/:commentId

鉴权：支持会话 Cookie 或 `Authorization: Bearer <kind = write 的接口令牌>`。

软删，200 `{"success":true}`；重复删除幂等（仍 200，不覆盖首次的 `deletedAt`）。权限：作者本人、该页所属空间 `admin`、站点管理员；其余成员 403、非成员 404。

### 站内通知（仅会话，令牌不可用）

#### GET /api/notifications?limit=20&offset=0

按 `created_at DESC, id DESC` 倒序返回通知列表。支持 `limit`（1–100，默认 20）与 `offset`（≥0，默认 0）。

```json
[
  {
    "id": 1,
    "recipientId": 2,
    "actorId": 3,
    "actorName": "张三",
    "actorAvatarUrl": "/api/files/avatars/….png",
    "type": "comment",
    "pageId": 10,
    "commentId": 42,
    "pageTitle": "页面标题快照",
    "excerpt": "评论纯文本截断100字快照",
    "read": false,
    "isRead": false,
    "readAt": null,
    "createdAt": "2026-11-24T10:00:00.000Z"
  }
]
```

- `actorName`：操作人用户名，已被彻底删除时回落「已注销用户」。
- `actorAvatarUrl`：操作人头像地址（`/api/files/<key>`），无头像时为 `null`。
- `read` / `isRead`：已读状态布尔值。
- `readAt`：标已读时间戳（ISO 字符串），未读为 `null`。

#### GET /api/notifications/unread-count

轻量未读计数端点，仅供角标轮询使用：

```json
{
  "count": 5,
  "unreadCount": 5
}
```

#### POST /api/notifications/:id/read

标单条通知已读。**仅限本人**：非本人 403 `{"error": "Forbidden"}`；通知不存在 404 `{"error": "Notification not found"}`。成功返回 200 `{"success": true}`。重复标已读幂等。

#### POST /api/notifications/read-all

将当前用户的全部未读通知标为已读。成功返回 200 `{"success": true}`。

### 搜索

#### GET /api/search?q=团队&limit=20

```json
{
  "query": "团队",
  "results": [
    {
      "pageId": 12,
      "title": "团队知识库",
      "snippet": "…命中附近的纯文本片段…",
      "updatedAt": "…",
      "spaceId": "…",
      "spaceName": "默认空间"
    }
  ]
}
```

搜索范围是当前用户可见的全部空间（站点管理员为全部空间）：非成员空间的标题与片段在 SQL 层就被过滤，不会出现在响应里。`snippet` 是纯文本（不含 HTML），前端自行高亮查询词。空词或只有标点返回 `{"query":"…","results":[]}`。软删页面不出现；`limit` 上限 50。
可选参数 `spaceId`（正整数）：传合法值时限定仅搜该空间（FTS 与编号精确查均受限，属于其他空间不出现），未传或解析不出正整数时搜全部可见空间；可见性过滤照旧叠加。

`q` 是纯数字（十进制正整数）时额外按页面编号精确看一眼：命中且可见（空间权限、未软删）的那篇排在结果首位，与 FTS 结果按 `pageId` 去重，总数仍不超过 `limit`；编号不命中时与普通查询完全一致，非数字查询行为不变。这是共用搜索接口的行为，站点全局搜索框输纯数字同样会把这页顶到首位。

### 文件

上传的 key 形如 `<类别>/<UUID>.<ext>`，类别按来源分四类：`avatars/`（用户头像，只经 `POST /api/me/avatar` 产生）、`pages/`（正文图：编辑器上传、粘贴带入、编辑页手动上传替换，以及写接口经 `POST /api/write/files` 上传）、`imports/`（剪贴板插件经 `POST /api/import/files` 上传）、`embeds/`（HTML/JS 动画块，经 `POST /api/files/embeds` 或 `POST /api/write/files/embeds` 上传，存 `ciki-assets` 桶）。**存量平铺 key（`<uuid>.<ext>`）及其一切引用不迁移、不改写**，读接口两种形状都认。

#### POST /api/files

`multipart/form-data`，字段名 `file`。仅 png/jpg/jpeg/gif/webp（按魔数校验，拒 svg 与伪装文件），单张上限默认 10MB，可在系统管理配置（1–100MB）。落 `pages/<uuid>.<ext>`。

201：

```json
{
  "key": "pages/d025c64d-ffd7-4a13-b6d8-527f88643536.png",
  "url": "/api/files/pages/d025c64d-ffd7-4a13-b6d8-527f88643536.png",
  "contentType": "image/png",
  "size": 12345
}
```

400 非图片/类型不符；413 `code:"FILE_TOO_LARGE"`（响应带 `limitBytes` 生效字节数）。

- **413 响应规格与预检口径**：响应体带 `limitBytes`（当前生效上限字节数）。通用图片为系统配置的生效字节数（默认 10MB，1–100MB）；画布场景 JSON 恒为 2MB（2097152 字节）；头像专用口恒为 2MB。请求头声明的 `Content-Length > 生效上限 + 1MB` 时在表单解析前提前拦截并返回 413；若识别为场景 JSON 则返回 2MB，其余按通用图片生效上限返回 `limitBytes`。

#### POST /api/files/embeds

`multipart/form-data`，字段名 `file`，单文件。需会话鉴权（页面写权限）。

- 仅接收 `.html` 文件（不区分大小写），单文件上限 1 MB（1048576 字节）。
- key 采用随机 UUID（形如 `embeds/<uuid>.html`），绝不落原文件名；R2 `customMetadata` 记录 `uploaderId` 与 `category:"embeds"`。
- **服务端不做 HTML 消毒**：安全依赖下发 CSP 隔离与前端沙箱渲染。

201：

```json
{
  "key": "embeds/550e8400-e29b-41d4-a716-446655440000.html",
  "url": "/api/files/embeds/550e8400-e29b-41d4-a716-446655440000.html",
  "contentType": "text/html; charset=utf-8",
  "size": 12345
}
```

400 `Only .html files are accepted` / `Missing file field` / `Expected multipart/form-data`；413 `code:"FILE_TOO_LARGE"`。

#### GET /api/files/:key

需会话；带 `ETag` 与 `Cache-Control: private, max-age=3600`。未登录 401 + no-store。

1. **普通图片与资产（`pages/` / `avatars/` / `imports/` 或平铺 key）**：返回图片字节，`Content-Type` 为上传时类型。
2. **Embed 内容块（`embeds/<uuid>.html`，安全硬要求）**：返回 HTML 内容，必须携带以下安全响应头：
   - `Content-Type: text/html; charset=utf-8`
   - `X-Content-Type-Options: nosniff`
   - `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`

CSP sandbox 强制 opaque origin（即便用户顶层打开 URL 亦无法访问站内 localStorage / Cookie 或发起同源 API 请求）；外链资源全部阻断、无白名单，动画必须单文件自包含（内联 JS/CSS，图片/字体通过 data: / blob: 嵌入）。

- **下发注入**：embed 文件经带会话路径（`GET /api/files/:key`）下发时，在响应内容末尾（`</body>` 闭合标签前；无 body 标签时追加到文件末尾）临时注入一小段高度上报脚本。注入只发生在下发响应里，R2 存储的原文件不改，页面导出 zip 里的 HTML 产物仍为原文件逐字字节。
  - 实现细节与已知边界：注入位置在原字符串上使用大小写不敏感正则匹配最后一个 `</body>`，避免 Unicode 字符转小写时码元长度变化导致切片错位；若原文件内联 JS 字符串或 HTML 注释中出现 `</body>` 为字符串切片口径的既有边界；因实际下发内容已包含注入脚本，embed 下发响应不透传 R2 底层原文件的 `ETag`。
- **通信协议与主题跟随**：postMessage 通信仅限两个冻结消息类型（高度上报、主题下发），不做其他控制接口：
  1. **高度上报（子→父）**：注入脚本在沙箱 iframe 内量取内容实际高度（去视口项，只报内容高：`Math.max(document.documentElement.offsetHeight, document.body.offsetHeight, document.body.scrollHeight)`），页面加载完成（及 `DOMContentLoaded` / `load`）上报一次，并使用 `ResizeObserver` 监听内容尺寸变化持续上报。经 `window.parent.postMessage` 发给父页，消息体形如：

  ```json
  { "type": "ciki-embed-height", "height": 480 }
  ```

  父页只在自动高度模式下 clamp 200–4000 后应用高度；固定高度模式不受干扰。
  2. **主题下发（父→子）**：父页在阅读态下，iframe 的 `src` 追加 `?mode=<resolved>&style=<style>` 参数（`mode` 为已解析的 `"light" | "dark"`，`style` 为 `"nova" | "paper" | "natural" | "eink" | "notion" | "sketch"`），确保首帧即按当前主题渲染、无亮色闪烁；iframe `load` 时向其 `contentWindow` 发送一次主题消息，且主题 store 的 `resolved` 或 `style` 变化时重发（`targetOrigin: "*"`）：

  ```json
  { "type": "ciki-embed-theme", "mode": "light", "style": "nova" }
  ```

-  子页注入脚本在启动时解析 URL 参数并同步设置 `document.documentElement` 的 `data-theme` 属性（`"nova" | "paper" | "natural" | "eink" | "notion" | "sketch"`）与 `.dark` class（明暗切换）；同时监听父页 postMessage（严格校验 `event.source === window.parent` 及合法值），实时更新上述 DOM 属性与类名。
- **作者契约**：注入脚本已自动对齐宿主 DOM 机制：`data-theme` 装风格（`"nova" | "paper" | "natural" | "eink" | "notion" | "sketch"`），明暗切 `dark` class（与宿主同机制）。废除嵌入侧 `data-theme-style` 与 `data-theme="light|dark"`。嵌入内容作者只需按 `.dark` 与 `[data-theme="paper"]` 等选择器编写 CSS 变量即可无缝跟随站点主题切换；作者亦可自行监听 `ciki-embed-theme` 消息（接收 `mode` 与 `style` 字段）实现更细粒度的动效或逻辑切换。不监听、未写暗色 CSS 的旧嵌入页面行为完全不变。
- **三层对应表（定版口径）**：

  | 语义层                       | 风格轴（Theme / Style）                                                                                         | 明暗轴（Mode）                                                                            |
  | ---------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
  | **产品语义**                 | 产品「主题」（设置页「主题」、跟账号走）                                                                        | 「外观模式」/ 明暗（跟随系统 / 浅色 / 深色）                                              |
  | **代码与协议**               | `style`（`ThemeStyle = "nova" \| "paper" \| "natural" \| "eink" \| "notion" \| "sketch"`）/ `users.theme_style` | `mode`（`ThemeMode = "auto" \| "light" \| "dark"`，解析后 `resolved: "light" \| "dark"`） |
  | **DOM 契约（宿主 & Embed）** | `html[data-theme="nova" \| "paper" \| "natural" \| "eink" \| "notion" \| "sketch"]`                             | `html.dark`（暗色切 class）；`[data-mode="light" \| "dark"]`（仅宿主）                    |

- **安全边界不变**：注入脚本采用独立作用域与异常自吞，不得影响原文件自身脚本的执行。注入脚本走现行 CSP（`script-src 'unsafe-inline'` 已放行），不新增任何 CSP 指令或 iframe 权限（不加 allow-same-origin 等）。父页仅处理本 iframe 来源且类型匹配的消息，非法消息或恶意狂发数值均有严格钳制与丢弃机制。

`key` 可含一个类别前缀（`avatars/` / `pages/` / `imports/`），也可以是存量的平铺 key；未知前缀、多级前缀、大写 hex、`svg` 或其它形状一律 404。不存在 404；未登录 401 + no-store。

### 导入（个人令牌）

Confluence 插件用的入口：插件在设置页的「浏览器插件」卡里新建凭证（可以有多枚），用 `Authorization: Bearer <token>` 调用，不共享登录 Cookie。

#### GET /api/me/import-tokens（需会话）

本人的全部**未吊销**浏览器插件凭证，按 `created_at` 升序。无 `spaceIds`（这类凭证没有空间范围），永不返回哈希或明文：

```json
{
  "tokens": [
    {
      "id": 2,
      "name": "浏览器插件",
      "createdAt": "2026-11-07T12:00:00.000Z",
      "lastUsedAt": null
    }
  ]
}
```

从未建过时是 `{"tokens": []}`。

#### POST /api/me/import-tokens（需会话）

新建一枚凭证（**追加**，不覆盖旧凭证），201：

```json
{ "id": 2, "name": "浏览器插件", "token": "…" }
```

- `name` 可选：trim 后 ≤40 码点，留空用默认名「浏览器插件」；非字符串或超限 400 `{"error":"Invalid token name"}`。
- **明文只在此响应出现一次**。限流 10 次 / 5 分钟（按用户，桶 `import_token`），超出 429 `code:"RATE_LIMITED"`。
- 多枚凭证并存、互不影响：吊销一枚只断那一枚。

#### DELETE /api/me/import-tokens/:id（需会话）

吊销指定的本人凭证：200 `{"success":true}`。非本人 / 不存在 / **已吊销**一律 404 `{"error":"Import token not found"}`。

#### 导入接口通用约定

- 鉴权：只认 `Authorization: Bearer <token>`。缺令牌、令牌无效、已吊销、用户被停用或未批准 → 401 `{"error":"Unauthorized"}`，响应 `Cache-Control: no-store`。会话 Cookie 与查询参数都不认（职责分离，避免把 Cookie 写操作的 CSRF 面带进插件）。
- **空间权限**：`space_id` 缺省落默认空间；令牌所属用户必须对目标空间有 `editor` 及以上角色。无权空间明确回 403 `{"error":"Space forbidden","code":"SPACE_FORBIDDEN"}`（插件需要提示用户，这是导入入口与页面直链 404 口径的唯一差别）；空间不存在/父页跨空间见各端点说明。
- 限流沿用 `auth_counters`：失败按 IP（`import_auth_fail` 20 次 / 5 分钟，先拒后验），调用按用户（`import` 3000 次 / 5 分钟）。超出 429 `{"error":"Too many requests","code":"RATE_LIMITED","retryAfter":秒}`，`retryAfter` 是**当前计数窗口的剩余秒数**（不做整窗预留）。成功鉴权一次即清零该 IP 的失败计数。
- 每次成功调用都刷新令牌的 `lastUsedAt`。
- **不做服务端外抓**：接口只收插件上传的字节，不接受 URL 让服务端去下载，SSRF 面为零。

#### GET /api/import/spaces

令牌所属用户具备 `editor` 及以上角色的空间（站点管理员为全部空间），默认空间在前：

```json
[{ "id": 1, "slug": "space-1", "name": "默认空间" }]
```

`id` 是整数；`space_id` 入参也接整数（字符串形态的十进制数字同样接受，旧插件不用改）。

#### GET /api/import/parents?space_id=

该空间（`space_id` 缺省 = 默认空间）未删页面的扁平摘要（不含正文），供插件选父页：

```json
[{ "id": 1, "title": "首页", "parentId": null }]
```

#### POST /api/import/check

```json
{ "title": "页面标题", "parentId": null, "space_id": "可选，缺省 = 默认空间" }
```

同空间同父级下是否已有同名未删页面：

```json
{ "exists": true, "pageId": 12 }
```

不存在时 `{"exists":false}`。标题按纯文本规范化后比较，且必须 1–255 字符（否则 400，与保存口径一致）；同名多页时取排序最前的一条。父页不存在或已删也返回 `exists:false`（不报错）。

`parentId` 的取值口径见下节：缺省、`null` 与空串都表示根页。

#### POST /api/import/files

`multipart/form-data`，字段名 `file`，单文件。校验、R2 落盘与响应形状与 `POST /api/files` 完全一致（仅 png/jpg/jpeg/gif/webp、按魔数校验、拒 svg 与伪装文件、单张默认 10MB，可在系统管理配置（1–100MB）），落 `imports/<uuid>.<ext>`，201：

```json
{
  "key": "imports/d025c64d-ffd7-4a13-b6d8-527f88643536.png",
  "url": "/api/files/imports/d025c64d-ffd7-4a13-b6d8-527f88643536.png",
  "contentType": "image/png",
  "size": 12345
}
```

插件用 `url` 填进正文图片的 `src`。400 非图片/类型不符；413 `code:"FILE_TOO_LARGE"`（响应带 `limitBytes` 生效字节数）。

#### POST /api/import/pages

```json
{
  "title": "页面标题",
  "space_id": "可选，缺省 = 默认空间",
  "parentId": null,
  "contentJson": "{\"type\":\"doc\",…}",
  "conflict": "update"
}
```

- `space_id`：目标空间。缺省/空串落默认空间；用户对该空间无 `editor` 及以上角色 → 403 `code:"SPACE_FORBIDDEN"`。
- `parentId`：目标父页 id（整数），必须属于目标空间（否则 409 `code:"SPACE_MISMATCH"`）。缺省、`null` 与空串（含纯空白）都表示根页——根页在库里是 `parent_id IS NULL`，服务端不会写入空串，避免造出游离页；非整数（含旧 UUID、`1.5`、负数）400。父页不存在 404，父页已软删 409 `code:"PARENT_DELETED"`。
- `contentJson`：TipTap JSON，**字符串或对象均可**（对象由服务端序列化后入库）；只存 JSON，`contentHtml` / `contentText` 一律服务端生成。
- `conflict` 必填：`"update"` = 同空间同父级同名未删页则覆盖内容并追加一条 revision（与编辑器保存同一条写路径：页面 + revision + FTS 同一 `db.batch()` 事务）；内容与现存行四列全等时是同一路径上的空操作——不写行、不新增 revision，响应仍为 200 `{pageId,url}`。不存在则新建；`"create_copy"` = 总是新建，不改写标题。
- 新建 201、更新 200，响应一致：

```json
{ "pageId": 12, "url": "/p/12" }
```

`pageId` 是整数，`url` 就是整数形态的 `/p/<id>`（插件把它拼进锚点即可，旧 uuid 地址已不存在）。

- 渲染与消毒：`contentHtml = sanitizePageHtml(renderTiptapHtml(contentJson))`——服务端按编辑器扩展集建 schema，用 ProseMirror 的 `DOMSerializer` 在 happy-dom（Worker 内的 `GlobalWindow`，不依赖 Worker 外的 DOM）上原生渲染，再过 §4 同一支白名单消毒；`contentText` 由消毒后的 HTML 生成。插件侧的 HTML/纯文本不被信任，**消毒结果为准**。服务端渲染把表格列宽写成 `col[width]`，读态列宽比例保留——列数=1 的表格是例外：唯一列占满正文宽，列宽一律不落（单元格 `colwidth` 与 `col[width]` 都不写，服务端渲染不再生成带宽度提示的 `colgroup`），读态按全宽渲染、不会把源端那个窄宽度拣回来；任务项勾选态为 `data-checked="true"|"false"`；颜色写成 data 载具（见下一条）；代码块折叠态写成 `pre[data-collapsed]`（见下下条）。
- 颜色（插件侧需要产出的 JSON 形态）：文字颜色 `marks: [{ "type": "textStyle", "attrs": { "color": "#rrggbb" } }]`，高亮 `marks: [{ "type": "highlight", "attrs": { "color": "#rrggbb" } }]`，单元格底色 `tableCell` / `tableHeader` 的 `attrs.backgroundColor: "#rrggbb"`（与 `colspan` / `rowspan` / `colwidth` 并列，表头同样适用）。值只认 `#rrggbb`；其它写法（命名色、`rgb()`、`var()`、带透明度）不会报错，但颜色会被丢弃。
- 代码块折叠（插件侧需要产出的 JSON 形态）：`codeBlock` 的 `attrs.collapsed`，三态——`true` = 作者/来源明确设为折叠；`false` = 明确设为展开（永不自动折）；不写该属性（或写 `null`）= 未表态，阅读页按代码行数自动决定（>20 行初始折叠，≤20 行展开）。服务端把它渲染成挂在 `pre` 上的 `data-collapsed`，`code` 仍只带 `language-*`；未表态**不输出**该属性，三态因此都能区分。值只认布尔（`null` 等同未表态）；`"true"` 这类字符串、数字、对象一律 400 `code:"INVALID_CONTENT_JSON"`，不静默丢属性。折叠是显示状态：不改正文、不进 `contentText`、不影响搜索与版本内容比对；但属性本身属于节点属性，变化照常算一次编辑存版（无改动的判等口径不变）。三态样例（`attrs` → `content_html`）：

| 状态   | `codeBlock.attrs`                           | 渲染出的 `content_html`                                                |
| ------ | ------------------------------------------- | ---------------------------------------------------------------------- |
| 折叠   | `{"language":"js","collapsed":true}`        | `<pre data-collapsed="true"><code class="language-js">…</code></pre>`  |
| 展开   | `{"language":"js","collapsed":false}`       | `<pre data-collapsed="false"><code class="language-js">…</code></pre>` |
| 未表态 | `{"language":"js"}`（或 `collapsed: null`） | `<pre><code class="language-js">…</code></pre>`                        |

- 错误：400 参数非法（标题、`parentId` / `space_id` 类型、`conflict` 取值）；400 `code:"INVALID_CONTENT_JSON"`（JSON 解析失败、未知节点/mark、未声明属性、结构不合 schema）；403 `code:"SPACE_FORBIDDEN"`；404 `code:"SPACE_NOT_FOUND"`；409 `code:"DEFAULT_SPACE_MISSING"` / `code:"PARENT_DELETED"`（父页不存在或已软删）/ `code:"SPACE_MISMATCH"`；413 `code:"PAYLOAD_TOO_LARGE"`（`contentJson` ≤1,000,000 B、消毒后 HTML ≤1,000,000 B、纯文本 ≤600,000 B、三件套（HTML+纯文本+MD）合计 ≤1,900,000 B）；401；429。

### 接口令牌管理与空间范围（均需会话 Cookie）

一个接口令牌一行（`kind` 为 `read` 或 `write`），管理端点见下面各小节；每枚令牌都带一份**空间范围**，用来把令牌能碰到的空间再收窄一层。范围**按令牌行各存各的**（`token_space_scopes.token_id`），同一用户的两枚令牌互不影响。浏览器插件凭证走 `/api/me/import-tokens`（没有空间范围，见「导入（个人令牌）」）。

- **有效可见范围 = 令牌主人凭自身权限能看的空间 ∩ 范围集合**。范围为空集（没有任何行）= 不限制 = 令牌主人能看的全部空间，**存量令牌行为零变化**。
- **范围只能收窄、不能放大**：主人不是成员的空间即使被写进范围也不生效（写入时就被 400 拒掉）；主人退出某空间后令牌立即看不见，重新加入后范围自动恢复生效。
- 对**站点管理员**同样生效：管理员的令牌设了范围，也只能看范围内的空间。
- 已删除的空间在范围里留行无妨，交集自然排除；删除空间不清范围行。
- 范围每次令牌校验都回表，**改动立即生效**，不需要重新生成令牌。

#### GET /api/me/tokens（需会话）

本人的全部**未吊销**接口令牌，按 `created_at` 升序（同一毫秒再按行 id）。`spaceIds` 取该令牌行自己的范围：`null` = 不限制，数组 = 升序去重后的空间 id。永不返回哈希或明文。

```json
{
  "tokens": [
    {
      "id": 3,
      "name": "只读 Token",
      "kind": "read",
      "spaceIds": null,
      "createdAt": "2026-11-10T12:00:00.000Z",
      "lastUsedAt": null
    }
  ]
}
```

从未建过时是 `{"tokens": []}`。

#### POST /api/me/tokens（需会话）

新建一枚接口令牌，201：

```json
{
  "id": 3,
  "name": "只读 Token",
  "kind": "read",
  "spaceIds": [1, 3],
  "token": "…"
}
```

- `kind` 必填，只收 `"read"` / `"write"`，缺失或其它值 400 `{"error":"kind must be read or write"}`。建行后不可变更（**没有**改 kind 的端点）。
- `name` 可选：trim 后 ≤40 码点，留空用默认名（`read` → 「只读 Token」、`write` → 「读写 Token」）；非字符串或超限 400 `{"error":"Invalid token name"}`。
- `spaceIds` 可选：缺省与 `null` 都表示不限制；非空整数数组 = 设为该范围（去重升序存储）；空数组、非数组、非整数元素、含主人不可见空间一律 400 `INVALID_SPACE_SCOPE`，**一行不写**。校验规则见下节。
- **明文只在此响应出现一次**（库内只有 SHA-256）。限流 10 次 / 5 分钟（按用户）：`kind=read` 计入 `read_token` 桶、`kind=write` 计入 `write_token` 桶，超出 429 `code:"RATE_LIMITED"`。
- 创建是**追加**：同一用户可以有多枚同类令牌，互不影响（不再「重置即覆盖」）。

#### PUT /api/me/tokens/:id/name（需会话）

请求体 `{"name": "…"}`：

- `name` 必须是字符串，trim 后 1–40 码点；空白、缺键、超限、非字符串一律 400 `{"error":"Token name must be 1-40 characters"}`（改名**不会**恢复默认名）。
- 非本人 / 不存在 / 已吊销 / id 形态非法（非规范正整数）一律 404 `{"error":"Token not found"}`。
- 成功 200 `{"success":true}`，`kind` 不变。

#### PUT /api/me/tokens/:id/spaces（需会话）

只改空间范围、不换令牌（明文继续有效）。请求体 `{"spaceIds": [...] | null}`，`spaceIds` 必填：`null` = 清除范围（不限制）；非空数组 = 设为该范围；空数组与不可见空间一律 400 `INVALID_SPACE_SCOPE`（不做部分写入）。成功 200 `{"spaceIds": [...] | null}`（写入后的范围）。

非本人 / 不存在 / 已吊销 404 `{"error":"Token not found"}`：吊销行不可再管理，与改名/吊销同一口径。

#### DELETE /api/me/tokens/:id（需会话）

吊销指定的本人令牌：200 `{"success":true}`，该令牌立即失效。非本人 / 不存在 / **已吊销**一律 404 `{"error":"Token not found"}`（不是幂等成功）。吊销不清空间范围行（行保留作历史）。

#### 范围校验与错误

- `spaceIds` 必须是整数数组（JSON number、正整数）；重复项去重后按升序存储。
- 每个 id 必须是**令牌主人当前可见**的空间：有任一空间角色，或主人是站点管理员且该空间存在；任一不满足则整单 400 `{"error":"Invalid space scope","code":"INVALID_SPACE_SCOPE"}`，不做部分写入。
- 改范围（PUT）缺 `spaceIds`、空数组、非数组、非整数元素同样 400 `INVALID_SPACE_SCOPE`；请求体不是合法 JSON（或不是 JSON 对象）回 400 `{"error":"Invalid request body"}`。建令牌时 `spaceIds` 缺省是合法的（= 不限制）。
- 范围校验先于令牌存在性：给他人 / 不存在的 id 配非法范围会先回 400，不泄露该 id 是否存在。
- 范围端点自身不设限流桶（会话接口，每次最多 1 + 空间数 条写入）；`POST /api/me/tokens` 按 kind 计入 `read_token` / `write_token` 桶（均 10 次 / 5 分钟）。

### 只读接口（只读令牌）

供外部连接器（Muse）接入的**只读**接口，不接受会话 Cookie。鉴权只认 `Authorization: Bearer`，可以是 `kind = read` 或 `kind = write` 的**接口令牌**：同一张 `api_tokens` 表、按行区分，空间范围按令牌行各取各的；导入令牌分表存储、同样互不通用（见「api_tokens」「import_tokens」）。

#### 令牌管理（均需会话 Cookie）

`GET/POST /api/me/tokens`、`PUT /api/me/tokens/:id/name`、`PUT /api/me/tokens/:id/spaces`、`DELETE /api/me/tokens/:id`，以及空间范围的语义与校验，见「接口令牌管理与空间范围」。`kind` 由令牌行固定：读接口接受 `read` 与 `write` 两种。

#### 读接口通用约定

- 鉴权：只认 `Authorization: Bearer <接口令牌>`（`kind` 为 `read` 或 `write` 都行）。缺令牌、令牌无效、已吊销、用户被停用或未批准 → 401 `{"error":"Unauthorized"}`，响应 `Cache-Control: no-store`。**会话 Cookie 与查询参数都不认**；导入令牌在这里同样 401（表隔离）。
- 权限 = 令牌所属用户本人的读权限 **∩ 令牌空间范围**：站点管理员可见全部空间，其余人只见自己是成员的空间；再按范围收窄（见「接口令牌管理与空间范围」）。非成员或范围外的空间在 SQL 层就被过滤（与站内页面树/搜索同一口径）。
- **范围外一律按不存在处理**：`tree` / `search` 直接不返回该空间的任何行，`pages/:id` 回 404——与非成员同一口径，不泄露存在性。
- 限流沿用 `auth_counters`：失败按 IP（`read_auth_fail` 20 次 / 5 分钟，先拒后验，两种令牌共用），调用按用户（`read` 3000 次 / 5 分钟；读写令牌调读接口也计入这个桶）。超出 429 `{"error":"Too many requests","code":"RATE_LIMITED","retryAfter":秒}`。
- **软删页面**（`deleted_at` 非空）在三处一律排除。
- 响应统一 JSON、UTF-8；**不加分页、不做版本协商**。字段是 snake_case（本文件 camelCase 通则的例外，见「一、通用约定」，接入方按此对接）。
- 每次成功调用都刷新令牌的 `lastUsedAt`。

#### GET /api/read/me

令牌身份与权限自查（R10）：返回操作身份（含 Agent 归属）、令牌自身信息（`id`、`kind`、`name`、`space_ids`）及有效可见空间列表与各自有效角色（`admin` / `editor` / `viewer`）：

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
    { "id": 1, "name": "默认空间", "slug": "space-1", "role": "editor" }
  ]
}
```

#### GET /api/read/spaces

令牌的**有效可见空间**（主人可见空间 ∩ 范围），排序与站内空间列表一致：默认空间在前，其余按名称（大小写不敏感）再按创建时间。

```json
{ "spaces": [{ "id": 1, "name": "默认空间", "slug": "space-1" }] }
```

- 每项**只有** `id` / `name` / `slug` 三个键（精确键集合，接入方按此对接）。
- `slug` 用于拼站内地址 `/s/<slug>/…`。

#### GET /api/read/tree

令牌有效可见空间内全部未删页面的扁平表（不分页、不建树；`parent_id` 给调用方自己拼层级），按「空间 → 同级顺序 → 创建时间」排序。支持可选查询参数：

- `space_id`：限定单空间（正整数）；
- `parent_id`：仅返回该未删且可见父页下的全部后代子树（正整数）；
- `updated_after`：仅返回 `updated_at` 晚于该 ISO 8601 时间的页面（增量拉取）。

```json
[
  {
    "id": 1,
    "title": "首页",
    "parent_id": null,
    "space_id": 1,
    "sort_order": 0,
    "updated_at": "…"
  }
]
```

- `space_id` 即 `pages.space_id`（页面所属空间的整数 id）。
- `sort_order` 即 `pages.sort_order`：同空间同父级内 `0..n-1` 的稠密序号，就是站内页面树显示的序号（拖拽后由 move 整组重排维护）。因为排序本来就是「空间 → 同级顺序 → 创建时间」，同一父级下 `sort_order` 与数组次序一致。

#### GET /api/read/search?q=<词>

全文搜索，与站内搜索（`GET /api/search`）同一支 FTS5 查询与 `bm25` 排序，支持可选 `space_id` 过滤与 `limit`（1–50，默认 20）/ `offset`（≥0，默认 0）分页；响应头带 `X-Has-More`、`X-Limit`、`X-Offset`：

```json
[
  {
    "id": 1,
    "space_id": 1,
    "title": "团队知识库",
    "snippet": "…命中附近的纯文本片段…",
    "updated_at": "…"
  }
]
```

`snippet` 是纯文本（不含 HTML）。空词或只有标点返回 `[]`。

#### GET /api/read/pages/:id

```json
{
  "id": 1,
  "title": "…",
  "parent_id": null,
  "space_id": 1,
  "sort_order": 0,
  "version_no": 1,
  "markdown_writable": true,
  "rich_node_types": [],
  "created_at": "…",
  "updated_at": "…",
  "markdown": "## 小节\n\n正文"
}
```

- `id` / `parent_id` 是整数（JSON number）。接入方若把 id 当字符串存，需要自己转。
- `space_id` / `sort_order` 与 `tree` 同一口径；`version_no`、`markdown_writable`、`rich_node_types` 与 MCP `get_page` 同义，`markdown` 与 `?format=json` 两种形态均携带。
- `markdown` 即 `pages.content_md`（不含标题行），D1 里现成就有（写路径保证非空）。
- 带 `?format=json` 时改回真源：`{…, "content_json": "{\"type\":\"doc\",…}"}`（不再返回 `markdown`），正文从内容桶按 `pages.content_hash` 取回；`content_json` 的 snake_case 字段名与内容都是冻结契约的一部分，**不随内容上 R2 改变**。
- 页面不存在或已软删 → 404 `{"error":"Page not found"}`；所属空间非令牌用户可见也同样 404（不泄露存在性）。

#### GET /api/read/pages/:id/preview

页面渲染预览（R16，仅 API 侧，无 MCP 工具）：返回内联样式的自包含 HTML 文档（`Content-Type: text/html; charset=utf-8`），保留标题、表格、代码块与图片引用，将 `excalidraw` / `htmlEmbed` 富节点替换为带节点类型标注的占位块。响应强制下发严格 `Content-Security-Policy: sandbox`（不带 `allow-scripts`）、`X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`。无权、不存在或已软删页面回 404。

#### GET /api/read/pages/:id/versions

分页列出页面历史版本（含已软删除页面，供恢复前核对）。支持 `?limit=1..50`（默认 20）、`?offset=0..`、`?include_content=1`（附带正文，默认 `markdown`，`?format=json` 切 TipTap JSON）；响应头带 `X-Has-More` / `X-Limit` / `X-Offset`。

#### GET /api/read/trash

分页列出可见空间内的回收站子树根（含 `deleted_at`、`deleted_by`、`deleted_by_name`、`child_count`），支持 `?space_id=` 过滤及 `?limit=1..50`（默认 20）/`?offset=0..`；响应头带 `X-Has-More` / `X-Limit` / `X-Offset`。

#### GET /api/read/changes?since=<ISO8601>

按时间与单调事件 ID 升序分页返回可见空间内的页面变更事件（`created` / `updated` / `moved` / `deleted` / `restored`）。支持 `?cursor=<next_cursor>`、`?space_id=`、`?limit=1..50`（默认 20）/`?offset=`；保留期 30 天，超出返回 `410 RETENTION_EXCEEDED`。

#### GET /api/read/pages/:id/comments

按时间升序分页返回指定页面的未删除评论（与 MCP `list_comments` 对齐）。支持 `?limit=1..200`（默认 50）与 `?offset=0..`；页面无权或不存在回 404：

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
      "body_markdown": "…",
      "created_at": "…",
      "edited_at": null
    }
  ],
  "limit": 50,
  "offset": 0,
  "has_more": false
}
```

#### GET /api/read/files/:key

接口令牌文件读回端点（数据面新增，供外部连接器自验上传的文件、画布场景 JSON 或 Embed HTML 动画原文）。

- 鉴权：只认 `Authorization: Bearer <接口令牌>`，`kind = read` 与 `kind = write` 均可；无令牌、无效、已吊销、主人停用或未批准 → 401 `{"error":"Unauthorized"}`，响应头带 `Cache-Control: no-store`；会话 Cookie、导入令牌不认（401）。
- key 形状：沿用与会话端点同构口径，匹配现有 `UPLOAD_KEY_RE`（`^(?:(?:avatars|pages|imports)/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|gif|webp|json)$`）或 `EMBED_KEY_RE`（`^embeds/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.html$`），形状不符 → 404 `{"error":"File not found"}`。
- 归属校验：两条并列授权，任一成立即放行（2026-11-28 用户拍板）：
  - **A. 引用授权**：该 key 被至少一个未删页面引用（通过 `content_md`/`content_html` 派生列按 key 检索），且令牌所属账号对该页面所在空间有读权、且该空间在令牌范围内（检索须先按令牌可读空间收窄候选集，不许全表扫后逐个试）；
  - **B. 上传者授权**：读 R2 `customMetadata.uploaderId`（十进制字符串），与令牌主人 user id 相等（覆盖尚未被任何页面引用的暂存文件）；
  - 头像文件（`avatars/` 类别）不走引用授权（它不被页面引用），维持现行上传者授权口径不变；
  - 两条都不成立、对象不存在、或 key 形状不符 → 一律 404 `{"error":"File not found"}`，不泄露存在性。
- 成功：200 返回文件原始字节，`Content-Type` 为上传时类型、`Content-Length` 为文件大小，带 `ETag`（若有）与 `Cache-Control: private, max-age=3600`，与会话端点成功响应一致。
- 刷新：每次成功调用刷新令牌的 `lastUsedAt`。
- 限流：计入读接口现有令牌限流桶（`read` 3000 次 / 5 分钟，认证失败计入 `read_auth_fail` 20 次 / 5 分钟），不新开桶。

#### Markdown 派生规则（`content_md` / `markdown` / `contentMd` 三者同一口径）

派生方向只有一个：`content_json` → Markdown。**任何路径不得以 MD 反写正文**；MD 有损，只作导出/机读视图。

- 标题→`#` 级别对应；段落、粗/斜/删除线、行内代码、链接按 GFM 常规；有序列表保留起始序号，嵌套列表每层缩进 2 空格；任务列表→`- [ ]` / `- [x]`。
- 代码块→带语言标注的围栏（内容里有反引号时自动加长围栏）；引用块→`>`（信息面板在粘贴/导入时已降级为引用块）；分割线→`---`；硬换行→行尾两空格。
- 表格→GFM 管道表：合并单元格降级——内容只留锚点格、被覆盖格留空，行列按网格展开并补空；表头取原表头行，原表无表头则第一行升为表头位；单元格里的 `|` 转义为 `\|`。
- 图片→`![alt](地址)`：本站路径（`/api/files/...`）保持相对路径原样输出；已是绝对地址或 `data:` 原样保留；只有 `data-original-src` 的未转存占位图用它。
- 颜色/高亮→丢弃只留文字；下划线→降为纯文字；未知节点降级为它的文字内容。
- 派生**永不报错**：JSON 无法解析或不合当前 schema 时退回已消毒的纯文本（`content_text`）。
- `content_md` 不参与无改动保存的判等（判等只看正文：正文哈希 + `content_html` + `content_text` 三项；标题变化只原地改标题与索引，不计入版本增长）；历史版本不存 MD。

### 读写接口（读写令牌）

读写令牌可以调 `/api/write/*`，**也可以调 `/api/read/*`**（读中间件两种 kind 都认，范围取该令牌行自己的那一份；计入 `read` 桶）。会话 Cookie 在令牌接口上一律无效、令牌也登不上会话接口；`kind = read` 的令牌与导入令牌调写接口一律 401（kind + 表隔离，见「api_tokens」）。

写权限判定与站内完全一致：目标空间内令牌主人角色须满足 `editor` 及以上（站点管理员恒算空间 `admin`），且该空间在令牌范围内；不满足一律 404（与非成员同一口径，不泄露存在性）。写入复用站内唯一写路径：`created_by` / `updated_by` 记令牌主人、revision 留痕、派生列（HTML / 纯文本 / MD）由同一管线生成。

#### 令牌管理（均需会话 Cookie）

`GET/POST /api/me/tokens`、`PUT /api/me/tokens/:id/name`、`PUT /api/me/tokens/:id/spaces`、`DELETE /api/me/tokens/:id`，以及空间范围的语义与校验，见「接口令牌管理与空间范围」。**只有 `kind = write` 的令牌能调 `/api/write/*`**。

#### 写接口通用约定

- 鉴权：只认 `Authorization: Bearer <kind = write 的接口令牌>`。缺令牌、令牌无效、已吊销、用户被停用或未批准 → 401 `{"error":"Unauthorized"}`，响应 `Cache-Control: no-store`。**会话 Cookie、查询参数、`kind = read` 的令牌与导入令牌都不认**。
- 目标页面不存在、已软删、不在令牌范围内、或令牌主人没有该空间的 `editor` 及以上角色 → 一律 404 `{"error":"Page not found"}`（不泄露存在性）。
- 请求体与响应字段一律 snake_case（本文件 camelCase 通则的例外，见「一、通用约定」）。
- 正文**只收 TipTap JSON**（`content_json`，字符串或对象均可）：服务端渲染 HTML → 消毒 → 派生纯文本与 MD，入参规范化与体积上限沿用站内口径（400 `code:"INVALID_CONTENT_JSON"`、413 `code:"PAYLOAD_TOO_LARGE"`）。**本期不收 Markdown**——服务端没有 md→JSON 转换链，调用方自行转换。
- **Agent 画布写入规范（两步范式）与预览图生成回填**：
  - 外部调用方两步法写入：上传场景 JSON（`POST /api/write/files`）获得 `sceneKey`，在 `content_json` 中构造 `excalidraw` 节点并省略 `previewKey`；网页端在阅读态按标准规格即时渲染并向服务端回填预览图。兼容性：若带合法 `previewKey` 照常接收落库。
  - 校验规则：`excalidraw` 节点 `sceneKey` 必填且匹配 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$`；可选 `previewKey` 若存在须匹配 `^pages/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$`；非法均回 400 `code:"INVALID_CONTENT_JSON"`。详细操作指引见 [agent-guide.md](agent-guide.md)（实例端点：`GET /api/public/agent-guide`）。
- 限流沿用 `auth_counters`：失败按 IP（`write_auth_fail` 20 次 / 5 分钟，先拒后验），调用按用户（`write` 600 次 / 5 分钟）。超出 429 `{"error":"Too many requests","code":"RATE_LIMITED","retryAfter":秒}`。
- 每次成功调用刷新令牌的 `lastUsedAt`。

#### POST /api/write/spaces

创建新空间。

- **鉴权**：只认 `Authorization: Bearer <kind = write 的接口令牌>`，且**仅限不限范围**（`spaceIds` 为 `null`）的 write 令牌；受限令牌回 403 `{"error":"Forbidden"}`；`kind = read` 的令牌、导入令牌与会话 Cookie 一律 401。
- **请求体**：`{"name"?: "新空间名称", "title"?: "新空间名称", "slug"?: "custom-slug", "description"?: "可选空间描述"}`：
  - `title` 或 `name`：必填其一，trim 后 1–64 字符且不含控制字符，非法回 400 `code:"INVALID_SPACE_NAME"`；
  - `slug`：可选，1–48 位小写字母/数字/连字符（非法回 400 `code:"INVALID_SPACE_SLUG"`，冲突回 409 `code:"SPACE_SLUG_TAKEN"`）；省略时服务端自动派生并递增去重；
  - `description`：可选，最多 500 字符，超限回 400 `code:"INVALID_SPACE_DESCRIPTION"`。
- **空间归属与成员**：新空间 `created_by` 记令牌主人，令牌主人自动成为该空间管理员（`role: "admin"`），与会话建空间口径完全一致。实现复用同一核心例程。
- **响应**：201 `{"id": 2, "slug": "xin-kong-jian", "title": "新空间名称", "name": "新空间名称"}`。
- **限流**：计入原有 `write` 限流桶（600 次 / 5 分钟），认证失败计入 `write_auth_fail`（20 次 / 5 分钟）。

#### POST /api/write/pages

请求体 `{"space_id"?: 1, "parent_id"?: 2, "title": "…", "content_json": "…"}`：

- `space_id` 缺省落默认空间（默认空间不存在回 409 `code:"DEFAULT_SPACE_MISSING"`）；`parent_id` 缺省为根级，父页已软删回 409 `code:"PARENT_DELETED"`。
- 新页排同级末尾（`sort_order` = 现行最大值 + 1）。
- 201：`{"id": 1, "space_id": 1, "parent_id": null, "sort_order": 0, "title": "…", "version_no": 1, "updated_at": "…"}`。

#### PUT /api/write/pages/:id

请求体 `{"title"?: "…", "content_json"?: "…", "expected_version_no"?: 1, "expected_updated_at"?: "…"}`，`title` 与 `content_json` 至少给一个，否则 400。支持乐观锁（不匹配回 409 `code:"VERSION_CONFLICT"` 并带 `current_version_no`、`current_updated_at`）；纯改名同样写入版本记录并递增 `version_no`。响应是更新后的元信息（含最新 `version_no`）。

#### POST /api/write/pages/:id/append

请求体 `{"markdown"?: "…", "content_json"?: …, "expected_version_no"?: 1, "expected_updated_at"?: "…"}`，`markdown` 与 `content_json`（TipTap 块节点、节点数组或 `doc`）二选一；不触碰既有节点，含富节点页面亦可安全追加；响应是更新后的元信息（含最新 `version_no`）。

#### POST /api/write/pages/:id/move

请求体 `{"parent_id": 2 | null, "index": 0, "space_id"?: 1, "expected_version_no"?: 1, "expected_updated_at"?: "…"}`：`index` 是目标同级里的位置（0 起，同级稠密重排），语义与站内 move 完全一致；`space_id` 缺省为当前页所在空间，跨空间移动时源、目标空间都必须在范围内且有编辑权（无权限返回 404 不泄露存在性）。父页不存在或已软删回 409 `code:"PARENT_DELETED"`。成功回 `{"success": true, "id": 1, "space_id": 1, "parent_id": 2, "sort_order": 0, "updated_at": "…"}`。

#### DELETE /api/write/pages/:id

软删（进回收站、可恢复），与站内删除完全同一语义（子树处理一致）。成功回 `{"success":true}`；页面不存在或已软删 404。

#### POST /api/write/pages/batch-move 与 POST /api/write/pages/batch-delete

- `POST /api/write/pages/batch-move`：请求体 `{"items": [{"id", "parent_id", "index", "space_id"?}]}`（1–100 项），按顺序逐项移动，部分失败不回滚已成功项，返回 `{"results": [{"id", "ok", "space_id"?, "parent_id"?, "sort_order"?, "updated_at"?, "status"?, "error"?, "code"?}]}`。
- `POST /api/write/pages/batch-delete`：请求体 `{"ids": [1, 2]}`（1–100 项），按顺序逐项软删，部分失败不回滚已成功项，返回 `{"results": [{"id", "ok", "status"?, "error"?}]}`。

#### POST /api/write/pages/:id/versions/:version_no/restore

恢复页面到指定历史版本（始终追加一条新版本记录，不回滚 `version_no`；支持可选乐观锁 `expected_version_no` / `expected_updated_at`；对已软删除页面恢复版本时不自动取消软删）。响应含最新 `version_no`、`updated_at`、`url`、`deleted`。

#### POST /api/write/pages/:id/restore 与 DELETE /api/write/pages/:id/permanent

- `POST /api/write/pages/:id/restore`：恢复软删除页面及其整棵子树；原父页缺失或已删时自动恢复至原空间根级并返回 `restored_to_root: true`；未删页面回 `409 PAGE_NOT_DELETED`。
- `DELETE /api/write/pages/:id/permanent`：彻底删除已软删除页面及其子树（不可逆，连带清理版本与评论，返回 `deleted_count`）；未删页面回 `409 PAGE_NOT_DELETED`。

#### POST /api/write/pages/:id/duplicate

直接复制源页 TipTap JSON（不经 Markdown 中转，富节点完整保留，不复制 R2 对象与评论）。请求体可选 `{"include_subtree"?: false, "title"?: "原标题 副本", "space_id"?: 1, "parent_id"?: null, "index"?: 0}`；返回 201 及新根页元数据（`version_no: 1`）、`url`、`copied_count`。

#### POST /api/write/files

文件上传（写接口第五个端点，2026-11-12 追加正文图，2026-11-22 补全 Excalidraw 场景 JSON）。`multipart/form-data`，字段名 `file`，单文件。落 `pages/<uuid>.<ext>`（正文资产目录，与插件导入的 `imports/` 分开）：

- **正文图片**：支持 png/jpg/jpeg/gif/webp，按魔数校验、拒 svg 与伪装文件，单张默认 10MB，可在系统管理配置（1–100MB）。
- **Excalidraw 场景 JSON**：支持 `.json`，单文件 ≤2MB，由服务端预检并消毒，落 `pages/<uuid>.json`（`contentType: "application/json"`）。

响应形状：

```json
{
  "key": "pages/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.png",
  "url": "/api/files/pages/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.png",
  "contentType": "image/png",
  "size": 12345
}
```

或 Excalidraw 场景 JSON：

```json
{
  "key": "pages/1b3e5a7d-890f-4e3b-b21c-4f8a9e0d1c2b.json",
  "url": "/api/files/pages/1b3e5a7d-890f-4e3b-b21c-4f8a9e0d1c2b.json",
  "contentType": "application/json",
  "size": 6789
}
```

- 鉴权同其它写端点：只认 `kind = write` 的接口令牌；`kind = read` 的令牌、导入令牌、会话 Cookie 一律 401。
- **上传没有空间维度**：不受令牌空间范围限制（文件本身不属于任何空间）；把 `url` 或 `key` 引用进页面时仍走页面级范围与角色校验——范围外空间建页/改页照样 404。
- 调用计入现有 `write` 限流桶（600 次 / 5 分钟），不新开桶。
- 400 非支持类型 / 类型不符（缺 `file` 字段、非 multipart 同样 400）；413 `code:"FILE_TOO_LARGE"`（响应带 `limitBytes` 生效字节数）。
- 文件的读取：已登录的页面读者通过会话端点 `GET /api/files/:key` 正常渲染；外部接口令牌（`kind = read` 与 `kind = write` 均可）通过 `GET /api/read/files/:key` 读回文件字节（支持引用授权放行，或上传者本人读回未引用的文件；跨账号且无引用一律 404，不泄露存在性）。

#### POST /api/write/files/embeds

写接口的 embed 动画上传端点。`multipart/form-data`，字段名 `file`，单文件。

- 校验口径、存储与响应形状与 `POST /api/files/embeds` 完全一致：仅 `.html`、≤1MB、UUID key（`embeds/<uuid>.html`）、不做消毒。
- 鉴权只认 `kind = write` 令牌；`kind = read` 令牌、导入令牌、会话 Cookie 一律 401。
- 上传没有空间维度，不查令牌空间范围；持 write 令牌且对目标空间有 editor 角色的 agent 可上传拿 key，再在写页 `content_json` 中引用 `htmlEmbed` 节点一条龙写完。
- 计入现有 `write` 限流桶（600 次 / 5 分钟）。
- 文件的读取：已登录的页面读者通过会话端点 `GET /api/files/:key` 正常渲染；外部接口令牌（`kind = read` 与 `kind = write` 均可）通过 `GET /api/read/files/:key` 读回文件字节（支持引用授权放行，或上传者本人读回未引用的文件；跨账号且无引用一律 404，不泄露存在性）。

### 服务端消毒规则（content_html）

保存/回滚时执行：保留结构性标签与下列属性，其余一律剥除。

- 表格：`colspan` / `rowspan`（td/th）、`col` 的 `width` 或受限 `style`（仅 `width`/`min-width` 的 px/% 数值）、`table` 的受限 `style`（仅 `min-width: Npx`）、`colgroup`。
- 颜色：`span[data-text-color]`（文字颜色）、`mark[data-color]`（高亮）、`td[data-cell-bg]` / `th[data-cell-bg]`（单元格底色），值仅 `#rrggbb`（大小写都收，入库统一小写）。颜色**不走内联 `style`**：编辑器/粘贴/插件导入三条入口都落成同一套 data 载具，读态由编辑器扩展还原成内联样式；所以 `content_html` 里不会出现颜色相关的 CSS，非法色值只丢颜色、不动文字。
- 行内字号：`span[data-font-size]`，值仅限 7 档固定刻度（`12px`、`14px`、`16px`、`18px`、`20px`、`24px`、`32px`，入库统一小写）。字号**不走内联 `style`**：不收任意 CSS 数值或相对单位；带「默认」清除项（选择默认时不输出该属性）；非法值只剥除属性、不动文字；读态由编辑器扩展从 data 属性还原成内联样式。
- 代码：`pre[data-collapsed="true"|"false"]`（代码块折叠三态，见「POST /api/import/pages」；值不是这两个就只删该属性、代码正文照常保留）、`code[class="language-*"]`。
- 任务列表：`ul[data-type]`、`li[data-type][data-checked]`、`label`、只读 `input[type=checkbox][checked]`。
- 链接：`a[href]` 仅 http/https/mailto/相对路径。
- 图片：`img[src]` 仅本站 `/api/files/<uuid>.<ext>`（存量平铺）或 `/api/files/(pages|imports)/<uuid>.<ext>`（新前缀；`avatars/` 只服务资料页，不进正文），或 `data:image/(png|jpeg|gif|webp);base64,…`；其它 `src` 移入 `data-original-src` 并加 `data-confluence-img="true"`（「未转存」标记，读态由前端渲染占位并提供上传替换入口）。
- 画布（Excalidraw）：`img[data-type="excalidraw"]`，允许 `data-scene-key`（格式 `pages/<uuid>.json`，必填）、`data-preview-key`（格式 `pages/<uuid>.png`，可选）、`data-extracted-text`、`width`。在回填预览图前，缺 `src` 与 `data-preview-key` 的画布标签正常保留，由读态前端渲染或触发回填。
- Embed 内容块（TipTap `htmlEmbed`）：`<div data-type="html-embed" data-key="embeds/<uuid>.html" data-height="480" data-name="<filename>"></div>`，属性校验：`data-type` 仅 `html-embed`，`data-key` 必须匹配 `embeds/<uuid>.html`，`data-height` 可空/可选（未指定或空表示「自动贴合」，设置时仅 200–2000 的正整数固定高度），`data-name` 为原始文件名。
  - **仅页面正文，不进评论**：`sanitizeCommentHtml` 会整段剥除这些 embed data 属性。
- 一律剥除 `script`/`style`/`iframe`/`object`/`embed`/`form` 及所有 `on*` 事件属性、未列出的 class/attr。
- **评论正文（`comments.body_md`）**：服务端用 `marked` 渲染后再过同一份白名单，与正文只差 `img[src]` 一项——站内 `/api/files/…` 与 `https:` 外链原样保留，`http:` / `data:` / 非法地址删掉 `src`（评论区没有上传入口，不写 `data-original-src` 占位）。`<script>`、事件属性、`javascript:` 链接、白名单外标签一律剥除，与正文同口径。

## 四、前端对接要点

- **升级顺序**：每次部署时，由部署流水线在 Worker 部署完成后自动调用 `POST /api/setup` 执行增量迁移并严格校验账本；全新库在此步骤完成建表与默认空间播种。已初始化的库在自动升级时幂等跳过（全 `skipped`），不重复建表、不重复播种空间。旧版升级时账本改名承接与账本收敛在流水线单次 setup 内原子完成。系统管理页面及 setup 页不再提供手动升级入口；`setup_page_enabled` 开关与当前生效的 `tablePrefix` 在「系统管理 → 其他」中展示。
- 所有请求带 `credentials: "include"`；收到 401 时先 `POST /api/auth/refresh` 重试一次，仍 401 再跳登录。
- 401 有两个含义，客户端必须分开：会话中间件的 `Unauthorized` 才是会话过期（上面的刷新流程）；登录与两步验证端点的 401 表达「这次验证没通过」——`Invalid credentials`（账号密码错）、`Invalid verification code`（TOTP 输错）、`Invalid or expired 2FA session`（挑战过期/作废）、`Verification failed`（Passkey 验证未过）。后者不得提示「登录状态已失效」，否则用户会被引去重走整个登录。
- 登录两步：`requires2fa` 时用 `tempToken` 调 TOTP 或 passkey 验证端点；两步表单必须换 DOM 节点（前端单要求）。
- 受限会话（`needs2faSetup`）：只能进 2FA 设置，配置成功后受限标记自动清零，无需重新登录。
- 页面读态渲染 `contentHtml`；编辑态使用 `contentJson`。外链图片以 `data-original-src` + `data-confluence-img` 呈现「未转存」。文字颜色/高亮/单元格底色以及行内字号在 `contentHtml` 里是 data 载具（见「服务端消毒规则」），由读态扩展还原成内联样式，前端不要另外拼内联样式。
- 代码块折叠：`content_html` 里三态由 `pre[data-collapsed]` 承载（`"true"` / `"false"` / 无此属性），读态由编辑器扩展还原成节点属性 `collapsed`。无属性时的初始状态由前端按代码行数自动决定（>20 行折叠、≤20 行展开）——这是前端行为，服务端不参与、也不在 `content_html` 里预判。折叠只影响显示：MD 派生仍是围栏代码块、`collapsed` 丢弃，属已知降级。
- 上传：正文图（编辑器、粘贴、补抓）走 `POST /api/files`（落 `pages/`）；插件导入走 `POST /api/import/files`（落 `imports/`）；外部连接器走写接口的 `POST /api/write/files`（同样落 `pages/`，四键响应与导入口一致）；Profile 页头像走 `POST /api/me/avatar`，响应即最新 `Me`，不再「先上传拿 key、再 PUT /api/me/profile」。图片地址白名单（前后端同义）需同时接受平铺与 `pages|imports/` 前缀，否则新图会被判成「未转存」。
- 「系统管理 → 其他」页的最近一轮清理摘要取 `GET /api/admin/r2-cleanup` 的 `lastRun`，渲染一行（运行时间 + 计数）；手动清理走两步 UI：第一步 dry run 预览可清理数（`prunable`）与总大小（`prunableBytes`），第二步确认后实跑（`truncated: true` 时提示还有剩余）；`running` 非空时按钮禁用并显示「清理进行中」。按钮文案与确认细节见前端单。
- 「系统管理 → 其他」页的体积行：一行 `数据库体积 X · 图片体积 Y · 正文体积 Z · 页面 N`，体积一律用 `formatBytes` 渲染（不另写格式化）。`databaseSizeBytes` 为 `null` 时写「不可得」；`assetsSizeBytes` / `contentSizeBytes` 为 `null` 时**整项不渲染**（与 D1 同一降级思路，不显示 0 或估算数），空桶的真 0 照实显示 `0 B`；`*ObjectCount` 本期不显示。
- 设置页的两张卡：`API Token` 卡用 `GET/POST /api/me/tokens`、`PUT /api/me/tokens/:id/name`、`PUT /api/me/tokens/:id/spaces`、`DELETE /api/me/tokens/:id`（列表只回未吊销，创建 201 回明文一次、成功后面板一律重拉列表，不本地拼行）；「浏览器插件」卡用 `GET/POST /api/me/import-tokens` 与 `DELETE /api/me/import-tokens/:id`。
- 明暗模式（自动 / 亮色 / 暗色，mode）维持现状只存本地（客户端 localStorage 持久化），主题风格（Nova / 纸面 / 自然 / 墨纸 / Notion / 手绘，themeStyle）跟用户账号走（服务端 users.theme_style 持久化，GET /api/me 返回、PUT /api/me/theme 更新）。
- 注册后按 `emailVerificationRequired` 分流：`true` → 跳「验证邮箱」页（输入 6 位码调 `POST /api/auth/email/verify`，页面提供重发按钮调 `POST /api/auth/email/resend`）；`false`（首个管理员、管理员后台建号）→ 直接去登录。该字段缺失视为 `false`。
- 登录拿到 403 `EMAIL_NOT_VERIFIED` → 登录页给出「重新发送验证码」入口（`resend`，按钮按响应的 `cooldownSeconds` 倒计时），不要提示密码错误。403 `ACCOUNT_PENDING_APPROVAL` 是另一件事：等管理员批准。
- 管理员在后台改用户邮箱只作废该用户未用的验证码、**不回退** `email_verified`（改完仍可登录）；「自助改邮箱后重新验证」属后续小单，本契约不含。
- 站点 `emailConfigured:false` 时收起自助注册入口（普通注册会 503 `EMAIL_NOT_CONFIGURED`）；`emailConfigured:true` 才展示注册表单。
- 本契约不含：公开分享、多人实时协同、宏、Jira、通用附件、Markdown 存储与邮件通知渠道（SMTP 配置与验证码 plumbing 见「数据模型」与「管理」，邮箱验证码 2FA、找回密码与注册邮箱验证端点见「鉴权」）。

## 五、MCP 与 OAuth 2.1 契约（`schema_v16`）

### 5.1 新增表与迁移（`schema_v16`，不改既有表）

- `{prefix}oauth_clients`：`client_id`（主键）、`client_secret_hash`（可空）、`client_name`、`redirect_uris`（JSON 数组）、`grant_types`、`response_types`、`token_endpoint_auth_method`、`scope`、`created_at`。
- `{prefix}oauth_authorization_codes`：`code_hash`（主键，SHA-256）、`client_id`、`owner_user_id`、`identity_user_id`、`scope`、`redirect_uri`、`code_challenge`、`resource`、`expires_at`（5 分钟）、`used_at`、`created_at`。一次性消费，用后即删。
- `{prefix}oauth_tokens`：`id`、`token_hash`（唯一，SHA-256）、`kind`（`access` / `refresh`）、`family_id`、`client_id`、`owner_user_id`、`identity_user_id`、`scope`、`expires_at`（access 1 小时 / refresh 30 天）、`revoked_at`、`last_used_at`、`created_at`。与 `api_tokens` / `import_tokens` 物理隔离。
- `{prefix}oauth_mcp_audit`：`id`、`owner_user_id`、`identity_user_id`、`client_id`、`client_name`、`tool_name`、`page_id`、`revision_id`、`comment_id`、`created_at`。支撑版本历史与评论区 `viaClientName`（展示「操作身份 via 客户端名」）及安全审计。

### 5.2 端点清单

| 端点                                      | 方法       | 鉴权                         | 说明                                                                                                                                                               |
| ----------------------------------------- | ---------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/.well-known/oauth-protected-resource`   | GET        | 公开                         | RFC 9728 受保护资源元数据（`resource: "<origin>/mcp"`）                                                                                                            |
| `/.well-known/oauth-authorization-server` | GET        | 公开                         | RFC 8414 授权服务器元数据                                                                                                                                          |
| `/oauth/register`                         | POST       | 公开（同 IP 10 次/小时）     | RFC 7591 DCR；仅允许 `https` 及回环 `http`（`localhost`/`127.0.0.1`/`[::1]`），禁通配符/fragment/userinfo                                                          |
| `/oauth/authorize`                        | GET / POST | Ciki 会话 Cookie             | 强制 `response_type=code` 与 PKCE `S256`；防开放重定向；consent 页展示自报客户端名、只读/读写与身份选择，POST 走同源 + HMAC CSRF 校验                              |
| `/oauth/token`                            | POST       | Client + PKCE                | `authorization_code` 换令牌；`refresh_token` 轮换，检测重放立即吊销整个 `family_id`                                                                                |
| `/oauth/revoke`                           | POST       | Client                       | RFC 7009 吊销（吊销 refresh 连带吊销同家族 access）                                                                                                                |
| `/mcp`                                    | POST       | Bearer（OAuth access token） | Streamable HTTP JSON-RPC 2.0（`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`）；无状态；单家族 120 次/分钟；`GET /mcp` 返回 405 |
| `/api/me/mcp-grants`                      | GET        | Ciki 会话 Cookie             | 查询本人名下有效 MCP 授权（按家族聚合）                                                                                                                            |
| `/api/me/mcp-grants/:id`                  | DELETE     | Ciki 会话 Cookie             | 吊销本人名下单条 MCP 授权家族                                                                                                                                      |

- 既有响应增补可选字段：`GET /api/pages/:id/revisions` 增补 `editorName` 与 `viaClientName`；`GET /api/pages/:id/comments` 增补 `viaClientName`。
- 停用或删除 Agent / Owner 账号时，关联 MCP 令牌立即失效并在彻底删除时级联清理 `oauth_tokens` 与 `oauth_authorization_codes`。
