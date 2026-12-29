/**
 * 手动 `pnpm --filter worker run deploy` 护栏脚本：
 * 1. 校验 `web/dist/index.html` 存在且非空，防止部署出没有前端静态资源的 Worker；
 * 2. 校验生产部署必填环境变量（CLOUDFLARE_ACCOUNT_ID / D1_DATABASE_ID /
 *    D1_DATABASE_NAME / APP_VERSION）已设置且非占位符，防止裸跑悄悄改掉线上绑定或版本；
 * 3. 强制附带 `--no-provision`，杜绝意外自动新建 `ciki-local` 等测试资源。
 *
 * CI Deploy workflow 直接调用 `cf deploy`，不走本脚本。
 */
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { assertWebDist } from "./assert-web-dist.mjs"

const REQUIRED_DEPLOY_VARS = [
  "CLOUDFLARE_ACCOUNT_ID",
  "D1_DATABASE_ID",
  "D1_DATABASE_NAME",
  "APP_VERSION"
]

const isPlaceholder = (value) => {
  const v = value.trim()
  return /_PLACEHOLDER$/.test(v) || /^replace-with/i.test(v)
}

assertWebDist()

const missing = []
for (const name of REQUIRED_DEPLOY_VARS) {
  const raw = process.env[name]
  const value = typeof raw === "string" ? raw.trim() : ""
  if (value === "") {
    missing.push(`${name} 未设置`)
  } else if (isPlaceholder(value)) {
    missing.push(`${name} 仍是占位值`)
  }
}

if (missing.length > 0) {
  console.error("手动部署已中止：缺少必填环境变量（防止覆盖线上绑定或版本）：")
  for (const item of missing) {
    console.error(`  - ${item}`)
  }
  console.error(
    "请补齐上述环境变量（并建议通过 --secrets-file 传入密钥），或推送到 main 由 GitHub Actions 自动部署。"
  )
  process.exit(1)
}

const workerDir = fileURLToPath(new URL("../worker", import.meta.url))
const localCfBin = fileURLToPath(
  new URL(
    process.platform === "win32"
      ? "../worker/node_modules/.bin/cf.cmd"
      : "../worker/node_modules/.bin/cf",
    import.meta.url
  )
)
const extraArgs = process.argv.slice(2)
const forbiddenProvisionArg = extraArgs.find(
  (arg) => arg === "--provision" || arg.startsWith("--provision=")
)
if (forbiddenProvisionArg) {
  console.error(
    `手动部署已中止：禁止传入 ${forbiddenProvisionArg}（护栏强制启用 --no-provision，防止自动新建测试资源）。`
  )
  process.exit(1)
}

const cmd = existsSync(localCfBin) ? localCfBin : "cf"
const cfArgs = ["deploy", ...extraArgs, "--no-provision"]

const result = spawnSync(cmd, cfArgs, {
  cwd: workerDir,
  stdio: "inherit",
  env: process.env
})

if (result.error) {
  console.error(`执行 cf deploy 失败：${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
