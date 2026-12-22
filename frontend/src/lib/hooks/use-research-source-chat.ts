'use client'

/**
 * Source-scoped Research Chat 状态机（Issue #182，/research 下半屏）。
 *
 * 与全局 `useResearchChat` 的关系：只复用低层 sse reducer/parser、
 * Research bearer token 与参数化后的 stream transport（`path` 指向
 * `/sources/{source_id}/chat`），不抽象通用聊天框架，不复用上游
 * SessionManager/ChatPanel。与全局语义的差异：
 *
 * - `session_id` 在发送首条消息**前**预生成 `sess_<uuid>`（首轮断线恢复
 *   不依赖 done 事件才获知 session_id；服务端以 X-Chat-Session-Id 回显，
 *   仅存储 + 不匹配告警，不作行为依赖）。
 * - 断线恢复边界（契约 §9.5）：非终态网络异常/**正常 EOF** 均进入有限
 *   指数退避重连（Last-Event-ID + 同 session_id）；收到 done/error 后的
 *   正常 EOF 不重连。
 * - 409 二分语义（detail 结构化为 {"message", "resume_after"}）：`resume_after`
 *   为 **SSE event_id 游标**（服务端缓冲最早可用事件，非秒数）时 → 以
 *   `Last-Event-ID = resume_after - 1` 接受缺口续放（有限退避）；为 null/缺失
 *  （同 Source 同 session 活动 turn 冲突 / 缓冲缺失）→ 直接终态报错，不盲重试。
 * - Gateway 不可用（404/503）：fail-closed 终态错误 + 重放入口；
 *   绝不回退原生 `/api/source-chat`。
 * - 默认新会话，**不自动选择**最近会话；选择历史会话走 GET session detail
 *   冷恢复（17 字段 Citation 快照映射为统一展示形态）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  exchangeNoteContext,
  getChatSubmission,
  getSourceChatSession,
  listSourceChatSessions,
  newIdempotencyKey,
  openResearchChatStream,
  type ResearchSourceChatMessage,
  type ResearchSourceChatSessionSummary,
} from '@/lib/research/api'
import { noteContextExchangeInputFromBody } from '@/lib/research/note-context-handoff'
import {
  frozenNegotiatedRequestVersions,
  type NegotiatedRequestVersions,
} from '@/lib/research/request-negotiation'
import {
  applySseEvent,
  createSseState,
  type ResearchAcceptedReceipt,
  type ResearchSseState,
} from '@/lib/research/sse'
import {
  sessionKey,
  parseMessageSelection,
  selectionContextToWire,
  observeMessageProjectionVersion,
  type MessageProjectionVersion,
  type ResearchSessionRef,
  type WireSelectionContext,
  type WireSelectionProjection,
} from '@/lib/research/session-contract'
import type {
  ConversationController,
  ConversationTransport,
  SessionRuntime,
} from '@/lib/research/session-runtime'
import type {
  ResearchCitationDisplayItem,
  ResearchSseEvent,
  ResearchSourceRef,
  ResearchTokenUsage,
} from '@/lib/research/types'
import type { ResearchCitation as ResearchCitationSnapshot } from '@/lib/types/research'

/** 断线/EOF/可恢复 409 的最大尝试次数（含首次） */
export const SOURCE_CHAT_MAX_STREAM_ATTEMPTS = 3

/** 重连退避基数（ms）；第 n 次重试等待 base * 2^(n-1) */
export const SOURCE_CHAT_RECONNECT_BACKOFF_MS = 300

export type ResearchSourceChatTurnStatus = 'streaming' | 'reconnecting' | 'done' | 'error'

/** source_ref 的 camelCase 展示视图（turn 层起使用） */
export interface SourceChatSourceRefView {
  sourceId: string
  documentId: string
  documentVersion: string
}

export interface ResearchSourceChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  thinking: string
  citations: ResearchCitationDisplayItem[]
  usage: ResearchTokenUsage | null
  resolvedMode: string | null
  degradationReasons: string[]
  sourceRef: SourceChatSourceRefView | null
  status: ResearchSourceChatTurnStatus
  reconnectCount: number
  errorCode: string | null
  errorMessage: string | null
  /**
   * Issue #1013（D1-E-2）§2.7：user turn 的选段读投影（13 键；assistant
   * 恒 null）。损坏/版本不匹配 → `selectionContextInvalid`（显示占位，
   * 不猜内容）。
   */
  selectionContext?: WireSelectionProjection | null
  selectionContextInvalid?: boolean
  /** Issue #1013 §2.10：durable service message id（chat_anchor 稳定目标）。 */
  serverMessageId?: string | null
  /** PR-5b：投影自 controller 的行标记是否冷启动 external 查回（去重证据）。 */
  readonly external?: boolean
}

export interface UseResearchSourceChatResult {
  turns: ResearchSourceChatTurn[]
  isStreaming: boolean
  /**
   * Issue #243 §6.4：modelId 是 required——调用方必须传入调用时刻捕获的
   * confirmed 全局模型快照。本 hook 不在执行时读取执行偏好，重放（retry）
   * 也沿用同一快照，因此后续切换模型不会影响在途/重放 turn（不变量 4）。
   */
  send: (query: string, modelId: string) => void
  /** source-scoped 会话列表（首页 limit 20；不做游标翻页） */
  sessions: ResearchSourceChatSessionSummary[]
  /** 当前绑定会话；null = 新会话（尚未隐式创建） */
  activeSessionId: string | null
  /** 选择历史会话冷恢复；null = 回到新会话并清空本地消息 */
  selectSession: (sessionId: string | null) => void
  loadDetailError: string | null
  /** 最近一次终态失败的 query（供 UI 重放入口）；成功发送后清空 */
  retryableQuery: string | null
  retry: () => void
  /**
   * PR-5a（D2）：显式传入 `session` 时由该会话对话控制器提供
   * `research-session-v1` 协议；未传时为 `null`，legacy 行为完全不变。
   */
  readonly conversation?: ConversationController | null
}

/** PR-5a：Source 会话控制器接线参数（面板 PR-5b 注入；本 PR 不接线 UI）。 */
export interface UseResearchSourceChatSessionOptions {
  readonly runtime: SessionRuntime
  readonly ref: ResearchSessionRef
  readonly onReleaseHold?: (operationId: string) => void
  readonly onClearAfterSubmission?: (
    receipt: ResearchAcceptedReceipt,
    operationId: string,
  ) => void
  /**
   * Issue #1013（D1-E-2）§2.11：本轮显式选段（读取时刻真值；null = 无选段）。
   * 只在 headed source 提交流上使用；wire body 仍保持 `extra=forbid` 形状
   * （只多一个显式 `selection_context` 字段）。
   */
  readonly getSelectionContext?: () => WireSelectionContext | null
}

interface ActiveTurn {
  turnId: string
  query: string
  modelId: string
  /** 每 turn 生成一次；断线重连必须复用（新键 = 新 Generation 双扣） */
  idempotencyKey: string
  attempt: number
  reconnectCount: number
  lastEventId: number
  sessionId: string
  sse: ResearchSseState
  abort: (() => void) | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
}

/** 首条消息发送前预生成 session_id（Issue #182 恢复边界） */
export function generateSourceChatSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `sess_${crypto.randomUUID()}`
  }
  // 非 secure context 兜底：保持 sess_ 前缀与足够熵即可
  const fallback = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`
    .padEnd(32, '0')
    .slice(0, 32)
  return `sess_${fallback.slice(0, 8)}-${fallback.slice(8, 12)}-${fallback.slice(12, 16)}-${fallback.slice(16, 20)}-${fallback.slice(20, 32)}`
}

function randomTurnId(): string {
  return `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function httpErrorMessage(status: number, body: unknown): string {
  const detail = (body as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string' && detail) {
    return detail
  }
  // 结构化 detail：{"message": str, "resume_after": int|null}
  if (isRecord(detail)) {
    const message = detail.message
    if (typeof message === 'string' && message) {
      return message
    }
  }
  return `Research stream HTTP ${status}`
}

/**
 * 409 detail.resume_after：**SSE event_id 游标**（服务端缓冲最早可用事件的
 * event_id，非秒数）。仅「缓冲缺口且任务进行中」时为 int；并发 turn 冲突 /
 * 缓冲缺失时为 null。null/缺失/非法 → null（区分两类 409）。
 */
function extractResumeAfterCursor(body: unknown): number | null {
  const detail = (body as { detail?: unknown } | null)?.detail
  if (!isRecord(detail)) {
    return null
  }
  const raw = detail.resume_after
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    return raw
  }
  return null
}

function mapSourceRef(ref: ResearchSourceRef | null | undefined): SourceChatSourceRefView | null {
  if (!ref) return null
  return {
    sourceId: ref.source_id,
    documentId: ref.document_id,
    documentVersion: ref.document_version,
  }
}

/** 17 字段持久化 Citation 快照 → 轻量展示形态（与 SSE 形态共用渲染组件） */
function mapSnapshotCitation(citation: ResearchCitationSnapshot): ResearchCitationDisplayItem {
  return {
    citation_id: citation.citation_id,
    claim: citation.claim,
    doc_id: citation.doc_id,
    page_idx: citation.page_idx,
    confidence: citation.confidence,
  }
}

function emptyAssistantTurn(id: string): ResearchSourceChatTurn {
  return {
    id,
    role: 'assistant',
    content: '',
    thinking: '',
    citations: [],
    usage: null,
    resolvedMode: null,
    degradationReasons: [],
    sourceRef: null,
    status: 'streaming',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
  }
}

function makeUserTurn(turnId: string, content: string): ResearchSourceChatTurn {
  return {
    id: `user_${turnId}`,
    role: 'user',
    content,
    thinking: '',
    citations: [],
    usage: null,
    resolvedMode: null,
    degradationReasons: [],
    sourceRef: null,
    status: 'done',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
    serverMessageId: null,
  }
}

/**
 * Issue #1013（D1-E-2）§2.3/§2.11：按投影版本解析 source 消息的选段读投影。
 * 与全局 hook 同纪律：头已知且非 `d1e-message-v4` → fail-closed；头未知 →
 * 仅做 13 键严格解析；解析失败 → invalid（不展示任何摘录）。
 */
function parseSourceRowSelection(
  message: ResearchSourceChatMessage,
  projectionVersion: MessageProjectionVersion | null,
): { selection: WireSelectionProjection | null; invalid: boolean } {
  const hasSelectionKey = Object.prototype.hasOwnProperty.call(message, 'selection_context')
  if (projectionVersion === 'd1e' && !hasSelectionKey) {
    return { selection: null, invalid: true }
  }
  if (!hasSelectionKey) {
    return { selection: null, invalid: false }
  }
  if (projectionVersion !== null && projectionVersion !== 'd1e') {
    return { selection: null, invalid: true }
  }
  const parsed = parseMessageSelection(message, 'd1e')
  if (!parsed.ok) return { selection: null, invalid: true }
  return { selection: parsed.value, invalid: false }
}

/** 冷恢复：GET session detail 持久化消息 → 与 live turn 相同展示形态 */
function mapColdMessage(
  message: ResearchSourceChatMessage,
  projectionVersion: MessageProjectionVersion | null = null,
): ResearchSourceChatTurn {
  const rowSelection = parseSourceRowSelection(message, projectionVersion)
  return {
    id: message.message_id,
    role: message.role === 'user' ? 'user' : 'assistant',
    content: message.content ?? '',
    thinking: message.thinking ?? '',
    citations: (message.citations ?? []).map(mapSnapshotCitation),
    usage: message.usage ?? null,
    resolvedMode: message.resolved_mode ?? null,
    degradationReasons: message.degradation_reasons ?? [],
    sourceRef: mapSourceRef(message.source_ref),
    status: 'done',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
    serverMessageId: message.message_id,
    ...(message.role === 'user'
      ? {
          selectionContext: rowSelection.selection,
          ...(rowSelection.invalid ? { selectionContextInvalid: true } : {}),
        }
      : {}),
  }
}

/**
 * RDLens #892：durable detail 尾部窗口大小（恢复固定 50；后端 limit 上限 100）。
 */
const SOURCE_DETAIL_WINDOW_LIMIT = 50

/**
 * RDLens #892：按 `message_id` 合并源会话 durable 行（阅读顺序；首见保留）。
 *
 * 尾部窗口（desc）刷新不得抹掉已通过「更早一页」取回的历史行。
 *
 * 语义：已存在的 id **原位保留**（不重排）；新增 id 按 `incomingIsOlder`
 * 插到前面（更早的一页）或后面（更新的一批）。
 */
function mergeSourceTurns(
  current: readonly ResearchSourceChatTurn[],
  incoming: readonly ResearchSourceChatTurn[],
  incomingIsOlder: boolean,
): ResearchSourceChatTurn[] {
  const base = [...current]
  const baseIndex = new Map<string, number>()
  base.forEach((turn, index) => {
    if (!baseIndex.has(turn.id)) baseIndex.set(turn.id, index)
  })
  const added: ResearchSourceChatTurn[] = []
  const addedIndex = new Map<string, number>()
  for (const turn of incoming) {
    if (baseIndex.has(turn.id)) continue
    const addedExisting = addedIndex.get(turn.id)
    if (addedExisting !== undefined) continue
    addedIndex.set(turn.id, added.length)
    added.push(turn)
  }
  return incomingIsOlder ? [...added, ...base] : [...base, ...added]
}

/**
 * RDLens #892 审查 L-7：与全局 hook 同构的方向判定（source controller 恒为
 * desc，但保持写法一致更稳）。
 * - desc（尾部窗口）：`cursor=null` → 最新的一批；带游标 → 更早的一批。
 * - asc（前向读）：`cursor=null` → 最旧的一批；带游标 → 更新的一批。
 */
function sourceDetailIncomingIsOlder(
  order: 'asc' | 'desc',
  cursor: string | null | undefined,
): boolean {
  const hasCursor = cursor !== null && cursor !== undefined
  return order === 'desc' ? hasCursor : !hasCursor
}

export function useResearchSourceChat({
  projectId,
  sourceId,
  session,
}: {
  projectId: string
  sourceId: string
  /** PR-5a：显式会话控制器接线（省略 = legacy 行为完全不变） */
  session?: UseResearchSourceChatSessionOptions
}): UseResearchSourceChatResult {
  const [turns, setTurns] = useState<ResearchSourceChatTurn[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [loadDetailError, setLoadDetailError] = useState<string | null>(null)
  const [retryableQuery, setRetryableQuery] = useState<string | null>(null)
  const activeRef = useRef<ActiveTurn | null>(null)
  /** 跨轮次绑定的服务端 session（发送前预生成 / 冷恢复回填 / 回显采纳） */
  const sessionIdRef = useRef<string | null>(null)
  /** 终态失败 turn 的模型快照：重放沿用同一快照，不随后续切换漂移（不变量 4） */
  const retryModelRef = useRef<string | null>(null)
  /**
   * RDLens #892 审查 F1/M-1 + 口径修正：当前 turns 里 durable 行所属的会话。
   *
   * - **同会话**合并：现有 durable 行 + live 轮都保留，只按 `message_id` 去重
   *   （新读到的 durable 行到达时，不得把本会话正在流式的轮丢掉）。
   * - **跨会话**（sessionId 变了 / 切 source / `selectSession(null)`）：**整表
   *   替换**——旧会话的行（durable 与 live 一律）全部丢弃，只留新会话读到的行
   *   （新会话自己的 live 轮由其后的发送追加）。turns 是**按会话**的列表，
   *   上一会话的未完成 live 轮留在新会话列表里属于跨会话串行内容。
   */
  const durableSessionRef = useRef<string | null>(null)

  /**
   * 应用源会话 durable 行到 turns（按会话隔离）。
   *
   * 审查 R1：跨会话整表替换**只对新鲜详情读**（cursor=null）生效；分页读
   * （带游标的「更早一页」）永远只做 prepend、绝不整表替换——否则「加载更早」
   * 会把当前会话的内容整表替换成 controller 会话的行（分页读按定义属于
   * controller 自己的会话；controller 与当前展示会话不一致的过渡态里，
   * 这属于跨会话串行内容）。
   *
   * @param rows         服务端返回的消息行（阅读顺序）
   * @param sessionId    这些行所属的会话
   * @param incomingIsOlder 是否比已加载的行更早（更早的一批排在前面）
   * @param isPagedRead  是否为分页读（带游标）
   */
  const applySourceRows = useCallback((
    rows: readonly ResearchSourceChatMessage[],
    sessionId: string,
    incomingIsOlder: boolean,
    isPagedRead: boolean,
  ): void => {
    const restored = rows.map((row) =>
      mapColdMessage(row, messageProjectionVersionRef.current),
    )
    setTurns((prev) => {
      if (durableSessionRef.current !== sessionId) {
        if (isPagedRead) {
          // 分页读属于 controller 的会话，与当前展示会话不一致 → 既不替换也不
          // 并入（turns 是按会话的列表）。
          return prev
        }
        // 跨会话 → **整表替换**：旧会话的行（durable 与 live 一律）全部丢弃，
        // 只留新会话读到的行；空窗口同样执行替换（切到空会话 → 旧行清空）。
        durableSessionRef.current = sessionId
        return [...restored]
      }
      if (restored.length === 0) {
        // 同一会话的空窗口：不是「清空」信号（已加载的更早行必须保留）。
        return prev
      }
      return mergeSourceTurns(prev, restored, incomingIsOlder)
    })
  }, [])

  // PR-5a（D2）：会话控制器（显式 session 才创建；卸载只 detach，不取消服务端）。
  const [conversation, setConversation] = useState<ConversationController | null>(null)
  const sessionOptionsRef = useRef<UseResearchSourceChatSessionOptions | undefined>(session)
  sessionOptionsRef.current = session
  /** Issue #1013 §2.11：选段 getter（读取时刻真值；旧无头路径永不读取）。 */
  const selectionContextGetterRef = useRef<
    UseResearchSourceChatSessionOptions['getSelectionContext']
  >(session?.getSelectionContext)
  selectionContextGetterRef.current = session?.getSelectionContext
  /** Issue #1013 §2.3/§2.11：消息投影版本头（缺省 null = 不可得）。 */
  const messageProjectionVersionRef = useRef<MessageProjectionVersion | null>(null)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const conversationKey = session === undefined ? null : sessionKey(session.ref)

  // 认证代次变化时必须重新取得 controller（review-2 B1）。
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
    // 详情回填带会话/批次守卫：切换会话或认证刷新后，迟到的旧详情不得
    // 写入当前 hook 状态（review-4 #2）。
    let cancelled = false
    // #1731 3b/U1：与全局会话同构——同一 idempotencyKey 的重连/重试冻结
    // 出站 v6 版本字段，能力翻转只影响新键。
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
    // RDLens #892 审查 F6：详情请求单调序号（迟到旧响应整体丢弃）。
    let detailRequestSeq = 0
    let detailAppliedSeq = 0
    const transport: ConversationTransport = {
      openStream: (input) => {
        // source 新协议以路径 source_id 定位：不携带 global 的 source_scope/note_ids。
        // PR-7 P0-2：服务端 `SourceSessionSubmission` 是 `extra="forbid"`，
        // 顶层 `source_ids` 会 422 `extra_forbidden`；wire 只写 query/model_id
        // （Issue #1013 起可选多一个 `selection_context`，仍是显式允许字段）。
        const selectionContext = selectionContextGetterRef.current?.() ?? null
        // #1731 3b/U1：v6 与选段互斥（后端 v6 禁止 selection_context），
        // 带选段时抑制版本字段回退 legacy，并按 key 冻结该决定。
        const negotiatedVersions = negotiatedVersionsFor(
          input.idempotencyKey,
          selectionContext !== null,
        )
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
          request: {
            query: input.query,
            model_id: input.modelId,
            ...negotiatedVersions,
            ...(selectionContext === null
              ? {}
              : { selection_context: selectionContextToWire(selectionContext) }),
          },
          onEvent: input.onEvent,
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
            abort(reason === 'superseded' ? 'page_change' : reason)
          },
        }
      },
      getSubmission: ({ token }) => getChatSubmission(
        projectIdRef.current,
        { kind: ref.kind, sourceId: ref.sourceId },
        ref.sessionId,
        token,
      ),
      // #1500 P11：与全局会话同构的兑换 transport（源码侧暂无 UI 入口）。
      exchangeNoteContext: ({ sessionRef, body }) =>
        exchangeNoteContext(
          projectIdRef.current,
          noteContextExchangeInputFromBody(sessionRef, body),
        ),
      // RDLens #892：源会话 detail 与全局同构——支持尾部窗口（order=desc）与
      // 「更早一页」（后向游标）。此前的 `source_detail_pagination_unsupported`
      // 显式拒绝前提已不成立（后端 source 详情路由早已接受 cursor/limit）。
      loadDetail: ({ cursor, order, limit }) => {
        // RDLens #892 审查 F6：详情请求单调序号守卫——迟到的**旧**响应整体
        // 丢弃（不得乱序并入/替换 turns）。分页读（带游标）必须总是并入，
        // 重复行由 message_id 去重防住（与全局 hook 同构）。
        detailRequestSeq += 1
        const requestSeq = detailRequestSeq
        const isPagedRead = cursor !== null && cursor !== undefined
        const readOrder: 'asc' | 'desc' = order ?? 'desc'
        return getSourceChatSession(
          projectIdRef.current,
          String(ref.sourceId),
          ref.sessionId,
          {
            ...(cursor === null || cursor === undefined ? {} : { cursor }),
            order: readOrder,
            limit: limit ?? SOURCE_DETAIL_WINDOW_LIMIT,
            // Issue #1013 §2.3/§2.11：捕获消息投影版本头（选段读投影 fail-closed）。
            onResponseMeta: (headers) => {
              // RDLens #1151：跨域 iframe 下响应头可能不可读（未列入
              // Access-Control-Expose-Headers）——不可读 ≠ flag off 的 legacy
              // 15 键投影。
              messageProjectionVersionRef.current =
                observeMessageProjectionVersion(headers)
            },
          },
        ).then((detail) => {
          if (cancelled) return detail
          if (!isPagedRead) {
            if (requestSeq <= detailAppliedSeq) {
              // 迟到旧响应：整体丢弃。
              return detail
            }
            detailAppliedSeq = requestSeq
          }
          const rows = Array.isArray(detail?.messages)
            ? (detail.messages as ResearchSourceChatMessage[])
            : []
          // 审查 L-7：方向判定与全局 hook 同构（desc：带游标=更早的一批）。
          applySourceRows(
            rows,
            ref.sessionId,
            sourceDetailIncomingIsOlder(readOrder, cursor),
            isPagedRead,
          )
          return detail
        })
      },
      releaseHold: (operationId) => releaseHold?.(operationId),
      clearAfterSubmission: (receipt, operationId) => clearAfterSubmission?.(receipt, operationId),
    }
    const controller = options.runtime.conversation(ref, { transport })
    setConversation(controller)
    // 冷启动/返回：durable detail 回填完整消息（不据持久水位续接 SSE）。
    const snapshot = controller.getSnapshot()
    if (snapshot.turn !== null && snapshot.turn.identity.detached) {
      void controller.reattach()
    }
    // 详情回填带会话/批次守卫：切换会话或认证刷新后，迟到的旧详情不得
    // 写入当前 hook 状态（review-4 #2）。
    void controller.load().then((result) => {
      if (cancelled) return
      if (result.status !== 'ok') return
      if (activeRef.current !== null) return
      const rows = (result.value?.messages ?? []) as ResearchSourceChatMessage[]
      if (rows.length === 0) {
        // 当前会话成功返回空详情同样要写入空数组（切换到空会话时不得残留旧消息）。
        setTurns([])
        durableSessionRef.current = null
        return
      }
      // RDLens #892：合并而非整表替换（尾部窗口不得抹掉已加载的更早历史行）。
      applySourceRows(rows, ref.sessionId, false, false)
    })
    return () => {
      cancelled = true
      // 会话切换/卸载：清空当前会话消息，避免下一会话显示上一会话内容。
      setTurns([])
      durableSessionRef.current = null
      controller.detach()
      options.runtime.releaseConversation(ref, controller)
      setConversation((current) => (current === controller ? null : current))
    }
  }, [conversationKey, authEpoch, applySourceRows])

  const patchAssistant = useCallback((turnId: string, patch: Partial<ResearchSourceChatTurn>) => {
    setTurns((prev) => {
      const index = prev.findIndex((t) => t.id === turnId)
      if (index < 0) return prev
      const next = [...prev]
      next[index] = { ...next[index], ...patch }
      return next
    })
  }, [])

  const stopActive = useCallback(() => {
    const active = activeRef.current
    if (!active) return
    if (active.abort) active.abort()
    if (active.reconnectTimer) clearTimeout(active.reconnectTimer)
    activeRef.current = null
  }, [])

  // 切换 Source（含卸载）：中止旧流本地读取并清空会话引用；
  // 服务端旧 turn 不受影响（浏览器断开 ≠ 取消）
  useEffect(() => {
    stopActive()
    sessionIdRef.current = null
    setActiveSessionId(null)
    setLoadDetailError(null)
    setRetryableQuery(null)
    retryModelRef.current = null
    setTurns([])
    durableSessionRef.current = null
  }, [sourceId, stopActive])

  useEffect(() => stopActive, [stopActive])

  const sessionsQuery = useQuery({
    // Issue #182：research-source-chat 前缀，避免与上游 source-chat 缓存冲突
    queryKey: ['research-source-chat', 'sessions', projectId, sourceId],
    queryFn: () => listSourceChatSessions(projectId, sourceId, { limit: 20 }),
    enabled: Boolean(projectId && sourceId),
  })
  const sessions = useMemo(() => sessionsQuery.data?.items ?? [], [sessionsQuery.data])

  const runTurn = (active: ActiveTurn): void => {
    const { turnId } = active

    const finishError = (errorCode: string, errorMessage: string): void => {
      patchAssistant(turnId, {
        status: 'error',
        errorCode,
        errorMessage,
      })
      setRetryableQuery(active.query)
    }

    const scheduleReconnect = (opts?: { resumeFrom?: number }): void => {
      const current = activeRef.current
      if (!current || current.turnId !== turnId) return
      if (current.attempt >= SOURCE_CHAT_MAX_STREAM_ATTEMPTS) {
        finishError(
          'stream_lost',
          `Connection lost after ${SOURCE_CHAT_MAX_STREAM_ATTEMPTS} attempts`,
        )
        return
      }
      current.attempt += 1
      current.reconnectCount += 1
      if (opts?.resumeFrom !== undefined) {
        // 接受缺口：水位前跳到服务端缓冲最早可用事件的前一个
        // （Last-Event-ID = resume_after - 1；不回退已收到的本地进度）
        const watermark = Math.max(current.sse.lastEventId, opts.resumeFrom - 1)
        if (watermark > current.sse.lastEventId) {
          current.sse = {
            ...current.sse,
            lastEventId: watermark,
            pending: current.sse.pending.filter((e) => e.event_id > watermark),
          }
          current.lastEventId = watermark
        }
      }
      patchAssistant(turnId, {
        status: 'reconnecting',
        reconnectCount: current.reconnectCount,
      })
      const delay = SOURCE_CHAT_RECONNECT_BACKOFF_MS * 2 ** (current.attempt - 2)
      current.reconnectTimer = setTimeout(() => {
        if (activeRef.current?.turnId === turnId) {
          runTurn(current)
        }
      }, delay)
    }

    active.abort = openResearchChatStream({
      projectId,
      path: `/sources/${encodeURIComponent(sourceId)}/chat`,
      request: {
        query: active.query,
        session_id: active.sessionId,
        // #238：v1 契约显式透传执行偏好（不变量 2：后端不隐式补值）
        model_id: active.modelId,
      },
      idempotencyKey: active.idempotencyKey,
      lastEventId: active.lastEventId,
      onResponseMeta: (headers) => {
        // X-Chat-Session-Id 回显：仅存储 + 不匹配告警，不作行为依赖（Issue #182）
        const echoed = headers.get('x-chat-session-id')
        if (!echoed || echoed === active.sessionId) return
        console.warn(
          `[source-chat] X-Chat-Session-Id mismatch: sent ${active.sessionId}, server echoed ${echoed}`,
        )
        active.sessionId = echoed
        sessionIdRef.current = echoed
        setActiveSessionId(echoed)
      },
      onEvent: (event: ResearchSseEvent) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        const sse = applySseEvent(current.sse, event)
        current.sse = sse
        current.lastEventId = sse.lastEventId
        const patch: Partial<ResearchSourceChatTurn> = {
          content: sse.answer,
          thinking: sse.thinking,
          citations: sse.citations,
          usage: sse.usage,
          resolvedMode: sse.resolvedMode,
          degradationReasons: sse.degradationReasons,
          sourceRef: mapSourceRef(sse.sourceRef),
        }
        if (sse.terminal === 'done') {
          current.sessionId = sse.sessionId ?? current.sessionId
          sessionIdRef.current = current.sessionId
          setActiveSessionId(current.sessionId)
          patch.status = 'done'
          setRetryableQuery(null)
          retryModelRef.current = null
        } else if (sse.terminal === 'error') {
          patch.status = 'error'
          patch.errorCode = sse.errorCode
          patch.errorMessage = sse.errorMessage
          setRetryableQuery(active.query)
        } else {
          // 非终态事件（含重连恢复后的首个事件）回到 streaming
          patch.status = 'streaming'
        }
        patchAssistant(turnId, patch)
      },
      onHttpError: (status, body) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        if (status === 409) {
          const resumeFrom = extractResumeAfterCursor(body)
          if (resumeFrom !== null) {
            // 缓冲缺口且任务进行中：以 Last-Event-ID=resume_after-1 接受缺口续放
            // （resume_after 为事件游标；计入有限退避预算）
            scheduleReconnect({ resumeFrom })
            return
          }
          // 同 Source 同 session 活动 turn 冲突 / 缓冲缺失：终态报错，不盲重试
          finishError('conflict_busy', httpErrorMessage(status, body))
          return
        }
        if (status === 404 || status === 503) {
          // Gateway/Surreal/Admission 依赖不可用或来源不可达：fail-closed
          finishError('gateway_unavailable', httpErrorMessage(status, body))
          return
        }
        finishError('http_error', httpErrorMessage(status, body))
      },
      onNetworkError: (error) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        if (current.attempt >= SOURCE_CHAT_MAX_STREAM_ATTEMPTS) {
          finishError(
            'stream_lost',
            `Connection lost after ${SOURCE_CHAT_MAX_STREAM_ATTEMPTS} attempts: ${error.message}`,
          )
          return
        }
        scheduleReconnect()
      },
      /**
       * PR5（D-24，评审 MEDIUM-5）：传输层的两个新终止路径必须在本 hook 也有
       * 归属——否则超时/协议违反会让 Source Chat 永远停在 streaming（此前
       * 没有看门狗，问题被"永不超时"掩盖；接入看门狗后不接回调即为回归）。
       * timeout 是本模块既有有界重试允许的**唯一** abort 原因。
       */
      onIdleTimeout: (phase) => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        if (current.attempt >= SOURCE_CHAT_MAX_STREAM_ATTEMPTS) {
          finishError(
            'stream_lost',
            `No stream data within the ${phase} budget after ${SOURCE_CHAT_MAX_STREAM_ATTEMPTS} attempts`,
          )
          return
        }
        scheduleReconnect()
      },
      // 协议违反（非 event-stream）：重试只会拿到同样的响应 → 终态、不重连
      onProtocolError: (reason) => {
        finishError('stream_protocol_error', reason)
      },
      onEnd: () => {
        const current = activeRef.current
        if (!current || current.turnId !== turnId) return
        // 未收到终态的正常 EOF 同样进入有限指数退避重连（Issue #182 §9.5）
        if (!current.sse.terminal) {
          scheduleReconnect()
        }
        // 已收到 done/error 的正常 EOF：不重连
      },
    })
  }

  const startTurn = (
    trimmed: string,
    sessionId: string,
    turnId: string,
    modelId: string,
  ): void => {
    // #243 §6.4：modelId 由调用方传入（confirmed 全局模型快照），本 hook
    // 不再在执行时读取执行偏好——显示什么就执行什么，快照不随后续切换漂移。
    if (!modelId) {
      // fail-closed：无 confirmed 模型不发请求（后端不隐式补值，不变量 2）
      patchAssistant(turnId, {
        status: 'error',
        errorCode: 'model_required',
        errorMessage: 'Select a research model before sending',
      })
      return
    }
    const active: ActiveTurn = {
      turnId,
      query: trimmed,
      modelId,
      idempotencyKey: newIdempotencyKey(),
      attempt: 1,
      reconnectCount: 0,
      lastEventId: 0,
      sessionId,
      sse: createSseState(),
      abort: null,
      reconnectTimer: null,
    }
    activeRef.current = active
    runTurn(active)
  }

  const send = (query: string, modelId: string): void => {
    const trimmed = query.trim()
    if (!trimmed || !projectId || !sourceId) return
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
    setRetryableQuery(null)
    retryModelRef.current = null
    if (sessionIdRef.current === null) {
      sessionIdRef.current = generateSourceChatSessionId()
    }
    const sessionId = sessionIdRef.current
    setActiveSessionId(sessionId)

    const turnId = randomTurnId()
    setTurns((prev) => [...prev, makeUserTurn(turnId, trimmed), emptyAssistantTurn(turnId)])

    retryModelRef.current = modelId
    startTurn(trimmed, sessionId, turnId, modelId)
  }

  const selectSession = useCallback((sessionId: string | null): void => {
    stopActive()
    sessionIdRef.current = sessionId
    setActiveSessionId(sessionId)
    setRetryableQuery(null)
    retryModelRef.current = null
    setLoadDetailError(null)
    if (sessionId === null) {
      setTurns([])
      durableSessionRef.current = null
      return
    }
    void (async () => {
      try {
        // RDLens #892 审查 F1：读**尾部窗口**（order=desc + limit=50），不再读
        // 「第一页」（asc）：否则与 controller 的 desc 读并发覆盖，最终显示哪
        // 一页取决于响应先后（非确定）；>50 条会话还会永远看不到最新答案。
        const detail = await getSourceChatSession(projectId, sourceId, sessionId, {
          order: 'desc',
          limit: SOURCE_DETAIL_WINDOW_LIMIT,
        })
        if (sessionIdRef.current !== sessionId) return // 选择已切换，丢弃过期结果
        // 合并而非整表替换：同一会话已加载的更早行不得被尾部窗口抹掉。
        applySourceRows(detail.messages, sessionId, false, false)
      } catch (err) {
        if (sessionIdRef.current !== sessionId) return
        setLoadDetailError(err instanceof Error ? err.message : String(err))
      }
    })()
  }, [projectId, sourceId, stopActive, applySourceRows])

  const retry = (): void => {
    if (retryableQuery === null) return
    const modelId = retryModelRef.current
    if (modelId === null) return // 无快照可复用 → fail-closed，不重放
    send(retryableQuery, modelId)
  }

  const isStreaming = turns.some((t) => t.status === 'streaming' || t.status === 'reconnecting')

  return {
    turns,
    isStreaming,
    send,
    sessions,
    activeSessionId,
    selectSession,
    loadDetailError,
    retryableQuery,
    retry,
    conversation,
  }
}
