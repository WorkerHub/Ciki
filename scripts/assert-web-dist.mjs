/**
 * 部署/预检前置断言：确认前端构建产物 `web/dist/index.html` 存在且非空。
 * 防止在 `web/dist` 缺失时 `cf deploy --dry-run` 或手动 `cf deploy` 静默产出
 * 不含静态资源的 Worker。
 */
import { realpathSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export function assertWebDist(
  distIndexPath = fileURLToPath(
    new URL("../web/dist/index.html", import.meta.url)
  )
) {
  try {
    const stats = statSync(distIndexPath)
    if (stats.isFile() && stats.size > 0) return
  } catch {
    // 不存在或不可读，落到下方统一报错
  }
  console.error(
    `缺少前端构建产物（${distIndexPath} 不存在或为空）。请先运行 \`pnpm build:web\` 后再继续。`
  )
  process.exit(1)
}

function isMainEntry() {
  if (!process.argv[1]) return false
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) ===
      realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMainEntry()) {
  assertWebDist()
}
