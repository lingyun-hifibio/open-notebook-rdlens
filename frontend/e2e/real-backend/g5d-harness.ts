import { createHmac, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  expect,
  type APIRequestContext,
  type FrameLocator,
  type Page,
  type Request,
  type Response,
  type TestInfo,
} from '@playwright/test'

/**
 * G5-D 真实浏览器 E2E 的共享 harness（B1–B5）。
 *
 * 反 mock 契约（与 mind-map-real-backend.spec.ts 一致）：
 * - **禁止**对 `/v1/research/**` 注册任何 `page.route` / `route.fulfill`；
 *   这里唯一的 `page.route` 只服务宿主页 `/__e2e_host`；
 * - 所有 `/v1/research/**` 请求都打真实后端，HTTP 证据中的 `x-request-id`
 *   来自后端；harness 会把浏览器（含 iframe）与直连 API 请求/响应写入
 *   `http.json`，连同截图 / DOM / console / audit 一起落盘；
 * - 真实运行仍需先满足合并 + owner 口径 + preflight 门禁；未启用
 *   `RD_E2E_G5D_ENABLED=1` 时 spec 全部 skip。
 *
 * 权限/同意漂移的“真实变更”不在浏览器里伪造：由门禁环境的外部生命周期控制面
 * 完成（通知 RDLens PG/outbox 撤权、冻结版本或撤销同意），harness 只调用
 * `RD_E2E_G5D_LIFECYCLE_URL`（POST JSON：`{action, project_id, ...params}`），
 * 并在 finally 里 `restore` 快照。无控制面时明确失败，而不是 mock 后端。
 */

export const HOST_PATH = '/__e2e_host'

export type G5dB1Mode = 'revoke_source' | 'freeze_version' | 'invalidate_consent'
export type G5dB5Mode = G5dB1Mode

export interface G5dEnv {
  readonly enabled: boolean
  readonly backendUrl: string
  readonly projectId: string
  readonly projectName: string
  readonly sourceId: string | null
  readonly sourceSearch: string | null
  readonly lifecycleUrl: string | null
  readonly lifecycleToken: string | null
  readonly b1Mode: G5dMode
  readonly b1ModelId: string | null
  readonly b2ModelId: string | null
  readonly b3ModelId: string | null
  readonly b4SessionId: string | null
  readonly b4SessionTitle: string | null
  readonly b4LookupToken: string | null
  readonly b4SseFixturePath: string | null
  readonly b5NoteId: string | null
  readonly b5Mode: G5dMode
  readonly b5ModelId: string | null
  readonly b5SourceId: string | null
  readonly b2SlowTimeoutMs: number
  readonly b3SettleMs: number
}

export type G5dMode = G5dB1Mode

function trimmed(value: string | undefined): string | null {
  const text = value?.trim()
  return text !== undefined && text.length > 0 ? text : null
}

function modeOf(value: string | undefined, fallback: G5dMode): G5dMode {
  const raw = trimmed(value)
  if (raw === 'revoke_source' || raw === 'freeze_version' || raw === 'invalidate_consent') {
    return raw
  }
  return fallback
}

export function loadG5dEnv(): G5dEnv {
  const backendUrl = (trimmed(process.env.RD_E2E_BACKEND_URL) ?? 'http://127.0.0.1:5056').replace(
    /\/+$/,
    '',
  )
  return {
    enabled: trimmed(process.env.RD_E2E_G5D_ENABLED) === '1',
    backendUrl,
    projectId: trimmed(process.env.RD_E2E_PROJECT_ID) ?? 'usr_24_14cef18fae344a138ca35fca58b3768d',
    projectName: trimmed(process.env.RD_E2E_PROJECT_NAME) ?? 'Issue 144 R2 Real Papers',
    sourceId: trimmed(process.env.RD_E2E_G5D_SOURCE_ID),
    sourceSearch: trimmed(process.env.RD_E2E_G5D_SOURCE_SEARCH),
    lifecycleUrl: trimmed(process.env.RD_E2E_G5D_LIFECYCLE_URL),
    lifecycleToken: trimmed(process.env.RD_E2E_G5D_LIFECYCLE_TOKEN),
    b1Mode: modeOf(process.env.RD_E2E_G5D_B1_MODE, 'revoke_source'),
    b1ModelId: trimmed(process.env.RD_E2E_G5D_B1_MODEL_ID),
    b2ModelId: trimmed(process.env.RD_E2E_G5D_B2_MODEL_ID),
    b3ModelId: trimmed(process.env.RD_E2E_G5D_B3_MODEL_ID),
    b4SessionId: trimmed(process.env.RD_E2E_G5D_RESTRICTED_SESSION_ID),
    b4SessionTitle: trimmed(process.env.RD_E2E_G5D_RESTRICTED_SESSION_TITLE),
    b4LookupToken: trimmed(process.env.RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN),
    b4SseFixturePath: trimmed(process.env.RD_E2E_G5D_RESTRICTED_SSE_FIXTURE),
    b5NoteId: trimmed(process.env.RD_E2E_G5D_B5_NOTE_ID),
    b5Mode: modeOf(process.env.RD_E2E_G5D_B5_MODE, 'revoke_source'),
    b5ModelId: trimmed(process.env.RD_E2E_G5D_B5_MODEL_ID),
    b5SourceId: trimmed(process.env.RD_E2E_G5D_B5_SOURCE_ID),
    b2SlowTimeoutMs: Number(trimmed(process.env.RD_E2E_G5D_B2_SLOW_TIMEOUT_MS) ?? 90_000),
    b3SettleMs: Number(trimmed(process.env.RD_E2E_G5D_B3_SETTLE_MS) ?? 8_000),
  }
}

export function requireG5dValue(value: string | null, envName: string, purpose: string): string {
  if (value === null) {
    throw new Error(
      `G5-D 门禁前置缺失：${envName}（${purpose}）。真实运行前按 README-real-backend.md §G5-D 准备；本轮不 mock 后端。`,
    )
  }
  return value
}

export function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}

export function projectApiPath(env: G5dEnv, suffix: string): string {
  return `/v1/research/projects/${encodeURIComponent(env.projectId)}${suffix}`
}

export function apiUrl(env: G5dEnv, suffix: string): string {
  return `${env.backendUrl}${projectApiPath(env, suffix)}`
}

export function isResearchApiUrl(env: G5dEnv, url: string): boolean {
  return url.startsWith(`${env.backendUrl}/v1/research/`)
}

interface BootstrapBody {
  token: string
  expires_at: number
  notebook_id: string
  request_id: string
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

export function resolveHostJwt(): string {
  const direct = trimmed(process.env.RD_E2E_AUTH_TOKEN)
  if (direct !== null) return direct
  const file = trimmed(process.env.RD_E2E_AUTH_TOKEN_FILE)
  if (file !== null) return readFileSync(file, 'utf8').trim()
  const secret = trimmed(process.env.RD_E2E_AUTH_JWT_SECRET)
  if (secret !== null) return mintHostJwt(secret)
  throw new Error(
    '缺少宿主 JWT：设置 RD_E2E_AUTH_TOKEN / RD_E2E_AUTH_TOKEN_FILE（现成 JWT）' +
      ' 或 RD_E2E_AUTH_JWT_SECRET（测试内现签）。见 e2e/real-backend/README-real-backend.md。',
  )
}

/** 只服务宿主文档；iframe 仍由真实 `next dev` 提供。 */
export function hostHtml(researchToken: string, expiresAt: number, projectName: string): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>RDLens Research G5-D real-backend host</title>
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
        window.__e2e = { ready: false, authenticated: false };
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
              project: { name: ${JSON.stringify(projectName)} },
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

export function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase()
      if (
        lower === 'token' ||
        lower === 'authorization' ||
        lower === 'access_token' ||
        lower === 'refresh_token' ||
        lower === 'jwt' ||
        lower === 'cookie' ||
        lower === 'set-cookie' ||
        lower === 'idempotency-key'
      ) {
        out[key] = '[redacted]'
      } else {
        out[key] = redactValue(inner)
      }
    }
    return out
  }
  return value
}

function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'authorization' || lower === 'cookie' || lower === 'set-cookie') {
      out[key] = '[redacted]'
    } else if (
      lower === 'x-research-session-contract' ||
      lower === 'x-research-contract' ||
      lower === 'x-research-context-execution' ||
      lower === 'x-research-mind-map' ||
      lower === 'x-research-note-context' ||
      lower === 'idempotency-key' ||
      lower === 'last-event-id' ||
      lower === 'content-type' ||
      lower === 'accept'
    ) {
      out[key] = value
    }
  }
  return out
}

export interface HttpRecord {
  readonly source: 'browser' | 'direct' | 'lifecycle'
  readonly phase: 'request' | 'response'
  readonly method: string
  readonly url: string
  readonly path: string
  status?: number
  requestId?: string | null
  contentType?: string | null
  sse?: boolean
  requestHeaders?: Record<string, string>
  responseHeaders?: Record<string, string>
  requestBody?: unknown
  responseBody?: unknown
  responseBodyTruncated?: boolean
  error?: string
}

interface RequestEntry extends HttpRecord {
  phase: 'request'
}

interface PendingRecord {
  readonly request: Request
  readonly entry: RequestEntry
}

const MAX_BODY_CHARS = 500_000

function parseMaybeJson(text: string): { value: unknown; truncated: boolean } {
  const truncated = text.length > MAX_BODY_CHARS
  const slice = truncated ? text.slice(0, MAX_BODY_CHARS) : text
  try {
    return { value: JSON.parse(slice), truncated }
  } catch {
    return { value: slice, truncated }
  }
}

/**
 * 捕获浏览器（含 iframe）的所有真实 `/v1/research/**` 请求/响应、
 * console 与直连 API 调用，收尾落盘证据。
 */
export class G5dRecorder {
  readonly records: HttpRecord[] = []
  readonly consoleLines: string[] = []
  readonly steps: Array<{ at: string; step: string; data: unknown }> = []
  readonly lifecycle: Array<{ action: string; status: number; response: unknown }> = []
  private readonly pendingEntries = new Set<PendingRecord>()
  private readonly pendingBodies = new Set<Promise<void>>()

  constructor(
    readonly env: G5dEnv,
    readonly page: Page,
  ) {
    page.on('console', (message) => {
      if (this.consoleLines.length >= 1000) return
      this.consoleLines.push(
        `[${message.type()}] ${message.text()} (${message.location().url}:${message.location().lineNumber})`,
      )
    })
    page.on('pageerror', (error) => {
      if (this.consoleLines.length >= 1000) return
      this.consoleLines.push(`[pageerror] ${error.message}`)
    })
    page.on('request', (request) => {
      if (!isResearchApiUrl(env, request.url())) return
      const requestBody = this.requestBodyOf(request)
      const entry: RequestEntry = {
        source: 'browser',
        phase: 'request',
        method: request.method(),
        url: request.url(),
        path: pathOf(request.url()),
        requestHeaders: sanitizeHeaders(request.headers()),
        ...(requestBody === undefined ? {} : { requestBody }),
      }
      this.records.push(entry)
      this.pendingEntries.add({ request, entry })
    })
    page.on('response', (response) => {
      const request = response.request()
      if (!isResearchApiUrl(env, request.url())) return
      const pending = [...this.pendingEntries].find((item) => item.request === request)
      if (pending !== undefined) this.pendingEntries.delete(pending)
      const contentType = response.headers()['content-type'] ?? null
      const sse = contentType?.includes('text/event-stream') === true
      const entry: HttpRecord = {
        source: 'browser',
        phase: 'response',
        method: request.method(),
        url: response.url(),
        path: pathOf(response.url()),
        status: response.status(),
        requestId: response.headers()['x-request-id'] ?? null,
        contentType,
        sse,
        responseHeaders: sanitizeHeaders(response.headers()),
      }
      this.records.push(entry)
      if (!sse && contentType?.includes('application/json') === true) {
        this.captureResponseBody(response, entry)
      }
    })
  }

  private requestBodyOf(request: Request): unknown {
    try {
      const headers = request.headers()
      if (headers['content-type']?.includes('application/json') === true) {
        return request.postDataJSON()
      }
      const raw = request.postData()
      if (raw === null) return undefined
      return raw.length > 20_000 ? `${raw.slice(0, 20_000)}…[truncated]` : raw
    } catch {
      return undefined
    }
  }

  private captureResponseBody(response: Response, entry: HttpRecord): void {
    const task = response
      .text()
      .then((text) => {
        const { value, truncated } = parseMaybeJson(text)
        entry.responseBody = redactValue(value)
        if (truncated) entry.responseBodyTruncated = true
      })
      .catch((error: unknown) => {
        entry.error = `response body unavailable: ${String(error)}`
      })
    this.pendingBodies.add(task)
    void task.finally(() => this.pendingBodies.delete(task))
  }

  mark(step: string, data: unknown = null): void {
    this.steps.push({ at: new Date().toISOString(), step, data: redactValue(data) })
  }

  /** 直连 API（不走浏览器），记录完整请求/响应 JSON 作为证据。 */
  async call(
    request: APIRequestContext,
    url: string,
    options: {
      method?: string
      headers?: Record<string, string>
      data?: unknown
      timeoutMs?: number
      source?: 'direct' | 'lifecycle'
      label?: string
    } = {},
  ): Promise<{
    status: number
    text: string
    json: unknown
    headers: Record<string, string>
    requestId: string | null
  }> {
    const method = options.method ?? 'GET'
    const source = options.source ?? 'direct'
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    const requestEntry: HttpRecord = {
      source,
      phase: 'request',
      method,
      url,
      path: pathOf(url),
      requestHeaders: sanitizeHeaders(headers),
      ...(options.data === undefined ? {} : { requestBody: redactValue(options.data) }),
    }
    this.records.push(requestEntry)
    try {
      const response = await request.fetch(url, {
        method,
        headers,
        ...(options.data === undefined ? {} : { data: options.data }),
        timeout: options.timeoutMs ?? 30_000,
      })
      const text = await response.text()
      const contentType = response.headers()['content-type'] ?? null
      const { value, truncated } = parseMaybeJson(text)
      const responseHeaders = sanitizeHeaders(response.headers())
      const requestId = response.headers()['x-request-id'] ?? null
      this.records.push({
        source,
        phase: 'response',
        method,
        url,
        path: pathOf(url),
        status: response.status(),
        requestId,
        contentType,
        sse: contentType?.includes('text/event-stream') === true,
        responseHeaders,
        responseBody: redactValue(value),
        ...(truncated ? { responseBodyTruncated: true } : {}),
      })
      return {
        status: response.status(),
        text,
        json: value,
        headers: response.headers(),
        requestId,
      }
    } catch (error) {
      this.records.push({
        source,
        phase: 'response',
        method,
        url,
        path: pathOf(url),
        error: String(error),
      })
      throw error
    }
  }

  async flush(testInfo: TestInfo, slug: string): Promise<string> {
    await Promise.allSettled([...this.pendingBodies])
    const dir = join(dirname(dirname(testInfo.file)), '.artifacts', 'real-backend', 'g5d', slug)
    mkdirSync(dir, { recursive: true })
    const httpPayload = JSON.stringify(redactValue(this.records), null, 2)
    writeFileSync(join(dir, 'http.json'), httpPayload)
    const auditPayload = JSON.stringify(
      redactValue(
        this.records.filter(
          (record) => record.path !== undefined && record.path.endsWith('/egress-audit'),
        ),
      ),
      null,
      2,
    )
    writeFileSync(join(dir, 'audit.json'), auditPayload)
    const consoleText = `${this.consoleLines.join('\n')}\n`
    writeFileSync(join(dir, 'console.log'), consoleText)
    await testInfo.attach(`${slug}-http.json`, {
      body: httpPayload,
      contentType: 'application/json',
    })
    await testInfo.attach(`${slug}-audit.json`, {
      body: auditPayload,
      contentType: 'application/json',
    })
    await testInfo.attach(`${slug}-console.log`, {
      body: consoleText,
      contentType: 'text/plain',
    })
    return dir
  }

  responseRecords(suffix: string, method?: string): HttpRecord[] {
    const path = projectApiPath(this.env, suffix)
    return this.records.filter(
      (record) =>
        record.phase === 'response' &&
        record.path === path &&
        (method === undefined || record.method === method),
    )
  }

  requestRecords(suffix: string, method?: string): HttpRecord[] {
    const path = projectApiPath(this.env, suffix)
    return this.records.filter(
      (record) =>
        record.phase === 'request' &&
        record.path === path &&
        (method === undefined || record.method === method),
    )
  }
}

export async function apiCall(
  recorder: G5dRecorder,
  request: APIRequestContext,
  token: string,
  suffix: string,
  options: {
    method?: string
    extraHeaders?: Record<string, string>
    data?: unknown
    timeoutMs?: number
  } = {},
): Promise<{ status: number; json: unknown; text: string; headers: Record<string, string> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(options.data === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(options.extraHeaders ?? {}),
  }
  return recorder.call(request, apiUrl(recorder.env, suffix), {
    method: options.method ?? 'GET',
    headers,
    data: options.data,
    timeoutMs: options.timeoutMs,
  })
}

export async function expectApiStatus(
  result: { status: number; text: string },
  expected: number | number[],
  label: string,
): Promise<void> {
  const allowed = Array.isArray(expected) ? expected : [expected]
  expect(allowed, `${label}: HTTP ${result.status} ${result.text.slice(0, 500)}`).toContain(
    result.status,
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class G5dLifecycle {
  constructor(
    private readonly env: G5dEnv,
    private readonly recorder: G5dRecorder,
    private readonly request: APIRequestContext,
  ) {}

  async call(action: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const url = requireG5dValue(
      this.env.lifecycleUrl,
      'RD_E2E_G5D_LIFECYCLE_URL',
      '权限/冻结/consent 漂移的真实变更控制面',
    )
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.env.lifecycleToken !== null) {
      headers.Authorization = `Bearer ${this.env.lifecycleToken}`
    }
    const result = await this.recorder.call(this.request, url, {
      method: 'POST',
      headers,
      data: { action, project_id: this.env.projectId, ...params },
      source: 'lifecycle',
      timeoutMs: 20_000,
    })
    this.recorder.lifecycle.push({ action, status: result.status, response: redactValue(result.json) })
    if (result.status < 200 || result.status >= 300) {
      throw new Error(
        `lifecycle ${action} 失败：HTTP ${result.status} ${result.text.slice(0, 300)}（不得以 mock 代替真实变更）`,
      )
    }
    return result.json
  }

  async snapshot(): Promise<unknown> {
    return this.call('snapshot')
  }

  async restore(snapshot: unknown): Promise<void> {
    await this.call('restore', { snapshot })
  }

  async mutate(mode: G5dMode, sourceId: string | null, extra: Record<string, unknown> = {}): Promise<void> {
    if (mode === 'invalidate_consent') {
      await this.call('invalidate_consent', extra)
      return
    }
    const source = requireG5dValue(
      sourceId,
      mode === 'freeze_version'
        ? 'RD_E2E_G5D_B5_SOURCE_ID（或 RD_E2E_G5D_SOURCE_ID）'
        : 'RD_E2E_G5D_SOURCE_ID',
      `${mode} 作用对象来源`,
    )
    await this.call(mode === 'revoke_source' ? 'revoke_source' : 'freeze_version', {
      source_id: source,
      ...extra,
    })
  }
}

export interface HostSession {
  readonly frame: FrameLocator
  readonly token: string
  readonly expiresAt: number
}

export async function openG5dHost(
  page: Page,
  request: APIRequestContext,
  env: G5dEnv,
  recorder: G5dRecorder,
): Promise<HostSession> {
  const health = await recorder.call(request, `${env.backendUrl}/health`)
  expect(health.status, '真实后端 /health').toBe(200)

  const hostJwt = resolveHostJwt()
  const bootstrap = await recorder.call(request, apiUrl(env, '/bootstrap'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hostJwt}`,
      'Idempotency-Key': `g5d-bootstrap-${randomUUID()}`,
    },
  })
  expect(bootstrap.status, `bootstrap 失败: ${bootstrap.text.slice(0, 300)}`).toBe(200)
  const body = bootstrap.json as Partial<BootstrapBody> | null
  const token = typeof body?.token === 'string' ? body.token : null
  const expiresAt = typeof body?.expires_at === 'number' ? body.expires_at : null
  expect(token !== null && token.length > 100, 'bootstrap token 缺失').toBe(true)
  expect(expiresAt !== null, 'bootstrap expires_at 缺失').toBe(true)

  await page.route(`**${HOST_PATH}`, async (route) => {
    // 唯一 page.route：宿主文档。绝不拦截 /v1/research/**。
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: hostHtml(token as string, expiresAt as number, env.projectName),
    })
  })
  await page.goto(HOST_PATH, { waitUntil: 'domcontentloaded' })
  const frame = page.frameLocator('#research-frame')
  await expect(frame.getByTestId('rdlens-target-shell')).toBeVisible({ timeout: 90_000 })
  await expect(frame.getByTestId('rdlens-target-main')).toBeVisible({ timeout: 30_000 })
  recorder.mark('host-ready', { url: page.url() })
  return { frame, token: token as string, expiresAt: expiresAt as number }
}

export async function closeRightPaneIfOpen(frame: FrameLocator): Promise<void> {
  const close = frame.getByTestId('rdlens-target-right-pane-close')
  if (await close.isVisible().catch(() => false)) {
    await close.click()
    await expect(close).toBeHidden({ timeout: 10_000 })
  }
}

export async function openRightPaneTasks(frame: FrameLocator): Promise<void> {
  await frame.getByTestId('rdlens-target-tasks-trigger').click()
  await expect(frame.getByTestId('rdlens-target-tasks-panel')).toBeVisible({ timeout: 15_000 })
}

/**
 * 在左栏声明范围中选中指定 source（真实 `useResearchScope` 控件）。
 */
export async function selectSourceScope(
  frame: FrameLocator,
  env: G5dEnv,
  recorder: G5dRecorder,
): Promise<string> {
  const sourceId = requireG5dValue(
    env.sourceId,
    'RD_E2E_G5D_SOURCE_ID',
    'B1/B2 范围声明所需真实 source',
  )
  await closeRightPaneIfOpen(frame)
  const pane = frame.getByTestId('rdlens-target-sources-pane')
  await expect(pane).toBeVisible({ timeout: 20_000 })
  await pane.getByTestId('rdlens-target-sources-loading').waitFor({ state: 'hidden' }).catch(() => {})

  const selectedRadio = pane.getByTestId('rdlens-target-scope-selected')
  await selectedRadio.click()
  await expect(selectedRadio).toHaveAttribute('aria-checked', 'true')

  const checkbox = pane.getByTestId(`rdlens-target-source-select-${sourceId}`)
  if (!(await checkbox.isVisible().catch(() => false))) {
    const search = pane.getByTestId('rdlens-target-sources-search')
    await expect(search).toBeVisible()
    await search.fill(env.sourceSearch ?? sourceId)
    await sleep(1_200)
    await checkbox.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {})
  }
  if (!(await checkbox.isVisible().catch(() => false))) {
    const count = await pane.getByTestId('rdlens-target-source-row').count()
    throw new Error(
      `G5-D fixture：来源 ${sourceId} 未出现在目标来源列表（当前 ${count} 行；可设 RD_E2E_G5D_SOURCE_SEARCH）。` +
        ' 不由 harness 伪造 source/权限。',
    )
  }
  const state = await checkbox.getAttribute('data-state')
  if (state !== 'checked') await checkbox.click()
  await expect(checkbox).toHaveAttribute('data-state', 'checked')
  const summary = await pane.getByTestId('rdlens-target-scope-summary').innerText().catch(() => '')
  recorder.mark('scope-selected', { sourceId, summary })
  return summary
}

function extractSessionId(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const candidates: unknown[] = [
    record.session_id,
    record.sessionId,
    (record.session_ref as Record<string, unknown> | undefined)?.session_id,
    (record.session as Record<string, unknown> | undefined)?.session_id,
    (record.session as Record<string, unknown> | undefined)?.sessionId,
    ((record.session as Record<string, unknown> | undefined)?.session as
      | Record<string, unknown>
      | undefined)?.session_id,
    ((record.session as Record<string, unknown> | undefined)?.session as
      | Record<string, unknown>
      | undefined)?.sessionId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return null
}

/**
 * 通过真实 UI 新建会话，并返回后端创建/切换的 session id（若 UI 尚未落服务端
 * 则可能为 null，后续以 HTTP 证据或 `/chat/sessions` 补取）。
 */
export async function newTargetConversation(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
): Promise<string | null> {
  await closeRightPaneIfOpen(frame)
  let button = frame.getByTestId('rdlens-target-new-conversation')
  if (!(await button.isVisible().catch(() => false))) {
    const noSessionNew = frame.getByTestId('rdlens-target-no-session-new')
    if (await noSessionNew.isVisible().catch(() => false)) button = noSessionNew
  }
  let sessionId: string | null = null
  if (await button.isVisible().catch(() => false)) {
    await expect(button).toBeEnabled({ timeout: 30_000 })
    const responsePromise = page
      .waitForResponse(
        (response) => {
          const path = pathOf(response.url())
          return (
            response.request().method() === 'POST' &&
            path === projectApiPath(env, '/chat/sessions')
          )
        },
        { timeout: 30_000 },
      )
      .catch(() => null)
    await button.click()
    const response = await responsePromise
    if (response !== null) {
      try {
        sessionId = extractSessionId(await response.json())
      } catch {
        sessionId = null
      }
    }
  }
  await expect(frame.getByTestId('chat-input')).toBeVisible({ timeout: 30_000 })
  await expect(frame.getByTestId('chat-input')).toBeEnabled({ timeout: 30_000 })
  recorder.mark('new-conversation', { sessionId })
  return sessionId
}

/**
 * 全局模型栏：选 draft → 保存 → 若外部模型需同意则经真实同意对话框 ACK。
 * 必须在发送前完成，以便 B1 的退权/失效与发送之间不混入 consent guard。
 */
export async function selectModelAndConsent(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
  modelId: string,
): Promise<void> {
  const trigger = frame.getByTestId('global-model-summary-trigger')
  await expect(trigger).toBeVisible({ timeout: 30_000 })
  const popover = frame.getByTestId('global-model-popover')
  if (!(await popover.isVisible().catch(() => false))) await trigger.click()
  await expect(popover).toBeVisible({ timeout: 10_000 })
  const select = popover.getByTestId('global-model-select')
  await expect(select).toBeEnabled({ timeout: 30_000 })
  const options = await select
    .locator('option')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('value') ?? ''))
  if (!options.includes(modelId)) {
    throw new Error(
      `G5-D fixture：模型 ${modelId} 不在真实模型目录（可用：${options.filter((v) => v.length > 0).join(', ')}）。`,
    )
  }
  await select.selectOption(modelId)
  const save = popover.getByTestId('global-model-save')
  await expect(save).toBeEnabled({ timeout: 10_000 })
  const patchPromise = page.waitForResponse(
    (response) => {
      const path = pathOf(response.url())
      return (
        ['PATCH', 'PUT'].includes(response.request().method()) &&
        path === projectApiPath(env, '/execution-preferences')
      )
    },
    { timeout: 30_000 },
  )
  await save.click()
  const patchResponse = await patchPromise
  expect(
    patchResponse.status(),
    `execution-preferences 保存失败：${patchResponse.status()}`,
  ).toBe(200)
  recorder.mark('model-selected', { modelId })

  // 外部模型需要确认：等 needsConsent 状态落定，若出现 consent 入口则真实 ACK。
  const consentButton = popover.getByTestId('global-model-consent')
  await consentButton.waitFor({ state: 'visible', timeout: 4_000 }).catch(() => {})
  if (await consentButton.isVisible().catch(() => false)) {
    await consentButton.click()
    const dialog = frame.getByTestId('egress-consent-dialog')
    await expect(dialog).toBeVisible({ timeout: 15_000 })
    const ackPromise = page.waitForResponse(
      (response) => {
        const path = pathOf(response.url())
        return (
          response.request().method() === 'POST' &&
          path === projectApiPath(env, '/external-egress-consent')
        )
      },
      { timeout: 30_000 },
    )
    await dialog.getByTestId('egress-consent-confirm').click()
    const ack = await ackPromise
    expect(ack.status(), '外发同意 ACK 失败').toBe(200)
    await expect(dialog).toBeHidden({ timeout: 15_000 })
    recorder.mark('consent-confirmed', { modelId })
  }
  if (await popover.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden', timeout: 3_000 }).catch(() => {})
  }
  if (await popover.isVisible().catch(() => false)) {
    await trigger.click()
    await expect(popover).toBeHidden({ timeout: 5_000 })
  }
}

export async function fillDraftAndSend(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
  query: string,
): Promise<Response> {
  await closeRightPaneIfOpen(frame)
  const input = frame.getByTestId('chat-input')
  await expect(input).toBeVisible({ timeout: 20_000 })
  await expect(input).toBeEnabled({ timeout: 20_000 })
  await input.click()
  await input.fill(query)
  const send = frame.getByTestId('chat-send')
  await expect(send).toBeEnabled({ timeout: 30_000 })
  const responsePromise = page.waitForResponse(
    (response) => {
      const path = pathOf(response.url())
      return (
        response.request().method() === 'POST' && path === projectApiPath(env, '/chat')
      )
    },
    { timeout: Math.max(env.b2SlowTimeoutMs, 60_000) },
  )
  recorder.mark('chat-send-clicked', { queryLength: query.length })
  await send.click()
  const response = await responsePromise
  recorder.mark('chat-response', {
    status: response.status(),
    requestId: response.headers()['x-request-id'] ?? null,
  })
  return response
}

export function extractErrorCode(payload: unknown): string | null {
  if (payload === null) return null
  if (typeof payload === 'string') {
    try {
      return extractErrorCode(JSON.parse(payload) as unknown)
    } catch {
      return null
    }
  }
  if (typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  for (const key of ['code', 'error_code']) {
    if (typeof record[key] === 'string' && (record[key] as string).length > 0) {
      return record[key] as string
    }
  }
  const detail = record.detail
  if (detail !== undefined) {
    const nested = extractErrorCode(detail)
    if (nested !== null) return nested
  }
  if (record.error !== undefined) {
    const nested = extractErrorCode(record.error)
    if (nested !== null) return nested
  }
  return null
}

export function responseErrorCodeFromRecord(record: HttpRecord | undefined): string | null {
  if (record === undefined) return null
  const code = extractErrorCode(record.responseBody)
  if (code !== null) return code
  const error = record.error
  if (typeof error === 'string') return extractErrorCode(error)
  return null
}

/** 记录 DOM 证据：截图、message area 文本与关键节点 innerText。 */
export async function captureDomEvidence(
  page: Page,
  recorder: G5dRecorder,
  testInfo: TestInfo,
  slug: string,
  target: FrameLocator,
): Promise<{ screenshot: string; domText: string }> {
  const dir = join(dirname(dirname(testInfo.file)), '.artifacts', 'real-backend', 'g5d', slug)
  mkdirSync(dir, { recursive: true })
  const screenshot = join(dir, 'page.png')
  await page.screenshot({ path: screenshot, fullPage: false })
  const domText = await target
    .locator('body')
    .innerText()
    .catch(() => '')
  writeFileSync(join(dir, 'dom.txt'), `${domText}\n`)
  const html = await target
    .locator('body')
    .innerHTML()
    .catch(() => '')
  writeFileSync(join(dir, 'dom.html'), html)
  await testInfo.attach(`${slug}-page.png`, { path: screenshot, contentType: 'image/png' })
  recorder.mark('dom-captured', { screenshot, domTextLength: domText.length })
  return { screenshot, domText }
}

export async function writeSummary(
  testInfo: TestInfo,
  slug: string,
  payload: unknown,
): Promise<string> {
  const dir = join(dirname(dirname(testInfo.file)), '.artifacts', 'real-backend', 'g5d', slug)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'summary.json')
  const body = JSON.stringify(redactValue(payload), null, 2)
  writeFileSync(path, body)
  await testInfo.attach(`${slug}-summary.json`, {
    body,
    contentType: 'application/json',
  })
  return path
}

export function assertNoZeroUsageLabel(domText: string, where: string): void {
  expect(
    /0\s*in\s*\/\s*0\s*out/i.test(domText),
    `${where}: DOM 不得把受限/未知 usage 显示成 "0 in / 0 out"`,
  ).toBe(false)
}

const USAGE_NUMBER_KEYS = new Set([
  'input_tokens',
  'output_tokens',
  'thinking_tokens',
  'cached_input_tokens',
  'cache_read_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'total_tokens',
])

export interface UsageScan {
  readonly values: Array<{ path: string; value: number }>
  readonly positive: Array<{ path: string; value: number }>
}

/** 递归扫描 JSON 中所有 token 用量数字，用于「不得泄露真实 usage」断言。 */
export function scanUsageNumbers(value: unknown, path = '$'): UsageScan {
  const values: Array<{ path: string; value: number }> = []
  const positive: Array<{ path: string; value: number }> = []
  const walk = (node: unknown, nodePath: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${nodePath}[${index}]`))
      return
    }
    if (node === null || typeof node !== 'object') return
    for (const [key, inner] of Object.entries(node as Record<string, unknown>)) {
      const innerPath = `${nodePath}.${key}`
      if (typeof inner === 'number' && USAGE_NUMBER_KEYS.has(key)) {
        values.push({ path: innerPath, value: inner })
        if (inner > 0) positive.push({ path: innerPath, value: inner })
      } else if (key === 'usage' && typeof inner === 'number') {
        values.push({ path: innerPath, value: inner })
        if (inner > 0) positive.push({ path: innerPath, value: inner })
      } else {
        walk(inner, innerPath)
      }
    }
  }
  walk(value, path)
  return { values, positive }
}

export interface AuditEvent {
  id?: unknown
  event_type?: unknown
  status?: unknown
  job_id?: unknown
  request_id?: unknown
  detail?: unknown
  [key: string]: unknown
}

export const EGRESS_AUDIT_RESPONSE_FIELDS = new Set([
  'id',
  'event_type',
  'request_id',
  'project_id',
  'user_id',
  'role',
  'job_id',
  'model_id',
  'source_id',
  'token_usage',
  'egress',
  'status',
  'latency_ms',
  'detail',
  'created_at',
])

export interface AuditResponse {
  events?: AuditEvent[]
  count?: number
  event_types?: string[]
  availability?: string
  pending_fallback?: number
  [key: string]: unknown
}

export async function fetchAudit(
  recorder: G5dRecorder,
  request: APIRequestContext,
  token: string,
  params: Record<string, string | string[] | number>,
  label: string,
): Promise<{ status: number; json: AuditResponse | null; text: string }> {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item)
    } else {
      search.append(key, String(value))
    }
  }
  const suffix = `/egress-audit?${search.toString()}`
  const result = await apiCall(recorder, request, token, suffix)
  expect(result.status, `${label}: audit HTTP ${result.status} ${result.text.slice(0, 300)}`).toBe(200)
  const json = result.json as AuditResponse | null
  expect(json, `${label}: audit 响应不是 JSON 对象`).not.toBeNull()
  expect(Array.isArray(json?.events), `${label}: audit 响应缺少 events 数组`).toBe(true)
  expect(
    json?.availability !== 'degraded',
    `${label}: audit 处于 degraded（pending_fallback=${String(json?.pending_fallback)}），零行不能证明零发送`,
  ).toBe(true)
  for (const event of json?.events ?? []) {
    for (const key of Object.keys(event)) {
      expect(
        EGRESS_AUDIT_RESPONSE_FIELDS.has(key),
        `${label}: audit 响应出现白名单外字段 ${key}`,
      ).toBe(true)
    }
  }
  return { status: result.status, json, text: result.text }
}

/** 读取受限 SSE fixture（JSON：body/headers/idempotency_key/last_event_id）。 */
export interface RestrictedSseFixture {
  /** 全局会话默认 `/chat`；来源会话可显式 `/sources/{source_id}/chat`。 */
  readonly path?: string
  readonly body: Record<string, unknown>
  readonly headers?: Record<string, string>
  readonly idempotency_key?: string
  readonly last_event_id?: string | number
}

export function loadRestrictedSseFixture(path: string | null, envName: string): RestrictedSseFixture {
  const file = requireG5dValue(
    path,
    envName,
    '受限 SSE 观察所需真实受限会话请求体（含 body/headers，可选 idempotency_key/last_event_id）',
  )
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${envName}: fixture 必须是 JSON 对象`)
  }
  const record = parsed as Record<string, unknown>
  if (record.body === null || typeof record.body !== 'object' || Array.isArray(record.body)) {
    throw new Error(`${envName}: 缺少 body JSON 对象`)
  }
  return record as unknown as RestrictedSseFixture
}

/** 解析 `data: {...}` SSE 帧（忽略空行/注释/`[DONE]`）。 */
export function parseSseFrames(text: string): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
    if (dataLines.length === 0) continue
    const data = dataLines.join('\n').trim()
    if (data.length === 0 || data === '[DONE]') continue
    try {
      const parsed = JSON.parse(data) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        frames.push(parsed as Record<string, unknown>)
      } else {
        frames.push({ __unexpected: parsed })
      }
    } catch {
      frames.push({ __unparsed: data })
    }
  }
  return frames
}
