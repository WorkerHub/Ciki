import { bindings, defineConfig } from "cf/config"
import { resolveForCi } from "../scripts/resolve-table-prefix.mjs"

/**
 * Worker 共享运行时兼容性常量：同时被 `vitest.workers.config.ts` 复用，
 * 保证 workerd 集成测试与线上运行同一份 compatibilityDate / compatibilityFlags。
 */
export const WORKER_COMPATIBILITY_DATE = "2026-05-01"
export const WORKER_COMPATIBILITY_FLAGS = ["nodejs_compat"]

function envOrUndefined(name: string): string | undefined {
  const raw = process.env[name]?.trim()
  if (!raw || /_PLACEHOLDER$/.test(raw) || /^replace-with/i.test(raw)) {
    return undefined
  }
  return raw
}

export default defineConfig(() => {
  const accountId = envOrUndefined("CLOUDFLARE_ACCOUNT_ID")
  const d1DatabaseId = envOrUndefined("D1_DATABASE_ID")
  const d1DatabaseName = envOrUndefined("D1_DATABASE_NAME") ?? "ciki-local"
  const appVersion = envOrUndefined("APP_VERSION")
  const tablePrefix = resolveForCi(process.env.TABLE_PREFIX)

  return {
    ...(accountId ? { accountId } : {}),
    worker: {
      name: "ciki",
      entrypoint: "./src/index.ts",
      compatibilityDate: WORKER_COMPATIBILITY_DATE,
      compatibilityFlags: WORKER_COMPATIBILITY_FLAGS,
      // 月度 R2 孤儿清理默认只走 waker；如需恢复内置 Cron，在 triggers 中加入
      // triggers.scheduled({ schedule: "0 1 1 * *" })。
      triggers: [],
      env: {
        // 前端构建产物由 worker/vite.config.ts 的 publicDir ("../web/dist") 打包入静态资源，
        // 绑定名固定 ASSETS，与 src/index.ts 的 SPA 回落对齐。
        ASSETS: bindings.assets(),
        // 共享 D1：部署期通过组织级 Secret/Variable（D1_DATABASE_ID / D1_DATABASE_NAME）注入，
        // 真实值绝不进仓库。
        DB: bindings.d1({
          name: d1DatabaseName,
          ...(d1DatabaseId ? { id: d1DatabaseId } : {})
        }),
        // 图片桶（规格 §2.4）与正文内容桶各自独立清理（kind = images / content）。
        R2: bindings.r2({ name: "ciki-assets" }),
        CONTENT: bindings.r2({ name: "ciki-content" }),
        // TABLE_PREFIX 三态由 scripts/resolve-table-prefix.mjs 统一解析（空 → "ciki"，none → ""）。
        TABLE_PREFIX: bindings.text(tablePrefix),
        // 部署期由 APP_VERSION 环境变量注入，供 /api/public 回显构建版本。
        APP_VERSION: appVersion ? bindings.text(appVersion) : undefined
      }
    }
  }
})
