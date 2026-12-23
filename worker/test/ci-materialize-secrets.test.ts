/**
 * 部署前置脚本的端到端测试：在临时目录里复制一份真实脚本 + wrangler.toml 再跑，
 * 不碰仓库里的文件。覆盖"缺键 / 空值 / 模板值 / 占位符残留 / 非法前缀一律中止
 * 且不留半成品"，以及三态注入、secrets.json 的 0600 与"日志不含任何值"。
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
const wranglerToml = readFileSync(
  path.join(repoRoot, "worker", "wrangler.toml"),
  "utf8"
)

const VALID_ENV = {
  ENCRYPTION_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
  SETUP_SECRET: "unit-test-setup",
  CLOUDFLARE_API_TOKEN: "unit-test-api-token",
  CLOUDFLARE_ACCOUNT_ID: "acct-unit-test",
  D1_DATABASE_ID: "dbid-unit-test",
  D1_DATABASE_NAME: "workerhub"
}

/** 建一个"仓库副本"：scripts/ 下两个真实脚本 + worker/wrangler.toml。 */
function makeSandbox(toml = wranglerToml) {
  const dir = mkdtempSync(path.join(tmpdir(), "ciki-materialize-"))
  mkdirSync(path.join(dir, "scripts"))
  mkdirSync(path.join(dir, "worker"))
  copyFileSync(
    path.join(repoRoot, "scripts", resolverName),
    path.join(dir, "scripts", resolverName)
  )
  copyFileSync(
    path.join(repoRoot, "scripts", scriptName),
    path.join(dir, "scripts", scriptName)
  )
  writeFileSync(path.join(dir, "worker", "wrangler.toml"), toml)
  return dir
}

type RunResult = {
  status: number | null
  stdout: string
  stderr: string
  secretsPath: string
  toml: string
}

/** 跑一次脚本，返回退出码、输出、secrets.json 位置与跑完后的 toml。 */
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
    secretsPath: path.join(runnerTemp, "secrets.json"),
    toml: readFileSync(path.join(dir, "worker", "wrangler.toml"), "utf8")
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

const varsBlock = (toml: string) =>
  toml.match(/\[vars\]\nTABLE_PREFIX = (.*)\n/)?.[1]

describe("materialize-secrets：三态注入与落盘", () => {
  it("未设置 TABLE_PREFIX → 注入 ciki，secrets.json 为 0600 且含运行时五项", () => {
    const dir = makeSandbox()
    const res = runScript(dir, VALID_ENV)

    expect(res.status).toBe(0)
    expect(varsBlock(res.toml)).toBe('"ciki"')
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
    // 占位符全部被替换，且不再有残留
    expect(res.toml).not.toContain("_PLACEHOLDER")
    expect(res.toml).toContain('account_id = "acct-unit-test"')
  })

  it("TABLE_PREFIX 为空串 → 注入 ciki（与未设置等价）", () => {
    const res = runScript(makeSandbox(), { ...VALID_ENV, TABLE_PREFIX: "" })

    expect(res.status).toBe(0)
    expect(varsBlock(res.toml)).toBe('"ciki"')
  })

  it("TABLE_PREFIX=none → 注入空串（无前缀）", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      TABLE_PREFIX: "none"
    })

    expect(res.status).toBe(0)
    expect(varsBlock(res.toml)).toBe('""')
  })

  it("自定义前缀原样注入", () => {
    const res = runScript(makeSandbox(), {
      ...VALID_ENV,
      TABLE_PREFIX: "wiki"
    })

    expect(res.status).toBe(0)
    expect(varsBlock(res.toml)).toBe('"wiki"')
  })

  it("重复跑不会叠加 [vars] 段", () => {
    const dir = makeSandbox()
    runScript(dir, { ...VALID_ENV, TABLE_PREFIX: "wiki" })
    const res = runScript(dir, { ...VALID_ENV, TABLE_PREFIX: "wiki" })

    expect(res.status).toBe(0)
    // 只数真正的段头行；文件末尾的注释里也出现过 "[vars]" 字样。
    expect(res.toml.match(/^\[vars\]$/gm)).toHaveLength(1)
    expect(varsBlock(res.toml)).toBe('"wiki"')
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

  it("非法前缀（2026 / ci-ki）→ 退出 1、不改 wrangler.toml、不生成 secrets.json", () => {
    for (const badPrefix of ["2026", "ci-ki"]) {
      const dir = makeSandbox()
      const res = runScript(dir, {
        ...VALID_ENV,
        TABLE_PREFIX: badPrefix
      })

      expect(res.status).toBe(1)
      expect(res.toml).toBe(wranglerToml)
      expect(exists(res.secretsPath)).toBe(false)
    }
  })

  it("wrangler.toml 残留占位符时先中止，绝不先生成 secrets.json", () => {
    const withLeftover = `${wranglerToml}\n# fixture\nSOMETHING_PLACEHOLDER = "x"\n`
    const res = runScript(makeSandbox(withLeftover), VALID_ENV)

    expect(res.status).toBe(1)
    expect(res.stderr).toContain("占位符")
    expect(exists(res.secretsPath)).toBe(false)
    expect(res.toml).toBe(withLeftover)
  })
})

describe("materialize-secrets：可选的 WAKER_SIGNING_KEY", () => {
  const secretKeys = (secretsPath: string): string[] =>
    Object.keys(JSON.parse(readFileSync(secretsPath, "utf8")))

  it("未配置 → 不写进 secrets.json，部署照常成功并说明走 Cron", () => {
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
    // 运行时要看到这个字面值才知道该停；不写就等于回到未配置、Cron 照跑。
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
