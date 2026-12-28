/**
 * #1731 HIGH-2：目标壳历史/恢复错误轮 Retry 的行为级测试。
 *
 * 通过真实 `TargetConversation` + 真实 `ResearchChatPanel` 渲染一条历史错误轮，
 * 点击 Retry 后必须把**该轮**（带冻结 contextLevel/scopeSnapshot）交给
 * `conversation.retryTurn`，而不是落回 `onSend` stub（静默无效）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider } from '@/lib/research/scope'
import { resetGlobalModelStub } from '@/test/global-model-stub'
import type { ResearchChatTurn } from '@/lib/hooks/use-research-chat'
import { TargetConversation } from './TargetConversation'
import type { TargetConversationState } from './use-target-conversation'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts === undefined ? key : `${key}|${JSON.stringify(opts)}`,
    language: 'en-US',
    setLanguage: vi.fn(),
  }),
}))

vi.mock('@/components/ui/markdown-renderer', () => ({
  MarkdownRenderer: ({ children }: { children: ReactNode }) => (
    <div data-testid="markdown">{children}</div>
  ),
}))

vi.mock('@/lib/hooks/use-research-global-model')

const PROJECT_ID = 'proj_1'

function archivedUserTurn(): ResearchChatTurn {
  return {
    id: 'turn-old-user',
    role: 'user',
    content: 'Question',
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
    serverMessageId: null,
    generationId: null,
  }
}

function archivedErrorTurn(): ResearchChatTurn {
  return {
    id: 'turn-old',
    role: 'assistant',
    content: '',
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
  }
}

function conversationState(
  overrides: Partial<TargetConversationState>,
): TargetConversationState {
  const state = {
    sessionWired: true,
    runtimeAvailable: true,
    noActiveSession: false,
    sessions: null,
    activeRef: {
      domain: 'research',
      kind: 'global',
      projectId: PROJECT_ID,
      sessionId: 'sess_1',
      sourceId: null,
    },
    confirmedModelId: 'm-local',
    confirmedModel: {
      model_id: 'm-local',
      display_name: 'Local M',
      provider_is_external: false,
      supports_document_context: true,
      entry_context_levels: { chat: ['focused', 'document'] },
    },
    noteContextModelLabel: (modelId: string) => modelId,
    turns: [archivedUserTurn(), archivedErrorTurn()],
    isStreaming: false,
    backgroundNotice: null,
    resolveChatOrigin: async () => null,
    conversation: null,
    sessionMeta: null,
    sessionCards: [],
    submissionLookup: null,
    markerWriteFailed: false,
    refreshMarkerLookups: undefined,
    editor: {
      snapshot: null,
      controller: null,
      transportWired: false,
      setDraftText: vi.fn(),
      setScope: vi.fn(),
      setChatAnchor: vi.fn(),
      setReaderAnchor: vi.fn(),
      flush: vi.fn(async () => 'skipped'),
      hold: vi.fn(),
      release: vi.fn(),
      retrySave: vi.fn(async () => 'skipped'),
      adoptServerVersion: vi.fn(async () => 'skipped'),
      saveLocalOverServer: vi.fn(async () => 'skipped'),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
      markTokenConsumed: vi.fn(),
      canSubmit: vi.fn(() => ({ allowed: true })),
      restoreDraft: vi.fn(),
      refreshDraftCandidates: vi.fn(),
      releaseDocument: vi.fn(),
    },
    editorSnapshot: null,
    submissionReady: undefined,
    canExecute: true,
    blockedHint: '',
    scopeBlockedText: null,
    sendError: null,
    canPinSingleSource: true,
    workPurpose: null,
    setWorkPurpose: vi.fn(),
    purposeInferenceAvailable: false,
    contextLevel: 'focused',
    allowedContextLevels: ['focused', 'document'],
    setContextLevel: vi.fn(),
    contextLevelBlockedText: null,
    send: vi.fn(async () => true),
    sendWithPurpose: vi.fn(async () => true),
    sendWithContextLevel: vi.fn(async () => true),
    retryTurn: vi.fn(async () => true),
    canRetryTurn: vi.fn(() => true),
    retrySubmission: vi.fn(async () => true),
    clearSendError: vi.fn(),
    openSession: vi.fn(),
    newSession: async () => {},
    pinSingleSource: vi.fn(() => true),
    viewGeneration: 0,
    followTailNotice: null,
    consumeFollowTailNotice: vi.fn(),
    reportUserScrollTakeover: vi.fn(),
    registerPositionFlush: vi.fn(),
    writeChatAnchor: vi.fn(),
    flushPosition: vi.fn(),
    ...overrides,
  }
  return state as unknown as TargetConversationState
}

let queryClient: QueryClient

function renderConversation(conversation: TargetConversationState) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider projectId={PROJECT_ID} role="owner" userId="user_1">
        <ResearchScopeProvider userId="user_1" projectId={PROJECT_ID}>
          <TargetConversation
            conversation={conversation}
            onOpenHistory={vi.fn()}
            onNewConversation={vi.fn()}
            onOpenCitation={vi.fn()}
            rightPane={null}
            onOpenRightPane={vi.fn()}
            onOpenSearch={vi.fn()}
            onOpenCompare={vi.fn()}
            searchAvailable
            compareAvailable
            secondaryBlockedReason={null}
            compactScopeChip={null}
            onCompactScopeChipActivate={vi.fn()}
          />
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  cleanup()
  localStorage.clear()
  resetGlobalModelStub()
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
})

afterEach(() => {
  cleanup()
})

describe('#1731 HIGH-2：target 历史错误轮 Retry 接线', () => {
  it('点击历史错误轮 Retry → conversation.retryTurn(该轮冻结档位/范围)，不落 onSend stub', () => {
    const conversation = conversationState({})
    renderConversation(conversation)
    const retryButton = screen.getByRole('button', { name: 'research.chatRetry' })
    fireEvent.click(retryButton)
    expect(conversation.retryTurn).toHaveBeenCalledTimes(1)
    const [retryText, turn] = (conversation.retryTurn as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, ResearchChatTurn]
    expect(retryText).toBe('Question')
    expect(turn.id).toBe('turn-old')
    expect(turn.contextLevel).toBe('document')
    expect(turn.scopeSnapshot).toEqual({
      mode: 'selected',
      sourceIds: ['src_1'],
      noteIds: ['note_1'],
      singleSourceId: null,
    })
    expect(conversation.send).not.toHaveBeenCalled()
  })

  it('canRetryTurn=false 时历史错误轮不渲染 Retry 按钮', () => {
    const conversation = conversationState({ canRetryTurn: vi.fn(() => false) })
    renderConversation(conversation)
    expect(screen.queryByRole('button', { name: 'research.chatRetry' })).toBeNull()
  })
})

describe('#1766 HIGH-1：用途 UI 移除后不再接线回答脚注「改用途」', () => {
  it('用途能力可用且回答带用途来源时，脚注不渲染「改用途」按钮，也不向 composer 预填', () => {
    const conversation = conversationState({
      purposeInferenceAvailable: true,
      turns: [
        archivedUserTurn(),
        {
          ...archivedErrorTurn(),
          status: 'done',
          content: 'Answer',
          errorCode: null,
          errorMessage: null,
          workPurpose: 'document_qa',
          workPurposeSource: 'explicit',
        },
      ],
    })
    renderConversation(conversation)
    expect(screen.getByTestId('chat-turn-purpose')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-turn-purpose-change')).toBeNull()
    expect(conversation.editor.setDraftText).not.toHaveBeenCalled()
  })
})
