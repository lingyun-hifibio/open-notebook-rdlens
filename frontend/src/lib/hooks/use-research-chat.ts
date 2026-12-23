'use client'

/**
 * Research Chat SSE 交互状态机（UI-03，契约 v0 §8.2/§9）。
 *
 * - 单轮 turn = 用户消息 + 助手消息；助手消息内容由 SSE reducer 维护
 *   （乱序/重复事件按 event_id 去重排序，终态恰好一次）。
 * - 断线（传输层）自动重连：第二次起携带 `Last-Event-ID`（§9.5）；
 *   409 按 body code 语义（评审 R-A/R-B：generation_in_progress 同键
 *   自愈重连 / 其余终态 conflict_busy）。
 * - 服务端 `error` 终态不重连；可重试错误码由 UI 标记。
 * - 浏览器断开 ≠ 取消：中止 fetch 只是停止本地读取，服务端继续
 *   （§9.6）；本 hook 不提供 Chat 取消。
 * - Issue #302：`session_id` 首知（响应头 X-Chat-Session-Id / done 事件）
 *   即持久化 localStorage（key 含 project_id）；mount 时拉取会话详情
 *   重放历史并续接同一会话（刷新恢复）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  exchangeNoteContext,
  getChatSubmission,
  getResearchChatSession,
  newIdempotencyKey,
  openResearchChatStream,
  researchApiErrorDetail,
  type ResearchGlobalChatCard,
  type ResearchGlobalChatMessage,
} from '@/lib/research/api'
import { noteContextExchangeInputFromBody } from '@/lib/research/note-context-handoff'
import {
  applySseEvent,
  createSseState,
  parseContextCoverageWire,
  parseContextReportWire,
  projectContextReport,
  type ResearchAcceptedReceipt,
  type ResearchSseState,
} from '@/lib/research/sse'
import { parseContextExecution, type ContextExecution } from '@/lib/research/execution-state'
import {
  sessionKey,
  parseSubmissionResponse,
  parseMessageSelection,
  selectionContextToWire,
  observeMessageProjectionVersion,
  readMessageWorkPurpose,
  SESSION_CONTRACT_HEADER,
  SESSION_CONTRACT_VERSION,
  type MessageProjectionVersion,
  type ResearchAcceptanceState,
  type ResearchContextReportProjection,
  type ResearchSessionRef,
  type ResearchSessionVisibility,
  type WireSelectionContext,
  type WireSelectionProjection,
} from '@/lib/research/session-contract'
import {
  clearActiveSubmission,
  listSubmissionMarkers,
  persistableSubmissionHeaders,
  readActiveSubmission,
  readSubmissionMarker,
  writeActiveSubmission,
  writeSubmissionMarker,
  SESSION_SUBMISSION_MARKER_VERSION,
  type SessionCacheAuthority,
  type SessionCacheScope,
  type SessionSubmissionMarker,
} from '@/lib/research/session-cache'
import type {
  ConversationController,
  ConversationLookupFrozen,
  ConversationSendInput,
  ConversationTransport,
  SessionRuntime,
} from '@/lib/research/session-runtime'
import type {
  ConversationTurnState,
  NoteContextHandoffState,
} from '@/lib/research/conversation-machine'
import { buildSourceScope } from '@/lib/research/c05-request'
import {
  parseMessageScopes,
  type ResearchMessageScopeProjection,
} from '@/lib/research/c05-scope-projection'
import {
  frozenNegotiatedRequestVersions,
  type NegotiatedRequestVersions,
} from '@/lib/research/request-negotiation'
import type {
  ResearchChatRequest,
  ResearchContextLevel,
  ResearchWorkPurpose,
  ResearchWorkPurposeSource,
} from '@/lib/research/types'
import { isResearchContextLevel } from '@/lib/research/types'
import { classifyC05Error } from '@/lib/research/c05-error-actions'
import {
  parseGenerationIdFromMessageId,
  selectBoundAssistantRow,
  type ChatOriginRow,
} from '@/lib/research/chat-origin'
import type {
  ResearchCitationDisplayItem,
  ResearchContextCoverage,
  ResearchSseEvent,
  ResearchTokenUsage,
} from '@/lib/research/types'
import type { ResearchScopeMode, ResearchScopeSnapshot } from '@/lib/research/scope'

/** Issue #302：刷新恢复的持久化键（key 含 project_id 维度，防跨项目串会话） */
const LAST_SESSION_STORAGE_PREFIX = 'rdlens.research.chat.last-session.'

function lastSessionStorageKey(projectId: string): string {
  return `${LAST_SESSION_STORAGE_PREFIX}${projectId}`
}

function readStoredSessionId(projectId: string): string | null {
  try {
    return localStorage.getItem(lastSessionStorageKey(projectId))
  } catch {
    return null
  }
}

function persistSessionId(projectId: string, sessionId: string): void {
  try {
    localStorage.setItem(lastSessionStorageKey(projectId), sessionId)
  } catch {
    // storage 不可用（隐私模式等）时静默跳过——只影响刷新恢复，不影响流
  }
}

function clearStoredSessionId(projectId: string): void {
  try {
    localStorage.removeItem(lastSessionStorageKey(projectId))
  } catch {
    // 同上：静默
  }
}

/**
 * 刷新恢复时对持久化 17 字段 Citation 快照的展示归一
 * （兼容 SSE 9 字段与持久化快照，page_idx 可空不显示页码）。
 */
export function normalizeCitation(raw: Record<string, unknown>): ResearchCitationDisplayItem {
  const citationId = raw.citation_id
  const pageIdx = raw.page_idx
  // Issue #1013（D1-E-2）§2.10：保留 citation 身份（doc_version/chunk_id/
  // doc_display_name）供「返回原回答」按身份反查 durable message；缺字段
  // 保持 undefined（toEqual 语义下不引入空键）。
  const identity: Pick<
    ResearchCitationDisplayItem,
    'doc_version' | 'chunk_id' | 'doc_display_name'
  > = {}
  if (typeof raw.doc_version === 'string') identity.doc_version = raw.doc_version
  if (typeof raw.chunk_id === 'string') identity.chunk_id = raw.chunk_id
  if (typeof raw.doc_display_name === 'string') identity.doc_display_name = raw.doc_display_name
  return {
    citation_id: typeof citationId === 'string' || typeof citationId === 'number'
      ? citationId
      : 0,
    claim: typeof raw.claim === 'string' ? raw.claim : '',
    doc_id: typeof raw.doc_id === 'string' ? raw.doc_id : '',
    page_idx: typeof pageIdx === 'number' ? pageIdx : null,
    confidence:
      typeof raw.confidence === 'string' || typeof raw.confidence === 'number'
        ? raw.confidence
        : null,
    ...identity,
  }
}

/** 后台 Generation 恢复提示（如实呈现刷新前未完成/失败的在途轮，不显示假进行中） */
export interface ResearchBackgroundNotice {
  kind: 'running' | 'failed'
  count: number
  failureCode: string | null
}

function noticeFromCards(cards: ResearchGlobalChatCard[]): ResearchBackgroundNotice | null {
  const running = cards.filter(
    (card) => card.status === 'queued' || card.status === 'running',
  )
  const failed = cards.filter(
    (card) => card.status === 'failed' || card.status === 'unknown',
  )
  if (running.length === 0 && failed.length === 0) {
    return null
  }
  if (failed.length > 0) {
    return {
      kind: 'failed',
      count: failed.length,
      failureCode: failed[0].failure_code ?? null,
    }
  }
  return { kind: 'running', count: running.length, failureCode: null }
}

/** Issue #881：卡是否仍表示「在途/待交付」（需要收敛）。 */
function isRunningCard(card: ResearchGlobalChatCard): boolean {
  return card.status === 'running' || card.status === 'queued'
}

/**
 * Issue #881：已观测终态或已交付的在途卡不得再下发（假的 running 卡会在服务端
 * 终态后永久残留）。failed/unknown 卡是真实终态呈现，必须保留。
 */
function hideStaleRunningCards(
  cards: readonly ResearchGlobalChatCard[],
  terminalGenerations: ReadonlySet<string>,
  deliveredGenerations: ReadonlySet<string>,
): ResearchGlobalChatCard[] {
  return cards.filter((card) => {
    if (!isRunningCard(card)) return true
    return !terminalGenerations.has(card.generation_id)
      && !deliveredGenerations.has(card.generation_id)
  })
}

/**
 * Issue #881：从详情消息中解析已交付的 generation（assistant 持久行的
 * `message_id=msg_<gen>_assistant`）。出现即代表该 generation 的正文已落库，
 * 对应在途卡是陈旧展示。
 */
function collectDeliveredGenerations(messages: unknown): Set<string> {
  const delivered = new Set<string>()
  if (!Array.isArray(messages)) return delivered
  for (const row of messages) {
    if (typeof row !== 'object' || row === null) continue
    const record = row as { role?: unknown; message_id?: unknown }
    if (record.role !== 'assistant' || typeof record.message_id !== 'string') continue
    const generationId = parseGenerationIdFromMessageId(record.message_id)
    if (generationId !== null) delivered.add(generationId)
  }
  return delivered
}

/**
 * Issue #881（F5）：容量报告等值比较（序列化兜底，序列化失败按不等处理）。
 * 每次 captureDetail 都会重建报表对象，不能用引用比较。
 */
function sameContextReport(a: unknown, b: unknown): boolean {
  if (a === b) return true
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/**
 * Issue #881（F5）：Generation 卡片字段等值比较——每次详情响应都会重建卡对象，
 * 引用恒不等会让「等值跳过」永久失效（收敛窗口内每 2s 冗余 setState）。
 * 只比较影响展示/判停的字段；created_at 等仅展示时间戳的变化不触发重渲染。
 */
function sameCard(a: ResearchGlobalChatCard, b: ResearchGlobalChatCard): boolean {
  return a.generation_id === b.generation_id
    && a.status === b.status
    && (a.job_id ?? null) === (b.job_id ?? null)
    && (a.failure_code ?? null) === (b.failure_code ?? null)
    && (a.context_level ?? null) === (b.context_level ?? null)
    && (a.model_id ?? null) === (b.model_id ?? null)
    && sameContextReport(
      a.context_report,
      (b as { context_report?: unknown }).context_report,
    )
}

/**
 * Issue #881（F2）：turn 是否处于活跃执行状态——只有这些状态由 live 流/控制器
 * 自身收敛；`terminal/unknown/not_observed/idle` 会在 runtime 长期驻留，
 * 不得据此永久停止详情轮询。
 */
function isActiveTurnState(state: ConversationTurnState): boolean {
  return state === 'preparing'
    || state === 'submitting'
    || state === 'accepted'
    || state === 'streaming'
    || state === 'lookup_pending'
}

/** 断线/409 的最大重连尝试次数（含首次） */
export const MAX_STREAM_ATTEMPTS = 3

/**
 * 会话读取页数上限（restore 与 origin 解析共用，review #8）——防御异常会话，
 * 不依赖单会话规模假设。每页 ≤50 行。
 */
const SESSION_READ_PAGE_CAP = 1000

/**
 * RDLens #892：durable detail 尾部窗口大小（恢复/收敛固定 50；后端 limit 上限 100）。
 */
const DETAIL_WINDOW_LIMIT = 50

/**
 * RDLens #892 + #896：组合展示列表 = 更早的行（严格早于窗口）+ 窗口内行。
 *
 * - 更早的行里 id 与窗口重叠的（同一消息的另一份副本，例如受限副本）**不重复
 *   插入**（窗口内的位置才是它的阅读位置）；
 * - 若重叠的那份是**受限副本** → 就地替换窗口内的非受限副本（F4：更严格的
 *   可见性胜出）。
 */
function composeDurableRows(
  older: readonly ResearchChatTurn[],
  window: readonly ResearchChatTurn[],
): ResearchChatTurn[] {
  const keyOf = (turn: ResearchChatTurn): string => turn.serverMessageId ?? turn.id
  const windowIndex = new Map<string, number>()
  window.forEach((turn, index) => {
    const key = keyOf(turn)
    if (!windowIndex.has(key)) windowIndex.set(key, index)
  })
  const olderOnly: ResearchChatTurn[] = []
  const restrictedByKey = new Map<string, ResearchChatTurn>()
  for (const turn of older) {
    const key = keyOf(turn)
    const index = windowIndex.get(key)
    if (index === undefined) {
      olderOnly.push(turn)
      continue
    }
    if (
      turn.recordVisibility === 'restricted'
      && window[index]?.recordVisibility !== 'restricted'
    ) {
      restrictedByKey.set(key, turn)
    }
  }
  const incoming = window.map((turn) => restrictedByKey.get(keyOf(turn)) ?? turn)
  return mergeDurableTurns(olderOnly, incoming, false)
}

/**
 * RDLens #892：按 `message_id` 合并 durable 行（阅读顺序；默认首见保留）。
 *
 * 收敛 tick 读的是**尾部窗口**（desc）：若整表替换，已通过「加载更早的
 * 消息」取回的历史行会被尾部窗口抹掉 → 必须合并而非替换。
 *
 * 语义（审查 F4）：
 * - 已存在的 id：**原位保留**（不重排）；仅当后到副本是**受限副本**
 *   （`record_visibility=restricted`）时替换原行——更严格的可见性胜出，
 *   否则旧正文会继续显示；
 * - 新增 id：按 `incomingIsOlder` 插到列表**前面**（更早的一页）或**后面**
 *   （更新的一批）。
 *
 * @param current  已加载的行（含更早的历史行）
 * @param incoming 本次读到的行
 * @param incomingIsOlder incoming 是否比 current 更早（更早的一批排在前面）
 */
function mergeDurableTurns(
  current: readonly ResearchChatTurn[],
  incoming: readonly ResearchChatTurn[],
  incomingIsOlder: boolean,
): ResearchChatTurn[] {
  // 恢复行的稳定键是 message_id（serverMessageId）；live 行退化为 turn id。
  const keyOf = (turn: ResearchChatTurn): string => turn.serverMessageId ?? turn.id
  const base = [...current]
  const baseIndex = new Map<string, number>()
  base.forEach((turn, index) => {
    const key = keyOf(turn)
    if (!baseIndex.has(key)) baseIndex.set(key, index)
  })
  const added: ResearchChatTurn[] = []
  const addedIndex = new Map<string, number>()
  for (const turn of incoming) {
    const key = keyOf(turn)
    const existing = baseIndex.get(key)
    if (existing !== undefined) {
      // 同 id：受限副本优先（更严格的可见性胜出）；其余首见保留（内容不变）。
      if (
        base[existing]?.recordVisibility !== 'restricted'
        && turn.recordVisibility === 'restricted'
      ) {
        base[existing] = turn
      }
      continue
    }
    const addedExisting = addedIndex.get(key)
    if (addedExisting !== undefined) {
      if (
        added[addedExisting]?.recordVisibility !== 'restricted'
        && turn.recordVisibility === 'restricted'
      ) {
        added[addedExisting] = turn
      }
      continue
    }
    addedIndex.set(key, added.length)
    added.push(turn)
  }
  return incomingIsOlder ? [...added, ...base] : [...base, ...added]
}

/**
 * RDLens #892：本次详情响应相对已加载内容的位置。
 * - desc（尾部窗口）：`cursor=null` → 最新的一批；带游标 → 更早的一批。
 * - asc（前向读）：`cursor=null` → 最旧的一批；带游标 → 更新的一批。
 */
function detailIncomingIsOlder(
  order: 'asc' | 'desc',
  cursor: string | null | undefined,
): boolean {
  const hasCursor = cursor !== null && cursor !== undefined
  return order === 'desc' ? hasCursor : !hasCursor
}

/** 重连退避基数（ms）；第 n 次重试等待 base * 2^(n-1) */
export const RECONNECT_BACKOFF_MS = 300

/**
 * Issue #881：恢复收敛轮询（快速阶段）间隔（ms）。刷新/切会话恢复出
 * running/queued 的 Generation 卡后，按该间隔重拉会话详情；卡消失（服务端
 * 终态且交付完成）或消息出现即停止，避免在途卡永久残留、assistant 答案不出现。
 */
export const CONVERGENCE_INTERVAL_MS = 2000

/**
 * Issue #881：快速阶段轮询上限（含首次，约 60s）。耗尽后转慢速阶段，避免
 * 长生成（>60s）在服务端终态前就把预算烧光（独立审查 F3）。
 */
export const CONVERGENCE_MAX_ATTEMPTS = 30

/**
 * Issue #881（F3）：慢速阶段轮询间隔（ms，10s × 18 ≈ 3 分钟）。总收敛窗口
 * ≈ 4 分钟 / ≤48 次详情 GET，仍单飞、仍可被卡消失/live turn/切换停止。
 */
export const CONVERGENCE_SLOW_INTERVAL_MS = 10000

/**
 * Issue #881（F3）：慢速阶段轮询上限（18 次）。fast+slow 总窗口内仍未收敛则
 * 保留真实在途卡（不伪造终态、不无限轮询）。
 */
export const CONVERGENCE_SLOW_MAX_ATTEMPTS = 18

export type ResearchChatTurnStatus = 'streaming' | 'reconnecting' | 'done' | 'error'

export interface ResearchChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  thinking: string
  citations: ResearchCitationDisplayItem[]
  usage: ResearchTokenUsage | null
  resolvedMode: string | null
  status: ResearchChatTurnStatus
  reconnectCount: number
  errorCode: string | null
  errorMessage: string | null
  /** COV-09：all_selected 覆盖任务关联的持久 Job（202 受理后绑定） */
  coverageJobId: string | null
  /**
   * RWV2-11（K8/K12）：本次派发时冻结的不可变 Scope 快照（mode + source/note
   * IDs）。会话内 turn 必有值；刷新恢复的 turn（messageRowToTurn）为 null——
   * 重试入口据此判定（null 不渲染重试，防静默以空数组=全项目派发）。
   */
  scopeSnapshot: ResearchScopeSnapshot | null
  /**
   * RWV2-23（Issue #43，D2）：该轮持久化 assistant message_id 与解析出的
   * generation_id（Save-as-Insight/Note 的 chat origin_id，见 chat-origin.ts）。
   * - 恢复/重开行在 messageRowToTurn 直接回填（message_id → gen 解析）；
   * - live 轮由 resolveChatOrigin 惰性解析后回填；解析成功前为 null → UI 不
   *   猜测、如实呈现“保存不可用/解析中”。
   */
  serverMessageId: string | null
  generationId: string | null
  /**
   * PR-5a F13：持久化恢复轮保留 context_report / context_coverage /
   * record_visibility（修复/回溯路径与 live SSE 同源；未知保持 null，
   * 不伪造 0 或 complete）。受限消息强制安全投影（正文/思考/引用为空）。
   */
  contextReport?: ResearchContextReportProjection | null
  contextCoverage?: ResearchContextCoverage | null
  recordVisibility?: string | null
  /**
   * PR-13（F-1）：controller 投影轮保留本次提交正文，供错误卡 Retry 复用
   * （legacy 轮从相邻 durable user 行取，controller 轮没有该行）。
   */
  submittedQuery?: string | null
  /**
   * Issue #1013（D1-E-2）§2.7：user turn 的选段读投影（13 键；
   * assistant 恒 null）。缺失/损坏不伪造：损坏时 `selectionContextInvalid`
   * 为 true，UI 显示「选段不可用」占位而不是猜内容。
   */
  selectionContext?: WireSelectionProjection | null
  selectionContextInvalid?: boolean
  /**
   * #1106（W1 PR-B）：该轮持久化的工作目的与来源（结果/历史/重开同一来源）。
   * - live turn：来自 SSE `usage` 事件的两键（未收到前 source=null → 不显示）；
   * - 恢复/重开行：来自消息行两键（缺失/旧行 → not_recorded，如实显示未记录）；
   * 绝不按文本/当前 composer 选择回填历史值。
   */
  workPurpose?: ResearchWorkPurpose | null
  workPurposeSource?: ResearchWorkPurposeSource | null
  /**
   * #1500 P10/P11：本轮的交接状态（投影已冻结/已兑换等）。仅 live 轮由
   * controller 上行携带；durable 旧行缺失或显式 null → 卡片零 DOM。
   */
  noteContext?: NoteContextHandoffState | null
  /**
   * #1502 P6：执行事实（`context-execution-v1`）。live 轮来自 SSE/查回，
   * durable 轮来自消息行 `context_execution`；缺失 = 未知（未记录），
   * 不伪造 sent/not_sent，也不清零 usage/model_calls。
   */
  contextExecution?: ContextExecution | null
  /**
   * #1731 HIGH-3：该轮实际执行的 Chat 上下文档位
   * （focused/document/workspace）。live/controller 轮冻结自提交；durable
   * 恢复行仅当行携带该字段时才有值（旧行缺字段 → null，历史如实显示未知，
   * 绝不按当前选择回填）。
   */
  contextLevel?: ResearchContextLevel | null
}

/** #1731 HIGH-3：读持久化行冻结的实际档位（缺失/畸形 → null=未知）。 */
function readRowContextLevel(row: DurableMessageRow): ResearchContextLevel | null {
  const raw = (row as { context_level?: unknown }).context_level
  return isResearchContextLevel(raw) ? raw : null
}

/**
 * #1731 HIGH-1：读持久化行可选携带的冻结范围快照（服务端未下发 → null，
 * 不伪造范围；有值时历史错误卡可安全重试同一范围）。
 */
function readRowScopeSnapshot(row: DurableMessageRow): ResearchScopeSnapshot | null {
  const raw =
    (row as { scope_snapshot?: unknown }).scope_snapshot ??
    (row as { source_scope?: unknown }).source_scope
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const rawMode = record.mode
  if (rawMode !== 'all' && rawMode !== 'selected' && rawMode !== 'single') return null
  const sourceIdsRaw = record.sourceIds ?? record.source_ids
  const noteIdsRaw =
    record.noteIds ?? record.note_ids ?? (row as { note_ids?: unknown }).note_ids
  if (!Array.isArray(sourceIdsRaw)) return null
  const sourceIds = sourceIdsRaw.filter((id): id is string => typeof id === 'string')
  const noteIds = Array.isArray(noteIdsRaw)
    ? noteIdsRaw.filter((id): id is string => typeof id === 'string')
    : []
  const singleRaw = record.singleSourceId ?? record.single_source_id
  const singleSourceId =
    rawMode === 'single' && typeof singleRaw === 'string' && singleRaw.length > 0
      ? singleRaw
      : null
  // #1731 HIGH-1：与 wire 契约同形的互斥约束；畸形快照 fail-closed 为 null，
  // 不把非法 mode/ids 组合当作可重试的冻结范围。
  if (rawMode === 'all' && (sourceIds.length > 0 || singleSourceId !== null)) return null
  if (rawMode === 'single' && (sourceIds.length > 0 || singleSourceId === null)) return null
  if (rawMode === 'selected' && singleSourceId !== null) return null
  return { mode: rawMode, sourceIds, noteIds, singleSourceId }
}

/** #1731 HIGH-1：读持久化行可选携带的错误码/诊断（缺失 → null，不伪造）。 */
function readRowErrorCode(row: DurableMessageRow): string | null {
  const raw =
    (row as { error_code?: unknown }).error_code ??
    (row as { failure_code?: unknown }).failure_code
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function readRowErrorMessage(row: DurableMessageRow): string | null {
  const raw =
    (row as { error_message?: unknown }).error_message ??
    (row as { failure_message?: unknown }).failure_message
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

/** 持久化消息行 + PR-5a 扩展（服务端可选下发；缺失按 null 处理）。 */
type DurableMessageRow = ResearchGlobalChatMessage & {
  context_report?: unknown
  context_coverage?: unknown
  record_visibility?: string | null
  /** #1106（W1 PR-B）：D1-C 版本化投影的 purpose 两键（15 键 legacy 不含）。 */
  work_purpose?: unknown
  work_purpose_source?: unknown
  /** #1502 P6：执行事实（`context-execution-v1`，服务端可选下发）。 */
  context_execution?: unknown
  /** #1731 HIGH-1：恢复轮错误码/诊断（服务端可选下发；缺失按 null）。 */
  error_code?: unknown
  error_message?: unknown
  /** #1731 HIGH-1：恢复轮冻结档位/范围（服务端可选下发；缺失按 null）。 */
  context_level?: unknown
  scope_snapshot?: unknown
}

/**
 * Issue #1013（D1-E-2）§2.3/§2.11：按投影版本解析消息行的 `selection_context`。
 *
 * - 键缺失 → 无选段（legacy 行/assistant 行）；
 * - 键存在：头已知且不是 `d1e-message-v4` → fail-closed（不猜键集）；
 *   头未知（读取失败/旧传输）→ 仅做 13 键严格解析，不猜测形状；
 * - 解析失败 → `invalid: true`（调用方显示占位，不展示任何摘录）。
 */
function parseRowSelection(
  row: DurableMessageRow,
  projectionVersion: MessageProjectionVersion | null,
): { selection: WireSelectionProjection | null; invalid: boolean } {
  const hasSelectionKey = Object.prototype.hasOwnProperty.call(row, 'selection_context')
  // d1e 投影的 user 消息必须带该键（16/18/20 键集）；缺失 = 版本/形状不符。
  if (projectionVersion === 'd1e' && !hasSelectionKey) {
    return { selection: null, invalid: true }
  }
  if (!hasSelectionKey) {
    return { selection: null, invalid: false }
  }
  if (projectionVersion !== null && projectionVersion !== 'd1e') {
    return { selection: null, invalid: true }
  }
  const parsed = parseMessageSelection(row, 'd1e')
  if (!parsed.ok) return { selection: null, invalid: true }
  return { selection: parsed.value, invalid: false }
}

/** 已持久化消息行 → 展示 turn（阅读顺序重放；completed 轮 status 恒 done） */
export function messageRowToTurn(
  row: DurableMessageRow,
  options?: {
    /**
     * Issue #1013：详情响应的 `X-Research-Message-Projection` 版本；只用于
     * 选段读投影的 fail-closed 判定（缺省 null = 头不可得，严格 13 键解析）。
     */
    readonly projectionVersion?: MessageProjectionVersion | null
    /**
     * #1731：详情顶层 `message_scopes` 中按 message_id 匹配到的投影；
     * 行内旧字段优先（若存在），缺失时回退到该投影。
     */
    readonly messageScope?: ResearchMessageScopeProjection | null
  },
): ResearchChatTurn | null {
  if (row.role !== 'user' && row.role !== 'assistant') {
    return null
  }
  // §6.9：受限消息不得以任何形式显示正文/思考/引用（仅保留安全投影）。
  const restricted = row.record_visibility === 'restricted'
  const usage = row.usage
  const rowErrorCode = row.role === 'assistant' ? readRowErrorCode(row) : null
  const base = {
    id: row.message_id,
    role: row.role,
    content: restricted ? '' : (row.content ?? ''),
    thinking: '',
    citations: [] as ResearchCitationDisplayItem[],
    usage: null as ResearchTokenUsage | null,
    resolvedMode: null as string | null,
    status: (rowErrorCode !== null ? 'error' : 'done') as ResearchChatTurnStatus,
    reconnectCount: 0,
    errorCode: rowErrorCode,
    errorMessage: rowErrorCode !== null ? readRowErrorMessage(row) : null,
    coverageJobId: null as string | null,
    // RWV2-11：恢复行仅当服务端行携带冻结范围时才可重试；缺失保持 null。
    scopeSnapshot: readRowScopeSnapshot(row) ?? options?.messageScope?.scopeSnapshot ?? null,
    // RWV2-23：恢复行只有持久化 message_id；generation_id 由 id 形状解析
    serverMessageId: null,
    generationId: null,
    contextLevel: readRowContextLevel(row) ?? options?.messageScope?.contextLevel ?? null,
  }
  const extensions: Pick<
    ResearchChatTurn,
    'contextReport' | 'contextCoverage' | 'recordVisibility' | 'contextExecution'
  > = {}
  const reportWire = parseContextReportWire(row.context_report)
  if (reportWire !== null) {
    extensions.contextReport = projectContextReport(reportWire)
  }
  const coverageWire = parseContextCoverageWire(row.context_coverage)
  if (coverageWire !== null) {
    extensions.contextCoverage = coverageWire
  }
  if (row.record_visibility !== undefined && row.record_visibility !== null) {
    extensions.recordVisibility = row.record_visibility
  }
  // #1502 P6：执行事实只从行原样解析；缺失/畸形保持「未知（未记录）」。
  const contextExecution = parseContextExecution(row.context_execution)
  if (contextExecution !== null) {
    extensions.contextExecution = contextExecution
  }
  if (row.role === 'user') {
    // PR-5b（Lead 定向复核）：真实 mapper 的 user 行也必须保留持久 message_id
    // （面板依赖它做 durable 身份/定位；此前恒为 null 使真实冷启动缺 data-message-id）。
    const rowSelection = parseRowSelection(row, options?.projectionVersion ?? null)
    const rowPurpose = readMessageWorkPurpose(
      row as unknown as Record<string, unknown>,
      options?.projectionVersion ?? null,
    )
    return {
      ...base,
      ...extensions,
      serverMessageId: row.message_id ?? null,
      selectionContext: rowSelection.selection,
      workPurpose: rowPurpose.workPurpose,
      workPurposeSource: rowPurpose.workPurposeSource,
      ...(rowSelection.invalid ? { selectionContextInvalid: true } : {}),
    }
  }
  const generationId = parseGenerationIdFromMessageId(row.message_id)
  const rowPurpose = readMessageWorkPurpose(
    row as unknown as Record<string, unknown>,
    options?.projectionVersion ?? null,
  )
  return {
    ...base,
    ...extensions,
    workPurpose: rowPurpose.workPurpose,
    workPurposeSource: rowPurpose.workPurposeSource,
    thinking: restricted ? '' : (row.thinking ?? ''),
    serverMessageId: row.message_id ?? null,
    generationId,
    citations: !restricted && Array.isArray(row.citations)
      ? row.citations
        .filter(
          (item): item is Record<string, unknown> =>
            typeof item === 'object' && item !== null,
        )
        .map(normalizeCitation)
      : [],
    usage:
      usage !== null && typeof usage === 'object' && !Array.isArray(usage)
        ? (usage as unknown as ResearchTokenUsage)
        : null,
    resolvedMode: row.resolved_mode ?? null,
  }
}

export interface ResearchChatSelection {
  sourceIds?: string[]
  noteIds?: string[]
  /** RWV2-11（K8）+ PR5：派发时的生效范围模式；缺省 all（C-05 语义） */
  mode?: ResearchScopeMode
  /** PR5（C1）：single 限定下的来源（仅 mode='single' 时非空） */
  singleSourceId?: string | null
}

/**
 * RWV2-23（Issue #43，D2）：chat origin 解析结果——持久化 assistant 行
 * message_id + 解析出的 generation_id（Save 请求的 origin_id）。
 */
export interface ResearchChatSaveOrigin {
  messageId: string
  generationId: string
}

/**
 * RWV2-11（K8/K12）+ PR5（D-10）：由派发时的 selection 推导冻结的
 * 不可变 Scope 快照。
 * - mode 缺省推导与 C-05 payload 语义一致（无显式 ID = all，**不再**是旧
 *   旧枚举语义）；
 * - 返回对象/数组均为冻结副本（与 `getSnapshot()` 同形态），只读不漂移；
 * - 会话内 turn 在创建时写入该快照，供 Scope 徽标、重试与元数据展示使用。
 */
export function deriveScopeSnapshot(
  selection: ResearchChatSelection | undefined,
): ResearchScopeSnapshot {
  // 复制数组：快照不得与调用方/后续 selection 数组别名（K1 不可变语义）
  const sourceIds = [...(selection?.sourceIds ?? [])]
  const noteIds = [...(selection?.noteIds ?? [])]
  const mode: ResearchScopeMode =
    selection?.mode ??
    (sourceIds.length + noteIds.length > 0 ? 'selected' : 'all')
  const singleSourceId = mode === 'single'
    ? (selection?.singleSourceId ?? null)
    : null
  return { mode, sourceIds, noteIds, singleSourceId }
}

export interface UseResearchChatResult {
  turns: ResearchChatTurn[]
  isStreaming: boolean
  /**
   * Issue #302：刷新恢复后仍未被交付的后台 Generation 提示——如实告知
   * 「上一轮仍在后台/未完成」，绝不渲染为假「进行中」。
   */
  backgroundNotice: ResearchBackgroundNotice | null
  /**
   * Issue #243 §6.4：modelId 是 required——调用方必须传入调用时刻捕获的
   * confirmed 全局模型快照。本 hook 不再在执行时读取执行偏好（删除
   * GET execution preferences），因此后来切换模型不会影响在途 turn，
   * SSE 重连也继续沿用该快照（不变量 4）。
   */
  /** PR5（D-22）：当前会话身份（供调用方在 consent 登记时冻结进 wire 请求） */
  getCurrentSessionId: () => string | null
  send: (
    query: string,
    selection: ResearchChatSelection | undefined,
    modelId: string,
    /** PR5（D-22）：登记前冻结的幂等键/契约（确认后原样复用） */
    frozenIdempotencyKey?: string,
    frozenContract?: 'v1' | 'c05-v1',
    /** PR5（D-22）：登记时冻结的完整 wire 请求（首次尝试原样发送） */
    frozenRequest?: ResearchChatRequest,
    /** #1731 HIGH-3：本提交冻结的 Chat 上下文档位（缺省 focused） */
    contextLevel?: ResearchContextLevel,
  ) => void
  /**
   * PR-5b（DESIGN §9.6）：all_selected 覆盖提交。Coverage 与 Chat 是两条
   * 独立工作流：本函数**不**停止 Chat 流、**不**写 conversation turns、
   * **不**共享 `isStreaming`；结果只经返回值交给 Coverage/Jobs 状态。
   * submit 由调用方注入（202 + Job 登记）；`undefined` 表示 consent 取消/
   * 身份失效/被禁用（未派发）。
   */
  sendCoverage: (
    query: string,
    selection: ResearchChatSelection | undefined,
    modelId: string,
    submit: (
      request: CoverageSubmitRequest,
      idempotencyKey: string,
    ) => Promise<CoverageSubmitAccepted | undefined>,
  ) => Promise<CoverageSubmitOutcome>
  /**
   * RWV2-23（Issue #43，D2）：解析某 assistant turn 的持久化 origin
   * （message_id + generation_id），供 Save-as-Insight/Note 使用。
   * - 恢复/重开行：直接回填（messageRowToTurn 已解析），无需网络；
   * - live 行：按需拉取当前会话（复用恢复逻辑的按 message_id 去重与键集
   *   游标续读，上限保护），以 content/前一 user 行约束绑定后回填 turn；
   * - 无法唯一绑定/会话不可达 → null（UI 如实显示不可存，不猜测）。
   */
  resolveChatOrigin: (turnId: string) => Promise<ResearchChatSaveOrigin | null>
  /**
   * PR-5a（D2 裁决）：显式传入 `session` 时由该会话对话控制器提供
   * `research-session-v1` 协议（查回/受理/热恢复/迟到隔离）。
   * 未传 `session` 时为 `null`，legacy 行为与返回形状不变（面板接线归 PR-5b）。
   */
  readonly conversation?: ConversationController | null
  /**
   * PR-5b（D2）：session 模式从**同一次** `loadDetail` 响应捕获的会话元数据
   * （标题/记录可见性）。legacy（未传 session）恒为 `undefined`。
   */
  readonly sessionMeta?: ResearchChatSessionMeta | null
  /** PR-5b（D2）：同一次详情响应捕获的 Generation 卡（失败/排队/运行中）。 */
  readonly sessionCards?: readonly ResearchGlobalChatCard[]
  /**
   * PR-5b（D3）：最近一次提交查回观测；`lookupFailed` 表示查回失败（保留
   * 草稿与未知标记，不清稿、不换键、不自动重发）。legacy 恒 `undefined`。
   */
  readonly submissionLookup?: ResearchSubmissionLookupSnapshot | null
  /** PR-5b（D3）：开流前 marker 写入失败（不阻断发送，但需如实提示）。 */
  readonly markerWriteFailed?: boolean
  /**
   * PR-5b（D3）：按 active→当前 draft token→其余 顺序查回未结算标记
   * （并发 ≤2；活动 turn 占用时不处理历史标记）。返回本次派发的查回数。
   */
  readonly refreshMarkerLookups?: (currentDraftToken?: string | null) => Promise<number>
}

/**
 * PR-5a：会话控制器接线参数（面板 PR-5b 注入；本 PR 不接线 UI）。
 * 控制器是热恢复唯一权威：hook 卸载只 detach（浏览器断开 ≠ 取消），
 * 提交 hold/清稿副作用经回调交还 editor-machine 的持有者。
 */
export interface UseResearchChatSessionOptions {
  readonly runtime: SessionRuntime
  readonly ref: ResearchSessionRef
  readonly onReleaseHold?: (operationId: string) => void
  readonly onClearAfterSubmission?: (
    receipt: ResearchAcceptedReceipt,
    operationId: string,
  ) => void
  /**
   * Issue #1013（D1-E-2）§2.11：本轮显式选段（读取时刻真值；null = 无选段）。
   *
   * 只在 headed 会话提交流上使用：transport 组 wire 请求时读取一次并写入
   * `selection_context`（同一个冻结请求也进 submission marker，重放/attach
   * 身份一致）。旧无头路径不调用该 getter（不得携带选段）。
   */
  readonly getSelectionContext?: () => WireSelectionContext | null
}

/** COV-09：all_selected 提交请求载荷（note_ids 恒空数组——Notes 不支持） */
export interface CoverageSubmitRequest {
  query: string
  source_ids: string[]
  note_ids: string[]
  model_id: string
  /** R1-H7：派发时生效范围模式（C-05 分支构造 source_scope 用） */
  scopeMode?: 'all' | 'selected' | 'single'
  /** R2-H7：single 模式的限定来源 ID */
  singleSourceId?: string | null
}

/**
 * PR-5b（DESIGN §9.6）：调用方注入的“真实受理结果”。
 * `job_id` 来自已通过 202 + 标识校验的响应；`registration` 表示 Jobs 列表
 * 登记是否成功——登记失败**仍是已受理**，不得伪装成未受理。
 */
export interface CoverageSubmitAccepted {
  job_id: string
  generation_id?: string | null
  registration?: 'registered' | 'failed'
}

/**
 * PR-5b（DESIGN §9.6）：Coverage 提交结果。Coverage 是独立工作流——
 * 不写 Chat turns、不停止 Chat 流、不共享 `isStreaming`；调用方据此决定
 * 是否清空 Coverage 本地输入（仅 `accepted` 且本地版本/文本仍匹配时清）。
 */
export type CoverageSubmitOutcome =
  | {
      readonly status: 'accepted'
      readonly jobId: string
      readonly generationId: string | null
      readonly registration: 'registered' | 'failed'
    }
  /** 未派发：consent 取消/身份失效/被禁用——不产生任何状态 */
  | { readonly status: 'not_dispatched' }
  | { readonly status: 'failed'; readonly errorCode: string; readonly errorMessage: string }

/**
 * PR-5b（D2）：同一 `loadDetail` 响应捕获的会话元数据（标题/可见性），
 * 来自列表或详情——不额外发第二次详情请求。
 */
export interface ResearchChatSessionMeta {
  readonly title: string | null
  readonly recordVisibility: ResearchSessionVisibility | null
}

/**
 * PR-5b（D3）：提交查回观测。`acceptance`/`generationState` 来自契约
 * `submission_response`；`contextReport` 为失败卡/提交状态卡共用的容量报告。
 */
export interface ResearchSubmissionLookupSnapshot {
  readonly token: string
  readonly acceptance: ResearchAcceptanceState | null
  readonly generationId: string | null
  readonly generationState: string | null
  readonly submittedDraftText: string | null
  readonly contextReport: ResearchContextReportProjection | null
  readonly lookupFailed: boolean
  /** #1502 P6：查回携带的执行事实（缺省 = 未记录）。 */
  readonly contextExecution?: ContextExecution | null
  /**
   * #1731：查回响应携带的冻结上下文档位/范围（加性可选；缺失/畸形为
   * null——供刷新后的提交状态卡兜底，不推导）。
   */
  readonly contextLevel?: ResearchContextLevel | null
  readonly scopeSnapshot?: ResearchScopeSnapshot | null
}

/**
 * PR-5b（Codex 第 2 轮 P1-#8）：runtime 按 sessionKey 复用 controller 且不替换
 * transport。真正卸载后新 hook 实例会创建新 transport，但 controller 仍持有
 * 旧代理——旧代理已解绑会静默丢事件。桥按 (runtime, sessionKey) 模块级复用，
 * 每个挂载把 target 指向当前 transport，重挂后 controller 的同一代理自动转发
 * 到新 transport。
 */
interface TransportBridge {
  target: ConversationTransport | null
  proxy: ConversationTransport | null
  /** 当前挂载引用数（StrictMode/remount 期间 ≥1；归零且无活动 turn 才解绑）。 */
  refs: number
}

const TRANSPORT_BRIDGES = new WeakMap<SessionRuntime, Map<string, TransportBridge>>()

function transportBridgeFor(runtime: SessionRuntime, key: string): TransportBridge {
  let byKey = TRANSPORT_BRIDGES.get(runtime)
  if (byKey === undefined) {
    byKey = new Map()
    TRANSPORT_BRIDGES.set(runtime, byKey)
  }
  let bridge = byKey.get(key)
  if (bridge === undefined) {
    bridge = { target: null, proxy: null, refs: 0 }
    byKey.set(key, bridge)
  }
  return bridge
}

function transportProxyFor(bridge: TransportBridge): ConversationTransport {
  if (bridge.proxy !== null) return bridge.proxy
  bridge.proxy = {
    openStream: (input) => bridge.target?.openStream(input) ?? { abort: () => {} },
    getSubmission: (input) => {
      const target = bridge.target
      if (target === null) return Promise.reject(new Error('transport_unbound'))
      return target.getSubmission(input)
    },
    exchangeNoteContext: (input) => {
      const target = bridge.target
      if (target === null || target.exchangeNoteContext === undefined) {
        return Promise.reject(new Error('transport_unbound'))
      }
      return target.exchangeNoteContext(input)
    },
    loadDetail: (input) => {
      const target = bridge.target
      if (target === null || target.loadDetail === undefined) {
        return Promise.reject(new Error('transport_unbound'))
      }
      return target.loadDetail(input)
    },
    releaseHold: (operationId) => bridge.target?.releaseHold?.(operationId),
    clearAfterSubmission: (receipt, operationId) =>
      bridge.target?.clearAfterSubmission?.(receipt, operationId),
  }
  return bridge.proxy
}

interface ActiveTurn {
  turnId: string
  query: string
  sourceIds: string[]
  noteIds: string[]
  /** PR5（C6）：派发时冻结的生效范围快照（含 single） */
  scopeSnapshot: ResearchScopeSnapshot
  /** PR5（C6）：本 turn 的契约分支（能力判定结果，重连不重判） */
  contract: 'v1' | 'c05-v1'
  /** #1731 HIGH-3：本 turn 冻结的 Chat 上下文档位（重连沿用，不重读当前选择） */
  contextLevel: ResearchContextLevel
  /** startTurn 已 fail-closed（空 modelId 直接 error 不建 turn），重连必非空 */
  modelId: string
  /** 每 turn 生成一次；断线重连必须复用同一键（后端同键同 hash 可重入，
   *  新键 = 新 Generation，首事件前断线会双扣） */
  idempotencyKey: string
  attempt: number
  reconnectCount: number
  lastEventId: number
  sessionId: string | null
  /**
   * PR5（D-22，评审 MEDIUM-11）：登记 consent 时冻结的**完整 wire 请求**。
   * 仅**首次尝试**原样发送；重连按 `active` 重建（须带上响应头回显的
   * session_id 与 Last-Event-ID，冻结体不具备这些恢复游标）。
   */
  initialRequest: ResearchChatRequest | null
  sse: ResearchSseState
  /** PR5（D-24）：中止可带原因（user_cancel/identity/page_change），
   *  供传输层区分"仅 timeout 可重试" */
  abort: ((reason?: 'user_cancel' | 'identity' | 'page_change' | 'terminal_reached') => void) | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
}

/**
 * 冻结请求是否仍与当前会话身份一致（审查轮 2 B1）。
 * 冻结体没有 `session_id` 字段时视为一致（同为空）。
 */
function frozenRequestMatchesSession(
  frozen: ResearchChatRequest | undefined,
  currentSessionId: string | null,
): boolean {
  if (frozen === undefined) return false
  const frozenSession = (frozen as { session_id?: string | null }).session_id ?? null
  return frozenSession === (currentSessionId ?? null)
}

/**
 * PR-5b（D3）：session-cache 作用域/权限读取的防御包装。
 * 测试替身/不完整 runtime 不提供 cache 方法时按“不可读”处理（不写 marker，
 * 不阻断发送）；真实 SessionRuntime 实现恒提供。
 */
function readCacheScope(runtime: SessionRuntime): ReturnType<SessionRuntime['cacheScope']> | null {
  try {
    return runtime.cacheScope?.() ?? null
  } catch {
    return null
  }
}

function readCacheAuthority(
  runtime: SessionRuntime,
): ReturnType<SessionRuntime['cacheAuthority']> | null {
  try {
    return runtime.cacheAuthority?.() ?? null
  } catch {
    return null
  }
}

function randomId(): string {
  return `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function httpErrorMessage(status: number, body: unknown): string {
  const detail = (body as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string' && detail) {
    return detail
  }
  if (
    typeof detail === 'object' &&
    detail !== null &&
    typeof (detail as { message?: unknown }).message === 'string' &&
    (detail as { message: string }).message
  ) {
    return (detail as { message: string }).message
  }
  return `Research stream HTTP ${status}`
}

/**
 * PR-5b（D3）：会话 chat 提交端点——写入 submission marker 的原始 wire
 * 请求快照（不含 assistant 正文/认证凭据；headers 经白名单过滤）。
 */
function sessionChatMutationPath(ref: ResearchSessionRef): string {
  // 与 openResearchChatStream 的 session 协议路径一致（session_id 在 body，
  // 不在路径）；global 走 c05 `/chat`，source 走 `/sources/<id>/chat`。
  const base = `/v1/research/projects/${encodeURIComponent(ref.projectId)}`
  if (ref.kind === 'source' && ref.sourceId !== null) {
    return `${base}/sources/${encodeURIComponent(ref.sourceId)}/chat`
  }
  return `${base}/chat`
}

/** §6.2 wire body：request 字段 + session/editor 身份字段（context_level 冻结自提交）。 */
function buildSubmissionBody(input: {
  ref: ResearchSessionRef
  request: ResearchChatRequest
  editorRevision: number
  draftToken: string
  editorIntentHash: string
  contextLevel?: ResearchContextLevel
}): Record<string, unknown> {
  return {
    ...input.request,
    session_id: input.ref.sessionId,
    editor_revision: input.editorRevision,
    draft_token: input.draftToken,
    editor_intent_hash: input.editorIntentHash,
    context_level: input.contextLevel ?? 'focused',
  }
}

function buildSubmissionMarker(input: {
  ref: ResearchSessionRef
  draftToken: string
  idempotencyKey: string
  request: ResearchChatRequest
  editorRevision: number
  editorIntentHash: string
  contextLevel?: ResearchContextLevel
  now: string
}): SessionSubmissionMarker {
  const contract = input.ref.kind === 'global' ? 'c05-v1' : 'v1'
  return {
    version: SESSION_SUBMISSION_MARKER_VERSION,
    draftToken: input.draftToken,
    idempotencyKey: input.idempotencyKey,
    acceptanceState: 'not_observed',
    exactRequestAvailable: true,
    request: {
      method: 'POST',
      path: sessionChatMutationPath(input.ref),
      headers: persistableSubmissionHeaders({
        [SESSION_CONTRACT_HEADER]: SESSION_CONTRACT_VERSION,
        'X-Research-Contract': contract,
        'Idempotency-Key': input.idempotencyKey,
      }),
      body: buildSubmissionBody({
        ref: input.ref,
        request: input.request,
        editorRevision: input.editorRevision,
        draftToken: input.draftToken,
        editorIntentHash: input.editorIntentHash,
        contextLevel: input.contextLevel,
      }),
    },
    generationId: null,
    observedRevision: null,
    createdAt: input.now,
    updatedAt: input.now,
    terminalAt: null,
  }
}

const SESSION_VISIBILITIES: readonly ResearchSessionVisibility[] = [
  'visible',
  'restricted',
  'legacy_context_unverifiable',
]

function parseRecordVisibilityValue(value: unknown): ResearchSessionVisibility | null {
  return typeof value === 'string' &&
    (SESSION_VISIBILITIES as readonly string[]).includes(value)
    ? (value as ResearchSessionVisibility)
    : null
}

/**
 * #1731 HIGH-1：从持久 marker 的冻结请求体恢复提交时冻结的档位/范围/正文。
 * 缺失/畸形字段按 fail-closed（focused / 无范围）处理，绝不降级为当前选择。
 */
function frozenFactsFromSubmissionBody(body: unknown): ConversationLookupFrozen | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const record = body as Record<string, unknown>
  const contextLevel: ResearchContextLevel = isResearchContextLevel(record.context_level)
    ? record.context_level
    : 'focused'
  const query =
    typeof record.query === 'string' && record.query.length > 0 ? record.query : null
  let scopeSnapshot: ResearchScopeSnapshot | null = null
  const sourceScope = record.source_scope
  if (
    typeof sourceScope === 'object' &&
    sourceScope !== null &&
    !Array.isArray(sourceScope)
  ) {
    const scopeRecord = sourceScope as Record<string, unknown>
    const rawMode = scopeRecord.mode
    const mode = rawMode === 'selected' || rawMode === 'single' ? rawMode : 'all'
    const sourceIds = Array.isArray(scopeRecord.source_ids)
      ? scopeRecord.source_ids.filter((id): id is string => typeof id === 'string')
      : []
    const noteIds = Array.isArray(record.note_ids)
      ? record.note_ids.filter((id): id is string => typeof id === 'string')
      : []
    const singleSourceId =
      typeof scopeRecord.single_source_id === 'string'
        ? scopeRecord.single_source_id
        : null
    scopeSnapshot = {
      mode,
      sourceIds,
      noteIds,
      singleSourceId: mode === 'single' ? singleSourceId : null,
    }
  }
  return { contextLevel, scopeSnapshot, query }
}

function frozenFactsFromMarker(
  marker: SessionSubmissionMarker | null | undefined,
): ConversationLookupFrozen | null {
  if (marker === null || marker === undefined) return null
  if (marker.request === null) return null
  return frozenFactsFromSubmissionBody(marker.request.body)
}

export function useResearchChat({ projectId, c05DispatchReady, onBindSession, session }: {
  projectId: string
  /** PR5（C6/C7）：C-05 契约判定（能力就绪回调；undefined = 旧 v1 全量） */
  c05DispatchReady?: () => boolean
  /** PR5（D-04）：会话身份确认时回调（绑定/清除 single 限定） */
  onBindSession?: (sessionId: string) => void
  /** PR-5a：显式会话控制器接线（省略 = legacy 行为完全不变） */
  session?: UseResearchChatSessionOptions
}): UseResearchChatResult {
  const [turns, setTurns] = useState<ResearchChatTurn[]>([])
  const [backgroundNotice, setBackgroundNotice] = useState<ResearchBackgroundNotice | null>(null)
  const activeRef = useRef<ActiveTurn | null>(null)
  /** 跨轮次续接的服务端 session_id（done 事件/响应头/恢复记录） */
  const sessionIdRef = useRef<string | null>(null)
  /**
   * Issue #302：本 project 已发生过用户发问（mount 后任何 send/sendCoverage）
   * ——恢复结果不得灌进已开始的对话（旧历史可能晚于新轮返回）。
   */
  const interactedRef = useRef(false)
  /** PR5：C-05 判定回调 + bindSession 回调（runTurn 闭包内经 ref 读取） */
  const c05DispatchReadyRef = useRef<(() => boolean) | undefined>(undefined)
  c05DispatchReadyRef.current = c05DispatchReady
  const bindSessionRef = useRef<((sessionId: string) => void) | undefined>(undefined)
  bindSessionRef.current = onBindSession
  /**
   * mount 恢复去重（StrictMode 双挂载友好）：cleanup（首轮被取消）会清
   * 状态允许重跑；completed 后同 project 不再重试。
   */
  const restoreStateRef = useRef<{ projectId: string | null; done: boolean }>({
    projectId: null,
    done: false,
  })

  /**
   * PR-5a（D2）：会话控制器。仅在显式传入 `session` 时创建；生命周期与
   * `sessionKey` 绑定（StrictMode 双挂载由 runtime 引用计数吸收）。
   */
  const [conversation, setConversation] = useState<ConversationController | null>(null)
  const sessionOptionsRef = useRef<UseResearchChatSessionOptions | undefined>(session)
  sessionOptionsRef.current = session
  /**
   * Issue #1013（D1-E-2）§2.11：选段 getter（读取时刻真值）。
   * 只被 headed transport 的 wire 组装读取；旧无头路径永不读取。
   */
  const selectionContextGetterRef = useRef<
    UseResearchChatSessionOptions['getSelectionContext']
  >(session?.getSelectionContext)
  selectionContextGetterRef.current = session?.getSelectionContext
  /**
   * Issue #1013 §2.3/§2.11：`X-Research-Message-Projection` 版本（headed 详情
   * 响应头；缺省 null = 头不可得，解析仍按 13 键严格形状、不猜键集）。
   */
  const messageProjectionVersionRef = useRef<MessageProjectionVersion | null>(null)
  const controllerRef = useRef<ConversationController | null>(null)
  /**
   * PR-5b（Codex P2-#8）：runtime 按 sessionKey 复用 controller 但**不替换**
   * 其 transport；离开会话时旧闭包 `cancelled=true`。稳定代理把调用转发到
   * 当前挂载绑定的 transport，返回会话后详情/查回不再永久跳过捕获。
   */
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const conversationKey = session === undefined ? null : sessionKey(session.ref)
  const sessionMode = session !== undefined

  /**
   * PR-5b（D2/D3）：session 模式的解释性状态。
   * - `sessionMeta`/`sessionCards` 由**同一次** `loadDetail` 响应捕获（不额外
   *   发详情请求），供面板渲染会话头部与失败卡；
   * - `submissionLookup` 记录最近一次提交查回（含失败卡共享的容量报告）；
   * - `markerWriteFailed` 如实反映开流前 marker 未落盘（不阻断发送）。
   */
  const [sessionMeta, setSessionMeta] = useState<ResearchChatSessionMeta | null>(null)
  const [sessionCards, setSessionCards] = useState<readonly ResearchGlobalChatCard[]>([])
  const [submissionLookup, setSubmissionLookup] = useState<ResearchSubmissionLookupSnapshot | null>(
    null,
  )
  const [markerWriteFailed, setMarkerWriteFailed] = useState(false)
  const markerRef = useRef<SessionSubmissionMarker | null>(null)
  /** PR-5b（D3）：面板可显式触发的未结算标记查回（active→draft→其余）。 */
  const markerReconcileRef = useRef<((draftToken: string | null) => Promise<number>) | null>(null)
  /**
   * Issue #881：恢复收敛状态（随 session effect 生命周期重置）。
   * - `terminalGenerationsRef`：已观测终态（SSE done/error 或终态查回）的
   *   generation——其中的在途卡视为陈旧，不再下发给面板；
   * - `deliveredGenerationsRef`：详情消息里已出现 assistant 持久行的 generation；
   * - `rawSessionCardsRef`：未过滤的详情卡（轮询判停用，含陈旧在途卡）。
   */
  const terminalGenerationsRef = useRef<Set<string>>(new Set())
  const deliveredGenerationsRef = useRef<Set<string>>(new Set())
  const rawSessionCardsRef = useRef<readonly ResearchGlobalChatCard[]>([])
  /** turn 最新快照镜像：详情刷新回调不得读过期闭包（Issue #881）。 */
  const turnsRef = useRef<ResearchChatTurn[]>([])

  // 认证代次变化时必须重新取得 controller（review-2 B1）：旧实例绑定旧
  // authGeneration，继续复用会让新请求被 runtime 判为 stale。
  const authRuntime = session?.runtime
  const [authEpoch, setAuthEpoch] = useState(
    () => authRuntime?.getSnapshot().authGeneration ?? 0,
  )
  useEffect(() => {
    if (authRuntime === undefined) return
    const sync = (): void => {
      const next = authRuntime.getSnapshot().authGeneration
      setAuthEpoch((prev) => (prev === next ? prev : next))
    }
    sync()
    return authRuntime.subscribe(sync)
  }, [authRuntime])

  useEffect(() => {
    const options = sessionOptionsRef.current
    if (options === undefined || conversationKey === null) {
      return
    }
    const ref = options.ref
    const releaseHold = options.onReleaseHold
    const clearAfterSubmission = options.onClearAfterSubmission
    const runtime = options.runtime
    let cancelled = false
    // #1731 3b/U1：v6 策略版本字段按 idempotencyKey 冻结——同一提交的
    // 重连/重试必须复用同一份出站字段与 marker 快照（服务端幂等重放按
    // 规范化请求体比对）；能力翻转只影响新的幂等键。
    const frozenNegotiatedVersions = new Map<
      string,
      Partial<NegotiatedRequestVersions>
    >()
    const negotiatedVersionsFor = (
      idempotencyKey: string,
      hasSelectionContext: boolean,
    ): Partial<NegotiatedRequestVersions> =>
      frozenNegotiatedRequestVersions(frozenNegotiatedVersions, idempotencyKey, {
        hasSelectionContext,
      })
    // PR-5b（Lead 核对 P2-1）：markerRef 必须随会话/认证代次重置，避免上一
    // 会话的 marker 被用于结算当前会话（会话切换后 settle 守卫会因 token 不
    // 匹配而静默跳过，看起来像“永不结算”）。
    markerRef.current = null
    /* ── Issue #881：恢复收敛（终态剔除 + 有界详情轮询） ──
     * 刷新/切会话返回后，详情可能恢复出仍为 running/queued 的 Generation 卡；
     * 若没有 live turn，客户端不会自动得知服务端终态，卡会永久残留、答案不出现。
     * 这里用「详情轮询 + 终态已知集」收敛：卡消失（服务端终态且交付完成）或
     * 消息出现即停；failed/unknown 卡保留（真实终态呈现）。
     */
    // Issue #881（F1）：详情请求单调序号。详情请求可并发（轮询 load()、
    // durable_restore、Check status 查回），只允许最新响应写 turns/cards/meta；
    // 迟到旧响应整体丢弃（不得只丢卡片、仍覆盖 turns——会造成 2→1 回退并
    // 把 running 卡当已交付而永久隐藏）。
    let detailRequestSeq = 0
    let detailAppliedSeq = 0
    /** 最近一次已应用详情响应的 messages 数组（mount load 回调据此丢弃过期结果）。 */
    let lastAppliedMessages: readonly unknown[] | null = null
    /**
     * #1731：最近一次已应用详情响应顶层的 `message_scopes`（session-runtime
     * 的 `load()` 只回传 messages 数组，顶层字段被剥离；mount 路径用这份
     * 缓存与 `lastAppliedMessages` 配对恢复投影）。
     */
    let lastAppliedMessageScopes: ReadonlyMap<string, ResearchMessageScopeProjection> = new Map()
    /**
     * RDLens #892 + #896 调和（effect 作用域，随会话/认证代次重建）：
     * - `windowRows`：最近一次**新鲜详情读**（cursor=null）返回的行 = 当前尾部
     *   窗口（服务端详情权威 → 对它整表替换，#896 NIT-7③④）。
     * - `olderRows`：仅由**分页读**（带游标的「更早一页」）取回的行（严格早于
     *   窗口；#892 收敛 tick 不得抹掉它们）。
     * 展示列表 = merge(olderRows, windowRows)。
     */
    let windowRows: ResearchChatTurn[] = []
    let olderRows: ResearchChatTurn[] = []
    let convergenceTimer: ReturnType<typeof setTimeout> | null = null
    let convergenceFastAttempts = 0
    let convergenceSlowAttempts = 0
    let convergenceInflight = false
    /**
     * Issue #896（NIT-3）：预算耗尽后终态观测的补偿状态（effect 作用域，随会话/
     * 认证代次重建，`resetConvergenceBudget()` 不清除）。
     * - `terminalRefetchGranted`：本 effect 内已获得补偿窗口的 generation——每个
     *   generation 至多一次，防止重复终态通知反复重置预算形成轮询循环；
     * - `pendingTerminalRefetch`：观测时正忙（inflight/timer pending）或预算尚未
     *   耗尽而暂不能补偿的候选，由 tick 结束边界重放。
     */
    const terminalRefetchGranted = new Set<string>()
    const pendingTerminalRefetch = new Set<string>()
    let visibleCards: readonly ResearchGlobalChatCard[] = []
    const clearConvergence = (): void => {
      if (convergenceTimer !== null) {
        clearTimeout(convergenceTimer)
        convergenceTimer = null
      }
    }
    /** Issue #881（F3）：episode 结束（不再需要收敛）时清零预算。 */
    const resetConvergenceBudget = (): void => {
      convergenceFastAttempts = 0
      convergenceSlowAttempts = 0
    }
    /**
     * Issue #881（F3）：fast（2s×30）→ slow（10s×18）两阶段；返回 null 表示
     * 总预算耗尽（停止轮询、保留真实在途卡）。
     */
    const nextConvergenceDelay = (): number | null => {
      if (convergenceFastAttempts < CONVERGENCE_MAX_ATTEMPTS) {
        return CONVERGENCE_INTERVAL_MS
      }
      if (convergenceSlowAttempts < CONVERGENCE_SLOW_MAX_ATTEMPTS) {
        return CONVERGENCE_SLOW_INTERVAL_MS
      }
      return null
    }
    /** 是否仍需要收敛：有未证明终态/未交付的在途卡，或已终态但消息尚未落库。 */
    const convergenceNeeded = (): boolean => {
      if (cancelled) return false
      const liveTurn = controllerRef.current?.getSnapshot?.().turn ?? null
      // Issue #881（F2）：只有**活跃执行中**的 turn 由流/控制器自行收敛；runtime
      // 的 terminal turn 永不置空，若按「存在 turn」停止轮询，用户发送/409 之后
      // 恢复出的剩余 running 卡将永久不再收敛。terminal/unknown/not_observed/
      // idle 一律不阻塞（仍按卡与终态集判断）。
      if (liveTurn !== null && liveTurn.external !== true && isActiveTurnState(liveTurn.state)) {
        return false
      }
      const settledFailures = new Set(
        rawSessionCardsRef.current
          .filter((card) => card.status === 'failed' || card.status === 'unknown')
          .map((card) => card.generation_id),
      )
      if (rawSessionCardsRef.current.some(
        (card) => isRunningCard(card) && !deliveredGenerationsRef.current.has(card.generation_id),
      )) {
        return true
      }
      for (const generationId of terminalGenerationsRef.current) {
        if (deliveredGenerationsRef.current.has(generationId)) continue
        if (settledFailures.has(generationId)) continue
        return true
      }
      return false
    }
    /**
     * Issue #896（NIT-3 / G1）：在 tick 结束/调度空闲边界重放 pending 终态补偿。
     * 仅当预算已耗尽（`nextConvergenceDelay()===null`）、无 timer、无 inflight、
     * 仍需要收敛且该 generation 尚未补偿/未交付时 grant + 清零预算（让随后的
     * `scheduleConvergence()` 重开一次有界窗口）；预算未耗尽则保留 pending 到
     * 耗尽边界（覆盖「终态早到、交付晚于预算」与最后 timer 在途场景）。
     */
    const flushPendingTerminalRefetch = (): void => {
      if (cancelled || pendingTerminalRefetch.size === 0) return
      if (convergenceInflight || convergenceTimer !== null) return
      if (!convergenceNeeded()) {
        pendingTerminalRefetch.clear()
        return
      }
      if (nextConvergenceDelay() !== null) return
      let granted = false
      for (const generationId of [...pendingTerminalRefetch]) {
        pendingTerminalRefetch.delete(generationId)
        if (terminalRefetchGranted.has(generationId)) continue
        if (deliveredGenerationsRef.current.has(generationId)) continue
        terminalRefetchGranted.add(generationId)
        granted = true
      }
      if (granted) resetConvergenceBudget()
    }
    /**
     * Issue #896（NIT-3 / G1）：登记终态观测的补拉候选。预算已耗尽且空闲时
     * 立即 grant + 清零预算（由调用方的 `scheduleConvergence()` 重开窗口）；
     * 忙碌（inflight/timer pending）或预算未耗尽时留在 pending，由
     * `flushPendingTerminalRefetch()` 在 tick/timer 结束边界重放。
     * 每个 generation 每个 effect 生命周期至多补偿一次。
     */
    const requestTerminalRefetch = (generationId: string): void => {
      if (cancelled || terminalRefetchGranted.has(generationId)) return
      if (!convergenceNeeded()) return
      pendingTerminalRefetch.add(generationId)
      flushPendingTerminalRefetch()
    }
    async function runConvergenceTick(): Promise<void> {
      if (cancelled || convergenceInflight) return
      const controller = controllerRef.current
      if (controller === null) return
      if (!convergenceNeeded()) {
        pendingTerminalRefetch.clear()
        resetConvergenceBudget()
        return
      }
      const fastPhase = convergenceFastAttempts < CONVERGENCE_MAX_ATTEMPTS
      convergenceInflight = true
      if (fastPhase) convergenceFastAttempts += 1
      else convergenceSlowAttempts += 1
      try {
        await controller.load()
      } catch {
        // 瞬时失败：保留在途卡，下一 tick 在上限内重试。
      } finally {
        convergenceInflight = false
      }
      if (cancelled) return
      // Issue #896（NIT-3 / G1）：终态观测发生在本 tick 在途期间时，tick 结束后
      // 重新评估 pending——预算已耗尽则补偿一次详情补拉。
      flushPendingTerminalRefetch()
      scheduleConvergence()
    }
    /** 单飞调度：上一发未返回不重发；预算耗尽或不再需要时停止。 */
    function scheduleConvergence(): void {
      if (cancelled) return
      if (!convergenceNeeded()) {
        // Issue #881（F3）：episode 自然结束（卡清除/消息到齐/live turn 接管）
        // 即清零预算并取消未触发的 tick；下一次在途卡重新获得完整 fast+slow 窗口。
        pendingTerminalRefetch.clear()
        resetConvergenceBudget()
        if (convergenceTimer !== null) {
          clearTimeout(convergenceTimer)
          convergenceTimer = null
        }
        return
      }
      if (convergenceTimer !== null) return
      const delay = nextConvergenceDelay()
      if (delay === null) return
      convergenceTimer = setTimeout(() => {
        convergenceTimer = null
        void runConvergenceTick()
      }, delay)
    }
    /**
     * Issue #881（F1）+ RDLens #892：详情刷新 → **合并** durable turns（恢复后
     * 终态交付完成的 assistant 消息必须出现，而不是只在 mount 时回填一次）。
     * 守卫：无活动 legacy 流、无 streaming 本地轮；controller 的活跃 turn
     * （preparing/submitting/accepted/streaming/lookup_pending）由流自身收敛，
     * 不覆盖。非活跃 turn（terminal/unknown/not_observed/idle）只有在
     * generationId 可证明时替换——external 冷启动查回轮不投影为消息，可安全替换；
     * 其余靠 generationId 让面板跳过 controller 副本，避免重复 user 行。
     *
     * RDLens #892 + #896 调和：区分「窗口内行」与「经分页取回、更早于窗口的行」。
     *
     * - `windowRows`：最近一次**新鲜详情读**（cursor=null）返回的行 = 当前尾部
     *   窗口。服务端详情对它**权威** → 新鲜读对窗口是**整表替换**语义
     *   （#896 NIT-7③④：详情 2→1 观测行为）。
     * - `olderRows`：仅由**分页读**（带游标的「更早一页」）取回的行（严格早于
     *   窗口）。#892：收敛 tick 的尾部窗口不得抹掉它们。
     *
     * 展示列表 = merge(olderRows, windowRows)（按 message_id 去重、受限副本
     * 优先、阅读顺序：更早在前）。
     *
     * 审查 H-1：三个「防覆盖」守卫只作用于**新鲜详情读**（cursor=null）——
     * 它们的目的是「不让详情读**覆盖**已有 turns」。分页读（带游标的「更早
     * 一页」）只做 prepend、不覆盖任何新状态 → 守卫对它不适用；否则会出现
     * 「数据取回了（controller 侧正确、游标已推进）但渲染列表缺页、该页永久
     * 无法再取回」。
     */
    function applyDetailRows(
      rows: readonly unknown[],
      isPagedRead: boolean,
      incomingIsOlder: boolean,
      messageScopes: ReadonlyMap<string, ResearchMessageScopeProjection> = new Map(),
    ): void {
      const restored = rows
        .map((row) => {
          const durableRow = row as DurableMessageRow
          const messageScope =
            durableRow.role === 'assistant'
              ? (messageScopes.get(durableRow.message_id) ?? null)
              : null
          return messageRowToTurn(durableRow, {
            projectionVersion: messageProjectionVersionRef.current,
            messageScope,
          })
        })
        .filter((turn): turn is ResearchChatTurn => turn !== null)
      if (isPagedRead) {
        // 「更早一页」：并入更早的行（更早在前）；不覆盖窗口内行。
        olderRows = mergeDurableTurns(olderRows, restored, incomingIsOlder)
      } else {
        // 新鲜详情读：窗口内行整表替换（服务端详情权威）。
        windowRows = restored
      }
      setTurns(composeDurableRows(olderRows, windowRows))
    }

    function syncTurnsFromDetail(
      detail: unknown,
      incomingIsOlder: boolean,
      isPagedRead: boolean,
    ): void {
      if (cancelled) return
      if (!isPagedRead) {
        if (activeRef.current !== null) return
        if (turnsRef.current.some(
          (turn) => turn.status === 'streaming' || turn.status === 'reconnecting',
        )) {
          return
        }
        const liveTurn = controllerRef.current?.getSnapshot?.().turn ?? null
        if (liveTurn !== null && liveTurn.external !== true) {
          if (isActiveTurnState(liveTurn.state)) return
          const generationId = liveTurn.identity.generationId
          if (typeof generationId !== 'string' || generationId.length === 0) return
        }
      }
      const rows = (detail as { messages?: unknown } | null)?.messages
      if (!Array.isArray(rows)) return
      // #1731：详情顶层 `message_scopes`（按 message_id 映射到 assistant 行）；
      // 缺失/畸形 → 空映射，旧后端保持 Unknown。
      const messageScopes = parseMessageScopes(
        (detail as { message_scopes?: unknown } | null)?.message_scopes,
      )
      applyDetailRows(rows, isPagedRead, incomingIsOlder, messageScopes)
    }
    /**
     * 按终态/已交付集合重算下发给面板的卡。Issue #881（F5）：相等判定改为
     * 字段/序列化等值（每次详情响应都会重建卡对象，引用比较恒不等，会在收敛
     * 窗口内每 2s 触发一次冗余 setState）。
     */
    const syncVisibleCards = (): void => {
      const next = hideStaleRunningCards(
        rawSessionCardsRef.current,
        terminalGenerationsRef.current,
        deliveredGenerationsRef.current,
      )
      if (
        next.length === visibleCards.length
        && next.every((card, index) => sameCard(card, visibleCards[index]))
      ) {
        return
      }
      visibleCards = next
      setSessionCards(next)
    }
    /** PR-5b（D2）：捕获同一次 loadDetail 响应中的会话元数据与 Generation 卡。 */
    const captureDetail = (detail: unknown): void => {
      if (cancelled) return
      const record = detail as {
        session?: Record<string, unknown> | null
        cards?: unknown
        messages?: unknown
      } | null
      const sessionRecord = record?.session ?? null
      setSessionMeta({
        title: typeof sessionRecord?.title === 'string' ? sessionRecord.title : null,
        recordVisibility: parseRecordVisibilityValue(sessionRecord?.record_visibility),
      })
      const cards = Array.isArray(record?.cards)
        ? (record.cards as ResearchGlobalChatCard[])
        : []
      // PR-5b（Codex P2-#10）：失败卡自身的容量报告随同一次详情响应解析；
      // 缺失 = unknown（不得回退到其它 Generation 的报告）。
      const mapped = cards.map((card) => {
        const reportWire = parseContextReportWire(
          (card as { context_report?: unknown }).context_report,
        )
        return {
          ...card,
          context_report: reportWire === null ? null : projectContextReport(reportWire),
        }
      })
      // Issue #881（F2）：记录已交付 generation（assistant 持久行已出现），
      // 并在下发前剔除「已终态/已交付」的在途卡。
      for (const generationId of collectDeliveredGenerations(record?.messages)) {
        deliveredGenerationsRef.current.add(generationId)
      }
      rawSessionCardsRef.current = mapped
      syncVisibleCards()
      // 存在在途卡/待交付终态时启动有界收敛轮询。
      scheduleConvergence()
    }
    /** PR-5b（D3）：开流前写入 submission marker（失败不阻断发送）。 */
    const persistMarker = (marker: SessionSubmissionMarker): void => {
      markerRef.current = marker
      const scope = readCacheScope(runtime)
      const authority = readCacheAuthority(runtime)
      if (scope === null || authority === null) {
        if (!cancelled) setMarkerWriteFailed(true)
        return
      }
      const written = writeSubmissionMarker(scope, ref, marker)
      const active = writeActiveSubmission(scope, ref, marker.draftToken)
      if (!cancelled) setMarkerWriteFailed(!written.ok || !active.ok)
    }
    /** PR-5b（D3）：accepted 回执补 generationId/editor revision（保留 token/key）。 */
    const patchMarkerAccepted = (draftToken: string, generationId: string, editorRevision: number): void => {
      const current = markerRef.current
      if (current === null || current.draftToken !== draftToken) return
      const next: SessionSubmissionMarker = {
        ...current,
        acceptanceState: 'accepted',
        generationId,
        observedRevision: editorRevision,
        updatedAt: new Date().toISOString(),
      }
      persistMarker(next)
    }
    /** PR-5b（D3）：查回响应投影（含失败卡共用的容量报告）。 */
    const captureSubmission = (token: string, raw: unknown): void => {
      if (cancelled) return
      const parsed = parseSubmissionResponse(raw)
      if (!parsed.ok) {
        setSubmissionLookup({
          token,
          acceptance: null,
          generationId: null,
          generationState: null,
          submittedDraftText: null,
          contextReport: null,
          contextExecution: null,
          contextLevel: null,
          scopeSnapshot: null,
          lookupFailed: true,
        })
        return
      }
      const projection = parsed.value
      setSubmissionLookup({
        token,
        acceptance: projection.acceptanceState,
        generationId: projection.generationId,
        generationState: projection.generationState,
        submittedDraftText: projection.submittedDraftText,
        contextReport: projection.contextReport,
        contextExecution: projection.contextExecution,
        contextLevel: projection.contextLevel,
        scopeSnapshot: projection.scopeSnapshot,
        lookupFailed: false,
      })
    }
    const transport: ConversationTransport = {
      openStream: (input) => {
        // §6.2 wire 请求：global 必须用冻结的 source_scope，禁止顶层 source_ids；
        // source kind 以路径 source_id 定位（review-1 P1-#2）。
        //
        // PR-7 P0-2（6b 真实接入 422 `extra_forbidden`）：服务端
        // `SourceSessionSubmission` 是 `extra="forbid"`，source session 体只允许
        // `session_id/editor_revision/draft_token/editor_intent_hash/query/
        // model_id/context_level` —— **不得**携带 `source_ids`/`note_ids`/
        // `source_scope`（来源由路径 source_id 绑定）。legacy 分支不受影响。
        const request: ResearchChatRequest = {
          query: input.query,
          model_id: input.modelId,
        }
        if (ref.kind === 'global') {
          if (input.scope !== null) {
            // H1（W1 #1104 第 3/4 轮审查）：后端 §5.3 对 single 只禁止
            // `source_ids` 非空（C-05 `buildSourceScope` 同义）；调用方误带
            // base（selected）source ID 时在这里防御性归一，避免 marker
            // sanitize 失败/严格后端 422。
            const single = input.scope.mode === 'single'
            request.source_scope = {
              mode: input.scope.mode,
              source_ids: single ? [] : [...input.scope.sourceIds],
              single_source_id: input.scope.singleSourceId,
            }
          }
          // single 不禁止 note_ids：显式 Note 上下文原样保留（M04）。
          request.note_ids = [...input.noteIds]
        }
        // #1106（W1 PR-B）：显式用途才上 wire；「自动判断」省略字段
        // （后端 flag on 缺失 → 服务端推断；显式 null 会 422，绝不可发）。
        // D2：推断/用途只作用于 headed **global** Chat——source kind 的
        // `SourceSessionSubmission` 是 extra=forbid，绝不可携带 work_purpose。
        if (
          ref.kind === 'global' &&
          input.workPurpose !== null &&
          input.workPurpose !== undefined
        ) {
          request.work_purpose = input.workPurpose
        }
        // Issue #1013（D1-E-2）§2.11：选段只在 headed 提交携带；范围/检索
        // 载荷保持完全不变（选段来源允许在 scope 外，但绝不并入 source_ids/
        // source_scope/note_ids）。marker 与首轮 wire 用同一个冻结请求。
        const selectionContext = selectionContextGetterRef.current?.() ?? null
        if (selectionContext !== null) {
          // 请求 wire 必须是 snake_case 11 键（服务端 extra=forbid/严格键集）。
          request.selection_context = selectionContextToWire(selectionContext)
        }
        // #1731 3b/U1：能力确认新后端支持 v6 时成对附加版本字段；旧/未知
        // 能力不发送（旧后端 extra=forbid 422），首页面版本与 marker 一致。
        // 选段与 v6 互斥（后端 v6 payload 禁止 selection_context，仅 V3 可
        // 携带）：带选段时抑制版本字段回退 legacy，并按 idempotencyKey 冻结。
        Object.assign(
          request,
          negotiatedVersionsFor(
            input.idempotencyKey,
            selectionContext !== null,
          ),
        )
        // DESIGN §6.7 / 裁决 D3：marker 必须在开流**之前**落盘（身份完整
        // 先于写入）；写失败不阻断发送，但 panel 需如实提示可查回。
        persistMarker(
          buildSubmissionMarker({
            ref,
            draftToken: input.draftToken,
            idempotencyKey: input.idempotencyKey,
            request,
            editorRevision: input.editorRevision,
            editorIntentHash: input.editorIntentHash,
            contextLevel: input.contextLevel ?? 'focused',
            now: new Date().toISOString(),
          }),
        )
        const handleEvent = (event: ResearchSseEvent): void => {
          const accepted = event.accepted
          if (accepted !== undefined && accepted !== null) {
            patchMarkerAccepted(
              accepted.draft_token,
              accepted.generation_id,
              accepted.editor_revision,
            )
          }
          input.onEvent(event)
        }
        const abort = openResearchChatStream({
          protocol: 'research-session-v1',
          projectId: projectIdRef.current,
          kind: ref.kind,
          sessionRef: ref,
          editorRevision: input.editorRevision,
          draftToken: input.draftToken,
          editorIntentHash: input.editorIntentHash,
          idempotencyKey: input.idempotencyKey,
          lastEventId: input.lastEventId,
          contextLevel: input.contextLevel ?? 'focused',
          request,
          onEvent: handleEvent,
          onEnd: input.onEnd,
          onHttpError: input.onHttpError,
          onNetworkError: input.onNetworkError,
          onProtocolError: input.onProtocolError,
          onIdleTimeout: input.onIdleTimeout,
          onResponseMeta: (headers: Headers) => {
            input.onResponseMeta?.({ sessionId: headers.get('x-chat-session-id') })
          },
        })
        return {
          abort: (reason) => {
            // `superseded` 仅停止本地读取；服务端继续执行（§6.5 浏览器断开≠取消）。
            abort(reason === 'superseded' ? 'page_change' : reason)
          },
        }
      },
      getSubmission: ({ token }) => getChatSubmission(
        projectIdRef.current,
        { kind: ref.kind, sourceId: ref.sourceId },
        ref.sessionId,
        token,
      ).then((raw) => {
        // PR-5b（D3）：查回响应同时产出提交状态与失败卡共用的容量报告。
        captureSubmission(token, raw)
        return raw
      }),
      // #1500 P11：P10 controller 的兑换 transport；wire body → api 入参。
      exchangeNoteContext: ({ sessionRef, body }) =>
        exchangeNoteContext(
          projectIdRef.current,
          noteContextExchangeInputFromBody(sessionRef, body),
        ),
      loadDetail: ({ cursor, order, limit }) => {
        // Issue #881（F1）：每次详情请求取单调序号，响应只允许「最新」写入
        // turns/cards/meta；更旧的响应（并发 load()/durable_restore/查回导致）
        // 整体丢弃，防止 2→1 回退与 running 卡被误判已交付而永久隐藏。
        detailRequestSeq += 1
        const requestSeq = detailRequestSeq
        // RDLens #892：恢复（mount）、收敛 tick、Check status 查回一律读
        // **尾部窗口**（order=desc + limit=50）；「更早一页」沿用同一方向并
        // 携带后向游标（方向不匹配服务端返回 422，不得静默错页）。
        const readOrder: 'asc' | 'desc' = order ?? 'desc'
        // 审查 F3：单调序号守卫只作用于**新鲜详情读**（cursor=null）；分页读
        // （带游标）必须总是并入。
        const isPagedRead = cursor !== null && cursor !== undefined
        return getResearchChatSession(
          projectIdRef.current,
          ref.sessionId,
          {
            ...(cursor === null || cursor === undefined ? {} : { cursor }),
            order: readOrder,
            limit: limit ?? DETAIL_WINDOW_LIMIT,
            // PR-5b（Codex P1-#4 / §6.7）：新会话协议显式请求 session DTO 扩展
            // （record_visibility/扩展消息/失败卡报告）——仍是同一次响应。
            sessionContract: true,
            // Issue #1013 §2.3/§2.11：捕获消息投影版本头，供选段读投影
            // fail-closed（头存在且不是 d1e-message-v4 → 不解析选段键）。
            onResponseMeta: (headers) => {
              // RDLens #1151：跨域 iframe 下响应头可能不可读（未列入
              // Access-Control-Expose-Headers）——不可读 ≠ flag off 的 legacy
              // 15 键投影，否则 20 键 d1e 行会被键数校验判成 not_recorded。
              messageProjectionVersionRef.current =
                observeMessageProjectionVersion(headers)
            },
          },
        ).then((detail) => {
          if (cancelled) return detail
          const rawMessages = (detail as { messages?: unknown } | null)?.messages
          if (isPagedRead) {
            // RDLens #892 审查 F3：分页读（带游标的「更早一页」）**不得**被
            // 「最新详情」守卫整体丢弃——否则收敛 tick 后发先返回时，更早一
            // 页永不进 UI（控制器侧却已推进游标 → 用户再点直接跳过该页）。
            // 重复行由 `message_id` 去重防住；卡/元数据不覆盖（旧卡不得复活）。
            for (const generationId of collectDeliveredGenerations(rawMessages)) {
              deliveredGenerationsRef.current.add(generationId)
            }
          } else {
            if (requestSeq <= detailAppliedSeq) {
              // 迟到旧响应：不得只丢卡片仍覆盖 turns（review F1）——**整体丢弃**。
              return detail
            }
            detailAppliedSeq = requestSeq
            lastAppliedMessages = Array.isArray(rawMessages) ? rawMessages : null
            lastAppliedMessageScopes = parseMessageScopes(
              (detail as { message_scopes?: unknown } | null)?.message_scopes,
            )
            // PR-5b（D2）：同一次响应捕获 header 元数据/卡——不得再发第二次详情。
            captureDetail(detail)
          }
          // Issue #881（F1）+ #892：合并 durable turns（尾部窗口不得抹掉已加载
          // 的更早历史行；「更早一页」按阅读顺序 prepend）。
          syncTurnsFromDetail(detail, detailIncomingIsOlder(readOrder, cursor), isPagedRead)
          return detail
        })
      },
      releaseHold: (operationId) => releaseHold?.(operationId),
      clearAfterSubmission: (receipt, operationId) => clearAfterSubmission?.(receipt, operationId),
    }
    const bridge = transportBridgeFor(runtime, conversationKey)
    bridge.target = transport
    bridge.refs += 1
    const controller = options.runtime.conversation(ref, {
      transport: transportProxyFor(bridge),
    })
    controllerRef.current = controller
    setConversation(controller)
    // 冷启动/切换返回：durable detail 恢复完整消息，替换临时轮（§6.5）；
    // 缺口水位不会据此续接 SSE，只用于渲染（review-1 P1-#10）。
    // 认证刷新/重新挂载后，若上一次离开把 turn 标记为 detached，必须主动
    // 重新接管并继续查回结算（review-3 #2）。
    const snapshot = controller.getSnapshot()
    if (snapshot.turn !== null && snapshot.turn.identity.detached) {
      void controller.reattach()
    }
    // 详情回填带会话/批次守卫：切换会话或认证刷新后，迟到的旧详情不得
    // 写入当前 hook 状态（review-4 #2）。
    /** PR-5b（D3）：等一次外部查回落定（终态/未知/失败）后再派发下一条。 */
    const waitForLookup = (token: string): Promise<void> =>
      new Promise((resolve) => {
        let settled = false
        let unsubscribe: (() => void) | null = null
        function finish(): void {
          if (settled) return
          settled = true
          if (unsubscribe !== null) unsubscribe()
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, 2000)
        unsubscribe = controller.subscribe(() => {
          const turn = controller.getSnapshot().turn
          if (turn === null) return finish()
          if (turn.external && turn.identity.draftToken === token) {
            if (turn.state === 'terminal' || turn.state === 'unknown' || turn.state === 'not_observed') {
              finish()
            }
            return
          }
          if (!turn.external) finish()
        })
      })
    /**
     * PR-5b（Codex P2-#12）：可信终态后结算持久 marker（terminalAt + 结算
     * active 指针），否则正常完成的提交永久占用未结算预算（20 条后拒写）。
     */
    const settleMarkerForToken = (token: string): void => {
      const current = markerRef.current
      if (current === null || current.draftToken !== token) return
      const turn = controller.getSnapshot().turn
      if (turn === null || turn.identity.draftToken !== token) return
      const terminal = turn.state === 'terminal'
      if (!terminal && turn.state !== 'accepted') return
      const scope = readCacheScope(runtime)
      if (scope === null) return
      const now = new Date().toISOString()
      // Lead 核对 P2-1：accepted 查回要回填 accepted_editor_revision，供后续
      // 清稿核对/重试使用（此前只在 SSE accepted 事件里写）。
      // Lead 核对（Codex 复核对 P2）：accepted **查回**更新的是
      // `identity.observedRevision`（`accepted_editor_revision`），不是
      // `turn.accepted`；两者都做防御式取值，避免测试替身缺字段抛错。
      const acceptedRevision =
        turn.accepted !== null && typeof turn.accepted === 'object'
          ? (turn.accepted as { editorRevision?: unknown }).editorRevision
          : undefined
      const observedRevision =
        typeof turn.identity.observedRevision === 'number'
          ? turn.identity.observedRevision
          : typeof acceptedRevision === 'number'
            ? acceptedRevision
            : current.observedRevision
      const next: SessionSubmissionMarker = {
        ...current,
        acceptanceState: terminal ? 'terminal' : 'accepted',
        generationId: current.generationId ?? turn.identity.generationId,
        observedRevision,
        updatedAt: now,
        ...(terminal ? { terminalAt: now } : {}),
      }
      markerRef.current = next
      const written = writeSubmissionMarker(scope, ref, next)
      if (terminal) {
        const authority = readCacheAuthority(runtime)
        if (authority !== null) {
          const active = readActiveSubmission(scope, authority, ref)
          if (active === token) clearActiveSubmission(scope, ref)
        }
      }
      if (!cancelled && !written.ok) setMarkerWriteFailed(true)
    }
    /**
     * PR-5b（D3）：未结算标记查回。顺序 active→当前 draft token→其余；
     * 逐条串行（并发 1 ≤ 契约上限 2）；活动 turn 占用时**不**处理历史
     * 标记（历史批量查回归 PR-6）。返回派发数。
     */
    const reconcileMarkers = async (currentDraftToken: string | null): Promise<number> => {
      const scope = readCacheScope(runtime)
      const authority = readCacheAuthority(runtime)
      if (scope === null || authority === null) return 0
      // PR-5b（Codex 第 2 轮 P2-#12）：冷启动先恢复持久 marker，终态结算
      // 才有记录可写（此前 markerRef 为空导致直接提前返回）。
      if (markerRef.current === null) {
        try {
          const activeToken = readActiveSubmission(scope, authority, ref)
          if (activeToken !== null) {
            const persisted = readSubmissionMarker(scope, authority, ref, activeToken)
            if (persisted !== null) markerRef.current = persisted
          }
        } catch {
          // 缓存损坏不影响查回（查回结果仍会更新 React 状态）。
        }
      }
      const ordered: string[] = []
      const addToken = (token: string | null | undefined): void => {
        if (typeof token !== 'string' || token.length === 0) return
        if (!ordered.includes(token)) ordered.push(token)
      }
      addToken(readActiveSubmission(scope, authority, ref))
      addToken(currentDraftToken)
      let markers: readonly SessionSubmissionMarker[] = []
      try {
        markers = listSubmissionMarkers(scope, authority, ref)
      } catch {
        markers = []
      }
      for (const marker of markers) {
        if (marker.acceptanceState !== 'terminal') addToken(marker.draftToken)
      }
      const markerForToken = (token: string): SessionSubmissionMarker | null => {
        const fromList = markers.find((marker) => marker.draftToken === token) ?? null
        if (fromList !== null) return fromList
        if (markerRef.current !== null && markerRef.current.draftToken === token) {
          return markerRef.current
        }
        try {
          return readSubmissionMarker(scope, authority, ref, token)
        } catch {
          return null
        }
      }
      if (controller.hasActiveTurn()) {
        // 活动 turn 占用：只允许查回其当前 token（controller 内部 manual_lookup）。
        const activeToken = currentDraftToken ?? markerRef.current?.draftToken ?? ordered[0] ?? null
        if (activeToken === null) return 0
        const result = await controller.lookupSubmission(
          activeToken,
          frozenFactsFromMarker(markerForToken(activeToken)),
        )
        if (result.status !== 'ok') return 0
        await waitForLookup(activeToken)
        settleMarkerForToken(activeToken)
        return 1
      }
      let dispatched = 0
      for (const token of ordered) {
        if (cancelled) break
        const result = await controller.lookupSubmission(
          token,
          frozenFactsFromMarker(markerForToken(token)),
        )
        if (result.status === 'blocked') break
        if (result.status !== 'ok') continue
        dispatched += 1
        await waitForLookup(token)
        settleMarkerForToken(token)
      }
      return dispatched
    }
    markerReconcileRef.current = reconcileMarkers
    // PR-5b（Codex 第 2 轮 P2-#12）：正常 SSE 终态（非查回路径）也要结算
    // 持久 marker；否则正常完成的提交永久占用未结算预算。
    // 测试/受限宿主可能不提供 subscribe：结算订阅是尽力行为，不得阻断加载。
    const unsubscribeSettle =
      typeof controller.subscribe === 'function'
        ? controller.subscribe(() => {
            const liveTurn = controller.getSnapshot().turn
            if (liveTurn === null) return
            if (liveTurn.state === 'terminal' || liveTurn.state === 'accepted') {
              settleMarkerForToken(liveTurn.identity.draftToken)
            }
            // Issue #881（F2）：观测到终态即把该 generation 标记为已知终态——
            // 其后详情即使仍返回 completed+pending 的 running 卡也不再下发，
            // 并由有界轮询补齐交付完成后的消息。
            if (liveTurn.state === 'terminal') {
              const generationId = liveTurn.identity.generationId
              if (typeof generationId === 'string' && generationId.length > 0) {
                terminalGenerationsRef.current.add(generationId)
                syncVisibleCards()
                // Issue #896（NIT-3）：预算耗尽后（含本 tick 在途/最后 timer 待触发
                // 的终态观测）仍须让该 generation 获得一次有界详情补拉，否则卡已
                // 隐藏但答案要等手动刷新才出现。
                requestTerminalRefetch(generationId)
                scheduleConvergence()
              }
            }
          })
        : () => {}
    void controller.load().then((result) => {
      if (cancelled) return
      if (result.status !== 'ok') return
      if (interactedRef.current || activeRef.current) return
      const rows = (result.value?.messages ?? []) as ResearchGlobalChatMessage[]
      // Issue #881（F1）：mount load 的响应若已被更新的详情响应取代（并发
      // durable_restore/查回先落），其 messages 数组不再是最新应用版本 →
      // 不覆盖 turns（marker 结算与轮询调度仍照常执行）。
      const staleMountLoad = lastAppliedMessages !== null && rows !== lastAppliedMessages
      if (!staleMountLoad) {
        // RDLens #892 + #896：mount load 也是**新鲜详情读** → 窗口内行整表
        // 替换（服务端详情权威），「更早一页」的行保留（olderRows）。
        // #1731：顶层 `message_scopes` 在同一响应中已被捕获，配对使用。
        applyDetailRows(rows, false, false, lastAppliedMessageScopes)
      }
      // §6.7：冷启动/打开会话必须先查回未结算提交（不清稿、不换键、不重发）。
      void reconcileMarkers(null)
      // Issue #881（F3）：恢复出在途卡时启动有界收敛轮询。
      scheduleConvergence()
    })
    return () => {
      cancelled = true
      // Issue #881：收敛轮询随会话切换/卸载停止（迟到的详情回调由 cancelled 拦截）。
      clearConvergence()
      rawSessionCardsRef.current = []
      terminalGenerationsRef.current = new Set()
      deliveredGenerationsRef.current = new Set()
      // 会话切换/卸载：清空当前会话消息，避免下一会话显示上一会话内容。
      setTurns([])
      // PR-5b（D2/D3）：详情元数据/查回报告按会话隔离，切换即清空。
      setSessionMeta(null)
      setSessionCards([])
      setSubmissionLookup(null)
      setMarkerWriteFailed(false)
      markerReconcileRef.current = null
      unsubscribeSettle()
      // PR-5b（Lead 核对 P2-2）：挂载引用归零且无活动 turn 时释放桥 target，
      // 避免卸载后 controller 上残留旧 transport 的悬空引用；有活动 turn 时
      // 保留 target 以便 reattach 续流，下次挂载会覆盖。
      bridge.refs = Math.max(0, bridge.refs - 1)
      // Codex 聚焦复核（4e9451f..1248827）：每次挂载都必须配对 release，否则
      // runtime 引用计数泄漏（acquire=2/release=1 残留空闲 controller）。
      // detach 只允许末次挂载执行，避免中断共享消费者的续流。
      if (bridge.refs === 0) {
        if (!controller.hasActiveTurn()) bridge.target = null
        // 离开会话/卸载：只标记 detach 并中止本地读取（服务端继续执行）。
        controller.detach()
      }
      options.runtime.releaseConversation(ref, controller)
      if (controllerRef.current === controller) {
        controllerRef.current = null
        setConversation(null)
      }
    }
  }, [conversationKey, authEpoch])

  /**
   * RWV2-23（D2）：会话 origin 解析缓存——按阅读顺序累积的行、已见
   * message_id 集合与上次键集游标（无 end-cursor token 时以“已见去重 +
   * 单调行列表”续读，会话 ≤50 行时单次 GET）。惰性：仅在用户点 Save
   * 且目标 turn 尚未解析时拉取。
   */
  const sessionOriginCacheRef = useRef<{
    sessionId: string | null
    rows: ChatOriginRow[]
    seen: Set<string>
    lastCursor: string | null
  }>({ sessionId: null, rows: [], seen: new Set(), lastCursor: null })
  const originInflightRef = useRef<
    Map<string, Promise<ResearchChatSaveOrigin | null>>
  >(new Map())
  // turn 最新快照镜像：解析回调内读取目标 turn 的 user query / assistant
  // content（避免闭包读到过期 turns）。
  useEffect(() => {
    turnsRef.current = turns
  }, [turns])

  const patchAssistant = useCallback((turnId: string, patch: Partial<ResearchChatTurn>) => {
    setTurns((prev) => {
      const index = prev.findIndex((t) => t.id === turnId)
      if (index < 0) return prev
      const next = [...prev]
      next[index] = { ...next[index], ...patch }
      return next
    })
  }, [])

  /**
   * RWV2-23（D2）：解析 assistant turn 的持久化 origin（message_id +
   * generation_id）。恢复行在 messageRowToTurn 已解析；live 行按需拉取
   * 会话行并用 chat-origin 纯规则绑定；不可解析/网络瞬时失败 → null。
   * 同一 turn 的并发解析共享同一 in-flight promise（防双拉）。
   */
  const resolveChatOrigin = useCallback(
    async (turnId: string): Promise<ResearchChatSaveOrigin | null> => {
      const inflight = originInflightRef.current.get(turnId)
      if (inflight) return inflight
      const promise = (async (): Promise<ResearchChatSaveOrigin | null> => {
        const index = turnsRef.current.findIndex((t) => t.id === turnId)
        if (index < 0) return null
        const assistant = turnsRef.current[index]
        if (assistant.role !== 'assistant') return null
        const userTurn = index > 0 ? turnsRef.current[index - 1] : null
        if (userTurn === null || userTurn.role !== 'user') return null
        // 已解析（恢复/重开/此前成功回填）：直接返回，不再拉取。
        if (assistant.generationId !== null && assistant.serverMessageId !== null) {
          return { messageId: assistant.serverMessageId, generationId: assistant.generationId }
        }
        // 恢复行但 message_id 形状不可解析（非 gen_ 形态）：无可解析路径。
        if (assistant.serverMessageId !== null && assistant.generationId === null) {
          return null
        }
        const query = userTurn.content
        const content = assistant.content
        if (!query.trim() || !content.trim()) return null
        const sessionId = sessionIdRef.current
        if (!sessionId) return null
        const cache = sessionOriginCacheRef.current
        if (cache.sessionId !== sessionId) {
          cache.sessionId = sessionId
          cache.rows = []
          cache.seen = new Set()
          cache.lastCursor = null
        }
        const fromCache = selectBoundAssistantRow(cache.rows, query, content)
        if (fromCache !== null) {
          patchAssistant(turnId, {
            serverMessageId: fromCache.messageId,
            generationId: fromCache.generationId,
          })
          return fromCache
        }
        // 从上次键集游标续读（首次=page1）。RDLens 会话读取在末页返回
        // next_cursor=null（无“末行之后”的续读 token），故以 message_id
        // 去重 + 单调行列表保证不重复绑定；页数保护与 restore 同常量。
        let cursor: string | null = cache.lastCursor
        for (let page = 0; page < SESSION_READ_PAGE_CAP; page += 1) {
          let detail
          try {
            detail = await getResearchChatSession(
              projectId,
              sessionId,
              cursor ? { cursor } : {},
            )
          } catch {
            // 瞬时失败（5xx/网络）：保留已拉行按现状匹配；不抛、不猜测
            break
          }
          for (const message of detail.messages) {
            if (cache.seen.has(message.message_id)) continue
            cache.seen.add(message.message_id)
            cache.rows.push(message)
          }
          if (detail.next_cursor) {
            cache.lastCursor = detail.next_cursor
            cursor = detail.next_cursor
          }
          if (!detail.next_cursor) break
        }
        const found = selectBoundAssistantRow(cache.rows, query, content)
        if (found !== null) {
          patchAssistant(turnId, {
            serverMessageId: found.messageId,
            generationId: found.generationId,
          })
        }
        return found
      })()
      originInflightRef.current.set(turnId, promise)
      // settle 后移除：并发点击共享同一次解析；成功后字段已回填（不再调用），
      // 失败后允许用户再次点击重试（行缓存使重复解析近乎零成本）。
      void promise.finally(() => {
        originInflightRef.current.delete(turnId)
      })
      return promise
    },
    [patchAssistant, projectId],
  )

  const stopActive = useCallback((reason: 'user_cancel' | 'identity' | 'page_change' = 'user_cancel') => {
    const active = activeRef.current
    if (!active) return
    if (active.abort) active.abort(reason)
    if (active.reconnectTimer) clearTimeout(active.reconnectTimer)
    activeRef.current = null
  }, [])

  /**
   * #292 P0：不可恢复终态（SSE done/error、非 409 HTTP 错误、网络重连
   * 耗尽）后释放 activeRef，且只对当前 turnId 生效——迟到事件来自旧 turn
   * 时不得清理或覆盖新 turn 的 ref。修复后 activeRef 的不变量是「仅代表
   * 真正仍在执行/重连的 turn」，send() 的抢占标记因此不会再改写已完成
   * 或已失败的上一轮。409 generation_in_progress（同键自愈）与仍可重试
   * 的网络错误不清理。
   */
  const clearActiveIfCurrent = useCallback((turnId: string) => {
    const current = activeRef.current
    if (!current || current.turnId !== turnId) return
    if (current.reconnectTimer) {
      clearTimeout(current.reconnectTimer)
      current.reconnectTimer = null
    }
    // 评审 MEDIUM-6：终态（done/error/不可恢复 HTTP 错误）之后必须**真的**
    // 释放传输——只把 abort 置 null 会让看门狗与 reader 一直挂到页面卸载，
    // 而那时 activeRef 已空、再也释放不掉。`terminal_reached` 表示"已到终态、
    // 不得据此重试"（仅 timeout 可重试，见 §5.3）。
    current.abort?.('terminal_reached')
    current.abort = null
    activeRef.current = null
  }, [])

  // 卸载 = 页面变化：中止必须带原因（不得被当成 timeout 进入有界重试）
  useEffect(() => () => stopActive('page_change'), [stopActive])

  // Issue #302：mount 刷新恢复——持久化过最近 session 则拉取详情重放为
  // turns。sessionIdRef 先同步为存储值：恢复完成前用户抢发也续接同一
  // 会话（服务端不会因前端未恢复而另开）；恢复结果晚到且用户已交互时
  // 丢弃（interactedRef 闸），不把旧历史灌进已开始的对话。
  useEffect(() => {
    // 会话控制器模式由 durable controller.load() 负责恢复；旧 localStorage
    // 恢复只服务无 session 的 legacy 路径（PR-5b 面板接线前的兼容）。
    if (sessionMode) return
    const restoreState = restoreStateRef.current
    if (restoreState.projectId === projectId && restoreState.done) return
    const storedId = readStoredSessionId(projectId)
    if (!storedId) return
    restoreStateRef.current = { projectId, done: false }
    sessionIdRef.current = storedId
    // R1-H5：恢复路径立即核验会话身份——异会话的持久 pin 在**首请求前**
    // 清除（新对话默认 all，不继承限定）；同会话 pin 得到绑定。
    bindSessionRef.current?.(storedId)
    let cancelled = false

    void (async () => {
      const rows: ResearchGlobalChatMessage[] = []
      const seenMessageIds = new Set<string>()
      // #1731：跨页累积详情顶层 `message_scopes`（按 message_id），恢复轮
      // 映射为冻结档位/范围；缺失/畸形保持空映射（旧后端保持 Unknown）。
      const messageScopes = new Map<string, ResearchMessageScopeProjection>()
      let cards: ResearchGlobalChatCard[] = []
      let cursor: string | null = null
      for (let page = 0; page < SESSION_READ_PAGE_CAP; page += 1) {
        let detail
        try {
          detail = await getResearchChatSession(
            projectId,
            storedId,
            cursor ? { cursor } : {},
          )
        } catch (error) {
          if (cancelled) return
          const status = (error as { status?: unknown })?.status
          const responseStatus = (error as { response?: { status?: unknown } })?.response
            ?.status
          if (status === 404 || status === 403 || responseStatus === 404 || responseStatus === 403) {
            // 会话不存在 / 非本 Owner：失效记录清除，静默回退空态
            clearStoredSessionId(projectId)
            sessionIdRef.current = null
          }
          // 其余瞬时错误（5xx/网络）：保留存储 id（下次刷新重试），静默
          // 空态符合 #302 验收（不弹错阻塞）；同 mount 不再重试
          restoreStateRef.current = { projectId, done: true }
          return
        }
        // 评审 MEDIUM-1：分页窗口内 commit 会 UPSERT 重写 user 行
        // created_at，键集游标下一页可能重复返回同一 message_id——
        // 按 message_id 去重（首见保留），防重复 React key/气泡
        for (const message of detail.messages) {
          if (seenMessageIds.has(message.message_id)) continue
          seenMessageIds.add(message.message_id)
          rows.push(message)
        }
        for (const [messageId, projection] of parseMessageScopes(detail.message_scopes)) {
          messageScopes.set(messageId, projection)
        }
        cards = detail.cards
        cursor = detail.next_cursor ?? null
        if (!cursor) break
      }
      if (cancelled) return
      if (interactedRef.current || activeRef.current) return
      const restored = rows
        .map((row) =>
          messageRowToTurn(row, {
            messageScope:
              row.role === 'assistant' ? (messageScopes.get(row.message_id) ?? null) : null,
          }),
        )
        .filter((turn): turn is ResearchChatTurn => turn !== null)
      if (restored.length === 0 && cards.length === 0) return
      setTurns(restored)
      // 无消息但有在途卡（首轮未提交即刷新）时提示仍要如实呈现
      setBackgroundNotice(noticeFromCards(cards))
      restoreStateRef.current = { projectId, done: true }
    })()

    return () => {
      cancelled = true
      // StrictMode/卸载重挂：本轮被取消则清状态，允许后续 effect 重跑恢复
      const state = restoreStateRef.current
      if (state.projectId === projectId && !state.done) {
        restoreStateRef.current = { projectId: null, done: false }
      }
    }
  }, [projectId, sessionMode])

  const runTurn = (active: ActiveTurn): void => {
    const { turnId } = active
    const scheduleReconnect = (): void => {
      const current = activeRef.current
      if (!current || current.turnId !== turnId) return
      current.attempt += 1
      current.reconnectCount += 1
      patchAssistant(turnId, {
        status: 'reconnecting',
        reconnectCount: current.reconnectCount,
      })
      const delay = RECONNECT_BACKOFF_MS * 2 ** (current.attempt - 2)
      current.reconnectTimer = setTimeout(() => {
        if (activeRef.current?.turnId === turnId) {
          runTurn(current)
        }
      }, delay)
    }

    // D-22（评审 MEDIUM-11）：**首次尝试**用登记 consent 时冻结的完整 wire
    // 请求（含 session_id、契约选择与 source_scope 形状）；重连仍按 active
    // 重建——冻结体不具备响应头回显的 session_id 与 Last-Event-ID 恢复游标。
    const requestForAttempt: ResearchChatRequest = active.attempt === 1 && active.initialRequest !== null
      ? active.initialRequest
      : active.contract === 'c05-v1'
        ? {
            // PR5（B3）：C-05 分支——source_scope 载荷，禁止顶层 source_ids
            query: active.query,
            session_id: active.sessionId ?? undefined,
            model_id: active.modelId,
            context_level: active.contextLevel,
            source_scope: buildSourceScope({
              mode: active.scopeSnapshot.mode,
              sourceIds: active.scopeSnapshot.sourceIds,
              noteIds: active.scopeSnapshot.noteIds,
              singleSourceId: active.scopeSnapshot.singleSourceId,
            }),
            note_ids: active.noteIds,
          }
        : {
            // #238：v1 契约显式透传执行偏好（不变量 2：后端不隐式补值）；
            // #243 §6.7：类型必填，快照缺失时 startTurn 已 fail-closed，重连
            // 路径无 undefined 兜底
            query: active.query,
            source_ids: active.sourceIds,
            note_ids: active.noteIds,
            session_id: active.sessionId ?? undefined,
            model_id: active.modelId,
            context_level: active.contextLevel,
          }
    active.abort = openResearchChatStream({
      projectId,
      request: requestForAttempt,
      contract: active.contract,
      idempotencyKey: active.idempotencyKey,
      lastEventId: active.lastEventId,
      // Issue #302：响应头首知 session_id 即持久化——刷新窗口比 done 更早
      // 关闭（在途轮刷新后恢复仍能定位同一会话）
      onResponseMeta: (headers) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        const headerSessionId = headers.get('X-Chat-Session-Id')
        if (headerSessionId) {
          current.sessionId = headerSessionId
          sessionIdRef.current = headerSessionId
          persistSessionId(projectId, headerSessionId)
          // PR5（D-04）：会话身份确认 → 绑定/清除 single 限定
          bindSessionRef.current?.(headerSessionId)
        }
      },
      onEvent: (event: ResearchSseEvent) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        const sse = applySseEvent(current.sse, event)
        current.sse = sse
        current.lastEventId = sse.lastEventId
        if (sse.terminal === 'done') {
          current.sessionId = sse.sessionId ?? current.sessionId
          sessionIdRef.current = current.sessionId
          if (current.sessionId) {
            persistSessionId(projectId, current.sessionId)
          }
        }
        const patch: Partial<ResearchChatTurn> = {
          content: sse.answer,
          thinking: sse.thinking,
          citations: sse.citations,
          usage: sse.usage,
          resolvedMode: sse.resolvedMode,
          // #1502 P6：执行事实随事件写入；无该键的后续事件不清空已收值。
          contextExecution: sse.contextExecution ?? undefined,
        }
        if (sse.terminal === 'done') {
          patch.status = 'done'
        } else if (sse.terminal === 'error') {
          patch.status = 'error'
          patch.errorCode = sse.errorCode
          patch.errorMessage = sse.errorMessage
        } else {
          // 非终态事件（含重连恢复后的首个事件）回到 streaming
          patch.status = 'streaming'
        }
        patchAssistant(turnId, patch)
        // #292 P0：done/error 终态后在 identity guard 下释放 activeRef，
        // 下一轮 send() 不再把已终态 turn 改写为 superseded
        if (sse.terminal === 'done' || sse.terminal === 'error') {
          clearActiveIfCurrent(turnId)
        }
      },
      onHttpError: (status, body) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        // R1-B2 修复：C-05 契约分支统一消费动作表（classifyC05Error），
        // 恢复材料（activeRef + 原键）按 acceptance/recovery_action 处置；
        // 旧 v1 分支保持既有 409 语义不变。
        if (current.contract === 'c05-v1') {
          // 构造 axios 形状错误以复用分类器（detail 从 body 提取）
          const classified = classifyC05Error({ response: { status, data: body } })
          if (status === 409 && classified.action === 'read_original_result') {
            // generation_in_progress：同键自愈路径。R1-B2：与网络重连
            // **共用 attempt 计数**（≤3）。
            if (current.attempt >= MAX_STREAM_ATTEMPTS) {
              // R2-B2/R2-N2：耗尽 → **待确认终态**。activeRef 释放（与
              // #292 P0 不变量一致），但 errorCode/errorMessage 已落 turn
              // 记录可回访；acceptance_retry_exhausted 文案明确"待确认，
              // 不因耗尽判定服务端失败"。重发同一问题生成新幂等键 =
              // 用户明确的新意图（服务端幂等行仍按原键保留原失败）。
              patchAssistant(turnId, {
                status: 'error',
                errorCode: 'acceptance_retry_exhausted',
                errorMessage: httpErrorMessage(status, body),
              })
              clearActiveIfCurrent(turnId)
              return
            }
            scheduleReconnect()
            return
          }
          if (classified.action === 'retry_same_key') {
            // R2-B2/R2-N2：服务端明确 retry_same_key（临时不可用）→ 有界
            // 重连（attempt 共用 ≤3）；耗尽走上方 acceptance_retry_exhausted。
            if (current.attempt >= MAX_STREAM_ATTEMPTS) {
              patchAssistant(turnId, {
                status: 'error',
                errorCode: 'acceptance_retry_exhausted',
                errorMessage: httpErrorMessage(status, body),
              })
              clearActiveIfCurrent(turnId)
              return
            }
            scheduleReconnect()
            return
          }
          if (classified.acceptance === 'unknown' && classified.action === 'reconcile_then_retry') {
            // acceptance_outcome_unknown：**保留 activeRef 与原键材料**，
            // 呈现待确认（不写成失败、不产生新键）
            patchAssistant(turnId, {
              status: 'reconnecting',
              errorCode: classified.code,
              errorMessage: httpErrorMessage(status, body),
            })
            return
          }
          // 确定性结论（字符串冲突 / 422 / 终态 stop_and_confirm）→
          // 终态错误呈现并清 activeRef（材料保留在 turn 记录中可查证）
          patchAssistant(turnId, {
            status: 'error',
            errorCode: classified.code ?? 'conflict_busy',
            errorMessage: httpErrorMessage(status, body),
          })
          clearActiveIfCurrent(turnId)
          return
        }
        if (status === 409) {
          // 409 语义按 body 区分（评审 R-A/R-B：全局 /chat 的 409 detail
          // 形态已核实——纯字符串 = begin_turn 会话占用；对象带
          // code='generation_in_progress' = 同幂等键重试命中自己仍
          // running 的 gen，必然自愈到 completed-replay（单次计费恢复
          // 机制，须保留退避重连）；对象 code='chat_conflict'/failed
          // state 等 = 终态门，重试恒 409）。
          const detail = (body as { detail?: unknown } | null)?.detail
          const detailCode =
            typeof detail === 'object' && detail !== null
              ? (detail as { code?: unknown }).code
              : undefined
          if (detailCode === 'generation_in_progress') {
            // 同键重试自愈路径（首事件前断线的既有防护机制）：原 gen
            // 完成后同键 POST 走 completed-replay 回放，不产生新轮
            scheduleReconnect()
            return
          }
          // 其余 409 = 会话级冲突/终态门（评审 HIGH-1——刷新恢复后续接
          // 同一会话重发时同会话仍有在途 turn 占用；服务端已把本 gen
          // 收敛 failed，重试命中 failed 行恒 409 死锁，reconnecting
          // 永续锁死发送按钮）。按终态错误呈现，用户可稍后在旧轮完成
          // 后重发（每次 send 都是新幂等键）。
          patchAssistant(turnId, {
            status: 'error',
            errorCode: 'conflict_busy',
            errorMessage: httpErrorMessage(status, body),
          })
          // #292 P0：冲突 409 是不可恢复终态
          clearActiveIfCurrent(turnId)
          return
        }
        patchAssistant(turnId, {
          status: 'error',
          errorCode: 'http_error',
          errorMessage: httpErrorMessage(status, body),
        })
        // #292 P0：非 409 HTTP 错误是不可恢复终态
        clearActiveIfCurrent(turnId)
      },
      onProtocolError: (reason) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        // D-24/§5.3：非 SSE Content-Type = 协议违反，fail-closed。
        // 重试只会拿到同样的非流响应 → **不**进入有界重连。
        patchAssistant(turnId, {
          status: 'error',
          errorCode: 'stream_protocol_error',
          errorMessage: reason,
        })
        clearActiveIfCurrent(turnId)
      },
      onIdleTimeout: () => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        // D-24/§5.3：timeout 是**唯一**可进入既有有界策略的 abort 原因
        if (current.attempt >= MAX_STREAM_ATTEMPTS) {
          patchAssistant(turnId, {
            status: 'error',
            errorCode: 'stream_idle_timeout',
            errorMessage: `No stream data within the idle budget after ${MAX_STREAM_ATTEMPTS} attempts`,
          })
          clearActiveIfCurrent(turnId)
          return
        }
        scheduleReconnect()
      },
      onNetworkError: (error) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        if (current.attempt >= MAX_STREAM_ATTEMPTS) {
          patchAssistant(turnId, {
            status: 'error',
            errorCode: 'stream_lost',
            errorMessage: `Connection lost after ${MAX_STREAM_ATTEMPTS} attempts: ${error.message}`,
          })
          // #292 P0：重连耗尽是不可恢复终态；仍可重试的断线不清理
          clearActiveIfCurrent(turnId)
          return
        }
        scheduleReconnect()
      },
    })
  }

  const startTurn = (
    trimmed: string,
    turnId: string,
    selection: ResearchChatSelection | undefined,
    modelId: string,
    frozenIdempotencyKey?: string,
    frozenContract?: 'v1' | 'c05-v1',
    /** PR5（D-22）：登记时冻结的完整 wire 请求（首次尝试原样发送） */
    frozenRequest?: ResearchChatRequest,
    /** #1731 HIGH-3：本提交冻结的 Chat 上下文档位（缺省 focused） */
    contextLevel?: ResearchContextLevel,
  ): void => {
    // #243 §6.4：modelId 由调用方传入（confirmed 全局模型快照），本 hook
    // 不再读取执行偏好——显示什么就执行什么，且快照不随后续切换漂移。
    if (!modelId) {
      // fail-closed：无 confirmed 模型不发请求（后端不隐式补值）
      patchAssistant(turnId, {
        status: 'error',
        errorCode: 'model_required',
        errorMessage: 'Select a research model before sending',
      })
      return
    }
    // PR5（C6）：契约判定在派发时刻执行一次，重连沿用同契约（不重判）。
    // PR5（D-22）：若调用方在登记 consent 前已冻结契约，则以冻结值为准
    //（确认期间能力翻转不得改变已登记请求的契约）。
    const contract: 'v1' | 'c05-v1' = frozenContract
      ?? (c05DispatchReadyRef.current?.() === true ? 'c05-v1' : 'v1')
    const active: ActiveTurn = {
      turnId,
      query: trimmed,
      sourceIds: selection?.sourceIds ?? [],
      noteIds: selection?.noteIds ?? [],
      scopeSnapshot: deriveScopeSnapshot(selection),
      contract,
      contextLevel: contextLevel === 'document' ? 'document' : 'focused',
      modelId,
      // PR5（D-22）：登记时冻结的键优先；缺省（旧接线）仍是每轮新键
      idempotencyKey: frozenIdempotencyKey ?? newIdempotencyKey(),
      attempt: 1,
      reconnectCount: 0,
      lastEventId: 0,
      sessionId: sessionIdRef.current,
      /**
       * 审查轮 2 B1：冻结请求里的 `session_id` 是**恢复游标**，可能已被会话
       * 失效（持久会话 404 → sessionIdRef 置 null）而在确认时过期。此时若原样
       * 发出，同一轮会出现两个会话身份（首次尝试用旧 id、重连用 null）。
       * 身份一旦不再一致就丢弃冻结体，改由 hook 用当前身份重建。
       */
      initialRequest: frozenRequestMatchesSession(frozenRequest, sessionIdRef.current)
        ? frozenRequest ?? null
        : null,
      sse: createSseState(),
      abort: null,
      reconnectTimer: null,
    }
    activeRef.current = active
    runTurn(active)
  }

  /**
   * PR5（D-22，评审 MEDIUM-11）：把当前会话身份交给调用方，使"登记时的
   * 完整 wire 请求"能真正包含 session_id（此前只能由 hook 在派发时刻注入，
   * 于是登记体与实际请求不同源）。
   */
  const getCurrentSessionId = useCallback((): string | null => sessionIdRef.current, [])

  const send = (
    query: string,
    selection: ResearchChatSelection | undefined,
    modelId: string,
    /**
     * PR5（D-22）：调用方在**登记 consent 之前**冻结的幂等键。确认后必须
     * 复用它派发——否则"同意取消 → 重试"会换键（D-13 表① 禁止）。
     * 缺省（旧接线）保持每轮新键的既有语义。
     */
    frozenIdempotencyKey?: string,
    /** PR5（D-22）：登记的契约选择（确认后不再重判能力） */
    frozenContract?: 'v1' | 'c05-v1',
    /** PR5（D-22）：登记时冻结的完整 wire 请求（首次尝试原样发送） */
    frozenRequest?: ResearchChatRequest,
    /** #1731 HIGH-3：本提交冻结的 Chat 上下文档位（缺省 focused） */
    contextLevel?: ResearchContextLevel,
  ): void => {
    const trimmed = query.trim()
    if (!trimmed) return
    interactedRef.current = true
    // 新轮开始后不再提示恢复期遗留的在途/失败后台卡
    setBackgroundNotice(null)
    const previous = activeRef.current
    stopActive()
    if (previous) {
      // 抢占在途 turn 时补终态，避免其永久停留在 streaming（isStreaming 恒 true）
      patchAssistant(previous.turnId, {
        status: 'error',
        errorCode: 'superseded',
        errorMessage: 'Superseded by a newer request',
      })
    }
    const turnId = randomId()
    // RWV2-11（K8）：派发时刻冻结快照，写入 user/assistant turn 永久记录
    const scopeSnapshot = deriveScopeSnapshot(selection)
    const userTurn: ResearchChatTurn = {
      id: `user_${turnId}`,
      role: 'user',
      content: trimmed,
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'done',
      reconnectCount: 0,
      errorCode: null,
      errorMessage: null,
      coverageJobId: null,
      scopeSnapshot,
      serverMessageId: null,
      generationId: null,
      contextLevel: contextLevel === 'document' ? 'document' : 'focused',
    }
    const assistantTurn: ResearchChatTurn = {
      id: turnId,
      role: 'assistant',
      content: '',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'streaming',
      reconnectCount: 0,
      errorCode: null,
      errorMessage: null,
      coverageJobId: null,
      scopeSnapshot,
      serverMessageId: null,
      generationId: null,
      contextLevel: contextLevel === 'document' ? 'document' : 'focused',
    }
    setTurns((prev) => [...prev, userTurn, assistantTurn])
    startTurn(trimmed, turnId, selection, modelId, frozenIdempotencyKey, frozenContract, frozenRequest, contextLevel)
  }

  /**
   * PR-5b（DESIGN §9.6 / 裁决 D4）：all_selected 覆盖提交——独立工作流。
   * 不停止 Chat 流、不清 activeRef、不写 conversation turns、不标 superseded、
   * 不共享 isStreaming、不碰 backgroundNotice；只把**真实受理结果**
   * （202 + Generation/Job 标识 + Jobs 登记状态）作为返回值交给调用方。
   * `not_dispatched` 表示 consent 取消/身份失效/被禁用，不产生任何状态。
   */
  const sendCoverage = async (
    query: string,
    selection: ResearchChatSelection | undefined,
    modelId: string,
    submit: (
      request: CoverageSubmitRequest,
      idempotencyKey: string,
    ) => Promise<CoverageSubmitAccepted | undefined>,
  ): Promise<CoverageSubmitOutcome> => {
    const trimmed = query.trim()
    if (!trimmed) {
      return { status: 'failed', errorCode: 'empty_query', errorMessage: 'Empty coverage query' }
    }
    if (!modelId) {
      // fail-closed：无 confirmed 模型不发请求（与 send 一致，#243 §6.4）
      return {
        status: 'failed',
        errorCode: 'model_required',
        errorMessage: 'Select a research model before sending',
      }
    }
    const scopeSnapshot = deriveScopeSnapshot(selection)
    const idempotencyKey = newIdempotencyKey()
    let accepted: CoverageSubmitAccepted | undefined
    try {
      accepted = await submit(
        {
          query: trimmed,
          source_ids: selection?.sourceIds ?? [],
          // Notes 不支持 Coverage（§6.1）：防御性恒空，即使调用方漏检
          note_ids: [],
          model_id: modelId,
          scopeMode: scopeSnapshot.mode,
          singleSourceId: scopeSnapshot.singleSourceId,
        },
        idempotencyKey,
      )
    } catch (error) {
      const detail = researchApiErrorDetail(error)
      return {
        status: 'failed',
        errorCode: detail.code ?? 'coverage_submit_failed',
        errorMessage:
          detail.message ||
          (error as Error).message ||
          'Coverage submission failed',
      }
    }
    if (accepted === undefined) {
      // 裁决 D4：取消 consent 不产生 turn/失败状态，也不视为已受理。
      return { status: 'not_dispatched' }
    }
    const jobId = typeof accepted.job_id === 'string' ? accepted.job_id.trim() : ''
    if (jobId.length === 0) {
      return {
        status: 'failed',
        errorCode: 'coverage_acceptance_invalid',
        errorMessage: 'Coverage acceptance is missing a job identifier',
      }
    }
    return {
      status: 'accepted',
      jobId,
      generationId:
        typeof accepted.generation_id === 'string' && accepted.generation_id.length > 0
          ? accepted.generation_id
          : null,
      registration: accepted.registration === 'failed' ? 'failed' : 'registered',
    }
  }

  const isStreaming = turns.some((t) => t.status === 'streaming' || t.status === 'reconnecting')

  return {
    turns,
    /** PR5（D-22）：当前会话身份（供调用方在登记时冻结进 wire 请求） */
    getCurrentSessionId,
    isStreaming,
    backgroundNotice,
    send,
    sendCoverage,
    resolveChatOrigin,
    conversation,
    sessionMeta: sessionMode ? sessionMeta : undefined,
    sessionCards: sessionMode ? sessionCards : undefined,
    submissionLookup: sessionMode ? submissionLookup : undefined,
    markerWriteFailed: sessionMode ? markerWriteFailed : undefined,
    refreshMarkerLookups: sessionMode
      ? (token?: string | null) => markerReconcileRef.current?.(token ?? null) ?? Promise.resolve(0)
      : undefined,
  }
}
