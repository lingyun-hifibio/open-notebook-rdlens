import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  expect,
  test,
  type APIRequestContext,
  type FrameLocator,
  type Locator,
  type Page,
  type Response,
  type TestInfo,
} from '@playwright/test'

import {
  G5dLifecycle,
  G5dRecorder,
  apiCall,
  apiUrl,
  assertNoZeroUsageLabel,
  captureDomEvidence,
  closeRightPaneIfOpen,
  expectApiStatus,
  extractErrorCode,
  fetchAudit,
  fillDraftAndSend,
  loadG5dEnv,
  loadRestrictedSseFixture,
  newTargetConversation,
  openG5dHost,
  openRightPaneTasks,
  parseSseFrames,
  projectApiPath,
  requireG5dValue,
  scanUsageNumbers,
  selectModelAndConsent,
  selectSourceScope,
  writeSummary,
  type AuditEvent,
  type HostSession,
  type HttpRecord,
  type UsageScan,
} from './g5d-harness'

/**
 * G5-D B1–B5 真实浏览器 E2E：
 * 真实前端（Next dev，经宿主 iframe 嵌入）+ 真实后端 + 真实 DB/auth + 真实变更控制面。
 *
 * 不 mock 任何 `/v1/research/**`；唯一路由是 harness 的宿主页 `/__e2e_host`。
 * 需要真实运行门禁（代码合并 + owner 口径 + preflight）就绪后显式设置
 * `RD_E2E_G5D_ENABLED=1`；默认整文件 skip。
 *
 * B1 提交前撤权/consent 漂移 → 稳定错误 / 无任务 / 无 usage
 * B2 运行中取消（或第二上下文撤权）→ 任务历史/详情/审计/用量正确
 * B3 已发送失败 → outcome_unknown 确认、确定性 failed 无重试、unknown usage、审计 external_failed/external_outcome_unknown
 * B4 受限 detail/SSE/lookup 无真实 usage；UI 不显示 `0 in / 0 out`
 * B5 撤权/冻结版本/consent 变化后 resume → 拒绝/零发送
 */

const env = loadG5dEnv()
test.skip(
  !env.enabled,
  'G5-D 真实浏览器 E2E 未启用（合并 + owner 口径 + preflight 后设置 RD_E2E_G5D_ENABLED=1 并准备真实 fixture）',
)

const SESSION_HEADERS = {
  'X-Research-Session-Contract': 'research-session-v1',
  'X-Research-Context-Execution': 'context-execution-v1',
}
const CONTEXT_HEADERS = { 'X-Research-Context-Execution': 'context-execution-v1' }
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'expired'])
const FORBIDDEN_RESTRICTED_KEYS = new Set([
  'citations',
  'thinking',
  'context_report',
  'context_assembly',
  'verification',
  'degradations',
])

type Recorder = G5dRecorder

interface Ctx {
  readonly recorder: Recorder
  readonly lifecycle: G5dLifecycle
  readonly host: HostSession
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function trimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function sleep(page: Page, ms: number): Promise<void> {
  return page.waitForTimeout(ms)
}

function extractArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  if (!isRecord(payload)) return []
  for (const key of ['jobs', 'items', 'results', 'data', 'sessions', 'messages', 'events']) {
    if (Array.isArray(payload[key])) return payload[key] as unknown[]
  }
  if (isRecord(payload.page)) return extractArray(payload.page)
  return []
}

function jobIdOf(job: unknown): string | null {
  if (!isRecord(job)) return null
  const direct = trimmedString(job.job_id) ?? trimmedString(job.id) ?? trimmedString(job.jobId)
  if (direct !== null) return direct
  if (isRecord(job.job)) return jobIdOf(job.job)
  return null
}

function jobIdentity(job: unknown): string {
  return jobIdOf(job) ?? JSON.stringify(job)
}

function unwrapJob(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null
  if (isRecord(payload.job)) return payload.job
  return payload
}

function deepFindStrings(payload: unknown, keys: Set<string>, out: string[] = []): string[] {
  if (Array.isArray(payload)) {
    for (const item of payload) deepFindStrings(item, keys, out)
    return out
  }
  if (!isRecord(payload)) return out
  for (const [key, value] of Object.entries(payload)) {
    if (keys.has(key) && typeof value === 'string' && value.length > 0) out.push(value)
    else deepFindStrings(value, keys, out)
  }
  return out
}

function deepFindFirst(payload: unknown, keys: Set<string>): string | null {
  return deepFindStrings(payload, keys)[0] ?? null
}

function collectKeyPaths(
  payload: unknown,
  predicate: (key: string) => boolean,
  path = '$',
  out: string[] = [],
): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, index) => collectKeyPaths(item, predicate, `${path}[${index}]`, out))
    return out
  }
  if (!isRecord(payload)) return out
  for (const [key, value] of Object.entries(payload)) {
    const innerPath = `${path}.${key}`
    if (predicate(key)) out.push(innerPath)
    collectKeyPaths(value, predicate, innerPath, out)
  }
  return out
}

function eventKey(event: AuditEvent): string {
  if (event.id !== undefined && event.id !== null) return `id:${String(event.id)}`
  return [
    'composite',
    String(event.event_type ?? ''),
    String(event.status ?? ''),
    String(event.job_id ?? ''),
    String(event.request_id ?? ''),
    String(event.created_at ?? ''),
  ].join('|')
}

function newEvents(before: AuditEvent[], after: AuditEvent[]): AuditEvent[] {
  const known = new Set(before.map(eventKey))
  return after.filter((event) => !known.has(eventKey(event)))
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function responseIsJson(response: Response): boolean {
  return (response.headers()['content-type'] ?? '').toLowerCase().includes('json')
}

async function responseJson(response: Response | null): Promise<unknown> {
  if (response === null || !responseIsJson(response)) return null
  return response.json().catch(() => null)
}

function responseErrorCodeFromJson(body: unknown): string | null {
  return extractErrorCode(body)
}

function briefResponse(response: Response, recorder: Recorder): string {
  const entry = [...recorder.records]
    .reverse()
    .find(
      (record) =>
        record.phase === 'response' &&
        record.method === response.request().method() &&
        record.path === new URL(response.url()).pathname,
    )
  return `HTTP ${response.status()} ${entry?.responseBody === undefined ? '' : JSON.stringify(entry.responseBody).slice(0, 600)}`
}

async function withG5d(
  page: Page,
  request: APIRequestContext,
  testInfo: TestInfo,
  slug: string,
  fn: (ctx: Ctx) => Promise<void>,
): Promise<void> {
  const recorder = new G5dRecorder(env, page)
  const lifecycle = new G5dLifecycle(env, recorder, request)
  let snapshot: unknown = null
  let snapshotTaken = false
  let bodyError: unknown = null
  try {
    const host = await openG5dHost(page, request, env, recorder)
    snapshot = await lifecycle.snapshot()
    snapshotTaken = true
    await fn({ recorder, lifecycle, host })
  } catch (error) {
    bodyError = error
  }
  if (snapshotTaken) {
    try {
      await lifecycle.restore(snapshot)
      recorder.mark('lifecycle-restored')
    } catch (error) {
      recorder.mark('lifecycle-restore-failed', { error: String(error) })
      if (bodyError === null) bodyError = error
    }
  }
  try {
    await recorder.flush(testInfo, slug)
  } catch (error) {
    if (bodyError === null) bodyError = error
  }
  if (bodyError !== null) throw bodyError
}

async function getJobs(ctx: Ctx, token: string): Promise<unknown[]> {
  const result = await apiCall(ctx.recorder, ctxTokenRequest(), token, '/jobs?limit=100')
  expectApiStatus(result, 200, 'GET /jobs')
  return extractArray(result.json)
}

// ctx does not carry the APIRequestContext; apiCall needs it. The recorder has no
// reference to it either, so a tiny module-scoped carrier is populated by withG5d.
// (Avoids threading request through every B-step helper.)
let activeRequest: APIRequestContext | null = null
function ctxTokenRequest(): APIRequestContext {
  if (activeRequest === null) throw new Error('G5-D harness: APIRequestContext 未绑定')
  return activeRequest
}

async function fetchJob(
  ctx: Ctx,
  token: string,
  jobId: string,
): Promise<{ status: number; job: Record<string, unknown>; raw: unknown }> {
  const result = await apiCall(ctx.recorder, ctxTokenRequest(), token, `/jobs/${encodeURIComponent(jobId)}`, {
    extraHeaders: CONTEXT_HEADERS,
  })
  expectApiStatus(result, 200, `GET /jobs/${jobId}`)
  const job = unwrapJob(result.json)
  expect(job, `GET /jobs/${jobId} 响应不是对象`).not.toBeNull()
  return { status: result.status, job: job as Record<string, unknown>, raw: result.json }
}

async function fetchSessionDetail(
  ctx: Ctx,
  token: string,
  sessionId: string,
  label: string,
): Promise<{ json: unknown; usage: UsageScan; keyPaths: string[] }> {
  const result = await apiCall(
    ctx.recorder,
    ctxTokenRequest(),
    token,
    `/chat/sessions/${encodeURIComponent(sessionId)}`,
    { extraHeaders: SESSION_HEADERS },
  )
  expectApiStatus(result, 200, `${label}: GET /chat/sessions/${sessionId}`)
  const usage = scanUsageNumbers(result.json)
  const keyPaths = collectKeyPaths(result.json, (key) => key === 'context_assembly')
  expect(usage.positive, `${label}: 会话详情泄露正数 usage ${JSON.stringify(usage.positive)}`).toEqual([])
  expect(keyPaths, `${label}: 会话详情泄露 context_assembly`).toEqual([])
  return { json: result.json, usage, keyPaths }
}

async function waitForFunction<T>(
  page: Page,
  probe: () => Promise<T | null>,
  timeoutMs: number,
  intervalMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value !== null) return value
    } catch (error) {
      lastError = error
    }
    await sleep(page, intervalMs)
  }
  throw new Error(
    `G5-D 等待超时（${timeoutMs}ms）：${label}${lastError === null ? '' : `；最后错误：${String(lastError)}`}`,
  )
}

async function waitForNewJob(
  ctx: Ctx,
  token: string,
  beforeJobs: unknown[],
  preferredJobId: string | null,
  page: Page,
  timeoutMs = 30_000,
): Promise<{ jobId: string; job: Record<string, unknown> }> {
  if (preferredJobId !== null) {
    const explicit = await fetchJob(ctx, token, preferredJobId).catch(() => null)
    if (explicit !== null && jobIdOf(explicit.job) !== null) {
      return { jobId: preferredJobId, job: explicit.job }
    }
  }
  const known = new Set(beforeJobs.map(jobIdentity))
  const found = await waitForFunction(
    page,
    async () => {
      const jobs = await getJobs(ctx, token)
      const fresh = jobs.filter((job) => !known.has(jobIdentity(job)))
      if (fresh.length === 0) return null
      const job = fresh[0]
      const id = jobIdOf(job)
      if (id === null) return null
      const detail = await fetchJob(ctx, token, id).catch(() => null)
      return { jobId: id, job: detail?.job ?? (isRecord(job) ? job : {}) }
    },
    timeoutMs,
    1_000,
    '等待真实后端创建新 job',
  )
  return found
}

async function waitForJobStatus(
  ctx: Ctx,
  token: string,
  jobId: string,
  predicate: (status: string, job: Record<string, unknown>) => boolean,
  page: Page,
  timeoutMs: number,
  label: string,
): Promise<{ job: Record<string, unknown>; status: string }> {
  return waitForFunction(
    page,
    async () => {
      const { job } = await fetchJob(ctx, token, jobId)
      const status = trimmedString(job.status) ?? ''
      return predicate(status, job) ? { job, status } : null
    },
    timeoutMs,
    1_500,
    label,
  )
}

async function attemptChatSend(
  frame: FrameLocator,
  page: Page,
  recorder: Recorder,
  query: string,
  freshRequestCheck: () => number,
): Promise<{ response: Response | null; dialogOpened: boolean }> {
  const input = frame.getByTestId('chat-input')
  await expect(input).toBeVisible({ timeout: 20_000 })
  await expect(input).toBeEnabled({ timeout: 20_000 })
  await input.click()
  await input.fill(query)
  const send = frame.getByTestId('chat-send')
  await expect(send).toBeEnabled({ timeout: 30_000 })
  const chatResponsePromise = page
    .waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === projectApiPath(env, '/chat'),
      { timeout: 60_000 },
    )
    .then((response) => ({ kind: 'response' as const, response }))
    .catch(() => null)
  const dialogPromise = frame
    .getByTestId('egress-consent-dialog')
    .waitFor({ state: 'visible', timeout: 60_000 })
    .then(() => ({ kind: 'dialog' as const }))
    .catch(() => null)
  recorder.mark('chat-send-clicked', { queryLength: query.length })
  await send.click()
  const outcome = await Promise.race([chatResponsePromise, dialogPromise])
  if (outcome === null) throw new Error('G5-D: 发送后既无 POST /chat 响应也未出现 consent 对话框')
  if (outcome.kind === 'dialog') {
    await sleep(page, 1_200)
    expect(
      freshRequestCheck(),
      'consent 漂移打开对话框时不得已经/仍然发出 POST /chat',
    ).toBe(0)
    const dialog = frame.getByTestId('egress-consent-dialog')
    await dialog.getByTestId('egress-consent-cancel').click()
    await expect(dialog).toBeHidden({ timeout: 10_000 })
    recorder.mark('consent-dialog-blocked-send')
    return { response: null, dialogOpened: true }
  }
  recorder.mark('chat-response', {
    status: outcome.response.status(),
    requestId: outcome.response.headers()['x-request-id'] ?? null,
  })
  return { response: outcome.response, dialogOpened: false }
}

async function waitVisibleErrorDom(
  frame: FrameLocator,
  page: Page,
  timeoutMs = 30_000,
): Promise<{ code: string; testId: string | null }> {
  const ids = [
    'rdlens-target-send-error',
    'chat-error',
    'writing-submit-error',
    'writing-compose-error',
  ]
  return waitForFunction(
    page,
    async () => {
      for (const id of ids) {
        const loc = frame.getByTestId(id)
        const count = await loc.count().catch(() => 0)
        for (let index = 0; index < count; index += 1) {
          const item = loc.nth(index)
          if (!(await item.isVisible().catch(() => false))) continue
          const code = (await item.getAttribute('data-error-code')) ?? ''
          if (code.length > 0) return { code, testId: id }
        }
      }
      return null
    },
    timeoutMs,
    300,
    '等待带 data-error-code 的稳定错误 DOM',
  )
}

function stableErrorAssertion(responseCode: string | null, domCode: string, label: string): void {
  expect(domCode.length, `${label}: UI 稳定错误码不得为空`).toBeGreaterThan(0)
  if (responseCode !== null) {
    expect(domCode, `${label}: UI 错误码应等于后端返回的稳定码（响应=${responseCode}）`).toBe(
      responseCode,
    )
  } else {
    expect(
      domCode,
      `${label}: 后端未给结构化 code 时 UI 也应显示稳定码（收到 ${domCode}）`,
    ).toMatch(/^(http_\d{3}|[a-z][a-z0-9_]{2,})$/)
  }
}

async function openConversationHistory(frame: FrameLocator, page: Page): Promise<void> {
  await closeRightPaneIfOpen(frame)
  const trigger = frame.getByTestId('rdlens-target-history-trigger')
  await expect(trigger).toBeVisible({ timeout: 20_000 })
  await expect(trigger).toBeEnabled({ timeout: 30_000 })
  await trigger.click()
  await expect(frame.getByTestId('rdlens-target-conversation-history')).toBeVisible({
    timeout: 30_000,
  })
  await page.waitForTimeout(300)
}

async function openRestrictedConversation(
  frame: FrameLocator,
  page: Page,
  recorder: Recorder,
): Promise<void> {
  await openConversationHistory(frame, page)
  const titlePattern = env.b4SessionTitle
    ? new RegExp(escapeRegExp(env.b4SessionTitle))
    : /受限|Restricted/
  const history = frame.getByTestId('rdlens-target-conversation-history')
  const candidates = history.getByTestId('rdlens-target-conversation-item')
  const matching = candidates.filter({ hasText: titlePattern })
  const count = await matching.count()
  if (count === 0) {
    const titles = await candidates.allInnerTexts().catch(() => [])
    throw new Error(
      `G5-D B4 fixture：会话历史里找不到受限会话（标题正则 ${String(titlePattern)}；现有：${JSON.stringify(titles)}）。` +
        ' 可设 RD_E2E_G5D_RESTRICTED_SESSION_TITLE 指定标题；不得 mock 后端。',
    )
  }
  recorder.mark('restricted-history-candidates', { count })
  await matching.first().click()
  await expect(frame.getByTestId('rdlens-target-conversation-title')).toBeVisible({
    timeout: 30_000,
  })
  await expect(frame.locator('[data-testid="chat-restricted-message"]').first()).toBeVisible({
    timeout: 45_000,
  })
  await page.waitForTimeout(800)
}

async function baselineAudit(ctx: Ctx, token: string, label: string): Promise<AuditEvent[]> {
  const result = await fetchAudit(
    ctx.recorder,
    ctxTokenRequest(),
    token,
    { limit: 200 },
    label,
  )
  return result.json?.events ?? []
}

async function openTasksPanel(frame: FrameLocator, page: Page): Promise<void> {
  await closeRightPaneIfOpen(frame)
  await openRightPaneTasks(frame)
  await page.waitForTimeout(300)
}

async function waitTaskItemStatus(
  frame: FrameLocator,
  page: Page,
  jobId: string,
  wanted: string[],
  timeoutMs: number,
  label: string,
  failOnTerminalEarly = false,
): Promise<{ item: Locator; status: string }> {
  return waitForFunction(
    page,
    async () => {
      const item = frame
        .locator('[data-testid="rdlens-target-task-item"]')
        .filter({ hasText: jobId })
        .first()
      if (!(await item.count().catch(() => 0))) return null
      const status = (await item.getAttribute('data-task-status')) ?? ''
      if (wanted.includes(status)) return { item, status }
      if (failOnTerminalEarly && TERMINAL_JOB_STATUSES.has(status)) {
        throw new Error(`job ${jobId} 在进入 ${wanted.join('/')} 前已进入终态 ${status}`)
      }
      return null
    },
    timeoutMs,
    500,
    label,
  )
}

test.describe.configure({ mode: 'serial' })

test('B1 提交前撤权/consent 漂移 → 稳定错误、无任务、无 usage', async ({ page, request }, testInfo) => {
  test.setTimeout(300_000)
  activeRequest = request
  await withG5d(page, request, testInfo, 'b1', async (ctx) => {
    const { recorder, lifecycle, host } = ctx
    const { frame, token } = host
    const query = `G5-D B1 提交前漂移 ${randomUUID().slice(0, 8)}`
    if (env.b1Mode !== 'invalidate_consent') await selectSourceScope(frame, env, recorder)
    const sessionId = await newTargetConversation(frame, page, env, recorder)
    const modelId = requireG5dValue(
      env.b1ModelId ?? env.b2ModelId ?? env.b3ModelId,
      'RD_E2E_G5D_B1_MODEL_ID（或 B2/B3 MODEL_ID）',
      'B1 真实模型',
    )
    await selectModelAndConsent(frame, page, env, recorder, modelId)

    const jobsBefore = await getJobs(ctx, token)
    const auditBefore = await baselineAudit(ctx, token, 'B1 baseline audit')
    const freshChatCount = (): number =>
      recorder.records.filter(
        (record) =>
          record.phase === 'request' &&
          record.source === 'browser' &&
          record.method === 'POST' &&
          record.path === projectApiPath(env, '/chat') &&
          !hasHeader(record, 'last-event-id'),
      ).length
    const requestsBefore = freshChatCount()
    await expect(frame.getByTestId('chat-input')).toBeEnabled({ timeout: 20_000 })

    await lifecycle.mutate(env.b1Mode, env.sourceId, {})
    recorder.mark('b1-mutated', { mode: env.b1Mode })

    const attempt = await attemptChatSend(frame, page, recorder, query, () => freshChatCount() - requestsBefore)
    const response = attempt.response
    let responseCode: string | null = null
    let domError: { code: string; testId: string | null } | null = null
    if (response === null) {
      expect(env.b1Mode, '只有 consent 漂移可由 UI 同意闸门零发送阻断').toBe('invalidate_consent')
      expect(attempt.dialogOpened, 'B1 consent 模式应出现真实同意对话框或 4xx 拒绝').toBe(true)
    } else {
      const body = await responseJson(response)
      responseCode = responseErrorCodeFromJson(body)
      const summary = briefResponse(response, recorder)
      expect(response.status(), `B1 漂移后提交应被稳定拒绝（非 2xx）：${summary}`).toBeGreaterThanOrEqual(
        400,
      )
      expect(responseCode, 'B1 拒绝响应应带稳定错误码').not.toBeNull()
      domError = await waitVisibleErrorDom(frame, page, 30_000)
      stableErrorAssertion(responseCode, domError.code, 'B1')
      recorder.mark('b1-rejected', {
        status: response.status(),
        responseCode,
        domCode: domError.code,
        domTestId: domError.testId,
      })
    }

    const jobsAfter = await getJobs(ctx, token)
    const newJobs = jobsAfter.filter(
      (job) => !new Set(jobsBefore.map(jobIdentity)).has(jobIdentity(job)),
    )
    expect(newJobs, 'B1 漂移后拒绝不得创建任务').toEqual([])

    const recordAfter = await fetchAudit(
      recorder,
      request,
      token,
      { limit: 200 },
      'B1 post audit',
    )
    const afterEvents = recordAfter.json?.events ?? []
    const added = newEvents(auditBefore, afterEvents)
    const forbiddenAudit = added.filter((event) => {
      const type = String(event.event_type ?? '')
      if (type === 'external_failed') return String(event.status ?? '') !== 'denied'
      return !['external_failed'].includes(type)
    })
    expect(
      forbiddenAudit,
      `B1 拒绝路径不得写入外发/成功类审计事件：${JSON.stringify(forbiddenAudit)}`,
    ).toEqual([])

    if (sessionId !== null) {
      await fetchSessionDetail(ctx, token, sessionId, 'B1')
    } else {
      recorder.mark('b1-session-detail-skipped', { reason: 'session id 不在创建响应中' })
    }

    const dom = await captureDomEvidence(page, recorder, testInfo, 'b1', frame)
    assertNoZeroUsageLabel(dom.domText, 'B1')
    expect(
      recorder.records.filter(
        (record) =>
          record.phase === 'request' &&
          record.source === 'browser' &&
          record.method === 'POST' &&
          record.path === projectApiPath(env, '/chat'),
      ).length,
      'B1 不得出现自动重试 POST /chat',
    ).toBe(requestsBefore + (response === null ? 0 : 1))

    const summaryPath = await writeSummary(testInfo, 'b1', {
      mode: env.b1Mode,
      responseStatus: response?.status() ?? null,
      responseCode,
      domError,
      dialogOpened: attempt.dialogOpened,
      newJobs: newJobs.length,
      newAuditEvents: added,
      sessionId,
      requestsBefore,
      requestsAfter: freshChatCount(),
      lifecycle: recorder.lifecycle,
      steps: recorder.steps,
    })
    recorder.mark('b1-summary', { summaryPath })
    await recorder.flush(testInfo, 'b1')
  })
})

function hasHeader(record: HttpRecord, name: string): boolean {
  const headers = record.requestHeaders ?? {}
  const target = name.toLowerCase()
  return Object.keys(headers).some(
    (key) => key.toLowerCase() === target && (headers[key] ?? '').length > 0,
  )
}

test('B2 运行中取消 → 任务历史/详情/审计/用量正确', async ({ page, request }, testInfo) => {
  test.setTimeout(300_000)
  activeRequest = request
  await withG5d(page, request, testInfo, 'b2', async (ctx) => {
    const { recorder, host } = ctx
    const { frame, token } = host
    const modelId = requireG5dValue(
      env.b2ModelId ?? env.b3ModelId,
      'RD_E2E_G5D_B2_MODEL_ID（或 B3 MODEL_ID）',
      'B2 慢/取消测试模型',
    )
    await selectSourceScope(frame, env, recorder)
    const sessionId = await newTargetConversation(frame, page, env, recorder)
    await selectModelAndConsent(frame, page, env, recorder, modelId)

    const jobsBefore = await getJobs(ctx, token)
    const auditBefore = await baselineAudit(ctx, token, 'B2 baseline audit')
    const query = `G5-D B2 运行中取消 ${randomUUID().slice(0, 8)}`
    const response = await fillDraftAndSend(frame, page, env, recorder, query)
    const body = await responseJson(response)
    expect(
      [200, 202],
      `B2 发送未被接受：${response.status()} ${JSON.stringify(body).slice(0, 600)}`,
    ).toContain(response.status())
    const preferredJobId = deepFindFirst(body, new Set(['job_id', 'jobId']))
    const created = await waitForNewJob(ctx, token, jobsBefore, preferredJobId, page, 30_000)
    const jobId = created.jobId
    recorder.mark('b2-job-created', { jobId, sessionId })

    await openTasksPanel(frame, page)
    const beforeRunning = await waitForFunction(
      page,
      async () => {
        const item = frame
          .locator('[data-testid="rdlens-target-task-item"]')
          .filter({ hasText: jobId })
          .first()
        if (!(await item.count().catch(() => 0))) return null
        const status = (await item.getAttribute('data-task-status')) ?? ''
        if (status === 'running') return { item, status }
        if (TERMINAL_JOB_STATUSES.has(status)) {
          throw new Error(`job ${jobId} 未进入 running 就到达终态 ${status}（fixture 未阻塞上游）`)
        }
        return null
      },
      env.b2SlowTimeoutMs,
      500,
      `等待任务进入 running（${env.b2SlowTimeoutMs}ms）`,
    )
    const taskItem = beforeRunning.item
    await expect(taskItem).toHaveAttribute('data-task-status', 'running')
    const cancelButton = frame.getByTestId(`rdlens-target-task-cancel-${jobId}`)
    await expect(cancelButton).toBeVisible({ timeout: 20_000 })
    await expect(cancelButton).toBeEnabled({ timeout: 10_000 })

    const auditAtRun = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, limit: 200 },
      'B2 audit before cancel',
    )
    const preCancelEvents = auditAtRun.json?.events ?? []

    const cancelPath = `/jobs/${encodeURIComponent(jobId)}/cancel`
    const cancelPromise = page.waitForResponse(
      (resp) =>
        resp.request().method() === 'POST' &&
        new URL(resp.url()).pathname === projectApiPath(env, cancelPath),
      { timeout: 30_000 },
    )
    await cancelButton.click()
    const cancelResponse = await cancelPromise
    recorder.mark('b2-cancel-response', {
      status: cancelResponse.status(),
      requestId: cancelResponse.headers()['x-request-id'] ?? null,
    })
    expect(
      [200, 202, 204],
      `B2 取消接口应接受：${cancelResponse.status()}`,
    ).toContain(cancelResponse.status())

    const cancelledItem = await waitForFunction(
      page,
      async () => {
        const item = frame
          .locator('[data-testid="rdlens-target-task-item"]')
          .filter({ hasText: jobId })
          .first()
        if (!(await item.count().catch(() => 0))) return null
        const status = (await item.getAttribute('data-task-status')) ?? ''
        if (status === 'cancelled') return { item, status }
        if (status === 'failed' || status === 'completed') {
          throw new Error(`取消后任务进入非取消终态 ${status}`)
        }
        return null
      },
      60_000,
      500,
      '等待任务在 UI 呈现 cancelled',
    )
    const itemAfterCancel = cancelledItem.item
    await expect(itemAfterCancel).toHaveAttribute('data-task-status', 'cancelled')

    const statusWait = await waitForJobStatus(
      ctx,
      token,
      jobId,
      (status) => status === 'cancelled',
      page,
      60_000,
      '等待 job detail status=cancelled',
    )
    const finalJob = statusWait.job
    const jobUsage = scanUsageNumbers(finalJob)
    expect(
      jobUsage.positive,
      `B2 取消任务详情不得伪造/泄露正数 usage：${JSON.stringify(jobUsage.positive)}`,
    ).toEqual([])

    const details = itemAfterCancel.locator('[data-testid="rdlens-target-task-details"]')
    await details.locator('summary').click()
    await sleep(page, 1_200)
    const itemText = await itemAfterCancel.innerText()
    expect(itemText, '任务项应显示 cancelled 后的稳定信息').toContain(jobId)
    assertNoZeroUsageLabel(itemText, 'B2 task item')

    const afterCancelAudit = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, limit: 200 },
      'B2 audit after cancel',
    )
    const afterEvents = afterCancelAudit.json?.events ?? []
    const afterKeys = new Set(afterEvents.map(eventKey))
    for (const event of preCancelEvents) {
      expect(
        afterKeys.has(eventKey(event)),
        'B2 取消后不得丢失已存在的审计事件',
      ).toBe(true)
    }

    const explicitCancel = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, event_types: ['job.cancelled'], limit: 200 },
      'B2 explicit job.cancelled',
    )
    const cancelEvents = explicitCancel.json?.events ?? []
    for (const event of cancelEvents) {
      expect(
        String(event.event_type),
        'B2 显式 event_types=job.cancelled 应只返回 job.cancelled',
      ).toBe('job.cancelled')
      expect(String(event.job_id), 'B2 job.cancelled 必须绑定该 job').toBe(jobId)
    }
    expect(cancelEvents.length, 'B2 取消后应存在 job.cancelled 审计事件').toBeGreaterThan(0)
    const terminalCancelRows = cancelEvents.filter((event) => String(event.status) === 'cancelled')
    expect(
      terminalCancelRows.length,
      'B2 job.cancelled 终态行必须唯一（双事件/重试去重）',
    ).toBe(1)
    const terminalKeys = new Set(
      cancelEvents
        .filter((event) => String(event.status) === 'cancelled')
        .map((event) => `${String(event.job_id)}|${String(event.event_type)}|${String(event.status)}`),
    )
    expect(terminalKeys.size, 'B2 终态取消事件必须唯一').toBe(1)
    expect(
      cancelEvents.some((event) => !['cancelling', 'cancelled'].includes(String(event.status))),
      `B2 job.cancelled 只能有 cancelling/cancelled 状态：${JSON.stringify(cancelEvents)}`,
    ).toBe(false)

    const explicitFailed = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, event_types: ['job.failed'], limit: 200 },
      'B2 explicit job.failed',
    )
    const jobFailedForJob = (explicitFailed.json?.events ?? []).filter(
      (event) => event.job_id === jobId && String(event.event_type) === 'job.failed',
    )
    expect(jobFailedForJob, 'B2 成功取消不应留下 job.failed 终态事件').toEqual([])

    if (sessionId !== null) {
      await fetchSessionDetail(ctx, token, sessionId, 'B2')
    }

    const dom = await captureDomEvidence(page, recorder, testInfo, 'b2', frame)
    assertNoZeroUsageLabel(dom.domText, 'B2')

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(frame.getByTestId('rdlens-target-shell')).toBeVisible({ timeout: 90_000 })
    await expect(frame.getByTestId('rdlens-target-main')).toBeVisible({ timeout: 30_000 })
    await openTasksPanel(frame, page)
    const afterReload = await waitTaskItemStatus(
      frame,
      page,
      jobId,
      ['cancelled'],
      60_000,
      '刷新后任务历史仍显示 cancelled',
      true,
    )
    const reloadText = await afterReload.item.innerText()
    assertNoZeroUsageLabel(reloadText, 'B2 after refresh')
    await captureDomEvidence(page, recorder, testInfo, 'b2', frame)
    recorder.mark('b2-refreshed', { status: afterReload.status, jobId })

    const summaryPath = await writeSummary(testInfo, 'b2', {
      jobId,
      sessionId,
      initialJobStatus: trimmedString(created.job.status) ?? null,
      finalJobStatus: trimmedString(finalJob.status) ?? null,
      usageValues: jobUsage.values,
      cancelEventStatuses: cancelEvents.map((event) => event.status),
      terminalCancelRows: terminalCancelRows.length,
      preCancelAuditCount: preCancelEvents.length,
      afterCancelAuditCount: afterEvents.length,
      baselineAuditCount: auditBefore.length,
      reloadedStatus: afterReload.status,
      lifecycle: recorder.lifecycle,
      steps: recorder.steps,
    })
    recorder.mark('b2-summary', { summaryPath })
    await recorder.flush(testInfo, 'b2')
  })
})

test('B3 已发送失败 → outcome_unknown 确认、确定性 failed 无重试、unknown usage、审计 external_*', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000)
  activeRequest = request
  await withG5d(page, request, testInfo, 'b3', async (ctx) => {
    const { recorder, host } = ctx
    const { frame, token } = host
    const modelId = requireG5dValue(
      env.b3ModelId ?? env.b2ModelId,
      'RD_E2E_G5D_B3_MODEL_ID（或 B2 MODEL_ID）',
      'B3 确定性失败模型/上游',
    )
    const sessionId = await newTargetConversation(frame, page, env, recorder)
    await selectModelAndConsent(frame, page, env, recorder, modelId)
    const jobsBefore = await getJobs(ctx, token)
    const auditBefore = await baselineAudit(ctx, token, 'B3 baseline audit')
    const query = `G5-D B3 已发送失败 ${randomUUID().slice(0, 8)}`
    const response = await fillDraftAndSend(frame, page, env, recorder, query)
    const body = await responseJson(response)
    expect(
      [200, 202],
      `B3 已发送失败路径应先被接受/已发送：HTTP ${response.status()} ${JSON.stringify(body).slice(0, 600)}`,
    ).toContain(response.status())
    const preferredJobId = deepFindFirst(body, new Set(['job_id', 'jobId']))
    const created = await waitForNewJob(ctx, token, jobsBefore, preferredJobId, page, 30_000)
    const jobId = created.jobId

    const terminal = await waitForJobStatus(
      ctx,
      token,
      jobId,
      (status) => TERMINAL_JOB_STATUSES.has(status),
      page,
      120_000,
      '等待 B3 job 到终态',
    )
    expect(
      terminal.status,
      `B3 fixture 应产生确定性 failed，实际 ${terminal.status}`,
    ).toBe('failed')
    const finalJob = terminal.job
    const failureCode = ((): string | null => {
      for (const key of ['failure_code', 'error_code', 'code']) {
        const value = trimmedString(finalJob[key])
        if (value !== null) return value
      }
      return extractErrorCode(finalJob)
    })()
    expect(failureCode, 'B3 确定性 failed 应有稳定 failure_code/error_code').not.toBeNull()
    const retryFields = ['retry_count', 'retryCount', 'attempts', 'attempt_count'] as const
    const retryValues = Object.fromEntries(
      retryFields
        .map((key) => [key, typeof finalJob[key] === 'number' ? (finalJob[key] as number) : null])
        .filter(([, value]) => value !== null),
    )
    const jobUsage = scanUsageNumbers(finalJob)
    expect(
      jobUsage.positive,
      `B3 失败 job 详情不得包含正数 usage：${JSON.stringify(jobUsage.positive)}`,
    ).toEqual([])

    const confirmation = await waitForFunction(
      page,
      async () => {
        const status = frame.locator('[data-testid="research-submission-status"]:visible').first()
        if (await status.count().catch(() => 0)) {
          const kind = (await status.getAttribute('data-kind')) ?? ''
          if (kind === 'outcome_unknown') {
            return { kind: 'submission_status' as const, code: kind, text: await status.innerText().catch(() => '') }
          }
        }
        const chatError = frame.getByTestId('chat-error')
        const count = await chatError.count().catch(() => 0)
        for (let index = 0; index < count; index += 1) {
          const item = chatError.nth(index)
          if (!(await item.isVisible().catch(() => false))) continue
          const code = (await item.getAttribute('data-error-code')) ?? ''
          if (/outcome_unknown|external_outcome_unknown|unknown/.test(code)) {
            return { kind: 'chat_error' as const, code, text: await item.innerText().catch(() => '') }
          }
        }
        return null
      },
      60_000,
      500,
      '等待 UI 显示 outcome_unknown 确认',
    )

    await sleep(page, env.b3SettleMs)
    const chatPosts = recorder.records.filter(
      (record) =>
        record.phase === 'request' &&
        record.source === 'browser' &&
        record.method === 'POST' &&
        record.path === projectApiPath(env, '/chat'),
    )
    const freshChatPosts = chatPosts.filter((record) => !hasHeader(record, 'last-event-id'))
    expect(
      freshChatPosts.length,
      'B3 已发送失败不得自动重试 POST /chat（只允许 1 次初始发送）',
    ).toBe(1)
    expect(
      freshChatPosts[0]?.requestHeaders !== undefined &&
        hasHeader(freshChatPosts[0], 'idempotency-key'),
      'B3 初始发送必须携带 Idempotency-Key',
    ).toBe(true)

    const jobsAfterSettle = await getJobs(ctx, token)
    const expectedJobIds = new Set(
      [...jobsBefore.map(jobIdentity), jobId].map((value) => value),
    )
    const unexpectedJobs = jobsAfterSettle.filter(
      (job) => !expectedJobIds.has(jobIdentity(job)),
    )
    expect(unexpectedJobs, 'B3 失败后不得自动创建新 job/重试任务').toEqual([])

    const stable = await fetchJob(ctx, token, jobId)
    expect(trimmedString(stable.job.status)).toBe('failed')
    const stableFailureCode = ((): string | null => {
      for (const key of ['failure_code', 'error_code', 'code']) {
        const value = trimmedString(stable.job[key])
        if (value !== null) return value
      }
      return extractErrorCode(stable.job)
    })()
    expect(stableFailureCode, 'B3 settle 后 failure_code 必须保持确定性').toBe(failureCode)
    const stableRetryValues = Object.fromEntries(
      retryFields
        .map((key) => [
          key,
          typeof stable.job[key] === 'number' ? (stable.job[key] as number) : null,
        ])
        .filter(([, value]) => value !== null),
    )
    expect(stableRetryValues, 'B3 settle 后重试计数不得增长').toEqual(retryValues)

    let resolvedSessionId = sessionId
    if (resolvedSessionId === null) {
      resolvedSessionId = deepFindFirst(stable.job, new Set(['session_id']))
    }
    if (resolvedSessionId !== null) {
      await fetchSessionDetail(ctx, token, resolvedSessionId, 'B3')
    }

    const dom = await captureDomEvidence(page, recorder, testInfo, 'b3', frame)
    assertNoZeroUsageLabel(dom.domText, 'B3')

    const afterAudit = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, limit: 200 },
      'B3 default audit by job',
    )
    const defaultEvents = afterAudit.json?.events ?? []
    const defaultTypes = new Set(defaultEvents.map((event) => String(event.event_type ?? '')))
    expect(
      [...defaultTypes].some(
        (type) => type === 'external_failed' || type === 'external_outcome_unknown',
      ),
      `B3 审计应包含 external_failed 或 external_outcome_unknown：${JSON.stringify([...defaultTypes])}`,
    ).toBe(true)
    expect(
      defaultTypes.has('external_completed'),
      'B3 已发送失败审计不得声称 external_completed',
    ).toBe(false)
    expect(
      scanUsageNumbers(afterAudit.json).positive,
      'B3 审计 token_usage 不得伪造正数 usage',
    ).toEqual([])

    const explicitFailed = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, event_types: ['job.failed'], limit: 200 },
      'B3 explicit job.failed',
    )
    const jobFailedEvents = (explicitFailed.json?.events ?? []).filter(
      (event) => String(event.event_type) === 'job.failed',
    )
    expect(jobFailedEvents.length, 'B3 确定性 failed 应有 job.failed 审计').toBeGreaterThan(0)
    expect(
      jobFailedEvents.some((event) => String(event.status) === 'failed'),
      `B3 job.failed 终态应为 failed：${JSON.stringify(jobFailedEvents)}`,
    ).toBe(true)
    expect(
      jobFailedEvents.filter((event) => String(event.job_id) === jobId).length,
      'B3 job.failed 应绑定该 job',
    ).toBeGreaterThan(0)

    const explicitCancel = await fetchAudit(
      recorder,
      request,
      token,
      { job_id: jobId, event_types: ['job.cancelled'], limit: 200 },
      'B3 explicit job.cancelled',
    )
    expect(
      (explicitCancel.json?.events ?? []).filter(
        (event) => event.job_id === jobId && String(event.event_type) === 'job.cancelled',
      ),
      'B3 失败路径不得写入 job.cancelled',
    ).toEqual([])

    const addedAfterBaseline = newEvents(auditBefore, afterAudit.json?.events ?? [])
    const summaryPath = await writeSummary(testInfo, 'b3', {
      jobId,
      sessionId: resolvedSessionId,
      status: 'failed',
      failureCode,
      retryValues,
      jobUsageValues: jobUsage.values,
      outcomeConfirmation: confirmation,
      freshChatPosts: freshChatPosts.length,
      chatIdempotencyHeaders: freshChatPosts.map((record) => record.requestHeaders?.['idempotency-key'] ?? null),
      auditEventTypes: [...defaultTypes],
      defaultAuditEvents: defaultEvents,
      addedAfterBaseline,
      lifecycle: recorder.lifecycle,
      steps: recorder.steps,
    })
    recorder.mark('b3-summary', { summaryPath })
    await recorder.flush(testInfo, 'b3')
  })
})

test('B4 受限 detail/SSE/lookup 无真实 usage，UI 不显示 0 in / 0 out', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000)
  activeRequest = request
  await withG5d(page, request, testInfo, 'b4', async (ctx) => {
    const { recorder, host } = ctx
    const { frame, token } = host
    const restrictedSessionId = requireG5dValue(
      env.b4SessionId,
      'RD_E2E_G5D_RESTRICTED_SESSION_ID',
      'B4 真实受限会话',
    )
    const lookupToken = requireG5dValue(
      env.b4LookupToken,
      'RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN',
      'B4 受限 submission lookup',
    )
    const sseFixture = loadRestrictedSseFixture(
      env.b4SseFixturePath,
      'RD_E2E_G5D_RESTRICTED_SSE_FIXTURE',
    )

    // 1) 打开真实受限会话 UI。
    await openRestrictedConversation(frame, page, recorder)
    const titleText = await frame.getByTestId('rdlens-target-conversation-title').innerText().catch(() => '')
    const restrictedHint = await frame.locator('[data-testid="chat-restricted-message"]').allInnerTexts()
    const domBefore = await captureDomEvidence(page, recorder, testInfo, 'b4', frame)
    assertNoZeroUsageLabel(domBefore.domText, 'B4 initial restricted conversation')
    expect(restrictedHint.length, 'B4 受限会话 UI 应显示受限提示').toBeGreaterThan(0)

    // 2) 受限 detail（带 session contract + context-execution 头）无真实 usage、无 context_assembly。
    const detail = await apiCall(
      recorder,
      request,
      token,
      `/chat/sessions/${encodeURIComponent(restrictedSessionId)}`,
      { extraHeaders: SESSION_HEADERS },
    )
    expectApiStatus(detail, 200, 'B4 restricted detail')
    const detailUsage = scanUsageNumbers(detail.json)
    expect(
      detailUsage.positive,
      `B4 受限 detail 泄露正数 usage：${JSON.stringify(detailUsage.positive)}`,
    ).toEqual([])
    const detailKeyPaths = collectKeyPaths(detail.json, (key) => FORBIDDEN_RESTRICTED_KEYS.has(key))
    expect(detailKeyPaths, 'B4 受限 detail 不得带 context_assembly/敏感键').toEqual([])
    const modelCallsPaths = collectKeyPaths(detail.json, (key) => key === 'model_calls')
    expect(modelCallsPaths.length, 'B4 受限 detail 应保留 model_calls').toBeGreaterThan(0)
    const detailMessages = extractArray(detail.json).filter(isRecord)
    const restrictedRows = detailMessages.filter(
      (message) => message.record_visibility === 'restricted',
    )
    expect(restrictedRows.length, 'B4 受限会话 detail 应包含受限消息行').toBeGreaterThan(0)
    for (const row of restrictedRows) {
      const rowUsage = scanUsageNumbers(row)
      expect(rowUsage.positive, 'B4 受限消息行不得含正数 usage').toEqual([])
    }

    // 3) 受限 submission lookup 无真实 usage。
    const lookup = await apiCall(
      recorder,
      request,
      token,
      `/chat/sessions/${encodeURIComponent(restrictedSessionId)}/submissions/${encodeURIComponent(lookupToken)}`,
      { extraHeaders: SESSION_HEADERS },
    )
    expectApiStatus(lookup, 200, 'B4 restricted submission lookup')
    const lookupUsage = scanUsageNumbers(lookup.json)
    expect(
      lookupUsage.positive,
      `B4 受限 lookup 泄露正数 usage：${JSON.stringify(lookupUsage.positive)}`,
    ).toEqual([])
    const lookupKeyPaths = collectKeyPaths(lookup.json, (key) => FORBIDDEN_RESTRICTED_KEYS.has(key))
    expect(lookupKeyPaths, 'B4 受限 lookup 不得带 context_assembly/敏感键').toEqual([])

    // 4) 受限 SSE（初始 + Last-Event-ID replay）。
    const ssePath = sseFixture.path ?? '/chat'
    const baseSseHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Research-Contract': 'c05-v1',
      ...SESSION_HEADERS,
      'Idempotency-Key': sseFixture.idempotency_key ?? `g5d-b4-${randomUUID()}`,
      ...(sseFixture.headers ?? {}),
    }
    const initialSse = await recorder.call(request, apiUrl(env, ssePath), {
      method: 'POST',
      headers: baseSseHeaders,
      data: sseFixture.body,
      timeoutMs: 60_000,
    })
    expect(initialSse.status, `B4 restricted SSE 应 200：${initialSse.text.slice(0, 400)}`).toBe(200)
    expect(
      (initialSse.headers['content-type'] ?? '').toLowerCase(),
      'B4 restricted SSE content-type 应为 text/event-stream',
    ).toContain('text/event-stream')
    const initialFrames = parseSseFrames(initialSse.text)
    expect(initialFrames.length, 'B4 restricted SSE 应包含事件帧').toBeGreaterThan(0)
    for (const frame of initialFrames) {
      expect(
        ['answer', 'usage', 'done'],
        `B4 restricted SSE 只允许 answer/usage/done：${JSON.stringify(frame)}`,
      ).toContain(String(frame.type))
    }
    const forbiddenInitial = collectKeyPaths(
      initialFrames,
      (key) => key === 'citations' || key === 'thinking' || key === 'context_report' || key === 'verification' || key === 'degradations' || key === 'context_assembly',
    )
    expect(forbiddenInitial, 'B4 restricted SSE 不得包含真实/敏感字段').toEqual([])
    const usageFrames = initialFrames.filter((frame) => String(frame.type) === 'usage')
    expect(usageFrames.length, 'B4 restricted SSE 应包含 usage 帧（0/0 哨兵）').toBeGreaterThan(0)
    for (const usageFrame of usageFrames) {
      const usageValue = isRecord(usageFrame.usage) ? usageFrame.usage : usageFrame
      const input = typeof usageValue.input_tokens === 'number' ? usageValue.input_tokens : null
      const output = typeof usageValue.output_tokens === 'number' ? usageValue.output_tokens : null
      expect(input, 'B4 restricted SSE usage.input_tokens 应为 0 哨兵').toBe(0)
      expect(output, 'B4 restricted SSE usage.output_tokens 应为 0 哨兵').toBe(0)
    }
    for (const frame of initialFrames.filter((item) => String(item.type) === 'answer')) {
      expect(String(frame.delta ?? ''), 'B4 restricted SSE answer.delta 必须为空').toBe('')
    }
    const initialUsageScan = scanUsageNumbers(initialFrames)
    expect(
      initialUsageScan.positive,
      `B4 restricted SSE 泄露正数 usage：${JSON.stringify(initialUsageScan.positive)}`,
    ).toEqual([])
    const maxEventId = Math.max(
      ...initialFrames
        .map((frame) => Number(frame.event_id))
        .filter((value) => Number.isFinite(value)),
      0,
    )
    expect(maxEventId, 'B4 restricted SSE 帧应带 event_id').toBeGreaterThan(0)
    const cursor = sseFixture.last_event_id !== undefined ? Number(sseFixture.last_event_id) : maxEventId
    expect(Number.isFinite(cursor), 'B4 restricted SSE 重连 cursor 必须是数字').toBe(true)
    const replaySse = await recorder.call(request, apiUrl(env, ssePath), {
      method: 'POST',
      headers: { ...baseSseHeaders, 'Last-Event-ID': String(cursor) },
      data: sseFixture.body,
      timeoutMs: 60_000,
    })
    expect(replaySse.status, `B4 restricted SSE replay 应 200：${replaySse.text.slice(0, 400)}`).toBe(200)
    const replayFrames = parseSseFrames(replaySse.text)
    expect(replayFrames.length, 'B4 restricted SSE replay 应返回事件帧').toBeGreaterThan(0)
    for (const frame of replayFrames) {
      expect(['answer', 'usage', 'done'], `B4 restricted SSE replay 只允许受控帧：${JSON.stringify(frame)}`).toContain(String(frame.type))
      const eventId = Number(frame.event_id)
      if (Number.isFinite(eventId)) {
        expect(eventId, 'B4 restricted SSE replay 不得重放 cursor 及之前事件').toBeGreaterThan(cursor)
      }
    }
    if (cursor >= maxEventId) {
      expect(
        replayFrames.every((frame) => String(frame.type) === 'done'),
        'B4 cursor 已到终态时 restricted SSE replay 应只返回 done',
      ).toBe(true)
    }
    expect(
      scanUsageNumbers(replayFrames).positive,
      'B4 restricted SSE replay 不得含正数 usage',
    ).toEqual([])
    expect(
      collectKeyPaths(
        replayFrames,
        (key) => key === 'citations' || key === 'thinking' || key === 'context_report' || key === 'context_assembly' || key === 'verification' || key === 'degradations',
      ),
      'B4 restricted SSE replay 不得包含真实/敏感字段',
    ).toEqual([])

    // 5) 刷新 / 重连后 UI 仍不显示 `0 in / 0 out`，仍为受限展示。
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(frame.getByTestId('rdlens-target-shell')).toBeVisible({ timeout: 90_000 })
    await expect(frame.getByTestId('rdlens-target-main')).toBeVisible({ timeout: 30_000 })
    await openRestrictedConversation(frame, page, recorder)
    const domAfterReload = await captureDomEvidence(page, recorder, testInfo, 'b4', frame)
    assertNoZeroUsageLabel(domAfterReload.domText, 'B4 after reload')
    expect(
      await frame.locator('[data-testid="chat-restricted-message"]').count(),
      'B4 刷新重连后受限提示仍应存在',
    ).toBeGreaterThan(0)

    const evidenceDir = join(
      dirname(dirname(testInfo.file)),
      '.artifacts',
      'real-backend',
      'g5d',
      'b4',
    )
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(
      join(evidenceDir, 'restricted-sse-initial.json'),
      JSON.stringify({ status: initialSse.status, frames: initialFrames }, null, 2),
    )
    writeFileSync(
      join(evidenceDir, 'restricted-sse-replay.json'),
      JSON.stringify({ status: replaySse.status, cursor, frames: replayFrames }, null, 2),
    )
    writeFileSync(
      join(evidenceDir, 'restricted-detail.json'),
      JSON.stringify(redactForEvidence(detail.json), null, 2),
    )
    writeFileSync(
      join(evidenceDir, 'restricted-lookup.json'),
      JSON.stringify(redactForEvidence(lookup.json), null, 2),
    )

    const summaryPath = await writeSummary(testInfo, 'b4', {
      restrictedSessionId,
      titleText,
      restrictedHintCount: restrictedHint.length,
      detailStatus: detail.status,
      detailUsageValues: detailUsage.values,
      detailModelCallsPaths: modelCallsPaths,
      detailRestrictedRows: restrictedRows.length,
      lookupStatus: lookup.status,
      lookupUsageValues: lookupUsage.values,
      sseStatus: initialSse.status,
      sseFrameTypes: initialFrames.map((frame) => frame.type),
      sseCursor: cursor,
      replayFrameTypes: replayFrames.map((frame) => frame.type),
      initialMaxEventId: maxEventId,
      reloadedDomZeroLabel: !/0\s*in\s*\/\s*0\s*out/i.test(domAfterReload.domText),
      lifecycle: recorder.lifecycle,
      steps: recorder.steps,
    })
    recorder.mark('b4-summary', { summaryPath })
    await recorder.flush(testInfo, 'b4')
  })
})

function redactForEvidence(payload: unknown): unknown {
  return payload
}

test('B5 撤权/冻结版本/consent 变化后 resume → 拒绝/零发送', async ({ page, request }, testInfo) => {
  test.setTimeout(300_000)
  activeRequest = request
  await withG5d(page, request, testInfo, 'b5', async (ctx) => {
    const { recorder, lifecycle, host } = ctx
    const { frame, token } = host
    const noteId = requireG5dValue(
      env.b5NoteId,
      'RD_E2E_G5D_B5_NOTE_ID',
      'B5 真实笔记（备注/Writing 草稿）',
    )
    const modelId = env.b5ModelId ?? env.b2ModelId ?? env.b3ModelId
    if (modelId !== null) {
      await selectModelAndConsent(frame, page, env, recorder, modelId)
    } else {
      recorder.mark('b5-model-not-selected', {
        note: '使用环境预置的已确认模型/同意；如需 UI 选择请设 RD_E2E_G5D_B5_MODEL_ID',
      })
    }
    const jobsBefore = await getJobs(ctx, token)
    const auditBefore = await baselineAudit(ctx, token, 'B5 baseline audit')

    // 打开真实 writing 入口并进入 compose 对话框（不发送）。
    await closeRightPaneIfOpen(frame)
    await frame.getByTestId('rdlens-target-outcomes-trigger').click()
    await expect(frame.getByTestId('rdlens-target-outcomes-panel')).toBeVisible({ timeout: 20_000 })
    await expect(frame.getByTestId(`note-catalog-row-${noteId}`)).toBeVisible({ timeout: 30_000 })
    await frame.getByTestId(`note-open-${noteId}`).click()
    await expect(frame.getByTestId('note-editor')).toBeVisible({ timeout: 20_000 })
    const writeFull = frame.getByTestId('note-editor-write-full')
    await expect(writeFull).toBeVisible({ timeout: 20_000 })
    await expect(writeFull).toBeEnabled({ timeout: 30_000 })
    await writeFull.click()
    await expect(frame.getByTestId('writing-compose-dialog')).toBeVisible({ timeout: 20_000 })
    // resume 优先：已有待续跑分段任务时 UI 显示 `writing-resume-job`；
    // 否则走同一 `POST .../writing`（可按 fixture 预置 resume 态）。
    const resumeButton = frame.getByTestId('writing-resume-job')
    const writingSend = frame.getByTestId('writing-send')
    let writingEntry: 'resume-job' | 'send' = 'send'
    await waitForFunction(
      page,
      async () => {
        for (const [testId, entry] of [
          ['writing-resume-job', 'resume-job'],
          ['writing-send', 'send'],
        ] as const) {
          const candidate = frame.getByTestId(testId)
          if (
            (await candidate.isVisible().catch(() => false)) &&
            (await candidate.isEnabled().catch(() => false))
          ) {
            return { testId, entry }
          }
        }
        return null
      },
      45_000,
      400,
      '等待 writing 发送/恢复按钮可用',
    )
    if (await resumeButton.isVisible().catch(() => false)) {
      writingEntry = 'resume-job'
    } else {
      await expect(writingSend).toBeVisible({ timeout: 20_000 })
      await expect(writingSend).toBeEnabled({ timeout: 45_000 })
    }
    recorder.mark('b5-writing-entry', { entry: writingEntry })

    await lifecycle.mutate(env.b5Mode, env.b5SourceId ?? env.sourceId, {})
    recorder.mark('b5-mutated', { mode: env.b5Mode })

    const beforeEachWriting = recorder.records.filter(
      (record) =>
        record.phase === 'request' &&
        record.method === 'POST' &&
        record.path.endsWith('/writing'),
    ).length
    const writingResponsePromise = page
      .waitForResponse(
        (resp) =>
          resp.request().method() === 'POST' &&
          new URL(resp.url()).pathname.endsWith('/writing') &&
          pathIncludes(resp.url(), '/chat/sessions/'),
        { timeout: 60_000 },
      )
      .then((response) => ({ kind: 'response' as const, response }))
      .catch(() => null)
    const consentDialogPromise = frame
      .getByTestId('egress-consent-dialog')
      .waitFor({ state: 'visible', timeout: 60_000 })
      .then(() => ({ kind: 'dialog' as const }))
      .catch(() => null)
    recorder.mark('writing-send-clicked', { entry: writingEntry })
    if (writingEntry === 'resume-job') await resumeButton.click()
    else await writingSend.click()
    const outcome = await Promise.race([writingResponsePromise, consentDialogPromise])
    if (outcome === null) throw new Error('B5: 点击写作发送后既无 POST .../writing 响应也无 consent 对话框')
    let responseStatus: number | null = null
    let responseCode: string | null = null
    let domError: { code: string; testId: string | null } | null = null
    let dialogBlocked = false
    if (outcome.kind === 'dialog') {
      await sleep(page, 1_200)
      dialogBlocked = true
      expect(
        recorder.records.filter(
          (record) =>
            record.phase === 'request' &&
            record.method === 'POST' &&
            record.path.endsWith('/writing'),
        ).length,
        'B5 consent 对话框阻断时不得已发送 POST .../writing',
      ).toBe(beforeEachWriting)
      const dialog = frame.getByTestId('egress-consent-dialog')
      await dialog.getByTestId('egress-consent-cancel').click()
      await expect(dialog).toBeHidden({ timeout: 10_000 })
      recorder.mark('b5-consent-dialog-blocked')
    } else {
      const response = outcome.response
      responseStatus = response.status()
      const body = await responseJson(response)
      responseCode = responseErrorCodeFromJson(body)
      expect(
        responseStatus,
        `B5 漂移后 resume/writing send 应被稳定拒绝（非 2xx）：${briefResponse(response, recorder)}`,
      ).toBeGreaterThanOrEqual(400)
      domError = await waitVisibleErrorDom(frame, page, 30_000)
      stableErrorAssertion(responseCode, domError.code, 'B5')
      recorder.mark('b5-rejected', {
        status: responseStatus,
        responseCode,
        domCode: domError.code,
        domTestId: domError.testId,
      })
    }

    await sleep(page, 2_000)
    const writingRequests = recorder.records.filter(
      (record) =>
        record.phase === 'request' &&
        record.source === 'browser' &&
        record.method === 'POST' &&
        record.path.endsWith('/writing'),
    )
    expect(
      writingRequests.length,
      'B5 拒绝/零发送路径不得自动重试 writing POST',
    ).toBe(beforeEachWriting + (dialogBlocked ? 0 : 1))

    const jobsAfter = await getJobs(ctx, token)
    const newJobs = jobsAfter.filter(
      (job) => !new Set(jobsBefore.map(jobIdentity)).has(jobIdentity(job)),
    )
    expect(newJobs, 'B5 漂移后 resume 零发送/拒绝不得创建任务').toEqual([])

    const afterAudit = await fetchAudit(
      recorder,
      request,
      token,
      { limit: 200 },
      'B5 post audit',
    )
    const added = newEvents(auditBefore, afterAudit.json?.events ?? [])
    const forbiddenAudit = added.filter((event) => {
      const type = String(event.event_type ?? '')
      if (type === 'external_failed') return String(event.status ?? '') !== 'denied'
      return !['external_failed'].includes(type)
    })
    expect(
      forbiddenAudit,
      `B5 漂移拒绝后不得出现外发/成功审计：${JSON.stringify(forbiddenAudit)}`,
    ).toEqual([])
    expect(
      scanUsageNumbers(afterAudit.json).positive,
      'B5 审计 token_usage 不得为正数',
    ).toEqual([])

    const dom = await captureDomEvidence(page, recorder, testInfo, 'b5', frame)
    assertNoZeroUsageLabel(dom.domText, 'B5')

    const summaryPath = await writeSummary(testInfo, 'b5', {
      mode: env.b5Mode,
      noteId,
      modelId,
      writingEntry,
      dialogBlocked,
      responseStatus,
      responseCode,
      domError,
      writingRequests: writingRequests.length,
      newJobs: newJobs.length,
      addedAuditEvents: added,
      lifecycle: recorder.lifecycle,
      steps: recorder.steps,
    })
    recorder.mark('b5-summary', { summaryPath })
    await recorder.flush(testInfo, 'b5')
  })
})

function pathIncludes(url: string, fragment: string): boolean {
  try {
    return new URL(url).pathname.includes(fragment)
  } catch {
    return url.includes(fragment)
  }
}
