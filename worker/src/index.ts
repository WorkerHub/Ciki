import { Hono } from "hono"
import { DEFAULT_SITE_NAME } from "./core/identity"
import { runAllBucketCleanups } from "./core/r2-cleanup"
import { isEncryptionKeyUsable } from "./core/secret-box"
import { wakerGateState } from "./core/waker-gate"
import { pruneExpiredPageChanges } from "./db/queries/page-changes"
import { getSetting } from "./db/queries/settings"
import { buildOpenApiSpec } from "./docs/openapi"
import { buildWebAppManifest } from "./lib/manifest"
import { getTablePrefix, isValidTablePrefix } from "./lib/table-prefix"
import { authMiddleware } from "./middleware/auth"
import {
  commentAuthMiddleware,
  isCommentWriteRoute
} from "./middleware/comment-auth"
import { adminRoutes } from "./routes/admin"
import { authRoutes } from "./routes/auth"
import { auth2faRoutes } from "./routes/auth-2fa"
import { commentRoutes } from "./routes/comments"
import { fileRoutes } from "./routes/files"
import { importRoutes } from "./routes/import"
import { mcpRoutes } from "./routes/mcp"
import { meRoutes } from "./routes/me"
import { notificationRoutes } from "./routes/notifications"
import { oauthRoutes, wellKnownRoutes } from "./routes/oauth"
import { pageRoutes } from "./routes/pages"
import { publicRoutes, UNKNOWN_VERSION } from "./routes/public"
import { readRoutes } from "./routes/read"
import { searchRoutes } from "./routes/search"
import { setupRoutes } from "./routes/setup"
import { spaceRoutes } from "./routes/spaces"
import { userRoutes } from "./routes/users"
import { wakerRoutes } from "./routes/waker"
import { writeRoutes } from "./routes/write"
import type { Env, HonoEnv } from "./types"
import { CALLBACK_MOUNT_PATH } from "./waker"

export const app = new Hono<HonoEnv>()

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

function isTokenOrSetupPath(path: string): boolean {
  return (
    path === "/api/setup" ||
    path.startsWith("/api/setup/") ||
    path === "/api/import" ||
    path.startsWith("/api/import/") ||
    path === "/api/read" ||
    path.startsWith("/api/read/") ||
    path === "/api/write" ||
    path.startsWith("/api/write/")
  )
}

// 全站响应安全头：补齐防 MIME 嗅探、Referrer 泄漏和点击劫持默认头。
// embed 路由需在同源 iframe 中加载，使用 SAMEORIGIN；若响应自带 frame-ancestors 则跳过 X-Frame-Options。
app.use("*", async (c, next) => {
  await next()
  const path = new URL(c.req.url).pathname
  const existingCsp = c.res.headers.get("content-security-policy") ?? ""
  const hasFrameAncestors = existingCsp
    .toLowerCase()
    .includes("frame-ancestors")
  const updates: Array<[string, string]> = []
  if (!c.res.headers.has("x-content-type-options")) {
    updates.push(["X-Content-Type-Options", "nosniff"])
  }
  if (!c.res.headers.has("referrer-policy")) {
    updates.push(["Referrer-Policy", "strict-origin-when-cross-origin"])
  }
  if (!c.res.headers.has("x-frame-options") && !hasFrameAncestors) {
    updates.push([
      "X-Frame-Options",
      path.startsWith("/api/files/embeds/") ? "SAMEORIGIN" : "DENY"
    ])
  }
  if (updates.length > 0) {
    try {
      for (const [k, v] of updates) {
        c.res.headers.set(k, v)
      }
    } catch {
      const headers = new Headers(c.res.headers)
      for (const [k, v] of updates) {
        headers.set(k, v)
      }
      c.res = new Response(c.res.body, {
        status: c.res.status,
        statusText: c.res.statusText,
        headers
      })
    }
  }
})

// 前缀是拼进 SQL 标识符的配置，非法即全站 fail closed：宁可 500，也不拿畸形
// 前缀建表/查表。日志只说明原因，不回显配置值。
app.use("*", async (c, next) => {
  const prefix = getTablePrefix(c.env)
  if (!isValidTablePrefix(prefix)) {
    console.error(
      "TABLE_PREFIX 配置非法：空值表示无前缀；非空时须以字母或下划线开头，其后只允许字母、数字、下划线"
    )
    return c.json({ error: "Invalid TABLE_PREFIX configuration" }, 500)
  }
  await next()
})

// 加密钥 fail closed：TOTP 密钥与 OAuth CSRF 签名靠它，缺/非法时不放行 API / OAuth / MCP。
const requireEncryptionKey = async (
  c: { env: Env; json: (body: unknown, status: 500) => Response },
  next: () => Promise<void>
) => {
  if (!isEncryptionKeyUsable(c.env.ENCRYPTION_KEY)) {
    console.error("ENCRYPTION_KEY 缺失、仍是占位值，或不是 32 字节 base64/hex")
    return c.json({ error: "Server misconfigured" }, 500)
  }
  await next()
}
app.use("/api/*", requireEncryptionKey)
app.use("/oauth/*", requireEncryptionKey)
app.use("/mcp", requireEncryptionKey)

// CSRF 纵深校验：浏览器向非 Bearer 的 /api/* 写操作发出请求时，
// 若携带 Origin 或 Sec-Fetch-Site 头，则必须为同源（SameSite=Strict 之上的二次防线）。
app.use("/api/*", async (c, next) => {
  if (MUTATION_METHODS.has(c.req.method.toUpperCase())) {
    const url = new URL(c.req.url)
    if (
      !isTokenOrSetupPath(url.pathname) &&
      c.req.header("authorization") === undefined
    ) {
      const origin = c.req.header("origin")
      if (origin && origin !== url.origin) {
        return c.json(
          { error: "Cross-origin request rejected", code: "CSRF_REJECTED" },
          403
        )
      }
      const fetchSite = c.req.header("sec-fetch-site")
      if (fetchSite) {
        const normalized = fetchSite.trim().toLowerCase()
        if (normalized !== "same-origin" && normalized !== "none") {
          return c.json(
            { error: "Cross-origin request rejected", code: "CSRF_REJECTED" },
            403
          )
        }
      }
    }
  }
  await next()
})

// 未登录/敏感响应一律 no-store；files 路由自带缓存头时保留它自己的。
app.use("/api/*", async (c, next) => {
  await next()
  if (!c.res.headers.has("cache-control")) {
    c.res.headers.set("cache-control", "no-store")
  }
})

// 公开路径之外，全部要会话。
const PUBLIC_ROUTES: Array<[string, string]> = [
  ["GET", "/api/health"],
  ["GET", "/api/public"],
  ["GET", "/api/openapi.json"],
  ["GET", "/api/auth/config"],
  ["POST", "/api/auth/register"],
  ["POST", "/api/auth/login"],
  ["POST", "/api/auth/logout"],
  ["POST", "/api/auth/refresh"],
  // 邮箱找回密码三步：未登录也要能用（只认邮箱 + 验证码 / 一次性 resetToken）。
  ["POST", "/api/auth/password/forgot"],
  ["POST", "/api/auth/password/verify"],
  ["POST", "/api/auth/password/reset"],
  // 注册邮箱验证两个端点：未验证不能登录，所以必须免会话可用。
  ["POST", "/api/auth/email/verify"],
  ["POST", "/api/auth/email/resend"],
  ["POST", "/api/auth/2fa/verify"],
  ["POST", "/api/auth/2fa/passkey/authenticate/options"],
  ["POST", "/api/auth/2fa/passkey/authenticate/verify"],
  // 登录第二步选了邮箱验证码时发码：只认有效的 2fa_login 挑战（tempToken）。
  ["POST", "/api/auth/2fa/email-otp/send-login"],
  // 无密码 passkey 登录两个端点：未登录拉起凭证选择与校验。
  ["POST", "/api/auth/passkey/login/options"],
  ["POST", "/api/auth/passkey/login/verify"]
]

function isPublicRoute(method: string, path: string): boolean {
  // setup 整段公开：state 是公开状态端点，POST 只认请求头密钥，
  // 其余方法由 setup 路由自己回 405 JSON（不能掉进会话 401）。
  if (path === "/api/setup" || path.startsWith("/api/setup/")) return true
  // 导入接口用个人令牌（Bearer）自证，不接受会话 Cookie：整段交给 import 路由
  // 的中间件校验，不能掉进会话 401。
  if (path === "/api/import" || path.startsWith("/api/import/")) return true
  // 只读接口同理，但认的是只读令牌（另一张表，另一套令牌）：会话 Cookie 在这里无效，
  // 导入令牌也进不来（见 middleware/read-token.ts 的双向隔离说明）。
  if (path === "/api/read" || path.startsWith("/api/read/")) return true
  // 写接口只认读写令牌（第三张表）：会话 Cookie 与另两种令牌都在它的中间件里被拒。
  if (path === "/api/write" || path.startsWith("/api/write/")) return true
  if (path === "/api/public" || path.startsWith("/api/public/")) return true
  if (method === "GET" && path === "/api/openapi.json") return true
  return PUBLIC_ROUTES.some(([m, p]) => m === method && p === path)
}

app.use("/api/*", async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (isPublicRoute(c.req.method, path)) {
    await next()
    return
  }
  if (isCommentWriteRoute(c.req.method, path)) {
    return commentAuthMiddleware(c, next)
  }
  return authMiddleware(c, next)
})

app.route("/api/auth/2fa", auth2faRoutes)
app.route("/api/auth", authRoutes)
app.route("/api/me", meRoutes)
app.route("/api/admin", adminRoutes)
app.route("/api/public", publicRoutes)
app.route("/api/setup", setupRoutes)
app.route("/api/pages", pageRoutes)
// 评论挂在页面维度下（`/api/pages/:id/comments…`）：四个写端点（发表/预览/编辑/删除）
// 经 isCommentWriteRoute 走 commentAuthMiddleware 实现 Session + write 令牌并行鉴权；
// 列表等只读端点继续走 authMiddleware 会话拦截。
app.route("/api/pages", commentRoutes)
app.route("/api/notifications", notificationRoutes)
app.route("/api/spaces", spaceRoutes)
app.route("/api/search", searchRoutes)
app.route("/api/files", fileRoutes)
app.route("/api/import", importRoutes)
app.route("/api/read", readRoutes)
app.route("/api/write", writeRoutes)
app.route("/api/users", userRoutes)

// 存活探针。生效前缀不在这里暴露——它只经 setup / 管理面的接口回显。
app.get("/api/health", (c) => c.json({ status: "ok" }))

app.get("/api/openapi.json", (c) => {
  c.header("Cache-Control", "public, max-age=60")
  const version = (c.env.APP_VERSION ?? "").trim() || UNKNOWN_VERSION
  return c.json(buildOpenApiSpec(version))
})

// 未命中的 API 一律 JSON 404：不能落到下面的 SPA 回落，否则调用方会把
// "接口不存在"当成 200 的 HTML 页面。
app.all("/api/*", (c) => c.json({ error: "Not found" }, 404))

// waker 回调入口（规格 §3）：必须在 SPA 回落之前挂上，否则 `/_waker/execute`
// 会被回落成 200 的 index.html，平台会把“没跑”当成功。验签与幂等全在 SDK 里。
app.route(CALLBACK_MOUNT_PATH, wakerRoutes())

// MCP + OAuth 2.1 入口（规格 §3）：必须在 SPA 回落之前挂载，避免被回落成 index.html。
app.route("/.well-known", wellKnownRoutes)
app.route("/oauth", oauthRoutes)
app.route("/mcp", mcpRoutes)

// PWA 安装清单（规格对齐模板）：由 Worker 动态生成（站点名取 DB 设置 site_name，fallback DEFAULT_SITE_NAME）。
// 必须在 SPA 回落 app.get("*") 之前注册；缓存口径与 /api/public 对齐。
app.get("/manifest.webmanifest", async (c) => {
  const prefix = getTablePrefix(c.env)
  const siteName =
    (await getSetting(c.env.DB, prefix, "site_name").catch(() => null)) ??
    DEFAULT_SITE_NAME
  return c.newResponse(JSON.stringify(buildWebAppManifest(siteName)), 200, {
    "Content-Type": "application/manifest+json",
    "Cache-Control": "public, max-age=60"
  })
})

// SPA 回落：静态资源命中就直接返回，未命中（客户端路由）返回 index.html。
app.get("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw)
  if (res.status !== 404) return res
  return c.env.ASSETS.fetch(new Request(new URL("/", c.req.url), c.req.raw))
})

app.onError((err, c) => {
  console.error(
    "Unhandled error:",
    err instanceof Error ? err.message : String(err)
  )
  if (err instanceof SyntaxError) {
    return c.json({ error: "Invalid request body" }, 400)
  }
  return c.json({ error: "Internal server error" }, 500)
})

export default {
  fetch: app.fetch,
  /**
   * 内置 Cron Trigger（规格 §3）：`worker/cloudflare.config.ts` 里的 `triggers.scheduled` 只认 UTC，
   * 每月跑一次，一次跑「图片 + 内容」两套清理。判定只有一个来源
   * （`wakerGateState()`）：已配置 → waker 接管；显式关闭（`false`）→ 自动清理
   * 整体停掉、**不**回落 Cron。两种让路都不跑也不写日志行（下一轮仍由日志表兜底），
   * 文案分开写，免得关闭态被误读成「waker 接管」或故障。
   */
  async scheduled(
    _event: ScheduledController,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    const state = wakerGateState(env)
    if (state === "configured") {
      console.info(
        "scheduled: WAKER_SIGNING_KEY 已配置，waker 接管，Cron 入口跳过本轮 R2 清理"
      )
      return
    }
    if (state === "disabled") {
      console.info(
        "scheduled: WAKER_SIGNING_KEY=false 显式关闭自动清理，Cron 入口跳过本轮 R2 清理（管理员手动清理不受影响）"
      )
      return
    }
    try {
      const prefix = getTablePrefix(env)
      const prunedChanges = await pruneExpiredPageChanges(env.DB, prefix).catch(
        (err) => {
          console.error(
            "scheduled page_changes prune failed:",
            err instanceof Error ? err.message : String(err)
          )
          return 0
        }
      )
      if (prunedChanges > 0) {
        console.info("scheduled page_changes pruned:", prunedChanges)
      }
      // 图片与内容两套清理在同一次触发里依次跑；某一类被别的入口占着锁只跳过那一类。
      const outcomes = await runAllBucketCleanups(env, {
        trigger: "cron",
        dryRun: false,
        rerunGuard: "enforce"
      })
      console.info("scheduled r2 cleanup runs:", outcomes)
    } catch (err) {
      console.error(
        "scheduled r2 cleanup failed:",
        err instanceof Error ? err.message : String(err)
      )
    }
  }
} satisfies ExportedHandler<Env>
