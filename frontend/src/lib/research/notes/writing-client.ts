/**
 * Issue #1048 PR7（D2-B4）：写作传输适配层。
 *
 * 权威依据：
 * - 方案 v4 §6.1（两个写作入口、请求 11 键）、§6.3（读投影）、§8.2（能力）；
 * - 机器契约 `writing_input_v4.request.paths` /
 *   `writing_input_v4.read_projection` / `errors` 节；
 * - #602 会话提交的既有两步传输（202 受理回执 → `Last-Event-ID: 0` attach
 *   SSE），本层只做**写作变体适配**，鉴权/重连/去重语义全部复用
 *   `api.ts::openResearchChatStream`。
 *
 * 传输细节集中在本文件（后端 wire 最终确认时只需改这里）：
 * - POST `.../chat/sessions/{session_id}/writing`（source 变体同构）；
 * - body 为闭合 11 键 writing request；会话身份在路径中；
 * - 头：`X-Research-Session-Contract: research-session-v1`、
 *   `X-Research-Contract: c05-v1`(global)/`v1`(source)、`Idempotency-Key`；
 * - 失败不抛裸异常，统一归一为 `WritingApiError`（不含正文/堆栈）。
 */

import { apiClient } from '@/lib/api/client'
import {
  buildResearchUrl,
  createChatSession,
  getEditorState,
  getResearchChatSession,
  getSourceChatSession,
  openResearchWritingStream,
  researchBearerToken,
  requireResearchGateway,
  type ResearchSessionAcceptReceipt,
} from '../api'
import {
  SESSION_CONTRACT_HEADER,
  SESSION_CONTRACT_VERSION,
  parseEditorResponse,
  parseSessionRef,
  type ResearchSessionRef,
} from '@/lib/research/session-contract'
import { getNoteD2 } from './note-client'
import { normalizeNoteApiError } from './note-client'
import type { ResearchSseEvent } from '@/lib/research/types'
import {
  type WritingAccessState,
  type WritingApiError,
  type WritingCandidate,
  type WritingCandidateMissingSegment,
  type WritingCandidateResult,
  type WritingCandidateSegment,
  type WritingContextMode,
  type WritingChecks,
  type WritingContextAdoptedTurn,
  type WritingContextCapacity,
  type WritingContextDocumentContext,
  type WritingContextExcludedTurn,
  type WritingContextIntegrity,
  type WritingContextProjection,
  type WritingErrorCode,
  type WritingHistoryMode,
  type WritingJobStatus,
  type WritingJobView,
  type WritingNoteVerification,
  type WritingSegmentedReceipt,
  type WritingSessionCreateResult,
  type WritingSelection,
  type WritingSubmissionRequest,
} from './writing-types'

// ── 稳定错误码 ──

const WRITING_ERROR_CODES: ReadonlySet<string> = new Set<WritingErrorCode>([
  'writing_not_available',
  'writing_context_changed',
  'writing_input_unavailable',
  'context_limit_exceeded',
  'submission_intent_conflict',
  'session_contract_unsupported',
  'session_busy',
  'invalid_request',
  'conflict',
  'access_denied',
  'session_not_found',
  'chat_owner_required',
  'generation_failed',
  'writing_segmented_unavailable',
  'writing_submission_conflict',
  'writing_resume_job_not_failed',
  'writing_candidate_not_ready',
  'writing_candidate_unavailable',
  'writing_candidate_target_mismatch',
  'writing_candidate_too_large',
  'consent_required',
  'consent_revoked',
  'consent_scope_changed',
  'policy_denied',
  'source_access_restricted',
  'note_access_restricted',
  'note_revision_conflict',
  'note_snapshot_unavailable',
  'note_dependency_unavailable',
  'consent_scheme_upgrade_required',
  'revision_changed',
  'writing_segment_not_sent',
  'content_restricted',
  'scope_denied',
  'forbidden',
  'writing_access_revoked',
  'consent_expired',
  'selection_version_unavailable',
  'selection_source_unavailable',
  'scope_selected_version_unavailable',
  'scope_selected_source_unavailable',
  'mind_map_version_unavailable',
  'selection_source_restricted',
  'data_egress_disabled',
  'model_disabled',
  'egress_category_not_authorized',
  'task_scope_not_authorized',
  'invalid_response',
  'network_error',
  'unknown_error',
])

/** 稳定错误码守卫：UI 只透传服务端已知码，未知码统一泛化。 */
export function isWritingErrorCode(value: unknown): value is WritingErrorCode {
  return typeof value === 'string' && WRITING_ERROR_CODES.has(value)
}

// ── #1501 P12：分段写作（独立提交 + 候选读回） ──

/** 分段协商头（缺省=旧协议；新 Fork 默认 `auto`，显式 `v1` 才强制分段）。 */
export const WRITING_CONTEXT_HEADER = 'X-Research-Writing-Context'

/** 失败/取消后的显式续跑头（只带此头才会新建 Job）。 */
export const WRITING_RESUME_HEADER = 'X-Research-Writing-Resume'

/** 窄 202 分段回执键集（与 10 键单次回执互斥；`§1.4`）。 */
export const WRITING_SEGMENTED_RECEIPT_KEYS = [
  'schema_version',
  'request_id',
  'generation_id',
  'job_id',
  'plan_ref',
  'segment_count',
  'status',
  'accepted_editor_revision',
] as const

/**
 * 单次 202 受理回执键集（golden：host `writing_submission.WRITING_RECEIPT_KEYS`）。
 *
 * 与窄 202 分段回执的 8 键互斥：本层只用于分流，不重解析单次回执。
 * 服务端为闭合键集；客户端允许新增键（忽略未知键），但 10 个既有键必须齐全。
 */
export const WRITING_SINGLE_RECEIPT_KEYS = [
  'session_ref',
  'draft_token',
  'idempotency_key',
  'acceptance_state',
  'generation_id',
  'generation_state',
  'accepted_editor_revision',
  'editor_intent_hash',
  'submitted_draft_text',
  'context_report',
] as const

/** 候选正文应用上限（D11=8 MiB；客户端同样 fail-closed，不渲染超大正文）。 */
const WRITING_CANDIDATE_MAX_UTF8_BYTES = 8 * 1024 * 1024

const WRITING_JOB_STATUSES: ReadonlySet<string> = new Set<WritingJobStatus>([
  'queued',
  'running',
  'cancelling',
  'cancelled',
  'completed',
  'failed',
])

/** 按会话类型选契约头（与 `openResearchWritingStream` 完全一致）。 */
function writingContractHeader(kind: ResearchSessionRef['kind']): 'c05-v1' | 'v1' {
  return kind === 'global' ? 'c05-v1' : 'v1'
}

/** 新协议读/写共用请求头（复刻 `api.ts` 写作变体；不含 SSE `Accept`）。 */
function writingRequestHeaders(
  sessionRef: ResearchSessionRef,
  accept: 'application/json',
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: accept,
    'X-Research-Contract': writingContractHeader(sessionRef.kind),
    [SESSION_CONTRACT_HEADER]: SESSION_CONTRACT_VERSION,
  }
  const token = researchBearerToken()
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export interface SegmentedWritingSubmitInput {
  readonly projectId: string
  readonly sessionRef: ResearchSessionRef
  /** 冻结的 11 键写作请求（与单次路径逐字节相同）。 */
  readonly request: WritingSubmissionRequest
  readonly idempotencyKey: string
  /** 缺省 `auto`（服务端分类）；`: 'v1'` 强制分段。 */
  readonly contextMode?: WritingContextMode
  /** 显式续跑：只接受 failed/cancelled 的旧 Job id。 */
  readonly resumeJobId?: string | null
  /** 取消/重发时中止探测请求；服务端可能已受理，由原身份重试回放。 */
  readonly signal?: AbortSignal
}

export type SegmentedWritingSubmitResult =
  | { readonly kind: 'single' }
  | { readonly kind: 'segmented'; readonly receipt: WritingSegmentedReceipt }

function invalidWritingResponse(): WritingApiError {
  return writingApiError('invalid_response', { status: 0, retryable: false })
}

function parseSegmentedReceipt(body: unknown): WritingSegmentedReceipt | null {
  if (!isRecord(body) || !hasClosedKeys(body, WRITING_SEGMENTED_RECEIPT_KEYS)) return null
  if (body.schema_version !== 1) return null
  if (!isNonEmptyString(body.request_id)) return null
  if (!isNonEmptyString(body.generation_id)) return null
  if (!isNonEmptyString(body.job_id)) return null
  if (!isNonEmptyString(body.plan_ref)) return null
  if (!isSafeCount(body.segment_count) || body.segment_count < 1) return null
  if (typeof body.status !== 'string' || !WRITING_JOB_STATUSES.has(body.status)) {
    return null
  }
  if (!isSafeCount(body.accepted_editor_revision)) return null
  return {
    schema_version: 1,
    request_id: body.request_id,
    generation_id: body.generation_id,
    job_id: body.job_id,
    plan_ref: body.plan_ref,
    segment_count: body.segment_count,
    status: body.status as WritingJobStatus,
    accepted_editor_revision: body.accepted_editor_revision,
  }
}

/**
 * 独立分段提交（#1501 P12）。
 *
 * 不复用 `openResearchWritingStream` 的 202→SSE 分支（该分支对 10 键回执
 * 闭合校验会拒绝窄回执），也**不 attach SSE**：
 * - 分段：返回窄 202 回执，调用方改为轮询 Job；
 * - `auto` 被服务端分类为单次：返回 `{kind:'single'}`，调用方继续走既有
 *   单次两步传输（同一 idempotency key 的重放是服务端契约允许的）。
 *
 * 头：`X-Research-Session-Contract`、按 kind 的 `X-Research-Contract`、
 * `X-Research-Writing-Context: auto|v1`，续跑再加
 * `X-Research-Writing-Resume: <failed_job_id>`。
 */
export async function submitSegmentedWriting(
  input: SegmentedWritingSubmitInput,
): Promise<SegmentedWritingSubmitResult> {
  const { projectId, sessionRef, request, idempotencyKey } = input
  if (
    !isNonEmptyString(projectId) ||
    !isNonEmptyString(sessionRef.sessionId) ||
    !isNonEmptyString(idempotencyKey)
  ) {
    throw writingApiError('unknown_error', { status: 0 })
  }
  const contextMode = input.contextMode ?? 'auto'
  const streamPath =
    sessionRef.kind === 'source'
      ? `/sources/${sessionRef.sourceId ?? ''}/chat/sessions/${encodeURIComponent(sessionRef.sessionId)}/writing`
      : `/chat/sessions/${encodeURIComponent(sessionRef.sessionId)}/writing`
  const headers = writingRequestHeaders(sessionRef, 'application/json')
  headers['Idempotency-Key'] = idempotencyKey
  headers[WRITING_CONTEXT_HEADER] = contextMode
  const resumeJobId = input.resumeJobId?.trim()
  if (resumeJobId) {
    headers[WRITING_RESUME_HEADER] = resumeJobId
  }
  const url = `${requireResearchGateway()}${buildResearchUrl(projectId, streamPath)}`
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch {
    throw writingApiError('network_error', { status: 0, retryable: true })
  }
  // 单次路径的“既有 Job”重放：`_serve_writing_existing` 对 completed/
  // running 直接回 `text/event-stream`（router.py `_serve_writing_existing`），
  // 即使探测请求带 `Accept: application/json`。这里按 content-type 分流，
  // 把流交回既有单次传输（base 行为），避免 `response.json()` 解析 SSE 失败。
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('text/event-stream')) {
    try {
      await response.body?.cancel?.()
    } catch {
      // 探测流取消是 best-effort；交回既有传输时服务端会再次回放。
    }
    if (!response.ok) {
      throw normalizeWritingHttpFailure(response.status, null)
    }
    return { kind: 'single' }
  }
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    throw normalizeWritingHttpFailure(response.status, body)
  }
  const segmented = parseSegmentedReceipt(body)
  if (segmented !== null) {
    return { kind: 'segmented', receipt: segmented }
  }
  if (isWritingSingleReceipt(body)) {
    return { kind: 'single' }
  }
  throw invalidWritingResponse()
}

/**
 * 单次 202 回执按服务端 golden 键集识别（未知键忽略）。
 *
 * 服务端回执是闭合 10 键（`session_ref` + 9）；这里只要求这 10 键齐全且
 * 关键字段有正确类型，避免把其它 202（例如契约错误体）误判成受理成功。
 */
function isWritingSingleReceipt(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (!WRITING_SINGLE_RECEIPT_KEYS.every((key) => key in value)) return false
  if (!isRecord(value.session_ref)) return false
  if (!isNonEmptyString(value.draft_token)) return false
  if (!isNonEmptyString(value.idempotency_key)) return false
  if (!isNonEmptyString(value.acceptance_state)) return false
  if (!isNonEmptyString(value.generation_id)) return false
  if (!isNonEmptyString(value.generation_state)) return false
  if (!isSafeCount(value.accepted_editor_revision)) return false
  if (!isHex64(value.editor_intent_hash)) return false
  return typeof value.submitted_draft_text === 'string'
}

function parseCandidateNote(value: unknown) {
  if (!isRecord(value) || !hasClosedKeys(value, ['note_id', 'note_revision', 'note_snapshot_hash'])) {
    return null
  }
  if (!isNonEmptyString(value.note_id)) return null
  if (!isSafeCount(value.note_revision) || value.note_revision < 1) return null
  if (!isHex64(value.note_snapshot_hash)) return null
  return {
    note_id: value.note_id,
    note_revision: value.note_revision,
    note_snapshot_hash: value.note_snapshot_hash,
  }
}

function parseCandidateSelection(value: unknown) {
  if (!isRecord(value) || !hasClosedKeys(value, ['start_utf16', 'end_utf16'])) return null
  if (!isSafeCount(value.start_utf16) || !isSafeCount(value.end_utf16)) return null
  if (value.end_utf16 <= value.start_utf16) return null
  return { start_utf16: value.start_utf16, end_utf16: value.end_utf16 }
}

function parseCandidateMissing(value: unknown): WritingCandidateMissingSegment[] | null {
  if (!Array.isArray(value)) return null
  const missing: WritingCandidateMissingSegment[] = []
  for (const item of value) {
    if (!isRecord(item) || !hasClosedKeys(item, ['index', 'reason'])) return null
    if (!isSafeCount(item.index) || !isNonEmptyString(item.reason)) return null
    missing.push({ index: item.index, reason: item.reason })
  }
  return missing
}

function parseCandidateCoverage(value: unknown) {
  if (
    !isRecord(value) ||
    !hasClosedKeys(value, ['complete', 'expected', 'completed', 'missing'])
  ) {
    return null
  }
  if (typeof value.complete !== 'boolean') return null
  if (!isSafeCount(value.expected) || !isSafeCount(value.completed)) return null
  if (value.expected < 1 || value.completed > value.expected) return null
  const missing = parseCandidateMissing(value.missing)
  if (missing === null) return null
  if (value.complete && missing.length > 0) return null
  return {
    complete: value.complete,
    expected: value.expected,
    completed: value.completed,
    missing,
  }
}

function parseCandidateSegments(value: unknown): WritingCandidateSegment[] | null {
  if (!Array.isArray(value)) return null
  const parsed: WritingCandidateSegment[] = []
  for (const [position, item] of value.entries()) {
    if (!isRecord(item)) return null
    // candidate artifact 的 6 键段（`_SEGMENT_KEYS`，writing_candidate.py:173-180）；
    // GET readback 的 completed 段是 5 键（`writing_candidate_readback`，:815-848），
    // 不含 start/end。两种都接受，运行时以 readback 5 键为准。
    const artifactSegment = hasClosedKeys(item, [
      'index',
      'start_utf16',
      'end_utf16',
      'output_ref',
      'output_sha256',
      'state',
    ])
    const readbackSegment = hasClosedKeys(item, [
      'index',
      'state',
      'failure_code',
      'output_ref',
      'output_sha256',
    ])
    if (!artifactSegment && !readbackSegment) return null
    if (!isSafeCount(item.index) || item.index !== position) return null
    if (!isNonEmptyString(item.state)) return null
    if (item.output_ref !== null && !isNonEmptyString(item.output_ref)) return null
    if (item.output_sha256 !== null && !isHex64(item.output_sha256)) return null
    if (artifactSegment) {
      if (!isSafeCount(item.start_utf16) || !isSafeCount(item.end_utf16)) return null
      if (item.end_utf16 <= item.start_utf16) return null
      if (!isNonEmptyString(item.output_ref) || !isHex64(item.output_sha256)) return null
      parsed.push({
        index: item.index,
        state: item.state,
        failure_code: null,
        start_utf16: item.start_utf16,
        end_utf16: item.end_utf16,
        output_ref: item.output_ref,
        output_sha256: item.output_sha256,
      })
      continue
    }
    if (item.failure_code !== null && !isNonEmptyString(item.failure_code)) return null
    parsed.push({
      index: item.index,
      state: item.state,
      failure_code: item.failure_code,
      output_ref: item.output_ref,
      output_sha256: item.output_sha256,
    })
  }
  return parsed
}

/**
 * 解析 `GET .../jobs/{job_id}/writing-candidate`（§2.7）。
 *
 * 只接受按下限校验的只读投影：候选正文/Note/选区/覆盖度/段状态；任何
 * 越界/超大/身份不闭合的响应按 `invalid_response` fail-closed，绝不渲染
 * 半合法候选。
 */
export function parseWritingCandidateReadback(
  raw: unknown,
  expectedJobId?: string,
): WritingCandidateResult {
  if (!isRecord(raw)) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (!isNonEmptyString(raw.job_id)) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (expectedJobId !== undefined && raw.job_id !== expectedJobId) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (typeof raw.status !== 'string' || !WRITING_JOB_STATUSES.has(raw.status)) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  const coverage = parseCandidateCoverage(raw.coverage)
  const segments = parseCandidateSegments(raw.segments)
  if (coverage === null || segments === null) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (raw.candidate === null) {
    const notReady = raw.status !== 'completed'
    return {
      ok: false,
      notReady,
      error: writingApiError(
        notReady ? 'writing_candidate_not_ready' : 'writing_candidate_unavailable',
        { status: 0, retryable: notReady },
      ),
    }
  }
  if (!isRecord(raw.candidate)) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (!hasClosedKeys(raw.candidate, ['ref', 'markdown', 'sha256'])) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  const { ref, markdown, sha256 } = raw.candidate
  if (!isNonEmptyString(ref) || typeof markdown !== 'string' || !isHex64(sha256)) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (markdown.length === 0) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (writingUtf8BytesOf(markdown) > WRITING_CANDIDATE_MAX_UTF8_BYTES) {
    return {
      ok: false,
      error: writingApiError('writing_candidate_too_large', { status: 0, retryable: false }),
      notReady: false,
    }
  }
  const note = parseCandidateNote(raw.note)
  const selection = parseCandidateSelection(raw.selection)
  if (note === null || selection === null) {
    return { ok: false, error: invalidWritingResponse(), notReady: false }
  }
  if (raw.status !== 'completed' || coverage.complete === false) {
    return {
      ok: false,
      notReady: raw.status !== 'completed',
      error: writingApiError('writing_candidate_not_ready', {
        status: 0,
        retryable: raw.status !== 'completed',
      }),
    }
  }
  const candidate: WritingCandidate = {
    job_id: raw.job_id,
    ref,
    markdown,
    sha256,
    note,
    selection,
    coverage,
    segments,
  }
  return { ok: true, candidate }
}

/** 候选正文 UTF-8 字节数（候选可远大于 1 MiB，不能复用 excerpt 的 1 MiB 口径）。 */
function writingUtf8BytesOf(value: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value).length
  return value.length * 3
}

/** `GET .../jobs/{job_id}/writing-candidate`（同样带头；只读投影）。 */
export async function getWritingCandidate(
  projectId: string,
  jobId: string,
  sessionKind: ResearchSessionRef['kind'],
): Promise<WritingCandidateResult> {
  if (!isNonEmptyString(projectId) || !isNonEmptyString(jobId)) {
    return { ok: false, error: writingApiError('unknown_error', { status: 0 }), notReady: false }
  }
  const headers = writingRequestHeaders(
    {
      domain: 'research',
      kind: sessionKind,
      projectId,
      sessionId: '',
      sourceId: null,
    },
    'application/json',
  )
  delete headers['Content-Type']
  let response: Response
  try {
    response = await fetch(
      `${requireResearchGateway()}${buildResearchUrl(
        projectId,
        `/jobs/${encodeURIComponent(jobId)}/writing-candidate`,
      )}`,
      { method: 'GET', headers },
    )
  } catch {
    return {
      ok: false,
      error: writingApiError('network_error', { status: 0, retryable: true }),
      notReady: false,
    }
  }
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    const normalized = normalizeWritingHttpFailure(response.status, body)
    // 读回端点 flag 关闭/不可读时服务端给 404：映射为候选不可用（不冒充会话不存在）。
    const error =
      response.status === 404 && normalized.code === 'session_not_found'
        ? writingApiError('writing_candidate_unavailable', { status: 404, retryable: false })
        : normalized
    return { ok: false, error, notReady: false }
  }
  return parseWritingCandidateReadback(body, jobId)
}

/** `GET .../jobs/{job_id}` 的只读投影（轮询；不把段正文带进 UI）。 */
export async function getWritingJob(
  projectId: string,
  jobId: string,
  sessionKind: ResearchSessionRef['kind'],
): Promise<{ readonly ok: true; readonly job: WritingJobView } | { readonly ok: false; readonly error: WritingApiError }> {
  if (!isNonEmptyString(projectId) || !isNonEmptyString(jobId)) {
    return { ok: false, error: writingApiError('unknown_error', { status: 0 }) }
  }
  const headers = writingRequestHeaders(
    {
      domain: 'research',
      kind: sessionKind,
      projectId,
      sessionId: '',
      sourceId: null,
    },
    'application/json',
  )
  delete headers['Content-Type']
  let response: Response
  try {
    response = await fetch(
      `${requireResearchGateway()}${buildResearchUrl(projectId, `/jobs/${encodeURIComponent(jobId)}`)}`,
      { method: 'GET', headers },
    )
  } catch {
    return { ok: false, error: writingApiError('network_error', { status: 0, retryable: true }) }
  }
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    return { ok: false, error: normalizeWritingHttpFailure(response.status, body) }
  }
  if (!isRecord(body) || !isNonEmptyString(body.job_id)) {
    return { ok: false, error: invalidWritingResponse() }
  }
  if (typeof body.status !== 'string' || !WRITING_JOB_STATUSES.has(body.status)) {
    return { ok: false, error: invalidWritingResponse() }
  }
  return {
    ok: true,
    job: {
      jobId: body.job_id,
      jobType: isNonEmptyString(body.job_type) ? body.job_type : '',
      status: body.status as WritingJobStatus,
      stage: isNonEmptyString(body.stage) ? body.stage : null,
      progress: isSafeCount(body.progress) ? body.progress : 0,
      lastError: isNonEmptyString(body.last_error) ? body.last_error : null,
    },
  }
}

const HISTORY_EXCLUDED_REASONS = new Set<string>([
  'history_scope_excluded',
  'history_budget_excluded',
  'history_authority_excluded',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isSafeCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  )
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function hasClosedKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => key in value)
}

function isWritingApiError(value: unknown): value is WritingApiError {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    WRITING_ERROR_CODES.has(value.code) &&
    typeof value.message === 'string' &&
    typeof value.retryable === 'boolean' &&
    typeof value.status === 'number'
  )
}

function readErrorDetail(error: unknown): Record<string, unknown> | null {
  if (!isRecord(error)) return null
  const response = isRecord(error.response) ? error.response : null
  if (response === null) return null
  const data = response.data
  if (!isRecord(data)) return null
  return isRecord(data.detail) ? data.detail : null
}

function readHttpStatus(error: unknown): number {
  if (!isRecord(error)) return 0
  const response = isRecord(error.response) ? error.response : null
  const status = response?.status
  return typeof status === 'number' ? status : 0
}

function readRequestId(error: unknown, detail: Record<string, unknown> | null): string | undefined {
  if (detail !== null && isNonEmptyString(detail.request_id)) return detail.request_id
  if (!isRecord(error)) return undefined
  const response = isRecord(error.response) ? error.response : null
  const headers = response?.headers
  if (!isRecord(headers)) return undefined
  const value = headers['x-request-id']
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * 状态码兜底推断（仅当服务端未给可识别 detail.code 时）。
 *
 * 不得把 422 一律当容量超限、409 一律当 context changed（review MEDIUM-6）：
 * - 422 → 通用 `invalid_request`（容量语义只由显式 `context_limit_exceeded`）；
 * - 409 → 通用 `conflict`（可重试性保留 detail 的 retryable/状态推断）；
 * - 403 → 通用 `access_denied`（不冒充 owner 会话语义）；
 * - 426 → `session_contract_unsupported`（host 的契约头拒绝状态）。
 */
function inferCodeFromStatus(status: number): WritingErrorCode | null {
  if (status === 0) return 'network_error'
  if (status === 403) return 'access_denied'
  if (status === 404) return 'session_not_found'
  if (status === 409) return 'conflict'
  if (status === 422) return 'invalid_request'
  if (status === 426) return 'session_contract_unsupported'
  if (status === 503) return 'writing_input_unavailable'
  return null
}

function isTransportRetryableStatus(status: number): boolean {
  return status === 0 || status >= 500
}

/**
 * 归一化写作 API 错误（axios/网络/畸形响应）。
 *
 * 只保留稳定码与 request_id；服务端 detail.message 不直接渲染给用户。
 */
export function normalizeWritingApiError(error: unknown): WritingApiError {
  if (isWritingApiError(error)) return error
  const status = readHttpStatus(error)
  const detail = readErrorDetail(error)
  const rawCode = detail !== null && typeof detail.code === 'string' ? detail.code : null
  const code: WritingErrorCode =
    rawCode !== null && WRITING_ERROR_CODES.has(rawCode)
      ? (rawCode as WritingErrorCode)
      : (inferCodeFromStatus(status) ?? 'unknown_error')
  const retryable =
    detail !== null && typeof detail.retryable === 'boolean'
      ? detail.retryable
      : isTransportRetryableStatus(status)
  const requestId = readRequestId(error, detail)
  return {
    code,
    message: detail !== null && typeof detail.message === 'string' ? detail.message : '',
    retryable,
    status,
    ...(requestId !== undefined ? { requestId } : {}),
  }
}

/** 构造 HTTP 状态错误（非 axios 路径的兜底；保持稳定码形状）。 */
export function writingApiError(
  code: WritingErrorCode,
  input: { status?: number; retryable?: boolean; message?: string } = {},
): WritingApiError {
  const status = input.status ?? 0
  return {
    code,
    message: input.message ?? '',
    retryable: input.retryable ?? (status === 0 || status >= 500),
    status,
  }
}

function invalidResponseError(): WritingApiError {
  return writingApiError('invalid_response', { status: 200, retryable: true })
}

/**
 * 从传输层回调的 `(status, body)` 归一化写作 API 错误（共享给编排 hook）。
 *
 * 只接受已知稳定码；未知码按状态兜底（422→invalid_request、409→conflict、
 * 403→access_denied、426→session_contract_unsupported），**不**把容量/上下文
 * 变化文案套到所有同状态错误上；服务端 `retryable` 原样保留。
 */
export function normalizeWritingHttpFailure(
  status: number,
  body: unknown,
): WritingApiError {
  const detail =
    isRecord(body) && isRecord(body.detail) ? body.detail : null
  const rawCode = detail !== null && typeof detail.code === 'string' ? detail.code : null
  const known = rawCode !== null && WRITING_ERROR_CODES.has(rawCode)
  const code: WritingErrorCode = known
    ? (rawCode as WritingErrorCode)
    : (inferCodeFromStatus(status) ?? 'unknown_error')
  const retryable =
    detail !== null && typeof detail.retryable === 'boolean'
      ? detail.retryable
      : isTransportRetryableStatus(status)
  return {
    code,
    message: detail !== null && typeof detail.message === 'string' ? detail.message : '',
    retryable,
    status,
  }
}

// ── 会话创建（客户端预生成 session_id；同 id 重试） ──

export interface CreateWritingSessionInput {
  readonly projectId: string
  readonly sessionId: string
  readonly kind: 'global' | 'source'
  readonly sourceId?: string | null
}

const CREATE_RESPONSE_KEYS = [
  'session_ref',
  'editor_revision',
  'editor_state',
  'state_warnings',
  'created',
  'editor_intent_hash',
] as const

function parseWritingSessionCreateResponse(
  raw: unknown,
  expected: CreateWritingSessionInput,
): WritingSessionCreateResult {
  if (!isRecord(raw) || !hasClosedKeys(raw, CREATE_RESPONSE_KEYS)) {
    return { ok: false, error: invalidResponseError() }
  }
  const refResult = parseSessionRef(raw.session_ref)
  if (!refResult.ok) return { ok: false, error: invalidResponseError() }
  const ref = refResult.value
  if (
    ref.kind !== expected.kind ||
    ref.projectId !== expected.projectId ||
    ref.sessionId !== expected.sessionId ||
    (expected.kind === 'source'
      ? ref.sourceId !== (expected.sourceId ?? null)
      : ref.sourceId !== null)
  ) {
    return { ok: false, error: invalidResponseError() }
  }
  if (
    typeof raw.created !== 'boolean' ||
    !isSafeCount(raw.editor_revision) ||
    !Array.isArray(raw.state_warnings) ||
    !raw.state_warnings.every((entry) => typeof entry === 'string' && entry.length > 0) ||
    !(raw.editor_intent_hash === null || isHex64(raw.editor_intent_hash))
  ) {
    return { ok: false, error: invalidResponseError() }
  }
  return { ok: true, ref, created: raw.created }
}

/**
 * 创建写作目标会话（复用 #602 `POST .../chat/sessions`）。
 *
 * 客户端预生成 `session_id`；网络失败/结果未知时调用方必须用**同一 id**
 * 重试（服务端 201/`created=true` 或 200/`created=false` 均视为同一会话），
 * 禁止重复创建新会话。
 */
export async function createWritingSession(
  input: CreateWritingSessionInput,
): Promise<WritingSessionCreateResult> {
  try {
    const raw = await createChatSession(input.projectId, {
      kind: input.kind,
      sourceId: input.sourceId ?? null,
      sessionId: input.sessionId,
    })
    return parseWritingSessionCreateResponse(raw, input)
  } catch (error) {
    return { ok: false, error: normalizeWritingApiError(error) }
  }
}

// ── 写作提交（两步传输经由 api.openResearchWritingStream） ──

export interface WritingSubmitCallbacks {
  readonly onEvent: (event: ResearchSseEvent) => void
  /** 首步 202 受理回执（已通过身份匹配；只记录/关联 generation_id）。 */
  readonly onAcceptReceipt?: (receipt: ResearchSessionAcceptReceipt) => void
  readonly onHttpError?: (status: number, body: unknown) => void
  readonly onNetworkError?: (error: Error) => void
  readonly onProtocolError?: (reason: string) => void
  readonly onIdleTimeout?: (phase: 'response' | 'idle') => void
  readonly onEnd?: () => void
}

export interface SubmitWritingInput extends WritingSubmitCallbacks {
  readonly projectId: string
  readonly sessionRef: ResearchSessionRef
  /** 冻结的写作请求（11 键；调用方已等到 composer ACK 后才构造）。 */
  readonly request: WritingSubmissionRequest
  /** 同一次写作尝试的重试/attach 必须复用同一幂等键。 */
  readonly idempotencyKey: string
  readonly lastEventId?: number
}

/** 打开写作提交 SSE 流；返回中止函数（仅断开本地读取，不等于取消执行）。 */
export function submitWritingSubmission(
  input: SubmitWritingInput,
): (reason?: 'user_cancel' | 'identity' | 'page_change' | 'terminal_reached') => void {
  const {
    projectId,
    sessionRef,
    request,
    idempotencyKey,
    lastEventId,
    ...callbacks
  } = input
  return openResearchWritingStream({
    protocol: 'research-writing-v1',
    projectId,
    sessionRef,
    request,
    idempotencyKey,
    ...(lastEventId !== undefined ? { lastEventId } : {}),
    ...callbacks,
  })
}

// ── GET /writing-contexts/{generation_id}（实际输入回看） ──

export type WritingContextResult =
  | { readonly ok: true; readonly projection: WritingContextProjection }
  | { readonly ok: false; readonly error: WritingApiError }

const CONTEXT_KEYS = [
  'generation_id',
  'input_id',
  'input_schema_version',
  'input_hash',
  'document_context',
  'history',
  'integrity',
  'capacity',
  'writing_checks',
  'access_state',
] as const

function parseSelectionKind(value: unknown): 'full' | 'range' | null {
  return value === 'full' || value === 'range' ? value : null
}

function parseDocumentContext(value: unknown): WritingContextDocumentContext | null {
  if (!isRecord(value)) return null
  const selectionKind = parseSelectionKind(value.selection_kind)
  if (selectionKind === null) return null
  if (
    typeof value.note_id !== 'string' ||
    !isSafeCount(value.revision) ||
    value.revision < 1 ||
    !isHex64(value.snapshot_hash) ||
    !isHex64(value.selected_text_hash) ||
    !(value.selected_text === null || typeof value.selected_text === 'string')
  ) {
    return null
  }
  const start = value.start_utf16
  const end = value.end_utf16
  if (selectionKind === 'full') {
    if (start !== null || end !== null) return null
  } else if (!isSafeCount(start) || !isSafeCount(end) || start! >= end!) {
    return null
  }
  return {
    note_id: value.note_id,
    revision: value.revision,
    snapshot_hash: value.snapshot_hash,
    selection_kind: selectionKind,
    start_utf16: typeof start === 'number' ? start : null,
    end_utf16: typeof end === 'number' ? end : null,
    selected_text: typeof value.selected_text === 'string' ? value.selected_text : null,
    selected_text_hash: value.selected_text_hash,
  }
}

function parseAdoptedTurn(value: unknown): WritingContextAdoptedTurn | null {
  if (!isRecord(value)) return null
  if (
    typeof value.message_id !== 'string' ||
    (value.role !== 'user' && value.role !== 'assistant') ||
    !(value.text === null || typeof value.text === 'string') ||
    !isHex64(value.text_hash)
  ) {
    return null
  }
  return {
    message_id: value.message_id,
    role: value.role,
    text: typeof value.text === 'string' ? value.text : null,
    text_hash: value.text_hash,
  }
}

function parseExcludedTurn(value: unknown): WritingContextExcludedTurn | null {
  if (!isRecord(value)) return null
  if (
    typeof value.message_id !== 'string' ||
    typeof value.reason !== 'string' ||
    !HISTORY_EXCLUDED_REASONS.has(value.reason)
  ) {
    return null
  }
  return {
    message_id: value.message_id,
    reason: value.reason as WritingContextExcludedTurn['reason'],
  }
}

function parseHistoryMode(value: unknown): WritingHistoryMode | null {
  return value === 'none' || value === 'current' ? value : null
}

function parseCapacity(value: unknown): WritingContextCapacity | null {
  if (!isRecord(value)) return null
  if (
    !isSafeCount(value.input_utf8_bytes) ||
    !isSafeCount(value.envelope_utf8_bytes) ||
    !isSafeCount(value.limit_utf8_bytes) ||
    value.limit_utf8_bytes < 1
  ) {
    return null
  }
  return {
    input_utf8_bytes: value.input_utf8_bytes,
    envelope_utf8_bytes: value.envelope_utf8_bytes,
    limit_utf8_bytes: value.limit_utf8_bytes,
  }
}

function parseIntegrity(value: unknown): WritingContextIntegrity | null {
  if (!isRecord(value)) return null
  if (
    !isHex64(value.document_context_hash) ||
    !isHex64(value.history_hash) ||
    !isHex64(value.envelope_hash)
  ) {
    return null
  }
  return {
    document_context_hash: value.document_context_hash,
    history_hash: value.history_hash,
    envelope_hash: value.envelope_hash,
  }
}

function parseWritingChecks(value: unknown): WritingChecks | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  if (
    value.version !== 1 ||
    !Array.isArray(value.missing_binding_ids) ||
    !value.missing_binding_ids.every((entry) => typeof entry === 'string') ||
    !(value.unavailable_reason === null || typeof value.unavailable_reason === 'string')
  ) {
    return undefined
  }
  return {
    version: 1,
    missing_binding_ids: value.missing_binding_ids as string[],
    unavailable_reason: typeof value.unavailable_reason === 'string' ? value.unavailable_reason : null,
  }
}

/**
 * 严格解析读投影（契约 `read_projection` 10 键闭合）。
 *
 * 受限时只允许 `selected_text`/adopted `text` 为 null（只显示受限状态），
 * 不把冻结正文当作可展示内容。
 */
export function parseWritingContextProjection(raw: unknown): WritingContextResult {
  if (!isRecord(raw) || !hasClosedKeys(raw, CONTEXT_KEYS)) {
    return { ok: false, error: invalidResponseError() }
  }
  const accessState = raw.access_state
  if (accessState !== 'visible' && accessState !== 'restricted') {
    return { ok: false, error: invalidResponseError() }
  }
  const documentContext = parseDocumentContext(raw.document_context)
  const integrity = parseIntegrity(raw.integrity)
  const capacity = parseCapacity(raw.capacity)
  const checks = parseWritingChecks(raw.writing_checks)
  if (
    documentContext === null ||
    integrity === null ||
    capacity === null ||
    checks === undefined ||
    !isNonEmptyString(raw.generation_id) ||
    !isNonEmptyString(raw.input_id) ||
    !isSafeCount(raw.input_schema_version) ||
    !isHex64(raw.input_hash)
  ) {
    return { ok: false, error: invalidResponseError() }
  }
  const history = raw.history
  if (!isRecord(history) || !hasClosedKeys(history, ['mode', 'adopted', 'excluded'])) {
    return { ok: false, error: invalidResponseError() }
  }
  const mode = parseHistoryMode(history.mode)
  if (mode === null || !Array.isArray(history.adopted) || !Array.isArray(history.excluded)) {
    return { ok: false, error: invalidResponseError() }
  }
  const adopted: WritingContextAdoptedTurn[] = []
  for (const entry of history.adopted) {
    const turn = parseAdoptedTurn(entry)
    if (turn === null) return { ok: false, error: invalidResponseError() }
    adopted.push(turn)
  }
  const excluded: WritingContextExcludedTurn[] = []
  for (const entry of history.excluded) {
    const turn = parseExcludedTurn(entry)
    if (turn === null) return { ok: false, error: invalidResponseError() }
    excluded.push(turn)
  }
  // 受限投影不得携带冻结正文（服务端契约要求；客户端 fail-closed）。
  const restricted: WritingAccessState = accessState
  if (
    restricted === 'restricted' &&
    (documentContext.selected_text !== null ||
      adopted.some((turn) => turn.text !== null))
  ) {
    return { ok: false, error: invalidResponseError() }
  }
  return {
    ok: true,
    projection: {
      generation_id: raw.generation_id,
      input_id: raw.input_id,
      input_schema_version: raw.input_schema_version,
      input_hash: raw.input_hash,
      document_context: documentContext,
      history: { mode, adopted, excluded },
      integrity,
      capacity,
      writing_checks: checks,
      access_state: restricted,
    },
  }
}

/**
 * `GET /v1/research/projects/{project_id}/writing-contexts/{generation_id}`。
 *
 * 该端点属于新增会话路由，服务端 `_session_new_route_gate` 要求
 * `X-Research-Session-Contract: research-session-v1`；缺头会得到 422
 * `session_contract_unsupported`（#1190 / W3-G13）。本函数与同目录其它
 * 会话/写作调用一样显式携带协议头，不依赖调用点补头。
 *
 * 验证所属项目/调用者权限由服务端负责；受限时只返回受限状态。
 */
export async function getWritingContext(
  projectId: string,
  generationId: string,
): Promise<WritingContextResult> {
  if (!isNonEmptyString(projectId) || !isNonEmptyString(generationId)) {
    return { ok: false, error: writingApiError('unknown_error', { status: 0 }) }
  }
  try {
    const response = await apiClient.get<unknown>(
      buildResearchUrl(projectId, `/writing-contexts/${encodeURIComponent(generationId)}`),
      { headers: { [SESSION_CONTRACT_HEADER]: SESSION_CONTRACT_VERSION } },
    )
    return parseWritingContextProjection(response.data)
  } catch (error) {
    return { ok: false, error: normalizeWritingApiError(error) }
  }
}

// ── 结果消息定位（手工摘入需要耐久 message_id） ──

export type WritingResultMessageResult =
  | {
      readonly ok: true
      readonly messageId: string
      readonly content: string
      readonly userMessageId: string | null
    }
  | { readonly ok: false; readonly reason: 'no_generation' | 'not_found' | 'content_mismatch' }

/**
 * 由 generation_id 生成 headed chat 投递的耐久 message_id。
 *
 * host 投递路径对同一次执行使用确定性 id（`chat/delivery.py`：
 * `msg_{generation_id}_assistant` / `msg_{generation_id}_user`），因此写作结果
 * 可以按 generation 精确定位，不按正文/序号猜测（review MEDIUM-7）。
 */
export function writingResultMessageId(generationId: string): string {
  return `msg_${generationId}_assistant`
}

/** 写作请求对应的耐久 user message id（同源确定性规则）。 */
export function writingResultUserMessageId(generationId: string): string {
  return `msg_${generationId}_user`
}

/**
 * 从会话详情按 generation_id 精确定位写作结果消息（手工摘入用）。
 *
 * - 候选取自确定性 `msg_{generationId}_assistant`；正文必须与已发布正文完全
 *   相等（内容不一致 → 明确失败，不回退按正文搜索）；
 * - 同正文重复出现的其它轮次不影响定位（按 generation，而不是按文本/序号）；
 * - generation_id 缺失 → `no_generation`（调用方显示不可摘入原因）。
 */
export interface WritingResultDetailMessages {
  readonly messages: ReadonlyArray<{
    readonly message_id: string
    readonly role: string
    readonly content: string
  }>
}

export function resolveWritingResultMessage(
  detail: WritingResultDetailMessages,
  expectedContent: string,
  generationId: string | null,
): WritingResultMessageResult {
  if (generationId === null || generationId.length === 0) {
    return { ok: false, reason: 'no_generation' }
  }
  if (expectedContent.length === 0) return { ok: false, reason: 'content_mismatch' }
  const messageId = writingResultMessageId(generationId)
  const match = detail.messages.find((message) => message.message_id === messageId)
  if (match === undefined) return { ok: false, reason: 'not_found' }
  if (match.role !== 'assistant' || match.content !== expectedContent) {
    return { ok: false, reason: 'content_mismatch' }
  }
  const userMessageId = writingResultUserMessageId(generationId)
  const hasUser = detail.messages.some((message) => message.message_id === userMessageId)
  return {
    ok: true,
    messageId,
    content: match.content,
    userMessageId: hasUser ? userMessageId : null,
  }
}

/**
 * 拉取目标会话详情并按 generation 定位写作结果（手工摘入前调用）。
 *
 * global 会话走 `getResearchChatSession`，source 会话走 `getSourceChatSession`
 * （host 全局详情端点对 source 会话返回 404）。会话身份由调用方的
 * `sessionRef` 显式给出，不按当前 UI surface 猜测。
 */
export async function locateWritingResultMessage(
  projectId: string,
  sessionRef: ResearchSessionRef,
  generationId: string | null,
  expectedContent: string,
): Promise<WritingResultMessageResult> {
  if (generationId === null) return { ok: false, reason: 'no_generation' }
  try {
    if (sessionRef.kind === 'source') {
      const sourceId = sessionRef.sourceId
      if (sourceId === null || sourceId === undefined) {
        return { ok: false, reason: 'not_found' }
      }
      const detail = await getSourceChatSession(projectId, sourceId, sessionRef.sessionId, {
        order: 'desc',
        limit: 50,
      })
      return resolveWritingResultMessage(detail, expectedContent, generationId)
    }
    const detail = await getResearchChatSession(projectId, sessionRef.sessionId, {
      order: 'desc',
      limit: 50,
    })
    return resolveWritingResultMessage(detail, expectedContent, generationId)
  } catch {
    return { ok: false, reason: 'not_found' }
  }
}

// ── 服务端 owner 身份 / Note 权限重查（方案 §6.1.2；review LOW-3/MEDIUM-3） ──

/**
 * 解析契约 `owner_user_id` 的**回退路径**：编排层优先使用 claims 中的数字串
 * （`writingOwnerUserId`），仅在 claims 不可解析时调用本函数读取会话
 * editor-state 服务端返回的 `viewer_user_id`（正整数），不依赖宿主
 * `claims.sub` 必须是数字串。
 *
 * 返回 null = 服务端未能确认；调用方显示可见 `owner_unknown`，不伪造身份。
 */
export async function resolveWritingOwnerUserId(
  projectId: string,
  sessionRef: ResearchSessionRef,
): Promise<number | null> {
  try {
    const raw = await getEditorState(projectId, {
      kind: sessionRef.kind,
      sessionId: sessionRef.sessionId,
      sourceId: sessionRef.kind === 'source' ? (sessionRef.sourceId ?? null) : null,
    })
    const parsed = parseEditorResponse(raw)
    if (!parsed.ok) return null
    const value = parsed.value.viewerUserId
    return Number.isSafeInteger(value) && value >= 1 ? value : null
  } catch {
    return null
  }
}

/**
 * 恢复未发送选择前重新读取 Note（权限 + 版本），方案 §6.1.2。
 *
 * 只把服务端当前 `access_state=visible` 且 revision/snapshot_hash 可读的
 * 结果当作可恢复依据；受限/不存在/暂不可判定均如实返回，不把 unknown
 * 当作 visible。
 */
export async function verifyWritingNote(
  projectId: string,
  noteId: string,
): Promise<WritingNoteVerification> {
  try {
    const note = await getNoteD2(projectId, noteId)
    if (note.access_state === 'restricted') {
      return { ok: false, reason: 'restricted' }
    }
    if (note.revision === null || note.snapshot_hash === null) {
      return { ok: false, reason: 'unavailable' }
    }
    return { ok: true, revision: note.revision, snapshotHash: note.snapshot_hash }
  } catch (error) {
    const normalized = normalizeNoteApiError(error)
    if (
      normalized.code === 'note_access_restricted' ||
      normalized.status === 403
    ) {
      return { ok: false, reason: 'restricted' }
    }
    if (normalized.code === 'note_not_found' || normalized.status === 404) {
      return { ok: false, reason: 'not_found' }
    }
    return { ok: false, reason: 'unavailable' }
  }
}

// ── 语言 / owner 身份 ──

/** UI 语言 → 契约 response_language（'zh' | 'en'；未知 → 'en'）。 */
export function writingResponseLanguage(language: string | null | undefined): 'zh' | 'en' {
  return typeof language === 'string' && language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** viewer 身份（claims.sub 字符串）→ 契约 owner_user_id（正整数）。 */
export function writingOwnerUserId(viewerUserId: string | null | undefined): number | null {
  if (typeof viewerUserId !== 'string' || !/^[0-9]+$/.test(viewerUserId)) return null
  const value = Number(viewerUserId)
  return Number.isSafeInteger(value) && value >= 1 ? value : null
}

// ── 选择/投影的小工具（纯函数；UI 复用） ──

/** 选区 → 展示用范围文本（`[start, end)` 或 full）。 */
export function describeWritingSelection(selection: WritingSelection): string {
  return selection.kind === 'full'
    ? 'full'
    : `[${selection.start_utf16}, ${selection.end_utf16})`
}
