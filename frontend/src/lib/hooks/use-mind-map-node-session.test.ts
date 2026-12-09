/**
 * #1482 PR4：节点会话 hook（create/首轮/409 恢复/历史/SSE）测试。
 */

import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  acknowledgeExternalEgressConsent,
  createChatSession,
  getResearchChatSession,
  openResearchChatStream,
} from '@/lib/research/api'
import {
  clearAllNodeSessions,
  MIND_MAP_NODE_SESSION_STORAGE_KEY,
  newNodeSessionId,
  readNodeSession,
  saveNodeSession,
} from '@/lib/research/mind-map-node-session'
import type { ResearchMindMapDocument, ResearchMindMapNode } from '@/lib/research/types'
import { useMindMapNodeSession } from './use-mind-map-node-session'

vi.mock('@/lib/research/api', () => ({
  acknowledgeExternalEgressConsent: vi.fn(),
  createChatSession: vi.fn(),
  getResearchChatSession: vi.fn(),
  openResearchChatStream: vi.fn(),
}))

const createMock = vi.mocked(createChatSession)
const historyMock = vi.mocked(getResearchChatSession)
const streamMock = vi.mocked(openResearchChatStream)

const JOB = 'mmjob_1'
const NODE = 'node_1'
const SESSION = 'sess_12345678-1234-4234-8234-123456789012'
const KEY = '12345678-1234-4234-8234-123456789012'

const node = {
  node_id: NODE,
  title: 'Theme',
  summary: 'Summary',
  depth: 0,
  children_order: [],
  source_deps: [],
  available: true,
} as unknown as ResearchMindMapNode

const document = {
  job_id: JOB,
  status: 'completed',
  sources: [{ source_id: 'src_1', doc_id: 'doc_1', title: 'Doc 1' }],
  coverage: { selected_sources: 1, processed_sources: 1, partial_sources: 0 },
  root_node_id: NODE,
  nodes: [node],
  citations: [],
} as unknown as ResearchMindMapDocument

function createPayload(overrides: Record<string, unknown> = {}) {
  return {
    session_ref: { domain: 'research', kind: 'global', project_id: 'proj_1', session_id: SESSION, source_id: null },
    editor_revision: 3,
    editor_state: {},
    state_warnings: [],
    created: true,
    editor_intent_hash: 'hash-1',
    mind_map_job_id: JOB,
    mind_map_node_id: NODE,
    mind_map_artifact_id: 'artifact_1',
    first_turn_state: 'not_started',
    first_turn_idempotency_key: null,
    ...overrides,
  }
}

function detail(options: {
  messages?: unknown[]
  cards?: unknown[]
  nextCursor?: string | null
  firstTurnState?: 'accepted' | 'not_started' | 'rejected' | 'unknown'
  key?: string | null
} = {}) {
  return {
    session: { session_id: SESSION, title: null },
    messages: options.messages ?? [],
    cards: options.cards ?? [],
    next_cursor: options.nextCursor ?? null,
    first_turn_state: options.firstTurnState ?? 'not_started',
    first_turn_idempotency_key: options.key ?? null,
  } as never
}

const userMessage = (id: string, content: string) => ({
  message_id: id,
  role: 'user',
  content,
})
const assistantMessage = (id: string, content: string, citations: unknown[] = []) => ({
  message_id: id,
  role: 'assistant',
  content,
  citations,
})

type StreamOptions = {
  request: Record<string, unknown>
  mindMap?: boolean
  contextLevel?: string
  draftToken?: string
  idempotencyKey?: string
  editorRevision?: number
  editorIntentHash?: string
  onEvent: (event: Record<string, unknown>) => void
  onHttpError: (status: number, body: unknown) => void
  onNetworkError: () => void
  onIdleTimeout: () => void
}

function done(target: StreamOptions) {
  target.onEvent({ event_id: 1, type: 'done', usage: { input_tokens: 3, output_tokens: 4 } })
}

function setup(overrides: { detail?: unknown; create?: unknown } = {}) {
  createMock.mockResolvedValue(overrides.create ?? createPayload())
  historyMock.mockResolvedValue((overrides.detail ?? detail()) as never)
  const controller = { cancel: vi.fn() }
  streamMock.mockReturnValue(controller.cancel)
  return controller
}

const mount = () =>
  renderHook(() =>
    useMindMapNodeSession({
      enabled: true,
      projectId: 'proj_1',
      jobId: JOB,
      node,
      document,
      modelId: 'model-1',
      t: (key: string) => key,
    }),
  )

const mountWithoutModel = () =>
  renderHook(() =>
    useMindMapNodeSession({
      enabled: true,
      projectId: 'proj_1',
      jobId: JOB,
      node,
      document,
      modelId: null,
      t: (key: string) => key,
    }),
  )

describe('useMindMapNodeSession', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearAllNodeSessions()
    vi.resetAllMocks()
  })

  it('creates a bound session, loads history, and auto-sends one idempotent first turn', async () => {
    setup()
    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })

    const { result } = mount()

    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(streamMock).toHaveBeenCalledTimes(1))

    const created = createMock.mock.calls[0]
    expect(created[0]).toBe('proj_1')
    expect(created[1]).toMatchObject({ kind: 'global', mindMap: { jobId: JOB, nodeId: NODE } })
    expect(created[1].sessionId).toMatch(/^sess_/)
    expect(created[1].sessionId.startsWith('mm_')).toBe(false)

    expect(historyMock).toHaveBeenCalledWith('proj_1', SESSION, {
      sessionContract: true,
      mindMap: true,
      order: 'desc',
      limit: 50,
    })

    const options = streamMock.mock.calls[0][0] as unknown as StreamOptions
    expect(options.mindMap).toBe(true)
    expect(options.contextLevel).toBe('focused')
    expect(options.request).toMatchObject({
      model_id: 'model-1',
      source_scope: { mode: 'selected', source_ids: [], single_source_id: null },
    })
    const key = options.request.first_turn_idempotency_key
    expect(typeof key).toBe('string')
    expect(readNodeSession('proj_1', JOB, NODE)).toMatchObject({
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: key,
    })
    await waitFor(() => expect(result.current.firstTurnState).toBe('accepted'))
    expect(result.current.needsFirstTurnRetry).toBe(false)
  })

  it('surfaces a synchronous stream startup failure and retries without hanging', async () => {
    setup()
    streamMock.mockImplementationOnce(() => {
      throw new Error('gateway missing')
    })

    const { result } = mount()

    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.needsFirstTurnRetry).toBe(true))
    expect(result.current.isStreaming).toBe(false)
    expect(result.current.turns.at(-1)).toMatchObject({
      status: 'error',
      errorCode: 'stream_start_failed',
    })

    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })
    await act(async () => {
      await result.current.retryFirstTurn()
    })
    await waitFor(() => expect(result.current.firstTurnState).toBe('accepted'))
    expect(result.current.needsFirstTurnRetry).toBe(false)
  })

  it('does not auto-send the first turn without a confirmed model', async () => {
    setup({ detail: detail({ firstTurnState: 'not_started' }) })
    const { result } = mountWithoutModel()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(streamMock).not.toHaveBeenCalled()
    expect(result.current.needsFirstTurnRetry).toBe(false)
    expect(result.current.canSend).toBe(false)
  })

  it('reuses the persisted session id when the node is reopened', async () => {
    setup({ detail: detail({ firstTurnState: 'accepted', key: KEY }) })
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(createMock.mock.calls[0][1].sessionId).toBe(SESSION)
    // accepted + empty history recovers with the same key exactly once.
    await waitFor(() => expect(streamMock).toHaveBeenCalledTimes(1))
    const options = streamMock.mock.calls[0][0] as unknown as StreamOptions
    expect(options.request.first_turn_idempotency_key).toBe(KEY)
  })

  it('retries a 409 first_turn_not_started with the same key while the first turn is being sent', async () => {
    setup()
    let attempt = 0
    streamMock.mockImplementation((options) => {
      attempt += 1
      const target = options as unknown as StreamOptions
      if (attempt === 1) {
        target.onHttpError(409, { code: 'first_turn_not_started', retryable: true })
      } else {
        done(target)
      }
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.firstTurnState).toBe('accepted'))
    expect(streamMock).toHaveBeenCalledTimes(2)
    const firstKey = (streamMock.mock.calls[0][0] as unknown as StreamOptions).request
      .first_turn_idempotency_key
    const retryKey = (streamMock.mock.calls[1][0] as unknown as StreamOptions).request
      .first_turn_idempotency_key
    expect(retryKey).toBe(firstKey)
    expect(result.current.needsFirstTurnRetry).toBe(false)
    expect(result.current.recoveringFirstTurn).toBe(false)
  })

  it('does not auto-resend after a failed first turn; retry reuses the same key', async () => {
    setup()
    streamMock.mockImplementation((options) => {
      ;(options as unknown as StreamOptions).onHttpError(500, {
        detail: { code: 'internal' },
      })
      return vi.fn()
    })

    const first = mount()
    await waitFor(() => expect(first.result.current.needsFirstTurnRetry).toBe(true))
    const key = readNodeSession('proj_1', JOB, NODE)?.firstTurnKey
    expect(typeof key).toBe('string')
    first.unmount()

    streamMock.mockClear()
    historyMock.mockResolvedValue(detail({ key }) as never)
    const second = mount()
    await waitFor(() => expect(second.result.current.status).toBe('ready'))
    await waitFor(() => expect(second.result.current.needsFirstTurnRetry).toBe(true))
    expect(streamMock).not.toHaveBeenCalled()

    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })
    await act(async () => {
      await second.result.current.retryFirstTurn()
    })
    const retried = streamMock.mock.calls.at(-1)?.[0] as unknown as StreamOptions
    expect(retried.request.first_turn_idempotency_key).toBe(key)
  })

  it('sends the persisted first-turn query before a follow-up when the first turn never started', async () => {
    setup({ detail: detail({ firstTurnState: 'not_started', key: KEY }) })
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
      firstTurnQuery: 'explain',
    })
    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(result.current.needsFirstTurnRetry).toBe(true))
    // No automatic resend after the persisted attempt.
    expect(streamMock).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.send('follow up')
    })

    expect(streamMock).toHaveBeenCalledTimes(2)
    const first = streamMock.mock.calls[0][0] as unknown as StreamOptions
    expect(first.request.query).toBe('explain')
    expect(first.request.first_turn_idempotency_key).toBe(KEY)
    const followUp = streamMock.mock.calls[1][0] as unknown as StreamOptions
    expect(followUp.request.query).toBe('follow up')
    expect(followUp.request.first_turn_idempotency_key).toBeUndefined()
    expect(result.current.turns.map((turn) => turn.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    expect(result.current.turns.map((turn) => turn.content).slice(0, 3)).toEqual([
      'explain',
      '',
      'follow up',
    ])
  })

  it('recovers 409 first_turn_not_started with the same key, then retries the follow-up', async () => {
    setup({
      detail: detail({
        messages: [userMessage('m1', 'explain'), assistantMessage('m2', 'answer')],
        firstTurnState: 'accepted',
        key: KEY,
      }),
    })
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
      firstTurnQuery: 'explain',
    })
    let followUpCalls = 0
    streamMock.mockImplementation((options) => {
      const opts = options as unknown as StreamOptions
      if (opts.request.first_turn_idempotency_key !== undefined) {
        done(opts)
      } else {
        followUpCalls += 1
        if (followUpCalls === 1) {
          opts.onHttpError(409, {
            detail: { code: 'first_turn_not_started', retryable: true },
          })
        } else {
          done(opts)
        }
      }
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let ok = false
    await act(async () => {
      ok = await result.current.send('follow up')
    })

    expect(ok).toBe(true)
    expect(streamMock).toHaveBeenCalledTimes(3)
    const recovery = streamMock.mock.calls[1][0] as unknown as StreamOptions
    expect(recovery.request.first_turn_idempotency_key).toBe(KEY)
    expect(recovery.request.query).toBe('explain')
    const retry = streamMock.mock.calls[2][0] as unknown as StreamOptions
    expect(retry.request.first_turn_idempotency_key).toBeUndefined()
    expect(retry.request.query).toBe('follow up')
    expect(result.current.needsFirstTurnRetry).toBe(false)
    // H2/M2：恢复解释轮在前，追问轮在后，且只有一对追问 turn。
    expect(result.current.turns.map((turn) => `${turn.role}:${turn.content}`)).toEqual([
      'user:explain',
      'assistant:answer',
      'user:follow up',
      'assistant:',
    ])
  })

  it('settles the original follow-up when silent first-turn recovery fails', async () => {
    setup({
      detail: detail({
        messages: [userMessage('m1', 'explain'), assistantMessage('m2', 'answer')],
        firstTurnState: 'accepted',
        key: KEY,
      }),
    })
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
      firstTurnQuery: 'explain',
    })
    streamMock
      .mockImplementationOnce((options) => {
        ;(options as unknown as StreamOptions).onHttpError(409, {
          detail: { code: 'first_turn_not_started', retryable: true },
        })
        return vi.fn()
      })
      .mockImplementationOnce((options) => {
        ;(options as unknown as StreamOptions).onHttpError(500, {
          detail: { code: 'internal' },
        })
        return vi.fn()
      })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    let ok = true
    await act(async () => {
      ok = await result.current.send('follow up')
    })

    expect(ok).toBe(false)
    expect(result.current.turns).toHaveLength(4)
    expect(result.current.turns[3].status).toBe('error')
    expect(result.current.isStreaming).toBe(false)
    expect(result.current.needsFirstTurnRetry).toBe(true)
  })

  it('restores persisted history with citations and exact document versions', async () => {
    setup({
      detail: detail({
        messages: [
          userMessage('m1', 'question'),
          assistantMessage('m2', 'answer', [
            {
              citation_id: 'c1',
              claim: 'claim',
              doc_id: 'doc_1',
              doc_version: 'v3',
              page_idx: 2,
              confidence: 'high',
            },
          ]),
        ],
        firstTurnState: 'accepted',
        key: KEY,
      }),
    })
    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(result.current.turns.map((turn) => turn.content)).toEqual(['question', 'answer'])
    expect(result.current.turns[1].citations[0]).toMatchObject({
      citation_id: 'c1',
      doc_id: 'doc_1',
      doc_version: 'v3',
      page_idx: 2,
    })
  })

  it('fails closed to invalid when the binding is gone', async () => {
    createMock.mockRejectedValue({ response: { data: { detail: { code: 'mind_map_binding_not_found' } } } })
    historyMock.mockResolvedValue(detail() as never)

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('invalid'))
    expect(result.current.errorCode).toBe('mind_map_binding_not_found')
    expect(result.current.canSend).toBe(false)
  })

  it('loads every history page by cursor and restores failed/running generation cards', async () => {
    setup()
    const older = Array.from({ length: 10 }, (_, index) =>
      assistantMessage(`older-${index}`, `older ${index}`),
    )
    const newer = Array.from({ length: 45 }, (_, index) =>
      userMessage(`newer-${index}`, `newer ${index}`),
    )
    historyMock
      .mockResolvedValueOnce(
        detail({
          messages: newer,
          nextCursor: 'cursor-2',
          cards: [{ generation_id: 'gen-running', job_id: JOB, status: 'running' }],
          firstTurnState: 'accepted',
          key: KEY,
        }) as never,
      )
      .mockResolvedValueOnce(
        detail({
          messages: older,
          cards: [
            { generation_id: 'gen-failed', job_id: JOB, status: 'failed', failure_code: 'x' },
          ],
          firstTurnState: 'accepted',
          key: KEY,
        }) as never,
      )
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(historyMock).toHaveBeenCalledTimes(2)
    expect(historyMock.mock.calls[1][2]).toMatchObject({ cursor: 'cursor-2', limit: 50 })
    expect(result.current.turns).toHaveLength(55)
    expect(result.current.turns[0].id).toBe('older-0')
    expect(result.current.turns.at(-1)?.id).toBe('newer-44')
    expect(result.current.cards.map((card) => card.status).sort()).toEqual([
      'failed',
      'running',
    ])
  })

  it('keeps one stable first-turn pair when a failed first turn is retried', async () => {
    setup()
    streamMock.mockImplementation((options) => {
      ;(options as unknown as StreamOptions).onHttpError(500, { detail: { code: 'internal' } })
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.needsFirstTurnRetry).toBe(true))
    const before = result.current.turns.map((turn) => turn.id)
    expect(before).toHaveLength(2)

    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })
    await act(async () => {
      await result.current.retryFirstTurn()
    })

    expect(result.current.turns.map((turn) => turn.id)).toEqual(before)
    expect(result.current.turns[1].status).toBe('done')
    const firstKey = (streamMock.mock.calls[0][0] as unknown as StreamOptions).request
      .first_turn_idempotency_key
    const retryKey = (streamMock.mock.calls[1][0] as unknown as StreamOptions).request
      .first_turn_idempotency_key
    expect(retryKey).toBe(firstKey)
  })

  it('retries an uncertain follow-up with the same submission without adding a turn', async () => {
    setup({
      detail: detail({
        messages: [userMessage('m1', 'explain'), assistantMessage('m2', 'answer')],
        firstTurnState: 'accepted',
        key: KEY,
      }),
    })
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
      firstTurnQuery: 'explain',
    })
    let followAttempt = 0
    streamMock.mockImplementation((options) => {
      const opts = options as unknown as StreamOptions
      followAttempt += 1
      if (followAttempt === 1) opts.onNetworkError()
      else done(opts)
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let ok = true
    await act(async () => {
      ok = await result.current.send('follow up')
    })
    expect(ok).toBe(false)
    expect(result.current.turns).toHaveLength(4)
    const retryable = result.current.retryableTurnId
    expect(retryable).toBe(result.current.turns[3].id)
    const firstOptions = streamMock.mock.calls[0][0] as unknown as StreamOptions

    await act(async () => {
      ok = await result.current.retryTurn()
    })
    expect(ok).toBe(true)
    expect(result.current.turns).toHaveLength(4)
    expect(result.current.retryableTurnId).toBeNull()
    const secondOptions = streamMock.mock.calls[1][0] as unknown as StreamOptions
    expect(secondOptions.request.query).toBe(firstOptions.request.query)
    expect(secondOptions.idempotencyKey).toBe(firstOptions.idempotencyKey)
    expect(secondOptions.draftToken).toBe(firstOptions.draftToken)
    expect(secondOptions.editorRevision).toBe(firstOptions.editorRevision)
  })

  it('adopts the server first-turn key and discards a mismatched local query', async () => {
    setup({
      detail: detail({ firstTurnState: 'accepted', key: 'server-key' }),
    })
    saveNodeSession('proj_1', JOB, NODE, {
      sessionId: SESSION,
      firstTurnAttempted: true,
      firstTurnKey: 'local-key',
      firstTurnQuery: 'stale local explanation',
    })
    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await waitFor(() => expect(streamMock).toHaveBeenCalledTimes(1))

    const options = streamMock.mock.calls[0][0] as unknown as StreamOptions
    expect(options.request.first_turn_idempotency_key).toBe('server-key')
    expect(options.request.query).not.toContain('stale local explanation')
    expect(readNodeSession('proj_1', JOB, NODE)).toMatchObject({
      firstTurnKey: 'server-key',
    })
  })

  it('clears an invalid binding and rebuilds exactly once before failing closed', async () => {
    createMock.mockRejectedValue({
      response: { status: 404, data: { detail: { code: 'mind_map_binding_not_found' } } },
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('invalid'))

    expect(createMock).toHaveBeenCalledTimes(2)
    expect(readNodeSession('proj_1', JOB, NODE)).toBeNull()
  })

  it('does not treat missing consent as an invalid binding', async () => {
    createMock.mockRejectedValue({
      response: {
        status: 403,
        data: { detail: { code: 'mind_map_consent_required', retryable: false } },
      },
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('error'))

    expect(result.current.errorCode).toBe('mind_map_consent_required')
    expect(createMock).toHaveBeenCalledTimes(1)
    expect(readNodeSession('proj_1', JOB, NODE)).not.toBeNull()
  })

  it('discards a stale create result after switching to another node', async () => {
    const nodeB = { ...node, node_id: 'node_2', title: 'Other' } as ResearchMindMapNode
    let resolveA: (value: unknown) => void = () => undefined
    const pendingA = new Promise<unknown>((resolve) => {
      resolveA = resolve
    })
    createMock
      .mockImplementationOnce(() => pendingA as never)
      .mockResolvedValueOnce(
        createPayload({
          mind_map_node_id: 'node_2',
          session_ref: {
            domain: 'research',
            kind: 'global',
            project_id: 'proj_1',
            session_id: 'sess_87654321-1234-4234-8234-123456789012',
            source_id: null,
          },
        }) as never,
      )
    historyMock.mockResolvedValue(
      detail({
        messages: [userMessage('b1', 'explain'), assistantMessage('b2', 'answer')],
        firstTurnState: 'accepted',
        key: KEY,
      }) as never,
    )

    const { result, rerender } = renderHook(
      ({ target }: { target: ResearchMindMapNode }) =>
        useMindMapNodeSession({
          enabled: true,
          projectId: 'proj_1',
          jobId: JOB,
          node: target,
          document,
          modelId: 'model-1',
          t: (key: string) => key,
        }),
      { initialProps: { target: node } },
    )
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    rerender({ target: nodeB })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.sessionId).toBe('sess_87654321-1234-4234-8234-123456789012')

    await act(async () => {
      resolveA(createPayload())
    })
    expect(result.current.sessionId).toBe('sess_87654321-1234-4234-8234-123456789012')
  })


  it.each([
    ['mind_map_first_turn_conflict', 409],
    ['mind_map_model_unavailable', 409],
    ['research_scope_mismatch', 409],
  ])('fails closed on deterministic first-turn failure %s without retry', async (code, status) => {
    setup()
    streamMock.mockImplementation((options) => {
      ;(options as unknown as StreamOptions).onHttpError(status, {
        detail: { code, retryable: false },
      })
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('error'))

    expect(result.current.errorCode).toBe(code)
    expect(result.current.needsFirstTurnRetry).toBe(false)
    expect(result.current.retryableTurnId).toBeNull()
    expect(result.current.canSend).toBe(false)
    expect(streamMock).toHaveBeenCalledTimes(1)

    let retried = true
    await act(async () => {
      retried = await result.current.retryFirstTurn()
    })
    expect(retried).toBe(false)
    expect(streamMock).toHaveBeenCalledTimes(1)
  })

  it('auto-rebuilds after a history detail 404 before failing closed', async () => {
    createMock.mockResolvedValue(createPayload() as never)
    historyMock
      .mockRejectedValueOnce({
        response: { status: 404, data: { detail: { code: 'mind_map_binding_not_found' } } },
      })
      .mockResolvedValue(detail({ firstTurnState: 'accepted', key: KEY }) as never)
    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(createMock).toHaveBeenCalledTimes(2)
    expect(result.current.errorCode).toBeNull()
  })

  it('allows node B to auto-rebuild after node A auto-rebuild failed', async () => {
    createMock.mockRejectedValue({
      response: { status: 404, data: { detail: { code: 'mind_map_binding_not_found' } } },
    })
    const nodeB = { ...node, node_id: 'node_2', title: 'Other' } as ResearchMindMapNode

    const { result, rerender } = renderHook(
      ({ target }: { target: ResearchMindMapNode }) =>
        useMindMapNodeSession({
          enabled: true,
          projectId: 'proj_1',
          jobId: JOB,
          node: target,
          document,
          modelId: 'model-1',
          t: (key: string) => key,
        }),
      { initialProps: { target: node } },
    )
    await waitFor(() => expect(result.current.status).toBe('invalid'))
    const callsFor = (nodeId: string) =>
      createMock.mock.calls.filter((call) => call[1].mindMap?.nodeId === nodeId)
    expect(callsFor(NODE)).toHaveLength(2)

    rerender({ target: nodeB })
    await waitFor(() => expect(result.current.status).toBe('invalid'))
    // B 的第一次 404 必须自动重建，不能被 A 的 autoRebuildRef 拦截。
    expect(callsFor('node_2')).toHaveLength(2)
  })

  it('streams answer/thinking/citation deltas into the live turn', async () => {
    setup({
      detail: detail({
        messages: [userMessage('m1', 'explain'), assistantMessage('m2', 'answer')],
        firstTurnState: 'accepted',
        key: KEY,
      }),
    })
    streamMock.mockImplementation((options) => {
      const opts = options as unknown as StreamOptions
      opts.onEvent({ event_id: 1, type: 'thinking', delta: 'plan' })
      opts.onEvent({ event_id: 2, type: 'answer', delta: 'hello' })
      opts.onEvent({
        event_id: 3,
        type: 'citation',
        citations: [{ citation_id: 'c1', claim: 'x', doc_id: 'doc_1', doc_version: 'v1', page_idx: 0, confidence: 'high' }],
      })
      opts.onEvent({ event_id: 4, type: 'done' })
      return vi.fn()
    })

    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    await act(async () => {
      await result.current.send('follow')
    })

    await waitFor(() => {
      const live = result.current.turns.at(-1)
      expect(live?.thinking).toBe('plan')
      expect(live?.content).toBe('hello')
      expect(live?.citations).toHaveLength(1)
      expect(live?.status).toBe('done')
    })
  })

  it('does not auto-send a rejected first turn and reuses the server key on explicit retry', async () => {
    setup({
      create: createPayload({ first_turn_state: 'rejected', first_turn_idempotency_key: KEY }),
      detail: detail({ firstTurnState: 'rejected', key: KEY }),
    })
    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.firstTurnState).toBe('rejected')
    expect(result.current.needsFirstTurnRetry).toBe(true)
    expect(streamMock).not.toHaveBeenCalled()

    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })
    let retried = false
    await act(async () => {
      retried = await result.current.retryFirstTurn()
    })
    expect(retried).toBe(true)
    expect(streamMock).toHaveBeenCalledTimes(1)
    const options = streamMock.mock.calls[0][0] as unknown as StreamOptions
    expect(options.request.first_turn_idempotency_key).toBe(KEY)
  })

  it('never mints a new key for rejected state when the local key is gone', async () => {
    setup({
      create: createPayload({ first_turn_state: 'rejected' }),
      detail: detail({ firstTurnState: 'rejected', key: null }),
    })
    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.firstTurnState).toBe('rejected')
    expect(result.current.needsFirstTurnRetry).toBe(false)
    expect(streamMock).not.toHaveBeenCalled()
    let retried = true
    await act(async () => {
      retried = await result.current.retryFirstTurn()
    })
    expect(retried).toBe(false)
    expect(streamMock).not.toHaveBeenCalled()
  })

  it('does not auto-send an unknown first turn and refuses to mint a new key', async () => {
    setup({
      create: createPayload({ first_turn_state: 'unknown' }),
      detail: detail({ firstTurnState: 'unknown', key: null }),
    })
    const { result } = mount()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.firstTurnState).toBe('unknown')
    expect(streamMock).not.toHaveBeenCalled()

    let retried = true
    await act(async () => {
      retried = await result.current.retryFirstTurn()
    })
    expect(retried).toBe(false)
    expect(streamMock).not.toHaveBeenCalled()
  })

  it('cancel consent keeps the submission unsent (zero POST)', async () => {
    setup()
    streamMock.mockImplementation((options) => {
      const opts = options as unknown as StreamOptions
      opts.onHttpError(409, { detail: { code: 'mind_map_consent_required' } })
      return vi.fn()
    })
    const { result } = mount()
    await waitFor(() => expect(result.current.consentRequired).toBe(true))
    expect(streamMock).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.cancelConsent()
    })
    expect(result.current.consentRequired).toBe(false)
    await act(async () => {
      await Promise.resolve()
    })
    expect(streamMock).toHaveBeenCalledTimes(1)
  })

  it('confirm consent acks scope and replays the same submission once', async () => {
    setup()
    const ackMock = vi.mocked(acknowledgeExternalEgressConsent)
    ackMock.mockResolvedValue({
      consent: { scope_hash: 'scope-2' },
    } as never)
    streamMock.mockImplementation((options) => {
      const opts = options as unknown as StreamOptions
      opts.onHttpError(409, { detail: { code: 'mind_map_consent_required' } })
      return vi.fn()
    })
    const { result } = mount()
    await waitFor(() => expect(result.current.consentRequired).toBe(true))
    const first = streamMock.mock.calls[0][0] as unknown as StreamOptions

    streamMock.mockImplementation((options) => {
      done(options as unknown as StreamOptions)
      return vi.fn()
    })
    await act(async () => {
      await result.current.confirmConsent()
    })
    expect(ackMock).toHaveBeenCalledWith('proj_1')
    expect(result.current.consentRequired).toBe(false)
    expect(result.current.consentFingerprint).toBe('scope-2')
    expect(streamMock).toHaveBeenCalledTimes(2)
    const replay = streamMock.mock.calls[1][0] as unknown as StreamOptions
    expect(replay.request.first_turn_idempotency_key).toBe(first.request.first_turn_idempotency_key)
  })

  it('keeps ids namespaced so two nodes never share localStorage state', () => {
    expect(newNodeSessionId()).not.toBe(newNodeSessionId())
    expect(window.localStorage.getItem(MIND_MAP_NODE_SESSION_STORAGE_KEY)).toBeNull()
  })
})
