import { defineConfig, devices } from '@playwright/test'

/**
 * #1482 P2-2：真实后端浏览器冒烟配置。
 *
 * 与 `playwright.config.ts`（页面 + `/v1/research/**` 全 mock）刻意分开：
 * - 前端用真实 `next dev` 起在 127.0.0.1；
 * - gateway 直连已启用 CORS 的真实 RDLens 后端（默认 5056）；
 * - 不注册任何测试专用反代 / API mock。
 *
 * 运行：
 *   RD_E2E_AUTH_TOKEN_FILE=/tmp/e2e_host_jwt.txt \
 *     npx playwright test -c playwright.real-backend.config.ts
 *
 * 宿主 JWT 可用 dev_docs/validation/issue1106/l2/mint-token.py 现签，或
 * 配置 RD_E2E_AUTH_JWT_SECRET 让测试自己签（见 spec 的 resolveHostJwt）。
 */
const HOST = process.env.RD_E2E_FRONTEND_HOST ?? '127.0.0.1'
const PORT = Number(process.env.RD_E2E_FRONTEND_PORT ?? 3000)
const BACKEND_URL = (process.env.RD_E2E_BACKEND_URL ?? 'http://127.0.0.1:5056').replace(/\/+$/, '')
const baseURL = `http://${HOST}:${PORT}`

export default defineConfig({
  testDir: './e2e/real-backend',
  outputDir: './e2e/.artifacts/real-backend',
  // 通过的用例也保留 evidence 附件（research-http.json / 截图），便于 PR 复核。
  preserveOutput: 'always',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: './e2e/.artifacts/real-backend-report', open: 'never' }],
  ],
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    actionTimeout: 20_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...(process.env.PLAYWRIGHT_CHROMIUM_PATH
      ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } }
      : {}),
  },
  projects: [
    {
      name: 'chromium-real-backend',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: {
    // 本机 Trae IDE 常把 fs.inotify.max_user_watches 占满，`next dev` 会 ENOSPC；
    // 跑之前先确认余量（或临时提高）：
    //   sudo sysctl -w fs.inotify.max_user_watches=2097152
    // 用默认的 Turbopack dev：它把 NEXT_PUBLIC_* 全量注入，config.ts 的
    // `process.env[<computed key>]` 才能读到值（webpack 只内联静态访问，会退化为
    // 非嵌入式模式）。生产构建仅作 smoke 时会丢掉 embedded 配置，故不用。
    command: `npx next dev -H ${HOST} -p ${PORT}`,
    url: baseURL,
    // 不复用旧 server：NEXT_PUBLIC_* 在启动时注入，必须保证本次 env 生效。
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      NEXT_PUBLIC_RD_EMBEDDED_MODE: 'true',
      NEXT_PUBLIC_RD_GATEWAY_URL: BACKEND_URL,
      NEXT_PUBLIC_RD_PARENT_ORIGIN: baseURL,
      NEXT_TELEMETRY_DISABLED: '1',
    },  },
})
