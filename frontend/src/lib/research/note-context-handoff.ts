/**
 * #1500 P11：长笔记上下文交接的纯函数层。
 *
 * 只做三件事，均不碰 React、不碰网络：
 * - 读取构建期 env 开关（默认开）；
 * - 把 controller 发出的 snake_case wire body 还原成 `exchangeNoteContext`
 *   的 camelCase 入参（P10 契约，P11 只接线）；
 * - 把 P10 的 `NoteContextHandoffState` 映射成 i18n key。
 *
 * 渲染与门禁在 `NoteContextHandoffCard`；这里保持可单测。
 */
import type { NoteContextExchangeInput } from './api'
import type { NoteContextHandoffState } from './conversation-machine'
import type {
  NoteContextSynthesisScope,
  ResearchSessionRef,
} from './session-contract'

/** 单个投影最多允许的兑换尝试次数（与 P10 controller 门禁一致）。 */
export const NOTE_CONTEXT_MAX_ATTEMPTS = 3

/**
 * 构建期开关：`NEXT_PUBLIC_RD_NOTE_CONTEXT_HANDOFF`。
 * 未设置、空串、1/true/yes 视为开启；0/false/no 关闭。
 * 未识别的值保持开启（默认路径不因脏 env 消失）。
 */
export function isNoteContextHandoffEnabled(): boolean {
  const raw = process.env.NEXT_PUBLIC_RD_NOTE_CONTEXT_HANDOFF
  if (raw === undefined) return true
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return true
  return !(normalized === '0' || normalized === 'false' || normalized === 'no')
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

/**
 * P10 controller 的 transport 收到 `{sessionRef, body}`（body 为 wire
 * snake_case，含合成响应里的 `note_context_ref/draft_token/...`）。
 * 这里恢复成 api 层入参，未知键丢弃，kind 永远以 ref 为准。
 */
export function noteContextExchangeInputFromBody(
  ref: ResearchSessionRef,
  body: Readonly<Record<string, unknown>>,
): NoteContextExchangeInput {
  const scope: NoteContextSynthesisScope =
    body.synthesis_scope === 'all_selected' ? 'all_selected' : 'relevant'
  const input: NoteContextExchangeInput = {
    noteContextRef: stringValue(body.note_context_ref),
    synthesisScope: scope,
    sessionId:
      body.session_id == null ? ref.sessionId : stringValue(body.session_id),
    draftToken: stringValue(body.draft_token),
    executionEpoch: Number(body.execution_epoch),
    modelId: stringValue(body.model_id),
    kind: ref.kind,
  }
  if (ref.kind === 'source' && ref.sourceId !== null) {
    return { ...input, sourceId: ref.sourceId }
  }
  return input
}

/** 范围选择器的文案 key。 */
export function noteContextScopeLabelKey(scope: NoteContextSynthesisScope): string {
  return scope === 'all_selected'
    ? 'research.noteContext.scopeAllSelected'
    : 'research.noteContext.scopeRelevant'
}

const STATUS_COPY_KEYS: Readonly<Record<string, string>> = {
  note_context_model_mismatch: 'research.noteContext.conflictModel',
  note_context_scope_conflict: 'research.noteContext.conflictScope',
  note_context_request_invalid: 'research.noteContext.conflictScope',
  note_context_note_changed: 'research.noteContext.conflictNoteChanged',
  epoch_mismatch: 'research.noteContext.conflictEpoch',
  project_deleted: 'research.noteContext.projectDeleted',
  note_context_contract_unsupported: 'research.noteContext.unavailableHint',
  note_context_unavailable: 'research.noteContext.unavailableHint',
  quota_unavailable: 'research.noteContext.serviceUnavailable',
  session_store_unavailable: 'research.noteContext.serviceUnavailable',
  protocol_error: 'research.noteContext.protocolError',
  invalid_response: 'research.noteContext.protocolError',
  note_context_exchange_invalid_response: 'research.noteContext.protocolError',
}

/**
 * 终态标题/状态文案 key；`projected/exchanging/idle` 无额外状态行，返回 null。
 *
 * - redeemed/expired 按 phase 取标题；
 * - conflict/unavailable/failed 优先按 `lastError.code` 映射；
 * - 未知 code 或缺失 lastError 用 `failedGeneric`（含 code 插值）。
 */
export function noteContextStatusCopyKey(
  handoff: NoteContextHandoffState,
): string | null {
  if (handoff.phase === 'redeemed') return 'research.noteContext.redeemedTitle'
  if (handoff.phase === 'expired') return 'research.noteContext.expiredTitle'
  if (
    handoff.phase !== 'conflict' &&
    handoff.phase !== 'unavailable' &&
    handoff.phase !== 'failed'
  ) {
    return null
  }
  const code = handoff.lastError?.code
  if (code !== undefined && code !== null && code in STATUS_COPY_KEYS) {
    return STATUS_COPY_KEYS[code]
  }
  return 'research.noteContext.failedGeneric'
}

/**
 * 终态「重新提交」要回填的查询：只信 controller 投影行携带的
 * `submittedQuery`。durable 历史行（`noteContext` 投影未持久化该字段）
 * 返回空串，由调用方跳过发送——不要把 assistant 正文当成用户问题。
 */
export function noteContextResubmitQuery(turn: {
  readonly submittedQuery?: string | null
  /** 只为让 durable 行的调用形状合法；这里刻意不使用它。 */
  readonly content?: string
}): string {
  return turn.submittedQuery ?? ''
}
