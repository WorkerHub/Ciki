import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite"

/**
 * Worker 打包配置（供 `cf build` / `cf dev` 生成 Build Output v1）：
 * - 前端 SPA 仍由 `web/` 独立构建到 `web/dist`；
 * - 这里将 `publicDir` 指向 `../web/dist`，由 `@cloudflare/vite-plugin` 连同
 *   `cloudflare.config.ts` 中的 Worker 入口与绑定一并打包至 `.cloudflare/output/v1`。
 */
export default defineConfig({
  plugins: [cloudflare()],
  publicDir: "../web/dist"
})
