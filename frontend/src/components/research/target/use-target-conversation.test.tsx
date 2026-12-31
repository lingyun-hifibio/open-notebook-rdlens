import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider, scopeStorageKey, useResearchScope } from '@/lib/research/scope'
import { ResearchGlobalModelProvider } from '@/lib/hooks/use-research-global-model'
import {
  createConversationController,
  type ConversationTransport,
} from '@/lib/research/session-runtime'
import {
  effectivePreflightActions,
  useTargetConversation,
} from './use-target-conversation'
import { TargetShell } from './TargetShell'
import { TargetSourcesPane } from './TargetSourcesPane'
import type { ResearchSessionRef } from '@/lib/research/session-contract'
import { apiClient } from '@/lib/api/client'
import {
  getChatSubmission,
  openResearchChatStream,
  type ResearchChatSessionStreamOptions,
} from '@/lib/research/api'
import {
  clearAutoReadingOutcome,
  getAutoReadingMetaForLookup,
  getSourceCostView,
  parseClarificationStatus,
  parseLookupAutoReadingDetail,
  parsePreflightDiagnostic,
  readAutoReadingOutcome,
  recordAutoReadingOutcome,
  registerAutoReadingSubmission,
} from '@/lib/research/chat-preflight'
import { parseSubmissionResponse } from '@/lib/research/session-contract'
import { classifySubmissionFailure } from '@/lib/research/conversation-machine'
import { clearResearchToken, setResearchToken } from '@/lib/embedded/token-store'

// F6（审查第 1 轮 HIGH）：目标壳最核心的 send/restore/scope 接线 hook 级测试。
// 只 mock 传输/数据层（session runtime、editor、chat controller、sessions、模型、
// sources），保留真实 hook 逻辑与真实 ScopeProvider，以覆盖 F1/F2/F3/F5/F12。

const SESSION_REF: ResearchSessionRef = {
  domain: 'research',
  kind: 'global',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
}
const SESSION_REF_2: ResearchSessionRef = { ...SESSION_REF, sessionId: 'sess_2' }

interface SessionCapabilitiesFixture {
  contract: string
  editorReady: boolean
  submissionReady: { global: boolean; source: boolean }
  degraded: boolean
  reason: null
}

const runtimeFixture = vi.hoisted(() => {
  const snapshot: {
    phase: 'booting' | 'masked' | 'ready' | 'error'
    projectId: string
    viewerUserId: string
    role: string
    authGeneration: number
    capabilities: SessionCapabilitiesFixture | null
  } = {
    phase: 'ready',
    projectId: 'proj_1',
    viewerUserId: '7',
    role: 'owner',
    authGeneration: 1,
    capabilities: {
      contract: 'research-session-v1',
      editorReady: true,
      submissionReady: { global: true, source: true },
      degraded: false,
      reason: null,
    },
  }
  const runtime = {
    getSnapshot: () => snapshot,
    subscribe: vi.fn(() => () => {}),
    activate: vi.fn(() => true),
    setDisplayPointer: vi.fn(),
    cacheScope: vi.fn(() => 'viewer:7'),
    cacheAuthority: vi.fn(() => 'gen:1'),
  }
  return { snapshot, runtime, available: true }
})

const displayFixture = vi.hoisted(() => ({
  display: null as null | { surface: 'global'; ref: ResearchSessionRef | null },
  globalPointer: null as null | { ref: ResearchSessionRef },
}))

const editorFixture = vi.hoisted(() => {
  const ref: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: 'proj_1',
    sessionId: 'sess_1',
    sourceId: null,
  }
  const snapshot = {
    ref,
    phase: 'ready',
    loading: false,
    revision: 3,
    intentHash: 'hash',
    draftText: 'Question',
    draftToken: 'tok_1',
    consumedToken: null,
    baseScope: { mode: 'all' as 'all' | 'selected', sourceIds: [] as string[], singleSourceId: null },
    singleSourceId: null as string | null,
    noteIds: [] as string[],
    chatAnchor: null,
    readerAnchor: null,
    dirty: false,
    saving: false,
    readOnly: false,
    blocked: false,
    unreadable: false,
    warnings: [],
    conflict: null,
    saveFailure: null,
    unsynced: false,
    localVersion: 1,
    confirmedLocalVersion: 1,
    writerId: 'w1',
    lastSavedAt: null,
    pendingMutations: 0,
    restoreCandidates: [],
    holds: [],
    transportAvailable: true,
    positionUnavailable: false,
    invalidated: false,
  }
  const applyEdit = (edit: Record<string, unknown>): void => {
    if (edit.mode === 'all') {
      snapshot.baseScope = { mode: 'all', sourceIds: [], singleSourceId: null }
      snapshot.singleSourceId = null
    } else if (edit.mode === 'selected') {
      snapshot.baseScope = {
        mode: 'selected',
        sourceIds: [...(edit.sourceIds as string[])],
        singleSourceId: null,
      }
      snapshot.singleSourceId = null
      if (Array.isArray(edit.noteIds)) snapshot.noteIds = [...(edit.noteIds as string[])]
    } else if (edit.mode === 'single') {
      snapshot.singleSourceId = (edit.sourceId as string | null) ?? null
    } else if (edit.mode === 'note') {
      snapshot.noteIds = [...(edit.noteIds as string[])]
    }
  }
  return {
    snapshot,
    followSession: false,
    lastSessionId: 'sess_1' as string | null,
    reset(): void {
      editorFixture.followSession = false
      editorFixture.lastSessionId = 'sess_1'
      snapshot.ref = ref
      snapshot.phase = 'ready'
      snapshot.loading = false
      snapshot.blocked = false
      snapshot.draftText = 'Question'
      snapshot.draftToken = 'tok_1'
      snapshot.baseScope = { mode: 'all', sourceIds: [], singleSourceId: null }
      snapshot.singleSourceId = null
      snapshot.noteIds = []
      snapshot.readOnly = false
      snapshot.invalidated = false
    },
    setScope: vi.fn((edit: Record<string, unknown>) => applyEdit(edit)),
    setDraftText: vi.fn((text: string) => {
      editorFixture.snapshot.draftText = text
    }),
    hold: vi.fn(),
    release: vi.fn(),
    flush: vi.fn(async () => 'saved' as const),
    retrySave: vi.fn(async () => 'saved' as const),
    clearAfterSubmission: vi.fn(async () => 'cleared' as const),
    controller: {
      getSnapshot: () => editorFixture.snapshot,
      setChatAnchor: vi.fn(),
      flush: vi.fn(async () => 'saved' as const),
      rotateDraftToken: vi.fn(),
    },
  }
})

const controllerFixture = vi.hoisted(() => ({
  send: vi.fn(async (input: Record<string, unknown>) => {
    void input
    return { status: 'ok' as const, value: { turnId: 'turn_1' } }
  }),
  retryTerminal: vi.fn(async (input: Record<string, unknown>) => {
    void input
    return { status: 'ok' as const, value: { turnId: 'turn_2' } }
  }),
  notifyClearSettled: vi.fn(),
  getSnapshot: vi.fn(() => ({ turn: null, history: [], detailCursor: null })),
  lookupSubmission: vi.fn(async () => null),
  subscribe: vi.fn(() => () => {}),
  load: vi.fn(),
  loadMore: vi.fn(),
  detach: vi.fn(),
  reattach: vi.fn(),
}))

const globalModelFixture = vi.hoisted(() => ({
  canExecute: true,
  confirmedModelId: 'model_1' as string | null,
  blockedReason: null as string | null,
  // #1731 HIGH-3：确认模型（能力协商来源）。
  confirmedModel: {
    model_id: 'model_1',
    display_name: 'Model One',
    entry_context_levels: { chat: ['focused'] },
    supports_document_context: false,
  } as Record<string, unknown> | null,
  // #1106：purpose 推断能力位（默认 false=fail-closed；用例可覆盖）
  purposeInferenceAvailable: false,
  models: [
    { model_id: 'model_1', display_name: 'Model One' },
    { model_id: 'model_2', display_name: null },
  ] as Array<{ model_id: string; display_name: string | null }>,
  saveModel: vi.fn(async (modelId?: string | null) => {
    globalModelFixture.confirmedModelId = modelId ?? null
  }),
  restoreConfirmedModel: vi.fn(async (modelId: string | null) => {
    globalModelFixture.confirmedModelId = modelId
    return true
  }),
  canExecuteModel: vi.fn((modelId: string | null) => modelId !== null),
  // R4（M2）：集成用例切换到真实 provider 实现，其余用例仍用夹具。
  useReal: false,
}))

const sessionsFixture = vi.hoisted(() => {
  const base = {
    sessions: [],
    loading: false,
    loadingMore: false,
    error: null as string | null,
    loadMoreError: null as string | null,
    unauthorized: false,
    sourceUnavailable: false,
    hasMore: false,
    capabilitiesReady: true,
    canList: true,
    canCreate: true,
    listDisabledReason: null as string | null,
    createDisabledReason: null as string | null,
    creating: false,
    createError: null as string | null,
    created: null as unknown,
    refresh: vi.fn(),
    loadMore: vi.fn(),
    create: vi.fn(async () => ({ ref: { ...SESSION_REF, sessionId: 'sess_new' } })),
  }
  return { result: base }
})

const chatFixture = vi.hoisted(() => ({
  lastOptions: null as Record<string, unknown> | null,
  send: vi.fn(),
  turns: [] as unknown[],
  sessionCards: [] as unknown[],
  submissionLookup: null as Record<string, unknown> | null,
  // R4（M2）：集成用例注入真实 controller，其余用例回退 controllerFixture。
  conversation: null as unknown,
}))

vi.mock('@/lib/hooks/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}))

vi.mock('@/lib/hooks/research-session-runtime', () => ({
  useResearchSessionRuntimeOptional: () => (runtimeFixture.available ? runtimeFixture.runtime : null),
  useSessionSnapshot: () => runtimeFixture.snapshot,
}))

vi.mock('@/lib/hooks/use-research-sessions', () => ({
  useResearchSessions: () => sessionsFixture.result,
}))

vi.mock('@/lib/hooks/use-research-editor', () => ({
  useResearchEditor: (options?: { sessionId?: string | null }) => {
    if (editorFixture.followSession && options?.sessionId) {
      if (editorFixture.lastSessionId !== options.sessionId) {
        editorFixture.lastSessionId = options.sessionId
        editorFixture.snapshot.draftText = ''
      }
      editorFixture.snapshot.ref = { ...editorFixture.snapshot.ref, sessionId: options.sessionId }
    }
    return {
    snapshot: editorFixture.snapshot,
    controller: editorFixture.controller,
    transportWired: true,
    setDraftText: editorFixture.setDraftText,
    setScope: editorFixture.setScope,
    setChatAnchor: vi.fn(),
    setReaderAnchor: vi.fn(),
    flush: editorFixture.flush,
    hold: editorFixture.hold,
    release: editorFixture.release,
    retrySave: editorFixture.retrySave,
    adoptServerVersion: vi.fn(),
    saveLocalOverServer: vi.fn(),
    clearAfterSubmission: editorFixture.clearAfterSubmission,
    markTokenConsumed: vi.fn(),
    canSubmit: vi.fn(() => ({ allowed: true })),
    restoreDraft: vi.fn(),
    refreshDraftCandidates: vi.fn(),
    releaseDocument: vi.fn(),
    }
  },
}))

vi.mock('@/lib/hooks/use-research-chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hooks/use-research-chat')>()
  return {
    ...actual,
    useResearchChat: (options: Record<string, unknown>) => {
      chatFixture.lastOptions = options
      return {
        turns: chatFixture.turns,
        isStreaming: false,
        backgroundNotice: null,
        send: chatFixture.send,
        sendCoverage: vi.fn(),
        resolveChatOrigin: vi.fn(async () => null),
        getCurrentSessionId: vi.fn(() => null),
        conversation: (chatFixture.conversation ?? controllerFixture) as typeof controllerFixture,
        sessionMeta: null,
        sessionCards: chatFixture.sessionCards,
        submissionLookup: chatFixture.submissionLookup,
        markerWriteFailed: false,
        refreshMarkerLookups: vi.fn(),
      }
    },
  }
})

vi.mock('@/lib/hooks/use-research-c05', () => ({
  useResearchC05: () => ({ dispatchReady: () => false }),
  // W2 #1077：TargetShell 的阅读能力位（本文件只渲染 shell 但不打开阅读器）。
  useResearchD1e: () => ({ capability: null, ready: false, loading: false }),
}))

vi.mock('@/lib/hooks/use-research-global-model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hooks/use-research-global-model')>()
  return {
    ...actual,
    useResearchGlobalModel: () => {
      if (globalModelFixture.useReal) return actual.useResearchGlobalModel()
      return {
      runGuarded: async (
        operation: (modelId: string) => Promise<boolean> | boolean,
        options?: { modelId?: string | null },
      ) => {
        const result = await operation(
          options?.modelId ?? globalModelFixture.confirmedModelId ?? '',
        )
        return result === true
      },
      canExecute: globalModelFixture.canExecute,
      canExecuteModel: globalModelFixture.canExecuteModel,
      blockedReason: globalModelFixture.blockedReason,
      confirmedModelId: globalModelFixture.confirmedModelId,
      confirmedModel: globalModelFixture.confirmedModel,
      localModelUnavailableMessage: null,
      models: globalModelFixture.models,
      saveModel: globalModelFixture.saveModel,
      restoreConfirmedModel: globalModelFixture.restoreConfirmedModel,
      purposeInferenceAvailable: globalModelFixture.purposeInferenceAvailable,
      }
    },
  }
})

vi.mock('@/lib/hooks/use-research', () => ({
  useResearchSources: () => ({
    data: {
      items: [
        {
          source_id: 'src_1',
          document_id: 'doc_1',
          document_version: 'v1',
          status: 'ready',
          content_hash: null,
          synced_at: null,
          last_error: null,
        },
        {
          source_id: 'src_2',
          document_id: 'doc_2',
          document_version: 'v1',
          status: 'ready',
          content_hash: null,
          synced_at: null,
          last_error: null,
        },
      ],
    },
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
  useResearchNotes: () => ({
    data: {
      items: [
        {
          note_id: 'note_1',
          project_id: 'proj_1',
          title: 'Note One',
          content: 'synthetic note',
          note_type: 'human',
          created_at: null,
          updated_at: null,
        },
      ],
    },
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
}))

vi.mock('@/lib/research/session-cache', () => ({
  readDisplayPointer: () => displayFixture.display,
  readPointer: () => displayFixture.globalPointer,
}))

// #1768 PR6：自动阅读预检默认返回 fit，个别用例可改写 handler。
const preflightFixture = vi.hoisted(() => ({
  calls: [] as unknown[],
  handler: null as null | ((input: unknown, options?: unknown) => Promise<unknown>),
  actual: null as null | ((input: unknown, options?: unknown) => Promise<unknown>),
}))

vi.mock('@/lib/research/session-idempotency', () => ({
  buildSubmissionKey: () => 'sub_key_1',
}))

vi.mock('@/lib/research/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/research/api')>()
  preflightFixture.actual = actual.getChatPreflight as unknown as (
    input: unknown,
    options?: unknown,
  ) => Promise<unknown>
  return {
    ...actual,
    newIdempotencyKey: () => 'idem_1',
    // #1768 PR6：自动阅读预检默认返回 fit；个别用例可改写 preflightFixture.handler。
    getChatPreflight: vi.fn(async (input: unknown, options?: unknown) => {
      preflightFixture.calls.push(input)
      if (preflightFixture.handler !== null) {
        return preflightFixture.handler(input, options)
      }
      return {
        ok: true,
        httpStatus: 200,
        diagnostic: {
          status: 'fit',
          reason: null,
          checkSeq: 1,
          decisionId: 'dec_fit',
          unit: 'tokens',
          requiredInput: 100,
          inputBudget: 100000,
          bySource: [],
          reduceBy: null,
          withoutHistory: null,
          fittingModels: [],
          actions: [],
          readingPlan: {
            version: 1,
            kind: 'full',
            preferred: 'full',
            mustReadFull: false,
            missing: [],
            certainty: 'exact',
          },
          retryable: null,
          cause: null,
          requestId: 'req_fit',
        },
      }
    }),
  }
})

// TargetShell 集成测试需要：Jobs controller、模型条、面板（消息面非发送路径）。
vi.mock('@/components/research/ResearchJobsProvider', () => ({
  ResearchJobsProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useResearchJobsController: () => ({
    jobs: [],
    isCreating: false,
    error: null,
    errorCode: null,
    createCompare: vi.fn(),
  }),
}))
vi.mock('@/components/research/ResearchGlobalModelBar', () => ({
  ResearchGlobalModelBar: () => <div data-testid="model-bar" />,
}))
vi.mock('@/components/research/ResearchChatPanel', () => ({
  ResearchChatPanel: () => <div data-testid="chat-panel" />,
}))
vi.mock('@/lib/embedded/shell', () => ({
  useRequestIngest: () => vi.fn(),
}))

// R4（M2）：真实 provider 集成用例需要跨 rerender 稳定的 QueryClient；
// 其余用例保持原行为（每次 render 新建）。
let realQueryClient: QueryClient | null = null

function wrapper({ children }: { children: React.ReactNode }) {
  const queryClient = globalModelFixture.useReal
    ? (realQueryClient ??= new QueryClient({ defaultOptions: { queries: { retry: false } } }))
    : new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const scoped = (
    <ResearchScopeProvider userId="user_1" projectId="proj_1">
      {children}
    </ResearchScopeProvider>
  )
  return (
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider projectId="proj_1" role="owner" userId="user_1">
        {globalModelFixture.useReal ? (
          <ResearchGlobalModelProvider>{scoped}</ResearchGlobalModelProvider>
        ) : (
          scoped
        )}
      </ResearchWorkspaceProvider>
    </QueryClientProvider>
  )
}

function useTargetHarness() {
  return {
    conversation: useTargetConversation({
      purposeInferenceAvailable: globalModelFixture.purposeInferenceAvailable,
    }),
    scope: useResearchScope(),
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  cleanup()
  realQueryClient = null
  globalModelFixture.useReal = false
  chatFixture.conversation = null
  preflightFixture.calls.length = 0
  preflightFixture.handler = null
  window.localStorage.clear()
  displayFixture.display = null
  displayFixture.globalPointer = null
  runtimeFixture.available = true
  chatFixture.send.mockClear()
  runtimeFixture.snapshot.phase = 'ready'
  runtimeFixture.snapshot.capabilities = {
    contract: 'research-session-v1',
    editorReady: true,
    submissionReady: { global: true, source: true },
    degraded: false,
    reason: null,
  }
  editorFixture.reset()
  editorFixture.setScope.mockClear()
  editorFixture.controller.setChatAnchor.mockClear()
  editorFixture.controller.rotateDraftToken.mockClear()
  chatFixture.turns = []
  chatFixture.sessionCards = []
  chatFixture.submissionLookup = null
  editorFixture.controller.flush.mockClear()
  editorFixture.hold.mockClear()
  editorFixture.release.mockClear()
  editorFixture.flush.mockClear()
  editorFixture.flush.mockResolvedValue('saved')
  editorFixture.clearAfterSubmission.mockClear()
  controllerFixture.send.mockClear()
  controllerFixture.send.mockResolvedValue({ status: 'ok', value: { turnId: 'turn_1' } })
  controllerFixture.retryTerminal.mockClear()
  controllerFixture.retryTerminal.mockResolvedValue({ status: 'ok', value: { turnId: 'turn_2' } })
  controllerFixture.notifyClearSettled.mockClear()
  controllerFixture.lookupSubmission.mockClear()
  controllerFixture.getSnapshot.mockReturnValue({ turn: null, history: [], detailCursor: null })
  sessionsFixture.result.create.mockClear()
  sessionsFixture.result.sessions = []
  globalModelFixture.canExecute = true
  globalModelFixture.confirmedModelId = 'model_1'
  globalModelFixture.blockedReason = null
  globalModelFixture.confirmedModel = {
    model_id: 'model_1',
    display_name: 'Model One',
    entry_context_levels: { chat: ['focused'] },
    supports_document_context: false,
  }
  globalModelFixture.purposeInferenceAvailable = false
  globalModelFixture.models = [
    { model_id: 'model_1', display_name: 'Model One' },
    { model_id: 'model_2', display_name: null },
  ]
  globalModelFixture.saveModel.mockReset()
  globalModelFixture.saveModel.mockImplementation(async (modelId?: string | null) => {
    globalModelFixture.confirmedModelId = modelId ?? null
  })
  globalModelFixture.restoreConfirmedModel.mockReset()
  globalModelFixture.restoreConfirmedModel.mockImplementation(async (modelId: string | null) => {
    globalModelFixture.confirmedModelId = modelId
    return true
  })
  globalModelFixture.canExecuteModel = vi.fn(
    (modelId: string | null) => modelId !== null,
  )
  chatFixture.lastOptions = null
})

afterEach(() => {
  cleanup()
})

describe('useTargetConversation · P11 交接卡模型透出', () => {
  it('透出 confirmedModelId，并把 model_id 解析为展示名（未知 id 原样回显）', () => {
    const { result } = renderHook(useTargetHarness, { wrapper })
    expect(result.current.conversation.confirmedModelId).toBe('model_1')
    expect(result.current.conversation.noteContextModelLabel('model_1')).toBe('Model One')
    expect(result.current.conversation.noteContextModelLabel('model_2')).toBe('model_2')
    expect(result.current.conversation.noteContextModelLabel('missing')).toBe('missing')
  })
})

describe('useTargetConversation · F2 刷新恢复', () => {
  it('runtime 未 ready 时不恢复；phase→ready 后恢复 display 指针（依赖含 runtime 快照）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    runtimeFixture.snapshot.phase = 'masked'
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    expect(result.current.conversation.activeRef).toBeNull()

    // runtime bootstrap 完成（phase → ready）；真实组件由 useSessionSnapshot
    // 驱动重渲染，这里显式 rerender 模拟同一变化。
    runtimeFixture.snapshot.phase = 'ready'
    act(() => rerender())
    await waitFor(() => expect(result.current.conversation.activeRef?.sessionId).toBe('sess_1'))
  })

  it('无 display 指针时回退 global 指针恢复', async () => {
    displayFixture.display = null
    displayFixture.globalPointer = { ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.activeRef?.sessionId).toBe('sess_1'))
  })
})

describe('useTargetConversation · F1/F12 selected/single 真实发送', () => {
  it('selected：左栏范围变更同步 editor.setScope，并真实派发 controller.send', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    act(() => result.current.scope.toggleSource('src_1'))
    await waitFor(() =>
      expect(editorFixture.setScope).toHaveBeenCalledWith({
        mode: 'selected',
        sourceIds: ['src_1'],
        noteIds: [],
      }),
    )

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.sourceIds).toEqual(['src_1'])
    expect((payload.scope as Record<string, unknown>).mode).toBe('selected')
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('single：单篇 pin 同步到 editor（base+single）并真实派发', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    // MEDIUM-1：single 不得静默丢 note_ids——先带一个显式 Note 上下文。
    act(() => result.current.scope.toggleNote('note_1'))
    await waitFor(() => expect(editorFixture.snapshot.noteIds).toEqual(['note_1']))

    act(() => {
      expect(result.current.conversation.pinSingleSource('src_2')).toBe(true)
    })
    await waitFor(() => expect(editorFixture.setScope).toHaveBeenCalledWith({ mode: 'single', sourceId: 'src_2' }))

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    // H1 + MEDIUM-1：source_ids 归一为 []；note_ids 是显式上下文，必须保留。
    expect(payload.sourceIds).toEqual([])
    expect(payload.noteIds).toEqual(['note_1'])
    expect((payload.scope as Record<string, unknown>).mode).toBe('single')
    expect((payload.scope as Record<string, unknown>).sourceIds).toEqual([])
    expect((payload.scope as Record<string, unknown>).singleSourceId).toBe('src_2')
  })

  it('N1：selected 基础上 pin 单篇 → 真实派发成功（不再 scopeChanged）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    act(() => {
      result.current.scope.toggleSource('src_1')
      result.current.scope.toggleSource('src_2')
      result.current.scope.toggleNote('note_1')
    })
    await waitFor(() =>
      expect(editorFixture.snapshot.baseScope.sourceIds).toEqual(['src_1', 'src_2']),
    )
    await waitFor(() => expect(editorFixture.snapshot.noteIds).toEqual(['note_1']))
    act(() => {
      expect(result.current.conversation.pinSingleSource('src_2')).toBe(true)
    })
    await waitFor(() => expect(editorFixture.snapshot.singleSourceId).toBe('src_2'))

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    expect(result.current.conversation.sendError).toBeNull()
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    // H1（第 3 轮审查）：raw base IDs 保留在 provider/editor 一致性比较，
    // **wire 选择**归一为互斥形态（source_ids=[]、single_source_id 正确）。
    expect((payload.scope as Record<string, unknown>).mode).toBe('single')
    expect((payload.scope as Record<string, unknown>).singleSourceId).toBe('src_2')
    expect((payload.scope as Record<string, unknown>).sourceIds).toEqual([])
    expect(payload.sourceIds).toEqual([])
    // MEDIUM-1：single 下 note 上下文原样保留（M04 不静默删上下文）。
    expect(payload.noteIds).toEqual(['note_1'])
  })

  it('MEDIUM-1：notes-only（selected 无 source）→ pin → send 保留 note_ids', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    act(() => result.current.scope.toggleNote('note_1'))
    await waitFor(() => expect(editorFixture.snapshot.noteIds).toEqual(['note_1']))

    act(() => {
      expect(result.current.conversation.pinSingleSource('note_1')).toBe(true)
    })
    await waitFor(() => expect(editorFixture.snapshot.singleSourceId).toBe('note_1'))

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    expect(result.current.conversation.sendError).toBeNull()
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect((payload.scope as Record<string, unknown>).mode).toBe('single')
    expect((payload.scope as Record<string, unknown>).sourceIds).toEqual([])
    expect(payload.sourceIds).toEqual([])
    expect(payload.noteIds).toEqual(['note_1'])
    expect((payload.scope as Record<string, unknown>).singleSourceId).toBe('note_1')
  })

  it('F12：capabilities 缺失时 submissionReady=false（仅 === true 放行）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    runtimeFixture.snapshot.capabilities = null
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(result.current.conversation.submissionReady).toBe(false)
  })
})

describe('useTargetConversation · F3 无活动会话 / F5 无模型', () => {
  it('F3：runtime 可用但无活动会话 → send 阻断且原因可见，绝不走 legacy', async () => {
    const { result } = renderHook(useTargetHarness, { wrapper })
    expect(result.current.conversation.runtimeAvailable).toBe(true)
    expect(result.current.conversation.noActiveSession).toBe(true)
    expect(result.current.conversation.sessionWired).toBe(false)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe(
      'research.target.composer.noActiveSession',
    )
    // 单篇 pin 也不得在无会话时制造未绑定限定
    expect(result.current.conversation.pinSingleSource('src_1')).toBe(false)
  })

  it('F5：canExecute=false（无模型）→ send 阻断并给出原因', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    globalModelFixture.canExecute = false
    globalModelFixture.confirmedModelId = null
    globalModelFixture.blockedReason = 'no-model'
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe('research.globalModel.selectModelHint')
  })
})

describe('useTargetConversation · 清稿 ACK / 切换会话', () => {
  it('清稿 ACK 结算给 controller（cleared）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(chatFixture.lastOptions?.session).toBeTruthy())
    const session = chatFixture.lastOptions?.session as {
      onClearAfterSubmission: (receipt: unknown, operationId: string) => void
    }
    act(() => {
      session.onClearAfterSubmission(
        { ref: SESSION_REF, draftToken: 'tok_1', editorRevision: 3 },
        'op_1',
      )
    })
    await waitFor(() =>
      expect(controllerFixture.notifyClearSettled).toHaveBeenCalledWith('op_1', 'cleared'),
    )
  })

  it('openSession 返回 activate 的真实 boolean（拒绝 → false，不假装已打开）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    runtimeFixture.runtime.activate.mockReturnValueOnce(false)
    let accepted: boolean | undefined
    act(() => {
      accepted = result.current.conversation.openSession(SESSION_REF_2)
    })
    expect(accepted).toBe(false)
    // 被拒绝：不切换 active ref、不写 display 指针（诚实导航语义）。
    expect(result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(runtimeFixture.runtime.setDisplayPointer).not.toHaveBeenCalledWith({
      version: 1,
      surface: 'global',
      ref: SESSION_REF_2,
    })
  })

  it('切换会话：openSession 激活新 ref 并写 display 指针', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    act(() => result.current.conversation.openSession(SESSION_REF_2))
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )
    expect(runtimeFixture.runtime.activate).toHaveBeenCalledWith('global', SESSION_REF_2)
    expect(runtimeFixture.runtime.setDisplayPointer).toHaveBeenCalledWith({
      version: 1,
      surface: 'global',
      ref: SESSION_REF_2,
    })
  })
})

describe('TargetShell 集成（真实 hook + 真实 composer 发送路径，F6）', () => {
  it('selected 下 Ctrl/Cmd+Enter 经真实 hook 派发到 controller.send', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ResearchWorkspaceProvider projectId="proj_1" role="owner" userId="user_1">
          <ResearchScopeProvider userId="user_1" projectId="proj_1">
            <TargetShell />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )

    // 左栏勾选资料 → provider（同时由真实 hook 同步 editor）
    fireEvent.click(await screen.findByTestId('rdlens-target-source-select-src_1'))
    const textarea = screen.getByTestId('chat-input')
    fireEvent.change(textarea, { target: { value: 'Question' } })
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-primary')).not.toBeDisabled(),
    )
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.query).toBe('Question')
    expect(payload.sourceIds).toEqual(['src_1'])
    expect((payload.scope as Record<string, unknown>).mode).toBe('selected')
  })

  it('发送失败（controller 非 ok）→ composer 显示可见原因（F1）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    controllerFixture.send.mockResolvedValue(
      { status: 'error', reason: 'rejected' } as unknown as { status: 'ok'; value: { turnId: string } },
    )
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ResearchWorkspaceProvider projectId="proj_1" role="owner" userId="user_1">
          <ResearchScopeProvider userId="user_1" projectId="proj_1">
            <TargetShell />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    const textarea = screen.getByTestId('chat-input')
    fireEvent.change(textarea, { target: { value: 'Question' } })
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-primary')).not.toBeDisabled(),
    )
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-send-error')).toHaveTextContent(
        'research.target.composer.sendFailed',
      ),
    )
  })
})

// #1106 PR-B：本次用途接线——显式 purpose 透传 controller.send、自动判断
// 省略（null）、能力关闭不发（防 426）、空 selected 放行（D5）、发送后复位。
describe('useTargetConversation #1106 本次用途', () => {
  it('显式 purpose 透传 controller.send；发送成功后回到自动判断', async () => {
    globalModelFixture.purposeInferenceAvailable = true
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(result.current.conversation.workPurpose).toBeNull()

    act(() => result.current.conversation.setWorkPurpose('exploration'))
    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.workPurpose).toBe('exploration')
    // D7/§9：显式用途只作用于刚派发的下一请求；成功后回到自动判断。
    expect(result.current.conversation.workPurpose).toBeNull()
  })

  it('自动判断：controller.send 收到 null（上游据此省略 wire 字段，绝不发 null）', async () => {
    globalModelFixture.purposeInferenceAvailable = true
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    await act(async () => {
      expect(await result.current.conversation.send('Question')).toBe(true)
    })
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.workPurpose).toBeNull()
  })

  it('能力位关闭：即使 state 有显式 purpose 也不发送（防后端 426）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    act(() => result.current.conversation.setWorkPurpose('writing'))
    await act(async () => {
      expect(await result.current.conversation.send('Question')).toBe(true)
    })
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.workPurpose).toBeNull()
  })

  it('D5：空 selected + 自动判断 + inference on → 可发送（交服务端推断，零本地阻断）', async () => {
    globalModelFixture.purposeInferenceAvailable = true
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    act(() => result.current.scope.toggleSource('src_1'))
    await waitFor(() =>
      expect(editorFixture.setScope).toHaveBeenCalledWith({
        mode: 'selected',
        sourceIds: ['src_1'],
        noteIds: [],
      }),
    )
    // BEH-03：清空最后一份必须用显式 removeSource（toggleSource 保留旧壳
    // 防误触「最后一份不可取消」语义）。
    act(() => result.current.scope.removeSource('src_1'))
    await waitFor(() => expect(editorFixture.snapshot.baseScope.sourceIds).toEqual([]))
    expect(result.current.conversation.scopeBlockedText).toBeNull()

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.workPurpose).toBeNull()
    expect(payload.sourceIds).toEqual([])
    expect((payload.scope as Record<string, unknown>).mode).toBe('selected')
  })

  it('空 selected + inference off → 保持现行本地阻断（不派发）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    act(() => result.current.scope.toggleSource('src_1'))
    await waitFor(() => expect(editorFixture.snapshot.baseScope.sourceIds).toEqual(['src_1']))
    act(() => result.current.scope.removeSource('src_1'))
    await waitFor(() => expect(editorFixture.snapshot.baseScope.sourceIds).toEqual([]))
    expect(result.current.conversation.scopeBlockedText).toBe('research.target.composer.scopeBlocked')

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe('research.target.composer.scopeBlocked')
  })

  it('D6：sendWithPurpose 以显式 exploration 重发同一 query（新请求）', async () => {
    globalModelFixture.purposeInferenceAvailable = true
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    await act(async () => {
      expect(
        await result.current.conversation.sendWithPurpose('Question', 'exploration'),
      ).toBe(true)
    })
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.query).toBe('Question')
    expect(payload.workPurpose).toBe('exploration')
    // 成功后 state 回到自动判断（下一请求默认）。
    expect(result.current.conversation.workPurpose).toBeNull()
  })

  it('发送失败保留显式 purpose（用户可重试/修正，不静默丢意图）', async () => {
    globalModelFixture.purposeInferenceAvailable = true
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    controllerFixture.send.mockResolvedValue({
      status: 'blocked',
      error: { code: 'session_busy', message: 'busy' },
    } as never)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    act(() => result.current.conversation.setWorkPurpose('writing'))
    await act(async () => {
      expect(await result.current.conversation.send('Question')).toBe(false)
    })
    expect(result.current.conversation.workPurpose).toBe('writing')
  })
})

// W2 #1077（BEH-11 / #1013 §2.11）：阅读器「讨论选段」只能经 shell 显式注入的
// getPendingSelection 读取；仅 target==='global' 时随提交写 selection_context，
// 且**不改变**范围/检索载荷（选段来源允许在 scope 外）。
const PENDING_SELECTION = {
  selection: {
    sourceId: 'src_1',
    documentId: 'doc_1',
    documentVersion: 'v1',
    chunkId: 'chunk_1',
    chunkOrdinal: 3,
    pageIdx: 1,
    startOffset: 0,
    endOffset: 5,
    quote: 'quote',
    quoteHash: 'quote_hash',
    contentHash: 'content_hash',
  },
  sourceId: 'src_1',
  sourceTitle: 'Paper One',
  pageIdx: 1,
  chunkOrdinal: 3,
  target: 'global' as const,
}

function usePendingHarness(getPendingSelection: () => unknown) {
  return {
    conversation: useTargetConversation({
      purposeInferenceAvailable: globalModelFixture.purposeInferenceAvailable,
      getPendingSelection: getPendingSelection as never,
    }),
    scope: useResearchScope(),
  }
}

describe('useTargetConversation · W2 #1077 选段 selection_context', () => {
  it('讨论选段后 getSelectionContext 返回 11 键 selection；发送不改变范围载荷', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(() => usePendingHarness(() => PENDING_SELECTION), { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    await waitFor(() => expect(chatFixture.lastOptions?.session).toBeTruthy())

    const session = chatFixture.lastOptions?.session as {
      getSelectionContext?: () => unknown
    }
    expect(session.getSelectionContext?.()).toMatchObject({
      sourceId: 'src_1',
      chunkId: 'chunk_1',
      chunkOrdinal: 3,
      pageIdx: 1,
      quote: 'quote',
    })

    await act(async () => {
      expect(await result.current.conversation.send('Question')).toBe(true)
    })
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    // 选段不并入范围/检索载荷：默认 all、无 source/note ids。
    expect(payload.sourceIds).toEqual([])
    expect(payload.noteIds).toEqual([])
    expect((payload.scope as Record<string, unknown>).mode).toBe('all')
  })

  it('getPendingSelection 变化后读取渲染时刻最新值（ref，不重建 controller）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    let pending: unknown = null
    const { rerender } = renderHook(() => usePendingHarness(() => pending), { wrapper })
    await waitFor(() => expect(chatFixture.lastOptions?.session).toBeTruthy())
    const session = chatFixture.lastOptions?.session as {
      getSelectionContext?: () => unknown
    }
    expect(session.getSelectionContext?.()).toBeNull()

    pending = PENDING_SELECTION
    act(() => rerender())
    await waitFor(() =>
      expect(session.getSelectionContext?.()).toMatchObject({ sourceId: 'src_1' }),
    )
  })

  it('target !== global（来源会话）→ 不携带 selection_context', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const sourcePending = { ...PENDING_SELECTION, target: 'source' as const }
    renderHook(() => usePendingHarness(() => sourcePending), { wrapper })
    await waitFor(() => expect(chatFixture.lastOptions?.session).toBeTruthy())
    const session = chatFixture.lastOptions?.session as {
      getSelectionContext?: () => unknown
    }
    expect(session.getSelectionContext?.()).toBeNull()
  })

  it('未注入 getPendingSelection → 旧行为不变（null）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(() => {
      return {
        conversation: useTargetConversation({
          purposeInferenceAvailable: false,
        }),
      }
    }, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    const session = chatFixture.lastOptions?.session as {
      getSelectionContext?: () => unknown
    }
    expect(session.getSelectionContext?.()).toBeNull()
  })
})

describe('useTargetConversation · #1718 R21/R22 视图代际/位置 flush/跟尾通知', () => {
  it('切换会话前同步调用已注册的 position flush（早于 activate），并递增视图代际', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    const initialGeneration = result.current.conversation.viewGeneration

    const order: string[] = []
    const unregister = result.current.conversation.registerPositionFlush!(() => {
      order.push('flush')
    })
    runtimeFixture.runtime.activate.mockImplementationOnce(() => {
      order.push('activate')
      return true
    })
    act(() => {
      expect(result.current.conversation.openSession(SESSION_REF_2)).toBe(true)
    })
    expect(order).toEqual(['flush', 'activate'])
    expect(result.current.conversation.viewGeneration).toBe((initialGeneration ?? 0) + 1)
    unregister()
  })

  it('成功发送产生一次性跟尾通知：匹配时消费返回 true 并清空；旧代际的迟到通知被拒绝', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    const notice = result.current.conversation.followTailNotice
    expect(notice).not.toBeNull()
    expect(notice?.sessionId).toBe('sess_1')
    expect(notice?.generation).toBe(result.current.conversation.viewGeneration)

    let consumed = false
    act(() => {
      consumed = result.current.conversation.consumeFollowTailNotice!(notice ?? null)
    })
    expect(consumed).toBe(true)
    expect(result.current.conversation.followTailNotice).toBeNull()
    // 一次消费：同一通知再次消费被拒绝。
    let consumedAgain = true
    act(() => {
      consumedAgain = result.current.conversation.consumeFollowTailNotice!(notice ?? null)
    })
    expect(consumedAgain).toBe(false)

    // 第二次发送后立刻切换会话（A→B）：未消费通知失效，迟到的旧通知不可消费。
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    const staleNotice = result.current.conversation.followTailNotice
    expect(staleNotice).not.toBeNull()
    act(() => {
      result.current.conversation.openSession(SESSION_REF_2)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )
    expect(result.current.conversation.followTailNotice).toBeNull()
    let staleConsumed = true
    act(() => {
      staleConsumed =
        result.current.conversation.consumeFollowTailNotice!(staleNotice ?? null)
    })
    expect(staleConsumed).toBe(false)
  })

  it('旧视图代际绑定的锚点写入/位置 flush 被拒绝，当前代际正常写入', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    const staleWrite = result.current.conversation.writeChatAnchor!
    const staleFlush = result.current.conversation.flushPosition!
    const anchor = { messageId: 'm_1', offsetPx: 10, followTail: false }

    act(() => staleWrite(anchor))
    expect(editorFixture.controller.setChatAnchor).toHaveBeenCalledWith(anchor)
    act(() => staleFlush())
    expect(editorFixture.controller.flush).toHaveBeenCalledWith('position')

    act(() => {
      result.current.conversation.openSession(SESSION_REF_2)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )
    editorFixture.controller.setChatAnchor.mockClear()
    editorFixture.controller.flush.mockClear()

    act(() => {
      staleWrite({ messageId: 'm_stale', offsetPx: 0, followTail: true })
      staleFlush()
    })
    expect(editorFixture.controller.setChatAnchor).not.toHaveBeenCalled()
    expect(editorFixture.controller.flush).not.toHaveBeenCalled()

    const currentAnchor = { messageId: 'm_2', offsetPx: 0, followTail: true }
    act(() => {
      result.current.conversation.writeChatAnchor!(currentAnchor)
      result.current.conversation.flushPosition!()
    })
    expect(editorFixture.controller.setChatAnchor).toHaveBeenCalledWith(currentAnchor)
    expect(editorFixture.controller.flush).toHaveBeenCalledWith('position')
  })

  it('F2 旧会话在途发送迟到成功不得覆盖新会话的待消费跟尾通知', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const deferredA = deferred<{ status: 'ok'; value: { turnId: string } }>()
    controllerFixture.send
      .mockImplementationOnce(() => deferredA.promise)
      .mockResolvedValueOnce({ status: 'ok', value: { turnId: 'turn_b' } })

    let sendAPromise!: Promise<boolean>
    await act(async () => {
      sendAPromise = result.current.conversation.send('Question')
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))

    act(() => {
      result.current.conversation.openSession(SESSION_REF_2)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )

    let sentB = false
    await act(async () => {
      sentB = await result.current.conversation.send('Question')
    })
    expect(sentB).toBe(true)
    const noticeB = result.current.conversation.followTailNotice
    expect(noticeB).not.toBeNull()
    expect(noticeB?.sessionId).toBe('sess_2')
    expect(noticeB?.generation).toBe(result.current.conversation.viewGeneration)

    let sentA = false
    await act(async () => {
      deferredA.resolve({ status: 'ok', value: { turnId: 'turn_a' } })
      sentA = await sendAPromise
    })
    expect(sentA).toBe(true)
    // A 的迟到结算不得发布/覆盖 B 的待消费通知；B 仍可被合法消费。
    expect(result.current.conversation.followTailNotice).toEqual(noticeB)
    let consumedB = false
    act(() => {
      consumedB = result.current.conversation.consumeFollowTailNotice!(noticeB ?? null)
    })
    expect(consumedB).toBe(true)
    expect(result.current.conversation.followTailNotice).toBeNull()
  })

  it('F2 同会话快速连发：旧意图迟到成功不得覆盖后发意图的更新跟尾通知', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const deferredA = deferred<{ status: 'ok'; value: { turnId: string } }>()
    const deferredB = deferred<{ status: 'ok'; value: { turnId: string } }>()
    controllerFixture.send
      .mockImplementationOnce(() => deferredA.promise)
      .mockImplementationOnce(() => deferredB.promise)

    let sendAPromise!: Promise<boolean>
    let sendBPromise!: Promise<boolean>
    await act(async () => {
      sendAPromise = result.current.conversation.send('Question')
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await act(async () => {
      sendBPromise = result.current.conversation.send('Question')
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(2))

    // 后发意图 B 先成功：它的通知成为当前待消费通知。
    let sentB = false
    await act(async () => {
      deferredB.resolve({ status: 'ok', value: { turnId: 'turn_b' } })
      sentB = await sendBPromise
    })
    expect(sentB).toBe(true)
    const noticeB = result.current.conversation.followTailNotice
    expect(noticeB).not.toBeNull()
    expect(noticeB?.sessionId).toBe('sess_1')

    // 先发意图 A 后成功：不得覆盖 B 更新意图的通知。
    let sentA = false
    await act(async () => {
      deferredA.resolve({ status: 'ok', value: { turnId: 'turn_a' } })
      sentA = await sendAPromise
    })
    expect(sentA).toBe(true)
    expect(result.current.conversation.followTailNotice).toEqual(noticeB)
    let consumedB = false
    act(() => {
      consumedB = result.current.conversation.consumeFollowTailNotice!(noticeB ?? null)
    })
    expect(consumedB).toBe(true)
    expect(result.current.conversation.followTailNotice).toBeNull()
  })

  it('F2/R22 用户接管后，在途发送迟到成功不得重新发布跟尾通知', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const deferredA = deferred<{ status: 'ok'; value: { turnId: string } }>()
    controllerFixture.send.mockImplementationOnce(() => deferredA.promise)

    let sendAPromise!: Promise<boolean>
    await act(async () => {
      sendAPromise = result.current.conversation.send('Question')
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))

    act(() => {
      result.current.conversation.reportUserScrollTakeover!()
    })
    let sentA = false
    await act(async () => {
      deferredA.resolve({ status: 'ok', value: { turnId: 'turn_a' } })
      sentA = await sendAPromise
    })
    expect(sentA).toBe(true)
    expect(result.current.conversation.followTailNotice).toBeNull()
  })

  it('F2/R22 A→B→A 旧 A 的迟到结算不得作用于新 A 代际', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const deferredA = deferred<{ status: 'ok'; value: { turnId: string } }>()
    controllerFixture.send.mockImplementationOnce(() => deferredA.promise)

    let sendAPromise!: Promise<boolean>
    await act(async () => {
      sendAPromise = result.current.conversation.send('Question')
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))

    act(() => {
      result.current.conversation.openSession(SESSION_REF_2)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )
    act(() => {
      result.current.conversation.openSession(SESSION_REF)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_1'),
    )

    let sentA = false
    await act(async () => {
      deferredA.resolve({ status: 'ok', value: { turnId: 'turn_a' } })
      sentA = await sendAPromise
    })
    expect(sentA).toBe(true)
    expect(result.current.conversation.followTailNotice).toBeNull()
  })
})

describe('useTargetConversation · #1731 HIGH-3 档位冻结/会话恢复', () => {
  function enableDocumentModel(): void {
    globalModelFixture.confirmedModel = {
      model_id: 'model_1',
      display_name: 'Model One',
      entry_context_levels: { chat: ['focused', 'document'] },
      supports_document_context: true,
    }
  }

  it('sendSession 把所选 document 档位随冻结请求一起发出（不回退 focused）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    act(() => result.current.scope.toggleSource('src_1'))
    await waitFor(() => expect(editorFixture.snapshot.baseScope.sourceIds).toEqual(['src_1']))
    act(() => result.current.conversation.setContextLevel('document'))
    expect(result.current.conversation.contextLevel).toBe('document')

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.contextLevel).toBe('document')
    expect((payload.scope as Record<string, unknown>).mode).toBe('selected')
  })

  it('切换会话恢复各自档位：sess_1=document，sess_2=focused，返回 sess_1=document', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    act(() => result.current.conversation.setContextLevel('document'))
    expect(result.current.conversation.contextLevel).toBe('document')

    act(() => {
      expect(result.current.conversation.openSession(SESSION_REF_2)).toBe(true)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )
    expect(result.current.conversation.contextLevel).toBe('focused')

    act(() => {
      expect(result.current.conversation.openSession(SESSION_REF)).toBe(true)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_1'),
    )
    expect(result.current.conversation.contextLevel).toBe('document')
  })

  it('sendWithContextLevel 使用显式冻结档位，不读当前选择（Note 交接重提）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    act(() => result.current.scope.toggleSource('src_1'))
    await waitFor(() => expect(editorFixture.snapshot.baseScope.sourceIds).toEqual(['src_1']))
    expect(result.current.conversation.contextLevel).toBe('focused')

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.sendWithContextLevel('Question', 'document')
    })
    expect(sent).toBe(true)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.contextLevel).toBe('document')
  })

  it('sendWithContextLevel 冻结 document 但范围为 all 时仍阻断（不绕过闸门）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.sendWithContextLevel('Question', 'document')
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe(
      'research.target.composer.contextLevel.allBlocked',
    )
  })

  it('R2-LOW：sendWithContextLevel override 不在 allowed 时归一 focused（不发送未协商档位）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(result.current.conversation.allowedContextLevels).toEqual(['focused'])

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.sendWithContextLevel('Question', 'document')
    })
    expect(sent).toBe(true)
    expect(
      (controllerFixture.send.mock.calls[0][0] as Record<string, unknown>).contextLevel,
    ).toBe('focused')

    await act(async () => {
      await result.current.conversation.sendWithContextLevel('Question', 'workspace' as never)
    })
    expect(
      (controllerFixture.send.mock.calls[1][0] as Record<string, unknown>).contextLevel,
    ).toBe('focused')
  })

  it('retryTurn 走 controller.retryTerminal（不调用 send、不重读 composer 当前档位）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question')
    })
    expect(sent).toBe(true)
    expect(controllerFixture.retryTerminal).toHaveBeenCalledTimes(1)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    const payload = controllerFixture.retryTerminal.mock.calls[0][0] as Record<string, unknown>
    expect(payload.query).toBe('Question')
  })

  it('R1-Retry：历史错误轮 selected.sourceIds 是展示用 document_id，本地拒绝不重发错误 scope', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['src_1'],
        noteIds: ['note_1'],
        singleSourceId: null,
      },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'document',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('R1-Retry：历史错误轮 single 安全重放（sourceIds=[]，singleSourceId 原样）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: {
        mode: 'single',
        sourceIds: [],
        noteIds: [],
        singleSourceId: 'src_1',
      },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'focused',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(true)
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.contextLevel).toBe('focused')
    expect(payload.scope).toEqual({
      mode: 'single',
      sourceIds: [],
      singleSourceId: 'src_1',
    })
    expect(payload.sourceIds).toEqual([])
  })

  it('R1-Retry：历史错误轮 selected 仅 notes（sourceIds=[]）可安全重放', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: [],
        noteIds: ['note_1'],
        singleSourceId: null,
      },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'focused',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(true)
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.scope).toEqual({
      mode: 'selected',
      sourceIds: [],
      singleSourceId: null,
    })
    expect(payload.sourceIds).toEqual([])
    expect(payload.noteIds).toEqual(['note_1'])
  })

  it('R1-Retry：历史错误轮 workspace 档位不降级 focused、不发送', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: {
        mode: 'all',
        sourceIds: [],
        noteIds: [],
        singleSourceId: null,
      },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'workspace',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
  })

  it('HIGH-2：历史错误轮在控制器历史时按 turnId 走 retryTerminal（沿用冻结事实）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    controllerFixture.getSnapshot.mockReturnValue({
      turn: null,
      history: [{
        identity: { turnId: 'turn-old' },
        contextLevel: 'document',
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
      }],
      detailCursor: null,
    } as unknown as ReturnType<typeof controllerFixture.getSnapshot>)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'document',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(true)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(controllerFixture.retryTerminal).toHaveBeenCalledTimes(1)
    const payload = controllerFixture.retryTerminal.mock.calls[0][0] as Record<string, unknown>
    expect(payload.turnId).toBe('turn-old')
    expect(payload.query).toBe('Question')
  })

  it('R2-M1：controller 历史 selected 带展示 document_id 同样本地拒绝（不调用 retryTerminal）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    controllerFixture.getSnapshot.mockReturnValue({
      turn: null,
      history: [{
        identity: { turnId: 'turn-old' },
        contextLevel: 'document',
        scopeSnapshot: {
          mode: 'selected',
          sourceIds: ['doc_1'],
          noteIds: ['note_1'],
          singleSourceId: null,
        },
      }],
      detailCursor: null,
    } as unknown as ReturnType<typeof controllerFixture.getSnapshot>)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['doc_1'],
        noteIds: ['note_1'],
        singleSourceId: null,
      },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'document',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('R2-M1：controller live selected 带展示 document_id 同样本地拒绝（不以 turnId 盲重放）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    controllerFixture.getSnapshot.mockReturnValue({
      turn: {
        identity: { turnId: 'turn-live' },
        contextLevel: 'document',
        scopeSnapshot: {
          mode: 'selected',
          sourceIds: ['doc_1'],
          noteIds: ['note_1'],
          singleSourceId: null,
        },
      },
      history: [],
      detailCursor: null,
    } as unknown as ReturnType<typeof controllerFixture.getSnapshot>)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-live',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['doc_1'],
        noteIds: ['note_1'],
        singleSourceId: null,
      },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'document',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('R2-M2：controller 恢复轮保留 workspace 且安全范围也不允许重试（发送档位不越界）', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    controllerFixture.getSnapshot.mockReturnValue({
      turn: {
        identity: { turnId: 'turn-ws' },
        contextLevel: 'workspace',
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
      },
      history: [],
      detailCursor: null,
    } as unknown as ReturnType<typeof controllerFixture.getSnapshot>)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const restored = {
      id: 'turn-ws',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
      serverMessageId: null,
      generationId: null,
      contextLevel: 'workspace',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    expect(result.current.conversation.canRetryTurn(
      restored as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0],
    )).toBe(false)
    let sent = true
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', restored)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('HIGH-2：无法定位控制器且无冻结范围时明确失败（不静默走当前选择）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))

    const archived = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      scopeSnapshot: null,
      serverMessageId: null,
      generationId: null,
      contextLevel: 'focused',
    } as unknown as Parameters<typeof result.current.conversation.retryTurn>[1]

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.retryTurn('Question', archived)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(controllerFixture.retryTerminal).not.toHaveBeenCalled()
  })

  it('HIGH-2：canRetryTurn 仅在行携带合法冻结档位与范围时为 true', () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    const base = {
      id: 'turn-old',
      role: 'user',
      content: 'Question',
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: 'internal',
      errorMessage: 'boom',
      coverageJobId: null,
      serverMessageId: null,
      generationId: null,
    }
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        scopeSnapshot: { mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null },
        contextLevel: 'document',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(false)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        scopeSnapshot: null,
        contextLevel: 'document',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(false)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        contextLevel: 'focused',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(true)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        scopeSnapshot: { mode: 'single', sourceIds: [], noteIds: [], singleSourceId: 'src_1' },
        contextLevel: 'document',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(true)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        scopeSnapshot: { mode: 'selected', sourceIds: [], noteIds: ['note_1'], singleSourceId: null },
        contextLevel: 'focused',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(true)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        contextLevel: 'workspace',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(false)

    controllerFixture.getSnapshot.mockReturnValue({
      turn: null,
      history: [
        {
          identity: { turnId: 'turn-safe' },
          contextLevel: 'document',
          scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        },
        {
          identity: { turnId: 'turn-selected-doc' },
          contextLevel: 'document',
          scopeSnapshot: {
            mode: 'selected',
            sourceIds: ['doc_1'],
            noteIds: [],
            singleSourceId: null,
          },
        },
        {
          identity: { turnId: 'turn-ws' },
          contextLevel: 'workspace',
          scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        },
      ],
      detailCursor: null,
    } as unknown as ReturnType<typeof controllerFixture.getSnapshot>)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        id: 'turn-safe',
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        contextLevel: 'document',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(true)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        id: 'turn-selected-doc',
        scopeSnapshot: {
          mode: 'selected',
          sourceIds: ['doc_1'],
          noteIds: [],
          singleSourceId: null,
        },
        contextLevel: 'document',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(false)
    expect(
      result.current.conversation.canRetryTurn({
        ...base,
        id: 'turn-ws',
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        contextLevel: 'workspace',
      } as unknown as Parameters<typeof result.current.conversation.canRetryTurn>[0]),
    ).toBe(false)
  })

  it('legacy 发送（无 session runtime）同样携带冻结档位', async () => {
    enableDocumentModel()
    runtimeFixture.available = false
    const { result } = renderHook(useTargetHarness, { wrapper })
    expect(result.current.conversation.sessionWired).toBe(false)

    act(() => result.current.scope.toggleSource('src_1'))
    await waitFor(() => expect(result.current.scope.mode).toBe('selected'))
    act(() => result.current.conversation.setContextLevel('document'))
    expect(result.current.conversation.contextLevel).toBe('document')

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    expect(chatFixture.send).toHaveBeenCalledTimes(1)
    const args = chatFixture.send.mock.calls[0] as unknown[]
    expect(args[6]).toBe('document')
  })
})

describe('useTargetConversation · #1731 F2/R12 服务端水合与意图轮换', () => {
  function enableDocumentModel(): void {
    globalModelFixture.confirmedModel = {
      model_id: 'model_1',
      display_name: 'Model One',
      entry_context_levels: { chat: ['focused', 'document'] },
      supports_document_context: true,
    }
  }

  it('打开既有会话以服务端 editor-state 水合 scope，不把本地偏好写回 editor', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    window.localStorage.setItem(
      scopeStorageKey('user_1', 'proj_1'),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_1'], noteIds: [] }),
    )
    editorFixture.snapshot.baseScope = {
      mode: 'selected',
      sourceIds: ['src_2'],
      singleSourceId: null,
    }
    editorFixture.snapshot.noteIds = ['note_1']

    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.scope.selectedSourceIds).toEqual(['src_2']))
    expect(result.current.scope.mode).toBe('selected')
    expect(result.current.scope.selectedNoteIds).toEqual(['note_1'])
    expect(editorFixture.setScope).not.toHaveBeenCalled()
  })

  it('editor-state 就绪前用户已显式编辑：用户当轮范围优先，不被服务端快照覆盖', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.snapshot.loading = true
    editorFixture.snapshot.baseScope = {
      mode: 'selected',
      sourceIds: ['src_2'],
      singleSourceId: null,
    }

    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    act(() => result.current.scope.toggleSource('src_1'))
    expect(result.current.scope.selectedSourceIds).toEqual(['src_1'])

    editorFixture.snapshot.loading = false
    act(() => rerender())
    await waitFor(() => expect(editorFixture.setScope).toHaveBeenCalled())
    expect(result.current.scope.selectedSourceIds).toEqual(['src_1'])
    expect(editorFixture.setScope).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'selected', sourceIds: ['src_1'] }),
    )
  })

  it('newSession 恢复本地偏好并写入新会话 scope，不继承上一会话服务端范围', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    window.localStorage.setItem(
      scopeStorageKey('user_1', 'proj_1'),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_2'], noteIds: [] }),
    )
    editorFixture.snapshot.baseScope = { mode: 'all', sourceIds: [], singleSourceId: null }

    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    await waitFor(() => expect(result.current.scope.mode).toBe('all'))

    editorFixture.setScope.mockClear()
    await act(async () => {
      await result.current.conversation.newSession()
    })
    expect(result.current.conversation.activeRef?.sessionId).toBe('sess_new')
    // 模拟 editor hook 为新会话异步加载快照（ref 切到新会话）。
    editorFixture.snapshot.ref = { ...SESSION_REF, sessionId: 'sess_new' }
    act(() => rerender())
    await waitFor(() => expect(result.current.scope.mode).toBe('selected'))
    expect(result.current.scope.selectedSourceIds).toEqual(['src_2'])
    await waitFor(() =>
      expect(editorFixture.setScope).toHaveBeenCalledWith({
        mode: 'selected',
        sourceIds: ['src_2'],
        noteIds: [],
      }),
    )
  })

  it('重开已有会话从服务端 turn 恢复冻结 document 档位', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    chatFixture.turns = [{ contextLevel: 'document' }]

    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    await waitFor(() => expect(result.current.conversation.contextLevel).toBe('document'))
  })

  it('重开已有会话在 turn 缺档位时从 sessionCards 的 context_level 恢复 document 档位', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    chatFixture.sessionCards = [{ context_level: 'document', status: 'failed' }]

    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    await waitFor(() => expect(result.current.conversation.contextLevel).toBe('document'))
  })

  it('R12：切换上下文档位实际变化时轮换 draftToken，重复设置同档位不再轮换', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(editorFixture.controller.rotateDraftToken).not.toHaveBeenCalled()

    act(() => result.current.conversation.setContextLevel('document'))
    expect(editorFixture.controller.rotateDraftToken).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.conversation.contextLevel).toBe('document'))
    act(() => result.current.conversation.setContextLevel('document'))
    expect(editorFixture.controller.rotateDraftToken).toHaveBeenCalledTimes(1)

    act(() => result.current.conversation.setContextLevel('focused'))
    expect(editorFixture.controller.rotateDraftToken).toHaveBeenCalledTimes(2)
  })

  it('R12：确认模型实际切换时轮换 draftToken，初始化不轮换', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(editorFixture.controller.rotateDraftToken).not.toHaveBeenCalled())

    globalModelFixture.confirmedModelId = 'model_2'
    act(() => rerender())
    await waitFor(() => expect(editorFixture.controller.rotateDraftToken).toHaveBeenCalledTimes(1))
  })

  it('phase error → 重试 ready：不水合占位 scope，恢复后 selected/Note/context 保留且不写回 editor', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    window.localStorage.setItem(
      scopeStorageKey('user_1', 'proj_1'),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_2'], noteIds: [] }),
    )
    chatFixture.turns = [{ contextLevel: 'document' }]
    editorFixture.snapshot.phase = 'error'
    editorFixture.snapshot.baseScope = { mode: 'all', sourceIds: [], singleSourceId: null }

    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(result.current.scope.selectedSourceIds).toEqual(['src_2'])
    expect(result.current.conversation.contextLevel).toBe('document')
    expect(editorFixture.setScope).not.toHaveBeenCalled()
    expect(editorFixture.controller.rotateDraftToken).not.toHaveBeenCalled()

    editorFixture.snapshot.phase = 'ready'
    editorFixture.snapshot.baseScope = { mode: 'selected', sourceIds: ['src_1'], singleSourceId: null }
    editorFixture.snapshot.noteIds = ['note_1']
    act(() => rerender())
    await waitFor(() => expect(result.current.scope.selectedSourceIds).toEqual(['src_1']))
    expect(result.current.scope.mode).toBe('selected')
    expect(result.current.scope.selectedNoteIds).toEqual(['note_1'])
    expect(result.current.conversation.contextLevel).toBe('document')
    expect(editorFixture.setScope).not.toHaveBeenCalled()
    expect(editorFixture.controller.rotateDraftToken).not.toHaveBeenCalled()
    expect(editorFixture.snapshot.draftToken).toBe('tok_1')
  })

  it('phase blocked：不水合占位 scope，恢复后 single/Note 保留且不写回 editor', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.snapshot.phase = 'blocked'
    editorFixture.snapshot.blocked = true
    editorFixture.snapshot.baseScope = { mode: 'all', sourceIds: [], singleSourceId: null }

    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(editorFixture.setScope).not.toHaveBeenCalled()

    editorFixture.snapshot.phase = 'ready'
    editorFixture.snapshot.blocked = false
    editorFixture.snapshot.singleSourceId = 'src_1'
    editorFixture.snapshot.noteIds = ['note_1']
    act(() => rerender())
    await waitFor(() => expect(result.current.scope.mode).toBe('single'))
    expect(result.current.scope.singlePin?.sourceId).toBe('src_1')
    expect(result.current.scope.selectedNoteIds).toEqual(['note_1'])
    expect(editorFixture.setScope).not.toHaveBeenCalled()
    expect(editorFixture.controller.rotateDraftToken).not.toHaveBeenCalled()
    expect(editorFixture.snapshot.draftToken).toBe('tok_1')
  })

  it('load 后 conflict：不水合占位 scope，ready 后恢复 selected/Note/context 且不写回 editor', async () => {
    enableDocumentModel()
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    window.localStorage.setItem(
      scopeStorageKey('user_1', 'proj_1'),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_2'], noteIds: [] }),
    )
    chatFixture.turns = [{ contextLevel: 'document' }]
    editorFixture.snapshot.phase = 'conflict'
    editorFixture.snapshot.baseScope = { mode: 'all', sourceIds: [], singleSourceId: null }

    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.sessionWired).toBe(true))
    expect(result.current.scope.selectedSourceIds).toEqual(['src_2'])
    expect(result.current.conversation.contextLevel).toBe('document')
    expect(editorFixture.setScope).not.toHaveBeenCalled()

    editorFixture.snapshot.phase = 'ready'
    editorFixture.snapshot.baseScope = { mode: 'selected', sourceIds: ['src_1'], singleSourceId: null }
    editorFixture.snapshot.noteIds = ['note_1']
    act(() => rerender())
    await waitFor(() => expect(result.current.scope.selectedSourceIds).toEqual(['src_1']))
    expect(result.current.scope.mode).toBe('selected')
    expect(result.current.scope.selectedNoteIds).toEqual(['note_1'])
    expect(result.current.conversation.contextLevel).toBe('document')
    expect(editorFixture.setScope).not.toHaveBeenCalled()
    expect(editorFixture.controller.rotateDraftToken).not.toHaveBeenCalled()
    expect(editorFixture.snapshot.draftToken).toBe('tok_1')
  })
})

// ──────────────────────────────────────────────────────────────────────────
// #1768 PR6：自动阅读核心契约（解析/登记/分类/API 流/目标壳 hook 集成）
// 由开发期 core scratch 迁入白名单测试文件，交付前 scratch 已删除。
// ──────────────────────────────────────────────────────────────────────────

const PR6_GATEWAY = 'https://gateway.example.com'
const PR6_PROJECT = 'proj_1'
const PR6_SESSION = 'sess_1'
const PR6_DRAFT = 't_ab3f8b607f50923d7090d1231f6b94a7'
const PR6_INTENT = 'a'.repeat(64)
const PR6_KEY = `s1_${'b'.repeat(64)}`

interface Pr6DiagnosticShape {
  status: string
  reason: string | null
  checkSeq: number
  decisionId: string | null
  unit: string | null
  requiredInput: number | null
  inputBudget: number | null
  bySource: Array<{ sourceId: string; tokens: number | null }>
  reduceBy: number | null
  withoutHistory: Record<string, unknown> | null
  fittingModels: Array<{ modelId: string; inputBudget: number | null }>
  actions: string[]
  readingPlan: {
    version: number
    kind: string
    preferred: string
    mustReadFull: boolean
    missing: Array<{ source_id?: string; label?: string; reason?: string }>
    certainty: string
  }
  retryable: boolean | null
  cause: string | null
  requestId: string | null
}

function pr6Diagnostic(overrides: Record<string, unknown> = {}): Pr6DiagnosticShape {
  return {
    status: 'fit',
    reason: null,
    checkSeq: 1,
    decisionId: 'dec_fit',
    unit: 'tokens',
    requiredInput: 100,
    inputBudget: 100000,
    bySource: [],
    reduceBy: null,
    withoutHistory: null,
    fittingModels: [],
    actions: [],
    readingPlan: {
      version: 1,
      kind: 'full',
      preferred: 'full',
      mustReadFull: false,
      missing: [],
      certainty: 'exact',
    },
    retryable: null,
    cause: null,
    requestId: 'req_fit',
    ...overrides,
  } as Pr6DiagnosticShape
}

function pr6PreflightOk(diagnostic: Pr6DiagnosticShape): Record<string, unknown> {
  return { ok: true, httpStatus: 200, diagnostic }
}

function pr7SwitchOverLimit(overrides: Record<string, unknown> = {}): Pr6DiagnosticShape {
  return pr6Diagnostic({
    status: 'over_limit',
    reason: 'history_only',
    decisionId: 'dec_hist',
    requiredInput: 1200,
    inputBudget: 800,
    bySource: [],
    reduceBy: 400,
    fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
    actions: ['switch_model'],
    ...overrides,
  })
}

function pr7SwitchFit(overrides: Record<string, unknown> = {}): Pr6DiagnosticShape {
  return pr6Diagnostic({
    status: 'fit',
    decisionId: 'dec_switch_fit',
    requiredInput: 100,
    inputBudget: 2000,
    withoutHistory: null,
    fittingModels: [],
    actions: [],
    ...overrides,
  })
}

function pr6Response(status: number, body: unknown, contentType = 'application/json'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': contentType }),
    body: null,
    json: async () => body,
  } as unknown as Response
}

function pr6SseResponse(frames: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }),
    body,
    json: async () => {
      throw new Error('not json')
    },
  } as unknown as Response
}

const PR6_DONE_FRAME =
  'event: done\ndata: {"event_id": 2, "type": "done", "session_id": "sess_1", "completion_status": "success"}\n\n'

const PR6_REF: ResearchSessionRef = {
  domain: 'research',
  kind: 'global',
  projectId: PR6_PROJECT,
  sessionId: PR6_SESSION,
  sourceId: null,
}

function pr6SessionOptions(
  overrides: Partial<ResearchChatSessionStreamOptions> = {},
): ResearchChatSessionStreamOptions {
  return {
    protocol: 'research-session-v1',
    projectId: PR6_PROJECT,
    kind: 'global',
    sessionRef: PR6_REF,
    request: { query: 'q', model_id: 'm-test' },
    contextLevel: 'document',
    editorRevision: 4,
    draftToken: PR6_DRAFT,
    editorIntentHash: PR6_INTENT,
    idempotencyKey: PR6_KEY,
    onEvent: () => {},
    ...overrides,
  }
}

function pr6InstallFetch(...responses: Response[]): ReturnType<typeof vi.fn> {
  const queue = [...responses]
  const fetchMock = vi.fn(() => {
    const next = queue.shift()
    if (next === undefined) throw new Error('fetch called more times than expected')
    return Promise.resolve(next)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('PR6 自动阅读 · 解析器与登记表', () => {
  it('parsePreflightDiagnostic 接受 fit 且保留 PR7 数据，拒绝非法状态', () => {
    const ok = parsePreflightDiagnostic({
      status: 'fit',
      preflight_version: 'auto-reading-preflight-v1',
      request_id: 'req_1',
      check_seq: 1,
      retryable: false,
      without_history: { status: 'requires_choice', required_input: 12, input_budget: 10, reduce_by: 2 },
      fitting_models: [{ model_id: 'm2', input_budget: 20 }],
    })
    expect(ok).not.toBeNull()
    expect(ok?.status).toBe('fit')
    expect(ok?.withoutHistory?.status).toBe('requires_choice')
    expect(ok?.fittingModels?.[0]?.modelId).toBe('m2')
    expect(parsePreflightDiagnostic({ status: 'hi' })).toBeNull()
    expect(parsePreflightDiagnostic(null)).toBeNull()
  })

  it('clarification / lookup detail 解析器拒绝错误形状', () => {
    const clar = parseClarificationStatus({
      status: 'clarification_required',
      clarification_id: 'clr_1',
      question: 'Which?',
      fields: ['axes'],
      request_id: 'req_1',
      retryable: false,
    })
    expect(clar?.clarificationId).toBe('clr_1')
    expect(
      parseClarificationStatus({
        status: 'clarification_required',
        clarification_id: 'clr_1',
        question: 'Which?',
        fields: 'axes',
      }),
    ).toBeNull()
    expect(
      parseLookupAutoReadingDetail({
        code: 'research_auto_reading_missing_required',
        reason: null,
        preflight: null,
      }),
    ).not.toBeNull()
    expect(parseLookupAutoReadingDetail({ code: '' })).toBeNull()
    expect(parseLookupAutoReadingDetail({})).toBeNull()
  })

  it('registerAutoReadingSubmission 可登记/注销 lookup meta', () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
    })
    const lookup = {
      projectId: PR6_PROJECT,
      target: { kind: 'global' as const },
      sessionId: PR6_SESSION,
      draftToken: PR6_DRAFT,
    }
    expect(getAutoReadingMetaForLookup(lookup)).not.toBeNull()
    unregister()
    expect(getAutoReadingMetaForLookup(lookup)).toBeNull()
  })

  it('parseSubmissionResponse 接受/拒绝可选 detail 形状', () => {
    const base = {
      session_ref: {
        domain: 'research',
        kind: 'global',
        project_id: PR6_PROJECT,
        session_id: PR6_SESSION,
        source_id: null,
      },
      draft_token: PR6_DRAFT,
      idempotency_key: PR6_KEY,
      acceptance_state: 'not_observed',
      generation_id: null,
      generation_state: null,
      accepted_editor_revision: null,
      editor_intent_hash: null,
      submitted_draft_text: null,
      context_report: null,
    }
    expect(parseSubmissionResponse(base).ok).toBe(true)
    expect(
      parseSubmissionResponse({
        ...base,
        detail: { code: 'research_auto_reading_missing_required', reason: null, preflight: null },
      }).ok,
    ).toBe(true)
    expect(parseSubmissionResponse({ ...base, detail: { reason: 'x' } }).ok).toBe(false)
    expect(parseSubmissionResponse({ ...base, detail: 'bad' }).ok).toBe(false)
  })

  it.each([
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
  ])('classifySubmissionFailure(%s) → not_accepted（422/200 均适用）', (code) => {
    expect(classifySubmissionFailure({ status: 422, code })).toBe('not_accepted')
    expect(classifySubmissionFailure({ status: 200, code })).toBe('not_accepted')
  })

  it('classifySubmissionFailure：409 优先级不变，acceptance 仍最先生效', () => {
    expect(classifySubmissionFailure({ status: 409, code: 'clarification_stale' })).toBe('not_accepted')
    expect(classifySubmissionFailure({ status: 409, code: 'generation_in_progress' })).toBe('unknown')
    expect(
      classifySubmissionFailure({ status: 409, code: 'clarification_stale', acceptance: 'unknown' }),
    ).toBe('unknown')
  })
})

describe('PR6 自动阅读 · getChatPreflight', () => {
  const okBody = {
    status: 'fit',
    preflight_version: 'auto-reading-preflight-v1',
    request_id: 'req_1',
    check_seq: 1,
    retryable: false,
  }
  type PreflightResult = {
    ok: boolean
    httpStatus: number | null
    code?: string
    retryable?: boolean
    message?: string | null
  }
  const callPreflight = (
    input: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<PreflightResult> => {
    expect(preflightFixture.actual).not.toBeNull()
    return preflightFixture.actual!(input, options) as Promise<PreflightResult>
  }
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('200 ok 返回诊断，apiClient 携带自动阅读/契约/JSON 头', async () => {
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ status: 200, data: okBody } as never)
    const result = await callPreflight({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      body: { query: 'q', model_id: 'm', check_seq: 1 },
    })
    expect(result.ok).toBe(true)
    const [path, body, config] = post.mock.calls[0] as unknown as [
      string,
      unknown,
      { headers: Record<string, string> },
    ]
    expect(path).toContain('/chat/sessions/sess_1/preflight')
    expect(body).toEqual({ query: 'q', model_id: 'm', check_seq: 1 })
    expect(config.headers['X-Research-Auto-Reading']).toBe('v1')
    expect(config.headers['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(config.headers['Content-Type']).toBe('application/json')
  })

  it('契约头跟随会话类型（source_scope → c05-v1，无 → v1）', async () => {
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ status: 200, data: okBody } as never)
    await callPreflight({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      body: { query: 'q', model_id: 'm', check_seq: 1, source_scope: { mode: 'all' } },
    })
    const [, , config] = post.mock.calls[0] as unknown as [string, unknown, { headers: Record<string, string> }]
    expect(config.headers['X-Research-Contract']).toBe('c05-v1')
    await callPreflight({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      body: { query: 'q', model_id: 'm', check_seq: 2 },
    })
    const [, , config2] = post.mock.calls[1] as unknown as [string, unknown, { headers: Record<string, string> }]
    expect(config2.headers['X-Research-Contract']).toBe('v1')
  })

  it('200 非法体 → invalid_preflight_response', async () => {
    vi.spyOn(apiClient, 'post').mockResolvedValue({ status: 200, data: { nope: 1 } } as never)
    const result = await callPreflight({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      body: { query: 'q', model_id: 'm', check_seq: 1 },
    })
    expect(result).toEqual({
      ok: false,
      httpStatus: 200,
      code: 'invalid_preflight_response',
      retryable: false,
      message: null,
    })
  })

  it('网络错误重试耗尽 → network_error', async () => {
    const post = vi.spyOn(apiClient, 'post').mockRejectedValue(new Error('offline'))
    const sleep = vi.fn(async () => {})
    const result = await callPreflight(
      { projectId: PR6_PROJECT, sessionId: PR6_SESSION, body: { query: 'q', model_id: 'm', check_seq: 1 } },
      { retryDelaysMs: [1, 2, 3], sleep },
    )
    expect(post).toHaveBeenCalledTimes(4)
    expect(sleep).toHaveBeenCalledTimes(3)
    expect(result).toEqual({
      ok: false,
      httpStatus: null,
      code: 'network_error',
      retryable: true,
      message: 'offline',
    })
  })

  it('503 retryable 重试；503 非 retryable/409 不重试', async () => {
    const post = vi
      .spyOn(apiClient, 'post')
      .mockResolvedValueOnce({
        status: 503,
        data: { detail: { code: 'preflight_unavailable', retryable: true } },
      } as never)
      .mockResolvedValueOnce({ status: 200, data: okBody } as never)
    const sleep = vi.fn(async () => {})
    const ok = await callPreflight(
      { projectId: PR6_PROJECT, sessionId: PR6_SESSION, body: { query: 'q', model_id: 'm', check_seq: 7 } },
      { retryDelaysMs: [1], sleep },
    )
    expect(post).toHaveBeenCalledTimes(2)
    expect(ok.ok).toBe(true)

    vi.spyOn(apiClient, 'post').mockReset()
    const post2 = vi.spyOn(apiClient, 'post').mockResolvedValue({
      status: 409,
      data: { detail: { code: 'clarification_stale', retryable: true } },
    } as never)
    const bad = await callPreflight(
      { projectId: PR6_PROJECT, sessionId: PR6_SESSION, body: { query: 'q', model_id: 'm', check_seq: 8 } },
      { retryDelaysMs: [1, 1, 1], sleep },
    )
    expect(post2).toHaveBeenCalledTimes(1)
    expect(bad).toEqual({
      ok: false,
      httpStatus: 409,
      code: 'clarification_stale',
      retryable: true,
      message: null,
    })
  })

  it('abort 不重试', async () => {
    const controller = new AbortController()
    const err = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const post = vi.spyOn(apiClient, 'post').mockRejectedValue(err)
    const result = await callPreflight(
      { projectId: PR6_PROJECT, sessionId: PR6_SESSION, body: { query: 'q', model_id: 'm', check_seq: 9 } },
      { signal: controller.signal, retryDelaysMs: [1, 1, 1], sleep: async () => {} },
    )
    expect(post).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    expect(result.httpStatus).toBeNull()
  })
})

describe('PR6 自动阅读 · openResearchChatStream / getChatSubmission', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_RD_EMBEDDED_MODE', '1')
    vi.stubEnv('NEXT_PUBLIC_RD_GATEWAY_URL', PR6_GATEWAY)
    setResearchToken('research.jwt', 9999999999)
  })
  afterEach(() => {
    clearResearchToken()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('200 状态体（clarification_required）经 onHttpError 上报，不产生协议错误', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
      clarification: { id: 'clr_1', answer: 'axes' },
    })
    try {
      pr6InstallFetch(
        pr6Response(200, {
          status: 'clarification_required',
          clarification_id: 'clr_1',
          question: 'Which?',
          fields: ['axes'],
          request_id: 'req_1',
          retryable: false,
        }),
      )
      const httpErrors: Array<[number, unknown]> = []
      const protocolErrors: string[] = []
      await new Promise<void>((resolve) => {
        openResearchChatStream(
          pr6SessionOptions({
            onHttpError: (status, body) => {
              httpErrors.push([status, body])
              resolve()
            },
            onProtocolError: (reason) => {
              protocolErrors.push(reason)
              resolve()
            },
          }),
        )
      })
      expect(protocolErrors).toEqual([])
      expect(httpErrors).toHaveLength(1)
      expect(httpErrors[0][0]).toBe(200)
      const detail = (httpErrors[0][1] as { detail: Record<string, unknown> }).detail
      expect(detail.code).toBe('clarification_required')
      expect(detail.acceptance).toBe('not_accepted')
      expect(readAutoReadingOutcome(PR6_KEY)?.clarification?.clarificationId).toBe('clr_1')
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('状态体拦截仅限 200：202 JSON clarification 体不被识别为自动阅读结果', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
    })
    try {
      pr6InstallFetch(
        pr6Response(202, {
          status: 'clarification_required',
          clarification_id: 'clr_1',
          question: 'Which?',
          fields: ['axes'],
          request_id: 'req_1',
          retryable: false,
        }),
      )
      const protocolErrors: string[] = []
      const httpErrors: Array<[number, unknown]> = []
      await new Promise<void>((resolve) => {
        openResearchChatStream(
          pr6SessionOptions({
            onHttpError: (status, body) => {
              httpErrors.push([status, body])
              resolve()
            },
            onProtocolError: (reason) => {
              protocolErrors.push(reason)
              resolve()
            },
            onEnd: () => resolve(),
          }),
        )
      })
      expect(protocolErrors.length + httpErrors.length).toBeGreaterThanOrEqual(1)
      expect(readAutoReadingOutcome(PR6_KEY)).toBeNull()
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('503 retryable 以同一提交重试；body 去 context_level 加 decision_id 并带头', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
      decisionId: 'dec_1',
    })
    try {
      const fetchMock = pr6InstallFetch(
        pr6Response(503, { detail: { code: 'auto_reading_preflight_unavailable', retryable: true } }),
        pr6Response(503, { detail: { code: 'auto_reading_preflight_unavailable', retryable: true } }),
        pr6SseResponse([PR6_DONE_FRAME]),
      )
      const events: string[] = []
      let protocolError: string | null = null
      await new Promise<void>((resolve) => {
        openResearchChatStream(
          pr6SessionOptions({
            autoReadingRetryDelaysMs: [1, 1],
            onEvent: (event) => events.push(event.type),
            onProtocolError: (reason) => {
              protocolError = reason
              resolve()
            },
            onEnd: () => resolve(),
          }),
        )
      })
      expect(protocolError).toBeNull()
      expect(events).toEqual(['done'])
      expect(fetchMock).toHaveBeenCalledTimes(3)
      const calls = fetchMock.mock.calls as Array<[string, RequestInit]>
      expect(calls[0][1].body).toBe(calls[1][1].body)
      const headers = calls[0][1].headers as Record<string, string>
      expect(headers['X-Research-Auto-Reading']).toBe('v1')
      const body = JSON.parse(String(calls[0][1].body)) as Record<string, unknown>
      expect(body.context_level).toBeUndefined()
      expect(body.decision_id).toBe('dec_1')
      expect(body.clarification_id).toBeUndefined()
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('503 非 retryable 不重试且只上报一次', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
    })
    try {
      const fetchMock = pr6InstallFetch(
        pr6Response(503, { detail: { code: 'session_store_unavailable', retryable: false } }),
      )
      const httpErrors: Array<[number, unknown]> = []
      await new Promise<void>((resolve) => {
        openResearchChatStream(
          pr6SessionOptions({
            autoReadingRetryDelaysMs: [1, 1, 1],
            onHttpError: (status, body) => {
              httpErrors.push([status, body])
              resolve()
            },
          }),
        )
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(httpErrors).toHaveLength(1)
      expect(httpErrors[0][0]).toBe(503)
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('422 detail.preflight 记录 preflight_rejected outcome 并只上报一次', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
    })
    try {
      const body422 = {
        detail: {
          code: 'context_limit_exceeded',
          reason: 'documents_total',
          retryable: false,
          request_id: 'req_422',
          preflight: {
            status: 'over_limit',
            reason: 'documents_total',
            request_id: 'req_422',
            check_seq: 2,
            retryable: false,
            reduce_by: 120,
            by_source: [{ source_id: 'src_1', tokens: 300 }],
            reading_plan: {
              version: 1,
              kind: 'full',
              preferred: 'full',
              must_read_full: true,
              missing: [{ source_id: 'src_1', label: 'Doc 1', reason: 'not_read' }],
              certainty: 'known',
            },
          },
        },
      }
      const fetchMock = pr6InstallFetch(pr6Response(422, body422))
      const httpErrors: Array<[number, unknown]> = []
      await new Promise<void>((resolve) => {
        openResearchChatStream(
          pr6SessionOptions({
            autoReadingRetryDelaysMs: [1, 1, 1],
            onHttpError: (status, body) => {
              httpErrors.push([status, body])
              resolve()
            },
          }),
        )
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(httpErrors).toHaveLength(1)
      expect(httpErrors[0][0]).toBe(422)
      const outcome = readAutoReadingOutcome(PR6_KEY)
      expect(outcome?.kind).toBe('preflight_rejected')
      expect(outcome?.code).toBe('context_limit_exceeded')
      expect(outcome?.reason).toBe('documents_total')
      expect(outcome?.httpStatus).toBe(422)
      expect(outcome?.preflight?.status).toBe('over_limit')
      expect(outcome?.missing[0]?.source_id).toBe('src_1')
      expect(outcome?.requestId).toBe('req_422')
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('422/503 无 preflight 的 clarification_* 错误也记录 preflight_rejected（无 preflight/missing）', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
      clarification: { id: 'clr_1', answer: 'axes' },
    })
    try {
      for (const status of [422, 503]) {
        clearAutoReadingOutcome(PR6_KEY)
        pr6InstallFetch(
          pr6Response(status, {
            detail: { code: 'clarification_stale', reason: 'stale', retryable: false, request_id: `req_${status}` },
          }),
        )
        const httpErrors: Array<[number, unknown]> = []
        await new Promise<void>((resolve) => {
          openResearchChatStream(
            pr6SessionOptions({
              autoReadingRetryDelaysMs: [1],
              onHttpError: (code, body) => {
                httpErrors.push([code, body])
                resolve()
              },
            }),
          )
        })
        expect(httpErrors).toHaveLength(1)
        expect(httpErrors[0][0]).toBe(status)
        const outcome = readAutoReadingOutcome(PR6_KEY)
        expect(outcome?.kind).toBe('preflight_rejected')
        expect(outcome?.httpStatus).toBe(status)
        expect(outcome?.code).toBe('clarification_stale')
        expect(outcome?.preflight).toBeNull()
        expect(outcome?.missing).toEqual([])
      }
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('澄清回答提交永不携带 decision_id', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
      decisionId: 'dec_should_not_send',
      clarification: { id: 'clr_1', answer: 'axes' },
    })
    try {
      const fetchMock = pr6InstallFetch(pr6SseResponse([PR6_DONE_FRAME]))
      await new Promise<void>((resolve) => {
        openResearchChatStream(
          pr6SessionOptions({
            onEnd: () => resolve(),
            onProtocolError: () => resolve(),
          }),
        )
      })
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      expect(body.clarification_id).toBe('clr_1')
      expect(body.clarification_answer).toBe('axes')
      expect(body.decision_id).toBeUndefined()
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
    }
  })

  it('getChatSubmission 附带自动阅读头，并把 lookup detail.preflight 记录为 lookup_service_rejected', async () => {
    const unregister = registerAutoReadingSubmission({
      projectId: PR6_PROJECT,
      sessionId: PR6_SESSION,
      target: { kind: 'global' },
      draftToken: PR6_DRAFT,
      idempotencyKey: PR6_KEY,
    })
    try {
      const get = vi.spyOn(apiClient, 'get').mockResolvedValue({
        status: 200,
        data: {
          detail: {
            code: 'context_limit_exceeded',
            reason: 'service_rejected',
            preflight: {
              status: 'over_limit',
              reason: 'service_rejected',
              request_id: 'req_lookup',
              check_seq: 3,
              retryable: false,
              reduce_by: 50,
            },
          },
        },
      } as never)
      const raw = await getChatSubmission(PR6_PROJECT, { kind: 'global' }, PR6_SESSION, PR6_DRAFT)
      expect(raw).toHaveProperty('detail')
      const [, config] = get.mock.calls[0] as unknown as [
        string,
        { headers: Record<string, string> },
      ]
      expect(config.headers['X-Research-Auto-Reading']).toBe('v1')
      expect(config.headers['X-Research-Session-Contract']).toBe('research-session-v1')
      const outcome = readAutoReadingOutcome(PR6_KEY)
      expect(outcome?.kind).toBe('lookup_service_rejected')
      expect(outcome?.code).toBe('context_limit_exceeded')
      expect(outcome?.reason).toBe('service_rejected')
      expect(outcome?.preflight?.status).toBe('over_limit')
      expect(outcome?.httpStatus).toBeNull()
    } finally {
      unregister()
      clearAutoReadingOutcome(PR6_KEY)
      vi.restoreAllMocks()
    }
  })
})


async function pr6EnterClarification(
  result: { current: ReturnType<typeof useTargetHarness> },
  clarificationId = 'clr_1',
  question = 'Which?',
): Promise<void> {
  let sent = false
  await act(async () => {
    sent = await result.current.conversation.send('Question')
  })
  expect(sent).toBe(true)
  act(() => {
    recordAutoReadingOutcome(
      { idempotencyKey: 'sub_key_1' },
      {
        kind: 'clarification_required',
        httpStatus: 200,
        code: 'clarification_required',
        reason: null,
        preflight: null,
        missing: [],
        clarification: {
          status: 'clarification_required',
          clarificationId,
          question,
          fields: ['axes'],
          candidates: [],
          axes: [],
          requestId: 'req_1',
          retryable: false,
        },
        unresolved: null,
        retryable: false,
        requestId: 'req_1',
        draftToken: 'tok_1',
        idempotencyKey: 'sub_key_1',
      },
    )
  })
  await waitFor(() =>
    expect(result.current.conversation.autoReading!.notice?.kind).toBe('clarification'),
  )
  expect(result.current.conversation.autoReading!.primary.kind).toBe('answer')
}

describe('PR6 自动阅读 · 目标壳 hook 集成', () => {
  it('P7：弹窗内改选资料复用旧 decision_id 得 409 后丢弃并重试一次，apply 以无 decision 发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const dialogInputs: Array<Record<string, unknown>> = []
    preflightFixture.handler = async (input: unknown) => {
      const record = input as { body?: Record<string, unknown> }
      const body = record.body ?? {}
      const scope = body.source_scope as { mode?: string } | undefined
      if (body.decision_id !== undefined || (scope?.mode !== undefined && scope.mode !== 'all')) {
        dialogInputs.push(body)
        if (body.decision_id !== undefined) {
          // PR4：decision 绑定 scope_mode，all→selected 后旧 decision_id 判定过时。
          return {
            ok: false,
            httpStatus: 409,
            code: 'reading_decision_stale',
            retryable: false,
            message: null,
          }
        }
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'unknown',
            reason: 'capacity_unknown',
            decisionId: null,
            actions: [],
            bySource: [],
            readingPlan: null,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_over',
          actions: ['adjust_sources'],
          reduceBy: 100,
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    controllerFixture.send.mockImplementation((async () => {
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
      return { status: 'ok' as const, value: { turnId: 'turn_1' } }
    }) as never)

    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(false)

    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() => expect(dialogInputs).toHaveLength(2))
    const [firstDialogInput, retryDialogInput] = dialogInputs
    expect(firstDialogInput.decision_id).toBe('dec_over')
    expect(
      (firstDialogInput.source_scope as { mode?: string }).mode,
    ).toBe('selected')
    expect(retryDialogInput.decision_id).toBeUndefined()
    expect(
      (retryDialogInput.source_scope as { mode?: string }).mode,
    ).toBe('selected')
    expect(Number(retryDialogInput.check_seq)).toBeGreaterThan(
      Number(firstDialogInput.check_seq),
    )
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    expect(result.current.conversation.autoReading!.dialog?.failed).toBe(false)
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    expect(result.current.conversation.autoReading!.dialog?.hint).toBe(
      'research.target.autoReading.hint.selectionPending',
    )

    await act(async () => {
      result.current.conversation.autoReading!.dialog?.onApply()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.query).toBe('Question')
    expect((payload.scope as { mode?: string }).mode).toBe('selected')
    expect(submittedMetas[0]?.decisionId).toBeNull()
    expect(submittedMetas[0]?.clarification).toBeNull()
    expect(editorFixture.snapshot.draftText).toBe('Question')
  })

  it('弹窗内试算仍有效（200 fit）：apply 携带新 decision_id 发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    // LOW-C：从已选范围的弹窗打开，避免用 all→selected 撞 PR4 context_identity
    // 却让 mock 仍返回 fit 的失真场景；此处 server 判定旧 decision 仍可复用并给新 id。
    editorFixture.snapshot.baseScope = {
      mode: 'selected',
      sourceIds: ['src_1', 'src_2'],
      singleSourceId: null,
    }
    const dialogInputs: Array<Record<string, unknown>> = []
    preflightFixture.handler = async (input: unknown) => {
      const record = input as { body?: Record<string, unknown> }
      const body = record.body ?? {}
      if (body.decision_id === 'dec_over') {
        dialogInputs.push(body)
        return pr6PreflightOk(
          pr6Diagnostic({ status: 'fit', decisionId: 'dec_fit_after_toggle' }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_over',
          actions: ['adjust_sources'],
          reduceBy: 100,
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    controllerFixture.send.mockImplementation((async () => {
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
      return { status: 'ok' as const, value: { turnId: 'turn_1' } }
    }) as never)
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() => expect(dialogInputs).toHaveLength(1))
    expect(dialogInputs[0].decision_id).toBe('dec_over')
    expect((dialogInputs[0].source_scope as { mode?: string }).mode).toBe('selected')
    expect((dialogInputs[0].source_scope as { source_ids?: string[] }).source_ids).toEqual([
      'src_1',
    ])
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    expect(result.current.conversation.autoReading!.dialog?.hint).toBeNull()
    await act(async () => {
      result.current.conversation.autoReading!.dialog?.onApply()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    expect(submittedMetas[0]?.decisionId).toBe('dec_fit_after_toggle')
  })

  it('LOW-A：清空全部暂选不发预检、禁用 apply 并提示；重新勾选仍按新操作不带 decision_id', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const record = input as { body?: Record<string, unknown> }
      const body = record.body ?? {}
      const scope = body.source_scope as { mode?: string } | undefined
      if (body.decision_id !== undefined) {
        if (scope?.mode === 'selected') {
          return {
            ok: false,
            httpStatus: 409,
            code: 'reading_decision_stale',
            retryable: false,
            message: null,
          }
        }
        return pr6PreflightOk(
          pr6Diagnostic({ status: 'fit', decisionId: 'dec_fit_reuse' }),
        )
      }
      if (scope?.mode === 'selected') {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'unknown',
            reason: 'capacity_unknown',
            decisionId: null,
            actions: [],
            bySource: [],
            readingPlan: null,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_over',
          actions: ['adjust_sources'],
          reduceBy: 100,
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    controllerFixture.send.mockImplementation((async () => {
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
      return { status: 'ok' as const, value: { turnId: 'turn_1' } }
    }) as never)
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    expect(result.current.conversation.autoReading!.dialog?.hint).toBe(
      'research.target.autoReading.hint.selectionPending',
    )
    const callsBeforeEmpty = preflightFixture.calls.length
    const setDraftCallsBefore = editorFixture.setDraftText.mock.calls.length

    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(false),
    )
    const emptyDialog = result.current.conversation.autoReading!.dialog!
    expect(emptyDialog.notChecked).toBe(true)
    expect(emptyDialog.hint).toBe('research.target.autoReading.hint.selectionEmpty')
    expect(preflightFixture.calls.length).toBe(callsBeforeEmpty)
    act(() => {
      emptyDialog.onApply()
    })
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(editorFixture.setDraftText.mock.calls.length).toBe(setDraftCallsBefore)

    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    const lastCall = preflightFixture.calls[preflightFixture.calls.length - 1] as {
      body?: Record<string, unknown>
    }
    expect(lastCall.body?.decision_id).toBeUndefined()
    expect((lastCall.body?.source_scope as { source_ids?: string[] }).source_ids).toEqual([
      'src_2',
    ])
    expect(result.current.conversation.autoReading!.dialog?.hint).toBe(
      'research.target.autoReading.hint.selectionPending',
    )
    await act(async () => {
      result.current.conversation.autoReading!.dialog?.onApply()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    expect(submittedMetas[0]?.decisionId).toBeNull()
  })

  it('LOW-B：409 后无 decision 重试失败 → failed/apply 禁用；再切源不回退旧 decision_id', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    let allNoDecisionCalls = 0
    preflightFixture.handler = async (input: unknown) => {
      const record = input as { body?: Record<string, unknown> }
      const body = record.body ?? {}
      const scope = body.source_scope as { mode?: string } | undefined
      if (body.decision_id !== undefined) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'reading_decision_stale',
          retryable: false,
          message: null,
        }
      }
      if (scope?.mode === 'selected') {
        return {
          ok: false,
          httpStatus: 400,
          code: 'invalid_request',
          retryable: false,
          message: null,
        }
      }
      allNoDecisionCalls += 1
      if (allNoDecisionCalls === 1) {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'over_limit',
            reason: 'documents_total',
            decisionId: 'dec_over',
            actions: ['adjust_sources'],
            reduceBy: 100,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'unknown',
          reason: 'capacity_unknown',
          decisionId: null,
          actions: [],
          bySource: [],
          readingPlan: null,
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.failed).toBe(true),
    )
    const failedDialog = result.current.conversation.autoReading!.dialog!
    expect(failedDialog.applyEnabled).toBe(false)
    expect(failedDialog.hint).toBeNull()
    const decisionIds = preflightFixture.calls.map(
      (call) => (call as { body?: Record<string, unknown> }).body?.decision_id,
    )
    // 初始预检 -> 带旧 decision 试算(409) -> 重试(无 decision、400 失败)；重试不带旧 id。
    expect(decisionIds).toEqual([undefined, 'dec_over', undefined])

    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    const lastCall = preflightFixture.calls[preflightFixture.calls.length - 1] as {
      body?: Record<string, unknown>
    }
    expect(lastCall.body?.decision_id).toBeUndefined()
    expect((lastCall.body?.source_scope as { mode?: string }).mode).toBe('all')
    expect(result.current.conversation.autoReading!.dialog?.hint).toBe(
      'research.target.autoReading.hint.selectionPending',
    )
  })

  it('P8：422 preflight_rejected 回填主输入区诊断并开弹窗；取消后主按钮沿用 decision_id 且不再提交', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const missing = [{ source_id: 'src_1', label: 'Doc 1', reason: 'not_read' }]
    const overLimit = pr6Diagnostic({
      status: 'over_limit',
      reason: 'documents_total',
      decisionId: 'dec_422',
      actions: ['adjust_sources'],
      reduceBy: 120,
      bySource: [{ sourceId: 'src_1', tokens: 300 }],
      readingPlan: {
        version: 1,
        kind: 'full',
        preferred: 'full',
        mustReadFull: true,
        missing,
        certainty: 'known',
      },
    })
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'context_limit_exceeded',
          reason: 'documents_total',
          preflight: overLimit as never,
          missing: missing as never,
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_422',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'context_limit_exceeded' } }
    }) as never)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)

    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    expect(result.current.conversation.autoReading!.dialog?.description).toBe('missingRequired')
    // 弹窗因 missing 立即以已判定 decision_id 重新预检（handler 默认返回 fit）。
    await waitFor(() =>
      expect(
        preflightFixture.calls.some(
          (call) =>
            ((call as { body?: Record<string, unknown> }).body?.decision_id) === 'dec_422',
        ),
      ).toBe(true),
    )

    act(() => {
      result.current.conversation.autoReading!.dialog?.onCancel()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    // P8 回填：主按钮按已知缺资料/超限提示，不再处于 checking/unavailable。
    expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.autoReading.hint.missingRequired',
    )
    expect(result.current.conversation.autoReading!.notice?.kind).toBe('missing')

    const sendCallsBefore = controllerFixture.send.mock.calls.length
    const preflightCallsBefore = preflightFixture.calls.length
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    await waitFor(() =>
      expect(preflightFixture.calls.length).toBeGreaterThan(preflightCallsBefore),
    )
    const lastInput = preflightFixture.calls[preflightFixture.calls.length - 1] as {
      body?: Record<string, unknown>
    }
    expect(lastInput.body?.decision_id).toBe('dec_422')
    expect(controllerFixture.send.mock.calls.length).toBe(sendCallsBefore)
  })

  it('cleared 清稿后登记移入 retained：断线查回 lookup_service_rejected 仍归并到弹窗', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    const operationId = payload.operationId as string
    const session = chatFixture.lastOptions?.session as {
      onClearAfterSubmission: (receipt: unknown, op: string) => void
    }
    await act(async () => {
      session.onClearAfterSubmission(
        { ref: SESSION_REF, draftToken: 'tok_1', editorRevision: 3 },
        operationId,
      )
    })
    await waitFor(() =>
      expect(controllerFixture.notifyClearSettled).toHaveBeenCalledWith(operationId, 'cleared'),
    )
    // cleared 后提交登记移入 retained lookup 映射（断线查回仍可归并）。
    const lookup = {
      projectId: PR6_PROJECT,
      target: { kind: 'global' as const },
      sessionId: PR6_SESSION,
      draftToken: 'tok_1',
    }
    expect(getAutoReadingMetaForLookup(lookup)).not.toBeNull()
    act(() => {
      recordAutoReadingOutcome(
        { lookup },
        {
          kind: 'lookup_service_rejected',
          httpStatus: null,
          code: 'context_limit_exceeded',
          reason: 'service_rejected',
          preflight: pr6Diagnostic({
            status: 'over_limit',
            reason: 'service_rejected',
            decisionId: 'dec_lookup',
            reduceBy: 50,
          }) as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_lookup',
          draftToken: 'tok_1',
          idempotencyKey: null,
        },
      )
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.description).toBe('serviceRejected'),
    )
    // 结果消费后 retained lookup 映射已释放。
    expect(getAutoReadingMetaForLookup(lookup)).toBeNull()
  })

  it('澄清回答提交收到 422 clarification_stale（无 preflight）→ 清旧澄清、保留草稿', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })

    let sent = false
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(true)
    act(() => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'clarification_required',
          httpStatus: 200,
          code: 'clarification_required',
          reason: null,
          preflight: null,
          missing: [],
          clarification: {
            status: 'clarification_required',
            clarificationId: 'clr_1',
            question: 'Which?',
            fields: ['axes'],
            candidates: [],
            axes: [],
            requestId: 'req_1',
            retryable: false,
          },
          unresolved: null,
          retryable: false,
          requestId: 'req_1',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.notice?.kind).toBe('clarification'),
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('answer')

    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    editorFixture.setDraftText.mockClear()
    let draftAtSubmit = ''
    let queryAtSubmit: unknown = null
    controllerFixture.send.mockImplementation((async (payload: Record<string, unknown>) => {
      draftAtSubmit = editorFixture.snapshot.draftText
      queryAtSubmit = payload.query
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'clarification_stale',
          reason: 'stale',
          preflight: null,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_422',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'clarification_stale' } }
    }) as never)

    let answerSent = true
    await act(async () => {
      answerSent = await result.current.conversation.send('axes')
    })
    expect(answerSent).toBe(false)
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.primary.kind).not.toBe('answer'),
    )
    expect(result.current.conversation.autoReading!.notice).toBeNull()
    expect(editorFixture.snapshot.draftText).toBe('axes')
    expect(editorFixture.clearAfterSubmission).not.toHaveBeenCalled()
    // PR4：提交时刻草稿=query=原问题；答案只经 clarification_answer meta 上送。
    expect(draftAtSubmit).toBe('Question')
    expect(queryAtSubmit).toBe('Question')
    expect(
      editorFixture.setDraftText.mock.calls.some(([text]) => text === 'Question'),
    ).toBe(true)
    // 422 clarification_stale 是受控澄清终态：不显示"消息未发送"。
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('澄清回答提交：草稿/query=原问题、meta.answer=答案；200 clarification_required 后 sendError 为空且草稿回答案', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)

    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    editorFixture.setDraftText.mockClear()
    controllerFixture.send.mockClear()

    let draftAtSubmit = ''
    let queryAtSubmit: unknown = null
    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    controllerFixture.send.mockImplementation((async (payload: Record<string, unknown>) => {
      draftAtSubmit = editorFixture.snapshot.draftText
      queryAtSubmit = payload.query
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'clarification_required',
          httpStatus: 200,
          code: 'clarification_required',
          reason: null,
          preflight: null,
          missing: [],
          clarification: {
            status: 'clarification_required',
            clarificationId: 'clr_2',
            question: 'Which next?',
            fields: ['axes'],
            candidates: [],
            axes: [],
            requestId: 'req_2',
            retryable: false,
          },
          unresolved: null,
          retryable: false,
          requestId: 'req_2',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'clarification_required' } }
    }) as never)

    let answerSent = true
    await act(async () => {
      answerSent = await result.current.conversation.send('axes')
    })
    expect(answerSent).toBe(false)
    expect(draftAtSubmit).toBe('Question')
    expect(queryAtSubmit).toBe('Question')
    expect(
      editorFixture.setDraftText.mock.calls.some(([text]) => text === 'Question'),
    ).toBe(true)
    expect(submittedMetas[0]?.decisionId).toBeNull()
    expect(submittedMetas[0]?.clarification).toEqual({ id: 'clr_1', answer: 'axes' })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.notice?.kind).toBe('clarification'),
    )
    expect(result.current.conversation.autoReading!.notice?.question).toBe('Which next?')
    // 200 状态体（已受理但需澄清）不是"消息未发送"。
    expect(result.current.conversation.sendError).toBeNull()
    await waitFor(() => expect(editorFixture.snapshot.draftText).toBe('axes'))
  })

  it('澄清回答 422 带 preflight：弹窗试算/apply 复用原问题与 decision_id', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const missing = [{ source_id: 'src_1', label: 'Doc 1', reason: 'not_read' }]
    const overLimit = pr6Diagnostic({
      status: 'over_limit',
      reason: 'documents_total',
      decisionId: 'dec_clar_over',
      actions: ['adjust_sources'],
      reduceBy: 40,
      readingPlan: {
        version: 1,
        kind: 'full',
        preferred: 'full',
        mustReadFull: true,
        missing,
        certainty: 'known',
      },
    })
    const dialogPreflightCalls: Array<Record<string, unknown>> = []
    preflightFixture.handler = async (input: unknown) => {
      const record = input as { body?: Record<string, unknown> }
      if (record.body?.decision_id === 'dec_clar_over') {
        dialogPreflightCalls.push(record.body)
        return pr6PreflightOk(
          pr6Diagnostic({ status: 'fit', decisionId: 'dec_clar_after' }),
        )
      }
      return pr6PreflightOk(pr6Diagnostic({ status: 'fit' }))
    }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())

    editorFixture.setDraftText.mockClear()
    controllerFixture.send.mockClear()
    const submittedDrafts: string[] = []
    const submittedQueries: unknown[] = []
    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    controllerFixture.send.mockImplementation((async (payload: Record<string, unknown>) => {
      submittedDrafts.push(editorFixture.snapshot.draftText)
      submittedQueries.push(payload.query)
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
      if (submittedQueries.length === 1) {
        recordAutoReadingOutcome(
          { idempotencyKey: 'sub_key_1' },
          {
            kind: 'preflight_rejected',
            httpStatus: 422,
            code: 'context_limit_exceeded',
            reason: 'documents_total',
            preflight: overLimit as never,
            missing: missing as never,
            clarification: null,
            unresolved: null,
            retryable: false,
            requestId: 'req_422',
            draftToken: 'tok_1',
            idempotencyKey: 'sub_key_1',
          },
        )
        return {
          status: 'blocked' as const,
          error: { code: 'context_limit_exceeded' },
        }
      }
      return { status: 'ok' as const }
    }) as never)

    let answerSent = true
    await act(async () => {
      answerSent = await result.current.conversation.send('axes')
    })
    expect(answerSent).toBe(false)
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    // 弹窗对齐原问题（答案草稿暂被替换），试算 query=原问题并复用 decision_id。
    expect(editorFixture.snapshot.draftText).toBe('Question')
    await waitFor(() => expect(dialogPreflightCalls).toHaveLength(1))
    expect(dialogPreflightCalls[0].query).toBe('Question')
    expect(dialogPreflightCalls[0].decision_id).toBe('dec_clar_over')
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )

    await act(async () => {
      result.current.conversation.autoReading!.dialog?.onApply()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    expect(submittedDrafts).toEqual(['Question', 'Question'])
    expect(submittedQueries).toEqual(['Question', 'Question'])
    expect(submittedMetas[0]?.clarification).toEqual({ id: 'clr_1', answer: 'axes' })
    expect(submittedMetas[1]?.decisionId).toBe('dec_clar_after')
    expect(submittedMetas[1]?.clarification).toBeNull()
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('澄清回答 422 弹窗取消：草稿从原问题恢复为答案', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const missing = [{ source_id: 'src_1', label: 'Doc 1', reason: 'not_read' }]
    const overLimit = pr6Diagnostic({
      status: 'over_limit',
      reason: 'documents_total',
      decisionId: 'dec_clar_over',
      actions: ['adjust_sources'],
      reduceBy: 40,
      readingPlan: {
        version: 1,
        kind: 'full',
        preferred: 'full',
        mustReadFull: true,
        missing,
        certainty: 'known',
      },
    })
    preflightFixture.handler = async () =>
      pr6PreflightOk(pr6Diagnostic({ status: 'fit', decisionId: 'dec_clar_after' }))
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'context_limit_exceeded',
          reason: 'documents_total',
          preflight: overLimit as never,
          missing: missing as never,
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_422',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'context_limit_exceeded' } }
    }) as never)

    let answerSent = true
    await act(async () => {
      answerSent = await result.current.conversation.send('axes')
    })
    expect(answerSent).toBe(false)
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.conversation.autoReading!.dialog?.onCancel()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    expect(editorFixture.snapshot.draftText).toBe('axes')
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('澄清回答 200 unresolved：恢复答案草稿、显示 unresolved notice 且 sendError 为空', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'unresolved',
          httpStatus: 200,
          code: 'unresolved',
          reason: 'ambiguous',
          preflight: null,
          missing: [],
          clarification: null,
          unresolved: {
            status: 'unresolved',
            reason: 'ambiguous',
            requestId: 'req_unres',
            retryable: false,
            message: null,
            pending: null,
          },
          retryable: false,
          requestId: 'req_unres',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'unresolved' } }
    }) as never)

    let answerSent = true
    await act(async () => {
      answerSent = await result.current.conversation.send('axes')
    })
    expect(answerSent).toBe(false)
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.notice?.kind).toBe('unresolved'),
    )
    await waitFor(() => expect(editorFixture.snapshot.draftText).toBe('axes'))
    expect(result.current.conversation.autoReading!.primary.kind).not.toBe('answer')
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('澄清等待期空/未改答案 send 不派发 controller.send 并设置答案必填错误', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    controllerFixture.send.mockClear()

    let unchangedSent = true
    await act(async () => {
      unchangedSent = await result.current.conversation.send('Question')
    })
    expect(unchangedSent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe(
      'research.target.autoReading.hint.answerRequired',
    )

    let emptySent = true
    await act(async () => {
      emptySent = await result.current.conversation.send('   ')
    })
    expect(emptySent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe(
      'research.target.autoReading.hint.answerRequired',
    )
  })

  it('弹窗提示 unknown 容量状态使用 capacityUnknown 而非 overLimit', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const unknownDiagnostic = pr6Diagnostic({
      status: 'unknown',
      reason: 'capacity_unknown',
      decisionId: 'dec_unknown',
      actions: ['adjust_sources'],
      reduceBy: null,
    })
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'context_limit_exceeded',
          reason: 'capacity_unknown',
          preflight: unknownDiagnostic as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_unknown',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'context_limit_exceeded' } }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    expect(result.current.conversation.autoReading!.dialog?.hint).toBe(
      'research.target.autoReading.hint.capacityUnknown',
    )
    // 未经历 409 重试的 unknown 仍不允许 apply（decision_id 复用有歧义）。
    expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(false)
    const sendCallsBefore = controllerFixture.send.mock.calls.length
    await act(async () => {
      result.current.conversation.autoReading!.dialog?.onApply()
    })
    expect(controllerFixture.send.mock.calls.length).toBe(sendCallsBefore)
  })

  it('200 预检 unavailable（capability_unavailable）：主按钮禁用并显示能力原因，不弹窗', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'unavailable',
          reason: 'capability_unavailable',
          decisionId: 'dec_unavail',
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('unavailable'),
      { timeout: 3000 },
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.primary.kind).toBe('unavailable')
    expect(autoReading.primary.disabled).toBe(true)
    expect(autoReading.primary.reason).toBe(
      'research.target.autoReading.error.capabilityUnavailable',
    )
    expect(autoReading.hint).toBe('research.target.autoReading.error.capabilityUnavailable')
    expect(autoReading.dialog).toBeNull()
    const callsAfterUnavailable = preflightFixture.calls.length
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400))
    })
    expect(preflightFixture.calls.length).toBe(callsAfterUnavailable)
  })

  it('200 预检 unavailable（intent_unavailable + provider_timeout）：hint 显示意图原因，不弹窗', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'unavailable',
          reason: 'intent_unavailable',
          cause: 'provider_timeout',
          decisionId: 'dec_intent',
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('unavailable'),
      { timeout: 3000 },
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.primary.kind).toBe('unavailable')
    expect(autoReading.hint).toBe('research.target.autoReading.error.intentUnavailable')
    expect(autoReading.dialog).toBeNull()
  })

  it('422 research_auto_reading_full_unavailable（detail.preflight unavailable）：无弹窗、hint 显示能力原因、草稿保留', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const unavailableDiagnostic = pr6Diagnostic({
      status: 'unavailable',
      reason: 'capability_unavailable',
      decisionId: 'dec_full_422',
    })
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'research_auto_reading_full_unavailable',
          reason: 'capability_unavailable',
          preflight: unavailableDiagnostic as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_full_422',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return {
        status: 'blocked' as const,
        error: { code: 'research_auto_reading_full_unavailable' },
      }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('unavailable'),
      { timeout: 3000 },
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.dialog).toBeNull()
    expect(autoReading.primary.kind).toBe('unavailable')
    expect(autoReading.primary.reason).toBe(
      'research.target.autoReading.error.capabilityUnavailable',
    )
    expect(autoReading.hint).toBe('research.target.autoReading.error.capabilityUnavailable')
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(editorFixture.clearAfterSubmission).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('503 intent_unavailable（detail.preflight unavailable）：无弹窗、hint 显示意图原因、草稿保留', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const unavailableDiagnostic = pr6Diagnostic({
      status: 'unavailable',
      reason: 'intent_unavailable',
      cause: 'provider_timeout',
      decisionId: 'dec_intent_503',
    })
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 503,
          code: 'intent_unavailable',
          reason: 'intent_unavailable',
          preflight: unavailableDiagnostic as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_intent_503',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return {
        status: 'blocked' as const,
        error: { code: 'intent_unavailable' },
      }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('unavailable'),
      { timeout: 3000 },
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.dialog).toBeNull()
    expect(autoReading.primary.kind).toBe('unavailable')
    expect(autoReading.primary.reason).toBe(
      'research.target.autoReading.error.intentUnavailable',
    )
    expect(autoReading.hint).toBe('research.target.autoReading.error.intentUnavailable')
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(editorFixture.clearAfterSubmission).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBeNull()
  })

  it('澄清回答 503 intent_unavailable（preflight null）：恢复答案草稿、保留澄清与具体原因', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    editorFixture.clearAfterSubmission.mockClear()
    controllerFixture.send.mockClear()
    const submittedQueries: unknown[] = []
    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    controllerFixture.send.mockImplementation((async (payload: Record<string, unknown>) => {
      submittedQueries.push(payload.query)
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
      if (submittedQueries.length === 1) {
        recordAutoReadingOutcome(
          { idempotencyKey: 'sub_key_1' },
          {
            kind: 'preflight_rejected',
            httpStatus: 503,
            code: 'intent_unavailable',
            reason: 'intent_unavailable',
            preflight: null,
            missing: [],
            clarification: null,
            unresolved: null,
            retryable: false,
            requestId: 'req_clr_503',
            draftToken: 'tok_1',
            idempotencyKey: 'sub_key_1',
          },
        )
        return { status: 'blocked' as const, error: { code: 'intent_unavailable' } }
      }
      return { status: 'ok' as const, value: { turnId: 'turn_1' } }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('axes')
    })
    expect(sent).toBe(false)
    await waitFor(() => expect(editorFixture.snapshot.draftText).toBe('axes'))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.hint).toBe(
        'research.target.autoReading.error.intentUnavailable',
      ),
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.dialog).toBeNull()
    expect(autoReading.primary.kind).toBe('answer')
    expect(autoReading.notice?.kind).toBe('clarification')
    expect(result.current.conversation.sendError).toBeNull()
    expect(editorFixture.clearAfterSubmission).not.toHaveBeenCalled()

    let sentAgain = false
    await act(async () => {
      sentAgain = await result.current.conversation.send('axes')
    })
    expect(sentAgain).toBe(true)
    expect(submittedQueries).toEqual(['Question', 'Question'])
    expect(submittedMetas[1]?.clarification).toEqual({ id: 'clr_1', answer: 'axes' })
    expect(submittedMetas[1]?.decisionId).toBeNull()
  })

  it('澄清回答 422 research_auto_reading_full_unavailable（preflight unavailable）：恢复答案草稿、保留澄清与能力原因', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const unavailableDiagnostic = pr6Diagnostic({
      status: 'unavailable',
      reason: 'capability_unavailable',
      decisionId: 'dec_clr_full_422',
    })
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    editorFixture.clearAfterSubmission.mockClear()
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'research_auto_reading_full_unavailable',
          reason: 'capability_unavailable',
          preflight: unavailableDiagnostic as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_clr_422',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return {
        status: 'blocked' as const,
        error: { code: 'research_auto_reading_full_unavailable' },
      }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('axes')
    })
    expect(sent).toBe(false)
    await waitFor(() => expect(editorFixture.snapshot.draftText).toBe('axes'))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.hint).toBe(
        'research.target.autoReading.error.capabilityUnavailable',
      ),
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.dialog).toBeNull()
    expect(autoReading.primary.kind).toBe('answer')
    expect(autoReading.notice?.kind).toBe('clarification')
    expect(result.current.conversation.sendError).toBeNull()
    expect(editorFixture.clearAfterSubmission).not.toHaveBeenCalled()
  })

  it('LOW-B：澄清回答失败时草稿已被用户改写 → 不覆盖答案草稿', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = 'axes'
    act(() => rerender())
    editorFixture.setDraftText.mockClear()
    controllerFixture.send.mockClear()
    controllerFixture.send.mockImplementation((async () => {
      // 发送期间用户改写草稿：outcome 处理不得用旧答案覆盖它。
      editorFixture.snapshot.draftText = 'user edit in flight'
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 503,
          code: 'intent_unavailable',
          reason: 'intent_unavailable',
          preflight: null,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_clr_503_edit',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'intent_unavailable' } }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('axes')
    })
    expect(sent).toBe(false)
    // outcome 已消费：澄清保留，但草稿被用户改写时 restoreClarificationAnswer 不覆盖。
    await act(async () => {})
    expect(editorFixture.snapshot.draftText).toBe('user edit in flight')
    expect(
      editorFixture.setDraftText.mock.calls.some(([text]) => text === 'axes'),
    ).toBe(false)
    expect(result.current.conversation.autoReading!.primary.kind).toBe('answer')
  })

  it('LOW-2：空草稿时主按钮为 send/emptyDisabled 且 hint 为 null；澄清等待期空草稿仍 answerRequired', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    editorFixture.snapshot.draftText = ''
    act(() => rerender())
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.primary.reason).toBe(
        'research.target.composer.emptyDisabled',
      ),
    )
    const emptyAutoReading = result.current.conversation.autoReading!
    expect(emptyAutoReading.primary.kind).toBe('send')
    expect(emptyAutoReading.primary.disabled).toBe(true)
    expect(emptyAutoReading.hint).toBeNull()

    editorFixture.snapshot.draftText = 'Question'
    act(() => rerender())
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBe('fit'), {
      timeout: 3000,
    })
    await pr6EnterClarification(result)
    editorFixture.snapshot.draftText = ''
    act(() => rerender())
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.primary.kind).toBe('answer'),
    )
    const clarificationAutoReading = result.current.conversation.autoReading!
    expect(clarificationAutoReading.primary.disabled).toBe(true)
    expect(clarificationAutoReading.primary.reason).toBe(
      'research.target.autoReading.hint.answerRequired',
    )
    expect(clarificationAutoReading.hint).toBe(
      'research.target.autoReading.hint.answerRequired',
    )
  })

  it('LOW-3：立即预检期间草稿变化 → sendError 为 inputChanged、不提交、checking 复位', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const pending = deferred<Record<string, unknown>>()
    let preflightCalls = 0
    preflightFixture.handler = async () => {
      preflightCalls += 1
      if (preflightCalls === 1) return pending.promise
      return pr6PreflightOk(pr6Diagnostic())
    }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    controllerFixture.send.mockClear()
    let sendPromise: Promise<boolean> | null = null
    await act(async () => {
      sendPromise = result.current.conversation.send('Question')
    })
    expect(preflightCalls).toBe(1)
    editorFixture.snapshot.draftText = 'changed'
    act(() => rerender())
    let sent = true
    await act(async () => {
      pending.resolve(pr6PreflightOk(pr6Diagnostic()))
      sent = await (sendPromise as Promise<boolean>)
    })
    expect(sent).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(result.current.conversation.sendError).toBe(
      'research.target.autoReading.error.inputChanged',
    )
    // 防抖预检（300ms）随后按新输入重跑成功：主按钮恢复可发送，证明没有卡在 checking。
    await waitFor(
      () => expect(result.current.conversation.autoReading!.primary.kind).toBe('send'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.hint).toBeNull()
  })

  it('F1：主路径提交 409 reading_decision_stale 后丢弃旧 decision_id，下一次发送无 decision 预检后提交', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const preflightBodies: Array<Record<string, unknown>> = []
    preflightFixture.handler = async (input: unknown) => {
      const record = input as { body?: Record<string, unknown> }
      const body = record.body ?? {}
      preflightBodies.push(body)
      if (body.decision_id === 'dec_new') {
        return pr6PreflightOk(pr6Diagnostic({ status: 'fit', decisionId: 'dec_new' }))
      }
      if (body.decision_id !== undefined) {
        return pr6PreflightOk(pr6Diagnostic({ status: 'fit', decisionId: 'dec_unexpected' }))
      }
      if (preflightBodies.length === 1) {
        return pr6PreflightOk(pr6Diagnostic({ status: 'fit', decisionId: 'dec_old' }))
      }
      // PR4：无 decision_id 的预检返回 200 unknown（不给新 fit decision）。
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'unknown',
          reason: 'capacity_unknown',
          decisionId: null,
          actions: [],
          bySource: [],
          readingPlan: null,
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('fit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('send')

    const submittedMetas: Array<ReturnType<typeof getAutoReadingMetaForLookup>> = []
    const captureMeta = (): void => {
      submittedMetas.push(
        getAutoReadingMetaForLookup({
          projectId: 'proj_1',
          target: { kind: 'global' },
          sessionId: 'sess_1',
          draftToken: 'tok_1',
        }),
      )
    }
    controllerFixture.send.mockImplementationOnce((async () => {
      captureMeta()
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 409,
          code: 'reading_decision_stale',
          reason: null,
          preflight: null,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_stale',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'reading_decision_stale' } }
    }) as never)

    let sent = true
    await act(async () => {
      sent = await result.current.conversation.send('Question')
    })
    expect(sent).toBe(false)
    expect(submittedMetas[0]?.decisionId).toBe('dec_old')

    // 409 后：旧诊断/成本被丢弃，错误文案保留，草稿保留，主按钮可再次发送。
    await waitFor(() => expect(result.current.conversation.autoReading!.status).toBeNull())
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.autoReading.error.decisionStale',
    )
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(result.current.conversation.autoReading!.primary.kind).toBe('send')
    expect(result.current.conversation.autoReading!.primary.disabled).toBe(false)

    // 第二次主动发送：先一次不带 decision_id 的预检（PR4 返回 unknown）→ 提交 meta
    // decisionId 为 null，绝不复用 dec_old。
    const preflightCallsBefore = preflightFixture.calls.length
    controllerFixture.send.mockImplementationOnce((async () => {
      captureMeta()
      const overLimit = pr6Diagnostic({
        status: 'over_limit',
        reason: 'documents_total',
        decisionId: 'dec_new',
        actions: ['adjust_sources'],
        reduceBy: 120,
      })
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'context_limit_exceeded',
          reason: 'documents_total',
          preflight: overLimit as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_422',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
      return { status: 'blocked' as const, error: { code: 'context_limit_exceeded' } }
    }) as never)
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(2))
    expect(preflightFixture.calls.length).toBe(preflightCallsBefore + 1)
    const retryPreflight = preflightBodies[preflightBodies.length - 1]
    expect(retryPreflight.decision_id).toBeUndefined()
    expect(submittedMetas[1]?.decisionId).toBeNull()
    expect(submittedMetas[1]?.clarification).toBeNull()

    // 422 回填新 decision_id：弹窗与后续预检使用 dec_new，不再复用 dec_old。
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    expect(result.current.conversation.autoReading!.dialog?.description).toBe('default')
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(preflightBodies.some((body) => body.decision_id === 'dec_new')).toBe(true),
    )
    expect(preflightBodies.some((body) => body.decision_id === 'dec_old')).toBe(false)
  })

  it('F2：single_document 超限 → 主按钮 adjust_sources、弹窗展示每篇成本/reduce_by；切换资料后取消还原范围且不提交', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'single_document',
          decisionId: 'dec_single',
          requiredInput: 1800,
          inputBudget: 1000,
          bySource: [
            { sourceId: 'src_1', tokens: 1800 },
            { sourceId: 'src_2', tokens: 250 },
          ],
          reduceBy: 800,
          actions: ['adjust_sources', 'edit_question'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.scope.toggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.scope.getSnapshot()).toEqual({
        mode: 'selected',
        sourceIds: ['src_1'],
        noteIds: [],
        singleSourceId: null,
      }),
    )
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.autoReading.hint.overLimit',
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    expect(result.current.conversation.autoReading!.primary.label).toBe(
      'research.target.autoReading.primary.adjustSources',
    )
    expect(result.current.conversation.autoReading!.primary.disabled).toBe(false)
    expect(result.current.conversation.autoReading!.notice).toBeNull()
    const scopeBefore = result.current.scope.getSnapshot()

    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    const dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.description).toBe('default')
    expect(dialog.unit).toBe('tokens')
    expect(dialog.requiredInput).toBe(1800)
    expect(dialog.inputBudget).toBe(1000)
    expect(dialog.reduceBy).toBe(800)
    expect(dialog.missing).toEqual([])
    expect(dialog.sources).toEqual([
      { sourceId: 'src_1', label: 'doc_1', tokens: 1800, checked: true },
      { sourceId: 'src_2', label: 'doc_2', tokens: 250, checked: false },
    ])
    expect(dialog.applyEnabled).toBe(false)
    expect(dialog.hint).toBe('research.target.autoReading.hint.overLimit')

    act(() => {
      dialog.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    await waitFor(() => expect(preflightFixture.calls.length).toBeGreaterThanOrEqual(3))
    expect(
      result.current.conversation.autoReading!.dialog?.sources.map((source) => [
        source.sourceId,
        source.checked,
      ]),
    ).toEqual([
      ['src_1', true],
      ['src_2', true],
    ])

    // LOW-1：真实 scope 偏离 openedScope（不只靠弹窗内暂选），让 onCancel 走恢复分支。
    act(() => {
      result.current.scope.toggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.scope.getSnapshot()).toEqual({
        mode: 'selected',
        sourceIds: ['src_1', 'src_2'],
        noteIds: [],
        singleSourceId: null,
      }),
    )
    expect(result.current.conversation.autoReading!.dialog).not.toBeNull()

    act(() => {
      result.current.conversation.autoReading!.dialog?.onCancel()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    expect(result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.baseScope.sourceIds).toEqual(['src_1'])
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('F2/PR7：history_only 超限 → 主按钮 adjust_sources；弹窗只给可证明的 actions（switch_model 可用、new_conversation 因 requires_choice 隐藏）并透出 modelOptions', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_history',
          requiredInput: 1200,
          inputBudget: 800,
          bySource: [],
          reduceBy: 400,
          withoutHistory: {
            status: 'requires_choice',
            requiredInput: 600,
            inputBudget: 800,
            reduceBy: 0,
          },
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['adjust_sources', 'switch_model', 'new_conversation'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.autoReading.hint.overLimit',
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    expect(result.current.conversation.autoReading!.primary.label).toBe(
      'research.target.autoReading.primary.adjustSources',
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    expect(result.current.conversation.autoReading!.dialog?.description).toBe('default')
    expect(result.current.conversation.autoReading!.dialog?.reduceBy).toBe(400)
    const dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.actions).toEqual(['adjust_sources', 'switch_model'])
    expect(dialog.modelOptions).toEqual([
      { modelId: 'model_2', displayName: 'model_2', inputBudget: 2000 },
    ])
    expect(dialog.selectedModelId).toBeNull()
    expect(dialog.switchEnabled).toBe(false)
    expect(dialog.newConversationEnabled).toBe(false)
    expect(dialog.showReferenceHint).toBe(false)
    expect(dialog.modelError).toBeNull()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('F2：named_comparison 缺件（论文 B）→ missingRequired 提示、弹窗展示 label/reason、取消保留选择且不提交', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const missing = [{ source_id: 'src_b', label: '论文 B', reason: 'named_comparison' }]
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'missing_required',
          reason: 'missing_required',
          decisionId: 'dec_missing',
          requiredInput: null,
          inputBudget: null,
          bySource: [],
          reduceBy: null,
          actions: ['adjust_sources', 'edit_question'],
          readingPlan: {
            version: 1,
            kind: 'metric_lookup',
            preferred: 'fragments',
            mustReadFull: false,
            missing,
            certainty: 'resolved',
          },
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('missing_required'),
      { timeout: 3000 },
    )
    const autoReading = result.current.conversation.autoReading!
    expect(autoReading.hint).toBe('research.target.autoReading.hint.missingRequired')
    expect(autoReading.primary.kind).toBe('adjust_sources')
    expect(autoReading.notice?.kind).toBe('missing')
    expect(autoReading.notice?.missing).toEqual(missing)
    const scopeBefore = result.current.scope.getSnapshot()

    act(() => {
      autoReading.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    const dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.description).toBe('missingRequired')
    expect(dialog.missing).toEqual(missing)
    expect(dialog.applyEnabled).toBe(false)
    expect(dialog.hint).toBe('research.target.autoReading.hint.missingRequired')
    const lastCall = preflightFixture.calls[preflightFixture.calls.length - 1] as {
      body?: Record<string, unknown>
    }
    expect(lastCall.body?.decision_id).toBe('dec_missing')

    act(() => {
      dialog.onCancel()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    expect(result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.autoReading.hint.missingRequired',
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('F2：慢响应——旧输入（check_seq 1）的预检晚到不覆盖新输入（check_seq 2）结果，也不驱动提交', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const staleDeferred = deferred<unknown>()
    const bodies: Array<Record<string, unknown>> = []
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body?: Record<string, unknown> }).body ?? {}
      bodies.push(body)
      if (bodies.length === 1) return staleDeferred.promise
      return pr6PreflightOk(pr6Diagnostic({ status: 'fit', decisionId: 'dec_new' }))
    }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(preflightFixture.calls.length).toBe(1), { timeout: 3000 })
    const firstSeq = Number(bodies[0].check_seq)
    expect(Number.isInteger(firstSeq)).toBe(true)
    expect(bodies[0].decision_id).toBeUndefined()

    editorFixture.snapshot.draftText = 'Question 2'
    act(() => rerender())
    await waitFor(() => expect(preflightFixture.calls.length).toBe(2), { timeout: 3000 })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('fit'),
      { timeout: 3000 },
    )
    expect(getSourceCostView()?.reduceBy).not.toBe(500)

    // 旧输入的预检（over_limit / reduceBy:500）晚到：不得覆盖新 fit 结果与成本视图，
    // 也不驱动弹窗或提交。
    await act(async () => {
      staleDeferred.resolve(
        pr6PreflightOk(
          pr6Diagnostic({
            status: 'over_limit',
            reason: 'documents_total',
            decisionId: 'dec_old',
            actions: ['adjust_sources'],
            reduceBy: 500,
          }),
        ),
      )
      await Promise.resolve()
    })
    expect(result.current.conversation.autoReading!.status).toBe('fit')
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    expect(getSourceCostView()?.reduceBy).not.toBe(500)
    expect(Number(bodies[1].check_seq)).toBeGreaterThan(firstSeq)
    expect(bodies[1].query).toBe('Question 2')
    expect(bodies[1].decision_id).toBeUndefined()
    expect(result.current.conversation.autoReading!.primary.kind).toBe('send')
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('F2：跨会话迟到——会话 A 的在途预检与 outcome 在切到 B 后到达不得影响 B', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const staleDeferred = deferred<unknown>()
    let calls = 0
    preflightFixture.handler = async () => {
      calls += 1
      if (calls === 1) return staleDeferred.promise
      return pr6PreflightOk(pr6Diagnostic({ status: 'fit', decisionId: 'dec_b' }))
    }
    const { result, rerender } = renderHook(useTargetHarness, { wrapper })
    await waitFor(() => expect(preflightFixture.calls.length).toBe(1), { timeout: 3000 })

    act(() => {
      result.current.conversation.openSession(SESSION_REF_2)
    })
    await waitFor(() =>
      expect(result.current.conversation.activeRef?.sessionId).toBe('sess_2'),
    )
    // 会话切换后 editor hook 会返回新会话快照（fixture 需同步 ref 才通过会话身份过滤）。
    editorFixture.snapshot.ref = SESSION_REF_2
    act(() => rerender())
    await waitFor(() => expect(preflightFixture.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 3000,
    })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('fit'),
      { timeout: 3000 },
    )
    expect(preflightFixture.calls.length).toBeGreaterThanOrEqual(2)

    await act(async () => {
      staleDeferred.resolve(
        pr6PreflightOk(
          pr6Diagnostic({
            status: 'over_limit',
            reason: 'documents_total',
            decisionId: 'dec_a',
            actions: ['adjust_sources'],
            reduceBy: 500,
          }),
        ),
      )
      await Promise.resolve()
    })
    expect(result.current.conversation.autoReading!.status).toBe('fit')
    expect(result.current.conversation.autoReading!.dialog).toBeNull()

    act(() => {
      recordAutoReadingOutcome(
        { idempotencyKey: 'sub_key_1' },
        {
          kind: 'preflight_rejected',
          httpStatus: 422,
          code: 'context_limit_exceeded',
          reason: 'documents_total',
          preflight: pr6Diagnostic({
            status: 'over_limit',
            reason: 'documents_total',
            decisionId: 'dec_a',
            actions: ['adjust_sources'],
          }) as never,
          missing: [],
          clarification: null,
          unresolved: null,
          retryable: false,
          requestId: 'req_a',
          draftToken: 'tok_1',
          idempotencyKey: 'sub_key_1',
        },
      )
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.conversation.autoReading!.status).toBe('fit')
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    expect(result.current.conversation.autoReading!.notice).toBeNull()
    expect(result.current.conversation.autoReading!.hint).toBeNull()
    act(() => {
      clearAutoReadingOutcome('sub_key_1')
    })
  })

  it('F2：预检成本视图写入 store 后 TargetSourcesPane 展示每篇成本、reduce_by 与缺件（论文 B/named_comparison）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const missing = [{ source_id: 'src_b', label: '论文 B', reason: 'named_comparison' }]
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_cost',
          unit: 'estimated_input_tokens',
          bySource: [
            { sourceId: 'src_1', tokens: 1800 },
            { sourceId: 'src_2', tokens: null },
          ],
          reduceBy: 800,
          actions: ['adjust_sources'],
          readingPlan: {
            version: 1,
            kind: 'full',
            preferred: 'full',
            mustReadFull: true,
            missing,
            certainty: 'known',
          },
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    render(<TargetSourcesPane onOpenSource={vi.fn()} />, { wrapper })
    expect(screen.getByTestId('rdlens-sources-cost')).toBeTruthy()
    expect(screen.getByTestId('rdlens-source-cost-src_1').textContent).toContain('1800')
    expect(screen.getByTestId('rdlens-source-cost-src_1').textContent).toContain(
      'research.target.autoReading.unit.tokens',
    )
    expect(screen.getByTestId('rdlens-source-cost-src_2').textContent).toContain(
      'research.target.autoReading.sourceCostUnknown',
    )
    expect(screen.getByTestId('rdlens-sources-reduce-by').textContent).toContain('800')
    const missingItem = screen.getByTestId('rdlens-sources-missing-item')
    expect(missingItem.textContent).toContain('论文 B')
    expect(missingItem.textContent).toContain('named_comparison')
  })
})

describe('useTargetConversation · PR7 容量恢复状态机', () => {
  const flushMicrotasks = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  const openSwitchDialog = async (overrides: Record<string, unknown> = {}) => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') return pr6PreflightOk(pr7SwitchFit())
      return pr6PreflightOk(pr7SwitchOverLimit(overrides))
    }
    const hook = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(hook.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    return hook
  }

  const openNewConversationDialog = async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.followSession = true
    editorFixture.lastSessionId = 'sess_1'
    chatFixture.turns = [{ id: 'old_turn', role: 'user', content: '问过的问题' }]
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr7SwitchOverLimit({
          fittingModels: [],
          actions: ['adjust_sources', 'new_conversation'],
          withoutHistory: { status: 'fit', requiredInput: 100, inputBudget: 2000, reduceBy: 0 },
        }),
      )
    const hook = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(hook.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    return hook
  }

  const openPrimaryNewConversation = async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.followSession = true
    editorFixture.lastSessionId = 'sess_1'
    editorFixture.setDraftText.mockClear()
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr7SwitchOverLimit({
          fittingModels: [],
          actions: ['new_conversation'],
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
        }),
      )
    const hook = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(hook.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    await waitFor(
      () =>
        expect(hook.result.current.conversation.autoReading!.primary.kind).toBe(
          'new_conversation',
        ),
      { timeout: 3000 },
    )
    return hook
  }

  it('PR7：主按钮优先级 switch_model 先于 new_conversation/edit_question；点击只打开弹窗不发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_priority',
          requiredInput: 1200,
          inputBudget: 800,
          bySource: [],
          reduceBy: 400,
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model', 'new_conversation', 'edit_question'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('switch_model')
    expect(result.current.conversation.autoReading!.primary.label).toBe(
      'research.target.autoReading.primary.switchModel',
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    const dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.actions).toEqual(['switch_model', 'new_conversation', 'edit_question'])
    expect(dialog.newConversationEnabled).toBe(true)
    expect(dialog.switchEnabled).toBe(false)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('PR7：无 adjust/switch/new_conversation 时主按钮降级 edit_question；无可用动作则禁用 unavailable', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_edit',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          actions: ['edit_question'],
        }),
      )
    const { result, unmount } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('edit_question')
    expect(result.current.conversation.autoReading!.primary.label).toBe(
      'research.target.autoReading.primary.editQuestion',
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    expect(controllerFixture.send).not.toHaveBeenCalled()
    unmount()

    cleanup()
    preflightFixture.calls.length = 0
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_none',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          actions: [],
        }),
      )
    const second = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(second.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(second.result.current.conversation.autoReading!.primary.kind).toBe('unavailable')
    expect(second.result.current.conversation.autoReading!.primary.disabled).toBe(true)
    expect(second.result.current.conversation.autoReading!.primary.reason).toBe(
      'research.target.autoReading.hint.unavailable',
    )
    expect(second.result.current.conversation.autoReading!.dialog).toBeNull()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('PR7：actions 门控——fittingModel 为空不显示 switch_model；new_conversation 需 without_history fit', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_gate',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
          fittingModels: [],
          actions: ['switch_model', 'new_conversation'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('new_conversation')
    expect(result.current.conversation.autoReading!.primary.label).toBe(
      'research.target.autoReading.primary.newConversation',
    )

    cleanup()
    preflightFixture.calls.length = 0
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_gate2',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          withoutHistory: {
            status: 'requires_choice',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
          fittingModels: [],
          actions: ['adjust_sources', 'switch_model', 'new_conversation'],
        }),
      )
    const second = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(second.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(second.result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    act(() => {
      second.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() =>
      expect(second.result.current.conversation.autoReading!.dialog).not.toBeNull(),
    )
    const dialog = second.result.current.conversation.autoReading!.dialog!
    expect(dialog.actions).toEqual(['adjust_sources'])
    expect(dialog.modelOptions).toEqual([])
    expect(dialog.switchEnabled).toBe(false)
    expect(dialog.newConversationEnabled).toBe(false)
    expect(dialog.showReferenceHint).toBe(false)
  })

  it('PR7：主按钮 new_conversation 直接新建会话，携带草稿与当前资料范围，不自动发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.followSession = true
    editorFixture.lastSessionId = 'sess_1'
    editorFixture.setDraftText.mockClear()
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_newconv',
          requiredInput: 1200,
          inputBudget: 800,
          bySource: [],
          reduceBy: 400,
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
          fittingModels: [],
          actions: ['new_conversation'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.scope.toggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.scope.getSnapshot()).toEqual({
        mode: 'selected',
        sourceIds: ['src_1'],
        noteIds: [],
        singleSourceId: null,
      }),
    )
    await waitFor(
      () => expect(result.current.conversation.autoReading!.primary.kind).toBe('new_conversation'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.autoReading.hint.overLimit',
    )
    expect(result.current.conversation.autoReading!.hint).not.toBe(
      'research.target.capacityRecovery.referenceHint',
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.activeRef?.sessionId).toBe('sess_new'))
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(editorFixture.setDraftText).toHaveBeenCalledWith('Question'),
    )
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(result.current.scope.getSnapshot()).toEqual({
      mode: 'selected',
      sourceIds: ['src_1'],
      noteIds: [],
      singleSourceId: null,
    })
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('PR7：主按钮 new_conversation 且有历史时，点击前即显示 referenceHint', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    chatFixture.turns = [{ id: 'old_turn', role: 'user', content: '问过的问题' }]
    editorFixture.followSession = true
    editorFixture.lastSessionId = 'sess_1'
    editorFixture.setDraftText.mockClear()
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_newconv_hint',
          requiredInput: 1200,
          inputBudget: 800,
          bySource: [],
          reduceBy: 400,
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
          fittingModels: [],
          actions: ['new_conversation'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.scope.toggleSource('src_1')
    })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.primary.kind).toBe('new_conversation'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.hint).toBe(
      'research.target.capacityRecovery.referenceHint',
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.activeRef?.sessionId).toBe('sess_new'))
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(editorFixture.setDraftText).toHaveBeenCalledWith('Question'))
    expect(result.current.scope.getSnapshot()).toEqual({
      mode: 'selected',
      sourceIds: ['src_1'],
      noteIds: [],
      singleSourceId: null,
    })
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('G1：主按钮 new_conversation 在 sessions.create 抛错时显示错误、保持状态并允许重试', async () => {
    const hook = await openPrimaryNewConversation()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    sessionsFixture.result.create.mockRejectedValueOnce(new Error('create failed'))
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.sendError).toBe(
        'research.target.capacityRecovery.newConversationFailed',
      ),
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()

    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() => expect(hook.result.current.conversation.sendError).toBeNull())
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(editorFixture.setDraftText).toHaveBeenCalledWith('Question'))
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('G1：主按钮 new_conversation 在 sessions.create 返回 null 时显示错误、保持状态并允许重试', async () => {
    const hook = await openPrimaryNewConversation()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    sessionsFixture.result.create.mockResolvedValueOnce(null as never)
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.sendError).toBe(
        'research.target.capacityRecovery.newConversationFailed',
      ),
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()

    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() => expect(hook.result.current.conversation.sendError).toBeNull())
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(2)
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('G1：主按钮 new_conversation 在 runtime.activate 返回 false 时显示错误、回滚范围并允许重试', async () => {
    const hook = await openPrimaryNewConversation()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    runtimeFixture.runtime.activate.mockReturnValueOnce(false)
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.sendError).toBe(
        'research.target.capacityRecovery.newConversationFailed',
      ),
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()

    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() => expect(hook.result.current.conversation.sendError).toBeNull())
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(2)
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('G1：主按钮 new_conversation 在 hydrateScope 抛错时显示错误、回滚范围并允许重试', async () => {
    const hook = await openPrimaryNewConversation()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    const scopeValue = hook.result.current.scope as unknown as {
      hydrateScope: (next: unknown, sessionId: string | null) => void
    }
    const originalHydrate = scopeValue.hydrateScope
    scopeValue.hydrateScope = (next, sessionId) => {
      originalHydrate(next, sessionId)
      scopeValue.hydrateScope = originalHydrate
      throw new Error('hydrate failed')
    }
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.sendError).toBe(
        'research.target.capacityRecovery.newConversationFailed',
      ),
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()

    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() => expect(hook.result.current.conversation.sendError).toBeNull())
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(2)
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('G1：主按钮 new_conversation 在途重复点击不并发创建、不误报失败，完成后清错', async () => {
    const hook = await openPrimaryNewConversation()
    const pending = deferred<{ ref: ResearchSessionRef }>()
    sessionsFixture.result.create.mockReturnValueOnce(pending.promise as never)
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1)
    expect(hook.result.current.conversation.sendError).toBeNull()
    await act(async () => {
      pending.resolve({ ref: { ...SESSION_REF, sessionId: 'sess_new' } })
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    expect(hook.result.current.conversation.sendError).toBeNull()
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1)
  })

  it('G3：新对话后旧会话仍在列表且历史未被改写，可切回旧会话继续查看', async () => {
    const oldTurn = { id: 'old_turn', role: 'user', content: '旧问题' }
    const oldTurns = [oldTurn]
    chatFixture.turns = oldTurns
    const oldCard = { id: 'sess_1', title: '旧对话' }
    chatFixture.sessionCards = [oldCard]
    const oldSession = {
      sessionId: 'sess_1',
      title: '旧对话',
      createdAt: '2025-01-01T00:00:00Z',
      messageCount: 1,
    }
    const sessions = sessionsFixture.result.sessions as unknown as Array<Record<string, unknown>>
    sessions.length = 0
    sessions.push(oldSession)
    sessionsFixture.result.create.mockImplementationOnce(async () => {
      sessions.push({
        sessionId: 'sess_new',
        title: '新对话',
        createdAt: '2025-01-02T00:00:00Z',
        messageCount: 0,
      })
      return { ref: { ...SESSION_REF, sessionId: 'sess_new' } }
    })
    const hook = await openPrimaryNewConversation()
    runtimeFixture.runtime.activate.mockClear()
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    const visibleSessions = hook.result.current.conversation.sessions?.sessions as unknown as Array<
      Record<string, unknown>
    >
    expect(visibleSessions).toHaveLength(2)
    expect(visibleSessions.find((item) => item.sessionId === 'sess_1')).toEqual(oldSession)
    expect(visibleSessions.find((item) => item.sessionId === 'sess_new')).toMatchObject({
      sessionId: 'sess_new',
      title: '新对话',
    })
    expect(hook.result.current.conversation.turns).toEqual(oldTurns)
    expect(chatFixture.turns).toHaveLength(1)
    expect(chatFixture.turns[0]).toEqual(oldTurn)
    expect(chatFixture.sessionCards).toEqual([oldCard])

    let opened = false
    act(() => {
      opened = hook.result.current.conversation.openSession(SESSION_REF)
    })
    expect(opened).toBe(true)
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1'),
    )
    expect(runtimeFixture.runtime.activate).toHaveBeenLastCalledWith('global', SESSION_REF)
    expect(hook.result.current.conversation.turns).toEqual(oldTurns)
    expect(hook.result.current.conversation.sessions?.sessions).toContainEqual(oldSession)
    expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1)
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('PR7：弹窗 new_conversation 展示固定参考提示；创建成功携带草稿/范围并关闭弹窗，创建失败保留会话/弹窗/草稿', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    chatFixture.turns = [{ id: 'old_turn', role: 'user', content: '问过的问题' }]
    editorFixture.followSession = true
    editorFixture.lastSessionId = 'sess_1'
    editorFixture.setDraftText.mockClear()
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'history_only',
          decisionId: 'dec_dialog_new',
          requiredInput: 1200,
          inputBudget: 800,
          bySource: [],
          reduceBy: 400,
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['adjust_sources', 'switch_model', 'new_conversation'],
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.scope.toggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.scope.getSnapshot().sourceIds).toEqual(['src_1']),
    )
    await waitFor(
      () => expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    let dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.actions).toEqual(['adjust_sources', 'switch_model', 'new_conversation'])
    expect(dialog.newConversationEnabled).toBe(true)
    expect(dialog.showReferenceHint).toBe(true)
    expect(dialog.applyEnabled).toBe(false)

    // 创建失败：不切换会话、保留弹窗与草稿。
    sessionsFixture.result.create.mockResolvedValueOnce(null as never)
    act(() => {
      dialog.onNewConversation()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(result.current.conversation.autoReading!.dialog?.modelError).toBe(
      'research.target.capacityRecovery.newConversationFailed',
    )
    expect(result.current.conversation.sendError).toBeNull()
    expect(result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(result.current.conversation.autoReading!.dialog).not.toBeNull()
    expect(controllerFixture.send).not.toHaveBeenCalled()

    dialog = result.current.conversation.autoReading!.dialog!
    act(() => {
      dialog.onNewConversation()
    })
    await waitFor(() => expect(result.current.conversation.activeRef?.sessionId).toBe('sess_new'))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    await waitFor(() => expect(editorFixture.setDraftText).toHaveBeenCalledWith('Question'))
    expect(result.current.scope.getSnapshot()).toEqual({
      mode: 'selected',
      sourceIds: ['src_1'],
      noteIds: [],
      singleSourceId: null,
    })
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
  })

  it('G4：无历史且 without_history fit 时弹窗 new_conversation 可用且不显示 referenceHint', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr7SwitchOverLimit({
          fittingModels: [],
          actions: ['adjust_sources', 'new_conversation'],
          withoutHistory: {
            status: 'fit',
            requiredInput: 100,
            inputBudget: 2000,
            reduceBy: 0,
          },
        }),
      )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(chatFixture.turns).toEqual([])
    expect(result.current.conversation.autoReading!.primary.kind).toBe('adjust_sources')
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    const dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.actions).toEqual(['adjust_sources', 'new_conversation'])
    expect(dialog.newConversationEnabled).toBe(true)
    expect(dialog.showReferenceHint).toBe(false)
  })

  it('PR7：弹窗候选预检使用选中 model_id；switchEnabled 成立后保存→发送一次（目标模型与临时范围）', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    globalModelFixture.models = [
      { model_id: 'model_1', display_name: 'Model One' },
      { model_id: 'model_2', display_name: 'Model Two' },
    ]
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_switch_fit',
            requiredInput: 100,
            inputBudget: 2000,
            withoutHistory: null,
            fittingModels: [],
            actions: [],
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          bySource: [],
          reduceBy: 400,
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model'],
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(result.current.conversation.autoReading!.primary.kind).toBe('switch_model')
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    let dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.modelOptions).toEqual([
      { modelId: 'model_2', displayName: 'Model Two', inputBudget: 2000 },
    ])
    expect(dialog.selectedModelId).toBeNull()
    expect(dialog.switchEnabled).toBe(false)
    expect(dialog.newConversationEnabled).toBe(false)

    act(() => {
      dialog.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBe('model_2'),
    )
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    dialog = result.current.conversation.autoReading!.dialog!
    expect(dialog.checking).toBe(false)
    expect(dialog.applyEnabled).toBe(false)
    const bodies = preflightFixture.calls.map(
      (call) => (call as { body: { model_id: string } }).body,
    )
    expect(bodies.some((body) => body.model_id === 'model_2')).toBe(true)
    expect(bodies.filter((body) => body.model_id === 'model_2').length).toBeGreaterThanOrEqual(1)

    act(() => {
      dialog.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_2')
    expect(globalModelFixture.restoreConfirmedModel).not.toHaveBeenCalled()
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.modelId).toBe('model_2')
    expect(payload.query).toBe('Question')
    expect(payload.sourceIds).toEqual(['src_2'])
    expect(payload.scope).toMatchObject({ mode: 'selected', sourceIds: ['src_2'] })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
    await waitFor(() =>
      expect(result.current.conversation.confirmedModelId).toBe('model_2'),
    )
  })

  it('PR7：保存目标模型失败不发送并显示错误；再次手动点击可成功发送一次', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_switch_fit',
            requiredInput: 100,
            inputBudget: 2000,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model'],
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    globalModelFixture.saveModel.mockRejectedValueOnce(new Error('save failed'))
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.modelError).toBe(
        'research.target.capacityRecovery.modelSaveFailed',
      ),
    )
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_2')
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.restoreConfirmedModel).not.toHaveBeenCalled()
    const failed = result.current.conversation.autoReading!.dialog!
    expect(failed.applying).toBe(false)
    expect(failed.selectedModelId).toBe('model_2')
    expect(failed.switchEnabled).toBe(true)
    expect(result.current.conversation.autoReading!.dialog).not.toBeNull()

    act(() => {
      failed.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
  })

  it('PR7：目标模型明确未受理 → 回写旧模型、恢复打开前范围、保留草稿且不再发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_switch_fit',
            requiredInput: 100,
            inputBudget: 2000,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model'],
        }),
      )
    }
    controllerFixture.send.mockResolvedValueOnce({
      status: 'blocked',
      error: { code: 'model_unavailable' },
    } as never)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    const openedScope = result.current.scope.getSnapshot()
    expect(openedScope.mode).toBe('all')
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.confirmedModelId).toBe('model_1')
    expect(result.current.conversation.confirmedModelId).toBe('model_1')
    expect(result.current.scope.getSnapshot()).toEqual(openedScope)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    const rejected = result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.applying).toBe(false)
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(rejected.modelError).toBe('research.target.composer.sendFailed')
    // 不自动重试：没有第二次保存或发送。
    await act(async () => {
      await Promise.resolve()
    })
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
  })

  it('PR7：旧模型回写失败显示错误，保留草稿，不自动重试也不宣称一致', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_switch_fit',
            requiredInput: 100,
            inputBudget: 2000,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model'],
        }),
      )
    }
    controllerFixture.send.mockResolvedValueOnce({
      status: 'blocked',
      error: { code: 'model_unavailable' },
    } as never)
    globalModelFixture.restoreConfirmedModel.mockResolvedValueOnce(false)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.modelError).toBe(
        'research.target.capacityRecovery.modelRestoreFailed',
      ),
    )
    expect(result.current.conversation.autoReading!.dialog?.applying).toBe(false)
    expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBeNull()
    expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(false)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    await act(async () => {
      await Promise.resolve()
    })
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: 'replay_snapshot_unavailable', code: 'replay_snapshot_unavailable' },
    {
      label: 'duplicate_execution_confirmation_required',
      code: 'duplicate_execution_confirmation_required',
    },
    { label: 'clear_settlement_pending', code: 'clear_settlement_pending' },
    { label: 'session_busy/not_observed', code: 'session_busy', turnState: 'not_observed' },
    { label: 'session_busy/unknown', code: 'session_busy', turnState: 'unknown' },
    { label: 'session_busy/lookup_pending', code: 'session_busy', turnState: 'lookup_pending' },
  ] as const)(
    'PR7：switch 发送 blocked（$label）→ 立即按明确未受理回滚，不等查回',
    async ({ code, turnState }) => {
      const hook = await openSwitchDialog()
      if (turnState !== undefined) {
        controllerFixture.getSnapshot.mockReturnValue({
          turn: { state: turnState },
          history: [],
          detailCursor: null,
        } as never)
      }
      controllerFixture.send.mockResolvedValueOnce({
        status: 'blocked',
        error: { code },
      } as never)
      act(() => {
        hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
      })
      await waitFor(() =>
        expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'),
      )
      await waitFor(() =>
        expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
      )
      const rejected = hook.result.current.conversation.autoReading!.dialog!
      expect(rejected).not.toBeNull()
      expect(rejected.modelError).toBe('research.target.composer.sendFailed')
      expect(rejected.selectedModelId).toBeNull()
      expect(rejected.switchEnabled).toBe(false)
      expect(rejected.newConversationEnabled).toBe(false)
      expect(rejected.applyEnabled).toBe(false)
      expect(globalModelFixture.confirmedModelId).toBe('model_1')
      expect(hook.result.current.conversation.confirmedModelId).toBe('model_1')
      expect(hook.result.current.scope.getSnapshot()).toEqual({
        mode: 'all',
        sourceIds: [],
        noteIds: [],
        singleSourceId: null,
      })
      expect(editorFixture.snapshot.draftText).toBe('Question')
      expect(controllerFixture.send).toHaveBeenCalledTimes(1)
      expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
      expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
      // blocked 即本次未派发：绝不进入查回等待。
      expect(controllerFixture.lookupSubmission).not.toHaveBeenCalled()
      // 回滚后仍可重新选择候选并重新预检。
      act(() => {
        rejected.onSelectModel('model_2')
      })
      await waitFor(() =>
        expect(hook.result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
      )
    },
  )

  // R4（M2）：本用例是 mock 夹具场景（旧 active turn token 的 submissionLookup 存在时
  // blocked 仍按未受理立即回滚）；真实 controller 集成见文件末尾 R4 集成 describe。
  it('PR7：HIGH-1 mock 夹具场景——存在旧 active turn token 的 submissionLookup 时 blocked 仍立即回滚', async () => {
    const hook = await openSwitchDialog()
    chatFixture.submissionLookup = {
      token: 'tok_old_active_turn',
      acceptance: 'accepted',
      lookupFailed: false,
    }
    act(() => {
      hook.rerender()
    })
    controllerFixture.send.mockResolvedValueOnce({
      status: 'blocked',
      error: { code: 'replay_snapshot_unavailable' },
    } as never)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.modelError).toBe('research.target.composer.sendFailed')
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(globalModelFixture.confirmedModelId).toBe('model_1')
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    expect(controllerFixture.lookupSubmission).not.toHaveBeenCalled()
  })

  it('PR7：blocked 回滚后重新选择候选再 switch——只再保存一次发送一次并成功关闭', async () => {
    const hook = await openSwitchDialog()
    controllerFixture.send.mockResolvedValueOnce({
      status: 'blocked',
      error: { code: 'session_busy' },
    } as never)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    await flushMicrotasks()
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    // 回滚后不自动重试。
    expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull()

    const rejected = hook.result.current.conversation.autoReading!.dialog!
    act(() => {
      rejected.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(2)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.confirmedModelId).toBe('model_2')
    expect(hook.result.current.conversation.confirmedModelId).toBe('model_2')
  })

  it('PR7：restoreConfirmedModel 抛错 → modelError=modelRestoreFailed，applying=false 且不抛出', async () => {
    const hook = await openSwitchDialog()
    globalModelFixture.restoreConfirmedModel.mockRejectedValueOnce(new Error('restore boom'))
    controllerFixture.send.mockResolvedValueOnce({
      status: 'blocked',
      error: { code: 'replay_snapshot_unavailable' },
    } as never)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
        'research.target.capacityRecovery.modelRestoreFailed',
      ),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.applying).toBe(false)
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
  })

  it('PR7：恢复打开前范围抛错不使 applyingRef/按钮死锁', async () => {
    const hook = await openSwitchDialog()
    const scopeValue = hook.result.current.scope as unknown as {
      hydrateScope: (next: unknown, sessionId: string | null) => void
    }
    const originalHydrate = scopeValue.hydrateScope
    let hydrateCalls = 0
    scopeValue.hydrateScope = (next, sessionId) => {
      hydrateCalls += 1
      // 第一次是发送前应用暂选范围；第二次是回滚打开前范围 → 抛错。
      if (hydrateCalls === 2) throw new Error('scope restore failed')
      originalHydrate(next, sessionId)
    }
    controllerFixture.send.mockResolvedValueOnce({
      status: 'blocked',
      error: { code: 'replay_snapshot_unavailable' },
    } as never)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    // 不死锁：重新选择候选可再次预检并发送成功。
    scopeValue.hydrateScope = originalHydrate
    act(() => {
      rejected.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(2)
  })

  it('PR7：applying 同步防重入——连续两次点击只保存一次、只发送一次', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') {
        return pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_switch_fit',
            requiredInput: 100,
            inputBudget: 2000,
          }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model'],
        }),
      )
    }
    const save = deferred<void>()
    globalModelFixture.saveModel.mockImplementationOnce(() => save.promise)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    const dialog = result.current.conversation.autoReading!.dialog!
    act(() => {
      dialog.onSwitchModelAndSend()
      dialog.onSwitchModelAndSend()
    })
    await waitFor(() => expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1))
    expect(controllerFixture.send).not.toHaveBeenCalled()
    await act(async () => {
      save.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).toBeNull())
  })

  it('PR7：迟到候选预检响应失效——只采用最后一次选择，发送使用最新候选模型', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    globalModelFixture.models = [
      { model_id: 'model_1', display_name: 'Model One' },
      { model_id: 'model_2', display_name: 'Model Two' },
      { model_id: 'model_3', display_name: 'Model Three' },
    ]
    const pending2 = deferred<unknown>()
    const pending3 = deferred<unknown>()
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') return pending2.promise
      if (body.model_id === 'model_3') return pending3.promise
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          fittingModels: [
            { modelId: 'model_2', inputBudget: 2000 },
            { modelId: 'model_3', inputBudget: 4000 },
          ],
          actions: ['switch_model'],
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBe('model_2'),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_3')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBe('model_3'),
    )
    await act(async () => {
      pending3.resolve(
        pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_model3_fit',
            requiredInput: 100,
            inputBudget: 4000,
          }),
        ),
      )
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    await act(async () => {
      pending2.resolve(
        pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_model2_fit',
            requiredInput: 100,
            inputBudget: 2000,
          }),
        ),
      )
      await Promise.resolve()
    })
    expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBe('model_3')
    expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true)
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_3')
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.modelId).toBe('model_3')
  })

  it('PR7：候选检查中取消 → 零提交零 PATCH、清理候选状态并丢弃迟到响应', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const pending = deferred<unknown>()
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') return pending.promise
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_hist',
          requiredInput: 1200,
          inputBudget: 800,
          reduceBy: 400,
          fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
          actions: ['switch_model'],
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    const openedScope = result.current.scope.getSnapshot()
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(true),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onCancel()
    })
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    await act(async () => {
      pending.resolve(
        pr6PreflightOk(
          pr6Diagnostic({
            status: 'fit',
            decisionId: 'dec_late_fit',
            requiredInput: 100,
            inputBudget: 2000,
          }),
        ),
      )
      await Promise.resolve()
    })
    expect(result.current.conversation.autoReading!.dialog).toBeNull()
    expect(result.current.scope.getSnapshot()).toEqual(openedScope)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
    expect(globalModelFixture.restoreConfirmedModel).not.toHaveBeenCalled()
  })

  it('PR7：effectivePreflightActions 数据门控——unknown / without_history unknown / inputBudget null 隐藏 new_conversation，空候选隐藏 switch_model', () => {
    const diagnostic = (overrides: Record<string, unknown> = {}): never =>
      pr6Diagnostic({
        status: 'over_limit',
        reason: 'history_only',
        decisionId: 'dec_gate',
        requiredInput: 1200,
        inputBudget: 800,
        reduceBy: 400,
        withoutHistory: { status: 'fit', requiredInput: 100, inputBudget: 2000, reduceBy: 0 },
        fittingModels: [{ modelId: 'model_2', inputBudget: 2000 }],
        actions: ['adjust_sources', 'switch_model', 'new_conversation', 'edit_question'],
        ...overrides,
      }) as never
    expect(effectivePreflightActions(diagnostic())).toEqual([
      'adjust_sources',
      'switch_model',
      'new_conversation',
      'edit_question',
    ])
    expect(effectivePreflightActions(diagnostic({ status: 'unknown' }))).toEqual([
      'adjust_sources',
      'switch_model',
      'edit_question',
    ])
    expect(
      effectivePreflightActions(
        diagnostic({ withoutHistory: { status: 'unknown', requiredInput: null, inputBudget: 2000, reduceBy: 0 } }),
      ),
    ).toEqual(['adjust_sources', 'switch_model', 'edit_question'])
    expect(
      effectivePreflightActions(
        diagnostic({ withoutHistory: { status: 'fit', requiredInput: 100, inputBudget: null, reduceBy: 0 } }),
      ),
    ).toEqual(['adjust_sources', 'switch_model', 'edit_question'])
    expect(effectivePreflightActions(diagnostic({ fittingModels: [] }))).toEqual([
      'adjust_sources',
      'new_conversation',
      'edit_question',
    ])
    expect(effectivePreflightActions(null)).toEqual([])
  })

  it('PR7：仅剩被数据门控隐藏的 new_conversation 时主按钮降级不可用', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr7SwitchOverLimit({
          fittingModels: [],
          actions: ['new_conversation'],
          withoutHistory: { status: 'unknown', requiredInput: null, inputBudget: 2000, reduceBy: 0 },
        }),
      )
    const first = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(first.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(first.result.current.conversation.autoReading!.primary.kind).toBe('unavailable')
    expect(first.result.current.conversation.autoReading!.primary.disabled).toBe(true)
    expect(first.result.current.conversation.autoReading!.primary.reason).toBe(
      'research.target.autoReading.hint.unavailable',
    )
    cleanup()
    preflightFixture.calls.length = 0
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async () =>
      pr6PreflightOk(
        pr7SwitchOverLimit({
          fittingModels: [],
          actions: ['new_conversation'],
          withoutHistory: { status: 'fit', requiredInput: 100, inputBudget: null, reduceBy: 0 },
        }),
      )
    const second = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(second.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    expect(second.result.current.conversation.autoReading!.primary.kind).toBe('unavailable')
    expect(second.result.current.conversation.autoReading!.primary.disabled).toBe(true)
  })

  it('PR7：候选预检失败后重新选择同一候选可重新预检并启用 switch，发送一次成功', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    let candidateCalls = 0
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') {
        candidateCalls += 1
        if (candidateCalls === 1) {
          return {
            ok: false,
            httpStatus: 503,
            code: 'preflight_unavailable',
            retryable: true,
            message: null,
          }
        }
        return pr6PreflightOk(pr7SwitchFit({ decisionId: 'dec_switch_fit_retry' }))
      }
      return pr6PreflightOk(pr7SwitchOverLimit())
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.failed).toBe(true),
    )
    expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(false)
    const failed = result.current.conversation.autoReading!.dialog!
    act(() => {
      failed.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    const ready = result.current.conversation.autoReading!.dialog!
    expect(ready.failed).toBe(false)
    act(() => {
      ready.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_2')
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.modelId).toBe('model_2')
  })

  it('PR7：选择新候选时清除旧 fit 预检——旧响应不能启用 CTA，也不得发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    globalModelFixture.models = [
      { model_id: 'model_1', display_name: 'Model One' },
      { model_id: 'model_2', display_name: 'Model Two' },
      { model_id: 'model_3', display_name: 'Model Three' },
    ]
    const pending3 = deferred<unknown>()
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_3') return pending3.promise
      if (body.model_id === 'model_2') return pr6PreflightOk(pr7SwitchFit())
      return pr6PreflightOk(
        pr7SwitchOverLimit({
          fittingModels: [
            { modelId: 'model_2', inputBudget: 2000 },
            { modelId: 'model_3', inputBudget: 4000 },
          ],
          actions: ['switch_model'],
        }),
      )
    }
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_3')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBe('model_3'),
    )
    expect(result.current.conversation.autoReading!.dialog?.checking).toBe(true)
    expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(false)
    const stale = result.current.conversation.autoReading!.dialog!
    act(() => {
      stale.onSwitchModelAndSend()
    })
    await flushMicrotasks()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
    expect(controllerFixture.send).not.toHaveBeenCalled()
    await act(async () => {
      pending3.resolve(
        pr6PreflightOk(pr7SwitchFit({ decisionId: 'dec_m3_fit', inputBudget: 4000 })),
      )
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_3')
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.modelId).toBe('model_3')
  })

  it('PR7：switchEnabled 在 canExecuteModel(selected)=false 时禁用且点击不保存不发送', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') return pr6PreflightOk(pr7SwitchFit())
      return pr6PreflightOk(pr7SwitchOverLimit())
    }
    globalModelFixture.canExecuteModel.mockImplementation(
      (modelId: string | null) => modelId === 'model_1',
    )
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.selectedModelId).toBe('model_2'),
    )
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    expect(result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(false)
    act(() => {
      result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await flushMicrotasks()
    expect(globalModelFixture.saveModel).not.toHaveBeenCalled()
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('PR7：全局 canExecute=false 但 canExecuteModel(目标)=true 时显式目标模型仍可切换发送一次', async () => {
    globalModelFixture.canExecuteModel.mockImplementation(
      (modelId: string | null) => modelId === 'model_2',
    )
    const hook = await openSwitchDialog()
    globalModelFixture.canExecute = false
    act(() => {
      hook.rerender()
    })
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_2')
    expect(globalModelFixture.restoreConfirmedModel).not.toHaveBeenCalled()
    expect(globalModelFixture.confirmedModelId).toBe('model_2')
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.modelId).toBe('model_2')
  })

  it('PR7：旧 mock 无 canExecuteModel 时回退全局闸门（canExecute=false 阻止发送并回写旧模型）', async () => {
    const hook = await openSwitchDialog()
    globalModelFixture.canExecute = false
    globalModelFixture.canExecuteModel = undefined as never
    act(() => {
      hook.rerender()
    })
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(controllerFixture.send).not.toHaveBeenCalled()
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.confirmedModelId).toBe('model_1')
    expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull()
  })

  it('PR7：旧 mock 无 canExecuteModel 时 fallback 只判 canExecute——confirmedModelId=null 仍可显式目标发送', async () => {
    const hook = await openSwitchDialog()
    globalModelFixture.confirmedModelId = null
    globalModelFixture.canExecute = true
    globalModelFixture.canExecuteModel = undefined as never
    act(() => {
      hook.rerender()
    })
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(globalModelFixture.saveModel).toHaveBeenCalledWith('model_2')
    expect(globalModelFixture.restoreConfirmedModel).not.toHaveBeenCalled()
    expect(globalModelFixture.confirmedModelId).toBe('model_2')
    const payload = controllerFixture.send.mock.calls[0][0] as Record<string, unknown>
    expect(payload.modelId).toBe('model_2')
  })

  it('PR7：新对话 create 抛错/返回 null → 保留会话/范围/草稿，显示错误且可重试成功', async () => {
    const hook = await openNewConversationDialog()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    sessionsFixture.result.create.mockRejectedValueOnce(new Error('create failed'))
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
      'research.target.capacityRecovery.newConversationFailed',
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull()
    sessionsFixture.result.create.mockResolvedValueOnce(null as never)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
      'research.target.capacityRecovery.newConversationFailed',
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    await waitFor(() => expect(editorFixture.snapshot.draftText).toBe('Question'))
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('PR7：新对话 activate 返回 false → 不切换会话、恢复范围、显示错误且可重试', async () => {
    const hook = await openNewConversationDialog()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    runtimeFixture.runtime.activate.mockReturnValueOnce(false)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
      'research.target.capacityRecovery.newConversationFailed',
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull()
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    await waitFor(() => expect(editorFixture.snapshot.draftText).toBe('Question'))
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('PR7：新对话 hydrateScope 抛错 → 回滚范围、不切换会话、显示错误且可重试', async () => {
    const hook = await openNewConversationDialog()
    const scopeBefore = hook.result.current.scope.getSnapshot()
    const scopeValue = hook.result.current.scope as unknown as {
      hydrateScope: (next: unknown, sessionId: string | null) => void
    }
    const originalHydrate = scopeValue.hydrateScope
    scopeValue.hydrateScope = (next, sessionId) => {
      originalHydrate(next, sessionId)
      scopeValue.hydrateScope = originalHydrate
      throw new Error('hydrate failed')
    }
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() => expect(sessionsFixture.result.create).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
      'research.target.capacityRecovery.newConversationFailed',
    )
    expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_1')
    expect(hook.result.current.scope.getSnapshot()).toEqual(scopeBefore)
    expect(editorFixture.snapshot.draftText).toBe('Question')
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onNewConversation()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.activeRef?.sessionId).toBe('sess_new'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(controllerFixture.send).not.toHaveBeenCalled()
  })

  it('PR7：apply 发送 Promise reject 后释放 applying 锁，可取消退出', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.snapshot.baseScope = {
      mode: 'selected',
      sourceIds: ['src_1', 'src_2'],
      singleSourceId: null,
    }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body?: Record<string, unknown> }).body ?? {}
      if (body.decision_id === 'dec_over') {
        return pr6PreflightOk(
          pr6Diagnostic({ status: 'fit', decisionId: 'dec_fit_after_toggle' }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_over',
          actions: ['adjust_sources'],
          reduceBy: 100,
        }),
      )
    }
    controllerFixture.send.mockRejectedValueOnce(new Error('network'))
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    await act(async () => {
      result.current.conversation.autoReading!.dialog?.onApply()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    expect(result.current.conversation.autoReading!.dialog?.failed).toBe(true)
    act(() => {
      result.current.conversation.autoReading!.dialog?.onCancel()
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog).toBeNull(),
    )
  })

  it('PR7：apply 同步连点只发送一次', async () => {
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    editorFixture.snapshot.baseScope = {
      mode: 'selected',
      sourceIds: ['src_1', 'src_2'],
      singleSourceId: null,
    }
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body?: Record<string, unknown> }).body ?? {}
      if (body.decision_id === 'dec_over') {
        return pr6PreflightOk(
          pr6Diagnostic({ status: 'fit', decisionId: 'dec_fit_after_toggle' }),
        )
      }
      return pr6PreflightOk(
        pr6Diagnostic({
          status: 'over_limit',
          reason: 'documents_total',
          decisionId: 'dec_over',
          actions: ['adjust_sources'],
          reduceBy: 100,
        }),
      )
    }
    const pending = deferred<{ status: 'ok'; value: { turnId: string } }>()
    controllerFixture.send.mockImplementationOnce(() => pending.promise)
    const { result } = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      result.current.conversation.autoReading!.dialog?.onToggleSource('src_2')
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog?.applyEnabled).toBe(true),
    )
    const dialog = result.current.conversation.autoReading!.dialog!
    act(() => {
      dialog.onApply()
      dialog.onApply()
    })
    await waitFor(() => expect(controllerFixture.send).toHaveBeenCalledTimes(1))
    await act(async () => {
      pending.resolve({ status: 'ok', value: { turnId: 'turn_1' } })
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
  })

  it('PR7：send 返回 stale → 按未受理回滚，恢复旧模型与打开前范围，不重发', async () => {
    const hook = await openSwitchDialog()
    controllerFixture.send.mockResolvedValueOnce({ status: 'stale' } as never)
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledWith('model_1'),
    )
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.applying).toBe(false),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.modelError).toBe('research.target.composer.sendFailed')
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(rejected.newConversationEnabled).toBe(false)
    expect(rejected.applyEnabled).toBe(false)
    expect(globalModelFixture.confirmedModelId).toBe('model_1')
    expect(editorFixture.snapshot.draftText).toBe('Question')
    expect(hook.result.current.scope.getSnapshot()).toEqual({
      mode: 'all',
      sourceIds: [],
      noteIds: [],
      singleSourceId: null,
    })
    expect(controllerFixture.send).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.saveModel).toHaveBeenCalledTimes(1)
    expect(globalModelFixture.restoreConfirmedModel).toHaveBeenCalledTimes(1)
    expect(controllerFixture.lookupSubmission).not.toHaveBeenCalled()
  })
})

// R4（M2）：真实 ResearchGlobalModelProvider + 真实 createConversationController
// 的最小集成覆盖——只 mock HTTP（apiClient）、流式传输与 editor/scope 夹具，
// 验证“保存模型 → runGuarded 目标模型 → 发送”的真实顺序与真实 blocked/stale 回滚。
describe('useTargetConversation · R4（M2）真实 provider + 真实 controller 集成', () => {
  let restoreApi: (() => void) | null = null

  afterEach(() => {
    restoreApi?.()
    restoreApi = null
    realQueryClient = null
    globalModelFixture.useReal = false
    chatFixture.conversation = null
  })

  const installModelApi = (options: { order: string[]; restoreFails?: boolean }): void => {
    const preferences = {
      project_id: 'proj_1',
      default_context_level: 'focused',
      preferred_model_id: 'model_1' as string | null,
      updated_by: 1,
      updated_at: null,
    }
    const models = [
      {
        model_id: 'model_1',
        display_name: 'Model One',
        entry_context_levels: { chat: ['focused'] },
        supports_document_context: false,
      },
      {
        model_id: 'model_2',
        display_name: 'Model Two',
        entry_context_levels: { chat: ['focused'] },
        supports_document_context: false,
      },
    ]
    const getSpy = vi.spyOn(apiClient, 'get').mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.endsWith('/models')) return { data: { models } } as never
      if (path.endsWith('/execution-preferences')) return { data: preferences } as never
      throw new Error(`unexpected GET ${path}`)
    })
    const patchSpy = vi.spyOn(apiClient, 'patch').mockImplementation(async (url: string, body: unknown) => {
      const path = String(url)
      if (!path.endsWith('/execution-preferences')) {
        throw new Error(`unexpected PATCH ${path}`)
      }
      const next = (body as { preferred_model_id?: string | null } | undefined)?.preferred_model_id ?? null
      options.order.push(`patch:${String(next)}`)
      if (next === 'model_1' && options.restoreFails === true) {
        throw new Error('restore failed')
      }
      return { data: { ...preferences, preferred_model_id: next } } as never
    })
    restoreApi = () => {
      getSpy.mockRestore()
      patchSpy.mockRestore()
      restoreApi = null
    }
  }

  const openRealSwitchDialog = async (
    options: { restoreFails?: boolean; seedActiveTurn?: boolean } = {},
  ) => {
    const order: string[] = []
    const streamInputs: Array<{ modelId: string; query: string; scope: unknown }> = []
    const transport: ConversationTransport = {
      openStream: (input) => {
        streamInputs.push({
          modelId: input.modelId,
          query: input.query,
          scope: input.scope,
        })
        order.push(`stream:${input.modelId}`)
        return { abort: vi.fn() }
      },
      getSubmission: vi.fn(async () => null),
    }
    const controller = createConversationController({
      ref: SESSION_REF,
      authGeneration: 0,
      transport,
    })
    if (options.seedActiveTurn === true) {
      const seeded = await controller.send({
        query: '旧问题',
        modelId: 'model_1',
        sourceIds: [],
        noteIds: [],
        scope: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        editorRevision: 1,
        draftToken: 'tok_setup',
        editorIntentHash: 'hash_setup',
        idempotencyKey: 'idem_setup',
        operationId: 'op_setup',
      })
      expect(seeded.status).toBe('ok')
      order.length = 0
    }
    installModelApi({ order, restoreFails: options.restoreFails })
    chatFixture.conversation = controller
    globalModelFixture.useReal = true
    preflightFixture.handler = async (input: unknown) => {
      const body = (input as { body: { model_id: string } }).body
      if (body.model_id === 'model_2') return pr6PreflightOk(pr7SwitchFit())
      return pr6PreflightOk(pr7SwitchOverLimit())
    }
    displayFixture.display = { surface: 'global', ref: SESSION_REF }
    const hook = renderHook(useTargetHarness, { wrapper })
    await waitFor(
      () => expect(hook.result.current.conversation.confirmedModelId).toBe('model_1'),
      { timeout: 3000 },
    )
    await waitFor(
      () => expect(hook.result.current.conversation.autoReading!.status).toBe('over_limit'),
      { timeout: 3000 },
    )
    act(() => {
      hook.result.current.conversation.autoReading!.primary.onActivate()
    })
    await waitFor(() => expect(hook.result.current.conversation.autoReading!.dialog).not.toBeNull())
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onToggleSource('src_1')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.checking).toBe(false),
    )
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSelectModel('model_2')
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.switchEnabled).toBe(true),
    )
    return { hook, controller, order, streamInputs }
  }

  it('R4-M2 集成：switch 保存模型 → runGuarded 目标模型 → 发送一次，顺序与 scope/modelId 正确', async () => {
    const { hook, order, streamInputs } = await openRealSwitchDialog()
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog).toBeNull(),
    )
    expect(order).toEqual(['patch:model_2', 'stream:model_2'])
    expect(streamInputs).toHaveLength(1)
    expect(streamInputs[0].modelId).toBe('model_2')
    expect(streamInputs[0].query).toBe('Question')
    expect(streamInputs[0].scope).toMatchObject({
      mode: 'selected',
      // 弹窗默认全选可见来源；onToggleSource('src_1') 取消 src_1 后只剩 src_2。
      sourceIds: ['src_2'],
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.confirmedModelId).toBe('model_2'),
    )
    expect(editorFixture.snapshot.draftText).toBe('Question')
  })

  it('R4-M2 集成：真实 controller blocked（session_busy）→ 未新增派发，恢复旧模型并显示 sendFailed', async () => {
    const { hook, order, streamInputs } = await openRealSwitchDialog({ seedActiveTurn: true })
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
        'research.target.composer.sendFailed',
      ),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.applying).toBe(false)
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(streamInputs).toHaveLength(1)
    expect(streamInputs[0].query).toBe('旧问题')
    expect(order).toEqual(['patch:model_2', 'patch:model_1'])
    await waitFor(() =>
      expect(hook.result.current.conversation.confirmedModelId).toBe('model_1'),
    )
    expect(globalModelFixture.confirmedModelId).toBe('model_1')
    expect(editorFixture.snapshot.draftText).toBe('Question')
  })

  it('R4-M2 集成：真实 controller stale（invalidate）→ transport 未派发，恢复旧模型并显示 sendFailed', async () => {
    const { hook, controller, order, streamInputs } = await openRealSwitchDialog()
    act(() => {
      controller.invalidate()
    })
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
        'research.target.composer.sendFailed',
      ),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.applying).toBe(false)
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(rejected.newConversationEnabled).toBe(false)
    expect(rejected.applyEnabled).toBe(false)
    expect(streamInputs).toHaveLength(0)
    expect(order).toEqual(['patch:model_2', 'patch:model_1'])
    await waitFor(() =>
      expect(hook.result.current.conversation.confirmedModelId).toBe('model_1'),
    )
    expect(editorFixture.snapshot.draftText).toBe('Question')
  })

  it('R4-M2 集成：blocked 后恢复旧模型失败 → modelError=modelRestoreFailed，不重发不锁死', async () => {
    const { hook, order, streamInputs } = await openRealSwitchDialog({
      seedActiveTurn: true,
      restoreFails: true,
    })
    act(() => {
      hook.result.current.conversation.autoReading!.dialog?.onSwitchModelAndSend()
    })
    await waitFor(() =>
      expect(hook.result.current.conversation.autoReading!.dialog?.modelError).toBe(
        'research.target.capacityRecovery.modelRestoreFailed',
      ),
    )
    const rejected = hook.result.current.conversation.autoReading!.dialog!
    expect(rejected).not.toBeNull()
    expect(rejected.applying).toBe(false)
    expect(rejected.selectedModelId).toBeNull()
    expect(rejected.switchEnabled).toBe(false)
    expect(streamInputs).toHaveLength(1)
    expect(order).toEqual(['patch:model_2', 'patch:model_1'])
    // 保存成功且恢复失败：confirmed 保持新模型（不谎报已回滚）。
    await waitFor(() =>
      expect(hook.result.current.conversation.confirmedModelId).toBe('model_2'),
    )
    expect(editorFixture.snapshot.draftText).toBe('Question')
  })
})
