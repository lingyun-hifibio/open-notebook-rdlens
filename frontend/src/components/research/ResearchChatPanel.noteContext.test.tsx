import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import { ResearchChatPanel } from './ResearchChatPanel'
import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider } from '@/lib/research/scope'
import type { ResearchChatTurn } from '@/lib/hooks/use-research-chat'
import type { ConversationController, ConversationSnapshot } from '@/lib/research/session-runtime'
import type { ConversationTurn } from '@/lib/research/conversation-machine'
import {
  NOTE_CONTEXT_CONTRACT_VERSION,
  type ResearchNoteContextProjection,
} from '@/lib/research/session-contract'
import { createSseState } from '@/lib/research/sse'
import type { EditorSnapshot } from '@/lib/research/types'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${Object.values(opts).join(',')}` : key,
    language: 'en-US',
    setLanguage: vi.fn(),
  }),
}))

const USER_ID = 'u1'
const PROJECT_ID = 'p1'

const projection = (
  overrides: Partial<ResearchNoteContextProjection> = {},
): ResearchNoteContextProjection => ({
  contract: NOTE_CONTEXT_CONTRACT_VERSION,
  ref: 'nc_ref_1',
  expiresAt: '2026-12-08T08:00:00Z',
  expiresAtMs: Date.parse('2026-12-08T08:00:00Z'),
  executionEpoch: 7,
  synthesisScopes: ['relevant', 'all_selected'],
  model: {
    modelId: 'qwen3.6-local',
    providerId: 'local',
    executionRevision: 3,
    providerExecutionRevision: 3,
    contextLevel: 'long',
    workPurpose: { level: 'deep', source: 'user' },
  },
  frozen: {
    notes: 2,
    documents: 1,
    noteChars: 2000,
    documentChars: 100,
    frozenInputTokens: 2100,
    modelInputCap: 32768,
    zeroSend: false,
  },
  redemption: {
    state: 'offered',
    synthesisScope: null,
    generationId: null,
    jobId: null,
    retryable: false,
  },
  estimatedNoteTokens: null,
  estimatedCalls: null,
  estimatedCallsWindow: null,
  requiresConfirmation: false,
  ...overrides,
})

const handoff = (overrides: Partial<ConversationTurn['noteContext']> = {}) => ({
  phase: 'projected' as const,
  projection: projection(),
  chosenScope: 'relevant' as const,
  generationId: null,
  jobId: null,
  lastError: null,
  attempts: 0,
  protocolError: null,
  ...overrides,
})

const liveTurn = (
  noteContext: ConversationTurn['noteContext'],
): ConversationTurn => ({
  identity: {
    authGeneration: 1,
    sessionKey: 'research.v1:u1:p1:sess_1',
    sessionId: 'sess_1',
    turnId: 'gen_1',
    draftToken: 'tok_1',
    idempotencyKey: 'idem_1',
    requestedRevision: 1,
    editorIntentHash: 'hash',
    observedRevision: 1,
    generationId: 'gen_1',
    attempt: 0,
    lastEventId: 3,
    detached: false,
    terminal: 'done',
  },
  state: 'terminal',
  sse: {
    ...createSseState(),
    answer: 'answer',
    terminal: 'done',
  },
  query: 'question',
  operationId: null,
  accepted: null,
  errorCode: null,
  errorMessage: null,
  gapDetected: false,
  lookup: null,
  clearPending: false,
  incomplete: false,
  external: false,
  noteContext,
  contextExecution: null,
  contextLevel: 'focused',
  scopeSnapshot: null,
})

const chatTurn = (noteContext: ConversationTurn['noteContext']): ResearchChatTurn => ({
  id: 'history_1',
  role: 'assistant',
  content: 'historical answer',
  thinking: '',
  citations: [],
  usage: null,
  resolvedMode: null,
  status: 'done',
  reconnectCount: 0,
  errorCode: null,
  errorMessage: null,
  coverageJobId: null,
  scopeSnapshot: null,
  serverMessageId: 'msg_1',
  generationId: 'gen_0',
  noteContext,
})

const editor = (): EditorSnapshot =>
  ({
    ref: {
      domain: 'research',
      kind: 'global',
      projectId: PROJECT_ID,
      sessionId: 'sess_1',
      sourceId: null,
    },
    phase: 'ready',
    loading: false,
    revision: 3,
    intentHash: 'hash',
    draftText: 'draft',
    draftToken: 'tok_1',
    consumedToken: null,
    baseScope: null,
    singleSourceId: null,
    noteIds: [],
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
    writerId: 'writer_1',
    lastSavedAt: null,
    pendingMutations: 0,
    restoreCandidates: [],
    holds: [],
    transportAvailable: true,
    positionUnavailable: false,
    invalidated: false,
    oversize: false,
  }) as EditorSnapshot

function controller(
  turn: ConversationTurn | null,
  exchangeNoteContext: (input: {
    scope: 'relevant' | 'all_selected'
  }) => Promise<unknown> = vi.fn(async () => ({ status: 'ok' as const })),
): ConversationController {
  const snapshot: ConversationSnapshot = {
    version: 1,
    sessionKey: 'research.v1:u1:p1:sess_1',
    authGeneration: 1,
    turn,
    history: [],
    detailMessages: [],
    detailCursor: null,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    exchangeNoteContext,
  } as unknown as ConversationController
}

function renderPanel(input: {
  turns?: ResearchChatTurn[]
  turn?: ConversationTurn | null
  exchange?: (input: { scope: 'relevant' | 'all_selected' }) => Promise<unknown>
  noteContextEnabled?: boolean
  onResubmit?: (turn: ResearchChatTurn) => void
  onOpenJob?: (jobId: string, trigger: HTMLElement | null) => void
}) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: 0 } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
        <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
          <ResearchChatPanel
            turns={input.turns ?? []}
            isStreaming={false}
            onSend={vi.fn(async () => true)}
            onSendCoverage={vi.fn(async () => ({
              status: 'accepted' as const,
              jobId: 'job_1',
              generationId: 'gen_1',
              registration: 'registered' as const,
            }))}
            editorSnapshot={editor()}
            conversation={controller(input.turn ?? null, input.exchange)}
            onSendSession={vi.fn(async () => true)}
            confirmedModelId="qwen3.6-local"
            noteContextModelLabel={(id) => `label:${id}`}
            noteContextEnabled={input.noteContextEnabled ?? true}
            onNoteContextResubmit={input.onResubmit}
            onOpenNoteContextJob={input.onOpenJob}
          />
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('#1500 P11：ResearchChatPanel 交接卡接线', () => {
  it('turn 无 noteContext 时不渲染卡片', () => {
    renderPanel({})
    expect(screen.queryByTestId('chat-note-context-handoff')).not.toBeInTheDocument()
  })

  it('live 投影存在时渲染卡片；提交调用 controller.exchangeNoteContext', () => {
    const exchange = vi.fn(async () => ({ status: 'ok' as const }))
    renderPanel({ turn: liveTurn(handoff()), exchange })
    expect(screen.getByTestId('chat-note-context-handoff')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-note-context-scope-all-selected'))
    fireEvent.click(screen.getByTestId('chat-note-context-submit'))
    expect(exchange).toHaveBeenCalledWith({ scope: 'all_selected' })
  })

  it('redeemed：卡内打开任务回调透传 jobId', () => {
    const onOpenJob = vi.fn()
    renderPanel({
      turn: liveTurn(
        handoff({
          phase: 'redeemed',
          jobId: 'job_42',
          projection: projection({
            redemption: {
              state: 'redeemed',
              synthesisScope: 'relevant',
              generationId: 'gen_42',
              jobId: 'job_42',
              retryable: false,
            },
          }),
        }),
      ),
      onOpenJob,
    })
    fireEvent.click(screen.getByTestId('chat-note-context-open-job'))
    expect(onOpenJob).toHaveBeenCalledWith('job_42', expect.anything())
  })

  it('历史 turn 的投影仍展示，但兑换门禁关闭、重新提交可用', () => {
    const onResubmit = vi.fn()
    renderPanel({ turns: [chatTurn(handoff())], onResubmit })
    expect(screen.getByTestId('chat-note-context-handoff')).toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-submit')).toBeDisabled()
    expect(screen.getByTestId('chat-note-context-gate')).toHaveTextContent(
      'research.noteContext.notCurrent',
    )
    fireEvent.click(screen.getByTestId('chat-note-context-resubmit'))
    expect(onResubmit).toHaveBeenCalledTimes(1)
  })

  it('noteContextEnabled=false 时不渲染卡片', () => {
    renderPanel({ turn: liveTurn(handoff()), noteContextEnabled: false })
    expect(screen.queryByTestId('chat-note-context-handoff')).not.toBeInTheDocument()
  })
})
