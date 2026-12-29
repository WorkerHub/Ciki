/**
 * 部署前置脚本的端到端测试：在临时目录里复制真实脚本再跑，不碰仓库里的文件。
 * 覆盖"缺键 / 空值 / 模板值 / 非法前缀一律中止且不留半成品"、secrets.json 的 0600、
 * "日志不含任何值"、可选 WAKER_SIGNING_KEY 与 D1_READ_API_TOKEN 替换，以及
 * `worker/cloudflare.config.ts` 的环境变量解析。
 */
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const scriptName = "materialize-secrets.mjs"
const resolverName = "resolve-table-prefix.mjs"

const VALID_ENV = {
  ENCRYPTION_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
  SETUP_SECRET: "unit-test-setup",
  CLOUDFLARE_API_TOKEN: "unit-test-api-token",
  CLOUDFLARE_ACCOUNT_ID: "acct-unit-test",
  D1_DATABASE_ID: "dbid-unit-test",
  D1_DATABASE_NAME: "workerhub"
}

/** 建一个"仓库副本"：scripts/ 下两个真实脚本。 */
function makeSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "ciki-materialize-"))
  mkdirSync(path.join(dir, "scripts"))
  copyFileSync(
    path.join(repoRoot, "scripts", resolverName),
    path.join(dir, "scripts", resolverName)
  )
  copyFileSync(
    path.join(repoRoot, "scripts", scriptName),
    path.join(dir, "scripts", scriptName)
  )
  return dir
}

type RunResult = {
  status: number | null
  stdout: string
  stderr: string
  secretsPath: string
}

/** 跑一次脚本，返回退出码、输出与 secrets.json 位置。 */
function runScript(
  dir: string,
  env: Record<string, string | undefined>
): RunResult {
  const runnerTemp = mkdtempSync(path.join(tmpdir(), "ciki-runner-temp-"))
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "" }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) childEnv[key] = value
  }
  childEnv.RUNNER_TEMP = runnerTemp

  const res = spawnSync(
    process.execPath,
    [path.join(dir, "scripts", scriptName)],
    { env: childEnv, encoding: "utf8" }
  )

  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    secretsPath: path.join(runnerTemp, "secrets.json")
  }
}

function exists(filePath: string): boolean {
  try {
    statSync(filePath)
    return true
  } catch {
    return false
  }
}

describe("materialize-secrets：三态校验与落盘", () => {
  it("未设置 TABLE_PREFIX → 解析为 ciki，secrets.json 为 0600 且含运行时五项", () => {
    const dir = makeSandbox()
    const res = runScript(dir, VALID_ENV)

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('TABLE_PREFIX="ciki"')
    expect(exists(res.secretsPath)).toBe(true)
    expect(statSync(res.secretsPath).mode & 0o777).toBe(0o600)
    // 加密钥/setup 令牌 + D1 REST API 取体积要用的令牌与账号/库 ID。
    expect(
      Object.keys(JSON.parse(readFileSync(res.secretsPath, "utf8")))
    ).toEqual([
      "ENCRYPTION_KEY",
      "SETUP_SECRET",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "D1_DATABASE_ID"
    ])
  })

  it("TABLE_PREFIX 为空串 → 解析为 ciki（与未设置等价）", () => {
    const res = runScript(makeSandbox(), { ...VALID_ENV, TABLE_PREFIX: "" })

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('TABLE_PREFIX="ciki"')
  })

  it("TABLE_PREFIX=none → 解析为空串（无前缀）", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      TABLE_PREFIX: "none"
    })

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('TABLE_PREFIX=""')
  })

  it("自定义前缀原样通过校验", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      TABLE_PREFIX: "wiki"
    })

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('TABLE_PREFIX="wiki"')
  })

  it("日志只含键名与非机密前缀，不含任何配置值", () => {
    const res = runScript(makeSandbox(), { ...VALID_ENV, TABLE_PREFIX: "wiki" })
    const output = res.stdout + res.stderr

    expect(res.status).toBe(0)
    expect(output).toContain(
      "ENCRYPTION_KEY, SETUP_SECRET, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID"
    )
    expect(output).toContain('TABLE_PREFIX="wiki"')
    for (const value of [
      VALID_ENV.ENCRYPTION_KEY,
      VALID_ENV.SETUP_SECRET,
      VALID_ENV.CLOUDFLARE_API_TOKEN,
      VALID_ENV.CLOUDFLARE_ACCOUNT_ID,
      VALID_ENV.D1_DATABASE_ID,
      VALID_ENV.D1_DATABASE_NAME
    ]) {
      expect(output).not.toContain(value)
    }
  })
})

describe("materialize-secrets：不合格配置一律中止且不留半成品", () => {
  it("缺 ENCRYPTION_KEY → 退出 1、点名、不生成 secrets.json", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      ENCRYPTION_KEY: undefined
    })

    expect(res.status).toBe(1)
    expect(res.stderr).toContain("ENCRYPTION_KEY")
    expect(exists(res.secretsPath)).toBe(false)
  })

  it("空值视为未配置", () => {
    const res = runScript(makeSandbox(), { ...VALID_ENV, SETUP_SECRET: "" })

    expect(res.status).toBe(1)
    expect(res.stderr).toContain("SETUP_SECRET")
    expect(exists(res.secretsPath)).toBe(false)
  })

  it("缺 CLOUDFLARE_API_TOKEN → 点名该键（R2 与 deploy 都依赖它）", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      CLOUDFLARE_API_TOKEN: undefined
    })

    expect(res.status).toBe(1)
    expect(res.stderr).toContain("CLOUDFLARE_API_TOKEN")
    expect(exists(res.secretsPath)).toBe(false)
  })

  it("模板值（*_PLACEHOLDER / replace-with-*）按未填写处理", () => {
    for (const template of [
      "ENCRYPTION_KEY_PLACEHOLDER",
      "replace-with-a-long-random-string",
      "replace-with-a-long-random-setup-token"
    ]) {
      const res = runScript(makeSandbox(), {
        ...VALID_ENV,
        ENCRYPTION_KEY: template
      })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain("ENCRYPTION_KEY")
      expect(exists(res.secretsPath)).toBe(false)
    }
  })

  it("ENCRYPTION_KEY 不是 32 字节 → 退出 1、点名、不生成 secrets.json", () => {
    for (const bad of ["dG9vLXNob3J0", `${"a".repeat(64)}b`]) {
      const res = runScript(makeSandbox(), {
        ...VALID_ENV,
        ENCRYPTION_KEY: bad
      })

      expect(res.status).toBe(1)
      expect(res.stderr).toContain("ENCRYPTION_KEY")
      expect(exists(res.secretsPath)).toBe(false)
    }
  })

  it("非法前缀（2026 / ci-ki）→ 退出 1、不生成 secrets.json", () => {
    for (const badPrefix of ["2026", "ci-ki"]) {
      const dir = makeSandbox()
      const res = runScript(dir, {
        ...VALID_ENV,
        TABLE_PREFIX: badPrefix
      })

      expect(res.status).toBe(1)
      expect(exists(res.secretsPath)).toBe(false)
    }
  })
})

describe("materialize-secrets：可选的 WAKER_SIGNING_KEY 与 D1_READ_API_TOKEN", () => {
  const secretKeys = (secretsPath: string): string[] =>
    Object.keys(JSON.parse(readFileSync(secretsPath, "utf8")))

  it("未配置 → 不写进 secrets.json，部署照常成功", () => {
    const res = runScript(makeSandbox(), VALID_ENV)

    expect(res.status).toBe(0)
    expect(secretKeys(res.secretsPath)).toEqual([
      "ENCRYPTION_KEY",
      "SETUP_SECRET",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "D1_DATABASE_ID"
    ])
    expect(res.stdout).toContain("WAKER_SIGNING_KEY: 未配置")
  })

  it("已配置 → 注入 secrets.json 且日志绝不打印值", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      WAKER_SIGNING_KEY: "{{SECRET_hhdqv3qo}}"
    })

    expect(res.status).toBe(0)
    const secrets = JSON.parse(readFileSync(res.secretsPath, "utf8")) as Record<
      string,
      string
    >
    expect(secrets.WAKER_SIGNING_KEY).toBe("{{SECRET_hhdqv3qo}}")
    expect(res.stdout).toContain("WAKER_SIGNING_KEY: 已配置")
    expect(res.stdout + res.stderr).not.toContain("{{SECRET_hhdqv3qo}}")
  })

  it("占位值一律按未配置处理（不会拿模板值上线）", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      WAKER_SIGNING_KEY: "WAKER_SIGNING_KEY_PLACEHOLDER"
    })

    expect(res.status).toBe(0)
    expect(secretKeys(res.secretsPath)).not.toContain("WAKER_SIGNING_KEY")
    expect(res.stdout).toContain("WAKER_SIGNING_KEY: 未配置")
  })

  it("false（显式关闭）→ 是合法值：照常写进 secrets.json 且部署不中止", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      WAKER_SIGNING_KEY: "false"
    })

    expect(res.status).toBe(0)
    const secrets = JSON.parse(readFileSync(res.secretsPath, "utf8")) as Record<
      string,
      string
    >
    expect(secrets.WAKER_SIGNING_KEY).toBe("false")
    expect(res.stdout).toContain("WAKER_SIGNING_KEY: 已关闭")
  })

  it("配置 D1_READ_API_TOKEN 时，运行时 secrets.json 优先写入只读令牌而不泄露部署令牌", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      D1_READ_API_TOKEN: "readonly-d1-token-xyz"
    })

    expect(res.status).toBe(0)
    const secrets = JSON.parse(readFileSync(res.secretsPath, "utf8")) as Record<
      string,
      string
    >
    expect(secrets.CLOUDFLARE_API_TOKEN).toBe("readonly-d1-token-xyz")
    expect(res.stdout + res.stderr).not.toContain("readonly-d1-token-xyz")
    expect(res.stdout + res.stderr).not.toContain(
      VALID_ENV.CLOUDFLARE_API_TOKEN
    )
  })
})

describe("cloudflare.config.ts：环境变量绑定解析", () => {
  it("正确读取 accountId、D1、R2、TABLE_PREFIX 三态与 APP_VERSION，且忽略占位符", async () => {
    const configMod = await import("../cloudflare.config")
    const evalConfig = configMod.default as unknown as (ctx: {
      isPreview: boolean
      mode: string | undefined
    }) => {
      accountId?: string
      worker: {
        name: string
        env: Record<string, Record<string, unknown> | undefined>
      }
    }

    const saved = { ...process.env }
    try {
      process.env.CLOUDFLARE_ACCOUNT_ID = "acct-prod"
      process.env.D1_DATABASE_ID = "db-prod-id"
      process.env.D1_DATABASE_NAME = "workerhub"
      process.env.TABLE_PREFIX = "none"
      process.env.APP_VERSION = "v1.2.3"

      const prod = evalConfig({ isPreview: false, mode: "production" })
      expect(prod.accountId).toBe("acct-prod")
      expect(prod.worker.name).toBe("ciki")
      expect(prod.worker.env.DB).toEqual({
        type: "d1",
        name: "workerhub",
        id: "db-prod-id"
      })
      expect(prod.worker.env.R2).toEqual({ type: "r2", name: "ciki-assets" })
      expect(prod.worker.env.CONTENT).toEqual({
        type: "r2",
        name: "ciki-content"
      })
      expect(prod.worker.env.TABLE_PREFIX).toEqual({ type: "text", value: "" })
      expect(prod.worker.env.APP_VERSION).toEqual({
        type: "text",
        value: "v1.2.3"
      })
      for (const secretKey of [
        "ENCRYPTION_KEY",
        "SETUP_SECRET",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "D1_DATABASE_ID"
      ]) {
        expect(prod.worker.env[secretKey]).toEqual({ type: "secret" })
      }
      // WAKER_SIGNING_KEY 是生产可选项，绝不写进 secrets.required，避免未配时真实 cf deploy 报 10057
      expect(prod.worker.env.WAKER_SIGNING_KEY).toBeUndefined()

      process.env.CLOUDFLARE_ACCOUNT_ID = "CLOUDFLARE_ACCOUNT_ID_PLACEHOLDER"
      process.env.D1_DATABASE_ID = "D1_DATABASE_ID_PLACEHOLDER"
      delete process.env.D1_DATABASE_NAME
      delete process.env.TABLE_PREFIX
      delete process.env.APP_VERSION

      const local = evalConfig({ isPreview: false, mode: undefined })
      expect(local.accountId).toBeUndefined()
      expect(local.worker.env.DB).toEqual({ type: "d1", name: "ciki-local" })
      expect(local.worker.env.TABLE_PREFIX).toEqual({
        type: "text",
        value: "ciki"
      })
      expect(local.worker.env.APP_VERSION).toBeUndefined()
    } finally {
      for (const key of [
        "CLOUDFLARE_ACCOUNT_ID",
        "D1_DATABASE_ID",
        "D1_DATABASE_NAME",
        "TABLE_PREFIX",
        "APP_VERSION"
      ]) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  })

  it("development 模式从 .dev.vars 读取 TABLE_PREFIX，支持空值无前缀且 shell 环境变量优先；production 绝不读 .dev.vars", async () => {
    const { resolveTablePrefix } = await import("../cloudflare.config")
    const dir = mkdtempSync(path.join(tmpdir(), "ciki-dev-vars-"))
    const devVarsPath = path.join(dir, ".dev.vars")
    const saved = process.env.TABLE_PREFIX

    try {
      delete process.env.TABLE_PREFIX

      // .dev.vars 不存在 → 默认 "ciki"
      expect(resolveTablePrefix("development", devVarsPath)).toBe("ciki")

      // .dev.vars 注释掉 TABLE_PREFIX → 默认 "ciki"
      writeFileSync(devVarsPath, "# TABLE_PREFIX=wiki\nENCRYPTION_KEY=abc\n")
      expect(resolveTablePrefix("development", devVarsPath)).toBe("ciki")

      // .dev.vars 设 TABLE_PREFIX=wiki → "wiki"
      writeFileSync(devVarsPath, "TABLE_PREFIX=wiki # local prefix\n")
      expect(resolveTablePrefix("development", devVarsPath)).toBe("wiki")

      // .dev.vars 显式置空 TABLE_PREFIX= 或写保留字 none → ""（与 shell / CI 口径一致）
      writeFileSync(devVarsPath, "TABLE_PREFIX=\n")
      expect(resolveTablePrefix("development", devVarsPath)).toBe("")
      writeFileSync(devVarsPath, "TABLE_PREFIX=none\n")
      expect(resolveTablePrefix("development", devVarsPath)).toBe("")

      // shell 环境变量覆盖 .dev.vars
      writeFileSync(devVarsPath, "TABLE_PREFIX=wiki\n")
      process.env.TABLE_PREFIX = "other"
      expect(resolveTablePrefix("development", devVarsPath)).toBe("other")

      // production 模式忽略 .dev.vars，只认 process.env
      delete process.env.TABLE_PREFIX
      writeFileSync(devVarsPath, "TABLE_PREFIX=wiki\n")
      expect(resolveTablePrefix("production", devVarsPath)).toBe("ciki")
      process.env.TABLE_PREFIX = "none"
      expect(resolveTablePrefix("production", devVarsPath)).toBe("")
    } finally {
      if (saved === undefined) delete process.env.TABLE_PREFIX
      else process.env.TABLE_PREFIX = saved
    }
  })

  it("development 模式按需声明本地可选密钥，production 固定声明 5 项必填且不含可选 WAKER_SIGNING_KEY", async () => {
    const { resolveSecretBindings } = await import("../cloudflare.config")
    const dir = mkdtempSync(path.join(tmpdir(), "ciki-dev-secrets-"))
    const devVarsPath = path.join(dir, ".dev.vars")
    const keys = [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "D1_DATABASE_ID",
      "WAKER_SIGNING_KEY"
    ] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))

    try {
      for (const k of keys) delete process.env[k]

      writeFileSync(
        devVarsPath,
        "ENCRYPTION_KEY=abc\nSETUP_SECRET=def\n# WAKER_SIGNING_KEY=commented\n"
      )
      expect(
        Object.keys(resolveSecretBindings("development", devVarsPath))
      ).toEqual(["ENCRYPTION_KEY", "SETUP_SECRET"])

      writeFileSync(
        devVarsPath,
        "ENCRYPTION_KEY=abc\nSETUP_SECRET=def\nWAKER_SIGNING_KEY=my-key\n"
      )
      expect(
        Object.keys(resolveSecretBindings("development", devVarsPath))
      ).toEqual(["ENCRYPTION_KEY", "SETUP_SECRET", "WAKER_SIGNING_KEY"])

      expect(
        Object.keys(resolveSecretBindings("production", devVarsPath))
      ).toEqual([
        "ENCRYPTION_KEY",
        "SETUP_SECRET",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_ACCOUNT_ID",
        "D1_DATABASE_ID"
      ])
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })
})

describe("部署护栏：assert-web-dist 与 deploy-worker", () => {
  it("web/dist/index.html 缺失或为空时 assert-web-dist 退出 1", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ciki-assert-dist-"))
    mkdirSync(path.join(dir, "scripts"))
    copyFileSync(
      path.join(repoRoot, "scripts", "assert-web-dist.mjs"),
      path.join(dir, "scripts", "assert-web-dist.mjs")
    )

    const missing = spawnSync(
      process.execPath,
      [path.join(dir, "scripts", "assert-web-dist.mjs")],
      { encoding: "utf8" }
    )
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain("pnpm build:web")

    mkdirSync(path.join(dir, "web", "dist"), { recursive: true })
    writeFileSync(path.join(dir, "web", "dist", "index.html"), "")
    const empty = spawnSync(
      process.execPath,
      [path.join(dir, "scripts", "assert-web-dist.mjs")],
      { encoding: "utf8" }
    )
    expect(empty.status).toBe(1)

    writeFileSync(path.join(dir, "web", "dist", "index.html"), "<html></html>")
    const ok = spawnSync(
      process.execPath,
      [path.join(dir, "scripts", "assert-web-dist.mjs")],
      { encoding: "utf8" }
    )
    expect(ok.status).toBe(0)
  })

  it("deploy-worker 裸跑缺必填环境变量时提前退出 1 并点名缺失项", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ciki-deploy-guard-"))
    mkdirSync(path.join(dir, "scripts"))
    mkdirSync(path.join(dir, "web", "dist"), { recursive: true })
    copyFileSync(
      path.join(repoRoot, "scripts", "assert-web-dist.mjs"),
      path.join(dir, "scripts", "assert-web-dist.mjs")
    )
    copyFileSync(
      path.join(repoRoot, "scripts", "deploy-worker.mjs"),
      path.join(dir, "scripts", "deploy-worker.mjs")
    )
    writeFileSync(path.join(dir, "web", "dist", "index.html"), "<html></html>")

    const res = spawnSync(
      process.execPath,
      [path.join(dir, "scripts", "deploy-worker.mjs")],
      {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8"
      }
    )
    expect(res.status).toBe(1)
    for (const name of [
      "CLOUDFLARE_ACCOUNT_ID",
      "D1_DATABASE_ID",
      "D1_DATABASE_NAME",
      "APP_VERSION"
    ]) {
      expect(res.stderr).toContain(name)
    }
  })

  it("deploy-worker 禁止通过透传 --provision 绕过 --no-provision 护栏", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ciki-deploy-provision-"))
    mkdirSync(path.join(dir, "scripts"))
    mkdirSync(path.join(dir, "web", "dist"), { recursive: true })
    copyFileSync(
      path.join(repoRoot, "scripts", "assert-web-dist.mjs"),
      path.join(dir, "scripts", "assert-web-dist.mjs")
    )
    copyFileSync(
      path.join(repoRoot, "scripts", "deploy-worker.mjs"),
      path.join(dir, "scripts", "deploy-worker.mjs")
    )
    writeFileSync(path.join(dir, "web", "dist", "index.html"), "<html></html>")

    for (const flag of ["--provision", "--provision=true"]) {
      const res = spawnSync(
        process.execPath,
        [path.join(dir, "scripts", "deploy-worker.mjs"), flag],
        {
          env: {
            PATH: process.env.PATH ?? "",
            CLOUDFLARE_ACCOUNT_ID: "acct-unit-test",
            D1_DATABASE_ID: "dbid-unit-test",
            D1_DATABASE_NAME: "workerhub",
            APP_VERSION: "v1.2.3"
          },
          encoding: "utf8"
        }
      )
      expect(res.status).toBe(1)
      expect(res.stderr).toContain(flag)
    }
  })
})
