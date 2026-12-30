/**
 * 纯对话状态机（#602 第三批 PR-5a，DESIGN §6.1–§6.8、§9.2）。
 *
 * 职责边界（全部为纯函数，不触碰 fetch/window/React）：
 * - turn 身份与状态：idle → preparing → submitting → accepted → streaming →
 *   terminal；submitting → unknown → lookup_pending → accepted/terminal/
 *   not_observed。
 * - 受理回执匹配：`session_ref + generation_id + draft_token +
 *   editor_intent_hash` 参与等值；`editor_revision`/`request_id` 只记录
 *   （§6.3 R7）。`generationId` 初始为 null，仅当前有效 attempt 的合法
 *   accepted 首次绑定，之后严格等值；**禁止用 null == null 作为同一执行证据**。
 * - 迟到隔离：所有流回调必须携带 `turnId + attempt`，且 turn 未 detached；
 *   旧 attempt / 已 detach 的回调（包括已解码事件）一律丢弃（§6.4/§6.6）。
 * - 终态锁：terminal 之后不再接受任何流事件；上一轮终态不得被新 send 改写，
 *   新 send 进入新 turn，旧 turn 完整保留在 history。
 * - 水位：每个 turn 独立维护 `lastEventId`（turns 之间可从 1 重新计数）；
 *   `resume_after > lastEventId + 1` 一律转 durable/lookup，绝不跳水位把残缺
 *   增量标成完整答案（§6.2/§6.5）。
 * - 查回/结算：unknown 进入 lookup_pending，submit hold 保留到 lookup 结算；
 *   `not_observed` 不是“未受理”，保留草稿与标记；settlement 只释放当前
 *   operationId 的 hold，不开放无提示的新执行（§5.6/§6.7）。
 *
 * 该模块只做决策，并返回副作用描述 `ConversationEffect[]`，由 controller
 * （session-runtime / hooks）执行，便于纯单测与变异红检。
 */

import { applySseEvent, createSseState } from './sse'
import type { ResearchAcceptedReceipt, ResearchSseState } from './sse'
import type { ContextExecution } from './execution-state'
import { parseNoteContextRef, sessionKey } from './session-contract'
import type {
  NoteContextExchangeResult,
  NoteContextSynthesisScope,
  ResearchNoteContextProjection,
  ResearchSessionRef,
} from './session-contract'
import type { ResearchContextLevel, ResearchSseEvent } from './types'

/** turn 状态（DESIGN §6.3 状态图）。 */
export type ConversationTurnState =
  | 'idle'
  | 'preparing'
  | 'submitting'
  | 'accepted'
  | 'streaming'
  | 'terminal'
  | 'unknown'
  | 'not_observed'
  | 'lookup_pending'

/** 终态类型；`null` 表示尚未终态。 */
export type ConversationTerminal = 'done' | 'error' | null

/** 受理状态投影（与 `submission_response.acceptance_state` 一致）。 */
export type ConversationAcceptanceState = 'not_observed' | 'accepted' | 'terminal' | 'outcome_unknown'

/**
 * 活动 turn 身份（DESIGN §6.4 ActiveTurnIdentity）。
 * 所有字段只读；reducer 以新对象替换。
 */
export interface ConversationTurnIdentity {
  readonly authGeneration: number
  /** research.v1 规范化会话键（与 session-contract.sessionKey 一致） */
  readonly sessionKey: string
  /** 服务端 session_id（用于校验 SSE response 头 / 事件 session_id；外部查回可为空） */
  readonly sessionId?: string
  readonly turnId: string
  readonly draftToken: string
  readonly idempotencyKey: string
  /** 发送时编辑器 revision（仅记录，不参与受理等值） */
  readonly requestedRevision: number
  /** 发送时服务端返回的 intent hash（客户端不自行计算） */
  readonly editorIntentHash: string
  /** accepted 回执记录的服务端 revision（用于后续清稿决策/展示） */
  readonly observedRevision: number | null
  /** 首次合法 accepted 绑定；之后严格等值 */
  readonly generationId: string | null
  /** 本次订阅的 attempt（重连 +1）；回调必须携带匹配 attempt */
  readonly attempt: number
  /** 当前 turn 已应用的最大事件水位（各 turn 独立） */
  readonly lastEventId: number
  /** 离开会话/隐藏面板后为 true，使旧回调失效 */
  readonly detached: boolean
  readonly terminal: ConversationTerminal
}

/** 所有流回调的守卫参数（DESIGN §6.4）。 */
export interface ConversationCallbackGuard {
  readonly authGeneration: number
  readonly sessionKey: string
  readonly turnId: string
  readonly attempt?: number
  readonly detached?: boolean
}

/** 查回结果（controller 把 submission_response 投影成该形状）。 */
export interface ConversationSubmissionView {
  readonly ref: ResearchSessionRef
  readonly token: string
  readonly idempotencyKey: string
  readonly acceptance: ConversationAcceptanceState
  readonly generationId: string | null
  readonly generationState: string | null
  readonly acceptedEditorRevision: number | null
  readonly editorIntentHash: string | null
  readonly submittedDraftText: string | null
  /** RDLens #1500 P10：C3 查回携带的交接投影（缺省 = 无交接）。 */
  readonly noteContext?: ResearchNoteContextProjection | null
  /** #1502 P6：查回可携带的执行事实（缺省 = 未记录）。 */
  readonly contextExecution?: ContextExecution | null
  /** #1731 HIGH-1：服务端可恢复的冻结执行事实（缺省 = 沿用本地冻结值）。 */
  readonly contextLevel?: ResearchContextLevel | null
  readonly scopeSnapshot?: ConversationScopeSnapshot | null
}

// ---------------------------------------------------------------------------
// RDLens #1500 P10：长笔记上下文交接旁挂事实
// ---------------------------------------------------------------------------

/** 交接兑换相位（不是 turn 生命周期的一部分）。 */
export type NoteContextExchangePhase =
  | 'idle'
  | 'projected'
  | 'exchanging'
  | 'redeemed'
  | 'expired'
  | 'conflict'
  | 'unavailable'
  | 'failed'

/** 一次兑换失败的稳定记录（`status` 0 = 网络/协议层失败）。 */
export interface NoteContextHandoffLastError {
  readonly status: number | null
  readonly code: string | null
  readonly retryable: boolean
}

/** turn 上旁挂的交接状态（四通道收敛后唯一真源）。 */
export interface NoteContextHandoffState {
  readonly phase: NoteContextExchangePhase
  readonly projection: ResearchNoteContextProjection
  readonly chosenScope: NoteContextSynthesisScope | null
  readonly generationId: string | null
  readonly jobId: string | null
  readonly lastError: NoteContextHandoffLastError | null
  readonly attempts: number
  /** 同一交接身份派生出不同 ref 时记录协议冲突（不覆盖既有状态）。 */
  readonly protocolError: string | null
}

const HANDOFF_PROTOCOL_ERROR = 'same handoff identity must derive the same ref'

const ABSORBING_PHASES: ReadonlySet<NoteContextExchangePhase> = new Set([
  'redeemed',
  'expired',
  'unavailable',
])

/** 投影 → 旁挂状态（单调：吸收态不降级；同 ref 幂等，异 ref 记协议冲突）。 */
function applyNoteContextProjection(
  previous: NoteContextHandoffState | null,
  projection: ResearchNoteContextProjection,
): NoteContextHandoffState {
  // 同一交接身份只能派生同一 ref：异 ref 不覆盖既有状态，仅记录协议冲突。
  if (previous !== null && previous.projection.ref !== projection.ref) {
    return { ...previous, protocolError: HANDOFF_PROTOCOL_ERROR }
  }
  const protocolError = previous?.protocolError ?? null
  if (previous !== null && ABSORBING_PHASES.has(previous.phase)) {
    return { ...previous, protocolError }
  }
  if (previous !== null && previous.phase === 'exchanging' && projection.redemption.state === 'offered') {
    return { ...previous, protocolError }
  }
  const redemption = projection.redemption
  const retainedScope =
    previous?.chosenScope !== null &&
    previous?.chosenScope !== undefined &&
    projection.synthesisScopes.includes(previous.chosenScope)
      ? previous.chosenScope
      : null
  if (redemption.state === 'redeemed') {
    return {
      phase: 'redeemed',
      projection,
      chosenScope: redemption.synthesisScope,
      generationId: redemption.generationId,
      jobId: redemption.jobId,
      lastError: null,
      attempts: previous?.attempts ?? 0,
      protocolError,
    }
  }
  if (redemption.state === 'expired' || redemption.state === 'unavailable') {
    return {
      phase: redemption.state,
      projection,
      chosenScope: retainedScope ?? projection.synthesisScopes[0] ?? null,
      generationId: null,
      jobId: null,
      lastError: null,
      attempts: previous?.attempts ?? 0,
      protocolError,
    }
  }
  return {
    phase: 'projected',
    projection,
    chosenScope: retainedScope ?? projection.synthesisScopes[0] ?? null,
    generationId: null,
    jobId: null,
    lastError: null,
    attempts: previous?.attempts ?? 0,
    protocolError,
  }
}

/** 查回尝试的本轮记录（bounded lookup 用）。 */
export interface ConversationLookupState {
  readonly token: string
  readonly view: ConversationSubmissionView | null
  readonly failures: number
  readonly lastFailure: 'network' | 'protocol' | 'not_found' | null
}

/** #1731 MEDIUM-2：本轮冻结的执行范围快照（报告/历史投影与重试共用）。 */
export interface ConversationScopeSnapshot {
  readonly mode: 'all' | 'selected' | 'single'
  readonly sourceIds: readonly string[]
  /** 可选：旧调用方/测试未携带时按 [] 归一（新提交必须冻结实际 noteIds）。 */
  readonly noteIds?: readonly string[]
  readonly singleSourceId: string | null
}

/**
 * #1731 R2-M2：入口发送档位只协商 focused/document，但恢复/查回事实可以
 * 携带服务端原样返回的 workspace；冻结时保留，绝不静默降级为 focused。
 */
function normalizeFrozenContextLevel(value: unknown): ResearchContextLevel {
  return value === 'document' || value === 'workspace' ? value : 'focused'
}

/** #1731 MEDIUM-2：冻结范围快照副本（数组只读，不随调用方后续改动漂移）。 */
function freezeScopeSnapshot(
  value: ConversationScopeSnapshot | null | undefined,
): ConversationScopeSnapshot | null {
  if (value === null || value === undefined) return null
  const mode = value.mode === 'selected' || value.mode === 'single' ? value.mode : 'all'
  return {
    mode,
    sourceIds: Object.freeze([...value.sourceIds]),
    noteIds: Object.freeze([...(value.noteIds ?? [])]),
    singleSourceId: mode === 'single' ? (value.singleSourceId ?? null) : null,
  }
}

/** 一个对话 turn（含投影后的 SSE 状态）。 */
export interface ConversationTurn {
  readonly identity: ConversationTurnIdentity
  readonly state: ConversationTurnState
  readonly sse: ResearchSseState
  readonly query: string
  /** submit hold 的操作 id；无 hold 时为 null */
  readonly operationId: string | null
  readonly accepted: ResearchAcceptedReceipt | null
  readonly errorCode: string | null
  readonly errorMessage: string | null
  /** 是否检测到不可续接的水位缺口（转 durable 后为 true） */
  readonly gapDetected: boolean
  readonly lookup: ConversationLookupState | null
  /** accepted 已排队清稿（clearAfterSubmission 已派发）→ 终态不得提前 release。 */
  readonly clearPending: boolean
  /** 查回/恢复得到的答案是否不完整（缺口后 durable 恢复前为 true）。 */
  readonly incomplete: boolean
  /** 冷启动/无 turn 的外部 token 查回（不绑定编辑器快照）。 */
  readonly external: boolean
  /** RDLens #1500 P10：交接旁挂事实；无交接时为 null。 */
  readonly noteContext: NoteContextHandoffState | null
  /**
   * #1502 P6：执行事实（`context-execution-v1`）。只增不减：先由 SSE 事件
   * 写入，查回/恢复携带时补齐；任何失败/中止路径都保留原值，不清零。
   */
  readonly contextExecution: ContextExecution | null
  /**
   * #1731 HIGH-3：本轮冻结的 Chat 上下文档位（实际执行档位）。重试/交接
   * 重提沿用此值，绝不回退到当前选择或默认 focused。
   */
  readonly contextLevel: ResearchContextLevel
  /**
   * #1731 MEDIUM-2：本轮冻结的执行范围快照（mode/sourceIds/noteIds）。
   * 报告与历史投影从此读取；无范围事实（如外部 token 查回）时为 null。
   */
  readonly scopeSnapshot: ConversationScopeSnapshot | null
}

/** 对话状态（每 session 一份）。 */
export interface ConversationState {
  readonly sessionKey: string
  readonly authGeneration: number
  readonly turn: ConversationTurn | null
  /** 已结束/被替换的 turn 历史（终态绝不改写） */
  readonly history: readonly ConversationTurn[]
  /** 单调递增序号（便于快照缓存与调试） */
  readonly sequence: number
}

/** controller 需要执行的副作用描述（纯数据，可断言）。 */
export type ConversationEffect =
  | { readonly type: 'release_hold'; readonly operationId: string | null }
  | {
      readonly type: 'clear_after_submission'
      readonly receipt: ResearchAcceptedReceipt
      readonly operationId: string
    }
  | {
      readonly type: 'lookup_submission'
      readonly token: string | null
      readonly reason: 'unknown' | 'disconnect' | 'reattach' | 'cold_start' | 'manual'
    }
  | { readonly type: 'abort_stream'; readonly turnId: string }
  | { readonly type: 'durable_restore'; readonly token: string }
  | {
      readonly type: 'open_stream'
      readonly turnId: string
      readonly attempt: number
      readonly lastEventId: number
    }

/** reducer 返回值：新状态 + 待执行副作用。 */
export interface ConversationReduction {
  readonly state: ConversationState
  readonly effects: readonly ConversationEffect[]
}

/** turn 身份构造种子（controller / 测试使用）。 */
export interface ConversationTurnSeed {
  readonly authGeneration: number
  readonly sessionKey: string
  readonly sessionId?: string
  readonly turnId: string
  readonly draftToken: string
  readonly idempotencyKey: string
  readonly requestedRevision: number
  readonly editorIntentHash: string
}

/** 新建 turn 身份：generationId 未绑定、未 detached、未终态、水位为 0。 */
export function createTurnIdentity(seed: ConversationTurnSeed): ConversationTurnIdentity {
  return {
    authGeneration: seed.authGeneration,
    sessionKey: seed.sessionKey,
    sessionId: seed.sessionId,
    turnId: seed.turnId,
    draftToken: seed.draftToken,
    idempotencyKey: seed.idempotencyKey,
    requestedRevision: seed.requestedRevision,
    editorIntentHash: seed.editorIntentHash,
    observedRevision: null,
    generationId: null,
    attempt: 0,
    lastEventId: 0,
    detached: false,
    terminal: null,
  }
}

/** 创建空对话状态。 */
export function createConversationState(input: {
  readonly sessionKey: string
  readonly authGeneration: number
}): ConversationState {
  return {
    sessionKey: input.sessionKey,
    authGeneration: input.authGeneration,
    turn: null,
    history: [],
    sequence: 0,
  }
}

/** 回调守卫：`{sessionKey, authGeneration, turnId, attempt?, detached?}` 全部匹配才生效。 */
export function turnIdentityMatches(
  identity: ConversationTurnIdentity,
  guard: ConversationCallbackGuard,
): boolean {
  if (identity.authGeneration !== guard.authGeneration) {
    return false
  }
  if (identity.sessionKey !== guard.sessionKey) {
    return false
  }
  if (identity.turnId !== guard.turnId) {
    return false
  }
  if (guard.attempt !== undefined && identity.attempt !== guard.attempt) {
    return false
  }
  if (guard.detached !== undefined && identity.detached !== guard.detached) {
    return false
  }
  return true
}

/**
 * SSE 事件的 session_id 必须与当前 turn 的 session_id 一致；事件缺失该字段
 * 时视为兼容（旧 batch-2 服务端），但不放松 turn 级守卫。
 */
export function eventSessionMatches(
  identity: ConversationTurnIdentity,
  event: ResearchSseEvent,
): boolean {
  const sessionId = (event as { readonly session_id?: unknown }).session_id
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return true
  }
  if (identity.sessionId === undefined || identity.sessionId.length === 0) {
    return true
  }
  return identity.sessionId === sessionId
}

/**
 * 查回结果与 turn 身份的完整匹配（DESIGN §6.7）：session_ref + draft_token +
 * idempotency_key + editor_intent_hash + 已绑定 generationId。
 * `external`（冷启动无编辑器快照）只校验 session_ref + token。
 */
export function submissionViewMatches(
  sessionKeyValue: string,
  identity: ConversationTurnIdentity,
  view: ConversationSubmissionView,
  external: boolean,
): boolean {
  if (sessionKey(view.ref) !== sessionKeyValue) {
    return false
  }
  if (view.token !== identity.draftToken) {
    return false
  }
  if (external) {
    return true
  }
  if (
    view.idempotencyKey.length > 0
    && identity.idempotencyKey.length > 0
    && view.idempotencyKey !== identity.idempotencyKey
  ) {
    return false
  }
  if (
    view.editorIntentHash !== null
    && view.editorIntentHash.length > 0
    && view.editorIntentHash !== identity.editorIntentHash
  ) {
    return false
  }
  if (identity.generationId !== null && view.generationId !== identity.generationId) {
    // 已绑定 generationId 后必须严格相等；返回 null（如 not_observed）是矛盾响应，
    // 按协议冲突处理，不能借此降级状态并释放 hold（review-2 B2）。
    return false
  }
  return true
}

/**
 * 受理回执等值匹配（DESIGN §6.3）：
 * session_ref + draft_token + editor_intent_hash 必须相等；generationId 首次绑定，
 * 已绑定后必须严格相等；`request_id`/`editor_revision` 不参与匹配（R7）。
 */
export function acceptedReceiptMatches(
  identity: ConversationTurnIdentity,
  receipt: ResearchAcceptedReceipt,
): boolean {
  if (sessionKey(receipt.ref) !== identity.sessionKey) {
    return false
  }
  if (receipt.draftToken !== identity.draftToken) {
    return false
  }
  if (receipt.editorIntentHash !== identity.editorIntentHash) {
    return false
  }
  if (identity.generationId !== null && receipt.generationId !== identity.generationId) {
    return false
  }
  return true
}

/** 查回并发上限（DESIGN §3.5：≤2）。 */
export const MAX_CONCURRENT_SUBMISSION_LOOKUPS = 2
/** 热恢复重连上限（DESIGN §6.5：最多 3 次退避）。 */
export const MAX_REATTACH_ATTEMPTS = 3
/** 有限查回失败次数上限（超过即 settle 为 unknown）。 */
export const BOUNDED_LOOKUP_FAILURES = 3

/**
 * 查回顺序计划：active token → 当前 draft token → 其余历史标记；
 * 分批返回，每批最多 `maxConcurrent`（默认 2）个，保持顺序（§3.5/§6.7）。
 * 不得因等待历史标记而阻塞编辑（调用方只并行执行首批）。
 */
export function planSubmissionLookups(input: {
  readonly activeToken?: string | null
  readonly draftToken?: string | null
  readonly markers?: readonly string[]
  readonly maxConcurrent?: number
}): readonly (readonly string[])[] {
  const max = Math.max(1, Math.min(input.maxConcurrent ?? MAX_CONCURRENT_SUBMISSION_LOOKUPS, MAX_CONCURRENT_SUBMISSION_LOOKUPS))
  const ordered: string[] = []
  const push = (token: string | null | undefined): void => {
    if (typeof token !== 'string' || token.length === 0 || ordered.includes(token)) {
      return
    }
    ordered.push(token)
  }
  push(input.activeToken)
  push(input.draftToken)
  for (const marker of input.markers ?? []) {
    push(marker)
  }
  const batches: string[][] = []
  for (let index = 0; index < ordered.length; index += max) {
    batches.push(ordered.slice(index, index + max))
  }
  return batches
}

/** 失败分类结果。 */
export type ConversationFailureClass = 'not_accepted' | 'unknown' | 'stale' | 'terminal'

export interface ConversationFailureInput {
  readonly status?: number | null
  readonly code?: string | null
  /** 服务端/响应体是否明确表达受理结果 */
  readonly acceptance?: 'accepted' | 'not_accepted' | 'unknown' | null
  /** EOF 前是否已见到 terminal 事件 */
  readonly hadTerminal?: boolean
}

const DEFINITE_NON_ACCEPTANCE_STATUS = new Set([413, 422, 426, 400, 402])

/**
 * 稳定错误码中“一定未受理”的集合（在验收前被拒绝/参数非法/能力未启用）。
 * 注意：`session_store_unavailable`/`input_snapshot_unavailable` 等无受理知识的
 * 503 不在此列，必须转查回（review-1 P1-#4）。
 */
const DEFINITE_NOT_ACCEPTED_CODES = new Set([
  'c05_contract_not_enabled',
  'c05_entry_not_ready',
  'editor_state_invalid',
  'session_contract_unsupported',
  'input_snapshot_invalid',
  'context_limit_exceeded',
  'invalid_request',
  'session_context_changed',
  // #1768 PR6：自动阅读/澄清/判定在验收前被拒绝（确定未受理，不得查回）。
  'research_auto_reading_missing_required',
  'research_auto_reading_full_unavailable',
  'intent_unavailable',
  'reading_decision_store_unavailable',
  'clarification_stale',
  'clarification_expired',
  'clarification_not_found',
  'clarification_in_progress',
  'clarification_answer_invalid',
  'reading_decision_stale',
  'reading_decision_not_found',
  'reading_decision_in_progress',
  'clarification_required',
  'unresolved',
])

/**
 * 提交失败分类（DESIGN §6.4/§7）：
 * - 401 → stale（停止应用，不清本地草稿）；
 * - 明确 not_accepted（426/503/422/413 等）→ not_accepted，不得进入 unknown；
 * - 409 acceptance_outcome_unknown / stream_identity_mismatch、无受理知识的
 *   5xx/网络/EOF → unknown（只查回，不换 key）；
 * - 其他明确协议/终态错误 → terminal。
 */
export function classifySubmissionFailure(input: ConversationFailureInput): ConversationFailureClass {
  const status = input.status ?? null
  const code = input.code ?? null
  if (status === 401) {
    return 'stale'
  }
  // 优先级（review-1 P1-#4）：受理知识/recovery_action → 稳定码 → 未知传输错误。
  if (code === 'acceptance_outcome_unknown') {
    return 'unknown'
  }
  if (input.acceptance === 'unknown') {
    return 'unknown'
  }
  if (input.acceptance === 'not_accepted') {
    return 'not_accepted'
  }
  if (code !== null && DEFINITE_NOT_ACCEPTED_CODES.has(code)) {
    return 'not_accepted'
  }
  if (status === 409) {
    if (
      code === 'generation_in_progress'
      || code === 'stream_identity_mismatch'
      || code === 'session_store_unavailable'
    ) {
      // 执行可能仍在运行：不得释放 hold / 另开新意图，转查回保持原身份。
      return 'unknown'
    }
    if (code === 'session_context_changed') {
      // 会话上下文已变：本次未被受理，保留输入，允许以新快照重发。
      return 'not_accepted'
    }
    if (code === 'submission_intent_conflict' || code === 'session_busy') {
      return 'terminal'
    }
    return 'unknown'
  }
  if (status !== null && DEFINITE_NON_ACCEPTANCE_STATUS.has(status)) {
    return 'not_accepted'
  }
  if (status !== null && status >= 500) {
    // 无受理知识（如 session_store_unavailable）→ 查回，不能判 not_accepted。
    return 'unknown'
  }
  if (status === null) {
    return input.hadTerminal ? 'terminal' : 'unknown'
  }
  if (status === 403 || status === 404) {
    return 'terminal'
  }
  return 'unknown'
}

/**
 * 是否需要在改稿后发送前显式确认“可能重复执行”（§6.3 not_observed/unknown）：
 * 当前活动 turn 处于 unknown/not_observed 且新发送 draftToken 不同 → true。
 */
export function needsDuplicateExecutionConfirmation(
  state: ConversationState,
  nextDraftToken: string,
): boolean {
  const turn = state.turn
  if (turn === null) {
    return false
  }
  if (turn.state !== 'unknown' && turn.state !== 'not_observed' && turn.state !== 'lookup_pending') {
    return false
  }
  return turn.identity.draftToken !== nextDraftToken
}

/** reducer 事件定义（controller 按回调语义构造）。 */
export type ConversationEvent =
  | {
      /**
       * 同 viewer 认证刷新：把未结算 turn 的身份/状态移交新代次
       * （attempt 与水位保持不变，旧代次的传输结果由 controller 丢弃）。
       */
      readonly type: 'rebase_auth'
      readonly authGeneration: number
    }
  | {
      readonly type: 'prepare'
      readonly identity: ConversationTurnIdentity
      readonly operationId: string
      readonly query: string
      /**
       * not_observed 的显式重发入口：'replay' 复用原 token/key/原请求快照
       * （同一意图幂等重放），'new' 表示用户已确认重复执行并使用新身份。
       */
      readonly fromNotObserved?: 'replay' | 'new'
      /** #1731 HIGH-3：本提交冻结的 Chat 上下文档位（缺省 focused）。 */
      readonly contextLevel?: ResearchContextLevel
      /** #1731 MEDIUM-2：本提交冻结的执行范围快照。 */
      readonly scopeSnapshot?: ConversationScopeSnapshot | null
    }
  | { readonly type: 'prepare_succeeded'; readonly turnId: string }
  | { readonly type: 'prepare_failed'; readonly turnId: string; readonly reason: string }
  | { readonly type: 'accepted'; readonly turnId: string; readonly attempt: number; readonly receipt: ResearchAcceptedReceipt }
  | { readonly type: 'sse'; readonly turnId: string; readonly attempt: number; readonly event: ResearchSseEvent }
  | {
      readonly type: 'http_failure'
      readonly turnId: string
      readonly attempt: number
      readonly status: number
      readonly code: string | null
      readonly acceptance: 'accepted' | 'not_accepted' | 'unknown' | null
      /** RDLens #1500 P10 C1：422 等非受理响应携带的交接投影。 */
      readonly noteContext?: ResearchNoteContextProjection | null
    }
  | { readonly type: 'network_failure'; readonly turnId: string; readonly attempt: number; readonly hadTerminal?: boolean }
  | { readonly type: 'stream_end'; readonly turnId: string; readonly attempt: number; readonly hadTerminal: boolean }
  | { readonly type: 'detach' }
  | {
      readonly type: 'reattach'
      readonly eligible: boolean
      readonly resumeAfter?: number | null
      /** 真实存在未消费缺口（如 SSE pending 非空/还原水位不一致）。 */
      readonly gap?: boolean
    }
  | {
      readonly type: 'lookup_result'
      readonly turnId: string
      readonly view: ConversationSubmissionView
    }
  | {
      readonly type: 'lookup_failure'
      readonly turnId: string
      readonly token: string
      readonly failure: 'network' | 'protocol' | 'not_found'
      readonly bounded: boolean
    }
  | {
      readonly type: 'manual_lookup'
      readonly token?: string | null
      readonly reason?: 'manual' | 'cold_start'
    }
  | {
      readonly type: 'clear_settled'
      readonly turnId: string
      readonly operationId: string
      readonly outcome: 'cleared' | 'superseded' | 'failed' | 'blocked'
    }
  | {
      readonly type: 'external_lookup'
      readonly token: string
      readonly sessionId?: string
      /** #1731 HIGH-1：提交时冻结的档位/范围（marker 恢复，刷新后仍可重试）。 */
      readonly contextLevel?: ResearchContextLevel | null
      readonly scopeSnapshot?: ConversationScopeSnapshot | null
      readonly query?: string | null
    }
  | {
      /** #1731 HIGH-2：用户显式重试一个 outcome_unknown 的活动 turn 时，
       *  先把未知 turn 结算为已放弃（保留其冻结事实），允许新提交接管。 */
      readonly type: 'abandon_unknown'
      readonly turnId: string
    }
  | {
      readonly type: 'durable_restored'
      readonly turnId: string
      readonly complete: boolean
    }
  | {
      readonly type: 'note_context_projected'
      readonly turnId: string
      readonly projection: ResearchNoteContextProjection
    }
  | {
      readonly type: 'note_context_exchange_started'
      readonly turnId: string
      readonly scope: NoteContextSynthesisScope
    }
  | {
      readonly type: 'note_context_exchange_succeeded'
      readonly turnId: string
      readonly result: NoteContextExchangeResult
    }
  | {
      readonly type: 'note_context_exchange_failed'
      readonly turnId: string
      readonly status: number | null
      readonly code: string | null
      readonly retryable: boolean
    }

function withTurn(state: ConversationState, turn: ConversationTurn): ConversationState {
  return { ...state, turn, sequence: state.sequence + 1 }
}

function archived(turn: ConversationTurn): ConversationTurn {
  return turn.identity.terminal === null
    ? { ...turn, identity: { ...turn.identity, detached: true } }
    : turn
}

function isTerminalState(turn: ConversationTurn): boolean {
  return turn.state === 'terminal' || turn.identity.terminal !== null
}

function pushHistory(state: ConversationState, turn: ConversationTurn): readonly ConversationTurn[] {
  return [...state.history, archived(turn)]
}

function settleRelease(turn: ConversationTurn): ConversationEffect {
  return { type: 'release_hold', operationId: turn.operationId }
}

/**
 * 统一结算释放（review-2 B6）：存在未 ACK 的清稿租约时 hold 必须保留到
 * `clear_settled`，所有 settlement 分支共用此规则，避免有界查回失败等路径
 * 提前释放正在清稿的 hold。
 */
function settleEffects(turn: ConversationTurn): readonly ConversationEffect[] {
  return turn.clearPending ? [] : [settleRelease(turn)]
}

function lookupEffect(
  turn: ConversationTurn,
  reason: 'unknown' | 'disconnect' | 'reattach' | 'cold_start' | 'manual',
  token?: string | null,
): ConversationEffect {
  return {
    type: 'lookup_submission',
    token: token ?? turn.identity.draftToken,
    reason,
  }
}

/** 进入 lookup_pending：保留 submit hold，记录查回原因，返回查回副作用。 */
function enterLookup(
  state: ConversationState,
  turn: ConversationTurn,
  reason: 'unknown' | 'disconnect' | 'reattach' | 'cold_start' | 'manual',
): ConversationReduction {
  const next: ConversationTurn = {
    ...turn,
    state: 'lookup_pending',
    // 进入查回时必须固化缺口证据：真实 SSE 缺口后经断线/超时转查回的路径
    // 不得重新宣告答案完整（review-3 #4）。
    gapDetected: turn.gapDetected || turn.sse.pending.length > 0,
    lookup: turn.lookup ?? {
      token: turn.identity.draftToken,
      view: null,
      failures: 0,
      lastFailure: null,
    },
  }
  return {
    state: withTurn(state, next),
    effects: [lookupEffect(next, reason)],
  }
}

/** 进入终态并释放当前 turn 的 hold。 */
function enterTerminal(
  state: ConversationState,
  turn: ConversationTurn,
  terminal: 'done' | 'error',
  errorCode: string | null = null,
  errorMessage: string | null = null,
): ConversationReduction {
  const next: ConversationTurn = {
    ...turn,
    state: 'terminal',
    identity: { ...turn.identity, terminal },
    errorCode,
    errorMessage,
  }
  // 清稿已租约在途：hold 必须保留到 clear settlement（review-1 P1-#9）。
  return {
    state: withTurn(state, next),
    effects: turn.clearPending ? [] : [settleRelease(turn)],
  }
}

/** 根据 SSE 终态推导 turn 终态。 */
function terminalFromSse(sse: ResearchSseState): { terminal: 'done' | 'error'; errorCode: string | null; errorMessage: string | null } | null {
  if (sse.terminal === null) {
    return null
  }
  return {
    terminal: sse.terminal,
    errorCode: sse.errorCode,
    errorMessage: sse.errorMessage,
  }
}

/**
 * 应用一次状态转移。所有流回调事件都带 `turnId`（+ `attempt`），任何不匹配
 * 或 detached 的旧回调都原样返回（无副作用），这是迟到隔离的单一入口。
 */
export function reduceConversation(
  state: ConversationState,
  event: ConversationEvent,
): ConversationReduction {
  const unchanged: ConversationReduction = { state, effects: [] }
  const turn = state.turn

  switch (event.type) {
    case 'rebase_auth': {
      if (event.authGeneration === state.authGeneration) return unchanged
      if (turn === null) {
        return {
          state: { ...state, authGeneration: event.authGeneration },
          effects: [],
        }
      }
      const next: ConversationTurn = {
        ...turn,
        identity: { ...turn.identity, authGeneration: event.authGeneration },
      }
      return {
        state: withTurn(
          { ...state, authGeneration: event.authGeneration },
          next,
        ),
        effects: [],
      }
    }

    case 'prepare': {
      const replacingNotObserved =
        event.fromNotObserved !== undefined && turn !== null && turn.state === 'not_observed'
      if (
        !replacingNotObserved
        && turn !== null
        && !isTerminalState(turn)
        && turn.state !== 'idle'
      ) {
        // 每个 session 同时只允许一个活动 turn；未终结前不得被新 send 改写。
        return unchanged
      }
      if (event.identity.sessionKey !== state.sessionKey) {
        return unchanged
      }
      if (event.identity.authGeneration !== state.authGeneration) {
        return unchanged
      }
      const history = turn === null ? state.history : pushHistory(state, turn)
      const next: ConversationTurn = {
        identity: { ...event.identity, terminal: null, detached: false, lastEventId: 0, generationId: null },
        state: 'preparing',
        sse: createSseState(),
        query: event.query,
        operationId: event.operationId,
        accepted: null,
        errorCode: null,
        errorMessage: null,
        gapDetected: false,
        lookup: null,
        clearPending: false,
        incomplete: false,
        external: false,
        noteContext: null,
        contextExecution: null,
        contextLevel: normalizeFrozenContextLevel(event.contextLevel),
        scopeSnapshot: freezeScopeSnapshot(event.scopeSnapshot),
      }
      return {
        state: { ...state, turn: next, history, sequence: state.sequence + 1 },
        effects: [],
      }
    }

    case 'prepare_succeeded': {
      if (turn === null || turn.identity.turnId !== event.turnId || isTerminalState(turn)) {
        return unchanged
      }
      if (turn.state !== 'preparing') {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        state: 'submitting',
        identity: { ...turn.identity, attempt: turn.identity.attempt + 1 },
      }
      return {
        state: withTurn(state, next),
        effects: [
          {
            type: 'open_stream',
            turnId: next.identity.turnId,
            attempt: next.identity.attempt,
            lastEventId: 0,
          },
        ],
      }
    }

    case 'prepare_failed': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      if (turn.operationId === null) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        state: 'idle',
        operationId: null,
        errorCode: 'prepare_failed',
        errorMessage: event.reason,
      }
      return {
        state: withTurn(state, next),
        effects: [{ type: 'release_hold', operationId: turn.operationId }],
      }
    }

    case 'accepted': {
      if (turn === null || isTerminalState(turn)) {
        return unchanged
      }
      if (
        !turnIdentityMatches(turn.identity, {
          authGeneration: state.authGeneration,
          sessionKey: state.sessionKey,
          turnId: event.turnId,
          attempt: event.attempt,
          detached: false,
        })
      ) {
        return unchanged
      }
      // generationId 首次绑定只允许来自当前合法 attempt 的 accepted。
      if (!acceptedReceiptMatches(turn.identity, event.receipt)) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        state: 'accepted',
        accepted: event.receipt,
        clearPending: turn.operationId !== null ? true : turn.clearPending,
        identity: {
          ...turn.identity,
          generationId: turn.identity.generationId ?? event.receipt.generationId,
          observedRevision: event.receipt.editorRevision,
        },
      }
      const effects: ConversationEffect[] = []
      if (turn.operationId !== null) {
        effects.push({
          type: 'clear_after_submission',
          receipt: event.receipt,
          operationId: turn.operationId,
        })
      }
      return { state: withTurn(state, next), effects }
    }

    case 'sse': {
      if (turn === null || isTerminalState(turn)) {
        return unchanged
      }
      if (
        !turnIdentityMatches(turn.identity, {
          authGeneration: state.authGeneration,
          sessionKey: state.sessionKey,
          turnId: event.turnId,
          attempt: event.attempt,
          detached: false,
        })
      ) {
        return unchanged
      }
      // SSE 事件的 session_id 必须与当前 turn 一致（review-1 P1-#7）。
      if (!eventSessionMatches(turn.identity, event.event)) {
        return unchanged
      }
      // 已离开流式窗口（查回/未知/终态）后的迟到流事件一律丢弃：响应头
      // session 冲突中止读取后仍可能有排队事件，不能写入答案（review-2 B3）。
      if (
        turn.state !== 'submitting'
        && turn.state !== 'streaming'
        && turn.state !== 'accepted'
      ) {
        return unchanged
      }
      const sseState = applySseEvent(turn.sse, event.event)
      let nextTurn: ConversationTurn = {
        ...turn,
        sse: sseState,
        state: turn.state === 'submitting' || turn.state === 'streaming' ? 'streaming' : turn.state,
        // #1502 P6：执行事实随 SSE 事件写入并透传（后续不带该键的事件不清空）。
        contextExecution: sseState.contextExecution ?? turn.contextExecution,
      }
      const sseWatermark = Math.max(nextTurn.identity.lastEventId, nextTurn.sse.lastEventId)
      nextTurn = {
        ...nextTurn,
        identity: { ...nextTurn.identity, lastEventId: sseWatermark },
      }
      // RDLens #1500 P10 C2：error 事件顶层的交接投影（宽松解析失败已由
      // sse.parseResearchEvent 整组丢弃，这里不再重复校验主 DTO）。
      if (event.event.note_context_ref !== undefined) {
        const projected = parseNoteContextRef(event.event.note_context_ref)
        if (projected !== null) {
          nextTurn = {
            ...nextTurn,
            noteContext: applyNoteContextProjection(nextTurn.noteContext, projected),
          }
        }
      }
      // usage 事件可能携带受理回执：匹配后进入 accepted（不等待 HTTP 层）。
      if (event.event.accepted && nextTurn.state !== 'accepted') {
        const receiptFromSse = acceptedReceiptFromEvent(event.event.accepted)
        if (receiptFromSse !== null && !acceptedReceiptMatches(nextTurn.identity, receiptFromSse)) {
          // 已绑定 generationId 后收到不同执行的回执：整条事件丢弃，不能改写
          // 既有 accepted（review-1 P1-#7）。
          return unchanged
        }
        if (
          receiptFromSse !== null
          && nextTurn.identity.generationId === null
          && acceptedReceiptMatches(nextTurn.identity, receiptFromSse)
        ) {
          nextTurn = {
            ...nextTurn,
            state: 'accepted',
            accepted: receiptFromSse,
            clearPending: nextTurn.operationId !== null ? true : nextTurn.clearPending,
            identity: {
              ...nextTurn.identity,
              generationId: receiptFromSse.generationId,
              observedRevision: receiptFromSse.editorRevision,
            },
          }
          const effects: ConversationEffect[] = []
          if (nextTurn.operationId !== null) {
            effects.push({
              type: 'clear_after_submission',
              receipt: receiptFromSse,
              operationId: nextTurn.operationId,
            })
          }
          return { state: withTurn(state, nextTurn), effects }
        }
      }
      const terminal = terminalFromSse(nextTurn.sse)
      if (terminal !== null) {
        // 终态到达但未匹配到 accepted 回执：不得仅凭 done 清稿，转查回取全量状态。
        if (terminal.terminal === 'done' && nextTurn.accepted === null) {
          nextTurn = { ...nextTurn, gapDetected: false }
          return enterLookup(state, nextTurn, 'unknown')
        }
        const reduction = enterTerminal(
          state,
          nextTurn,
          terminal.terminal,
          terminal.errorCode,
          terminal.errorMessage,
        )
        return reduction
      }
      return { state: withTurn(state, nextTurn), effects: [] }
    }

    case 'http_failure': {
      if (turn === null || isTerminalState(turn)) {
        return unchanged
      }
      if (
        !turnIdentityMatches(turn.identity, {
          authGeneration: state.authGeneration,
          sessionKey: state.sessionKey,
          turnId: event.turnId,
          attempt: event.attempt,
          detached: false,
        })
      ) {
        return unchanged
      }
      const classification = classifySubmissionFailure({
        status: event.status,
        code: event.code,
        acceptance: event.acceptance,
      })
      if (classification === 'stale') {
        return unchanged
      }
      const projected = event.noteContext ?? null
      const turnWithNote: ConversationTurn =
        projected !== null
          ? { ...turn, noteContext: applyNoteContextProjection(turn.noteContext, projected) }
          : turn
      if (classification === 'not_accepted') {
        const next: ConversationTurn = {
          ...turnWithNote,
          state: 'idle',
          errorCode: event.code ?? `http_${event.status}`,
          errorMessage: null,
        }
        return {
          state: withTurn(state, next),
          effects: settleEffects(turnWithNote),
        }
      }
      if (classification === 'terminal') {
        return enterTerminal(state, turnWithNote, 'error', event.code ?? `http_${event.status}`)
      }
      return enterLookup(state, turnWithNote, 'unknown')
    }

    case 'network_failure':
    case 'stream_end': {
      if (turn === null || isTerminalState(turn)) {
        return unchanged
      }
      if (
        !turnIdentityMatches(turn.identity, {
          authGeneration: state.authGeneration,
          sessionKey: state.sessionKey,
          turnId: event.turnId,
          attempt: event.attempt,
          detached: false,
        })
      ) {
        return unchanged
      }
      if (event.type === 'stream_end' && event.hadTerminal) {
        return unchanged
      }
      return enterLookup(state, turn, 'disconnect')
    }

    case 'detach': {
      if (turn === null || isTerminalState(turn) || turn.identity.detached) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        identity: { ...turn.identity, detached: true },
      }
      return {
        state: withTurn(state, next),
        effects: [{ type: 'abort_stream', turnId: next.identity.turnId }],
      }
    }

    case 'reattach': {
      if (turn === null || isTerminalState(turn)) {
        return unchanged
      }
      if (turn.state === 'lookup_pending' || turn.state === 'unknown') {
        // 断线查回期间 detach：重新接管时解除 detached 并重新发起一次有效
        // 查回；旧任务结果仍由 attempt/detached 守卫隔离（review-2 B5）。
        const next: ConversationTurn = {
          ...turn,
          identity: { ...turn.identity, detached: false },
        }
        return enterLookup(state, next, 'reattach')
      }
      const lastEventId = turn.identity.lastEventId
      const canResume = event.eligible
        && turn.identity.attempt < MAX_REATTACH_ATTEMPTS
        && (event.resumeAfter === undefined || event.resumeAfter === null || event.resumeAfter <= lastEventId + 1)
      if (!canResume) {
        if (event.eligible || event.gap === true) {
          // 热恢复不可续接（缺口/超上限）：转 durable，不跳水位（review-2 B7）。
          const next: ConversationTurn = {
            ...turn,
            identity: { ...turn.identity, detached: false },
            gapDetected: true,
          }
          return enterLookup(state, next, 'reattach')
        }
        const next: ConversationTurn = {
          ...turn,
          identity: { ...turn.identity, detached: false },
        }
        return enterLookup(state, next, 'reattach')
      }
      const next: ConversationTurn = {
        ...turn,
        state: 'streaming',
        identity: {
          ...turn.identity,
          detached: false,
          attempt: turn.identity.attempt + 1,
        },
      }
      return {
        state: withTurn(state, next),
        effects: [
          {
            type: 'open_stream',
            turnId: next.identity.turnId,
            attempt: next.identity.attempt,
            lastEventId,
          },
        ],
      }
    }

    case 'lookup_result': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      if (isTerminalState(turn)) {
        return unchanged
      }
      const view = event.view
      // #1731 HIGH-1：服务端查回可恢复的冻结事实（档位/范围/已提交稿）优先于
      // 本地 marker 冻结值；缺失时保留 turn 现有冻结值，不降级 focused。
      const applyViewFrozenFacts = (base: ConversationTurn): ConversationTurn => {
        let next = base
        const viewContextLevel =
          view.contextLevel === 'document'
          || view.contextLevel === 'focused'
          || view.contextLevel === 'workspace'
            ? view.contextLevel
            : null
        if (viewContextLevel !== null && viewContextLevel !== next.contextLevel) {
          next = { ...next, contextLevel: viewContextLevel }
        }
        const viewScope = freezeScopeSnapshot(view.scopeSnapshot ?? null)
        if (viewScope !== null) {
          next = { ...next, scopeSnapshot: viewScope }
        }
        if (next.query === '' && view.submittedDraftText !== null && view.submittedDraftText !== '') {
          next = { ...next, query: view.submittedDraftText }
        }
        return next
      }
      // 集中校验完整身份：session_ref + draft_token + idempotency_key +
      // editor_intent_hash + 已绑定 generationId（review-1 P1-#6）。
      if (!submissionViewMatches(state.sessionKey, turn.identity, view, turn.external)) {
        const failures = (turn.lookup?.failures ?? 0) + 1
        const lookup: ConversationLookupState = {
          token: view.token,
          view: turn.lookup?.view ?? null,
          failures,
          lastFailure: 'protocol',
        }
        if (failures >= BOUNDED_LOOKUP_FAILURES) {
          const next: ConversationTurn = {
            ...turn,
            state: 'unknown',
            lookup,
          }
          return {
            state: withTurn(state, next),
            effects: settleEffects(turn),
          }
        }
        return {
          state: withTurn(state, { ...turn, state: 'lookup_pending', lookup }),
          effects: [],
        }
      }
      if (view.acceptance === 'not_observed') {
        const next: ConversationTurn = applyViewFrozenFacts({
          ...turn,
          state: 'not_observed',
          // #1502 P6：not_observed 的查回仍可携带执行事实（被受理前阻止时的
          // 唯一持久痕迹）；缺失保持原值，不伪造。
          contextExecution: view.contextExecution ?? turn.contextExecution,
          lookup: { token: view.token, view, failures: 0, lastFailure: null },
        })
        return {
          state: withTurn(state, next),
          effects: settleEffects(turn),
        }
      }
      // RDLens #1500 P10 C3：not_observed 不消费投影；其余三条路径附加。
      const viewNote = view.noteContext ?? null
      const withViewNote = (base: ConversationTurn): ConversationTurn =>
        viewNote !== null
          ? { ...base, noteContext: applyNoteContextProjection(base.noteContext, viewNote) }
          : base
      // #1502 P6：查回携带的执行事实只增不减（缺失保持 turn 原值，不伪造）。
      const viewExecution = view.contextExecution ?? null
      const withViewFacts = (base: ConversationTurn): ConversationTurn =>
        applyViewFrozenFacts(
          withViewNote(viewExecution !== null ? { ...base, contextExecution: viewExecution } : base),
        )
      if (view.acceptance === 'accepted') {
        const matchesIdentity = turn.external
          ? false
          : submissionViewMatches(state.sessionKey, turn.identity, view, false)
        const next: ConversationTurn = withViewFacts({
          ...turn,
          state: 'accepted',
          clearPending: matchesIdentity && turn.operationId !== null && view.generationId !== null
            ? true
            : turn.clearPending,
          lookup: { token: view.token, view, failures: 0, lastFailure: null },
          identity: {
            ...turn.identity,
            generationId: turn.identity.generationId ?? view.generationId,
            observedRevision: view.acceptedEditorRevision ?? turn.identity.observedRevision,
          },
        })
        const effects: ConversationEffect[] = []
        if (matchesIdentity && turn.operationId !== null && view.generationId !== null) {
          effects.push({
            type: 'clear_after_submission',
            receipt: syntheticReceipt(next, view),
            operationId: turn.operationId,
          })
        }
        return { state: withTurn(state, next), effects }
      }
      if (view.acceptance === 'terminal') {
        const terminal: 'done' | 'error' = view.generationState === 'completed' ? 'done' : 'error'
        const next: ConversationTurn = withViewFacts({
          ...turn,
          incomplete: true,
          // 恢复目标必须绑定到查回观测到的 generation，durable 才能验证目标消息。
          identity: {
            ...turn.identity,
            generationId: turn.identity.generationId ?? view.generationId,
          },
          lookup: { token: view.token, view, failures: 0, lastFailure: null },
        })
        const reduction = enterTerminal(
          state,
          next,
          terminal,
          terminal === 'done' ? null : (view.generationState ?? 'failed'),
        )
        if (next.gapDetected || turn.external) {
          // 缺口后的 completed 不能静默当完整答案：保留 incomplete 并触发
          // durable 恢复（review-1 P1-#10）；冷启动 external 查回同样必须
          // 走 durable detail 恢复（不得只凭持久水位）。
          return {
            state: reduction.state,
            effects: [...reduction.effects, { type: 'durable_restore', token: view.token }],
          }
        }
        return reduction
      }
      // outcome_unknown：保留未知标记与草稿，settlement 只释放 hold。
      const next: ConversationTurn = withViewFacts({
        ...turn,
        state: 'unknown',
        lookup: { token: view.token, view, failures: 0, lastFailure: null },
      })
      return {
        state: withTurn(state, next),
        effects: settleEffects(turn),
      }
    }

    case 'lookup_failure': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      if (isTerminalState(turn)) {
        return unchanged
      }
      const failures = (turn.lookup?.failures ?? 0) + 1
      const lookup: ConversationLookupState = {
        token: event.token,
        view: turn.lookup?.view ?? null,
        failures,
        lastFailure: event.failure,
      }
      if (event.bounded) {
        const next: ConversationTurn = {
          ...turn,
          state: 'unknown',
          lookup,
        }
        return {
          state: withTurn(state, next),
          effects: settleEffects(turn),
        }
      }
      return {
        state: withTurn(state, { ...turn, lookup }),
        effects: [],
      }
    }

    case 'manual_lookup': {
      if (turn === null || isTerminalState(turn)) {
        return unchanged
      }
      return {
        state: withTurn(state, {
          ...turn,
          lookup: turn.lookup ?? {
            token: event.token ?? turn.identity.draftToken,
            view: null,
            failures: 0,
            lastFailure: null,
          },
        }),
        effects: [
          lookupEffect(
            turn,
            event.reason ?? 'manual',
            event.token ?? turn.identity.draftToken,
          ),
        ],
      }
    }

    case 'clear_settled': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      // 只结算当前 turn 自己的 operationId：旧 turn 的迟到 clear ACK 不得
      // 释放新 turn 的 hold（review-1 P1-#9）。
      if (turn.operationId === null || turn.operationId !== event.operationId) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        operationId: null,
        clearPending: false,
      }
      return {
        state: withTurn(state, next),
        effects: [{ type: 'release_hold', operationId: event.operationId }],
      }
    }

    case 'external_lookup': {
      if (turn !== null && !isTerminalState(turn) && turn.state !== 'idle') {
        return unchanged
      }
      const sequence = state.sequence + 1
      const identity: ConversationTurnIdentity = {
        authGeneration: state.authGeneration,
        sessionKey: state.sessionKey,
        sessionId: event.sessionId,
        turnId: `external-${sequence}`,
        draftToken: event.token,
        idempotencyKey: '',
        requestedRevision: 0,
        editorIntentHash: '',
        observedRevision: null,
        generationId: null,
        attempt: 0,
        lastEventId: 0,
        detached: false,
        terminal: null,
      }
      const nextTurn: ConversationTurn = {
        identity,
        state: 'lookup_pending',
        sse: createSseState(),
        query: typeof event.query === 'string' ? event.query : '',
        operationId: null,
        accepted: null,
        errorCode: null,
        errorMessage: null,
        gapDetected: false,
        lookup: null,
        clearPending: false,
        incomplete: true,
        external: true,
        noteContext: null,
        contextExecution: null,
        contextLevel: normalizeFrozenContextLevel(event.contextLevel),
        scopeSnapshot: freezeScopeSnapshot(event.scopeSnapshot),
      }
      const history = turn === null ? state.history : pushHistory(state, turn)
      return {
        state: { ...state, turn: nextTurn, history, sequence },
        effects: [{ type: 'lookup_submission', token: event.token, reason: 'cold_start' }],
      }
    }

    case 'abandon_unknown': {
      if (turn === null || turn.identity.turnId !== event.turnId || turn.state !== 'unknown') {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        state: 'terminal',
        identity: { ...turn.identity, terminal: turn.identity.terminal ?? 'error' },
        errorCode: turn.errorCode ?? 'retry_after_unknown',
      }
      return { state: withTurn(state, next), effects: settleEffects(turn) }
    }

    case 'durable_restored': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        incomplete: event.complete ? false : turn.incomplete,
      }
      return { state: withTurn(state, next), effects: [] }
    }

    case 'note_context_projected': {
      if (turn === null || isTerminalState(turn) || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        noteContext: applyNoteContextProjection(turn.noteContext, event.projection),
      }
      return { state: withTurn(state, next), effects: [] }
    }

    case 'note_context_exchange_started': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      const handoff = turn.noteContext
      if (handoff === null || handoff.phase === 'exchanging' || ABSORBING_PHASES.has(handoff.phase)) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        noteContext: {
          ...handoff,
          phase: 'exchanging',
          chosenScope: event.scope,
          lastError: null,
          attempts: handoff.attempts + 1,
        },
      }
      return { state: withTurn(state, next), effects: [] }
    }

    case 'note_context_exchange_succeeded': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      const handoff = turn.noteContext
      if (handoff === null) {
        return unchanged
      }
      // 吸收态单调：迟到的兑换成功不得把 expired/unavailable 升级。
      if (ABSORBING_PHASES.has(handoff.phase)) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        noteContext: {
          phase: 'redeemed',
          projection: event.result.projection,
          chosenScope: event.result.projection.redemption.synthesisScope ?? handoff.chosenScope,
          generationId: event.result.generationId,
          jobId: event.result.jobId,
          lastError: null,
          attempts: handoff.attempts,
          protocolError: handoff.protocolError,
        },
      }
      return { state: withTurn(state, next), effects: [] }
    }

    case 'note_context_exchange_failed': {
      if (turn === null || turn.identity.turnId !== event.turnId) {
        return unchanged
      }
      const handoff = turn.noteContext
      if (handoff === null) {
        return unchanged
      }
      // 吸收态单调：迟到的兑换失败不得把 redeemed 降级。
      if (ABSORBING_PHASES.has(handoff.phase)) {
        return unchanged
      }
      const next: ConversationTurn = {
        ...turn,
        noteContext: {
          ...handoff,
          phase: noteContextFailurePhase(event.status, event.code),
          lastError: { status: event.status, code: event.code, retryable: event.retryable },
        },
      }
      return { state: withTurn(state, next), effects: [] }
    }
  }
}

/** 兑换失败 → 相位（服务端稳定码优先，状态码兜底）。 */
function noteContextFailurePhase(
  status: number | null,
  code: string | null,
): NoteContextExchangePhase {
  if (status === 410 || code === 'note_context_expired') {
    return 'expired'
  }
  if (
    status === 426 ||
    status === 404 ||
    code === 'note_context_contract_unsupported' ||
    code === 'note_context_unavailable' ||
    code === 'project_deleted'
  ) {
    return 'unavailable'
  }
  if (
    code === 'note_context_scope_conflict' ||
    code === 'note_context_model_mismatch' ||
    code === 'note_context_note_changed' ||
    code === 'note_context_request_invalid' ||
    code === 'epoch_mismatch' ||
    status === 422
  ) {
    return 'conflict'
  }
  return 'failed'
}

/** SSE 回执（wire 已校验）→ 投影；形状非法返回 null。 */
function acceptedReceiptFromEvent(
  wire: NonNullable<ResearchSseEvent['accepted']>,
): ResearchAcceptedReceipt | null {
  const ref: ResearchSessionRef = {
    domain: 'research',
    kind: wire.session_ref.kind,
    projectId: wire.session_ref.project_id,
    sessionId: wire.session_ref.session_id,
    sourceId: wire.session_ref.source_id,
  }
  return {
    ref,
    generationId: wire.generation_id,
    requestId: wire.request_id,
    editorRevision: wire.editor_revision,
    draftToken: wire.draft_token,
    editorIntentHash: wire.editor_intent_hash,
  }
}

/** 由查回结果构造清稿所需回执投影（用于 accepted 后补清稿）。 */
function syntheticReceipt(
  turn: ConversationTurn,
  view: ConversationSubmissionView,
): ResearchAcceptedReceipt {
  const accepted = turn.accepted
  if (accepted !== null) {
    return accepted
  }
  // 查回响应携带同一个 session_ref；request_id 不在 submission_response 中，
  // 仅记录用途，缺失时置空串（不参与受理等值匹配）。
  return {
    ref: view.ref,
    generationId: view.generationId ?? '',
    requestId: '',
    editorRevision: view.acceptedEditorRevision ?? turn.identity.requestedRevision,
    draftToken: view.token,
    editorIntentHash: view.editorIntentHash ?? turn.identity.editorIntentHash,
  }
}

// ---------------------------------------------------------------------------
// Issue #1013（D1-E-2）§2.10：citation → durable message 的「返回原回答」目标
//
// 纯函数层（不直接读 window；storage 由调用方注入，便于测试）。
// 耐久目标 = citation 身份（doc/doc_version/chunk_id/page_idx）+ durable
// message_id + 会话身份；写本 tab 的 sessionStorage 与 localStorage（跨重开
// 保留）。**不写入也不依赖 `chat_anchor`**——滚动锚点仍只表达最后阅读位置，
// 普通滚动覆盖 chat_anchor 不影响返回目标。
// ---------------------------------------------------------------------------

/** citation 身份（往返匹配用；缺失字段用 null 表示）。 */
export interface ReturnTargetCitation {
  /** citation 指向的公共 Source ID。 */
  readonly sourceId: string
  readonly docId: string
  readonly docVersion: string | null
  readonly chunkId: string | null
  readonly pageIdx: number | null
}

/** 「返回原回答」的耐久目标（localStorage/sessionStorage 同形状）。 */
export interface SessionReturnTarget {
  readonly version: 1
  readonly projectId: string
  /** `sessionKey(ref)`（含 kind/source，避免跨会话误命中）。 */
  readonly sessionKey: string
  readonly sessionId: string
  readonly kind: 'global' | 'source'
  /** source 会话的 source_id；global 为 null。 */
  readonly sourceSessionSourceId: string | null
  readonly messageId: string
  readonly citation: ReturnTargetCitation
  readonly recordedAt: string
}

/** storage 键前缀（按 project + citation 来源隔离：来源详情按来源读最新目标）。 */
export const RETURN_TARGET_STORAGE_PREFIX = 'rdlens.research.return-target.v1'

/**
 * 键：`<prefix>/<project>/<sessionId>/<citationSourceId>`。
 *
 * Issue #1013 复审 M-01：键必须含 **session**（计划 §2.10「键含
 * project/session」）——只按来源共享键会让会话 A 记录的返回目标在会话 B
 * 打开同一来源时被读出，点击后跳到另一会话（§2.13 fail 判据）。
 */
export function returnTargetStorageKey(
  projectId: string,
  citationSourceId: string,
  sessionId: string,
): string {
  return [
    RETURN_TARGET_STORAGE_PREFIX,
    encodeURIComponent(projectId),
    encodeURIComponent(sessionId),
    encodeURIComponent(citationSourceId),
  ].join('/')
}

/**
 * v1 旧键（键不含 session；值里带 sessionId）：只读兼容，不再写入。
 *
 * 复审 F02：升级前写入的条目必须仍能被「返回原回答」找到，因此读取路径
 * 保留旧键回退；新写入一律走含 session 的 `returnTargetStorageKey`。
 */
export function legacyReturnTargetStorageKey(
  projectId: string,
  citationSourceId: string,
): string {
  return [
    RETURN_TARGET_STORAGE_PREFIX,
    encodeURIComponent(projectId),
    encodeURIComponent(citationSourceId),
  ].join('/')
}

/** 可由任意 storage 实现的最小子集（便于测试注入）。 */
export interface ReturnTargetStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
  /**
   * 可选枚举能力（浏览器 `Storage` 原生具备）。返回目标的键含 session，
   * 「按 citation 来源取最近一条」无法预知全部历史 session，必须能枚举。
   */
  readonly length?: number
  key?(index: number): string | null
}

function isNonEmpty(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/**
 * 构造返回目标；身份非法（空 message/session/来源）→ null（不得写半条）。
 */
export function buildSessionReturnTarget(input: {
  readonly projectId: string
  readonly ref: ResearchSessionRef
  readonly messageId: string
  readonly citation: ReturnTargetCitation
  readonly recordedAt?: string
}): SessionReturnTarget | null {
  const { projectId, ref, messageId, citation } = input
  if (!isNonEmpty(projectId) || !isNonEmpty(ref.sessionId) || !isNonEmpty(messageId)) {
    return null
  }
  if (!isNonEmpty(citation.sourceId) || !isNonEmpty(citation.docId)) return null
  return {
    version: 1,
    projectId,
    sessionKey: sessionKey(ref),
    sessionId: ref.sessionId,
    kind: ref.kind,
    sourceSessionSourceId: ref.kind === 'source' ? ref.sourceId : null,
    messageId,
    citation: {
      sourceId: citation.sourceId,
      docId: citation.docId,
      docVersion: citation.docVersion ?? null,
      chunkId: citation.chunkId ?? null,
      pageIdx: citation.pageIdx ?? null,
    },
    recordedAt: input.recordedAt ?? new Date().toISOString(),
  }
}

function parseReturnTarget(raw: string | null, projectId: string): SessionReturnTarget | null {
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>
  if (value.version !== 1) return null
  if (value.projectId !== projectId) return null
  const citation = value.citation
  if (typeof citation !== 'object' || citation === null) return null
  const citationRecord = citation as Record<string, unknown>
  if (!isNonEmpty(value.sessionKey) || !isNonEmpty(value.sessionId)) return null
  if (value.kind !== 'global' && value.kind !== 'source') return null
  if (!isNonEmpty(value.messageId)) return null
  if (!isNonEmpty(citationRecord.sourceId) || !isNonEmpty(citationRecord.docId)) return null
  if (!isNonEmpty(value.recordedAt)) return null
  const pageIdx = citationRecord.pageIdx
  const chunkId = citationRecord.chunkId
  const docVersion = citationRecord.docVersion
  if (pageIdx !== null && !(typeof pageIdx === 'number' && Number.isInteger(pageIdx) && pageIdx >= 0)) {
    return null
  }
  if (chunkId !== null && !isNonEmpty(chunkId)) return null
  if (docVersion !== null && !isNonEmpty(docVersion)) return null
  return {
    version: 1,
    projectId,
    sessionKey: value.sessionKey,
    sessionId: value.sessionId,
    kind: value.kind,
    sourceSessionSourceId:
      typeof value.sourceSessionSourceId === 'string' ? value.sourceSessionSourceId : null,
    messageId: value.messageId,
    citation: {
      sourceId: citationRecord.sourceId,
      docId: citationRecord.docId,
      docVersion: docVersion as string | null,
      chunkId: chunkId as string | null,
      pageIdx: pageIdx as number | null,
    },
    recordedAt: value.recordedAt,
  }
}

/** 枚举 storage 的全部键；实现不支持枚举 → null（调用方退回候选 session）。 */
function listReturnTargetKeys(storage: ReturnTargetStorage): string[] | null {
  const length = storage.length
  if (typeof length !== 'number' || typeof storage.key !== 'function') return null
  const keys: string[] = []
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index)
    if (typeof key === 'string') keys.push(key)
  }
  return keys
}

/** 按 storage 键读取并解析；来源/项目不匹配 → null（不串用）。 */
function readTargetAtKey(
  storage: ReturnTargetStorage,
  key: string,
  projectId: string,
  citationSourceId: string,
): SessionReturnTarget | null {
  const parsed = parseReturnTarget(storage.getItem(key), projectId)
  if (parsed === null || parsed.citation.sourceId !== citationSourceId) return null
  return parsed
}

/**
 * 读某会话在某来源上的返回目标（storage 不可用/损坏 → null，不抛错）。
 *
 * M-01：按 `(project, sessionId, citationSourceId)` 精确命中；命中的记录
 * 还必须与请求的 sessionId 一致（防御键值被旧版本/手工写入错配）。
 * 旧 v1 键（无 session 段）只读回退：值内 sessionId 必须与请求一致。
 */
export function readSessionReturnTarget(
  storage: ReturnTargetStorage | null | undefined,
  projectId: string,
  citationSourceId: string,
  sessionId: string,
): SessionReturnTarget | null {
  if (storage === null || storage === undefined) return null
  if (sessionId.length === 0) return null
  try {
    const direct = readTargetAtKey(
      storage,
      returnTargetStorageKey(projectId, citationSourceId, sessionId),
      projectId,
      citationSourceId,
    )
    if (direct !== null && direct.sessionId === sessionId) return direct
    const legacy = readTargetAtKey(
      storage,
      legacyReturnTargetStorageKey(projectId, citationSourceId),
      projectId,
      citationSourceId,
    )
    if (legacy !== null && legacy.sessionId === sessionId) return legacy
    return null
  } catch {
    return null
  }
}

function latestOf(candidates: readonly SessionReturnTarget[]): SessionReturnTarget | null {
  let best: SessionReturnTarget | null = null
  for (const candidate of candidates) {
    if (best === null) {
      best = candidate
      continue
    }
    if (candidate.recordedAt > best.recordedAt) {
      best = candidate
      continue
    }
    // 同 recordedAt 也必须确定性（按 sessionId 字典序稳定选择）。
    if (candidate.recordedAt === best.recordedAt && candidate.sessionId > best.sessionId) {
      best = candidate
    }
  }
  return best
}

/**
 * 读取同一 citation 来源的**最新**返回目标（按 `recordedAt` 确定性取最新）。
 *
 * 目标键含 session（M-01），打开来源时不可能预知全部历史会话，因此优先
 * 枚举 storage 中 `<prefix>/<project>/.../<citationSourceId>` 键（含旧 v1
 * 无 session 键）；storage 不支持枚举时退回 `candidateSessionIds` 精确读取。
 * 返回的目标仍携带其自身 session——page 据此切回目标会话（绝不落到其它
 * 会话的当前消息）。
 */
export function readLatestSessionReturnTarget(
  storage: ReturnTargetStorage | null | undefined,
  projectId: string,
  citationSourceId: string,
  candidateSessionIds: readonly string[] = [],
): SessionReturnTarget | null {
  if (storage === null || storage === undefined) return null
  const uniqueCandidates = [
    ...new Set(candidateSessionIds.filter((sessionId) => sessionId.length > 0)),
  ]
  const candidates: SessionReturnTarget[] = []
  // M-01（复审）：候选会话非空时**只**读这些 session 的精确键——
  // 绝不枚举该 project/source 下其它会话的目标（探针：storage 仅 sess_A 且
  // candidates=['sess_B'] 必须返回 null）。旧 v1 无 session 段键由
  // `readSessionReturnTarget` 读取并校验其 `sessionId ∈ candidates`。
  if (uniqueCandidates.length > 0) {
    for (const sessionId of uniqueCandidates) {
      const target = readSessionReturnTarget(storage, projectId, citationSourceId, sessionId)
      if (target !== null) candidates.push(target)
    }
    return latestOf(candidates)
  }
  // 候选为空：仅在调用方未提供候选（旧调用方/不支持枚举的注入存储）时保留
  // 枚举兜底（含旧 v1 无 session 键）。
  try {
    const keys = listReturnTargetKeys(storage)
    if (keys !== null) {
      const prefix = `${RETURN_TARGET_STORAGE_PREFIX}/${encodeURIComponent(projectId)}/`
      for (const key of keys) {
        if (!key.startsWith(prefix)) continue
        const segments = key.slice(prefix.length).split('/')
        // 旧 v1：<prefix>/<project>/<source>；新：<prefix>/<project>/<session>/<source>。
        if (segments.length !== 1 && segments.length !== 2) continue
        let decodedSource: string
        try {
          decodedSource = decodeURIComponent(segments[segments.length - 1] ?? '')
        } catch {
          continue
        }
        if (decodedSource !== citationSourceId) continue
        const target = readTargetAtKey(storage, key, projectId, citationSourceId)
        if (target !== null) candidates.push(target)
      }
    }
  } catch {
    // 枚举失败不阻断（候选为空时无精确读取可退，直接返回 null）。
  }
  return latestOf(candidates)
}

/** 写返回目标（失败 → false，不阻断 citation 跳转）。 */
export function writeSessionReturnTarget(
  storage: ReturnTargetStorage | null | undefined,
  target: SessionReturnTarget,
): boolean {
  if (storage === null || storage === undefined) return false
  try {
    storage.setItem(
      returnTargetStorageKey(target.projectId, target.citation.sourceId, target.sessionId),
      JSON.stringify(target),
    )
    return true
  } catch {
    return false
  }
}

/**
 * 同时写 sessionStorage 与 localStorage（本 tab 即时返回 + 跨重开保留）。
 *
 * 任一写成功即返回 target；都不可用 → null（UI 仍可本次内存内返回）。
 */
export function recordSessionReturnTarget(input: {
  readonly target: SessionReturnTarget | null
  readonly sessionStorage?: ReturnTargetStorage | null
  readonly localStorage?: ReturnTargetStorage | null
}): SessionReturnTarget | null {
  const target = input.target
  if (target === null) return null
  const wroteSession = writeSessionReturnTarget(input.sessionStorage, target)
  const wroteLocal = writeSessionReturnTarget(input.localStorage, target)
  return wroteSession || wroteLocal ? target : null
}

/**
 * 多 storage（按调用方给定优先级）+ 单 citation 来源的「最新目标」读取：
 * 打开来源时用它恢复链（目标自带 session，page 负责切回该会话）。
 *
 * 无 `sessionIds` 时完全依赖 storage 枚举（浏览器 Storage 支持）；不支持
 * 枚举的注入实现可传候选 session 兜底。
 */
export function readLatestReturnTarget(input: {
  readonly storages: readonly (ReturnTargetStorage | null | undefined)[]
  readonly projectId: string
  readonly citationSourceId: string
  readonly candidateSessionIds?: readonly string[]
}): SessionReturnTarget | null {
  for (const storage of input.storages) {
    const found = readLatestSessionReturnTarget(
      storage,
      input.projectId,
      input.citationSourceId,
      input.candidateSessionIds ?? [],
    )
    if (found !== null) return found
  }
  return null
}

/**
 * citation 点击 → 构造并**尽力**记录返回目标：message_id 缺失/身份非法 →
 * null（不写半条）；storage 全部不可用时不伪造“已记录”，但仍返回本次内存
 * 目标（本页可即时返回；重开由「无 storage → position_unavailable」兜底）。
 */
export function recordCitationReturnTarget(input: {
  readonly projectId: string
  readonly ref: ResearchSessionRef
  readonly messageId: string | null
  readonly citation: ReturnTargetCitation
  readonly sessionStorage?: ReturnTargetStorage | null
  readonly localStorage?: ReturnTargetStorage | null
}): SessionReturnTarget | null {
  if (input.messageId === null || input.messageId.length === 0) return null
  const target = buildSessionReturnTarget({
    projectId: input.projectId,
    ref: input.ref,
    messageId: input.messageId,
    citation: input.citation,
  })
  if (target === null) return null
  recordSessionReturnTarget({
    target,
    sessionStorage: input.sessionStorage,
    localStorage: input.localStorage,
  })
  return target
}

/** 「返回原回答」动作计划（page 只据此切 surface / 下发滚动请求）。 */
export type ReturnToAnswerPlan =
  | {
      readonly kind: 'navigate'
      readonly surface: 'global' | 'source'
      readonly sessionId: string
      /** 目标 source 会话的来源（source surface 切换/校验用；global 为 null）。 */
      readonly sourceId: string | null
      readonly messageId: string
      /** M-01 后 navigate 恒为 false：目标会话必须已是当前 active 会话。 */
      readonly needsSwitch: boolean
    }
  | {
      readonly kind: 'unavailable'
      readonly reason: 'missing_target' | 'invalid_target' | 'session_mismatch'
    }

/**
 * 返回原回答的**会话安全**决策（复审 M-01）：
 * - 无目标 / target 缺少 source 绑定 → unavailable（UI 显示
 *   position_unavailable，不跳最新）；
 * - 目标会话**不是**当前该 surface 的 active 会话 → unavailable
 *   （`session_mismatch`）：读侧已按候选会话过滤，这里再防御 stale state，
 *   **绝不切到其它会话**（计划 §2.13）；
 * - 目标会话已 active → navigate（只切 surface + 滚动；needsSwitch 恒 false）。
 */
export function planReturnToAnswer(input: {
  readonly target: SessionReturnTarget | null
  readonly globalRef: ResearchSessionRef | null
  readonly sourceRef: ResearchSessionRef | null
}): ReturnToAnswerPlan {
  const target = input.target
  if (target === null) return { kind: 'unavailable', reason: 'missing_target' }
  if (target.kind === 'source' && target.sourceSessionSourceId === null) {
    return { kind: 'unavailable', reason: 'invalid_target' }
  }
  const active = target.kind === 'source' ? input.sourceRef : input.globalRef
  if (active === null || active.sessionId !== target.sessionId) {
    return { kind: 'unavailable', reason: 'session_mismatch' }
  }
  return {
    kind: 'navigate',
    surface: target.kind,
    sessionId: target.sessionId,
    sourceId: target.kind === 'source' ? target.sourceSessionSourceId : null,
    messageId: target.messageId,
    needsSwitch: false,
  }
}

/** citation 是否匹配给定身份（doc_id 必配；其余可空字段在提供时逐项等值）。 */
export function citationMatchesReturnIdentity(
  citation: {
    readonly docId?: string | null
    readonly docVersion?: string | null
    readonly chunkId?: string | null
    readonly pageIdx?: number | null
  },
  identity: Omit<ReturnTargetCitation, 'sourceId'>,
): boolean {
  if ((citation.docId ?? null) === null) return false
  if (citation.docId !== identity.docId) return false
  if (identity.docVersion !== null && (citation.docVersion ?? null) !== identity.docVersion) {
    return false
  }
  if (identity.chunkId !== null && (citation.chunkId ?? null) !== identity.chunkId) {
    return false
  }
  if (identity.pageIdx !== null && (citation.pageIdx ?? null) !== identity.pageIdx) {
    return false
  }
  return true
}
