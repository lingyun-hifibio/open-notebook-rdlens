/**
 * #1482 PR4：思维导图节点会话（绑定行 + 首轮幂等 + 历史恢复 + SSE 复用）。
 *
 * 关键约束（后端契约 PR #1601）：
 * - 节点 editor 句柄只来自绑定 create 响应；全局 editor GET/PUT 对绑定行 404；
 * - 首轮 key 按节点持久化：失败只显示「重试」，不得自动重复发送，也不得换键；
 * - 后续轮若 409 `first_turn_not_started`（首轮 accepted 未 dispatch），必须
 *   复用同一首轮 key 先把首轮补发成功，再重试后续轮；
 * - 聊天流复用现有 headed session SSE 传输（`openResearchChatStream`），
 *   不新写 SSE，也不回退 legacy `/chat`。
 *
 * 轮次模型（审查 H2）：
 * - 一次提交只创建**一对** user/assistant turn，id 在提交生命周期内稳定；
 * - 首轮自动发送、首轮重试、409 补发都更新同一 assistant turn，不新增轮次；
 * - 追问在「首轮恢复成功」之后才入列，保证解释轮永远位于追问轮之前；
 * - 网络/空闲超时等不确定结果保留提交参数（含 draft/idempotency），可用
 *   「重试同一轮」复用原 key，不新增 user turn。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import {
  acknowledgeExternalEgressConsent,
  createChatSession,
  getResearchChatSession,
  openResearchChatStream,
} from '@/lib/research/api'
import type {
  ResearchGlobalChatCard,
  ResearchGlobalChatMessage,
  ResearchGlobalChatSessionDetail,
} from '@/lib/research/api'
import {
  clearNodeSession,
  extractMindMapErrorCode,
  isMindMapSessionId,
  newFirstTurnKey,
  newNodeSessionId,
  parseMindMapNodeCreateResponse,
  readNodeSession,
  saveNodeSession,
} from '@/lib/research/mind-map-node-session'
import type { MindMapFirstTurnState } from '@/lib/research/mind-map-node-session'
import { SESSION_DOMAIN, type ResearchSessionRef } from '@/lib/research/session-contract'
import type {
  ResearchMindMapDocument,
  ResearchMindMapNode,
  ResearchSseEvent,
  ResearchTokenUsage,
} from '@/lib/research/types'
import {
  normalizeCitation,
  type ResearchChatTurn,
} from './use-research-chat'

export type MindMapNodeSessionStatus = 'idle' | 'loading' | 'ready' | 'error' | 'invalid'

export interface MindMapNodeSessionController {
  status: MindMapNodeSessionStatus
  turns: ResearchChatTurn[]
  /** 失败/运行中的后台 Generation 卡（详情 `cards`）。 */
  cards: ResearchGlobalChatCard[]
  isStreaming: boolean
  sessionId: string | null
  firstTurnState: MindMapFirstTurnState | null
  /** create + 首页历史恢复是否完成（自动首轮只允许在 ready 之后）。 */
  initialRestore: 'idle' | 'loading' | 'ready'
  /** 服务端 rejected：只允许按原 key 显式重试，不得自动换 key。 */
  firstTurnRejected: boolean
  /** 服务端 unknown：只显示「确认中/按原 key 查回」，不自动重发。 */
  firstTurnUnknown: boolean
  /** 409 `mind_map_consent_required`：需要重新授权模型 + 资料范围。 */
  consentRequired: boolean
  /** 重新授权成功后服务端返回的 scope hash（指纹）。 */
  consentFingerprint: string | null
  /** 确认重新授权；成功后才重放被拦截的提交（取消则零派发）。 */
  confirmConsent: () => Promise<boolean>
  /** 取消重新授权：保留输入，丢弃被拦截的提交。 */
  cancelConsent: () => void
  /** 首轮失败/中断：显示「重试」，且不再自动发送。 */
  needsFirstTurnRetry: boolean
  /** 首轮 accepted 但服务端尚未 dispatch：正在用同一 key 补发。 */
  recoveringFirstTurn: boolean
  /** 最近一轮结果不确定（网络/空闲超时）：可用同一提交参数重试。 */
  retryableTurnId: string | null
  errorCode: string | null
  canSend: boolean
  /** 输入框追问；首轮未完成时先补发首轮（同一 key），成功后才入列追问。 */
  send: (query: string) => Promise<boolean>
  retryFirstTurn: () => Promise<boolean>
  /** 重试同一轮（复用原 draft/idempotency/首轮 key，不新增 user turn）。 */
  retryTurn: () => Promise<boolean>
  /** 重新执行 create + 历史恢复（错误态重试；绑定失效也可显式重开）。 */
  reload: () => void
}

interface NodeSessionContext {
  sessionId: string
  editorRevision: number
  editorIntentHash: string
  firstTurnState: MindMapFirstTurnState
  firstTurnKey: string | null
  firstTurnQuery: string | null
}

interface TurnPair {
  userId: string
  assistantId: string
}

interface Submission {
  kind: 'first' | 'followup'
  query: string
  firstTurnKey: string | null
  draftToken: string
  idempotencyKey: string
  editorRevision: number
  editorIntentHash: string
  userId: string
  assistantId: string
}

interface SubmitOutcome {
  ok: boolean
  status: number | null
  code: string | null
  /** 传输/协议失败但服务端可能已受理（不可据此自动重发）。 */
  uncertain: boolean
  /** 服务端显式 retryable；null 表示响应未声明。 */
  retryable: boolean | null
}

function extractErrorRetryable(body: unknown): boolean | null {
  if (body === null || typeof body !== 'object') return null
  const top = (body as { retryable?: unknown }).retryable
  if (typeof top === 'boolean') return top
  const detail = (body as { detail?: unknown }).detail
  if (detail !== null && typeof detail === 'object') {
    const nested = (detail as { retryable?: unknown }).retryable
    if (typeof nested === 'boolean') return nested
  }
  return null
}

/** 首轮确定性失败：换 key/重发都不会成功，必须终态，不得进入重试。 */
const NON_RETRYABLE_FIRST_TURN_CODES = new Set([
  'mind_map_first_turn_conflict',
  'mind_map_model_unavailable',
  'model_unavailable',
  'model_required',
])

function isDeterministicFirstTurnFailure(outcome: SubmitOutcome): boolean {
  if (outcome.uncertain || outcome.ok) return false
  if (outcome.code !== null && NON_RETRYABLE_FIRST_TURN_CODES.has(outcome.code)) return true
  // 服务端显式 retryable=false 的 409 一律终态；只有 retryable=true
  // 的 first_turn_not_started / session_context_changed 才允许恢复。
  return outcome.status === 409 && outcome.retryable === false
}

const INVALID_BINDING_CODES = new Set([
  'mind_map_binding_not_found',
  'mind_map_binding_incomplete',
  'mind_map_version_unavailable',
  'mind_map_scope_drift',
])

const CONSENT_CODES = new Set(['mind_map_consent_required'])

const isInvalidBinding = (status: number | null, code: string | null): boolean =>
  status === 404 ||
  status === 410 ||
  (code !== null && INVALID_BINDING_CODES.has(code))

const isConsentRequired = (code: string | null): boolean =>
  code !== null && CONSENT_CODES.has(code)

/** 详情分页上限，防止异常游标导致无界循环。 */
const MAX_HISTORY_PAGES = 20

function newTurn(role: 'user' | 'assistant', id: string, content: string): ResearchChatTurn {
  return {
    id,
    role,
    content,
    thinking: '',
    citations: [],
    usage: null,
    resolvedMode: null,
    status: 'streaming',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
    coverageJobId: null,
    scopeSnapshot: null,
    serverMessageId: null,
    generationId: null,
  }
}

function turnFromMessage(message: ResearchGlobalChatMessage): ResearchChatTurn {
  const citations = Array.isArray(message.citations)
    ? message.citations
        .filter((raw): raw is Record<string, unknown> => raw !== null && typeof raw === 'object')
        .map(normalizeCitation)
    : []
  return {
    ...newTurn(message.role, message.message_id, message.content ?? ''),
    thinking: typeof message.thinking === 'string' ? message.thinking : '',
    citations,
    usage: (message.usage ?? null) as ResearchTokenUsage | null,
    resolvedMode: message.resolved_mode ?? null,
    status: 'done',
    serverMessageId: message.message_id,
  }
}

function mergeCards(
  cards: readonly ResearchGlobalChatCard[],
  incoming: readonly ResearchGlobalChatCard[] | undefined,
): ResearchGlobalChatCard[] {
  const out = [...cards]
  for (const card of incoming ?? []) {
    const index = out.findIndex((item) => item.generation_id === card.generation_id)
    if (index === -1) out.push(card)
    else out[index] = card
  }
  return out
}

export function useMindMapNodeSession(input: {
  enabled: boolean
  projectId: string
  jobId: string | null
  node: ResearchMindMapNode | null
  document: ResearchMindMapDocument | null
  /** 冻结模型：优先工件模型，其次 UI confirmed 模型。 */
  modelId: string | null
  t: (key: string, options?: Record<string, unknown>) => string
}): MindMapNodeSessionController {
  const { enabled, projectId, jobId, node, document, modelId, t } = input
  const nodeId = node?.node_id ?? null
  const sessionKey = `${projectId}/${jobId ?? ''}/${nodeId ?? ''}`

  const [status, setStatus] = useState<MindMapNodeSessionStatus>('idle')
  const [turns, setTurns] = useState<ResearchChatTurn[]>([])
  const [cards, setCards] = useState<ResearchGlobalChatCard[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [firstTurnState, setFirstTurnState] = useState<MindMapFirstTurnState | null>(null)
  const [initialRestore, setInitialRestore] = useState<'idle' | 'loading' | 'ready'>('idle')
  const initialRestoreRef = useRef<'idle' | 'loading' | 'ready'>('idle')
  const [firstTurnRejected, setFirstTurnRejected] = useState(false)
  const [firstTurnUnknown, setFirstTurnUnknown] = useState(false)
  const [consentRequired, setConsentRequired] = useState(false)
  const [consentFingerprint, setConsentFingerprint] = useState<string | null>(null)
  const [needsFirstTurnRetry, setNeedsFirstTurnRetry] = useState(false)
  const [recoveringFirstTurn, setRecoveringFirstTurn] = useState(false)
  const [retryableTurnId, setRetryableTurnId] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  const ctxRef = useRef<NodeSessionContext | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)
  const streamingRef = useRef(false)
  const seqRef = useRef(0)
  const autoExplainSentRef = useRef<string | null>(null)
  /** 用户主动输入/发送过：恢复完成后不得再自动首轮。 */
  const userSentRef = useRef(false)
  /** 被 consent 409 拦截的提交：确认后原样重放，取消则丢弃。 */
  const consentPendingRef = useRef<Submission | null>(null)
  /** 自动重建按 project/job/node 作用域隔离：A 失败不得阻止 B 重建。 */
  const autoRebuildRef = useRef<{ scope: string; code: string } | null>(null)
  const terminalFirstTurnRef = useRef(false)
  /** 当前节点浏览的 attempt token：切节点后旧的 async 结果一律丢弃。 */
  const attemptTokenRef = useRef(0)
  const firstTurnPairRef = useRef<TurnPair | null>(null)
  const pendingRef = useRef<Submission | null>(null)
  const mountedRef = useRef(true)
  const configRef = useRef({ projectId, jobId, nodeId, modelId, t })
  configRef.current = { projectId, jobId, nodeId, modelId, t }

  const updateAssistant = useCallback(
    (turnId: string, patch: (turn: ResearchChatTurn) => ResearchChatTurn) => {
      if (!mountedRef.current) return
      setTurns((prev) => prev.map((turn) => (turn.id === turnId ? patch(turn) : turn)))
    },
    [],
  )

  const markInvalid = useCallback((code: string | null) => {
    if (!mountedRef.current) return
    setStatus('invalid')
    setErrorCode(code)
    setNeedsFirstTurnRetry(false)
    setRetryableTurnId(null)
  }, [])

  const markFailure = useCallback((code: string | null) => {
    if (!mountedRef.current) return
    setStatus((prev) => (prev === 'ready' ? prev : 'error'))
    setErrorCode(code)
  }, [])

  const markConsentRequired = useCallback(
    (code: string | null) => {
      if (!mountedRef.current) return
      setConsentRequired(true)
      markFailure(code)
    },
    [markFailure],
  )

  const markTerminalFirstTurnFailure = useCallback((code: string | null) => {
    if (!mountedRef.current) return
    terminalFirstTurnRef.current = true
    pendingRef.current = null
    setStatus('error')
    setErrorCode(code)
    setNeedsFirstTurnRetry(false)
    setRetryableTurnId(null)
  }, [])

  const explainQuery = useCallback((): string => {
    const title = node?.title ?? ''
    const base = configRef.current.t('research.mindMapWorkspace.nodeChat.explainPrompt')
    return title === '' ? base : `${base} ${title}`
  }, [node?.title])

  const appendPair = useCallback((query: string): TurnPair => {
    const seq = ++seqRef.current
    const pair: TurnPair = {
      userId: `node-user-${seq}`,
      assistantId: `node-assistant-${seq}`,
    }
    if (mountedRef.current) {
      setTurns((prev) => [
        ...prev,
        newTurn('user', pair.userId, query),
        newTurn('assistant', pair.assistantId, ''),
      ])
    }
    return pair
  }, [])

  /**
   * 首轮 pair 的稳定身份：已有自动发送/恢复创建的 pair 直接复用；历史里
   * 已有首轮消息时不重复入列（把恢复结果写回已有 assistant）。
   */
  const ensureFirstTurnPair = useCallback(
    (query: string): TurnPair | null => {
      const existing = firstTurnPairRef.current
      if (existing !== null) return existing
      if (turns.length > 0) {
        const lastAssistant = [...turns].reverse().find((turn) => turn.role === 'assistant')
        return lastAssistant === undefined
          ? null
          : { userId: 'history-user', assistantId: lastAssistant.id }
      }
      const pair = appendPair(query)
      firstTurnPairRef.current = pair
      return pair
    },
    [appendPair, turns],
  )

  const makeSubmission = useCallback(
    (args: {
      kind: 'first' | 'followup'
      query: string
      pair: TurnPair
      firstTurnKey: string | null
      editorRevision: number
      editorIntentHash: string
    }): Submission => ({
      kind: args.kind,
      query: args.query,
      firstTurnKey: args.firstTurnKey,
      draftToken: newFirstTurnKey(),
      idempotencyKey: newFirstTurnKey(),
      editorRevision: args.editorRevision,
      editorIntentHash: args.editorIntentHash,
      userId: args.pair.userId,
      assistantId: args.pair.assistantId,
    }),
    [],
  )

  /** 流式提交（首轮/后续轮共用）；返回受理结果。 */
  const runStream = useCallback(
    async (args: {
      ctx: NodeSessionContext
      submission: Submission
    }): Promise<SubmitOutcome> => {
      const { ctx, submission } = args
      const appConfig = configRef.current
      if (appConfig.projectId === '' || appConfig.modelId === null || appConfig.nodeId === null) {
        updateAssistant(submission.assistantId, (turn) => ({
          ...turn,
          status: 'error',
          errorCode: 'model_required',
          errorMessage: appConfig.t('research.mindMapWorkspace.nodeChat.modelMissing'),
        }))
        return { ok: false, status: null, code: 'model_required', uncertain: false, retryable: null }
      }
      const ref: ResearchSessionRef = {
        domain: SESSION_DOMAIN,
        kind: 'global',
        projectId: appConfig.projectId,
        sessionId: ctx.sessionId,
        sourceId: null,
      }
      return await new Promise<SubmitOutcome>((resolve) => {
        let settled = false
        let sawError = false
        const settle = (outcome: SubmitOutcome) => {
          if (settled) return
          settled = true
          resolve(outcome)
        }
        try {
          cancelRef.current = openResearchChatStream({
            protocol: 'research-session-v1',
            projectId: appConfig.projectId,
            kind: 'global',
            sessionRef: ref,
            request: {
              query: submission.query,
              model_id: appConfig.modelId ?? '',
              source_scope: { mode: 'selected', source_ids: [], single_source_id: null },
              ...(submission.firstTurnKey !== null
                ? { first_turn_idempotency_key: submission.firstTurnKey }
                : {}),
            },
            editorRevision: submission.editorRevision,
            draftToken: submission.draftToken,
            editorIntentHash: submission.editorIntentHash,
            contextLevel: 'focused',
            idempotencyKey: submission.idempotencyKey,
            mindMap: true,
            onEvent: (event: ResearchSseEvent) => {
              if (event.type === 'thinking') {
                updateAssistant(submission.assistantId, (turn) => ({
                  ...turn,
                  thinking: `${turn.thinking}${event.delta ?? ''}`,
                }))
                return
              }
              if (event.type === 'answer') {
                updateAssistant(submission.assistantId, (turn) => ({
                  ...turn,
                  content: `${turn.content}${event.delta ?? ''}`,
                }))
                return
              }
              if (event.type === 'citation') {
                const citations = (event.citations ?? [])
                  .filter((raw) => raw !== null && typeof raw === 'object')
                  .map((raw) => normalizeCitation(raw as unknown as Record<string, unknown>))
                updateAssistant(submission.assistantId, (turn) => ({
                  ...turn,
                  citations: [...turn.citations, ...citations],
                }))
                return
              }
              if (event.type === 'usage') {
                updateAssistant(submission.assistantId, (turn) => ({
                  ...turn,
                  usage: event.usage ?? turn.usage,
                  resolvedMode: event.resolved_mode ?? turn.resolvedMode,
                }))
                return
              }
              if (event.type === 'done') {
                updateAssistant(submission.assistantId, (turn) => ({
                  ...turn,
                  status: 'done',
                  ...(event.usage !== undefined ? { usage: event.usage } : {}),
                  ...(event.resolved_mode !== undefined
                    ? { resolvedMode: event.resolved_mode }
                    : {}),
                }))
                settle({ ok: true, status: 200, code: null, uncertain: false, retryable: null })
                return
              }
              if (event.type === 'error') {
                sawError = true
                const code = event.code ?? 'stream_error'
                updateAssistant(submission.assistantId, (turn) => ({
                  ...turn,
                  status: 'error',
                  errorCode: code,
                  errorMessage:
                    event.message ??
                    appConfig.t('research.mindMapWorkspace.nodeChat.sendFailed'),
                }))
                settle({
                  ok: false,
                  status: null,
                  code,
                  uncertain:
                    code !== 'first_turn_not_started' &&
                    code !== 'session_context_changed' &&
                    code !== 'model_required',
                  retryable: null,
                })
              }
            },
            onHttpError: (statusCode, body) => {
              const code = extractMindMapErrorCode(body)
              const retryable = extractErrorRetryable(body)
              updateAssistant(submission.assistantId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: code ?? `http_${statusCode}`,
                errorMessage:
                  retryable === true
                    ? appConfig.t('research.mindMapWorkspace.nodeChat.retryHint')
                    : appConfig.t('research.mindMapWorkspace.nodeChat.sendFailed'),
              }))
              settle({ ok: false, status: statusCode, code, uncertain: false, retryable })
            },
            onNetworkError: () => {
              updateAssistant(submission.assistantId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: 'network',
                errorMessage: appConfig.t('research.mindMapWorkspace.nodeChat.retrySameTurn'),
              }))
              settle({ ok: false, status: null, code: 'network', uncertain: true, retryable: null })
            },
            onProtocolError: () => {
              updateAssistant(submission.assistantId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: 'stream_protocol_error',
                errorMessage: appConfig.t('research.mindMapWorkspace.nodeChat.retrySameTurn'),
              }))
              settle({
                ok: false,
                status: null,
                code: 'stream_protocol_error',
                uncertain: true,
                retryable: null,
              })
            },
            onIdleTimeout: () => {
              updateAssistant(submission.assistantId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: 'stream_idle_timeout',
                errorMessage: appConfig.t('research.mindMapWorkspace.nodeChat.retrySameTurn'),
              }))
              settle({
                ok: false,
                status: null,
                code: 'stream_idle_timeout',
                uncertain: true,
                retryable: null,
              })
            },
            onEnd: () => {
              if (sawError || settled) return
              updateAssistant(submission.assistantId, (turn) =>
                turn.status === 'error' ? turn : { ...turn, status: 'done' },
              )
              settle({ ok: true, status: 200, code: null, uncertain: false, retryable: null })
            },
          })
        } catch {
          // 传输层同步失败（配置/网关缺失）：不得把 isStreaming 永久挂住。
          updateAssistant(submission.assistantId, (turn) => ({
            ...turn,
            status: 'error',
            errorCode: 'stream_start_failed',
            errorMessage: appConfig.t('research.mindMapWorkspace.nodeChat.sendFailed'),
          }))
          settle({
            ok: false,
            status: null,
            code: 'stream_start_failed',
            uncertain: false,
            retryable: null,
          })
        }
      })
    },
    [updateAssistant],
  )

  const resetAssistant = useCallback(
    (assistantId: string) => {
      updateAssistant(assistantId, (turn) => ({
        ...turn,
        status: 'streaming',
        content: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        errorCode: null,
        errorMessage: null,
        serverMessageId: null,
      }))
    },
    [updateAssistant],
  )

  const refreshHandle = useCallback(async (): Promise<boolean> => {
    const ctx = ctxRef.current
    const appConfig = configRef.current
    if (ctx === null || appConfig.jobId === null || appConfig.nodeId === null) return false
    try {
      const raw = await createChatSession(appConfig.projectId, {
        kind: 'global',
        sessionId: ctx.sessionId,
        mindMap: { jobId: appConfig.jobId, nodeId: appConfig.nodeId },
      })
      const parsed = parseMindMapNodeCreateResponse(raw, {
        jobId: appConfig.jobId,
        nodeId: appConfig.nodeId,
      })
      if (!parsed.ok) {
        markFailure(`invalid_response:${parsed.reason}`)
        return false
      }
      ctx.editorRevision = parsed.value.editorRevision
      ctx.editorIntentHash = parsed.value.editorIntentHash ?? ''
      return true
    } catch (error) {
      const code = extractMindMapErrorCode(
        (error as { response?: { data?: unknown } }).response?.data,
      )
      if (isInvalidBinding(null, code)) {
        markInvalid(code)
      } else if (isConsentRequired(code)) {
        markConsentRequired(code)
      } else {
        markFailure(code)
      }
      return false
    }
  }, [markConsentRequired, markFailure, markInvalid])

  const finalizeSuccess = useCallback(
    (submission: Submission) => {
      const ctx = ctxRef.current
      if (pendingRef.current === submission) pendingRef.current = null
      if (mountedRef.current) {
        setRetryableTurnId(null)
        setErrorCode(null)
      }
      if (submission.kind !== 'first' || ctx === null) return
      ctx.firstTurnState = 'accepted'
      ctx.firstTurnKey = submission.firstTurnKey
      ctx.firstTurnQuery = submission.query
      if (!mountedRef.current) return
      setFirstTurnState('accepted')
      setNeedsFirstTurnRetry(false)
      const appConfig = configRef.current
      if (appConfig.projectId !== '' && appConfig.jobId !== null && appConfig.nodeId !== null) {
        saveNodeSession(appConfig.projectId, appConfig.jobId, appConfig.nodeId, {
          sessionId: ctx.sessionId,
          firstTurnAttempted: true,
          ...(submission.firstTurnKey !== null
            ? { firstTurnKey: submission.firstTurnKey }
            : {}),
          firstTurnQuery: submission.query,
        })
      }
    },
    [],
  )

  const finalizeFailure = useCallback(
    (submission: Submission, outcome: SubmitOutcome) => {
      if (!mountedRef.current) return
      if (isInvalidBinding(outcome.status, outcome.code)) {
        pendingRef.current = null
        setRetryableTurnId(null)
        const appConfig = configRef.current
        if (appConfig.jobId !== null && appConfig.nodeId !== null) {
          clearNodeSession(appConfig.projectId, appConfig.jobId, appConfig.nodeId)
        }
        markInvalid(outcome.code)
        return
      }
      if (isConsentRequired(outcome.code)) {
        // 权限/同意问题不是绑定失效：保留原提交（含 idempotency/首轮 key），
        // 由 UI 弹「模型 + 资料范围」重新授权；确认后原样重放，取消零派发。
        pendingRef.current = null
        consentPendingRef.current = submission
        setRetryableTurnId(null)
        setNeedsFirstTurnRetry(false)
        markConsentRequired(outcome.code)
        return
      }
      if (submission.kind === 'first') {
        if (isDeterministicFirstTurnFailure(outcome)) {
          // 双标签页/丢 key 后服务端已受理另一 key：换 key 重发仍 409。
          // 终态错误，不显示重试、不再 POST（H1 回归修复）。
          markTerminalFirstTurnFailure(outcome.code)
          return
        }
        setNeedsFirstTurnRetry(true)
        setErrorCode(outcome.code)
        pendingRef.current = outcome.uncertain ? submission : null
        return
      }
      if (outcome.uncertain) {
        // H3：保留同一提交参数（draft/idempotency/editor revision），
        // 「重试同一轮」只重开流，不新增 user turn、不换 key。
        pendingRef.current = submission
        setRetryableTurnId(submission.assistantId)
        setErrorCode(outcome.code)
        return
      }
      pendingRef.current = null
      setRetryableTurnId(null)
      setErrorCode(outcome.code)
    },
    [markConsentRequired, markInvalid, markTerminalFirstTurnFailure],
  )

  /**
   * 执行一条提交。所有重试（409 / session_context_changed）都复用同一
   * submission 与同一 assistant turn；只有 depth 增加，不新增轮次。
   */
  const executeSubmission = useCallback(
    async (submission: Submission, attempt: number, depth = 0): Promise<boolean> => {
      if (!mountedRef.current || attempt !== attemptTokenRef.current) return false
      const ctx = ctxRef.current
      if (ctx === null || streamingRef.current) return false
      streamingRef.current = true
      setIsStreaming(true)
      resetAssistant(submission.assistantId)
      if (mountedRef.current) setRetryableTurnId(null)

      let outcome = await runStream({ ctx, submission })
      if (attempt !== attemptTokenRef.current) return false

      if (
        submission.kind === 'first' &&
        outcome.code === 'first_turn_not_started' &&
        depth < 1
      ) {
        if (mountedRef.current) setRecoveringFirstTurn(true)
        resetAssistant(submission.assistantId)
        outcome = await runStream({ ctx, submission })
        if (attempt !== attemptTokenRef.current) return false
        if (mountedRef.current) setRecoveringFirstTurn(false)
      }

      if (
        submission.kind === 'followup' &&
        (outcome.code === 'first_turn_not_started' ||
          outcome.code === 'session_context_changed') &&
        depth < 2
      ) {
        // 后续轮要求首轮已受理：先静默补发首轮（同一 key），再重开原追问。
        // 静默：恢复结果写回一个不在 turns 里的 id，不回显重复解释轮。
        if (outcome.code === 'session_context_changed') {
          const refreshed = await refreshHandle()
          if (!refreshed) {
            if (attempt !== attemptTokenRef.current) return false
            streamingRef.current = false
            if (mountedRef.current) setIsStreaming(false)
            finalizeFailure(submission, {
              ok: false,
              status: null,
              code: outcome.code,
              uncertain: false,
              retryable: null,
            })
            return false
          }
          if (attempt !== attemptTokenRef.current) return false
        } else {
          const key = ctx.firstTurnKey
          if (key === null) {
            streamingRef.current = false
            if (mountedRef.current) setIsStreaming(false)
            finalizeFailure(submission, outcome)
            return false
          }
          const recovery: Submission = {
            ...submission,
            kind: 'first',
            query: ctx.firstTurnQuery ?? explainQuery(),
            firstTurnKey: key,
          }
          recovery.assistantId = `node-recovery-${++seqRef.current}`
          if (mountedRef.current) setRecoveringFirstTurn(true)
          const recovered = await runStream({ ctx, submission: recovery })
          if (attempt !== attemptTokenRef.current) return false
          if (mountedRef.current) setRecoveringFirstTurn(false)
          if (!recovered.ok) {
            // H2：静默恢复失败必须收尾原追问的 assistant，不能留下永久 streaming。
            updateAssistant(submission.assistantId, (turn) => ({
              ...turn,
              status: 'error',
              errorCode: recovered.code ?? 'first_turn_recovery_failed',
              errorMessage: turn.errorMessage,
            }))
            streamingRef.current = false
            if (mountedRef.current) setIsStreaming(false)
            finalizeFailure(recovery, recovered)
            return false
          }
          ctx.firstTurnState = 'accepted'
          if (mountedRef.current) {
            setFirstTurnState('accepted')
            setNeedsFirstTurnRetry(false)
          }
        }
        resetAssistant(submission.assistantId)
        outcome = await runStream({ ctx, submission })
        if (attempt !== attemptTokenRef.current) return false
      }

      // 切节点/重开节点后，旧 attempt 不得改写新浏览的 streaming 状态。
      if (attempt !== attemptTokenRef.current) return false
      streamingRef.current = false
      if (mountedRef.current) setIsStreaming(false)
      if (!mountedRef.current) return false

      if (outcome.ok) {
        finalizeSuccess(submission)
        return true
      }
      finalizeFailure(submission, outcome)
      return false
    },
    [
      explainQuery,
      finalizeFailure,
      finalizeSuccess,
      refreshHandle,
      resetAssistant,
      runStream,
      updateAssistant,
    ],
  )

  /** 打开节点：create（取节点 editor 句柄）→ 全部历史 → 决定首轮自动发送。 */
  useEffect(() => {
    mountedRef.current = true
    const attempt = ++attemptTokenRef.current
    if (!enabled || projectId === '' || jobId === null || nodeId === null) {
      setStatus('idle')
      return
    }
    cancelRef.current?.()
    cancelRef.current = null
    streamingRef.current = false
    setIsStreaming(false)
    setTurns([])
    setCards([])
    setErrorCode(null)
    setNeedsFirstTurnRetry(false)
    setRecoveringFirstTurn(false)
    setRetryableTurnId(null)
    setFirstTurnState(null)
    setFirstTurnRejected(false)
    setFirstTurnUnknown(false)
    setConsentRequired(false)
    setConsentFingerprint(null)
    initialRestoreRef.current = 'loading'
    setInitialRestore('loading')
    setSessionId(null)
    terminalFirstTurnRef.current = false
    setStatus('loading')
    ctxRef.current = null
    firstTurnPairRef.current = null
    pendingRef.current = null
    consentPendingRef.current = null
    autoExplainSentRef.current = null
    userSentRef.current = false

    let cancelled = false
    const isActive = () =>
      mountedRef.current && !cancelled && attempt === attemptTokenRef.current

    const run = async () => {
      const stored = readNodeSession(projectId, jobId, nodeId)
      const nextSessionId =
        stored !== null && isMindMapSessionId(stored.sessionId)
          ? stored.sessionId
          : newNodeSessionId()
      if (stored === null) {
        saveNodeSession(projectId, jobId, nodeId, { sessionId: nextSessionId })
      }
      if (!isActive()) return
      setSessionId(nextSessionId)

      let createdRaw: unknown
      try {
        createdRaw = await createChatSession(projectId, {
          kind: 'global',
          sessionId: nextSessionId,
          mindMap: { jobId, nodeId },
        })
      } catch (error) {
        if (!isActive()) return
        const code = extractMindMapErrorCode(
          (error as { response?: { data?: unknown } }).response?.data,
        )
        const statusCode = (error as { response?: { status?: number } }).response?.status ?? null
        if (isConsentRequired(code)) {
          markConsentRequired(code)
          return
        }
        if (isInvalidBinding(statusCode, code)) {
          clearNodeSession(projectId, jobId, nodeId)
          // H4：404/410/deleted binding 只自动重建一次；再次失败即终态。
          if (autoRebuildRef.current?.scope !== sessionKey) {
            autoRebuildRef.current = { scope: sessionKey, code: code ?? 'invalid' }
            setReloadToken((token) => token + 1)
            return
          }
          markInvalid(code)
          return
        }
        markFailure(code)
        return
      }
      const parsed = parseMindMapNodeCreateResponse(createdRaw, { jobId, nodeId })
      if (!isActive()) return
      if (!parsed.ok) {
        markFailure(`invalid_response:${parsed.reason}`)
        return
      }
      // 响应是节点唯一 editor 句柄来源：以服务端 session_id 为准。
      setSessionId(parsed.value.sessionId)
      // H1：按 next_cursor 拉全历史；每页消息按阅读顺序，早页 prepend。
      let detail: ResearchGlobalChatSessionDetail | null = null
      let history: ResearchGlobalChatMessage[] = []
      let historyCards: ResearchGlobalChatCard[] = []
      let cursor: string | null | undefined
      try {
        let page = 0
        do {
          const pageDetail: ResearchGlobalChatSessionDetail = await getResearchChatSession(
            projectId,
            parsed.value.sessionId,
            {
              sessionContract: true,
              mindMap: true,
              order: 'desc',
              limit: 50,
              ...(cursor !== null && cursor !== undefined ? { cursor } : {}),
            },
          )
          if (!isActive()) return
          if (detail === null) detail = pageDetail
          const rows = pageDetail.messages ?? []
          const seen = new Set(history.map((row) => row.message_id))
          history = [...rows.filter((row) => !seen.has(row.message_id)), ...history]
          historyCards = mergeCards(historyCards, pageDetail.cards)
          cursor = pageDetail.next_cursor
          page += 1
        } while (cursor !== null && cursor !== undefined && page < MAX_HISTORY_PAGES)
      } catch (error) {
        if (!isActive()) return
        const code = extractMindMapErrorCode(
          (error as { response?: { data?: unknown } }).response?.data,
        )
        const statusCode = (error as { response?: { status?: number } }).response?.status ?? null
        if (isConsentRequired(code)) {
          markConsentRequired(code)
          return
        }
        if (isInvalidBinding(statusCode, code)) {
          clearNodeSession(projectId, jobId, nodeId)
          if (autoRebuildRef.current?.scope !== sessionKey) {
            autoRebuildRef.current = { scope: sessionKey, code: code ?? 'invalid' }
            setReloadToken((token) => token + 1)
            return
          }
          markInvalid(code)
          return
        }
        markFailure(code)
        return
      }
      if (detail === null || !isActive()) return
      // create + 首页历史都成功，才允许下一次独立的自动重建。
      autoRebuildRef.current = null

      const detailState =
        detail.first_turn_state === 'accepted' ||
        detail.first_turn_state === 'not_started' ||
        detail.first_turn_state === 'rejected' ||
        detail.first_turn_state === 'unknown'
          ? detail.first_turn_state
          : null
      const state: MindMapFirstTurnState = detailState ?? parsed.value.binding.firstTurnState
      const serverKey =
        typeof detail.first_turn_idempotency_key === 'string' &&
        detail.first_turn_idempotency_key.length > 0
          ? detail.first_turn_idempotency_key
          : parsed.value.binding.firstTurnIdempotencyKey

      // H4 Medium：服务端首轮 key 与本地 query 必须成对。key 不一致时
      // 服务端 key 优先，本地 query 作废（否则会用错 pair 反复 409）。
      const storedKey = stored?.firstTurnKey ?? null
      const serverKeyChanged = serverKey !== null && storedKey !== null && serverKey !== storedKey
      if (serverKeyChanged) {
        clearNodeSession(projectId, jobId, nodeId)
      }
      const firstTurnKey = serverKey ?? (serverKeyChanged ? null : storedKey)
      const storedQuery =
        stored?.firstTurnQuery !== undefined && stored?.firstTurnQuery.length > 0
          ? stored.firstTurnQuery
          : null
      const firstTurnQuery =
        firstTurnKey !== null && storedKey === firstTurnKey ? storedQuery : null
      const attempted = stored?.firstTurnAttempted === true

      ctxRef.current = {
        sessionId: parsed.value.sessionId,
        editorRevision:
          typeof detail.editor_revision === 'number'
            ? detail.editor_revision
            : parsed.value.editorRevision,
        editorIntentHash:
          typeof detail.editor_intent_hash === 'string'
            ? detail.editor_intent_hash
            : (parsed.value.editorIntentHash ?? ''),
        firstTurnState: state,
        firstTurnKey,
        firstTurnQuery,
      }
      setFirstTurnState(state)
      setFirstTurnRejected(state === 'rejected')
      setFirstTurnUnknown(state === 'unknown')
      setTurns(history.map(turnFromMessage))
      setCards(historyCards)
      setStatus('ready')
      initialRestoreRef.current = 'ready'
      setInitialRestore('ready')
      if (firstTurnKey !== null) {
        saveNodeSession(projectId, jobId, nodeId, {
          sessionId: parsed.value.sessionId,
          ...(attempted ? { firstTurnAttempted: true } : {}),
          firstTurnKey,
          ...(firstTurnQuery !== null ? { firstTurnQuery } : {}),
        })
      }

      const hasTurns = history.length > 0
      if (state === 'rejected') {
        // 服务端已拒绝首轮：只允许按原 key 显式重试；localStorage 丢失时
        // 不得生成新 key（否则会被服务端判成双标签页冲突）。
        setNeedsFirstTurnRetry(firstTurnKey !== null)
        setErrorCode('first_turn_rejected')
        return
      }
      if (state === 'unknown') {
        // 结果不确定：只提示确认/按原 key 查回，绝不自动重发。
        setNeedsFirstTurnRetry(false)
        setErrorCode('first_turn_unknown')
        return
      }
      if (state === 'accepted') {
        if (hasTurns) return
        // accepted 但尚无持久消息：视为 dispatch 未完成，用**同一 key**
        // 幂等补发（禁止换 key，也禁止重复自动发送）。
        if (firstTurnKey === null) {
          setNeedsFirstTurnRetry(true)
          setErrorCode('first_turn_incomplete')
          return
        }
        const query = firstTurnQuery ?? explainQuery()
        const pair = ensureFirstTurnPair(query)
        if (pair === null) return
        const submission = makeSubmission({
          kind: 'first',
          query,
          pair,
          firstTurnKey,
          editorRevision: ctxRef.current.editorRevision,
          editorIntentHash: ctxRef.current.editorIntentHash,
        })
        pendingRef.current = submission
        setRecoveringFirstTurn(true)
        const recovered = await executeSubmission(submission, attempt)
        if (!isActive()) return
        setRecoveringFirstTurn(false)
        if (!recovered && !terminalFirstTurnRef.current) setNeedsFirstTurnRetry(true)
        return
      }

      if (hasTurns) return

      // 首轮 not_started 且从未尝试：自动说明一次；已尝试过则只显示「重试」，
      // 绝不重复自动发送。模型未确认时也不自动发送。
      if (attempted) {
        setNeedsFirstTurnRetry(true)
        setErrorCode('first_turn_incomplete')
        return
      }
      if (modelId === null) return
      // P1-3：只有服务端明确 not_started 才自动首轮；rejected/unknown 一律
      // 等用户显式按键，且必须沿用服务端原 key。
      if (parsed.value.binding.firstTurnState !== 'not_started') return

      const marker = `${sessionKey}:${parsed.value.sessionId}`
      if (
        initialRestoreRef.current !== 'ready' ||
        autoExplainSentRef.current === marker ||
        userSentRef.current
      ) {
        return
      }
      autoExplainSentRef.current = marker
      const query = firstTurnQuery ?? explainQuery()
      const key = firstTurnKey ?? newFirstTurnKey()
      saveNodeSession(projectId, jobId, nodeId, {
        sessionId: parsed.value.sessionId,
        firstTurnAttempted: true,
        firstTurnKey: key,
        firstTurnQuery: query,
      })
      ctxRef.current = { ...ctxRef.current, firstTurnKey: key, firstTurnQuery: query }
      const pair = ensureFirstTurnPair(query)
      if (pair === null) return
      const submission = makeSubmission({
        kind: 'first',
        query,
        pair,
        firstTurnKey: key,
        editorRevision: ctxRef.current.editorRevision,
        editorIntentHash: ctxRef.current.editorIntentHash,
      })
      pendingRef.current = submission
      const ok = await executeSubmission(submission, attempt)
      if (!isActive()) return
      if (!ok && !terminalFirstTurnRef.current) setNeedsFirstTurnRetry(true)
    }

    void run()
    return () => {
      cancelled = true
      cancelRef.current?.()
      cancelRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    projectId,
    jobId,
    nodeId,
    sessionKey,
    modelId,
    reloadToken,
    // 轮次/提交辅助只读 ref，不参与 effect 生命周期。
  ])

  const send = useCallback(
    async (query: string): Promise<boolean> => {
      const trimmed = query.trim()
      const ctx = ctxRef.current
      if (trimmed === '' || ctx === null || streamingRef.current) return false
      if (status !== 'ready') return false
      userSentRef.current = true
      const attempt = attemptTokenRef.current

      // 首轮还未受理：先用**同一 key** 补发首轮原文（不能把追问当首轮，
      // 也不能换 key）；恢复成功后才把本轮追问入列，保证解释轮在前。
      if (ctx.firstTurnState !== 'accepted') {
        // rejected/unknown 必须使用服务端已知的原 key；无 key 时不得新造
        // key 重发（unknown 尤其可能已被受理，换 key 会重复派发）。
        if (
          (ctx.firstTurnState === 'rejected' || ctx.firstTurnState === 'unknown') &&
          ctx.firstTurnKey === null
        ) {
          return false
        }
        if (ctx.firstTurnState === 'unknown') return false
        const key = ctx.firstTurnKey ?? newFirstTurnKey()
        const firstQuery = ctx.firstTurnQuery ?? explainQuery()
        ctx.firstTurnKey = key
        ctx.firstTurnQuery = firstQuery
        if (jobId !== null && nodeId !== null) {
          saveNodeSession(projectId, jobId, nodeId, {
            sessionId: ctx.sessionId,
            firstTurnAttempted: true,
            firstTurnKey: key,
            firstTurnQuery: firstQuery,
          })
        }
        const pair = ensureFirstTurnPair(firstQuery)
        if (pair === null) return false
        const recovery = makeSubmission({
          kind: 'first',
          query: firstQuery,
          pair,
          firstTurnKey: key,
          editorRevision: ctx.editorRevision,
          editorIntentHash: ctx.editorIntentHash,
        })
        pendingRef.current = recovery
        const recovered = await executeSubmission(recovery, attempt)
        if (!recovered) {
          if (mountedRef.current) setNeedsFirstTurnRetry(true)
          return false
        }
        if (!mountedRef.current || attempt !== attemptTokenRef.current) return false
      }

      const current = ctxRef.current
      if (current === null) return false
      if (mountedRef.current) setRetryableTurnId(null)
      const pair = appendPair(trimmed)
      const submission = makeSubmission({
        kind: 'followup',
        query: trimmed,
        pair,
        firstTurnKey: null,
        editorRevision: current.editorRevision,
        editorIntentHash: current.editorIntentHash,
      })
      pendingRef.current = submission
      return await executeSubmission(submission, attempt)
    },
    [
      appendPair,
      ensureFirstTurnPair,
      executeSubmission,
      explainQuery,
      jobId,
      makeSubmission,
      nodeId,
      projectId,
      status,
    ],
  )

  const retryFirstTurn = useCallback(async (): Promise<boolean> => {
    if (terminalFirstTurnRef.current) return false
    const ctx = ctxRef.current
    if (ctx === null || streamingRef.current) return false
    const attempt = attemptTokenRef.current
    const appConfig = configRef.current
    const stored =
      appConfig.jobId !== null && appConfig.nodeId !== null
        ? readNodeSession(appConfig.projectId, appConfig.jobId, appConfig.nodeId)
        : null
    const existingKey = ctx.firstTurnKey ?? stored?.firstTurnKey ?? null
    if (ctx.firstTurnState === 'rejected' || ctx.firstTurnState === 'unknown') {
      // rejected/unknown 只能按服务端已知的原 key 重试；缺 key 时宁可
      // 不派发，也不能生成新 key（会变成双标签页冲突/重复首轮）。
      if (existingKey === null) return false
    }
    const key =
      existingKey ?? (ctx.firstTurnState === 'not_started' ? newFirstTurnKey() : null)
    if (key === null) return false
    const storedQuery =
      stored?.firstTurnKey === key && stored.firstTurnQuery !== undefined
        ? stored.firstTurnQuery
        : null
    const query = ctx.firstTurnQuery ?? storedQuery ?? explainQuery()
    ctx.firstTurnKey = key
    ctx.firstTurnQuery = query
    if (appConfig.jobId !== null && appConfig.nodeId !== null) {
      saveNodeSession(appConfig.projectId, appConfig.jobId, appConfig.nodeId, {
        sessionId: ctx.sessionId,
        firstTurnAttempted: true,
        firstTurnKey: key,
        firstTurnQuery: query,
      })
    }
    // 同一 assistant turn：自动发送失败后重试不得新增轮次（H2）。
    const pair = ensureFirstTurnPair(query)
    if (pair === null) return false
    const prior = pendingRef.current
    const submission =
      prior !== null && prior.kind === 'first' && prior.assistantId === pair.assistantId
        ? prior
        : makeSubmission({
            kind: 'first',
            query,
            pair,
            firstTurnKey: key,
            editorRevision: ctx.editorRevision,
            editorIntentHash: ctx.editorIntentHash,
          })
    pendingRef.current = submission
    const ok = await executeSubmission(submission, attempt)
    if (mountedRef.current && !terminalFirstTurnRef.current) setNeedsFirstTurnRetry(!ok)
    return ok
  }, [ensureFirstTurnPair, executeSubmission, explainQuery, makeSubmission])

  const retryTurn = useCallback(async (): Promise<boolean> => {
    const submission = pendingRef.current
    if (submission === null || submission.kind !== 'followup' || streamingRef.current) {
      return false
    }
    return await executeSubmission(submission, attemptTokenRef.current)
  }, [executeSubmission])

  const confirmConsent = useCallback(async (): Promise<boolean> => {
    if (!mountedRef.current) return false
    const appConfig = configRef.current
    const attempt = attemptTokenRef.current
    let fingerprint: string | null = null
    try {
      const response = await acknowledgeExternalEgressConsent(appConfig.projectId)
      // 确认后以服务端返回的 scope hash 为准重算指纹（不是本地猜测）。
      fingerprint = response.consent?.scope_hash ?? response.required_scope?.scope_hash ?? null
    } catch {
      if (mountedRef.current) markFailure('consent_ack_failed')
      return false
    }
    if (!mountedRef.current || attempt !== attemptTokenRef.current) return false
    setConsentFingerprint(fingerprint)
    setConsentRequired(false)
    setErrorCode(null)
    const submission = consentPendingRef.current
    consentPendingRef.current = null
    if (submission !== null) {
      pendingRef.current = submission
      return await executeSubmission(submission, attempt)
    }
    // consent 发生在 create/历史恢复阶段：确认后重新执行 create + 恢复。
    setReloadToken((token) => token + 1)
    return true
  }, [executeSubmission, markFailure])

  const cancelConsent = useCallback((): void => {
    // 取消：不 POST、不移交 pending；输入框内容保持在组件内。
    consentPendingRef.current = null
    setConsentRequired(false)
    setErrorCode(null)
  }, [])

  const reload = useCallback(() => {
    // 显式重试允许再自动重建一次绑定。
    autoRebuildRef.current = null
    terminalFirstTurnRef.current = false
    setReloadToken((token) => token + 1)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelRef.current?.()
      cancelRef.current = null
    }
  }, [])

  const canSend =
    status === 'ready' &&
    !isStreaming &&
    modelId !== null &&
    document !== null &&
    node !== null &&
    node.available !== false

  return {
    status,
    turns,
    cards,
    isStreaming,
    sessionId,
    firstTurnState,
    initialRestore,
    firstTurnRejected,
    firstTurnUnknown,
    consentRequired,
    consentFingerprint,
    confirmConsent,
    cancelConsent,
    needsFirstTurnRetry,
    recoveringFirstTurn,
    retryableTurnId,
    errorCode,
    canSend,
    send,
    retryFirstTurn,
    retryTurn,
    reload,
  }
}
