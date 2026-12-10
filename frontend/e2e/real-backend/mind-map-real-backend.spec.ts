import { createHmac, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { expect, test, type APIRequestContext, type Page, type TestInfo } from '@playwright/test'

/**
 * #1482 P2-2：真浏览器 → 真 RDLens 后端的思维导图冒烟。
 *
 * 反 mock 契约：本文件**不注册**任何 `page.route('**\/v1\/research\/**')` /
 * `route.fulfill`；`/v1/research/**` 的每一个请求都打到真实后端，响应中的
 * `x-request-id` 也来自后端。唯一的 `page.route` 只服务宿主页
 * `/__e2e_host`（真实 RDLens 里由宿主应用提供同一个 postMessage 握手）。
 *
 * 登录：真实后端要求 Open Notebook 身份 JWT。测试不复刻登录表单，而是用
 * `node:crypto` 按后端 `create_jwt` 的同一 claims 现签宿主 JWT（也接受外部
 * 注入），再调真实 `POST /v1/research/projects/{id}/bootstrap` 换 research
 * token（token 只进内存，不落 localStorage）。
 *
 * 每次运行默认生成新的节点会话 id（`RD_E2E_SESSION_ID` 可覆盖）。这样本次
 * 打开节点时必须真实触发首轮 `POST .../chat`，并能在后端读到
 * `first_turn_state=accepted`；不会复用上一条已 accepted 的旧会话。
 *
 * 需要 env（二选一）：
 * - RD_E2E_AUTH_TOKEN / RD_E2E_AUTH_TOKEN_FILE：现成的宿主 JWT；
 * - RD_E2E_AUTH_JWT_SECRET：真实后端的 AUTH_JWT_SECRET，测试内 HS256 现签。
 * 其余 env 见 README-real-backend.md。
 */

const BACKEND_URL = (process.env.RD_E2E_BACKEND_URL ?? 'http://127.0.0.1:5056').replace(/\/+$/, '')
const PROJECT_ID = process.env.RD_E2E_PROJECT_ID ?? 'usr_24_14cef18fae344a138ca35fca58b3768d'
const JOB_ID = process.env.RD_E2E_JOB_ID ?? 'job_97ad9efa01514a2b8b3e3401c0c14d26'
const NODE_ID = process.env.RD_E2E_NODE_ID ?? 'n002'
const NODE_TITLE = process.env.RD_E2E_NODE_TITLE ?? 'Trial design and population'
const PROJECT_NAME = process.env.RD_E2E_PROJECT_NAME ?? 'Issue 144 R2 Real Papers'
const SESSION_ID =
  process.env.RD_E2E_SESSION_ID?.trim() ||
  `sess_pw_real_n002_${randomUUID().replace(/-/g, '').slice(0, 12)}`

const HOST_PATH = '/__e2e_host'
/** 通过用例也落盘的证据目录（e2e/.artifacts 已 gitignore）。 */
function evidenceDir(testInfo: TestInfo): string {
  // 以 spec 自身位置为基准，避免受启动目录 / config.rootDir 解析差异影响。
  return join(dirname(dirname(testInfo.file)), '.artifacts', 'real-backend', 'evidence')
}
/** 前端 `mind-map-node-session.ts` 的持久化键（应用自身的 localStorage 契约）。 */
const NODE_SESSION_STORAGE_KEY = 'rdlens.mind-map-node-session.v1'

interface BootstrapBody {
  token: string
  expires_at: number
  notebook_id: string
  request_id: string
}

interface HttpRecord {
  phase: 'request' | 'response'
  method: string
  url: string
  status?: number
  requestId?: string | null
}

function b64url(value: string): string {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** 与后端 `auth/security.py:create_jwt` 同 claims 的 HS256 现签。 */
function mintHostJwt(secret: string): string {
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = b64url(
    JSON.stringify({
      sub: process.env.RD_E2E_USER_ID ?? '24',
      username: process.env.RD_E2E_USERNAME ?? 'issue144_r2',
      email: process.env.RD_E2E_USER_EMAIL ?? 'issue144-r2@hifibio.com',
      role: process.env.RD_E2E_USER_ROLE ?? 'user',
      iat: now,
      nbf: now,
      exp: now + 3600,
    }),
  )
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
  return `${header}.${payload}.${signature}`
}

function resolveHostJwt(): string {
  const direct = process.env.RD_E2E_AUTH_TOKEN?.trim()
  if (direct) return direct
  const file = process.env.RD_E2E_AUTH_TOKEN_FILE?.trim()
  if (file) return readFileSync(file, 'utf8').trim()
  const secret = process.env.RD_E2E_AUTH_JWT_SECRET?.trim()
  if (secret) return mintHostJwt(secret)
  throw new Error(
    '缺少宿主 JWT：设置 RD_E2E_AUTH_TOKEN / RD_E2E_AUTH_TOKEN_FILE（现成 JWT）' +
      ' 或 RD_E2E_AUTH_JWT_SECRET（测试内现签）。见 e2e/real-backend/README-real-backend.md。',
  )
}

/** 只服务宿主文档；iframe 仍由真实 `next dev` 提供。 */
function hostHtml(researchToken: string, expiresAt: number): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>RDLens Research E2E real-backend host</title>
    <style>
      html, body { margin: 0; height: 100%; background: #f5f5f5; }
      iframe { display: block; width: 100%; height: 100%; border: 0; }
    </style>
  </head>
  <body>
    <iframe id="research-frame" data-testid="research-frame" title="RDLens Research"></iframe>
    <script>
      (function () {
        var token = ${JSON.stringify(researchToken)};
        var expiresAt = ${JSON.stringify(expiresAt)};
        var frame = document.getElementById('research-frame');
        window.__e2e = { ready: false, authenticated: false, token: token };
        window.addEventListener('message', function (event) {
          if (event.origin !== window.location.origin) return;
          if (event.source !== frame.contentWindow) return;
          var data = event.data;
          if (!data || data.schema !== 'research-v0') return;
          if (data.type !== 'ready') return;
          window.__e2e.ready = true;
          frame.contentWindow.postMessage(
            {
              schema: 'research-v0',
              channel: data.channel,
              nonce: data.nonce,
              type: 'token',
              token: token,
              expires_at: expiresAt,
              project: { name: ${JSON.stringify(PROJECT_NAME)} },
            },
            window.location.origin,
          );
          window.__e2e.authenticated = true;
        });
        frame.src = '/research';
      })();
    </script>
  </body>
</html>`
}

function isResearchApi(url: string): boolean {
  return url.startsWith(`${BACKEND_URL}/v1/research/`)
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

/** 节点会话首轮提交（202 受理）与 attach 都 POST 到同一路径。 */
function isNodeChatSubmit(url: string): boolean {
  return pathOf(url) === `/v1/research/projects/${PROJECT_ID}/chat`
}

/**
 * 监听页面（含 iframe）的真实 `/v1/research/**` 请求 / 响应，收尾时落盘为证据。
 */
function collectResearchHttp(
  page: Page,
  testInfo: TestInfo,
): { records: HttpRecord[]; flush: () => Promise<void> } {
  const records: HttpRecord[] = []
  page.on('request', (request) => {
    if (!isResearchApi(request.url())) return
    records.push({ phase: 'request', method: request.method(), url: request.url() })
  })
  page.on('response', (response) => {
    if (!isResearchApi(response.url())) return
    void response
      .headerValue('x-request-id')
      .catch(() => null)
      .then((requestId) => {
        records.push({
          phase: 'response',
          method: response.request().method(),
          url: response.url(),
          status: response.status(),
          requestId,
        })
      })
  })
  const flush = async (): Promise<void> => {
    const payload = JSON.stringify(records, null, 2)
    const dir = evidenceDir(testInfo)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'research-http.json'), payload)
    await testInfo.attach('research-http.json', {
      body: payload,
      contentType: 'application/json',
    })
    const responses = records.filter((record) => record.phase === 'response')
    // 所有真实 API 响应都必须带后端 request_id；mock fulfill 不会产生它。
    for (const response of responses) {
      expect.soft(response.requestId, `后端 request_id 缺失: ${response.method} ${pathOf(response.url)}`).toBeTruthy()
    }
  }
  return { records, flush }
}

async function bootstrapResearchToken(
  request: APIRequestContext,
): Promise<BootstrapBody> {
  const hostJwt = resolveHostJwt()
  const response = await request.post(`${BACKEND_URL}/v1/research/projects/${PROJECT_ID}/bootstrap`, {
    headers: {
      Authorization: `Bearer ${hostJwt}`,
      'Idempotency-Key': `pw-real-bootstrap-${Date.now()}`,
    },
  })
  expect(response.status(), `bootstrap 失败: ${await response.text()}`).toBe(200)
  const body = (await response.json()) as BootstrapBody
  expect(body.token.split('.')).toHaveLength(3)
  expect(body.token.length).toBeGreaterThan(100)
  expect(Number.isFinite(body.expires_at)).toBe(true)
  return body
}

/**
 * 用真实 `POST /chat/sessions` 预建**本次运行独有的** session id，再把应用
 * 自己的 localStorage 绑定键种进去。浏览器打开节点时会再次幂等 create，并在
 * 首轮 `not_started` 时自动提交。这是应用持久化契约，不是 API mock。
 */
async function prepareNodeSession(
  request: APIRequestContext,
  token: string,
): Promise<void> {
  const response = await request.post(`${BACKEND_URL}/v1/research/projects/${PROJECT_ID}/chat/sessions`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Research-Session-Contract': 'research-session-v1',
      'X-Research-Mind-Map': 'v1',
      'Idempotency-Key': `pw-real-session-${SESSION_ID}`,
    },
    data: {
      session_id: SESSION_ID,
      mind_map_job_id: JOB_ID,
      mind_map_node_id: NODE_ID,
    },
  })
  expect([200, 201], `创建节点绑定会话失败: ${await response.text()}`).toContain(response.status())
  if (response.status() !== 201) {
    // 已存在时真实后端返回 200 + created=false；断言绑定仍指向本 job/node。
    const body = (await response.json()) as {
      mind_map_job_id?: string
      mind_map_node_id?: string
      created?: boolean
    }
    expect(body.mind_map_job_id ?? JOB_ID).toBe(JOB_ID)
    expect(body.mind_map_node_id ?? NODE_ID).toBe(NODE_ID)
  }
}

test('真实后端：思维导图历史、节点树与节点会话面板', async ({ page, request }, testInfo) => {
  test.setTimeout(240_000)

  const health = await request.get(`${BACKEND_URL}/health`)
  expect(health.status(), '真实后端 /health').toBe(200)

  const bootstrap = await bootstrapResearchToken(request)
  await prepareNodeSession(request, bootstrap.token)

  const sessionKey = [PROJECT_ID, JOB_ID, NODE_ID].map(encodeURIComponent).join('/')
  await page.addInitScript(
    ({ key, value }) => {
      window.localStorage.setItem(key, value)
    },
    {
      key: NODE_SESSION_STORAGE_KEY,
      value: JSON.stringify({ [sessionKey]: { sessionId: SESSION_ID } }),
    },
  )

  await page.route(`**${HOST_PATH}`, async (route) => {
    // 唯一 page.route：宿主文档。绝不拦截 /v1/research/**。
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: hostHtml(bootstrap.token, bootstrap.expires_at),
    })
  })

  const http = collectResearchHttp(page, testInfo)
  const consoleLines: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      consoleLines.push(`[${message.type()}] ${message.text()}`)
    }
  })
  page.on('pageerror', (error) => {
    consoleLines.push(`[pageerror] ${error.message}`)
  })

  try {
    await page.goto(HOST_PATH)
    const frame = page.frameLocator('#research-frame')
    const shell = frame.getByTestId('rdlens-target-shell')
    await expect(shell).toBeVisible({ timeout: 120_000 })

    // 打开 Mind Map 面板：历史列表来自真实 GET /v1/research/.../mind-maps。
    const mindMapEntry = frame.getByTestId('rdlens-target-secondary-mind-map')
    await expect(mindMapEntry).toBeEnabled({ timeout: 60_000 })
    await mindMapEntry.click()

    const panel = frame.getByTestId('rdlens-mind-map-panel')
    await expect(panel).toBeVisible({ timeout: 60_000 })

    const historyItem = frame.locator(
      `[data-testid="rdlens-mind-map-history-item"][data-job-id="${JOB_ID}"]`,
    )
    await expect(historyItem).toBeVisible({ timeout: 60_000 })
    await expect(historyItem).toContainText(/trial design/i)

    await historyItem.click()

    // 节点树来自真实 artifact 文档（GET .../mind-maps/{job_id}）。
    const nodeButton = frame.locator(`[data-mind-map-node="${NODE_ID}"]`)
    await expect(nodeButton).toBeVisible({ timeout: 60_000 })
    await expect(nodeButton).toContainText(NODE_TITLE)
    await expect(frame.locator('[data-mind-map-node="n001"]')).toContainText('Topic overview')

    // 首轮自动提交发生在节点会话面板挂载后；先挂等待，确保不会错过 202。
    const firstTurnResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && isNodeChatSubmit(response.url()),
      { timeout: 120_000 },
    )
    void firstTurnResponsePromise.catch(() => {})
    await nodeButton.click()

    // 节点详情面板 + 真实节点会话面板（create + 历史读取均走真实后端）。
    const nodeDetail = frame.getByTestId('rdlens-mind-map-node-detail')
    await expect(nodeDetail).toBeVisible({ timeout: 60_000 })
    await expect(nodeDetail.locator('h3')).toHaveText(NODE_TITLE)

    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    await expect(nodeChat).toBeVisible({ timeout: 60_000 })
    await expect(frame.getByTestId('rdlens-mind-map-node-chat-panel')).toBeVisible({
      timeout: 90_000,
    })

    // P0：必须是本次运行触发的真实首轮 POST /chat（202 受理），不是旧会话历史。
    const firstTurnResponse = await firstTurnResponsePromise
    expect(
      [200, 202],
      `首轮 POST /chat 状态异常: ${firstTurnResponse.status()} ${firstTurnResponse.url()}`,
    ).toContain(firstTurnResponse.status())
    const firstTurnReceipt = (await firstTurnResponse.json()) as {
      generation_id?: string
      job_id?: string
    }
    expect(firstTurnReceipt.generation_id, '首轮受理缺少 generation_id').toMatch(
      /^(?:gen|s)_[A-Za-z0-9._:-]+$/,
    )

    // 受理后从真实后端读取本次 session：first_turn_state 必须为 accepted。
    // 从 /research iframe 内 fetch（其文档地址空间是 loopback）；从被
    // Playwright fulfill 的顶层宿主页 fetch 会被 Chromium PNA 拦成 ERR_FAILED。
    const researchFrame = page
      .frames()
      .find((candidate) => pathOf(candidate.url()) === '/research')
    if (researchFrame === undefined) throw new Error('找不到 /research iframe')
    const detailUrl =
      `${BACKEND_URL}/v1/research/projects/${PROJECT_ID}/chat/sessions/`
      + `${encodeURIComponent(SESSION_ID)}?limit=50&order=desc`
    const readSession = () =>
      researchFrame.evaluate(
        async ({ url, token }) => {
          const response = await fetch(url, {
            headers: {
              Authorization: `Bearer ${token}`,
              'X-Research-Session-Contract': 'research-session-v1',
              'X-Research-Mind-Map': 'v1',
            },
          })
          const body = (await response.json()) as {
            first_turn_state?: string
            messages?: unknown[]
          }
          return {
            status: response.status,
            firstTurnState: body.first_turn_state ?? null,
            messageCount: Array.isArray(body.messages) ? body.messages.length : null,
          }
        },
        { url: detailUrl, token: bootstrap.token },
      )
    await expect
      .poll(async () => (await readSession()).firstTurnState, {
        timeout: 60_000,
        message: '本次首轮未被后端受理：first_turn_state 不是 accepted',
      })
      .toBe('accepted')
    const sessionDetail = await readSession()
    expect(sessionDetail.status).toBe(200)

    const firstTurnPayload = JSON.stringify(
      {
        session_id: SESSION_ID,
        post: {
          status: firstTurnResponse.status(),
          request_id: await firstTurnResponse.headerValue('x-request-id'),
          generation_id: firstTurnReceipt.generation_id ?? null,
        },
        session: sessionDetail,
      },
      null,
      2,
    )
    mkdirSync(evidenceDir(testInfo), { recursive: true })
    writeFileSync(join(evidenceDir(testInfo), 'first-turn.json'), firstTurnPayload)
    await testInfo.attach('first-turn.json', {
      body: firstTurnPayload,
      contentType: 'application/json',
    })

    // 证据：真实后端响应必须覆盖列表 / 文档 / 会话创建 / 历史读取 / 本次首轮提交。
    await expect
      .poll(
        () =>
          http.records.filter(
            (row) => row.phase === 'response' && row.status !== undefined && row.status < 400,
          ).length,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0)

    await expect
      .poll(
        () =>
          http.records.filter(
            (row) =>
              row.phase === 'response'
              && row.method === 'POST'
              && isNodeChatSubmit(row.url),
          ).length,
        { timeout: 30_000, message: '证据里没有本次首轮 POST /chat 响应' },
      )
      .toBeGreaterThan(0)
    const responses = http.records.filter((row) => row.phase === 'response')
    const respondedPaths = responses.map((row) => `${row.status} ${pathOf(row.url)}`)
    expect(
      responses.filter(
        (row) => row.status === 200 && pathOf(row.url).endsWith(`/projects/${PROJECT_ID}/mind-maps`),
      ).length,
      `缺少真实 mind-maps 列表响应: ${respondedPaths.join(' | ')}`,
    ).toBeGreaterThan(0)
    expect(
      responses.filter(
        (row) => row.status === 200 && pathOf(row.url).endsWith(`/mind-maps/${JOB_ID}`),
      ).length,
      `缺少真实 mind-map 文档响应: ${respondedPaths.join(' | ')}`,
    ).toBeGreaterThan(0)
    expect(
      responses.filter(
        (row) =>
          row.status === 200 &&
          pathOf(row.url).endsWith(`/chat/sessions/${SESSION_ID}`),
      ).length,
      `缺少真实节点会话历史响应: ${respondedPaths.join(' | ')}`,
    ).toBeGreaterThan(0)
    expect(
      responses.filter(
        (row) =>
          row.method === 'POST'
          && row.status !== undefined
          && row.status >= 200
          && row.status < 300
          && pathOf(row.url) === `/v1/research/projects/${PROJECT_ID}/chat`,
      ).length,
      `缺少本次运行的首轮 POST /chat: ${respondedPaths.join(' | ')}`,
    ).toBeGreaterThan(0)

    const screenshot = await page.screenshot({ fullPage: true })
    mkdirSync(evidenceDir(testInfo), { recursive: true })
    writeFileSync(join(evidenceDir(testInfo), 'mind-map-real-backend.png'), screenshot)
    await testInfo.attach('mind-map-real-backend.png', { body: screenshot, contentType: 'image/png' })

    // 通过用例也保留浏览器侧错误/告警，便于判断“界面对了但后台报错”。
    const consoleLog = consoleLines.join('\n')
    writeFileSync(join(evidenceDir(testInfo), 'browser-console.log'), consoleLog)
    await testInfo.attach('browser-console.log', {
      body: consoleLog,
      contentType: 'text/plain',
    })
  } finally {
    await http.flush()
  }
})
