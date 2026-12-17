import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import { ResearchSourceChatPanel } from './ResearchSourceChatPanel'
import { useResearchSourceChat } from '@/lib/hooks/use-research-source-chat'
import {
  resetGlobalModelStub,
  setGlobalModelStub,
} from '@/test/global-model-stub'

// Issue #182 Red：Source Chat 面板——新会话/会话选择、消息气泡、citation
// 点击高亮联动（onHighlightPage）、streaming 输入禁用、两类错误文案与重试。
// #243 §6.4：发送走顶层守卫，模型不再由本面板提供（测试替身提供快照）。

vi.mock('@/lib/hooks/use-research-source-chat', () => ({
  useResearchSourceChat: vi.fn(),
}))

// 被测对象不是全局模型本身
vi.mock('@/lib/hooks/use-research-global-model')

// PR-5b（D5）：source 面板直接消费 session runtime 的 source editor。
vi.mock('@/lib/hooks/research-session-runtime', () => ({
  useResearchSessionRuntimeOptional: vi.fn(() => null),
  useSessionSnapshot: vi.fn(() => ({ viewerUserId: '1' })),
}))
vi.mock('@/lib/hooks/use-research-editor', () => ({
  useResearchEditor: vi.fn(() => ({
    snapshot: null,
    controller: null,
    setDraftText: vi.fn(),
    flush: vi.fn(async () => 'saved'),
    hold: vi.fn(),
    release: vi.fn(),
    clearAfterSubmission: vi.fn(async () => 'cleared'),
  })),
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${String(opts.page ?? opts.count ?? '')}` : key,
  }),
}))

vi.mock('@/components/ui/markdown-renderer', () => ({
  MarkdownRenderer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="markdown">{children}</div>
  ),
}))

import type {
  ResearchSourceChatTurn,
  UseResearchSourceChatResult,
  UseResearchSourceChatSessionOptions,
} from '@/lib/hooks/use-research-source-chat'
import type {
  WireSelectionContext,
  WireSelectionProjection,
} from '@/lib/research/session-contract'
import { selectionContextToWire } from '@/lib/research/session-contract'
import type { ResearchCitationDisplayItem } from '@/lib/research/types'
import { useResearchSessionRuntimeOptional } from '@/lib/hooks/research-session-runtime'
import { useResearchEditor } from '@/lib/hooks/use-research-editor'
import { createEditorState } from '@/lib/research/editor-machine'
import type { ConversationController } from '@/lib/research/session-runtime'

function makeChatResult(overrides: Partial<UseResearchSourceChatResult> = {}): UseResearchSourceChatResult {
  return {
    turns: [],
    isStreaming: false,
    send: vi.fn(),
    sessions: [],
    activeSessionId: null,
    selectSession: vi.fn(),
    loadDetailError: null,
    retryableQuery: null,
    retry: vi.fn(),
    ...overrides,
  }
}

describe('ResearchSourceChatPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetGlobalModelStub()
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(null)
    vi.mocked(useResearchEditor).mockReturnValue({
      snapshot: null,
      controller: null,
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    } as never)
  })

  function renderPanel(onHighlightPage = vi.fn()) {
    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={onHighlightPage} />)
    return { onHighlightPage }
  }

  it('渲染标题与新会话按钮；空 turns 展示空态文案', () => {
    renderPanel()
    expect(screen.getByText('research.sourceChat.title')).toBeInTheDocument()
    expect(screen.getByTestId('srcchat-new-session')).toBeInTheDocument()
    expect(screen.getByText('research.sourceChat.emptyState')).toBeInTheDocument()
  })

  it('UIOPT-A：顶栏为展开按钮预留右侧空间（lg:pr-36；不靠 z-index 遮挡 New session）', () => {
    renderPanel()
    const topbar = screen.getByTestId('srcchat-topbar')
    // 预留与按钮可见性同条件：<1024px（compact）按钮隐藏，恢复原始 px-4（评审 M1）
    expect(topbar).toHaveClass('px-4', 'lg:pr-36')
    // New session 按钮仍可达（在预留区左侧）
    expect(screen.getByTestId('srcchat-new-session')).toBeInTheDocument()
  })

  it('新会话按钮触发 selectSession(null)', () => {
    const chat = makeChatResult()
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()
    fireEvent.click(screen.getByTestId('srcchat-new-session'))
    expect(chat.selectSession).toHaveBeenCalledWith(null)
  })

  it('会话列表展示 title 与 updated_at；点击选择历史会话', () => {
    const chat = makeChatResult({
      sessions: [
        {
          session_id: 'sess_a',
          title: '方法学讨论',
          source_id: 'src_1',
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-02T00:00:00Z',
        },
        {
          session_id: 'sess_b',
          title: null,
          source_id: 'src_1',
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-03T00:00:00Z',
        },
      ],
      activeSessionId: 'sess_b',
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    const list = screen.getByTestId('srcchat-sessions')
    expect(list).toHaveTextContent('方法学讨论')
    expect(list).toHaveTextContent('2026-08-03T00:00:00Z') // 无 title 回退 session_id 展示

    fireEvent.click(screen.getByTestId('srcchat-session-sess_a'))
    expect(chat.selectSession).toHaveBeenCalledWith('sess_a')
    // 活动会话标记 aria-current
    expect(screen.getByTestId('srcchat-session-sess_b')).toHaveAttribute('aria-current', 'true')
  })

  it('citation 点击回调 onHighlightPage(page_idx)；无页码的 citation 不回调', () => {
    const onHighlightPage = vi.fn()
    const chat = makeChatResult({
      turns: [
        { id: 'user_1', role: 'user', content: 'q', thinking: '', citations: [], usage: null, resolvedMode: null, degradationReasons: [], sourceRef: null, status: 'done', reconnectCount: 0, errorCode: null, errorMessage: null },
        {
          id: 'a1',
          role: 'assistant',
          content: '答',
          thinking: '',
          citations: [
            {
              citation_id: 'c_1',
              claim: '带页码声明',
              doc_id: 'doc_1',
              page_idx: 2,
            },
            {
              citation_id: 'c_2',
              claim: '无页码声明',
              doc_id: 'doc_1',
              page_idx: null,
            },
          ],
          usage: null,
          resolvedMode: null,
          degradationReasons: [],
          sourceRef: null,
          status: 'done',
          reconnectCount: 0,
          errorCode: null,
          errorMessage: null,
        },
      ],
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={onHighlightPage} />)

    fireEvent.click(screen.getByTestId('research-citation-click-c_1'))
    expect(onHighlightPage).toHaveBeenCalledWith(2)

    // 无页码 citation 不渲染点击入口
    expect(screen.queryByTestId('research-citation-click-c_2')).toBeNull()
  })

  it('#109：shared 下本地模型被后端能力禁用 → legacy 发送入口显示后端 message 且禁用', () => {
    const sharedMessage =
      '当前 GPU 正与其他任务共用，可用显存不足以支撑 Research 使用本地模型，请改用外部 AI 模型。'
    setGlobalModelStub({
      canExecute: false,
      blockedReason: 'local-unavailable-shared-gpu',
      localModelUnavailableMessage: sharedMessage,
    })
    renderPanel()
    expect(screen.getByTestId('srcchat-model-blocked-hint').textContent).toBe(sharedMessage)
    expect(screen.getByTestId('srcchat-input')).toBeDisabled()
    expect(screen.getByTestId('srcchat-send')).toBeDisabled()
  })

  it('streaming 中输入与发送按钮禁用；结束后恢复', () => {
    const chat = makeChatResult({ isStreaming: true })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()
    const input = screen.getByTestId('srcchat-input')
    expect(input).toBeDisabled()
    expect(screen.getByTestId('srcchat-send')).toBeDisabled()
    expect(screen.getByText(/research\.sourceChat\.disconnected|research\.chatStreaming/)).toBeInTheDocument()
  })

  it('usage 元数据徽标：resolvedMode / degradationReasons / sourceRef.documentVersion', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a1',
        role: 'assistant',
        content: '答',
        thinking: '',
        citations: [],
        usage: { input_tokens: 100, output_tokens: 20 },
        resolvedMode: 'hybrid_rag',
        degradationReasons: ['source_over_direct_cap'],
        sourceRef: { sourceId: 'src_1', documentId: 'doc_1', documentVersion: 'v2' },
        status: 'done',
        reconnectCount: 0,
        errorCode: null,
        errorMessage: null,
      }],
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    const badges = screen.getByTestId('srcchat-turn-meta-a1')
    expect(badges).toHaveTextContent('hybrid_rag')
    expect(badges).toHaveTextContent('research.sourceChat.degradedBadge')
    expect(badges).toHaveTextContent('v2')
  })

  it('G5-D B4：受限零哨兵 usage 显示未知，不渲染 0 in / 0 out', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a_restricted',
        role: 'assistant',
        content: '',
        thinking: '',
        citations: [],
        usage: { input_tokens: 0, output_tokens: 0 },
        resolvedMode: null,
        degradationReasons: ['content_restricted'],
        sourceRef: null,
        recordVisibility: 'restricted',
        status: 'done',
        reconnectCount: 0,
        errorCode: null,
        errorMessage: null,
      }],
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    const meta = screen.getByTestId('srcchat-turn-meta-a_restricted')
    expect(meta).toHaveTextContent('research.execution.usageUnknown')
    expect(meta.textContent).not.toMatch(/\b0 in\b/)
    expect(meta.textContent).not.toMatch(/\b0 out\b/)
  })

  it('409 活动冲突终态：展示本地化 conflictBusy 文案与重试', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a1',
        role: 'assistant',
        content: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        degradationReasons: [],
        sourceRef: null,
        status: 'error',
        reconnectCount: 0,
        errorCode: 'conflict_busy',
        errorMessage: 'another active turn',
      }],
      retryableQuery: 'q',
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    expect(screen.getByText('research.sourceChat.conflictBusy')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('srcchat-error-retry'))
    expect(chat.retry).toHaveBeenCalledTimes(1)
  })

  it('#109：模型禁用时错误卡 Retry 不渲染（shared 下不产生第二次 409）', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a1',
        role: 'assistant',
        content: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        degradationReasons: [],
        sourceRef: null,
        status: 'error',
        reconnectCount: 0,
        errorCode: 'conflict_busy',
        errorMessage: 'another active turn',
      }],
      retryableQuery: 'q',
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    setGlobalModelStub({
      canExecute: false,
      blockedReason: 'local-unavailable-shared-gpu',
      localModelUnavailableMessage:
        '当前 GPU 正与其他任务共用，可用显存不足以支撑 Research 使用本地模型，请改用外部 AI 模型。',
    })
    renderPanel()
    // retry 直发 openResearchChatStream、不经 runGuarded → 入口必须随 canExecute 隐藏
    expect(screen.queryByTestId('srcchat-error-retry')).toBeNull()
    expect(chat.retry).not.toHaveBeenCalled()
  })

  it('Gateway 不可用终态：展示 errorGatewayUnavailable 文案', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a1',
        role: 'assistant',
        content: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        degradationReasons: [],
        sourceRef: null,
        status: 'error',
        reconnectCount: 0,
        errorCode: 'gateway_unavailable',
        errorMessage: '503',
      }],
      retryableQuery: 'q',
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    expect(screen.getByText('research.sourceChat.errorGatewayUnavailable')).toBeInTheDocument()
  })

  it('RWV2-42（M1）：未知错误码 → generic 主文案；raw code 不作主消息（仅诊断）', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a2',
        role: 'assistant',
        content: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        degradationReasons: [],
        sourceRef: null,
        status: 'error',
        reconnectCount: 0,
        errorCode: 'project_deleted',
        errorMessage: '已删除',
      }],
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    // 主消息为 generic 文案 key（t 返回键名）；raw code 不出现为主消息
    expect(screen.getByText('research.errors.generic')).toBeInTheDocument()
    expect(screen.queryByText('project_deleted')).toBeNull()
    // 原文仅作次级诊断行
    expect(screen.getByText('已删除')).toBeInTheDocument()
  })

  it('RWV2-42（L1）：未知码且无 errorMessage → generic 主文案 + raw code 仅次级', () => {
    const chat = makeChatResult({
      turns: [{
        id: 'a3',
        role: 'assistant',
        content: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        degradationReasons: [],
        sourceRef: null,
        status: 'error',
        reconnectCount: 0,
        errorCode: 'epoch_mismatch',
        errorMessage: null,
      }],
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    expect(screen.getByText('research.errors.generic')).toBeInTheDocument()
    // raw code 保留为次级诊断（不丢信息，同时不违反 AC8 主消息规则）
    expect(screen.getByText('epoch_mismatch')).toBeInTheDocument()
  })

  it('PR-5b（D5）：运行时接线后以 source editor 草稿发送（复用 DraftComposer 门禁）', () => {
    const ref = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_s1',
      sourceId: 'src_1',
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => ref,
    } as never)
    const snapshot = {
      ...createEditorState({ ref, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: 'src_1' },
      draftText: '固定来源的问题',
      dirty: true,
    }
    const setDraftText = vi.fn()
    vi.mocked(useResearchEditor).mockReturnValue({
      snapshot,
      setDraftText,
      flush: vi.fn(async () => true),
    } as never)
    const chat = makeChatResult()
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    // 固定来源范围可见；wired 路径用共享 composer（非 legacy 单行输入）
    expect(screen.getByTestId('srcchat-draft-scope')).toBeInTheDocument()
    expect(screen.getByTestId('research-draft-composer')).toBeInTheDocument()
    expect(screen.queryByTestId('srcchat-input')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-send'))
    expect(chat.send).toHaveBeenCalledWith('固定来源的问题', 'm-local')
  })

  it('PR-5b（D5）：运行时缺失时保留 legacy 输入（中间 PR 入口不误开放）', () => {
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(null)
    renderPanel()
    expect(screen.getByTestId('srcchat-input')).toBeInTheDocument()
    expect(screen.queryByTestId('research-draft-composer')).not.toBeInTheDocument()
  })

  it('输入非空回车发送并清空输入框', () => {
    const chat = makeChatResult()
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    const input = screen.getByTestId('srcchat-input')
    fireEvent.change(input, { target: { value: '这篇论文的结论？' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // 模型来自顶层 confirmed 全局模型快照（替身值）
    expect(chat.send).toHaveBeenCalledWith('这篇论文的结论？', 'm-local')
    expect(input).toHaveValue('')

    // 空白不发送
    vi.mocked(chat.send).mockClear()
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(chat.send).not.toHaveBeenCalled()
  })

  it('#243 §6.4：待确认/无模型时发送被守卫拦下，输入与 send 均无副作用', () => {
    const chat = makeChatResult()
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    // 外部模型待确认：守卫只登记不执行（不变量 9）
    const onGuardedOptions = vi.fn()
    setGlobalModelStub({ deferGuarded: true, onGuardedOptions })
    renderPanel()

    const input = screen.getByTestId('srcchat-input')
    fireEvent.change(input, { target: { value: '外发问题' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(chat.send).not.toHaveBeenCalled()
    expect(input).toHaveValue('外发问题')
    // RWV2-42（D5a）：派发携带固定来源摘要（consent Scope 行 = 该来源）
    expect(onGuardedOptions).toHaveBeenCalledTimes(1)
    expect(onGuardedOptions.mock.calls[0][0]?.scopeLabel).toContain(
      'research.scopeSummary.sourceOne',
    )
  })

  it('#243 §6.4：无 confirmed 模型时输入与发送按钮禁用（不变量 2/7）', () => {
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())
    setGlobalModelStub({ confirmedModelId: null })
    renderPanel()
    expect(screen.getByTestId('srcchat-input')).toBeDisabled()
    expect(screen.getByTestId('srcchat-send')).toBeDisabled()
  })

  it('PR-5b（Codex P1-#3）：保存未确认（conflict）时不派发且不清会话草稿', async () => {
    const ref = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_src',
      sourceId: 'src_1',
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => ref,
    } as never)
    const base = createEditorState({ ref, writerId: 'w-1', transportAvailable: true })
    const snapshot = {
      ...base,
      phase: 'ready' as const,
      loading: false,
      revision: 3,
      intentHash: 'hash-3',
      draftToken: 'draft_3',
      baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: 'src_1' },
      draftText: '未保存的问题',
      dirty: true,
    }
    const setDraftText = vi.fn()
    const release = vi.fn()
    const hold = vi.fn()
    vi.mocked(useResearchEditor).mockReturnValue({
      snapshot,
      controller: { getSnapshot: () => snapshot },
      setDraftText,
      flush: vi.fn(async () => 'conflict'),
      hold,
      release,
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    } as never)
    const conversationSend = vi.fn(async () => ({ status: 'ok' }))
    const chat = makeChatResult({
      conversation: {
        send: conversationSend,
        getSnapshot: () => ({ turn: null, history: [] }),
        subscribe: () => () => {},
        notifyClearSettled: vi.fn(),
      } as never,
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)
    renderPanel()

    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-send'))
    })

    expect(hold).toHaveBeenCalledWith('submit', expect.any(String))
    expect(conversationSend).not.toHaveBeenCalled()
    expect(chat.send).not.toHaveBeenCalled()
    expect(setDraftText).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalled()
  })

  it('PR-5b（Codex 第 2 轮 P1-#3）：controller history 轮次必须渲染进消息区', () => {
    const archived = {
      identity: {
        authGeneration: 1,
        sessionKey: 'source:proj_1:src_1:sess_src',
        sessionId: 'sess_src',
        turnId: 'turn-old',
        draftToken: 'draft_old',
        attempt: 1,
        detached: false,
        terminal: 'done',
      },
      state: 'terminal',
      sse: {
        answer: '旧轮回答',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        terminal: 'done',
        errorCode: null,
        errorMessage: null,
        contextReport: null,
        contextCoverage: null,
      },
      query: '旧轮问题',
      operationId: null,
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
    }
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        conversation: {
          getSnapshot: () => ({ turn: null, history: [archived] }),
          subscribe: () => () => {},
          send: vi.fn(),
        } as never,
      }),
    )
    renderPanel()
    expect(screen.getByText('旧轮问题')).toBeInTheDocument()
    expect(screen.getByText('旧轮回答')).toBeInTheDocument()
  })

  it('PR-5b（Lead 核对 P1-2）：新会话态点历史会话会重新 activate，editor 恢复且发送走 controller', async () => {
    let activeRef: {
      domain: 'research'
      kind: 'source'
      projectId: string
      sessionId: string
      sourceId: string
    } | null = null
    const activate = vi.fn((_surface: string, next: typeof activeRef) => {
      activeRef = next
      return true
    })
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
      activate,
    } as never)

    const ref = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_h',
      sourceId: 'src_1',
    }
    const snapshot = {
      ...createEditorState({ ref, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      revision: 2,
      intentHash: 'hash-2',
      draftToken: 'draft_2',
      baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: 'src_1' },
      draftText: '历史会话的问题',
      dirty: true,
    }
    const hold = vi.fn()
    const release = vi.fn()
    vi.mocked(useResearchEditor).mockImplementation((() =>
      activeRef === null
        ? {
            snapshot: null,
            controller: null,
            setDraftText: vi.fn(),
            flush: vi.fn(async () => 'saved'),
            hold,
            release,
            clearAfterSubmission: vi.fn(async () => 'cleared'),
          }
        : {
            snapshot,
            controller: { getSnapshot: () => snapshot },
            setDraftText: vi.fn(),
            flush: vi.fn(async () => 'saved'),
            hold,
            release,
            clearAfterSubmission: vi.fn(async () => 'cleared'),
          }) as never)

    const conversationSend = vi.fn(async (_input: Record<string, unknown>) => ({ status: 'ok' }))
    const chat = makeChatResult({
      sessions: [
        { session_id: 'sess_h', title: '历史会话', updated_at: '2026-01-01T00:00:00Z' } as never,
      ],
      conversation: {
        send: conversationSend,
        getSnapshot: () => ({ turn: null, history: [] }),
        subscribe: () => () => {},
        notifyClearSettled: vi.fn(),
      } as never,
    })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)

    const { rerender } = render(
      <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
    )
    // 新会话态：legacy 输入可见
    expect(screen.getByTestId('srcchat-input')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('srcchat-session-sess_h'))
    expect(activate).toHaveBeenCalledWith('source', {
      domain: 'research',
      kind: 'source',
      projectId: 'proj_1',
      sessionId: 'sess_h',
      sourceId: 'src_1',
    })

    // runtime 快照变化 → 重渲染：editor/controller 恢复（wired composer）
    rerender(
      <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
    )
    expect(screen.getByTestId('research-draft-composer')).toBeInTheDocument()
    expect(screen.getByTestId('srcchat-draft-scope')).toBeInTheDocument()
    expect(screen.queryByTestId('srcchat-input')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-send'))
    })
    expect(conversationSend).toHaveBeenCalledTimes(1)
    expect(conversationSend.mock.calls[0][0]).toMatchObject({
      query: '历史会话的问题',
      editorRevision: 2,
      draftToken: 'draft_2',
    })
    expect(chat.send).not.toHaveBeenCalled()
  })

  it('PR-5b（Codex 复核 P1）：source 重复提问不得消费历史答案，durable 元数据保留', () => {
    const liveTurn = {
      identity: {
        authGeneration: 1,
        sessionKey: 'source:proj_1:src_1:sess_src',
        sessionId: 'sess_src',
        turnId: 'turn-new',
        draftToken: 'draft_new',
        attempt: 1,
        detached: false,
        terminal: null,
        generationId: 'gen_new',
        observedRevision: null,
      },
      state: 'streaming',
      sse: {
        answer: '',
        thinking: '',
        citations: [],
        usage: null,
        resolvedMode: null,
        terminal: null,
        errorCode: null,
        errorMessage: null,
        contextReport: null,
        contextCoverage: null,
      },
      query: '重复问题',
      operationId: 'op-1',
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
    }
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        turns: [
          {
            id: 'old-user',
            role: 'user',
            content: '重复问题',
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
          },
          {
            id: 'old-assistant',
            role: 'assistant',
            content: '旧答案',
            thinking: '',
            citations: [],
            usage: { input_tokens: 7, output_tokens: 3 },
            resolvedMode: null,
            degradationReasons: [],
            sourceRef: null,
            status: 'done',
            reconnectCount: 0,
            errorCode: null,
            errorMessage: null,
          },
        ],
        conversation: {
          getSnapshot: () => ({ turn: liveTurn, history: [] }),
          subscribe: () => () => {},
          send: vi.fn(),
        } as never,
      }),
    )
    renderPanel()
    expect(screen.getAllByText('旧答案')).toHaveLength(1)
    // 历史问句必须保留（不能只凭同 query 删除 durable user，破坏旧问答配对）
    expect(screen.getAllByText('重复问题')).toHaveLength(2)
    // 新轮空 answer 保持空占位（没有吞掉旧答案）
    expect(screen.getByText('research.chatNoAnswer')).toBeInTheDocument()
    // durable 行保留自身元数据（usage 徽标），且不伪造成新轮
    expect(screen.getByTestId('srcchat-turn-meta-old-assistant')).toBeInTheDocument()
    expect(screen.queryByTestId('srcchat-turn-meta-turn-new')).not.toBeInTheDocument()
  })

  it('PR-5b（Lead 复核 P2）：source ref→ref / ref→null 会话切换均同步 runtime 身份', () => {
    const refA = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_a',
      sourceId: 'src_1',
    }
    let activeRef: typeof refA | null = refA
    const activate = vi.fn((_surface: string, next: typeof refA | null) => {
      activeRef = next
      return true
    })
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
      activate,
    } as never)
    const snapshot = {
      ...createEditorState({ ref: refA, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      draftText: '草稿',
      dirty: true,
    }
    vi.mocked(useResearchEditor).mockReturnValue({
      snapshot,
      controller: { getSnapshot: () => snapshot },
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    } as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        sessions: [
          { session_id: 'sess_b', title: '会话 B', updated_at: '2026-01-01T00:00:00Z' } as never,
        ],
      }),
    )
    renderPanel()
    activate.mockClear()
    // ref→ref：切到另一个历史会话
    fireEvent.click(screen.getByTestId('srcchat-session-sess_b'))
    expect(activate).toHaveBeenCalledWith(
      'source',
      expect.objectContaining({ sessionId: 'sess_b' }),
    )
    // ref→null：回到新会话
    activate.mockClear()
    fireEvent.click(screen.getByTestId('srcchat-new-session'))
    expect(activate).toHaveBeenCalledWith('source', null)
  })
})
// PR-6（3E）：Source 快捷列表复用会话抽屉键盘模式（DESIGN §8.1）。
describe('ResearchSourceChatPanel · PR-6 快捷列表键盘（§8.1）', () => {
  function renderPanel() {
    render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
      />,
    )
  }

  function threeSessions() {
    return makeChatResult({
      sessions: [
        {
          session_id: 'sess_a',
          title: 'Alpha',
          source_id: 'src_1',
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-02T00:00:00Z',
        },
        {
          session_id: 'sess_b',
          title: 'Beta',
          source_id: 'src_1',
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-03T00:00:00Z',
        },
        {
          session_id: 'sess_c',
          title: null,
          source_id: 'src_1',
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-04T00:00:00Z',
        },
      ],
      activeSessionId: 'sess_b',
    })
  }

  it('source 切换 loading 期间不抢焦，目标 editor 就绪后才回焦 composer（P1-5 回归）', () => {
    const refA = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_a',
      sourceId: 'src_1',
    }
    const refB = { ...refA, sessionId: 'sess_b' }
    let activeRef: typeof refA = refA
    let editorSnapshot = {
      ...createEditorState({ ref: refA, writerId: 'w-pr6', transportAvailable: true }),
      phase: 'ready' as 'ready' | 'loading',
      loading: false,
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
    } as never)
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot: editorSnapshot,
      controller: null,
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())

    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const { rerender } = render(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      activeRef = refB
      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'loading',
        loading: true,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      // loading 期间不得聚焦 composer。
      expect(trigger).toHaveFocus()

      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'ready',
        loading: false,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      expect(screen.getByTestId('chat-input')).toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('旧 source editor 快照（身份不匹配）不回焦，目标快照就绪后才回焦（P2 回归）', () => {
    const refA = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_a',
      sourceId: 'src_1',
    }
    const refB = { ...refA, sessionId: 'sess_b' }
    let activeRef: typeof refA = refA
    let editorSnapshot = {
      ...createEditorState({ ref: refA, writerId: 'w-pr6', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
    } as never)
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot: editorSnapshot,
      controller: null,
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())

    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const { rerender } = render(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      // active 已是 B，但父层仍传 A 的 ready 快照 → 身份不匹配，不得回焦。
      activeRef = refB
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()

      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'ready',
        loading: false,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      expect(screen.getByTestId('chat-input')).toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('source 面板：焦点移到面板外普通元素后（document focusin）挂起回焦失效（P2 回归）', () => {
    const refA = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_a',
      sourceId: 'src_1',
    }
    const refB = { ...refA, sessionId: 'sess_b' }
    let activeRef: typeof refA = refA
    let editorSnapshot = {
      ...createEditorState({ ref: refA, writerId: 'w-pr6', transportAvailable: true }),
      phase: 'ready' as 'ready' | 'loading',
      loading: false,
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
    } as never)
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot: editorSnapshot,
      controller: null,
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())

    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    const external = document.createElement('button')
    document.body.append(trigger, external)
    try {
      const { rerender } = render(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      // B loading → 挂起回焦。
      activeRef = refB
      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'loading',
        loading: true,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )

      // 焦点先移到面板外普通元素（document focusin 清理 pending），再回到
      // 会话导航入口；若 pending 未清，ready 后会被拉回 composer。
      external.focus()
      trigger.focus()

      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'ready',
        loading: false,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
      expect(trigger).toHaveFocus()
    } finally {
      trigger.remove()
      external.remove()
    }
  })

  it('source 面板：blur(relatedTarget=null) 清除挂起回焦（P2 回归，onBlurCapture）', () => {
    const refA = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_a',
      sourceId: 'src_1',
    }
    const refB = { ...refA, sessionId: 'sess_b' }
    let activeRef: typeof refA = refA
    let editorSnapshot = {
      ...createEditorState({ ref: refA, writerId: 'w-pr6', transportAvailable: true }),
      phase: 'ready' as 'ready' | 'loading',
      loading: false,
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
    } as never)
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot: editorSnapshot,
      controller: null,
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())

    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const { rerender } = render(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      // B loading → 挂起回焦。
      activeRef = refB
      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'loading',
        loading: true,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )

      // 不经过面板外元素：把焦点放回 source composer 后直接失焦
      // （relatedTarget=null），只能由面板根 onBlurCapture 清理 pending。
      act(() => {
        const input = screen.getByTestId('chat-input') as HTMLTextAreaElement
        input.focus()
        input.blur()
      })
      expect(document.activeElement).toBe(document.body)

      editorSnapshot = {
        ...createEditorState({ ref: refB, writerId: 'w-pr6', transportAvailable: true }),
        phase: 'ready',
        loading: false,
      }
      rerender(
        <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
      )
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('source 会话切换后焦点落到 source 面板标题（§8.1）', () => {
    const refA = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_a',
      sourceId: 'src_1',
    }
    const refB = { ...refA, sessionId: 'sess_b' }
    let activeRef: typeof refA = refA
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
    } as never)
    vi.mocked(useResearchEditor).mockImplementation((() => {
      const target = activeRef
      return {
        snapshot: {
          ...createEditorState({ ref: target, writerId: 'w-pr6', transportAvailable: true }),
          phase: 'ready',
          loading: false,
        },
        controller: null,
        setDraftText: vi.fn(),
        flush: vi.fn(async () => 'saved'),
        hold: vi.fn(),
        release: vi.fn(),
        clearAfterSubmission: vi.fn(async () => 'cleared'),
      }
    }) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())

    const { rerender } = render(
      <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
    )
    activeRef = refB
    rerender(
      <ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />,
    )
    expect(screen.getByTestId('srcchat-topbar-title')).toHaveFocus()
  })

  it('roving tabindex：仅活动会话可 Tab，方向键/Home/End 移动焦点', () => {
    vi.mocked(useResearchSourceChat).mockReturnValue(threeSessions())
    renderPanel()
    const list = screen.getByTestId('srcchat-sessions')
    expect(list).toHaveAttribute('aria-label', 'Conversation list')
    const first = screen.getByTestId('srcchat-session-sess_a') as HTMLButtonElement
    const second = screen.getByTestId('srcchat-session-sess_b') as HTMLButtonElement
    const third = screen.getByTestId('srcchat-session-sess_c') as HTMLButtonElement
    expect(second).toHaveAttribute('tabindex', '0')
    expect(first).toHaveAttribute('tabindex', '-1')

    second.focus()
    fireEvent.keyDown(second, { key: 'ArrowDown' })
    expect(third).toHaveFocus()
    fireEvent.keyDown(third, { key: 'ArrowDown' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'End' })
    expect(third).toHaveFocus()
    fireEvent.keyDown(third, { key: 'ArrowUp' })
    expect(second).toHaveFocus()
  })

/**
 * PR-14（6b 缺口 1 / 方案 A）：恢复不依赖旧列表——运行时活动 source ref
 * （display/.source 指针恢复结果）直接驱动面板冷恢复与 editor 绑定；
 * 面板“新会话”统一走新契约创建（页面注入 onCreate）。
 */
describe('ResearchSourceChatPanel PR-14：指针恢复与统一新会话', () => {
  const restoredRef = {
    domain: 'research' as const,
    kind: 'source' as const,
    projectId: 'proj_1',
    sessionId: 'sess_restored',
    sourceId: 'src_1',
  }

  it('运行时已恢复 source ref → 面板按指针绑定消息会话，不要求旧列表包含它', () => {
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => restoredRef,
    } as never)
    const chat = makeChatResult({ sessions: [], activeSessionId: null })
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)

    renderPanel()

    expect(chat.selectSession).toHaveBeenCalledWith('sess_restored')
  })

  it('旧列表不含已恢复会话 → 列表仍显示“当前会话”身份行（仅身份枚举，不伪造标题）', () => {
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => restoredRef,
    } as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({ sessions: [], activeSessionId: 'sess_restored' }),
    )

    renderPanel()

    const row = screen.getByTestId('srcchat-session-sess_restored')
    expect(row).toHaveAttribute('aria-current', 'true')
    expect(row).toHaveTextContent('sess_restored')
  })

  it('恢复后 editor 以该来源会话启用（草稿/scope/anchor 由 editor load 恢复）', () => {
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => restoredRef,
    } as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({ activeSessionId: 'sess_restored' }),
    )
    const snapshot = {
      ...createEditorState({ ref: restoredRef, writerId: 'w-restored', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      draftText: 'restored draft',
      dirty: false,
    }
    vi.mocked(useResearchEditor).mockReturnValue({ snapshot } as never)

    renderPanel()

    expect(useResearchEditor).toHaveBeenLastCalledWith({
      kind: 'source',
      sessionId: 'sess_restored',
      sourceId: 'src_1',
      enabled: true,
    })
    expect(screen.getByTestId('srcchat-draft-scope')).toBeInTheDocument()
    expect(
      (screen.getByTestId('chat-input') as HTMLTextAreaElement).value,
    ).toBe('restored draft')
  })

  it('提供 onNewSession → 新会话入口走新契约创建，不清空成 legacy 新会话态', () => {
    const onNewSession = vi.fn()
    const chat = makeChatResult()
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(null)
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)

    render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        onNewSession={onNewSession}
      />,
    )
    fireEvent.click(screen.getByTestId('srcchat-new-session'))

    expect(onNewSession).toHaveBeenCalledTimes(1)
    expect(chat.selectSession).not.toHaveBeenCalled()
  })

  it('未提供 onNewSession（无运行时宿主）→ 保留 legacy selectSession(null)', () => {
    const chat = makeChatResult()
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(null)
    vi.mocked(useResearchSourceChat).mockReturnValue(chat)

    renderPanel()
    fireEvent.click(screen.getByTestId('srcchat-new-session'))

    expect(chat.selectSession).toHaveBeenCalledWith(null)
  })
})
})

describe('PR-15 source 会话发送门禁（生产实证回归，2026-10-28）', () => {
  it('source 会话 base_scope=null 时不得被判 scope_invalid（否则生产发送永久禁用）', async () => {
    // 生产实测：source 会话 editor 的 base_scope 按 DESIGN §4.3 恒为 null，
    // 旧 deriveResearchDraftGate 套用全局「legacy 必须先重选范围」规则
    // → gate.reason='scope_invalid'，发送按钮 disabled，POST 从不发出。
    const ref = { domain: 'research' as const, kind: 'source' as const, projectId: 'proj_1', sessionId: 'sess_src', sourceId: 'src_1' }
    const snapshot = {
      ...createEditorState({ ref, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      revision: 2,
      intentHash: 'hash-2',
      draftToken: 'draft_2',
      baseScope: null,
      singleSourceId: null,
      draftText: '只问这个来源的问题',
      dirty: false,
    }
    let activeRef: typeof ref | null = null
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
      activate: vi.fn((_surface: string, next: typeof activeRef) => {
        activeRef = next
        return true
      }),
    } as never)
    activeRef = ref
    const conversationSend = vi.fn(async (_input: Record<string, unknown>) => ({ status: 'ok' }))
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot,
      controller: { getSnapshot: () => snapshot },
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult({
      conversation: {
        getSnapshot: () => ({ turn: null, history: [] }),
        subscribe: () => () => {},
        send: conversationSend,
      } as never,
    }) as never)

    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />)

    expect(screen.getByTestId('research-draft-composer')).toBeInTheDocument()
    // 关键断言：不得出现 scope_invalid 提示，且发送按钮可用
    expect(screen.queryByTestId('research-draft-gate-hint')).not.toBeInTheDocument()
    const sendButton = screen.getByTestId('chat-send')
    expect(sendButton).not.toBeDisabled()
    await act(async () => { fireEvent.click(sendButton) })
    expect(conversationSend).toHaveBeenCalledTimes(1)
  })

  it('#109：shared 下本地模型被后端能力禁用 → composer 显示后端 message 且发送禁用', async () => {
    const ref = { domain: 'research' as const, kind: 'source' as const, projectId: 'proj_1', sessionId: 'sess_src', sourceId: 'src_1' }
    const snapshot = {
      ...createEditorState({ ref, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      revision: 2,
      intentHash: 'hash-2',
      draftToken: 'draft_2',
      baseScope: null,
      singleSourceId: null,
      draftText: '只问这个来源的问题',
      dirty: false,
    }
    let activeRef: typeof ref | null = null
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
      activate: vi.fn((_surface: string, next: typeof activeRef) => {
        activeRef = next
        return true
      }),
    } as never)
    activeRef = ref
    const conversationSend = vi.fn(async () => ({ status: 'ok' }))
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot,
      controller: { getSnapshot: () => snapshot },
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult({
      conversation: {
        getSnapshot: () => ({ turn: null, history: [] }),
        subscribe: () => () => {},
        send: conversationSend,
      } as never,
    }) as never)

    const sharedMessage =
      '当前 GPU 正与其他任务共用，可用显存不足以支撑 Research 使用本地模型，请改用外部 AI 模型。'
    setGlobalModelStub({
      canExecute: false,
      blockedReason: 'local-unavailable-shared-gpu',
      localModelUnavailableMessage: sharedMessage,
    })

    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />)

    // composer 门禁直接显示后端逐字文案（不再是通用 admissionUnavailable）
    expect(screen.getByTestId('research-draft-gate-hint').textContent).toBe(sharedMessage)
    const sendButton = screen.getByTestId('chat-send')
    expect(sendButton).toBeDisabled()
    fireEvent.click(sendButton)
    expect(conversationSend).not.toHaveBeenCalled()
  })

  it('#109：模型禁用但后端无 message → 不伪造提示（composer 无门禁行、发送仍禁用）', async () => {
    const ref = { domain: 'research' as const, kind: 'source' as const, projectId: 'proj_1', sessionId: 'sess_src', sourceId: 'src_1' }
    const snapshot = {
      ...createEditorState({ ref, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      revision: 2,
      intentHash: 'hash-2',
      draftToken: 'draft_2',
      baseScope: null,
      singleSourceId: null,
      draftText: '只问这个来源的问题',
      dirty: false,
    }
    let activeRef: typeof ref | null = null
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => activeRef,
      activate: vi.fn((_surface: string, next: typeof activeRef) => {
        activeRef = next
        return true
      }),
    } as never)
    activeRef = ref
    vi.mocked(useResearchEditor).mockImplementation((() => ({
      snapshot,
      controller: { getSnapshot: () => snapshot },
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    })) as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult({
      conversation: {
        getSnapshot: () => ({ turn: null, history: [] }),
        subscribe: () => () => {},
        send: vi.fn(async () => ({ status: 'ok' })),
      } as never,
    }) as never)
    setGlobalModelStub({
      canExecute: false,
      blockedReason: 'local-unavailable-shared-gpu',
      localModelUnavailableMessage: null,
    })

    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />)

    expect(screen.queryByTestId('research-draft-gate-hint')).toBeNull()
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })
})

/**
 * RDLens #892（审查补充）：源面板「加载更早的消息」入口。
 *
 * source controller 已支持 `loadMore()`（后向游标取更早一页），但源面板此前
 * 没有入口 → 长会话（>50 条）只能看到尾部窗口且翻不回去。
 */
describe('ResearchSourceChatPanel：加载更早的消息（#892）', () => {
  function makeControllerStub(detailCursor: string | null = 'back-1') {
    const snapshot = {
      version: 1,
      sessionKey: 'sk',
      authGeneration: 1,
      turn: null,
      history: [],
      detailMessages: [],
      detailCursor,
    }
    const listeners: Array<() => void> = []
    const loadMore = vi.fn(async () => ({
      status: 'ok' as const,
      value: { messages: [{ message_id: 'msg_old', role: 'assistant' as const, content: '旧答案' }] },
    }))
    const controller = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.push(listener)
        return () => {
          const index = listeners.indexOf(listener)
          if (index >= 0) listeners.splice(index, 1)
        }
      },
      loadMore,
      detach: vi.fn(),
      hasActiveTurn: vi.fn(() => false),
    } as unknown as ConversationController
    return { controller, loadMore }
  }

  it('存在「加载更早的消息」入口（复用既有通用 i18n 键），点击后调用 controller.loadMore()', async () => {
    const stub = makeControllerStub()
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({ conversation: stub.controller }),
    )
    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />)

    const button = screen.getByRole('button', { name: 'research.pagination.loadMore' })
    expect(button).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(button)
    })
    expect(stub.loadMore).toHaveBeenCalledTimes(1)
  })

  it('没有更早历史（后向游标为空）时不渲染该入口', () => {
    const stub = makeControllerStub(null)
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({ conversation: stub.controller }),
    )
    render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'research.pagination.loadMore' })).toBeNull()
  })
})


// ---------------------------------------------------------------------------
// Issue #1013（D1-E-2）F07/F08/F11：user turn 选段 chip、citation return、
// Source Chat chat_anchor（measure/save/restore/flush/失败 banner）
// ---------------------------------------------------------------------------

const SOURCE_CHIP_SELECTION: WireSelectionProjection = {
  sourceId: 'src_1',
  documentId: 'doc_1',
  documentVersion: 'v3',
  chunkId: 'chunk_1',
  chunkOrdinal: 2,
  pageIdx: 0,
  startOffset: 6,
  endOffset: 11,
  quote: 'world',
  quoteHash: '486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7',
  contentHash: 'a'.repeat(64),
  visibility: 'visible',
  reasonCode: null,
}

const SOURCE_SELECTION_CONTEXT: WireSelectionContext = {
  sourceId: 'src_1',
  documentId: 'doc_1',
  documentVersion: 'v3',
  chunkId: 'chunk_1',
  chunkOrdinal: 2,
  pageIdx: 0,
  startOffset: 6,
  endOffset: 11,
  quote: 'world',
  quoteHash: '486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7',
  contentHash: 'a'.repeat(64),
}

/** 面板最近一次传给 hook 的 session 选项（F01 接线断言用）。 */
function lastSourceSessionOptions(): UseResearchSourceChatSessionOptions | undefined {
  const calls = vi.mocked(useResearchSourceChat).mock.calls
  return calls.at(-1)?.[0]?.session
}

function sourceTurn(overrides: Partial<ResearchSourceChatTurn>): ResearchSourceChatTurn {
  return {
    id: 't1',
    role: 'assistant',
    content: '',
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
    ...overrides,
  }
}

const EDITOR_BASE = {
  snapshot: null as never,
  controller: null as never,
  setDraftText: vi.fn(),
  setChatAnchor: vi.fn(),
  setReaderAnchor: vi.fn(),
  setScope: vi.fn(),
  flush: vi.fn(async () => 'saved'),
  hold: vi.fn(),
  release: vi.fn(),
  retrySave: vi.fn(),
  adoptServerVersion: vi.fn(),
  saveLocalOverServer: vi.fn(),
  clearAfterSubmission: vi.fn(async () => 'cleared'),
  markTokenConsumed: vi.fn(),
  canSubmit: vi.fn(() => ({ allowed: false, reason: 'not_loaded' as const })),
  restoreDraft: vi.fn(),
  refreshDraftCandidates: vi.fn(),
  releaseDocument: vi.fn(),
}

function renderSourcePanelWith(props: {
  turns?: ResearchSourceChatTurn[]
  editorSnapshot?: unknown
  runtime?: unknown
} = {}) {
  vi.mocked(useResearchSourceChat).mockReturnValue(
    makeChatResult({ turns: props.turns ?? [] }),
  )
  vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(
    (props.runtime ?? null) as never,
  )
  vi.mocked(useResearchEditor).mockReturnValue({
    ...EDITOR_BASE,
    snapshot: props.editorSnapshot ?? null,
  } as never)
  render(<ResearchSourceChatPanel projectId="proj_1" sourceId="src_1" onHighlightPage={vi.fn()} />)
}

describe('ResearchSourceChatPanel · Issue #1013', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetGlobalModelStub()
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(null)
    vi.mocked(useResearchEditor).mockReturnValue({ ...EDITOR_BASE } as never)
  })

  it('F07 user turn 选段 chip 渲染并可点击回跳', () => {
    const onSelectionJump = vi.fn()
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        turns: [
          sourceTurn({
            id: 'user_1',
            role: 'user',
            content: 'q',
            serverMessageId: 'msg_user',
            selectionContext: SOURCE_CHIP_SELECTION,
          }),
        ],
      }),
    )
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue(null)
    render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        onSelectionJump={onSelectionJump}
      />,
    )
    const chip = screen.getByTestId('message-selection-chip')
    expect(chip).toHaveTextContent('research.selection.chip')
    fireEvent.click(chip)
    expect(onSelectionJump).toHaveBeenCalledWith(
      expect.objectContaining({ visibility: 'visible', chunkId: 'chunk_1' }),
    )
  })

  it('F01（复审 BLOCKING）：selectionContext 注入 headed session getter（读取时真值，无 stale closure）', () => {
    const ref = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_s1',
      sourceId: 'src_1',
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => ref,
    } as never)
    const view = render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={SOURCE_SELECTION_CONTEXT}
      />,
    )
    expect(lastSourceSessionOptions()?.getSelectionContext?.()).toEqual(
      SOURCE_SELECTION_CONTEXT,
    )

    // 更新选段不得被 memo 的旧闭包缓存。
    const updated = { ...SOURCE_SELECTION_CONTEXT, quote: 'updated' }
    view.rerender(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={updated}
      />,
    )
    expect(lastSourceSessionOptions()?.getSelectionContext?.()).toEqual(updated)

    // 跨来源 pending 绝不误发（target 过滤之外的第二道防线）。
    view.rerender(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={{ ...SOURCE_SELECTION_CONTEXT, sourceId: 'src_2' }}
      />,
    )
    expect(lastSourceSessionOptions()?.getSelectionContext?.()).toBeNull()

    view.rerender(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={null}
      />,
    )
    expect(lastSourceSessionOptions()?.getSelectionContext?.()).toBeNull()
  })

  it('F01（复审 BLOCKING）：受理后仅在实际携带选段时清除 chip（失败/legacy 保留）', async () => {
    const ref = {
      domain: 'research' as const,
      kind: 'source' as const,
      projectId: 'proj_1',
      sessionId: 'sess_s1',
      sourceId: 'src_1',
    }
    vi.mocked(useResearchSessionRuntimeOptional).mockReturnValue({
      active: () => ref,
    } as never)
    const snapshot = {
      ...createEditorState({ ref, writerId: 'w-1', transportAvailable: true }),
      phase: 'ready' as const,
      loading: false,
      revision: 3,
      intentHash: 'hash-3',
      draftToken: 'draft_3',
      baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: 'src_1' },
      draftText: 'question',
      dirty: true,
    }
    const conversationSend = vi.fn(async () => ({ status: 'ok' }))
    vi.mocked(useResearchEditor).mockReturnValue({
      snapshot,
      controller: { getSnapshot: () => snapshot },
      setDraftText: vi.fn(),
      flush: vi.fn(async () => 'saved'),
      hold: vi.fn(),
      release: vi.fn(),
      clearAfterSubmission: vi.fn(async () => 'cleared'),
    } as never)
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        conversation: {
          send: conversationSend,
          getSnapshot: () => ({ turn: null, history: [] }),
          subscribe: () => () => {},
          notifyClearSettled: vi.fn(),
        } as never,
      }),
    )
    const onSelectionConsumed = vi.fn()
    const view = render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={SOURCE_SELECTION_CONTEXT}
        onSelectionConsumed={onSelectionConsumed}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-send'))
    })
    expect(conversationSend).toHaveBeenCalledTimes(1)
    expect(onSelectionConsumed).toHaveBeenCalledTimes(1)

    // 无选段发送：受理成功也不得清除页级 chip。
    const noSelectionConsumed = vi.fn()
    view.rerender(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={null}
        onSelectionConsumed={noSelectionConsumed}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-send'))
    })
    expect(conversationSend).toHaveBeenCalledTimes(2)
    expect(noSelectionConsumed).not.toHaveBeenCalled()

    // legacy（无 controller）路径不携带选段：不得假清除。
    vi.mocked(useResearchSourceChat).mockReturnValue(makeChatResult())
    const legacyConsumed = vi.fn()
    view.rerender(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={vi.fn()}
        selectionContext={SOURCE_SELECTION_CONTEXT}
        onSelectionConsumed={legacyConsumed}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-send'))
    })
    expect(legacyConsumed).not.toHaveBeenCalled()
  })

  it('F08 citation 点击：同一次点击同时高亮原文并记录 return target（带 message_id）', () => {
    const onHighlightPage = vi.fn()
    const onCitationReturn = vi.fn()
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        turns: [
          sourceTurn({
            id: 'assistant_1',
            role: 'assistant',
            content: 'answer',
            serverMessageId: 'msg_assistant',
            citations: [
              {
                citation_id: 'c_1',
                claim: 'claim',
                doc_id: 'doc_1',
                doc_version: 'v3',
                chunk_id: 'chunk_1',
                page_idx: 3,
                confidence: 'high',
              } satisfies ResearchCitationDisplayItem,
            ],
          }),
        ],
      }),
    )
    render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={onHighlightPage}
        onCitationReturn={onCitationReturn}
      />,
    )
    fireEvent.click(screen.getByTestId('research-citation-click-c_1'))
    expect(onHighlightPage).toHaveBeenCalledWith(3)
    expect(onCitationReturn).toHaveBeenCalledWith(
      expect.objectContaining({ doc_id: 'doc_1', page_idx: 3 }),
      'msg_assistant',
    )
  })

  it('F52（迁移）：live citation（无 durable message_id）仍高亮来源页并回调 messageId=null（跳转不失效）', () => {
    const onHighlightPage = vi.fn()
    const onCitationReturn = vi.fn()
    vi.mocked(useResearchSourceChat).mockReturnValue(
      makeChatResult({
        turns: [
          sourceTurn({
            id: 'assistant-live',
            role: 'assistant',
            content: 'live answer',
            serverMessageId: null,
            citations: [
              {
                citation_id: 'c_live',
                claim: 'live claim',
                doc_id: 'doc_1',
                doc_version: 'v3',
                chunk_id: 'chunk_1',
                page_idx: 5,
                confidence: 'high',
              } satisfies ResearchCitationDisplayItem,
            ],
          }),
        ],
      }),
    )
    render(
      <ResearchSourceChatPanel
        projectId="proj_1"
        sourceId="src_1"
        onHighlightPage={onHighlightPage}
        onCitationReturn={onCitationReturn}
      />,
    )
    fireEvent.click(screen.getByTestId('research-citation-click-c_live'))
    // 页面高亮仍生效（不因缺 message_id 整条点击失效）
    expect(onHighlightPage).toHaveBeenCalledWith(5)
    // 上层拿到 messageId=null：可打开来源、但不记录「返回原回答」目标
    expect(onCitationReturn).toHaveBeenCalledWith(
      expect.objectContaining({ doc_id: 'doc_1', page_idx: 5 }),
      null,
    )
  })

  it('F11 chat_anchor 测量：滚动后写锚点（稳定 message_id/有符号偏移）并 flush(position)', async () => {
    vi.useFakeTimers()
    try {
      renderSourcePanelWith({
        turns: [
          sourceTurn({ id: 'u1', role: 'user', content: 'q', serverMessageId: 'msg_1' }),
          sourceTurn({ id: 'a1', content: 'a', serverMessageId: 'msg_2' }),
        ],
        editorSnapshot: {
          ...createEditorState({
            ref: {
              domain: 'research',
              kind: 'source',
              projectId: 'proj_1',
              sessionId: 'sess_s',
              sourceId: 'src_1',
            },
            writerId: 'w-anchor',
            transportAvailable: true,
          }),
          chatAnchor: null,
          positionUnavailable: false,
          draftText: '',
          phase: 'ready',
          loading: false,
        },
        runtime: {
          active: (surface: string) =>
            surface === 'source'
              ? {
                  domain: 'research',
                  kind: 'source',
                  projectId: 'proj_1',
                  sessionId: 'sess_s',
                  sourceId: 'src_1',
                }
              : null,
        },
      })
      const container = screen.getByTestId('srcchat-messages')
      const rect = (top: number, height = 40) => ({
        top,
        bottom: top + height,
        left: 0,
        right: 0,
        width: 0,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 })
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 2000 })
      Object.defineProperty(container, 'scrollTop', {
        configurable: true,
        writable: true,
        value: 0,
      })
      container.getBoundingClientRect = () => rect(0, 400)
      const messageNodes = Array.from(
        container.querySelectorAll<HTMLElement>('[data-message-id]'),
      )
      expect(messageNodes).toHaveLength(2)
      messageNodes[0].getBoundingClientRect = () => rect(-30, 60)
      messageNodes[1].getBoundingClientRect = () => rect(40, 60)
      fireEvent.scroll(container)
      act(() => {
        vi.advanceTimersByTime(16)
      })
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      const setChatAnchor = vi.mocked(useResearchEditor).mock.results.at(-1)?.value
        ?.setChatAnchor as ReturnType<typeof vi.fn>
      // 视口顶沿为 0：msg_1 顶沿 -30 在容器之上 → 锚点取 msg_1（负偏移不钳 0）。
      expect(setChatAnchor).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: 'msg_1',
          offsetPx: -30,
          followTail: false,
        }),
      )
      expect(EDITOR_BASE.flush).toHaveBeenCalledWith('position')
    } finally {
      vi.useRealTimers()
    }
  })

  it('F11 恢复失败（目标 message 不在已加载页）→ position_unavailable banner（不跳最新）', () => {
    renderSourcePanelWith({
      turns: [sourceTurn({ id: 'u1', role: 'user', content: 'q', serverMessageId: 'msg_1' })],
      editorSnapshot: {
        ...createEditorState({
          ref: {
            domain: 'research',
            kind: 'source',
            projectId: 'proj_1',
            sessionId: 'sess_s',
            sourceId: 'src_1',
          },
          writerId: 'w-anchor',
          transportAvailable: true,
        }),
        chatAnchor: { messageId: 'msg_ghost', offsetPx: 0, followTail: false },
        positionUnavailable: false,
        draftText: '',
        phase: 'ready',
        loading: false,
      },
      runtime: {
        active: (surface: string) =>
          surface === 'source'
            ? {
                domain: 'research',
                kind: 'source',
                projectId: 'proj_1',
                sessionId: 'sess_s',
                sourceId: 'src_1',
              }
            : null,
      },
    })
    expect(screen.getByTestId('srcchat-anchor-unavailable')).toHaveTextContent(
      'research.editor.positionUnavailable',
    )
  })
})
