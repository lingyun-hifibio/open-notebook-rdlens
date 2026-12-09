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
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import {
  createChatSession,
  getResearchChatSession,
  openResearchChatStream,
} from '@/lib/research/api'
import type {
  ResearchGlobalChatMessage,
  ResearchGlobalChatSessionDetail,
} from '@/lib/research/api'
import {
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
  isStreaming: boolean
  sessionId: string | null
  firstTurnState: MindMapFirstTurnState | null
  /** 首轮失败/中断：显示「重试」，且不再自动发送。 */
  needsFirstTurnRetry: boolean
  /** 首轮 accepted 但服务端尚未 dispatch：正在用同一 key 补发。 */
  recoveringFirstTurn: boolean
  errorCode: string | null
  canSend: boolean
  /** 输入框追问；首轮未完成时该调用会先补发首轮（同一 key）。 */
  send: (query: string) => Promise<boolean>
  retryFirstTurn: () => Promise<boolean>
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

interface SubmitOutcome {
  ok: boolean
  status: number | null
  code: string | null
  /** 传输/协议失败但服务端可能已受理（不可据此自动重发）。 */
  uncertain: boolean
}

const INVALID_BINDING_CODES = new Set([
  'mind_map_binding_not_found',
  'mind_map_binding_incomplete',
  'mind_map_version_unavailable',
  'mind_map_scope_drift',
  'mind_map_consent_required',
])

const isInvalidBinding = (status: number | null, code: string | null): boolean =>
  status === 404 ||
  status === 410 ||
  (code !== null && INVALID_BINDING_CODES.has(code))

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
  const [isStreaming, setIsStreaming] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [firstTurnState, setFirstTurnState] = useState<MindMapFirstTurnState | null>(null)
  const [needsFirstTurnRetry, setNeedsFirstTurnRetry] = useState(false)
  const [recoveringFirstTurn, setRecoveringFirstTurn] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  const ctxRef = useRef<NodeSessionContext | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)
  const streamingRef = useRef(false)
  const seqRef = useRef(0)
  const autoAttemptedRef = useRef<string | null>(null)
  const recoveryAttemptedRef = useRef<string | null>(null)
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
  }, [])

  const markFailure = useCallback((code: string | null) => {
    if (!mountedRef.current) return
    setStatus((prev) => (prev === 'ready' ? prev : 'error'))
    setErrorCode(code)
  }, [])

  /** 打开节点：create（取节点 editor 句柄）→ 历史 → 决定首轮自动发送。 */
  useEffect(() => {
    mountedRef.current = true
    if (!enabled || projectId === '' || jobId === null || nodeId === null) {
      setStatus('idle')
      return
    }
    cancelRef.current?.()
    cancelRef.current = null
    streamingRef.current = false
    setIsStreaming(false)
    setTurns([])
    setErrorCode(null)
    setNeedsFirstTurnRetry(false)
    setRecoveringFirstTurn(false)
    setFirstTurnState(null)
    setSessionId(null)
    setStatus('loading')
    ctxRef.current = null
    autoAttemptedRef.current = null
    recoveryAttemptedRef.current = null

    let cancelled = false
    const run = async () => {
      const stored = readNodeSession(projectId, jobId, nodeId)
      const nextSessionId =
        stored !== null && isMindMapSessionId(stored.sessionId)
          ? stored.sessionId
          : newNodeSessionId()
      if (stored === null) {
        saveNodeSession(projectId, jobId, nodeId, { sessionId: nextSessionId })
      }
      if (!mountedRef.current || cancelled) return
      setSessionId(nextSessionId)

      let createdRaw: unknown
      try {
        createdRaw = await createChatSession(projectId, {
          kind: 'global',
          sessionId: nextSessionId,
          mindMap: { jobId, nodeId },
        })
      } catch (error) {
        if (!mountedRef.current || cancelled) return
        const code = extractMindMapErrorCode(
          (error as { response?: { data?: unknown } }).response?.data,
        )
        if (isInvalidBinding(null, code)) markInvalid(code)
        else markFailure(code)
        return
      }
      const parsed = parseMindMapNodeCreateResponse(createdRaw, { jobId, nodeId })
      if (!parsed.ok) {
        if (!mountedRef.current || cancelled) return
        markFailure(`invalid_response:${parsed.reason}`)
        return
      }
      if (!mountedRef.current || cancelled) return

      let detail: ResearchGlobalChatSessionDetail | null = null
      try {
        detail = await getResearchChatSession(projectId, parsed.value.sessionId, {
          sessionContract: true,
          mindMap: true,
          order: 'desc',
          limit: 50,
        })
      } catch (error) {
        if (!mountedRef.current || cancelled) return
        const code = extractMindMapErrorCode(
          (error as { response?: { data?: unknown } }).response?.data,
        )
        if (isInvalidBinding(null, code)) markInvalid(code)
        else markFailure(code)
        return
      }
      if (!mountedRef.current || cancelled) return

      const detailState =
        detail.first_turn_state === 'accepted' || detail.first_turn_state === 'not_started'
          ? detail.first_turn_state
          : null
      const state: MindMapFirstTurnState =
        detailState ?? parsed.value.binding.firstTurnState
      const serverKey =
        typeof detail.first_turn_idempotency_key === 'string' &&
        detail.first_turn_idempotency_key.length > 0
          ? detail.first_turn_idempotency_key
          : parsed.value.binding.firstTurnIdempotencyKey
      const firstTurnKey = serverKey ?? stored?.firstTurnKey ?? null
      const firstTurnQuery = stored?.firstTurnQuery ?? null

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
      setTurns((detail.messages ?? []).map(turnFromMessage))
      setStatus('ready')

      const hasTurns = (detail.messages ?? []).length > 0
      if (state === 'accepted') {
        if (firstTurnKey !== null) {
          saveNodeSession(projectId, jobId, nodeId, {
            sessionId: parsed.value.sessionId,
            firstTurnAttempted: true,
            firstTurnKey,
            ...(firstTurnQuery !== null ? { firstTurnQuery } : {}),
          })
        }
        if (hasTurns) return
        // accepted 但尚无持久消息：视为 dispatch 未完成，用**同一 key**
        // 幂等补发（禁止换 key，也禁止重复自动发送）。
        if (firstTurnKey === null) {
          setNeedsFirstTurnRetry(true)
          setErrorCode('first_turn_incomplete')
          return
        }
        setRecoveringFirstTurn(true)
        const recovered = await submitFirstTurn(
          firstTurnKey,
          firstTurnQuery ?? explainQuery(),
          { auto: true },
        )
        if (!mountedRef.current || cancelled) return
        setRecoveringFirstTurn(false)
        if (!recovered) setNeedsFirstTurnRetry(true)
        return
      }

      if (hasTurns) return

      // 首轮未完成且从未尝试：自动说明一次；已尝试过则只显示「重试」，
      // 绝不重复自动发送。
      if (stored?.firstTurnAttempted === true) {
        setNeedsFirstTurnRetry(true)
        setErrorCode('first_turn_incomplete')
        return
      }

      const marker = `${sessionKey}:${parsed.value.sessionId}`
      if (autoAttemptedRef.current === marker) return
      autoAttemptedRef.current = marker
      const query = explainQuery()
      const key = firstTurnKey ?? newFirstTurnKey()
      saveNodeSession(projectId, jobId, nodeId, {
        sessionId: parsed.value.sessionId,
        firstTurnAttempted: true,
        firstTurnKey: key,
        firstTurnQuery: query,
      })
      ctxRef.current = { ...ctxRef.current, firstTurnKey: key, firstTurnQuery: query }
      const ok = await submitFirstTurn(key, query, { auto: true })
      if (!mountedRef.current || cancelled) return
      if (!ok) setNeedsFirstTurnRetry(true)
    }

    const explainQuery = (): string => {
      const title = node?.title ?? ''
      const base = t('research.mindMapWorkspace.nodeChat.explainPrompt')
      return title === '' ? base : `${base} ${title}`
    }

    // 提交函数在 effect 内定义：effect 生命周期内的 attempt 状态不外泄。
    const submitFirstTurn = async (
      key: string,
      query: string,
      opts: { auto: boolean },
    ): Promise<boolean> => {
      void opts
      const ctx = ctxRef.current
      if (ctx === null) return false
      if (streamingRef.current) return false
      streamingRef.current = true
      setIsStreaming(true)
      const userTurn = newTurn('user', `node-user-${++seqRef.current}`, query)
      const assistantTurn = newTurn('assistant', `node-assistant-${seqRef.current}`, '')
      setTurns((prev) => [...prev, userTurn, assistantTurn])
      let outcome = await runStream({
        ctx,
        query,
        firstTurnKey: key,
        assistantTurnId: assistantTurn.id,
      })
      // 409 `first_turn_not_started`：首轮 accepted 但尚未 dispatch，保持
      // 「首轮发送中」，同键有界重试一次；绝不换 key、绝不再插一轮。
      if (outcome.code === 'first_turn_not_started') {
        setRecoveringFirstTurn(true)
        updateAssistant(assistantTurn.id, (turn) => ({
          ...turn,
          status: 'streaming',
          content: '',
          thinking: '',
          citations: [],
          errorCode: null,
          errorMessage: null,
        }))
        outcome = await runStream({
          ctx,
          query,
          firstTurnKey: key,
          assistantTurnId: assistantTurn.id,
        })
        setRecoveringFirstTurn(false)
      }
      streamingRef.current = false
      setIsStreaming(false)
      if (!mountedRef.current) return false

      if (outcome.ok) {
        ctxRef.current = {
          ...ctx,
          firstTurnState: 'accepted',
          firstTurnKey: key,
          firstTurnQuery: query,
        }
        setFirstTurnState('accepted')
        setNeedsFirstTurnRetry(false)
        const project = configRef.current.projectId
        const job = configRef.current.jobId
        const nodeIdNow = configRef.current.nodeId
        if (project !== '' && job !== null && nodeIdNow !== null) {
          saveNodeSession(project, job, nodeIdNow, {
            sessionId: ctx.sessionId,
            firstTurnAttempted: true,
            firstTurnKey: key,
            firstTurnQuery: query,
          })
        }
        return true
      }

      if (isInvalidBinding(outcome.status, outcome.code)) {
        markInvalid(outcome.code)
        return false
      }
      if (outcome.code === 'mind_map_first_turn_conflict') {
        // 服务端已有另一把 key：不能换 key 重发，按绑定冲突 fail-closed。
        markInvalid(outcome.code)
        return false
      }
      setErrorCode(outcome.code)
      return false
    }

    void run()
    return () => {
      cancelled = true
      cancelRef.current?.()
      cancelRef.current = null
      mountedRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, projectId, jobId, nodeId, sessionKey, modelId, reloadToken])

  /** 流式提交（首轮/后续轮共用）；返回是否受理成功。 */
  const runStream = useCallback(
    async (args: {
      ctx: NodeSessionContext
      query: string
      firstTurnKey: string | null
      assistantTurnId: string
    }): Promise<SubmitOutcome> => {
      const { ctx, query, firstTurnKey, assistantTurnId } = args
      const config = configRef.current
      if (config.projectId === '' || config.modelId === null || config.nodeId === null) {
        updateAssistant(assistantTurnId, (turn) => ({
          ...turn,
          status: 'error',
          errorCode: 'model_required',
          errorMessage: config.t('research.mindMapWorkspace.nodeChat.modelMissing'),
        }))
        return { ok: false, status: null, code: 'model_required', uncertain: false }
      }
      const ref: ResearchSessionRef = {
        domain: SESSION_DOMAIN,
        kind: 'global',
        projectId: config.projectId,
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
            projectId: config.projectId,
            kind: 'global',
            sessionRef: ref,
            request: {
              query,
              model_id: config.modelId ?? '',
              source_scope: { mode: 'selected', source_ids: [], single_source_id: null },
              ...(firstTurnKey !== null ? { first_turn_idempotency_key: firstTurnKey } : {}),
            },
            editorRevision: ctx.editorRevision,
            draftToken: newFirstTurnKey(),
            editorIntentHash: ctx.editorIntentHash,
            contextLevel: 'focused',
            idempotencyKey: newFirstTurnKey(),
            mindMap: true,
            onEvent: (event: ResearchSseEvent) => {
              if (event.type === 'thinking') {
                updateAssistant(assistantTurnId, (turn) => ({
                  ...turn,
                  thinking: `${turn.thinking}${event.delta ?? ''}`,
                }))
                return
              }
              if (event.type === 'answer') {
                updateAssistant(assistantTurnId, (turn) => ({
                  ...turn,
                  content: `${turn.content}${event.delta ?? ''}`,
                }))
                return
              }
              if (event.type === 'citation') {
                const citations = (event.citations ?? [])
                  .filter((raw) => raw !== null && typeof raw === 'object')
                  .map((raw) => normalizeCitation(raw as unknown as Record<string, unknown>))
                updateAssistant(assistantTurnId, (turn) => ({
                  ...turn,
                  citations: [...turn.citations, ...citations],
                }))
                return
              }
              if (event.type === 'usage') {
                updateAssistant(assistantTurnId, (turn) => ({
                  ...turn,
                  usage: event.usage ?? turn.usage,
                  resolvedMode: event.resolved_mode ?? turn.resolvedMode,
                }))
                return
              }
              if (event.type === 'done') {
                updateAssistant(assistantTurnId, (turn) => ({
                  ...turn,
                  status: 'done',
                  ...(event.usage !== undefined ? { usage: event.usage } : {}),
                  ...(event.resolved_mode !== undefined
                    ? { resolvedMode: event.resolved_mode }
                    : {}),
                }))
                settle({ ok: true, status: 200, code: null, uncertain: false })
                return
              }
              if (event.type === 'error') {
                sawError = true
                const code = event.code ?? 'stream_error'
                updateAssistant(assistantTurnId, (turn) => ({
                  ...turn,
                  status: 'error',
                  errorCode: code,
                  errorMessage:
                    event.message ??
                    config.t('research.mindMapWorkspace.nodeChat.sendFailed'),
                }))
                settle({
                  ok: false,
                  status: null,
                  code,
                  uncertain: code !== 'first_turn_not_started',
                })
              }
            },
            onHttpError: (statusCode, body) => {
              const code = extractMindMapErrorCode(body)
              const retryable =
                body !== null &&
                typeof body === 'object' &&
                (body as { retryable?: unknown }).retryable === true
              updateAssistant(assistantTurnId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: code ?? `http_${statusCode}`,
                errorMessage: retryable
                  ? config.t('research.mindMapWorkspace.nodeChat.retryHint')
                  : config.t('research.mindMapWorkspace.nodeChat.sendFailed'),
              }))
              settle({ ok: false, status: statusCode, code, uncertain: false })
            },
            onNetworkError: () => {
              updateAssistant(assistantTurnId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: 'network',
                errorMessage: config.t('research.mindMapWorkspace.nodeChat.sendFailed'),
              }))
              settle({ ok: false, status: null, code: 'network', uncertain: true })
            },
            onProtocolError: () => {
              updateAssistant(assistantTurnId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: 'stream_protocol_error',
                errorMessage: config.t('research.mindMapWorkspace.nodeChat.sendFailed'),
              }))
              settle({
                ok: false,
                status: null,
                code: 'stream_protocol_error',
                uncertain: true,
              })
            },
            onIdleTimeout: () => {
              updateAssistant(assistantTurnId, (turn) => ({
                ...turn,
                status: 'error',
                errorCode: 'stream_idle_timeout',
                errorMessage: config.t('research.mindMapWorkspace.nodeChat.sendFailed'),
              }))
              settle({
                ok: false,
                status: null,
                code: 'stream_idle_timeout',
                uncertain: true,
              })
            },
            onEnd: () => {
              if (sawError || settled) return
              updateAssistant(assistantTurnId, (turn) =>
                turn.status === 'error' ? turn : { ...turn, status: 'done' },
              )
              settle({ ok: true, status: 200, code: null, uncertain: false })
            },
          })
        } catch {
          // 传输层同步失败（配置/网关缺失）：不得把 isStreaming 永久挂住。
          updateAssistant(assistantTurnId, (turn) => ({
            ...turn,
            status: 'error',
            errorCode: 'stream_start_failed',
            errorMessage: config.t('research.mindMapWorkspace.nodeChat.sendFailed'),
          }))
          settle({
            ok: false,
            status: null,
            code: 'stream_start_failed',
            uncertain: false,
          })
        }
      })
    },
    [updateAssistant],
  )

  const send = useCallback(
    async (query: string): Promise<boolean> => {
      const trimmed = query.trim()
      const ctx = ctxRef.current
      if (trimmed === '' || ctx === null || streamingRef.current) return false
      if (status !== 'ready') return false

      // 首轮还未受理：先用**同一 key** 补发首轮原文（不能把追问当首轮，
      // 也不能换 key），成功后再发送本轮追问。
      if (ctx.firstTurnState !== 'accepted') {
        const key = ctx.firstTurnKey ?? newFirstTurnKey()
        const firstQuery = ctx.firstTurnQuery ?? trimmed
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
        const ok = await submitWithRecovery(firstQuery, key, 0)
        if (!ok) return false
        return firstQuery === trimmed ? true : await send(trimmed)
      }

      streamingRef.current = true
      setIsStreaming(true)
      const userTurn = newTurn('user', `node-user-${++seqRef.current}`, trimmed)
      const assistantTurn = newTurn('assistant', `node-assistant-${seqRef.current}`, '')
      setTurns((prev) => [...prev, userTurn, assistantTurn])
      const outcome = await runStream({
        ctx,
        query: trimmed,
        firstTurnKey: null,
        assistantTurnId: assistantTurn.id,
      })
      streamingRef.current = false
      setIsStreaming(false)
      if (!mountedRef.current) return false
      if (outcome.ok) return true

      if (isInvalidBinding(outcome.status, outcome.code)) {
        markInvalid(outcome.code)
        return false
      }
      if (outcome.code === 'first_turn_not_started' && ctx.firstTurnKey !== null) {
        return await recoverThenRetry(trimmed, assistantTurn.id)
      }
      if (outcome.code === 'session_context_changed') {
        return await refreshHandleThenRetry(trimmed, assistantTurn.id)
      }
      setErrorCode(outcome.code)
      return false
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, projectId, jobId, nodeId, runStream, markInvalid],
  )

  /** 首轮补发（同一 key）：供自动恢复、send、retry 共用。 */
  const submitWithRecovery = useCallback(
    async (query: string, key: string, attempt: number): Promise<boolean> => {
      const ctx = ctxRef.current
      if (ctx === null || streamingRef.current) return false
      streamingRef.current = true
      setIsStreaming(true)
      const userTurn = newTurn('user', `node-user-${++seqRef.current}`, query)
      const assistantTurn = newTurn('assistant', `node-assistant-${seqRef.current}`, '')
      setTurns((prev) => [...prev, userTurn, assistantTurn])
      const outcome = await runStream({
        ctx,
        query,
        firstTurnKey: key,
        assistantTurnId: assistantTurn.id,
      })
      streamingRef.current = false
      setIsStreaming(false)
      if (!mountedRef.current) return false
      if (outcome.ok) {
        ctx.firstTurnState = 'accepted'
        ctx.firstTurnKey = key
        ctx.firstTurnQuery = query
        setFirstTurnState('accepted')
        setNeedsFirstTurnRetry(false)
        setErrorCode(null)
        return true
      }
      if (isInvalidBinding(outcome.status, outcome.code)) {
        markInvalid(outcome.code)
        return false
      }
      // `accepted` 但事件 error（例如服务端仍在 dispatch）：同键有界重试一次。
      if (attempt < 1 && outcome.code === 'first_turn_not_started') {
        return await submitWithRecovery(query, key, attempt + 1)
      }
      setNeedsFirstTurnRetry(true)
      setErrorCode(outcome.code)
      return false
    },
    [runStream, markInvalid],
  )

  const recoverThenRetry = useCallback(
    async (query: string, failedAssistantId: string): Promise<boolean> => {
      const ctx = ctxRef.current
      if (ctx === null || ctx.firstTurnKey === null) return false
      const marker = `${ctx.sessionId}:${ctx.firstTurnKey}`
      if (recoveryAttemptedRef.current === marker) {
        setErrorCode('first_turn_not_started')
        return false
      }
      recoveryAttemptedRef.current = marker
      setRecoveringFirstTurn(true)
      updateAssistant(failedAssistantId, (turn) => ({
        ...turn,
        status: 'streaming',
        content: '',
        errorCode: null,
        errorMessage: null,
      }))
      const recovered = await submitWithRecovery(
        ctx.firstTurnQuery ?? ctx.firstTurnKey,
        ctx.firstTurnKey,
        1,
      )
      setRecoveringFirstTurn(false)
      if (!recovered) {
        setNeedsFirstTurnRetry(true)
        return false
      }
      // 首轮已受理：重试原追问（同一轮 UI 已存在，直接重开流）。
      streamingRef.current = true
      setIsStreaming(true)
      const outcome = await runStream({
        ctx: ctxRef.current ?? ctx,
        query,
        firstTurnKey: null,
        assistantTurnId: failedAssistantId,
      })
      streamingRef.current = false
      setIsStreaming(false)
      if (!mountedRef.current) return outcome.ok
      if (!outcome.ok) setErrorCode(outcome.code)
      return outcome.ok
    },
    [runStream, submitWithRecovery, updateAssistant],
  )

  const refreshHandleThenRetry = useCallback(
    async (query: string, assistantTurnId: string): Promise<boolean> => {
      const ctx = ctxRef.current
      if (ctx === null) return false
      const config = configRef.current
      if (config.jobId === null || config.nodeId === null) return false
      try {
        const raw = await createChatSession(config.projectId, {
          kind: 'global',
          sessionId: ctx.sessionId,
          mindMap: { jobId: config.jobId, nodeId: config.nodeId },
        })
        const parsed = parseMindMapNodeCreateResponse(raw, {
          jobId: config.jobId,
          nodeId: config.nodeId,
        })
        if (!parsed.ok) {
          markFailure(`invalid_response:${parsed.reason}`)
          return false
        }
        ctx.editorRevision = parsed.value.editorRevision
        ctx.editorIntentHash = parsed.value.editorIntentHash ?? ''
      } catch (error) {
        const code = extractMindMapErrorCode(
          (error as { response?: { data?: unknown } }).response?.data,
        )
        if (isInvalidBinding(null, code)) markInvalid(code)
        else markFailure(code)
        return false
      }
      streamingRef.current = true
      setIsStreaming(true)
      const outcome = await runStream({
        ctx,
        query,
        firstTurnKey: null,
        assistantTurnId,
      })
      streamingRef.current = false
      setIsStreaming(false)
      if (!outcome.ok) setErrorCode(outcome.code)
      return outcome.ok
    },
    [markFailure, markInvalid, runStream],
  )

  const retryFirstTurn = useCallback(async (): Promise<boolean> => {
    const ctx = ctxRef.current
    if (ctx === null || streamingRef.current) return false
    const config = configRef.current
    const stored =
      config.jobId !== null && config.nodeId !== null
        ? readNodeSession(config.projectId, config.jobId, config.nodeId)
        : null
    const key = ctx.firstTurnKey ?? stored?.firstTurnKey ?? newFirstTurnKey()
    const query =
      ctx.firstTurnQuery ??
      stored?.firstTurnQuery ??
      config.t('research.mindMapWorkspace.nodeChat.explainPrompt')
    ctx.firstTurnKey = key
    ctx.firstTurnQuery = query
    if (config.jobId !== null && config.nodeId !== null) {
      saveNodeSession(config.projectId, config.jobId, config.nodeId, {
        sessionId: ctx.sessionId,
        firstTurnAttempted: true,
        firstTurnKey: key,
        firstTurnQuery: query,
      })
    }
    return await submitWithRecovery(query, key, 0)
  }, [submitWithRecovery])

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
    isStreaming,
    sessionId,
    firstTurnState,
    needsFirstTurnRetry,
    recoveringFirstTurn,
    errorCode,
    canSend,
    send,
    retryFirstTurn,
    reload: () => setReloadToken((token) => token + 1),
  }
}
