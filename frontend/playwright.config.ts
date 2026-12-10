import { defineConfig, devices } from '@playwright/test'

const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 3210)
const baseURL = `http://localhost:${PORT}`

/**
 * #1482 浏览器验收配置。
 *
 * 用真实 `next dev` 起页面（NEXT_PUBLIC_* 由 Next 在编译期内联），
 * 宿主页与 `/v1/research/**` 由测试内 `page.route` 提供，不依赖后端。
 */
export default defineConfig({
  testDir: './e2e',
  // 真实后端冒烟（e2e/real-backend/）需要独立 env/webServer，见
  // playwright.real-backend.config.ts；不要被本 mock 配置误跑。
  testIgnore: '**/real-backend/**',
  outputDir: './e2e/.artifacts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL,
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...(process.env.PLAYWRIGHT_CHROMIUM_PATH
      ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } }
      : {}),
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } },
    },
  ],
  webServer: {
    command: `npx next dev -p ${PORT}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
    env: {
      NEXT_PUBLIC_RD_EMBEDDED_MODE: 'true',
      NEXT_PUBLIC_RD_GATEWAY_URL: baseURL,
      NEXT_PUBLIC_RD_PARENT_ORIGIN: baseURL,
      NEXT_TELEMETRY_DISABLED: '1',
    },
  },
})
