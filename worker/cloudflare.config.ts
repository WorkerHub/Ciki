import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { bindings, defineConfig } from "cf/config"
import {
  DEFAULT_TABLE_PREFIX,
  NO_PREFIX_KEYWORD,
  resolveForCi
} from "../scripts/resolve-table-prefix.mjs"

/**
 * Worker 共享运行时兼容性常量：同时被 `vitest.workers.config.ts` 复用，
 * 保证 workerd 集成测试与线上运行同一份 compatibilityDate / compatibilityFlags。
 */
export const WORKER_COMPATIBILITY_DATE = "2026-05-01"
export const WORKER_COMPATIBILITY_FLAGS = ["nodejs_compat"]

const DEV_VARS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".dev.vars"
)

function envOrUndefined(name: string): string | undefined {
  const raw = process.env[name]?.trim()
  if (!raw || /_PLACEHOLDER$/.test(raw) || /^replace-with/i.test(raw)) {
    return undefined
  }
  return raw
}

/**
 * 解析 `.dev.vars` 中指定键的值（仅用于 `mode === "development"`）。
 * 返回 `undefined` 表示文件不存在或未声明该键；返回 `""` 表示显式置空（如 `TABLE_PREFIX=`）。
 */
export function readDevVarsValue(
  filePath: string,
  targetKey: string
): string | undefined {
  if (!existsSync(filePath)) return undefined
  const content = readFileSync(filePath, "utf8")
  let found: string | undefined
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line
    const eqIndex = stripped.indexOf("=")
    if (eqIndex <= 0) continue
    const key = stripped.slice(0, eqIndex).trim()
    if (key !== targetKey) continue
    let value = stripped.slice(eqIndex + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    } else {
      // 未加引号时剥除行内 `# ...` 注释（前面须有空白）
      const commentIdx = value.search(/\s+#/)
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim()
      }
    }
    found = value
  }
  return found
}

/**
 * 解析 Worker 运行期 `TABLE_PREFIX`：
 * - `mode === "development"`：优先级 `process.env.TABLE_PREFIX` > `worker/.dev.vars` > 默认 `"ciki"`；
 *   本地显式写空值（`TABLE_PREFIX=`）表示无前缀 `""`（与 `.dev.vars.example` 契约一致）。
 * - 其他模式（含 `production`）：只认 `process.env.TABLE_PREFIX`，绝不读本地 `.dev.vars`，
 *   走 CI 三态规则（未设/空 → `"ciki"`，`none` → `""`）。
 */
export function resolveTablePrefix(
  mode: string | undefined,
  devVarsPath = DEV_VARS_PATH
): string {
  if (mode !== "development") {
    return resolveForCi(process.env.TABLE_PREFIX)
  }
  if (process.env.TABLE_PREFIX !== undefined) {
    const fromEnv = process.env.TABLE_PREFIX.trim()
    return fromEnv === "" || fromEnv === NO_PREFIX_KEYWORD ? "" : fromEnv
  }
  const fromDevVars = readDevVarsValue(devVarsPath, "TABLE_PREFIX")
  if (fromDevVars !== undefined) {
    return fromDevVars.trim()
  }
  return DEFAULT_TABLE_PREFIX
}

const OPTIONAL_DEV_SECRET_KEYS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "D1_DATABASE_ID",
  "WAKER_SIGNING_KEY"
] as const

function hasDevSecret(key: string, devVarsPath: string): boolean {
  if (process.env[key]?.trim()) return true
  const fromDevVars = readDevVarsValue(devVarsPath, key)
  return fromDevVars !== undefined && fromDevVars.trim() !== ""
}

/**
 * 解析运行时 secret 声明（`@cloudflare/config` 会把 `bindings.secret()` 编译为
 * `secrets.required`）：
 * - `production`：仅声明 5 项必填密钥（与 `scripts/materialize-secrets.mjs` 的
 *   `SECRET_KEYS` 严格一致）。`WAKER_SIGNING_KEY` 为可选项，绝不写进 `secrets.required`，
 *   否则真实 `cf deploy`（非 `--dry-run`）在未配置该键的仓库上会因缺必填密钥 / 10057
 *   直接报错中止；配置了该键时 `--secrets-file` 仍会照常上传全部键。
 * - `development`：必选 `ENCRYPTION_KEY`、`SETUP_SECRET`；其余 4 项本地可选密钥仅在
 *   `process.env` 或 `worker/.dev.vars` 中存在非空值时声明，避免常规本地开发出现误报警告，
 *   同时按需向 `cf dev` 暴露对应密钥。
 */
export function resolveSecretBindings(
  mode: string | undefined,
  devVarsPath = DEV_VARS_PATH
) {
  if (mode !== "development") {
    return {
      ENCRYPTION_KEY: bindings.secret(),
      SETUP_SECRET: bindings.secret(),
      CLOUDFLARE_API_TOKEN: bindings.secret(),
      CLOUDFLARE_ACCOUNT_ID: bindings.secret(),
      D1_DATABASE_ID: bindings.secret()
    }
  }
  const secretBindings: Record<string, ReturnType<typeof bindings.secret>> = {
    ENCRYPTION_KEY: bindings.secret(),
    SETUP_SECRET: bindings.secret()
  }
  for (const key of OPTIONAL_DEV_SECRET_KEYS) {
    if (hasDevSecret(key, devVarsPath)) {
      secretBindings[key] = bindings.secret()
    }
  }
  return secretBindings
}

export default defineConfig(({ mode }) => {
  const accountId = envOrUndefined("CLOUDFLARE_ACCOUNT_ID")
  const d1DatabaseId = envOrUndefined("D1_DATABASE_ID")
  const d1DatabaseName = envOrUndefined("D1_DATABASE_NAME") ?? "ciki-local"
  const appVersion = envOrUndefined("APP_VERSION")
  const tablePrefix = resolveTablePrefix(mode)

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
        // TABLE_PREFIX：development 支持 .dev.vars；production 只认 CI 环境变量。
        TABLE_PREFIX: bindings.text(tablePrefix),
        // 部署期由 APP_VERSION 环境变量注入，供 /api/public 回显构建版本。
        APP_VERSION: appVersion ? bindings.text(appVersion) : undefined,
        // 运行时密钥声明：按模式区分必填与可选，兼顾 cf dev 与生产 cf deploy。
        ...resolveSecretBindings(mode)
      }
    }
  }
})
