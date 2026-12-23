import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ResearchChatPanel } from './ResearchChatPanel'
import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider, scopeStorageKey, useResearchScope, type ResearchScopeSnapshot } from '@/lib/research/scope'
import type { CoverageSubmitOutcome } from '@/lib/hooks/use-research-chat'
import { createEditorState } from '@/lib/research/editor-machine'
import type { WireChatAnchor } from '@/lib/research/session-contract'
import type {
  EditorSnapshot,
  ResearchConversationSnapshot,
} from '@/lib/research/types'
import type { ResearchSessionRef } from '@/lib/research/session-contract'
import { Profiler, useState, type ReactNode } from 'react'
import { userErrorMessageKey, RESEARCH_GENERIC_ERROR_KEY } from '@/lib/research/errors'
import type { ResearchBackgroundNotice, ResearchChatSelection, ResearchChatTurn } from '@/lib/hooks/use-research-chat'
import type {
  ResearchCitation,
  ResearchCitationDisplayItem,
  ResearchJob,
} from '@/lib/research/types'
import type { WireSelectionProjection } from '@/lib/research/session-contract'
import type { TargetFollowTailNotice } from './target/use-target-conversation'

// 复审 F03：测试环境的通用 t() 只返回 key，无法发现模板占位符未填充。
// 本文件对 `research.selection.chip` 使用与 en-US 同形的模板并真实插值；
// 任何缺失参数都会在 DOM 中留下 `{{name}}`，断言可直接失败。
const translationMock = vi.hoisted(() => {
  const CHIP_TEMPLATE = '{{source}} · p.{{page}} · {{start}}–{{end}} · {{quote}}'
  const TEMPLATES: Record<string, string> = {
    'research.selection.chip': CHIP_TEMPLATE,
    'research.capacity.usage.measured':
      'Measured: {{input}} input / {{output}} output tokens ({{calls}} call(s))',
    'research.capacity.usage.estimated':
      'Estimated or unknown ({{calls}} observed model call(s))',
  }
  const interpolate = (template: string, opts: Record<string, unknown> | undefined): string => {
    const values = opts ?? {}
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
      const value = values[name]
      return value === undefined || value === null ? `{{${name}}}` : String(value)
    })
  }
  return {
    t: vi.fn((key: string, opts?: Record<string, unknown>) =>
      key in TEMPLATES ? interpolate(TEMPLATES[key], opts) : key,
    ),
  }
})

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: translationMock.t,
    language: 'en-US',
    setLanguage: vi.fn(),
  }),
}))

vi.mock('@/lib/research/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/research/api')>()
  return { ...actual, saveResultFromResult: vi.fn() }
})
import { saveResultFromResult } from '@/lib/research/api'
import type { ResearchGlobalChatCard } from '@/lib/research/api'

// UI-03 Red：Chat 面板展示（REQ-ENG-04）——thinking/answer/citation/usage/
// resolved_mode 流式渲染；重连提示；错误可重试标记；Citation 页码按
// page_idx + 1 展示（契约 §13.2，page_idx 0-based）。
// RWV2-11（K7/K8/K12）：面板直接消费共享 ResearchScopeProvider——测试经
// localStorage 预置范围；retry 复用 turn.scopeSnapshot（null 不渲染重试）；
// Coverage 只允许 selected 模式 1..50 Source；all 显示专属说明。

/** PR-5b：Coverage 受理结果为判别对象（202 + 标识 + 登记状态）。 */
const ACCEPTED_OUTCOME: CoverageSubmitOutcome = {
  status: 'accepted',
  jobId: 'job_1',
  generationId: 'gen_1',
  registration: 'registered',
}

const USER_ID = 'u1'
const PROJECT_ID = 'p1'
const SCOPE_A: ResearchScopeSnapshot = { mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null }

function turn(overrides: Partial<ResearchChatTurn>): ResearchChatTurn {
  return {
    id: 't1',
    role: 'assistant',
    content: '',
    thinking: '',
    citations: [],
    usage: null,
    resolvedMode: null,
    status: 'done',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
    coverageJobId: null,
    // RWV2-11（W5）：必填字段——测试工厂默认 null（恢复轮形态）
    scopeSnapshot: null,
    // RWV2-23（D2）：默认未解析（live 轮形态）；用例需要恢复轮时显式传
    // serverMessageId/generationId
    serverMessageId: null,
    generationId: null,
    ...overrides,
  }
}

function seedScope(scope: ResearchScopeSnapshot | { mode: 'all' | 'selected'; sourceIds: readonly string[]; noteIds: readonly string[] }): void {
  localStorage.setItem(
    scopeStorageKey(USER_ID, PROJECT_ID),
    JSON.stringify({ version: 1, ...scope }),
  )
}

const citation: ResearchCitation = {
  citation_id: 1,
  claim: 'claim-text',
  doc_id: 'doc_1',
  doc_version: 'v3',
  chunk_id: 'chunk_1',
  page_idx: 3,
  original_text: 'original-text',
  citation_type: 'direct',
  confidence: 'high',
}

function renderPanel(
  turns: ResearchChatTurn[],
  send = vi.fn(),
  overrides: Partial<{
    onSendCoverage: (q: string, snapshot: ResearchScopeSnapshot) => Promise<CoverageSubmitOutcome>
    scope: { mode: 'all' | 'selected'; sourceIds: string[]; noteIds: string[] }
    // #358：后端 Coverage 能力（默认 true 保 happy-path；能力关闭用例显式传 false）
    coverageEnabled: boolean
    coverageJobs: ResearchJob[]
    onCoverageRetry: (jobId: string) => Promise<boolean>
    resolveChatOrigin: (turnId: string) => Promise<{ messageId: string; generationId: string } | null>
    /** #109（round-3 F-6/F-5）：全局生成门禁（sendDisabled + 外部稳定原因） */
    sendDisabled: boolean
    blockedHint: string
    // Issue #1013：选段 chip / citation return / 返回原回答滚动
    selectionChip: {
      readonly label: string
      readonly title?: string
      readonly onRemove: () => void
      readonly disabled?: boolean
    } | null
    onCitationReturn: (citation: ResearchCitationDisplayItem, messageId: string | null) => void
    scrollToMessage: { readonly sessionId: string; readonly messageId: string; readonly seq: number } | null
    sessionRef: ResearchSessionRef | null
    onScrollToMessageResult: (found: boolean) => void
    onSelectionJump: (selection: WireSelectionProjection) => void
    onSelectionConsumed: () => void
    // #1106：回答脚注「改用途」/ 422 scope 纠正动作
    onRequestPurposeChange: (query: string) => void
    onRetryWithPurpose: (query: string) => Promise<boolean>
    // #1731 R9/J1：错误卡恢复入口
    onAdjustScope: () => void
    onNewSession: () => void
  }> = {},
) {
  if (overrides.scope) seedScope(overrides.scope)
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
  return render(
    <QueryClientProvider client={queryClient}>
    <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
    <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
      <ResearchChatPanel
        turns={turns}
        isStreaming={false}
        onSend={send}
        sendDisabled={overrides.sendDisabled ?? false}
        blockedHint={overrides.blockedHint}
        onSendCoverage={overrides.onSendCoverage ?? vi.fn(async () => ACCEPTED_OUTCOME)}
        coverageEnabled={overrides.coverageEnabled ?? true}
        coverageJobs={overrides.coverageJobs}
        onCoverageRetry={overrides.onCoverageRetry ?? vi.fn(async () => true)}
        resolveChatOrigin={overrides.resolveChatOrigin}
        selectionChip={overrides.selectionChip ?? null}
        sessionRef={overrides.sessionRef ?? null}
        onCitationReturn={overrides.onCitationReturn}
        scrollToMessage={overrides.scrollToMessage ?? null}
        onScrollToMessageResult={overrides.onScrollToMessageResult}
        onSelectionJump={overrides.onSelectionJump}
        onSelectionConsumed={overrides.onSelectionConsumed}
        onRequestPurposeChange={overrides.onRequestPurposeChange}
        onRetryWithPurpose={overrides.onRetryWithPurpose}
        onAdjustScope={overrides.onAdjustScope}
        onNewSession={overrides.onNewSession}
      />
      <SinglePinControl />
    </ResearchScopeProvider>
    </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

/**
 * PR5（T5）：把限定 pin 的设置与观察放进测试树——用于断言"提交派发**不**清除
 * 限定"（评审 LOW-13：只在 provider 层读两次快照测不到派发路径的清键行为）。
 */
function SinglePinControl() {
  const { setSingle, singlePin } = useResearchScope()
  return (
    <div>
      <button type="button" data-testid="ctl-set-single" onClick={() => setSingle('src_9', 'sess_1')}>
        single
      </button>
      <output data-testid="ctl-single-pin">{singlePin?.sourceId ?? 'none'}</output>
    </div>
  )
}

function renderPanelWithNotice(notice: ResearchBackgroundNotice) {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
        <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
          <ResearchChatPanel
            turns={[]}
            isStreaming={false}
            onSend={vi.fn()}
            onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
            backgroundNotice={notice}
          />
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

/**
 * RWV2-11（P1-2）：面板旁挂一个真实驱动 Provider 的 toggle——测试必须通过
 * Provider 方法改变当前 Scope（localStorage 预置只在挂载时生效，挂载后再写
 * localStorage 对已挂载 Provider 无效，无法制造「当前 Scope ≠ turn 快照」）。
 */
function ToggleNoteHarness() {
  const { toggleNote } = useResearchScope()
  return (
    <button type="button" data-testid="add-note" onClick={() => toggleNote('n1')}>
      add note n1
    </button>
  )
}

function renderPanelWithNoteHarness(turns: ResearchChatTurn[], send = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
        <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
          <ResearchChatPanel
            turns={turns}
            isStreaming={false}
            onSend={send}
            onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
          />
          <ToggleNoteHarness />
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

describe('ResearchChatPanel', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('渲染 thinking/answer/citation/usage/resolved_mode（REQ-ENG-04；COV-09 raw Thinking 防御性丢弃）', () => {
    const turns = [
      { ...turn({ role: 'user', content: '问题', id: 'u1' }) },
      turn({
        thinking: '思考过程',
        content: '最终答案',
        citations: [citation],
        usage: { input_tokens: 1200, thinking_tokens: 400, output_tokens: 300 },
        resolvedMode: 'hybrid_rag',
        status: 'done',
      }),
    ]
    renderPanel(turns)
    expect(screen.getByText('问题')).toBeInTheDocument()
    expect(screen.getByText('最终答案')).toBeInTheDocument()
    // COV-09：raw thinking 内容绝不进入用户内容——只展示固定进度摘要
    expect(screen.queryByText('思考过程')).not.toBeInTheDocument()
    expect(screen.getByText('research.chatThinkingNotice')).toBeInTheDocument()
    expect(screen.getByText('claim-text')).toBeInTheDocument()
    // page_idx 0-based → 展示 4
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getByText('hybrid_rag')).toBeInTheDocument()
    expect(screen.getByText(/1200/)).toBeInTheDocument()
  })

  it('会话内 turn 显示派发 Scope 徽标；恢复 turn（null 快照）不显示', () => {
    renderPanel([
      { ...turn({ role: 'user', content: '问题', id: 'u1', scopeSnapshot: SCOPE_A }) },
      turn({ status: 'done' }),
    ])
    // P2-③：徽标外层 key 在此文件平 mock 下直接可见；标签内容（"1 source"）
    // 的正确性由 formatScopeLabel 单测覆盖（scope.test.tsx）
    expect(screen.getByTestId('chat-turn-scope-badge')).toHaveTextContent(
      'research.chatScopeBadge',
    )
    // 恢复轮（scopeSnapshot null）不显示徽标
    cleanup()
    renderPanel([
      { ...turn({ role: 'user', content: '恢复问题', id: 'u2' }) },
      turn({ status: 'done' }),
    ])
    expect(screen.queryAllByTestId('chat-turn-scope-badge')).toHaveLength(0)
  })

  it('重连中显示重连徽标与次数', () => {
    renderPanel([turn({ status: 'reconnecting', reconnectCount: 2 })])
    expect(screen.getByText(/reconnect/i)).toBeInTheDocument()
  })

  it('错误终态显示 code 与可重试标记；重试按钮用 turn 快照重新发送（R1）', () => {
    const send = vi.fn()
    const turns = [
      { ...turn({ role: 'user', content: '原问题', id: 'u1' }) },
      turn({
        status: 'error',
        errorCode: 'admission_unavailable',
        errorMessage: '容量不足',
        scopeSnapshot: SCOPE_A,
      }),
    ]
    // P1-2：先按 turn 快照 A（src_1）预置，再通过真实 Provider toggle 加入
    // note n1 ——当前 Scope 变为 {src_1, n1} ≠ turn 快照 A。旧实现（重试读
    // 当前 Provider）会发送 {src_1, n1}，新实现（读 turn 快照）发送 A——
    // 断言可真实区分 K12 行为。
    seedScope(SCOPE_A)
    renderPanelWithNoteHarness(turns, send)
    // RWV2-42：主提示为集中映射文案（t() 返回键名），raw code 不作主消息；
    // errorMessage 保留为诊断行
    expect(
      screen.getByText('research.errors.admissionUnavailable'),
    ).toBeInTheDocument()
    expect(screen.queryByText('admission_unavailable')).toBeNull()
    expect(screen.getByText('容量不足')).toBeInTheDocument()
    expect(screen.getByText(/retryable/i)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('add-note'))
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(send).toHaveBeenCalledWith('原问题', {
      mode: 'selected',
      sourceIds: ['src_1'],
      noteIds: [],
    })
  })

  it('#109：模型禁用时错误卡 Retry 不渲染（避免静默 no-op）', () => {
    const send = vi.fn()
    renderPanel(
      [
        { ...turn({ role: 'user', content: '原问题', id: 'u1' }) },
        turn({
          status: 'error',
          errorCode: 'admission_unavailable',
          errorMessage: 'x',
          scopeSnapshot: SCOPE_A,
        }),
      ],
      send,
      {
        sendDisabled: true,
        blockedHint:
          '当前 GPU 正与其他任务共用，可用显存不足以支撑 Research 使用本地模型，请改用外部 AI 模型。',
      },
    )
    expect(screen.getByTestId('chat-error')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'research.chatRetry' })).toBeNull()
    expect(screen.queryByText('research.chatRetryable')).toBeNull()
  })

  it('#1731 R9/R11：persistent_job_required 不再渲染 #439 伪 Job CTA，只呈现可读错误文案', () => {
    renderPanel(
      [
        turn({
          id: 'u1',
          role: 'user',
          content: 'Which biomarkers show response?',
          scopeSnapshot: SCOPE_A,
        }),
        turn({
          id: 'a1',
          status: 'error',
          errorCode: 'persistent_job_required',
          errorMessage: 'request requires a persistent job: extra_long_persistent_job',
          scopeSnapshot: SCOPE_A,
        }),
      ],
      vi.fn(),
    )
    expect(screen.getByText('research.errors.persistentJobRequired')).toBeInTheDocument()
    expect(screen.queryByText('research.errors.admissionCapacity')).toBeNull()
    // 不可重试，且不提供把失败 Chat 重新提交为 Focused Search 的伪 Job 入口
    expect(screen.queryByRole('button', { name: /^retry$/i })).toBeNull()
    expect(screen.queryByTestId('chat-persistent-job')).toBeNull()
    expect(screen.queryByTestId('chat-persistent-job-submit')).toBeNull()
  })

  it('#1731 R9/J1：persistent_job_required 显示说明 + 调整范围/新建会话恢复入口', () => {
    const onAdjustScope = vi.fn()
    const onNewSession = vi.fn()
    renderPanel(
      [turn({ id: 'a1', status: 'error', errorCode: 'persistent_job_required', errorMessage: 'x' })],
      vi.fn(),
      { onAdjustScope, onNewSession },
    )
    expect(screen.getByTestId('chat-error-recovery')).toBeInTheDocument()
    expect(screen.getByText('research.errors.persistentJobHint')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-error-adjust-scope'))
    fireEvent.click(screen.getByTestId('chat-error-new-session'))
    expect(onAdjustScope).toHaveBeenCalledTimes(1)
    expect(onNewSession).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('chat-persistent-job')).toBeNull()
  })

  it('#1731 R9/J1：context_limit_exceeded 只显示可用的恢复入口（无新建会话回调则隐藏）', () => {
    const onAdjustScope = vi.fn()
    renderPanel(
      [turn({ id: 'a1', status: 'error', errorCode: 'context_limit_exceeded', errorMessage: 'x' })],
      vi.fn(),
      { onAdjustScope },
    )
    expect(screen.getByText('research.errors.contextLimitExceeded')).toBeInTheDocument()
    expect(screen.getByTestId('chat-error-adjust-scope')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-error-new-session')).toBeNull()
  })

  it('可重试错误但 turn 快照为 null（恢复轮）不渲染重试按钮（R5/K12）', () => {
    renderPanel([
      { ...turn({ role: 'user', content: '原问题', id: 'u1' }) },
      turn({ status: 'error', errorCode: 'admission_unavailable', errorMessage: 'x' }),
    ])
    expect(screen.getByTestId('chat-error')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
  })

  it('非可重试错误（project_deleted）不显示重试按钮', () => {
    renderPanel([turn({ status: 'error', errorCode: 'project_deleted', errorMessage: '已删除' })])
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
  })

  it('流式状态显示进行中标记', () => {
    renderPanel([turn({ status: 'streaming', content: '半截答案' })])
    expect(screen.getByText('半截答案')).toBeInTheDocument()
  })

  it('#302：恢复后在途后台轮显示静态提示，不渲染假「进行中」', () => {
    renderPanelWithNotice({ kind: 'running', count: 1, failureCode: null })
    const notice = screen.getByTestId('chat-restore-notice')
    // 测试环境 i18n 渲染原始 key（既有用例同款约定）
    expect(notice).toHaveTextContent('research.chatRestoreRunning')
    expect(screen.queryByTestId('chat-streaming')).toBeNull()
  })

  it('#302：恢复后失败后台轮显示 failure_code（诚实呈现未完成）', () => {
    renderPanelWithNotice({
      kind: 'failed',
      count: 1,
      failureCode: 'delivery_dead_letter',
    })
    expect(screen.getByTestId('chat-restore-notice')).toHaveTextContent(
      /research\.chatRestoreFailed · delivery_dead_letter/,
    )
  })

  it('#302：未传 backgroundNotice（默认/无在途轮）不渲染提示', () => {
    renderPanel([])
    expect(screen.queryByTestId('chat-restore-notice')).toBeNull()
  })
})

// ── COV-09：合成范围选择与 Coverage 任务卡（§12.3） ──

describe('ResearchChatPanel coverage scope（COV-09 + RWV2-11 K3）', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  function coverageJob(): ResearchJob {
    return {
      job_id: 'job_cov',
      project_id: 'proj_1',
      job_type: 'research_coverage',
      status: 'running',
      stage: 'per_doc_analysis',
      progress: 0.5,
      model_id: 'm-local',
      generation_epoch: 1,
      retry_count: 0,
      last_error: null,
      result_ref: null,
      created_at: '2026-08-06T02:00:00Z',
      updated_at: '2026-08-06T02:00:00Z',
      coverage: {
        synthesis_scope: 'all_selected',
        contract_version: 'v1',
        execution_plan_version: 'v2',
        prompt_bundle_version: 'v1',
        generation_id: 'gen_1',
        target_coverage: { requested: 2, analyzed: 1, failed: 1, status: 'partial' },
        target_results: [
          { target_kind: 'source', document_id: 'doc-1', document_revision: 'v1', status: 'analyzed', failure_code: null },
          { target_kind: 'source', document_id: 'doc-2', document_revision: 'v1', status: 'failed', failure_code: 'document_unit_terminal' },
        ],
      },
    }
  }

  it('显式展示相关证据回答与覆盖全部所选来源（REQ-COV-01 不依赖意图猜测）', () => {
    renderPanel([])
    expect(screen.getByText('research.coverage.scopeRelevant')).toBeInTheDocument()
    expect(screen.getByText('research.coverage.scopeAllSelected')).toBeInTheDocument()
  })

  it('选择 Notes 时 all_selected 选项禁用 + 可访问文字说明（不只颜色）', () => {
    renderPanel([], vi.fn(), { scope: { mode: 'selected', sourceIds: [], noteIds: ['n1'] } })
    const option = screen.getByTestId('scope-all-selected-option')
    expect(option).toBeDisabled()
    expect(screen.getByTestId('coverage-scope-notice')).toHaveTextContent('research.coverage.notesNotSupported')
  })

  it('all 模式：专属说明（不命中旧 noSourcesHint）+ 提交禁用（R4/W4）', () => {
    renderPanel([], vi.fn(), { scope: { mode: 'all', sourceIds: [], noteIds: [] } })
    const notice = screen.getByTestId('coverage-scope-notice')
    expect(notice).toHaveTextContent('research.coverage.entireProjectNotice')
    expect(notice).not.toHaveTextContent('research.coverage.noSourcesHint')
    // 切到 all_selected 后提交仍被模式闸门禁用
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '覆盖全部' } })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })

  it('selected 51+ Source：前端预检文案且不可提交', () => {
    renderPanel([], vi.fn(), {
      scope: {
        mode: 'selected',
        sourceIds: Array.from({ length: 51 }, (_, i) => `src-${i}`),
        noteIds: [],
      },
    })
    expect(screen.getByTestId('coverage-scope-notice')).toHaveTextContent('research.coverage.tooManySources')
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })

  it('all_selected 提交：经 onSendCoverage 携带派发快照（202 受理后清空输入）', async () => {
    const onSendCoverage = vi.fn(async () => ACCEPTED_OUTCOME)
    renderPanel([], vi.fn(), {
      onSendCoverage,
      scope: { mode: 'selected', sourceIds: ['src-1'], noteIds: [] },
    })
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '覆盖全部所选来源' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    expect(onSendCoverage).toHaveBeenCalledWith('覆盖全部所选来源', {
      mode: 'selected',
      sourceIds: ['src-1'],
      noteIds: [],
      singleSourceId: null,
    })
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue(''))
  })

  it('relevant 提交：仍然走 onSend（快照 selection 携带 mode）', () => {
    const onSend = vi.fn(async () => true)
    renderPanel([], onSend, { scope: { mode: 'selected', sourceIds: ['src-1'], noteIds: [] } })
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '普通问题' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    expect(onSend).toHaveBeenCalledWith('普通问题', {
      mode: 'selected',
      sourceIds: ['src-1'],
      noteIds: [],
      singleSourceId: null,
    })
  })

  it('coverage turn：渲染 CoverageJobDetails（逐文档状态）', () => {
    renderPanel(
      [
        { ...turn({ role: 'user', content: '覆盖全部所选来源', id: 'u1' }) },
        turn({ status: 'done', coverageJobId: 'job_cov' }),
      ],
      vi.fn(),
      { coverageJobs: [coverageJob()] },
    )
    expect(screen.getByTestId('coverage-job-details')).toBeInTheDocument()
    expect(screen.getByTestId('coverage-target-coverage')).toHaveTextContent('requested: 2')
    expect(screen.getByTestId('coverage-target-doc-2')).toHaveTextContent('document_unit_terminal')
  })

  it('coverage turn（P8）：逐篇 target_units 与执行事实槽', () => {
    const base = coverageJob()
    const job = {
      ...base,
      context_execution: {
        contract: 'context-execution-v1',
        current: {
          send: 'sent',
          reason: 'completed',
          modelCalls: 1,
          usage: { inputTokens: 10, outputTokens: 4, estimated: false },
          stageKey: 'per_doc_analysis',
        },
        task: { send: 'unknown', reason: 'unrecorded', modelCalls: null, usage: null, stageKey: null },
      },
      coverage: {
        ...base.coverage!,
        target_results: [],
        target_units: [
          {
            ordinal: 0, source_id: 'src-1', document_id: 'doc-ok', document_revision: 'v1',
            state: 'analyzed', failure_code: null, failure_reason: null, failure_detail: null,
            citation_count: 1, evidence_state: 'citable', chunk_count: 2, token_estimate: 80,
          },
          {
            ordinal: 1, source_id: 'src-2', document_id: 'doc-skip', document_revision: 'v1',
            state: 'not_processed', failure_code: 'retrieval_not_ready', failure_reason: 'retrieval_not_ready',
            failure_detail: null, citation_count: null, evidence_state: 'unknown', chunk_count: null, token_estimate: null,
          },
        ],
        target_progress: { requested: 2, analyzed: 1, failed: 0, not_processed: 1, running: 0 },
      },
    } as never
    renderPanel(
      [
        { ...turn({ role: 'user', content: '覆盖全部所选来源', id: 'u1' }) },
        turn({ status: 'done', coverageJobId: 'job_cov' }),
      ],
      vi.fn(),
      { coverageJobs: [job] },
    )
    expect(screen.getByTestId('coverage-target-doc-ok')).toHaveTextContent(
      'research.coverage.evidence.withCitations',
    )
    expect(screen.getByTestId('coverage-target-doc-skip')).toHaveTextContent(
      'research.coverage.notProcessed',
    )
    const slot = screen.getByTestId('coverage-execution-facts')
    expect(slot.textContent).toContain('research.execution.send.sent')
    expect(screen.getByTestId('coverage-chat-execution')).toBeInTheDocument()
  })

  // ── #358：Coverage 能力门禁（§17.2） ──

  it('#358：能力关闭 → all_selected 禁用 + 能力说明（fail-closed）', () => {
    renderPanel([], vi.fn(), {
      coverageEnabled: false,
      scope: { mode: 'selected', sourceIds: ['src-1'], noteIds: [] },
    })
    expect(screen.getByTestId('scope-all-selected-option')).toBeDisabled()
    expect(screen.getByTestId('coverage-scope-notice')).toHaveTextContent(
      'research.coverage.capabilityDisabled',
    )
  })

  it('#358：能力关闭时已选 all_selected 也不发创建请求（提交闸门）', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    const onSendCoverage = vi.fn(async () => ACCEPTED_OUTCOME)
    // 预置 selected 范围（1 个 Source）——all_selected 仅适用于显式选择范围
    seedScope({ mode: 'selected', sourceIds: ['src-1'], noteIds: [], singleSourceId: null })
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={onSendCoverage}
              coverageEnabled
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    // 能力开启时切到 all_selected 并输入（模拟开关翻转前已选中的用户）
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '覆盖全部所选来源' } })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()
    // 后端开关翻转 → 能力关闭：选项禁用 + 说明；提交被闸门拦截
    rerender(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={onSendCoverage}
              coverageEnabled={false}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('scope-all-selected-option')).toBeDisabled()
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    fireEvent.click(screen.getByTestId('chat-send'))
    expect(onSendCoverage).not.toHaveBeenCalled()
  })

  it('#358：能力关闭后既有 Coverage Job 仍展示并轮询（准入开关非终止开关）', () => {
    renderPanel(
      [
        { ...turn({ role: 'user', content: '覆盖全部所选来源', id: 'u1' }) },
        turn({ status: 'done', coverageJobId: 'job_cov' }),
      ],
      vi.fn(),
      { coverageEnabled: false, coverageJobs: [coverageJob()] },
    )
    expect(screen.getByTestId('coverage-job-details')).toBeInTheDocument()
    expect(screen.getByTestId('coverage-target-coverage')).toHaveTextContent('requested: 2')
  })
})

// ── #292 P0：错误呈现——error 空正文不再显示「暂无答案」；稳定码展示
// 面向用户的本地化文案（测试环境 t() 返回键名），errorMessage 仅作诊断行 ──

describe('ResearchChatPanel #292 P0 错误呈现', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('error 且空正文：不渲染「暂无答案」占位，仅错误卡片', () => {
    renderPanel([
      turn({ status: 'error', errorCode: 'daily_limit_exceeded', errorMessage: 'external generation failed' }),
    ])
    expect(screen.queryByText('research.chatNoAnswer')).toBeNull()
    expect(screen.getByTestId('chat-error')).toBeInTheDocument()
  })

  it('非 error 空正文仍显示占位（done/streaming 不受影响）', () => {
    renderPanel([turn({ status: 'done', content: '' })])
    expect(screen.getByText('research.chatNoAnswer')).toBeInTheDocument()
  })

  it('daily_limit_exceeded：主提示为本地化用户文案，原始消息仅作诊断行', () => {
    renderPanel([
      turn({ status: 'error', errorCode: 'daily_limit_exceeded', errorMessage: 'external generation failed' }),
    ])
    expect(screen.getByText('research.chatErrorDailyLimitExceeded')).toBeInTheDocument()
    // 原始 code 不再作为主提示；errorMessage 保留为诊断信息
    expect(screen.queryByText('daily_limit_exceeded')).toBeNull()
    expect(screen.getByText('external generation failed')).toBeInTheDocument()
  })

  it('superseded：展示本地化用户文案，不展示裸 code 主提示', () => {
    renderPanel([
      turn({ status: 'error', errorCode: 'superseded', errorMessage: 'Superseded by a newer request' }),
    ])
    expect(screen.getByText('research.chatErrorSuperseded')).toBeInTheDocument()
    expect(screen.queryByText('superseded')).toBeNull()
  })

  it('#358：coverage_not_enabled 展示明确本地化文案，后端 message 作诊断行', () => {
    renderPanel([
      turn({
        status: 'error',
        errorCode: 'coverage_not_enabled',
        errorMessage: 'research coverage is not enabled; relevant synthesis remains available',
      }),
    ])
    expect(screen.getByText('research.chatErrorCoverageNotEnabled')).toBeInTheDocument()
    // 裸 code 不作主提示；后端结构化 message 保留为诊断行
    expect(screen.queryByText('coverage_not_enabled')).toBeNull()
    expect(
      screen.getByText('research coverage is not enabled; relevant synthesis remains available'),
    ).toBeInTheDocument()
  })

  it('error 但已有部分正文：正文与错误卡片共存', () => {
    renderPanel([
      turn({ status: 'error', content: '半截答案', errorCode: 'stream_lost', errorMessage: 'Connection lost' }),
    ])
    expect(screen.getByText('半截答案')).toBeInTheDocument()
    expect(screen.getByTestId('chat-error')).toBeInTheDocument()
    expect(screen.queryByText('research.chatNoAnswer')).toBeNull()
  })
})
describe('ResearchChatPanel RWV2-23 result actions', () => {
  const GEN = 'gen_' + 'a'.repeat(32)

  it('完成的 Chat 答案（有 generationId）提供 Save as Insight/Note 与 Copy', () => {
    renderPanel([
      turn({ role: 'user', content: 'q?', id: 'user_t1' }),
      turn({ id: 't1', content: 'answer', status: 'done', generationId: GEN }),
    ])
    expect(screen.getByTestId('save-as-insight')).toBeTruthy()
    expect(screen.getByTestId('save-as-note')).toBeTruthy()
    expect(screen.getByTestId('copy-result')).toBeTruthy()
  })

  it('live 轮未解析：点击 Save 先 resolve 再保存（成功显示已保存态）', async () => {
    const GEN2 = 'gen_' + 'b'.repeat(32)
    const api = vi.mocked(saveResultFromResult)
    api.mockResolvedValue({
      note_id: 'note_x', project_id: PROJECT_ID, title: 'Saved chat result',
      content: 'answer', note_type: 'human', created_at: null, updated_at: null,
      citations: [], provenance: { envelope_version: 1, kind: 'save_from_result', origin_kind: 'chat', origin_id: GEN2, destination_kind: 'note', scope: { source_ids: [], note_ids: [] }, model_id: 'm', response_language: 'en', saved_at: 'x', saved_by_user_id: 1, source_timestamps: {} },
    })
    const resolve = vi.fn(async () => ({ messageId: `msg_${GEN2}_assistant`, generationId: GEN2 }))
    renderPanel([
      turn({ role: 'user', content: 'q?', id: 'user_t1' }),
      turn({ id: 't1', content: 'answer', status: 'done' }),
    ], vi.fn(), { resolveChatOrigin: resolve })
    // live 未解析（serverMessageId/generationId null）：经 resolveOriginId 惰性解析
    fireEvent.click(screen.getByTestId('save-as-note'))
    await waitFor(() => expect(screen.getByTestId('saved-note')).toBeTruthy())
    expect(resolve).toHaveBeenCalledWith('t1')
    expect(api).toHaveBeenCalledWith(PROJECT_ID, {
      origin_kind: 'chat',
      origin_id: GEN2,
      destination_kind: 'note',
    })
  })

  it('恢复行但 message_id 不可解析：Save 禁用并显示英文原因文案（不猜测）', () => {
    renderPanel([
      turn({ role: 'user', content: 'q?', id: 'user_t1' }),
      turn({
        id: 't1', content: 'answer', status: 'done',
        serverMessageId: `msg_req_${'1'.repeat(16)}_assistant`, generationId: null,
      }),
    ])
    expect((screen.getByTestId('save-as-insight') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('save-as-note') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('result-action-status')).toHaveTextContent(
      'research.resultActions.chatSaveUnavailable',
    )
  })

  it('coverage turn / streaming / error 轮不渲染结果动作', () => {
    renderPanel([
      turn({ role: 'user', content: 'q', id: 'u0' }),
      turn({ id: 't0', content: '', status: 'streaming' }),
      turn({ id: 't1', content: 'err', status: 'error', errorCode: 'http_error' }),
      turn({ id: 't2', content: 'cov', status: 'done', coverageJobId: 'j1' }),
    ])
    expect(screen.queryAllByTestId('result-actions')).toHaveLength(0)
  })
})

describe('ResearchChatPanel continue-research prefill（RWV2-23 AC4）', () => {
  it('无 prefill：composer 保持空', () => {
    renderPanel([])
    expect((screen.getByTestId('chat-input') as HTMLInputElement).value).toBe('')
  })

  it('带 prefill 的渲染会预填 composer 文本', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              prefill={{ text: 'Continue from this result: excerpt', seq: 1 }}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    expect((screen.getByTestId('chat-input') as HTMLInputElement).value).toBe(
      'Continue from this result: excerpt',
    )
    // 不自动派发
    expect(screen.getByTestId('chat-send')).toBeTruthy()
  })

  it('prefill seq 递增更新 composer（keep-alive 轮）', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              prefill={{ text: 'draft v1', seq: 1 }}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    rerender(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              prefill={{ text: 'draft v2', seq: 2 }}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    expect((screen.getByTestId('chat-input') as HTMLInputElement).value).toBe('draft v2')
  })
})

/**
 * PR5：T9（历史范围不得被冒充 / 范围不可用）+ D-26（后台 CTA 的 D-11 门禁与
 * 文案）。单列一个 describe 是因为这两条都是"呈现与门禁"的语义断言，
 * 而既有用例集中在流式渲染与 Save 链路。
 */
describe('ResearchChatPanel · 范围呈现与后台 CTA 门禁（T9 / D-26）', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
  })

  it('T5：提交派发不清除 single 限定，且派发载荷带 single（同会话连续两轮）', async () => {
    const send = vi.fn(async (_query: string, _selection?: ResearchChatSelection) => true)
    renderPanel([], send, { scope: { mode: 'selected', sourceIds: [], noteIds: [] } })

    fireEvent.click(screen.getByTestId('ctl-set-single'))
    expect(screen.getByTestId('ctl-single-pin')).toHaveTextContent('src_9')

    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '问题一' } })
    fireEvent.click(screen.getByRole('button', { name: 'research.chatSend' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    // 派发载荷携带 single 与限定来源
    expect(send.mock.calls[0][1]).toMatchObject({ mode: 'single', singleSourceId: 'src_9' })
    // **提交本身不清除限定**（第二次派发仍带 single）
    expect(screen.getByTestId('ctl-single-pin')).toHaveTextContent('src_9')
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '问题二' } })
    fireEvent.click(screen.getByRole('button', { name: 'research.chatSend' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls[1][1]).toMatchObject({ mode: 'single', singleSourceId: 'src_9' })
  })

  it('T9：恢复的历史轮无法证明范围 → 显式标注"范围不可用"，不回填当前选择', () => {
    // 当前范围是 selected(src_2)，但恢复轮 scopeSnapshot=null
    renderPanel(
      [turn({ id: 'u1', role: 'user', content: '历史提问', scopeSnapshot: null })],
      vi.fn(),
      { scope: { mode: 'selected', sourceIds: ['src_2'], noteIds: [] } },
    )

    expect(screen.getByTestId('chat-turn-scope-unavailable')).toHaveTextContent(
      'research.scopeDetails.turnScopeUnavailable',
    )
    // 不得把当前选择冒充成历史范围
    expect(screen.queryByTestId('chat-turn-scope-badge')).toBeNull()
  })

  it('T9 对照：本轮派发的轮显示真实冻结范围', () => {
    renderPanel(
      [turn({ id: 'u2', role: 'user', content: '本次提问', scopeSnapshot: SCOPE_A })],
      vi.fn(),
    )

    expect(screen.getByTestId('chat-turn-scope-badge')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-turn-scope-unavailable')).toBeNull()
  })

})


// PR-4（#602 第三批）：会话 editor 接线的最小集成证据——草稿真源为 editor
// `draftText`，发送不清稿（清稿归 PR-5a 原子提交协议），运行时缺失时门禁
// 原因必须出现在输入区（§6.1/§8.2/§9.6）。
describe('ResearchChatPanel · PR-4 会话 editor 接线', () => {
  const REF: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-1',
    sourceId: null,
  }
  const CONVERSATION: ResearchConversationSnapshot = {
    isBusy: false,
    isStreaming: false,
    activeTurnId: null,
    phase: 'idle',
  }

  function WiredPanel({
    onSend,
    snapshotOverrides,
    turns = [],
    submissionReady,
    anchor,
    onChatAnchorChange,
  }: {
    onSend: (query: string, selection?: ResearchChatSelection) => Promise<boolean>
    snapshotOverrides?: Partial<EditorSnapshot>
    turns?: ResearchChatTurn[]
    submissionReady?: boolean
    anchor?: WireChatAnchor | null
    onChatAnchorChange?: (anchor: WireChatAnchor | null) => void
  }) {
    const [snapshot, setSnapshot] = useState<EditorSnapshot>(() => ({
      ...createEditorState({ ref: REF, writerId: 'writer-1', transportAvailable: true }),
      phase: 'ready',
      loading: false,
      baseScope: { mode: 'selected', sourceIds: ['src_1'], singleSourceId: null },
      ...snapshotOverrides,
    }))
    return (
      <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
        <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
          <ResearchChatPanel
            turns={turns}
            isStreaming={false}
            onSend={onSend}
            onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
            editorSnapshot={
              anchor === undefined ? snapshot : { ...snapshot, chatAnchor: anchor }
            }
            submissionReady={submissionReady}
            onChatAnchorChange={onChatAnchorChange}
            conversationSnapshot={CONVERSATION}
            scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
            scopeNotes={[]}
            onChangeScope={vi.fn()}
            onDraftChange={(text) => setSnapshot(prev => ({ ...prev, draftText: text, dirty: text.length > 0 }))}
            onRetrySave={vi.fn()}
          />
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    )
  }

  it('接线后以 editor 草稿发送且不清稿；范围条可见', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    const onSend = vi.fn<(query: string) => Promise<boolean>>(async () => true)
    render(
      <QueryClientProvider client={queryClient}>
        <WiredPanel onSend={onSend} />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('research-session-scope-bar')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '  保留空白的问题  ' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    // 不 trim 覆盖、不在发送后本地清空草稿（§5.4/§5.8）
    expect(onSend.mock.calls[0][0]).toBe('  保留空白的问题  ')
    expect(screen.getByTestId('chat-input')).toHaveValue('  保留空白的问题  ')
  })

  it('运行时缺失：发送按钮禁用且门禁原因可见（不只靠 disabled）', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={null}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toBeInTheDocument()
  })

  // O-3（#602）：首屏尚未创建任何会话时直接切到全局 Chat。
  //
  // 生产实测（2026-10-28/29）：`editorSnapshot === null` 且 `sessionRef === null`
  // 时 composer 仍按“有会话”渲染——保存状态落到 `unavailable`（渲染成
  // “Loading research workspace…”）、门禁落成通用的 `runtime_unavailable`
  // （“An unexpected error occurred…”），而 `New session` 入口就在旁边且可用。
  // 两段文案都在描述一个**不存在的会话加载失败**，把“尚未创建会话”误报成
  // 故障（DESIGN §4.3：没有活动会话时只展示“新对话”入口，创建成功后才
  // 启用输入区）。
  it('O-3：无活动会话（sessionRef=null）时用“新对话”空态替代故障式 composer', () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={null}
              sessionRef={null}
              onNewSession={vi.fn()}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    // 不提供可持久化输入（§4.3）。
    expect(screen.queryByTestId('research-draft-composer')).not.toBeInTheDocument()
    expect(screen.queryByTestId('research-draft-save-state')).not.toBeInTheDocument()
    // 不得把“没有会话”误报成运行时错误/加载中。
    expect(screen.queryByTestId('research-draft-gate-hint')).not.toBeInTheDocument()
    expect(
      screen.queryByText(
        'An unexpected error occurred. Retry, or contact an administrator if it persists.',
      ),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Loading research workspace…')).not.toBeInTheDocument()
    // 只展示空态指路（§4.3）；创建入口唯一留在 Header 的会话切换器。
    expect(screen.getByTestId('chat-no-session')).toBeInTheDocument()
    // 不得在面板内另造创建入口（会与 Header 的 single-flight/门禁/
    // creating 状态分叉，且创建成功后按钮卸载导致焦点丢失）。
    expect(screen.queryByTestId('chat-no-session-new')).not.toBeInTheDocument()
    // 空态时 scope bar 一并隐藏（没有会话就没有可编辑范围）。
    expect(screen.queryByTestId('research-session-scope-bar')).not.toBeInTheDocument()
  })

  it('O-3：会话存在但 editor 未就绪时保持既有加载门禁（不误判为空态）', () => {
    // 有 sessionRef、但 editorSnapshot 仍为 null = 真正的加载中，
    // 必须继续显示旧语义（composer + 加载文案），不能被空态吞掉。
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={null}
              sessionRef={REF}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    expect(screen.queryByTestId('chat-no-session')).not.toBeInTheDocument()
    expect(screen.getByTestId('research-draft-composer')).toBeInTheDocument()
    expect(screen.getByTestId('research-draft-gate-hint')).toBeInTheDocument()
  })

  it('O-3：sessionRef 缺省（undefined）时保持既有语义，不进入空态', () => {
    // `undefined` = 宿主未提供该信息（旧装配），不得据此改变门禁行为。
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={null}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
    expect(screen.queryByTestId('chat-no-session')).not.toBeInTheDocument()
    expect(screen.getByTestId('research-draft-composer')).toBeInTheDocument()
    expect(screen.getByTestId('research-draft-gate-hint')).toBeInTheDocument()
  })

  it('single 范围按 mode=single 派发并携带 singleSourceId（执行范围编码 §5.3）', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    const onSend = vi.fn<(query: string, selection?: ResearchChatSelection) => Promise<boolean>>(
      async () => true,
    )
    render(
      <QueryClientProvider client={queryClient}>
        <WiredPanel onSend={onSend} snapshotOverrides={{ singleSourceId: 'src_1' }} />
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '仅问此来源的问题' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(onSend.mock.calls[0][1]).toMatchObject({
      mode: 'single',
      sourceIds: [],
      singleSourceId: 'src_1',
    })
  })

  it('锚点目标缺失时显示 position_unavailable 稳定原因（§5.7.1）', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    render(
      <QueryClientProvider client={queryClient}>
        <WiredPanel
          onSend={vi.fn<(query: string) => Promise<boolean>>(async () => true)}
          snapshotOverrides={{
            chatAnchor: { messageId: 'msg-missing', offsetPx: 20, followTail: false },
          }}
          turns={[turn({ id: 't1', role: 'user', content: 'hello' })]}
        />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('chat-position-unavailable')).toBeInTheDocument()
  })

  it('submission capability 未就绪时发送被禁用且原因可见（§6.1 条件 2）', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    render(
      <QueryClientProvider client={queryClient}>
        <WiredPanel
          onSend={vi.fn<(query: string, selection?: ResearchChatSelection) => Promise<boolean>>(
            async () => true,
          )}
          submissionReady={false}
        />
      </QueryClientProvider>,
    )
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '问题' } })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.errors.admissionUnavailable',
    )
  })

  it('消息锚点使用稳定 message id（serverMessageId），不持久化本地 turn id', () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <WiredPanel
          onSend={vi.fn<(query: string, selection?: ResearchChatSelection) => Promise<boolean>>(
            async () => true,
          )}
          turns={[
            turn({
              id: 'local-turn-1',
              serverMessageId: 'msg-42',
              role: 'user',
              content: 'hello',
            }),
          ]}
        />
      </QueryClientProvider>,
    )
    expect(container.querySelector('[data-message-id="msg-42"]')).not.toBeNull()
    expect(container.querySelector('[data-message-id="local-turn-1"]')).toBeNull()
  })

  it('E1（review round 3/4）：抑制窗口内用户接管后，稳定 ID 回填不把位置打回旧锚点', () => {
    const onSend = vi.fn(async () => true)
    const userTurn = turn({ id: 'local-user-1', role: 'user', content: 'q' })
    const anchor: WireChatAnchor = {
      messageId: 'msg-42',
      offsetPx: 100,
      followTail: false,
    }
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    let chatScroll: HTMLElement | null = null
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset?.messageId === 'msg-42') {
        return { top: 100 - (chatScroll?.scrollTop ?? 0), height: 80 } as DOMRect
      }
      if (this.dataset?.testid === 'chat-messages') {
        return { top: 0, height: 400 } as DOMRect
      }
      return { top: 0, height: 0 } as DOMRect
    }
    try {
      const view = render(
        <WiredPanel
          onSend={onSend}
          turns={[userTurn]}
          anchor={anchor}
          onChatAnchorChange={vi.fn()}
        />,
      )
      chatScroll = screen.getByTestId('chat-messages')
      Object.defineProperty(chatScroll, 'clientHeight', { value: 400, configurable: true })
      Object.defineProperty(chatScroll, 'scrollHeight', { value: 2000, configurable: true })
      // 首次恢复失败（目标未加载），随后两帧内处于抑制窗口。
      expect(screen.getByTestId('chat-position-unavailable')).toBeTruthy()

      // 抑制窗口内用户滚动到 300 —— 必须被识别为接管，不能被当成程序化滚动。
      chatScroll.scrollTop = 300
      fireEvent.scroll(chatScroll)

      // live assistant 回填稳定 ID → 稳定 ID 签名变化；若未识别接管，按
      // 有符号公式会得到 300 + (100-300) - 100 = 0，把用户打回顶部。
      view.rerender(
        <WiredPanel
          onSend={onSend}
          turns={[userTurn, turn({ id: 'a-1', role: 'assistant', serverMessageId: 'msg-42' })]}
          anchor={anchor}
          onChatAnchorChange={vi.fn()}
        />,
      )
      expect(chatScroll.scrollTop).toBe(300)
      expect(screen.queryByTestId('chat-position-unavailable')).toBeNull()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })

  it('E2（review round 4）：用户未接管时，失败恢复可在稳定 ID 回填后重试成功', () => {
    const onSend = vi.fn(async () => true)
    const userTurn = turn({ id: 'local-user-1', role: 'user', content: 'q' })
    const anchor: WireChatAnchor = {
      messageId: 'msg-42',
      offsetPx: 50,
      followTail: false,
    }
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    let chatScroll: HTMLElement | null = null
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset?.messageId === 'msg-42') {
        return { top: 100 - (chatScroll?.scrollTop ?? 0), height: 80 } as DOMRect
      }
      if (this.dataset?.testid === 'chat-messages') {
        return { top: 0, height: 400 } as DOMRect
      }
      return { top: 0, height: 0 } as DOMRect
    }
    try {
      const view = render(
        <WiredPanel
          onSend={onSend}
          turns={[userTurn]}
          anchor={anchor}
          onChatAnchorChange={vi.fn()}
        />,
      )
      chatScroll = screen.getByTestId('chat-messages')
      Object.defineProperty(chatScroll, 'clientHeight', { value: 400, configurable: true })
      Object.defineProperty(chatScroll, 'scrollHeight', { value: 2000, configurable: true })
      expect(screen.getByTestId('chat-position-unavailable')).toBeTruthy()

      view.rerender(
        <WiredPanel
          onSend={onSend}
          turns={[userTurn, turn({ id: 'a-1', role: 'assistant', serverMessageId: 'msg-42' })]}
          anchor={anchor}
          onChatAnchorChange={vi.fn()}
        />,
      )
      // 目标 top=100、savedOffset=50 → newScrollTop = 0 + 100 - 50 = 50。
      expect(chatScroll.scrollTop).toBe(50)
      expect(screen.queryByTestId('chat-position-unavailable')).toBeNull()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })
})
// PR-4 修复轮（Lead 独立核对 P1-1/P1-2/F3/F4）：Coverage 草稿与门禁完全独立
// 于会话 editor；发送成功写 follow_tail 并滚底；切 tab/隐藏前 flush 位置；
// 范围条禁用原因由 editor 门禁派生。
describe('ResearchChatPanel · PR-4 修复轮（P1-1/P1-2/F3/F4）', () => {
  const REF2: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-2',
    sourceId: null,
  }
  const CONV2: ResearchConversationSnapshot = {
    isBusy: false,
    isStreaming: false,
    activeTurnId: null,
    phase: 'idle',
  }

  function Harness({
    onSend = vi.fn(async () => true),
    onSendCoverage = vi.fn(async () => ACCEPTED_OUTCOME),
    onSessionDraftChange = vi.fn(),
    onChatAnchorChange = vi.fn(),
    onFlushPosition = vi.fn(),
    snapshotOverrides,
    anchor,
    turns = [],
    surfaceActive = true,
    sendDisabled = false,
    blockedHint,
    nullSnapshot = false,
    contentSlot,
    targetCompact,
    viewGeneration,
    followTailNotice,
    onRegisterPositionFlush,
    onConsumeFollowTailNotice,
    onUserScrollTakeover,
  }: {
    onSend?: (query: string) => Promise<boolean>
    onSendCoverage?: (query: string, snapshot: ResearchScopeSnapshot) => Promise<CoverageSubmitOutcome>
    onSessionDraftChange?: (text: string) => void
    onChatAnchorChange?: (anchor: WireChatAnchor | null) => void
    onFlushPosition?: () => void
    snapshotOverrides?: Partial<EditorSnapshot>
    anchor?: WireChatAnchor | null
    turns?: ResearchChatTurn[]
    surfaceActive?: boolean
    sendDisabled?: boolean
    blockedHint?: string
    nullSnapshot?: boolean
    contentSlot?: ReactNode
    targetCompact?: boolean
    viewGeneration?: number
    followTailNotice?: TargetFollowTailNotice | null
    onRegisterPositionFlush?: (flush: () => void) => () => void
    onConsumeFollowTailNotice?: (notice: TargetFollowTailNotice | null) => boolean
    onUserScrollTakeover?: () => void
  }) {
    const [snapshot, setSnapshot] = useState<EditorSnapshot>(() => ({
      ...createEditorState({ ref: REF2, writerId: 'writer-2', transportAvailable: true }),
      phase: 'ready',
      loading: false,
      baseScope: { mode: 'selected', sourceIds: ['src_1'], singleSourceId: null },
      ...snapshotOverrides,
    }))
    return (
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}
      >
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={turns}
              isStreaming={false}
              onSend={onSend}
              onSendCoverage={onSendCoverage}
              coverageEnabled
              sendDisabled={sendDisabled}
              blockedHint={blockedHint}
              editorSnapshot={
                nullSnapshot
                  ? null
                  : anchor === undefined
                    ? snapshot
                    : { ...snapshot, chatAnchor: anchor }
              }
              conversationSnapshot={CONV2}
              scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
              scopeNotes={[]}
              onChangeScope={vi.fn()}
              onDraftChange={(text) => {
                onSessionDraftChange(text)
                setSnapshot(prev => ({ ...prev, draftText: text, dirty: text.length > 0 }))
              }}
              onRetrySave={vi.fn()}
              onChatAnchorChange={onChatAnchorChange}
              onFlushPosition={onFlushPosition}
              surfaceActive={surfaceActive}
              contentSlot={contentSlot}
              targetCompact={targetCompact}
              viewGeneration={viewGeneration}
              followTailNotice={followTailNotice}
              onRegisterPositionFlush={onRegisterPositionFlush}
              onConsumeFollowTailNotice={onConsumeFollowTailNotice}
              onUserScrollTakeover={onUserScrollTakeover}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>
    )
  }

  function enterCoverageMode(): void {
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
  }

  it('P1-1 Coverage 使用独立本地草稿：不写会话 editor 草稿、切回 relevant 不互串', () => {
    seedScope(SCOPE_A)
    const onSessionDraftChange = vi.fn()
    render(
      <Harness onSessionDraftChange={onSessionDraftChange} snapshotOverrides={{ draftText: '会话草稿' }} />,
    )
    expect(screen.getByTestId('chat-input')).toHaveValue('会话草稿')
    enterCoverageMode()
    expect(screen.getByTestId('chat-input')).toHaveValue('')
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'coverage 问题' } })
    expect(screen.getByTestId('chat-input')).toHaveValue('coverage 问题')
    // 不触发会话草稿写入（不写 editor、不触发保存）
    expect(onSessionDraftChange).not.toHaveBeenCalled()
    // 切回 relevant：会话草稿原样，coverage 文本不串入
    fireEvent.click(screen.getByLabelText('research.coverage.scopeRelevant'))
    expect(screen.getByTestId('chat-input')).toHaveValue('会话草稿')
    // 再切回 all_selected：coverage 本地文本保留
    enterCoverageMode()
    expect(screen.getByTestId('chat-input')).toHaveValue('coverage 问题')
  })

  it('P1-1 Coverage 发送只清同版本 Coverage 文本，会话草稿与会话派发不受影响', async () => {
    seedScope(SCOPE_A)
    const onSend = vi.fn(async () => true)
    const onSendCoverage = vi.fn(async (_query: string, _snapshot: ResearchScopeSnapshot) => ACCEPTED_OUTCOME)
    const onSessionDraftChange = vi.fn()
    render(
      <Harness
        onSend={onSend}
        onSendCoverage={onSendCoverage}
        onSessionDraftChange={onSessionDraftChange}
        snapshotOverrides={{ draftText: '会话草稿' }}
      />,
    )
    enterCoverageMode()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'coverage 问题' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSendCoverage).toHaveBeenCalledTimes(1))
    expect(onSendCoverage.mock.calls[0][0]).toBe('coverage 问题')
    expect(onSend).not.toHaveBeenCalled()
    expect(onSessionDraftChange).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue(''))
    fireEvent.click(screen.getByLabelText('research.coverage.scopeRelevant'))
    expect(screen.getByTestId('chat-input')).toHaveValue('会话草稿')
  })

  it('P1-1 Coverage 发送期间文本已变（版本不匹配）→ 不清新文本', async () => {
    seedScope(SCOPE_A)
    let resolveSend: (value: CoverageSubmitOutcome) => void = () => {}
    const onSendCoverage = vi.fn(
      () => new Promise<CoverageSubmitOutcome>((resolve) => { resolveSend = resolve }),
    )
    render(<Harness onSendCoverage={onSendCoverage} />)
    enterCoverageMode()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '第一版' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSendCoverage).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '第二版' } })
    resolveSend(ACCEPTED_OUTCOME)
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue('第二版'))
  })

  it('P1-1 会话 editor blocked/readonly 时 Coverage 仍可用（范围合法）', () => {
    seedScope(SCOPE_A)
    render(<Harness snapshotOverrides={{ blocked: true, phase: 'blocked' }} />)
    enterCoverageMode()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'coverage 问题' } })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()
    expect(screen.queryByTestId('research-draft-gate-hint')).not.toBeInTheDocument()
  })

  it('P1-2 发送成功后写 follow_tail=true 并把消息容器滚到底部', async () => {
    const onChatAnchorChange = vi.fn()
    const onSend = vi.fn(async () => true)
    render(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        anchor={{ messageId: 'm1', offsetPx: 40, followTail: false }}
        snapshotOverrides={{ draftText: '问题' }}
        turns={[turn({ id: 't1', role: 'assistant', content: '历史回答', serverMessageId: 'm1' })]}
      />,
    )
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(onChatAnchorChange).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'm1', followTail: true }),
      ),
    )
  })

  it('P1-2 无稳定 message_id 时先 pending，ID 回填后落盘 follow_tail', async () => {
    const onChatAnchorChange = vi.fn()
    const onSend = vi.fn(async () => true)
    const view = render(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题' }}
        turns={[]}
      />,
    )
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(onChatAnchorChange).not.toHaveBeenCalled()
    // 新回答落稳定 ID（rerender 模拟 ack/新消息 ID 回填）
    view.rerender(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题' }}
        turns={[turn({ id: 't-new', role: 'assistant', content: '答', serverMessageId: 'm-new' })]}
      />,
    )
    await waitFor(() =>
      expect(onChatAnchorChange).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'm-new', followTail: true }),
      ),
    )
  })

  it('P1-3 发送不伪装恢复：position_unavailable 时保留提示且不写锚点（02 §4 关闭位置保存）', async () => {
    const onSend = vi.fn(async () => true)
    const onChatAnchorChange = vi.fn()
    render(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题', positionUnavailable: true }}
        anchor={{ messageId: 'm-missing', offsetPx: 0, followTail: false }}
        turns={[turn({ id: 't1', role: 'assistant', content: '历史回答', serverMessageId: 'm1' })]}
      />,
    )
    expect(screen.getByTestId('chat-position-unavailable')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onChatAnchorChange).not.toHaveBeenCalled())
    expect(screen.getByTestId('chat-position-unavailable')).toBeInTheDocument()
  })

  it('P1-4 稳定 ID 先回填、发送后 resolve：结算读最新 turns，不永久 pending', async () => {
    let resolveSend: (value: boolean) => void = () => {}
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve }))
    const onChatAnchorChange = vi.fn()
    const view = render(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题' }}
        turns={[]}
      />,
    )
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    view.rerender(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题' }}
        turns={[turn({ id: 't-new', role: 'assistant', content: '答', serverMessageId: 'm-new' })]}
      />,
    )
    resolveSend(true)
    await waitFor(() =>
      expect(onChatAnchorChange).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'm-new', followTail: true }),
      ),
    )
  })

  it('N9 隐藏期间发送成功不写锚点；回到可见后结算 follow_tail', async () => {
    let resolveSend: (value: boolean) => void = () => {}
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve }))
    const onChatAnchorChange = vi.fn()
    const turns = [turn({ id: 't1', role: 'assistant', content: '历史回答', serverMessageId: 'm1' })]
    const view = render(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题' }}
        surfaceActive={false}
        anchor={{ messageId: 'm1', offsetPx: 40, followTail: false }}
        turns={turns}
      />,
    )
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    resolveSend(true)
    await waitFor(() => expect(onChatAnchorChange).not.toHaveBeenCalled())
    view.rerender(
      <Harness
        onSend={onSend}
        onChatAnchorChange={onChatAnchorChange}
        snapshotOverrides={{ draftText: '问题' }}
        anchor={{ messageId: 'm1', offsetPx: 40, followTail: false }}
        turns={turns}
      />,
    )
    await waitFor(() =>
      expect(onChatAnchorChange).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'm1', followTail: true }),
      ),
    )
  })

  it('F3 滚动后 <1000ms 切走：先缓存新位置，隐藏不可度量时用缓存写锚点再 flush', async () => {
    const onChatAnchorChange = vi.fn()
    const onFlushPosition = vi.fn()
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    const turns = [turn({ id: 't1', role: 'assistant', content: '历史回答', serverMessageId: 'm1' })]
    const view = render(
      <Harness
        onChatAnchorChange={onChatAnchorChange}
        onFlushPosition={onFlushPosition}
        snapshotOverrides={{ draftText: '问题' }}
        turns={turns}
      />,
    )
    const chatScroll = screen.getByTestId('chat-messages')
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset.messageId !== undefined) {
        return {
          top: 100 - chatScroll.scrollTop, bottom: 180, height: 80,
          left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}),
        } as DOMRect
      }
      if (this === chatScroll) {
        return {
          top: 0, bottom: 400, height: 400,
          left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}),
        } as DOMRect
      }
      return originalRect.call(this)
    }
    try {
      Object.defineProperty(chatScroll, 'scrollHeight', { value: 2000, configurable: true })
      Object.defineProperty(chatScroll, 'clientHeight', { value: 400, configurable: true })
      chatScroll.scrollTop = 150
      fireEvent.scroll(chatScroll)
      // F3：可见时下一帧（16ms 节流）先缓存最近锚点。
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      // 切 tab 后容器 display:none（clientHeight=0），flush 时无法再测量几何，
      // 必须退回 16ms 缓存的锚点，否则 <1s 的滚动位置会被静默丢弃。
      Object.defineProperty(chatScroll, 'clientHeight', { value: 0, configurable: true })
      view.rerender(
        <Harness
          onChatAnchorChange={onChatAnchorChange}
          onFlushPosition={onFlushPosition}
          snapshotOverrides={{ draftText: '问题' }}
          surfaceActive={false}
          turns={turns}
        />,
      )
      expect(onChatAnchorChange).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'm1', offsetPx: -50 }),
      )
      expect(onFlushPosition).toHaveBeenCalledTimes(1)
      expect(onChatAnchorChange.mock.invocationCallOrder[0]).toBeLessThan(
        onFlushPosition.mock.invocationCallOrder[0],
      )
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })

  it('F3 缓存不跨会话：切换会话后隐藏不写上一会话的锚点', async () => {
    const onChatAnchorChange = vi.fn()
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    const turns = [turn({ id: 't1', role: 'assistant', content: '历史回答', serverMessageId: 'm1' })]
    let chatScroll: HTMLElement | null = null
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset.messageId !== undefined) {
        return {
          top: 100 - (chatScroll?.scrollTop ?? 0), bottom: 180, height: 80,
          left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}),
        } as DOMRect
      }
      if (this.dataset.testid === 'chat-messages') {
        return {
          top: 0, bottom: 400, height: 400,
          left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}),
        } as DOMRect
      }
      return originalRect.call(this)
    }
    try {
      const view = render(
        <Harness
          onChatAnchorChange={onChatAnchorChange}
          snapshotOverrides={{ draftText: '问题' }}
          turns={turns}
        />,
      )
      chatScroll = screen.getByTestId('chat-messages')
      Object.defineProperty(chatScroll, 'scrollHeight', { value: 2000, configurable: true })
      Object.defineProperty(chatScroll, 'clientHeight', { value: 400, configurable: true })
      chatScroll.scrollTop = 150
      fireEvent.scroll(chatScroll)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      // 切到另一个（空）会话：缓存里的 m1 已不在当前 DOM。
      view.rerender(
        <Harness
          onChatAnchorChange={onChatAnchorChange}
          snapshotOverrides={{ draftText: '问题' }}
          turns={[]}
          surfaceActive={false}
        />,
      )
      Object.defineProperty(chatScroll, 'clientHeight', { value: 0, configurable: true })
      expect(onChatAnchorChange).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })

  it('P2-6 无会话快照时 Coverage 仍由本地草稿受控（发送成功清空自身文本）', async () => {
    seedScope(SCOPE_A)
    const onSendCoverage = vi.fn(async () => ACCEPTED_OUTCOME)
    render(<Harness onSendCoverage={onSendCoverage} nullSnapshot />)
    enterCoverageMode()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'coverage 问题' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSendCoverage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue(''))
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })

  it('P2-7 全局执行门禁同样约束 Coverage（禁用并显示外部稳定原因）', () => {
    seedScope(SCOPE_A)
    render(<Harness sendDisabled blockedHint="模型不可用" />)
    enterCoverageMode()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'coverage 问题' } })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent('模型不可用')
    // #109（round-3 F-5）：wired 路径同一 blockedHint 只由 composer 门禁渲染，
    // 不再重复渲染面板级提示（legacy 路径保留面板级，见 Workspace 用例）。
    expect(screen.queryByTestId('chat-model-blocked-hint')).toBeNull()
  })

  it('P1-3 服务端净化锚点（position_unavailable）不恢复、不伪装，并显示提示', () => {
    const onChatAnchorChange = vi.fn()
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    const turns = [turn({ id: 't1', role: 'assistant', content: '历史回答', serverMessageId: 'm1' })]
    const turnsAfterBackfill = [
      ...turns,
      turn({ id: 't2', role: 'assistant', content: '新回答', serverMessageId: 'm2' }),
    ]
    let chatScroll: HTMLElement | null = null
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset.messageId !== undefined) {
        return {
          top: 100 - (chatScroll?.scrollTop ?? 0), bottom: 180, height: 80,
          left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}),
        } as DOMRect
      }
      if (this.dataset.testid === 'chat-messages') {
        return {
          top: 0, bottom: 400, height: 400,
          left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}),
        } as DOMRect
      }
      return originalRect.call(this)
    }
    try {
      const view = render(
        <Harness
          onChatAnchorChange={onChatAnchorChange}
          snapshotOverrides={{ draftText: '问题', positionUnavailable: true }}
          anchor={{ messageId: 'm1', offsetPx: -50, followTail: false }}
          turns={turns}
        />,
      )
      chatScroll = screen.getByTestId('chat-messages')
      Object.defineProperty(chatScroll, 'scrollHeight', { value: 2000, configurable: true })
      Object.defineProperty(chatScroll, 'clientHeight', { value: 400, configurable: true })
      chatScroll.scrollTop = 777
      // 稳定 ID 集变化会触发一次恢复尝试；服务端已净化锚点时不得恢复/写回。
      view.rerender(
        <Harness
          onChatAnchorChange={onChatAnchorChange}
          snapshotOverrides={{ draftText: '问题', positionUnavailable: true }}
          anchor={{ messageId: 'm1', offsetPx: -50, followTail: false }}
          turns={turnsAfterBackfill}
        />,
      )
      expect(chatScroll.scrollTop).toBe(777)
      expect(screen.getByTestId('chat-position-unavailable')).toBeInTheDocument()
      expect(onChatAnchorChange).not.toHaveBeenCalled()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })

  it('F3 从可见切到隐藏（切 tab）时调用 flush("position")', () => {
    const onFlushPosition = vi.fn()
    const view = render(<Harness onFlushPosition={onFlushPosition} />)
    view.rerender(<Harness onFlushPosition={onFlushPosition} surfaceActive={false} />)
    expect(onFlushPosition).toHaveBeenCalledTimes(1)
  })

  it('F4 会话只读时范围条禁用并显示稳定原因（不是 null 静默禁用）', () => {
    render(<Harness snapshotOverrides={{ readOnly: true, phase: 'readonly' }} />)
    expect(screen.getByTestId('scope-disabled-reason')).toHaveTextContent(
      'research.workbench.adminWriteDenied',
    )
    expect(screen.getByTestId('scope-mode-all')).toBeDisabled()
  })

  it('#1718 R21/R22 contentSlot 渲染进 chat-messages 首部；compact 只收紧消息流', () => {
    render(
      <Harness
        targetCompact
        contentSlot={<div data-testid="target-slot-content">slot</div>}
      />,
    )
    const scroll = screen.getByTestId('chat-messages')
    expect(scroll.firstElementChild).toBe(screen.getByTestId('target-slot-content'))
    expect(scroll.className).toContain('overflow-y-auto')
    expect(scroll.className).toContain('space-y-3')
    expect(scroll.className).toContain('p-3')
    expect(scroll.closest('[data-target-compact="true"]')).not.toBeNull()
  })

  it('#1718 R21 默认调用不标记 compact、消息流保持旧间距', () => {
    render(<Harness />)
    const scroll = screen.getByTestId('chat-messages')
    expect(scroll.className).toContain('space-y-4')
    expect(scroll.className).toContain('p-4')
    expect(scroll.closest('[data-target-compact="true"]')).toBeNull()
  })

  it('#1718 R21 注册 position flush：宿主调用即触发当前面板 onFlushPosition，卸载反注册', () => {
    const onFlushPosition = vi.fn()
    const unregister = vi.fn()
    let registered: (() => void) | null = null
    const onRegisterPositionFlush = vi.fn((flush: () => void) => {
      registered = flush
      return unregister
    })
    const view = render(
      <Harness
        onFlushPosition={onFlushPosition}
        onRegisterPositionFlush={onRegisterPositionFlush}
      />,
    )
    expect(onRegisterPositionFlush).toHaveBeenCalledTimes(1)
    expect(registered).not.toBeNull()
    act(() => {
      registered?.()
    })
    expect(onFlushPosition).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(unregister).toHaveBeenCalled()
  })

  it('#1718 R22 跟尾通知仅面板可见时消费一次；消费成功才滚到底', async () => {
    const onConsumeFollowTailNotice = vi.fn(() => true)
    const notice = {
      seq: 7,
      projectId: PROJECT_ID,
      identityKey: 'u1:proj',
      sessionId: 'sess-2',
      sessionKey: 'global|proj',
      generation: 3,
      controller: {} as never,
      editorController: null,
      takeoverSeq: 0,
    } as unknown as TargetFollowTailNotice
    const baseProps = {
      onConsumeFollowTailNotice,
      followTailNotice: notice,
      viewGeneration: 3,
      turns: [turn({ id: 't1', role: 'assistant', content: '回答', serverMessageId: 'm1' })],
      anchor: null,
    }
    const view = render(<Harness {...baseProps} surfaceActive={false} />)
    expect(onConsumeFollowTailNotice).not.toHaveBeenCalled()
    const chatScroll = screen.getByTestId('chat-messages')
    Object.defineProperty(chatScroll, 'scrollHeight', { value: 900, configurable: true })
    view.rerender(<Harness {...baseProps} surfaceActive />)
    await waitFor(() => expect(onConsumeFollowTailNotice).toHaveBeenCalledTimes(1))
    expect(onConsumeFollowTailNotice).toHaveBeenCalledWith(notice)
    expect(chatScroll.scrollTop).toBe(900)
    // 同一 seq 重新渲染不重复消费。
    view.rerender(
      <Harness {...baseProps} surfaceActive followTailNotice={{ ...notice }} />,
    )
    expect(onConsumeFollowTailNotice).toHaveBeenCalledTimes(1)
  })

  it('#1718 R22 用户滚动接管上报（不依赖跟尾通知）', () => {
    const onUserScrollTakeover = vi.fn()
    render(
      <Harness
        onChatAnchorChange={vi.fn()}
        onUserScrollTakeover={onUserScrollTakeover}
      />,
    )
    fireEvent.scroll(screen.getByTestId('chat-messages'))
    expect(onUserScrollTakeover).toHaveBeenCalledTimes(1)
  })

  it('#1718 F1 跟尾滚底按浏览器夹取后的实际 scrollTop 识别为程序化滚动，不误判为用户接管', async () => {
    const onUserScrollTakeover = vi.fn()
    const onChatAnchorChange = vi.fn()
    const onConsumeFollowTailNotice = vi.fn(() => true)
    const notice = {
      seq: 8,
      projectId: PROJECT_ID,
      identityKey: 'u1:proj',
      sessionId: 'sess-2',
      sessionKey: 'global|proj',
      generation: 3,
      controller: {} as never,
      editorController: null,
      takeoverSeq: 0,
    } as unknown as TargetFollowTailNotice
    const baseProps = {
      onConsumeFollowTailNotice,
      followTailNotice: notice,
      viewGeneration: 3,
      onUserScrollTakeover,
      onChatAnchorChange,
      turns: [turn({ id: 't-live', role: 'user', content: '新问题' })],
      anchor: null,
    }
    const view = render(<Harness {...baseProps} surfaceActive={false} />)
    const chatScroll = screen.getByTestId('chat-messages')
    Object.defineProperty(chatScroll, 'scrollHeight', { value: 900, configurable: true })
    Object.defineProperty(chatScroll, 'clientHeight', { value: 300, configurable: true })
    let scrollTopValue = 0
    Object.defineProperty(chatScroll, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        // 模拟真实浏览器：scrollTop 被夹取到 scrollHeight - clientHeight。
        scrollTopValue = Math.max(0, Math.min(value, 900 - 300))
      },
    })
    view.rerender(<Harness {...baseProps} surfaceActive />)
    await waitFor(() => expect(onConsumeFollowTailNotice).toHaveBeenCalledTimes(1))
    expect(scrollTopValue).toBe(600)

    // 异步 scroll 事件按程序化滚动处理，不触发用户接管、不清 pending。
    fireEvent.scroll(chatScroll)
    expect(onUserScrollTakeover).not.toHaveBeenCalled()

    // pending 仍在：稳定 serverMessageId 回填后仍能结算 follow_tail。
    view.rerender(
      <Harness
        {...baseProps}
        surfaceActive
        turns={[
          turn({ id: 't1', role: 'assistant', content: '回答', serverMessageId: 'm1' }),
        ]}
      />,
    )
    await waitFor(() =>
      expect(onChatAnchorChange).toHaveBeenCalledWith({
        messageId: 'm1',
        offsetPx: 0,
        followTail: true,
      }),
    )
    expect(onUserScrollTakeover).not.toHaveBeenCalled()
  })

  it('#1718 F1 跟尾滚底后用户真实上滚仍触发接管', async () => {
    const onUserScrollTakeover = vi.fn()
    const onConsumeFollowTailNotice = vi.fn(() => true)
    const notice = {
      seq: 9,
      projectId: PROJECT_ID,
      identityKey: 'u1:proj',
      sessionId: 'sess-2',
      sessionKey: 'global|proj',
      generation: 3,
      controller: {} as never,
      editorController: null,
      takeoverSeq: 0,
    } as unknown as TargetFollowTailNotice
    const baseProps = {
      onConsumeFollowTailNotice,
      followTailNotice: notice,
      viewGeneration: 3,
      onUserScrollTakeover,
      turns: [turn({ id: 't1', role: 'assistant', content: '回答', serverMessageId: 'm1' })],
      anchor: null,
    }
    const view = render(<Harness {...baseProps} surfaceActive={false} />)
    const chatScroll = screen.getByTestId('chat-messages')
    Object.defineProperty(chatScroll, 'scrollHeight', { value: 900, configurable: true })
    Object.defineProperty(chatScroll, 'clientHeight', { value: 300, configurable: true })
    let scrollTopValue = 0
    Object.defineProperty(chatScroll, 'scrollTop', {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        scrollTopValue = Math.max(0, Math.min(value, 900 - 300))
      },
    })
    view.rerender(<Harness {...baseProps} surfaceActive />)
    await waitFor(() => expect(onConsumeFollowTailNotice).toHaveBeenCalledTimes(1))
    expect(scrollTopValue).toBe(600)
    fireEvent.scroll(chatScroll)
    expect(onUserScrollTakeover).not.toHaveBeenCalled()

    // 真实用户上滚：scrollTop 离开程序化期望位置 → 触发接管。
    scrollTopValue = 180
    fireEvent.scroll(chatScroll)
    expect(onUserScrollTakeover).toHaveBeenCalledTimes(1)
  })
})

// ── PR-5b（§4.2-4/§6.7/§6.9/§7.3/§9.6）：会话头部、解释 UI 与 Coverage 隔离 ──

import type { ConversationController } from '@/lib/research/session-runtime'
import type { ConversationTurn } from '@/lib/research/conversation-machine'
import { messageRowToTurn } from '@/lib/hooks/use-research-chat'
import type {
  ResearchChatSessionMeta,
  ResearchSubmissionLookupSnapshot,
} from '@/lib/hooks/use-research-chat'

describe('ResearchChatPanel PR-5b：会话接线与解释 UI', () => {
  const REF: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-1',
    sourceId: null,
  }

  function conversationStub(
    turn: ConversationTurn | null = null,
    history: ConversationTurn[] = [],
  ): ConversationController {
    return {
      getSnapshot: () => ({
        version: 1,
        sessionKey: 'global:p1:sess-1',
        authGeneration: 1,
        turn,
        history,
        detailMessages: [],
        detailCursor: null,
      }),
      subscribe: () => () => {},
      load: vi.fn(async () => ({ status: 'ok' })),
      lookupSubmission: vi.fn(async () => ({ status: 'ok' })),
      refreshStatus: vi.fn(async () => ({ status: 'ok' })),
    } as unknown as ConversationController
  }

  function renderSessionPanel({
    sessionMeta = null,
    submissionLookup = null,
    sessionCards,
    turns = [],
    markerWriteFailed = false,
    onSendCoverage = vi.fn(async () => ACCEPTED_OUTCOME),
    conversation = conversationStub(),
    onRetryWithPurpose,
    submissionStatusPlacement,
    wrapPanel,
    draftText = '',
    onSendSession = vi.fn(async () => true),
    onConsumeFollowTailNotice,
    onAdjustScope,
    onNewSession,
  }: {
    sessionMeta?: ResearchChatSessionMeta | null
    submissionLookup?: ResearchSubmissionLookupSnapshot | null
    sessionCards?: readonly ResearchGlobalChatCard[]
    turns?: ResearchChatTurn[]
    markerWriteFailed?: boolean
    onSendCoverage?: (q: string, snapshot: ResearchScopeSnapshot) => Promise<CoverageSubmitOutcome>
    conversation?: ConversationController
    onRetryWithPurpose?: (query: string) => Promise<boolean>
    draftText?: string
    onSendSession?: (query: string, selection: ResearchChatSelection) => Promise<boolean>
    onConsumeFollowTailNotice?: (notice: TargetFollowTailNotice | null) => boolean
    onAdjustScope?: () => void
    onNewSession?: () => void
    /** #1234（R-14）：提交状态卡位置（目标壳传 scrolled）。 */
    submissionStatusPlacement?: 'pinned' | 'scrolled'
    /** 可选的 React 包装（如 Profiler），用于断言每次 commit 的 DOM 状态。 */
    wrapPanel?: (node: React.ReactNode) => React.ReactNode
  }) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    return render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            {(wrapPanel ?? ((node: React.ReactNode) => node))(
              <ResearchChatPanel
              turns={turns}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={onSendCoverage}
              coverageEnabled
              editorSnapshot={{
                ...createEditorState({ ref: REF, writerId: 'w-1', transportAvailable: true }),
                phase: 'ready',
                loading: false,
                draftText,
                dirty: draftText.length > 0,
                baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: null },
              }}
              conversation={conversation}
              sessionRef={REF}
              sessionMeta={sessionMeta}
              submissionLookup={submissionLookup}
              sessionCards={sessionCards}
              markerWriteFailed={markerWriteFailed}
              onRetryWithPurpose={onRetryWithPurpose}
              onSendSession={onSendSession}
              onConsumeFollowTailNotice={onConsumeFollowTailNotice}
              scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
              scopeNotes={[]}
              onChangeScope={vi.fn()}
              onDraftChange={vi.fn()}
              onRetrySave={vi.fn()}
              onAdjustScope={onAdjustScope}
              onNewSession={onNewSession}
              submissionStatusPlacement={submissionStatusPlacement}
              />
            )}
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
  }

  beforeEach(() => {
    localStorage.clear()
    seedScope({ mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null })
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('#1718 R21/R22 宿主跟尾消费接线：发送成功 Promise 不直接滚底；旧调用无消费回调时保留原行为', async () => {
    let resolveSend: ((value: boolean) => void) | null = null
    const onSendSession = vi.fn(
      () => new Promise<boolean>((resolve) => { resolveSend = resolve }),
    )
    const onConsumeFollowTailNotice = vi.fn(() => true)
    renderSessionPanel({ draftText: '问题', onSendSession, onConsumeFollowTailNotice })
    const scroll = screen.getByTestId('chat-messages')
    Object.defineProperty(scroll, 'scrollHeight', { value: 900, configurable: true })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSendSession).toHaveBeenCalledTimes(1))
    await act(async () => {
      resolveSend?.(true)
      await Promise.resolve()
    })
    // 宿主接线：只等校验后的 followTailNotice 消费，不按 Promise 直接滚底。
    expect(scroll.scrollTop).toBe(0)
    expect(onConsumeFollowTailNotice).not.toHaveBeenCalled()
    cleanup()
    // 旧调用（无 onConsumeFollowTailNotice）保持既有 Promise 后滚底行为。
    renderSessionPanel({ draftText: '旧调用', onSendSession: vi.fn(async () => true) })
    const legacyScroll = screen.getByTestId('chat-messages')
    Object.defineProperty(legacyScroll, 'scrollHeight', { value: 900, configurable: true })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(legacyScroll.scrollTop).toBe(900))
  })

  it('§4.2-4：detail 同响应到达即渲染真实标题，整段渲染 never 出现占位/加载态', async () => {
    // Lead 核对（Codex 复核 P2）：用 React.Profiler 在**每次 commit** 后检查
    // DOM，而不是 MutationObserver 收集时的节点（节点属性后续被改会假绿）。
    const placeholderCommits: string[] = []
    renderSessionPanel({
      sessionMeta: { title: '真实会话标题', recordVisibility: 'visible' },
      wrapPanel: (node) => (
        <Profiler
          id="header-commit"
          onRender={() => {
            if (document.querySelector('[data-testid="chat-session-title-loading"]')) {
              placeholderCommits.push('loading')
            }
            if (document.querySelector('[data-testid="chat-session-title-unknown"]')) {
              placeholderCommits.push('unknown')
            }
          }}
        >
          {node}
        </Profiler>
      ),
    })
    await act(async () => {})
    expect(placeholderCommits).toEqual([])
    expect(screen.getByTestId('chat-session-title')).toHaveTextContent('真实会话标题')
    expect(screen.queryByTestId('chat-session-title-loading')).not.toBeInTheDocument()
    expect(screen.queryByText('research.session.visibility.restricted')).not.toBeInTheDocument()
  })

  it('§4.2-4/§4.6：restricted 会话只显示固定占位，标题不进入 DOM', () => {
    renderSessionPanel({
      sessionMeta: { title: '绝密标题', recordVisibility: 'restricted' },
    })
    expect(screen.getByTestId('chat-session-restricted')).toBeInTheDocument()
    expect(screen.queryByText('绝密标题')).not.toBeInTheDocument()
    expect(screen.queryByTestId('chat-session-title')).not.toBeInTheDocument()
  })

  it('§6.9：受限消息不渲染正文气泡，只显示固定受限卡片', () => {
    renderSessionPanel({
      turns: [turn({ role: 'assistant', content: '受限正文', recordVisibility: 'restricted' })],
    })
    expect(screen.getByTestId('chat-restricted-message')).toBeInTheDocument()
    expect(screen.queryByText('受限正文')).not.toBeInTheDocument()
  })

  it('§7.3：assistant 消息的 context_report 渲染为上下文说明', () => {
    renderSessionPanel({
      turns: [
        turn({
          content: '回答',
          contextReport: {
            status: 'trimmed',
            history: { availableTurns: 10, includedTurns: 4, omittedTurns: 6 },
            evidence: { includedChunks: 3, omittedChunks: 2 },
            reasonCodes: ['history_window'],
          } as never,
        }),
      ],
    })
    const report = screen.getByTestId('research-context-report')
    expect(report).toHaveAttribute('data-status', 'trimmed')
  })

  it('#1731 R1-LOW：failed-card 同 generation 查回时携带冻结档位/范围', () => {
    const report = {
      version: 2,
      status: 'blocked',
      history: { availableTurns: 1, includedTurns: 1, omittedTurns: 0 },
      evidence: { includedChunks: 1, omittedChunks: 0 },
      inputBudget: 4000,
      serializedInputTokens: 800,
      estimatorVersion: 'est-1',
      reasonCodes: [],
      requiredContextMissing: false,
      measurementScope: 'final_reasoning_call',
      budget: null,
      usage: null,
      verifiedRoute: null,
    }
    renderSessionPanel({
      sessionCards: [
        {
          generation_id: 'gen_fail',
          job_id: null,
          status: 'failed',
          failure_code: 'internal',
          context_report: report,
        },
      ],
      submissionLookup: {
        token: 'tok_1',
        acceptance: 'terminal',
        generationId: 'gen_fail',
        generationState: 'failed',
        submittedDraftText: '问题',
        contextReport: report as never,
        lookupFailed: false,
        contextLevel: 'workspace',
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
      },
    })
    const card = screen.getByTestId('chat-generation-card')
    const level = within(card).getByTestId('ctx-context-level')
    expect(level).toHaveTextContent('research.target.secondary.levelWorkspace')
    expect(level).not.toHaveTextContent('research.target.composer.contextLevel.focused')
    expect(level).not.toHaveTextContent('research.capacity.unknownValue')
    const scope = within(card).getByTestId('ctx-retrieval-scope')
    expect(scope).toHaveTextContent('research.capacity.retrievalScopeValue')
    expect(scope).not.toHaveTextContent('research.capacity.unknownValue')
  })

  it('#1731 R1-LOW：failed-card 不借用其它 generation 的档位/范围', () => {
    const report = {
      version: 2,
      status: 'blocked',
      history: { availableTurns: 1, includedTurns: 1, omittedTurns: 0 },
      evidence: { includedChunks: 1, omittedChunks: 0 },
      inputBudget: 4000,
      serializedInputTokens: 800,
      estimatorVersion: 'est-1',
      reasonCodes: [],
      requiredContextMissing: false,
      measurementScope: 'final_reasoning_call',
      budget: null,
      usage: null,
      verifiedRoute: null,
    }
    renderSessionPanel({
      sessionCards: [
        {
          generation_id: 'gen_card',
          job_id: null,
          status: 'failed',
          failure_code: 'internal',
          context_report: report,
        },
      ],
      submissionLookup: {
        token: 'tok_2',
        acceptance: 'terminal',
        generationId: 'gen_other',
        generationState: 'failed',
        submittedDraftText: '问题',
        contextReport: report as never,
        lookupFailed: false,
        contextLevel: 'workspace',
        scopeSnapshot: { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
      },
    })
    const card = screen.getByTestId('chat-generation-card')
    expect(within(card).getByTestId('ctx-context-level')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(within(card).getByTestId('ctx-retrieval-scope')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  describe('#1731 3b/U1：v2 context_report 实时状态卡呈现', () => {
    const V2_REPORT = {
      version: 2,
      status: 'complete',
      history: { availableTurns: 2, includedTurns: 2, omittedTurns: 0 },
      evidence: { includedChunks: 4, omittedChunks: 0 },
      inputBudget: 32000,
      serializedInputTokens: 9000,
      estimatorVersion: 'est-1',
      reasonCodes: [],
      requiredContextMissing: false,
      measurementScope: 'final_reasoning_call',
      budget: {
        budgetVersion: 'b1',
        effectiveWindowTokens: 32000,
        declaredMaxCompletionTokens: 4096,
        interactiveInputCap: 0,
        outputTargetTokens: 2048,
        effectiveOutputTokens: 2048,
        requiredInputEstimate: 1200,
        frozenHistoryTokens: 300,
        evidenceBudget: 5000,
        effectiveInputCapStaticReference: null,
      },
      usage: {
        observedModelCalls: 2,
        measuredInputTokens: 9000,
        measuredOutputTokens: 700,
        estimated: false,
      },
      verifiedRoute: {
        routeId: 'route_1',
        configRevision: 'rev_1',
        configFingerprint: 'a'.repeat(64),
        verifiedWindowTokens: 31000,
        boundModelRevision: 'm_rev_1',
        boundProviderRevision: 'p_rev_1',
        tokenizerProfile: 'tok_1',
        estimateRule: 'est_rule_1',
        verifiedAt: '2026-12-01T00:00:00Z',
        evidenceRef: 'ev_1',
      },
    } as never

    function liveTerminalTurn(contextReport: unknown) {
      return {
        identity: {
          authGeneration: 1,
          sessionKey: 'global:p1:sess-1',
          sessionId: 'sess-1',
          turnId: 'turn-live',
          draftToken: 'draft_new',
          attempt: 1,
          detached: false,
          terminal: 'done',
          generationId: 'gen_new',
          observedRevision: null,
        },
        state: 'terminal',
        sse: {
          answer: '回答',
          thinking: '',
          citations: [],
          usage: null,
          resolvedMode: null,
          terminal: 'done',
          errorCode: null,
          errorMessage: null,
          contextReport,
          contextCoverage: null,
        },
        query: '问题',
        operationId: 'op-1',
        accepted: null,
        errorCode: null,
        errorMessage: null,
        gapDetected: false,
        lookup: null,
        clearPending: false,
        incomplete: false,
        external: false,
      } as unknown as ConversationTurn
    }

    it('实时终态 SSE 携带 v2 报告时，状态卡直接显示预算/窗口/用量/验证路由（不落 Unknown）', () => {
      renderSessionPanel({
        conversation: conversationStub(liveTerminalTurn(V2_REPORT)),
      })
      const status = screen.getByTestId('research-submission-status')
      expect(status).toHaveAttribute('data-kind', 'terminal')
      const report = within(status).getByTestId('research-context-report')
      expect(report).toHaveAttribute('data-version', '2')
      expect(report).toHaveAttribute('data-status', 'complete')
      expect(within(status).getByTestId('ctx-window')).toHaveTextContent('32000')
      expect(within(status).getByTestId('ctx-window')).toHaveTextContent('31000')
      expect(within(status).getByTestId('ctx-usage')).toHaveTextContent('9000')
      expect(within(status).getByTestId('ctx-usage')).toHaveTextContent('700')
      expect(within(status).getByTestId('ctx-verified-route')).toHaveTextContent('route_1')
      expect(within(status).getByTestId('ctx-verified-route')).toHaveTextContent(
        '2026-12-01T00:00:00Z',
      )
    })

    it('#1731 F1：实时终态无 SSE 报告且查回 generation 不匹配时不渲染伪 Unknown 报告', () => {
      renderSessionPanel({
        conversation: conversationStub(liveTerminalTurn(null)),
        submissionLookup: {
          token: 'draft_new',
          acceptance: 'terminal',
          generationId: 'gen_other',
          generationState: 'completed',
          submittedDraftText: '问题',
          contextReport: V2_REPORT,
          lookupFailed: false,
        },
      })
      const status = screen.getByTestId('research-submission-status')
      expect(status).toHaveAttribute('data-kind', 'terminal')
      expect(within(status).queryByTestId('research-context-report')).toBeNull()
      expect(within(status).queryByTestId('ctx-window')).toBeNull()
    })

    it('#1731 F3：409 submission_intent_conflict 终态不伪造 completed，显示可读冲突文案与恢复 CTA', () => {
      const onAdjustScope = vi.fn()
      const onNewSession = vi.fn()
      const baseTerminal = liveTerminalTurn(null)
      const conflictTurn = {
        ...baseTerminal,
        identity: {
          ...baseTerminal.identity,
          terminal: 'error',
          generationId: null,
        },
        state: 'terminal',
        sse: {
          ...baseTerminal.sse,
          terminal: 'error',
          errorCode: 'submission_intent_conflict',
          errorMessage: 'draft token consumed by another request',
        },
        errorCode: 'submission_intent_conflict',
        errorMessage: 'draft token consumed by another request',
      } as unknown as ConversationTurn
      renderSessionPanel({
        conversation: conversationStub(conflictTurn),
        onAdjustScope,
        onNewSession,
      })
      const status = screen.getByTestId('research-submission-status')
      expect(status).toHaveAttribute('data-kind', 'terminal')
      expect(within(status).getByTestId('submission-failure')).toHaveTextContent(
        'research.errors.submissionIntentConflict',
      )
      expect(within(status).queryByText('research.submission.terminalCompleted')).toBeNull()
      expect(within(status).queryByTestId('research-context-report')).toBeNull()
      // #1731 F3 残余：409 拒绝轮无 contextReport，消息流中也不得渲染 inline Unknown 伪报告
      expect(screen.queryAllByTestId('research-context-report')).toHaveLength(0)
      expect(screen.queryByText('research.capacity.status.unknown')).toBeNull()
      expect(
        within(status).queryByRole('button', { name: 'research.submission.manualRetry' }),
      ).toBeNull()
      fireEvent.click(within(status).getByTestId('submission-adjust-scope'))
      fireEvent.click(within(status).getByTestId('submission-new-session'))
      expect(onAdjustScope).toHaveBeenCalledTimes(1)
      expect(onNewSession).toHaveBeenCalledTimes(1)
      const liveError = screen.getByTestId('chat-error')
      expect(liveError).toHaveTextContent('research.errors.submissionIntentConflict')
      expect(liveError).not.toHaveTextContent('completed')
    })

    it('#1731 F3 残余：失败 turn 无 contextReport 时不在消息流渲染 inline Unknown 报告', () => {
      const baseTerminal = liveTerminalTurn(null)
      const failedTurn = {
        ...baseTerminal,
        identity: {
          ...baseTerminal.identity,
          terminal: 'error',
          generationId: null,
        },
        state: 'terminal',
        sse: {
          ...baseTerminal.sse,
          terminal: 'error',
          errorCode: 'context_limit_exceeded',
          errorMessage: 'context exceeds model limit',
        },
        errorCode: 'context_limit_exceeded',
        errorMessage: 'context exceeds model limit',
      } as unknown as ConversationTurn
      renderSessionPanel({ conversation: conversationStub(failedTurn) })
      expect(screen.getByTestId('chat-error')).toHaveTextContent(
        'research.errors.contextLimitExceeded',
      )
      expect(screen.queryAllByTestId('research-context-report')).toHaveLength(0)
      expect(screen.queryByText('research.capacity.status.unknown')).toBeNull()
    })

    it('#1731 F3 残余：失败 turn 带真实 contextReport 时仍渲染 inline 报告（非 Unknown 占位）', () => {
      const baseTerminal = liveTerminalTurn(V2_REPORT)
      const failedTurn = {
        ...baseTerminal,
        identity: {
          ...baseTerminal.identity,
          terminal: 'error',
          generationId: null,
        },
        state: 'terminal',
        sse: {
          ...baseTerminal.sse,
          terminal: 'error',
          errorCode: 'context_limit_exceeded',
        },
        errorCode: 'context_limit_exceeded',
      } as unknown as ConversationTurn
      renderSessionPanel({ conversation: conversationStub(failedTurn) })
      const reports = screen.getAllByTestId('research-context-report')
      expect(reports.length).toBeGreaterThan(0)
      for (const report of reports) {
        expect(report).toHaveAttribute('data-version', '2')
        expect(report).not.toHaveAttribute('data-status', 'unknown')
      }
      expect(screen.queryByText('research.capacity.status.unknown')).toBeNull()
    })

    it('#1731 F1：failed generation card 无 context_report 时不渲染报告，失败码可读并给恢复 CTA', () => {
      const onAdjustScope = vi.fn()
      const onNewSession = vi.fn()
      renderSessionPanel({
        sessionCards: [
          {
            generation_id: 'gen_ctx_fail',
            job_id: null,
            status: 'failed',
            failure_code: 'context_limit_exceeded',
            context_report: null,
            context_level: 'document',
            model_id: 'deepseek-v4.1-flash-hz',
          },
        ],
        onAdjustScope,
        onNewSession,
      })
      const card = screen.getByTestId('chat-generation-card')
      expect(card).toHaveAttribute('data-status', 'failed')
      expect(within(card).getByTestId('chat-generation-failure-code')).toHaveTextContent(
        'research.errors.contextLimitExceeded',
      )
      expect(within(card).getByTestId('chat-generation-raw-code')).toHaveTextContent(
        'context_limit_exceeded',
      )
      expect(within(card).queryByTestId('research-context-report')).toBeNull()
      fireEvent.click(within(card).getByTestId('chat-generation-adjust-scope'))
      fireEvent.click(within(card).getByTestId('chat-generation-new-session'))
      expect(onAdjustScope).toHaveBeenCalledTimes(1)
      expect(onNewSession).toHaveBeenCalledTimes(1)
    })

    it('实时终态无 SSE 报告但查回 generation 匹配时回退展示查回 v2 报告', () => {
      renderSessionPanel({
        conversation: conversationStub(liveTerminalTurn(null)),
        submissionLookup: {
          token: 'draft_new',
          acceptance: 'terminal',
          generationId: 'gen_new',
          generationState: 'completed',
          submittedDraftText: '问题',
          contextReport: V2_REPORT,
          lookupFailed: false,
        },
      })
      const status = screen.getByTestId('research-submission-status')
      const report = within(status).getByTestId('research-context-report')
      expect(report).toHaveAttribute('data-version', '2')
      expect(within(status).getByTestId('ctx-window')).toHaveTextContent('31000')
    })

    it('#1731：实时轮冻结的档位/范围投影到状态卡（Context level/Retrieval scope/Frozen notes 不为 Unknown）', () => {
      renderSessionPanel({
        conversation: conversationStub({
          ...liveTerminalTurn(V2_REPORT),
          scopeSnapshot: {
            mode: 'selected',
            sourceIds: ['doc_a', 'doc_b'],
            noteIds: ['note_1'],
            singleSourceId: null,
          },
          contextLevel: 'document',
        } as unknown as ConversationTurn),
      })
      const status = screen.getByTestId('research-submission-status')
      expect(within(status).getByTestId('ctx-context-level')).toHaveTextContent(
        'research.target.composer.contextLevel.document',
      )
      expect(within(status).getByTestId('ctx-context-level')).not.toHaveTextContent(
        'research.capacity.unknownValue',
      )
      expect(within(status).getByTestId('ctx-retrieval-scope')).toHaveTextContent(
        'research.capacity.retrievalScopeValue',
      )
      expect(within(status).getByTestId('ctx-retrieval-scope')).not.toHaveTextContent(
        'research.capacity.unknownValue',
      )
      expect(within(status).getByTestId('ctx-note-freeze')).toHaveTextContent(
        'research.capacity.noteFreezeValue',
      )
      expect(within(status).getByTestId('ctx-note-freeze')).not.toHaveTextContent(
        'research.capacity.unknownValue',
      )
    })

    it('#1731：live 轮缺省时状态卡用 submissionLookup 的档位/范围兜底（刷新后恢复）', () => {
      renderSessionPanel({
        conversation: conversationStub(liveTerminalTurn(null)),
        submissionLookup: {
          token: 'draft_new',
          acceptance: 'terminal',
          generationId: 'gen_new',
          generationState: 'completed',
          submittedDraftText: '问题',
          contextReport: V2_REPORT,
          lookupFailed: false,
          contextLevel: 'focused',
          scopeSnapshot: {
            mode: 'single',
            sourceIds: [],
            noteIds: ['note_1'],
            singleSourceId: 'doc_a',
          },
        },
      })
      const status = screen.getByTestId('research-submission-status')
      expect(within(status).getByTestId('ctx-context-level')).toHaveTextContent(
        'research.target.composer.contextLevel.focused',
      )
      expect(within(status).getByTestId('ctx-retrieval-scope')).toHaveTextContent(
        'research.capacity.retrievalScopeValue',
      )
      expect(within(status).getByTestId('ctx-note-freeze')).toHaveTextContent(
        'research.capacity.noteFreezeValue',
      )
    })

    it('#1731：live 与 lookup 都缺档位/范围时状态卡三项保持 Unknown（旧后端兼容）', () => {
      renderSessionPanel({
        conversation: conversationStub(liveTerminalTurn(null)),
        submissionLookup: {
          token: 'draft_new',
          acceptance: 'terminal',
          generationId: 'gen_new',
          generationState: 'completed',
          submittedDraftText: '问题',
          contextReport: V2_REPORT,
          lookupFailed: false,
        },
      })
      const status = screen.getByTestId('research-submission-status')
      expect(within(status).getByTestId('ctx-context-level')).toHaveTextContent(
        'research.capacity.unknownValue',
      )
      expect(within(status).getByTestId('ctx-retrieval-scope')).toHaveTextContent(
        'research.capacity.unknownValue',
      )
      expect(within(status).getByTestId('ctx-note-freeze')).toHaveTextContent(
        'research.capacity.unknownValue',
      )
    })
  })

  it('§6.7：查回 accepted 时显示提交状态卡', () => {
    renderSessionPanel({
      submissionLookup: {
        token: 'draft_1',
        acceptance: 'accepted',
        generationId: 'gen_1',
        generationState: 'running',
        submittedDraftText: null,
        contextReport: null,
        lookupFailed: false,
      },
    })
    expect(screen.getByTestId('research-submission-status')).toHaveAttribute(
      'data-kind',
      'accepted',
    )
    // #1234（R-14）：默认（旧壳）仍固定在消息区上方，不进入消息滚动内容。
    const messages = screen.getByTestId('chat-messages')
    expect(messages.contains(screen.getByTestId('research-submission-status'))).toBe(false)
    expect(screen.getByTestId('chat-submission-status-band')).toHaveClass('shrink-0')
  })

  it('#1234（R-14）：submissionStatusPlacement=scrolled 时状态卡随消息滚动（目标壳）', () => {
    renderSessionPanel({
      submissionStatusPlacement: 'scrolled',
      submissionLookup: {
        token: 'draft_1',
        acceptance: 'accepted',
        generationId: 'gen_1',
        generationState: 'running',
        submittedDraftText: '已提交草稿',
        contextReport: null,
        lookupFailed: false,
      },
    })
    const messages = screen.getByTestId('chat-messages')
    const status = screen.getByTestId('research-submission-status')
    // 状态卡在消息滚动容器内：不再作为 shrink-0 固定带占用消息区高度。
    expect(messages.contains(status)).toBe(true)
    expect(screen.getByTestId('chat-submission-status-band')).toHaveClass('pt-1')
    expect(screen.getByTestId('chat-submission-status-band')).not.toHaveClass('shrink-0')
  })

  it('§9.6 Q1/Q2：202 返回时若输入已变为 Q2，不得清空 Q2', async () => {
    let resolveSend: (outcome: CoverageSubmitOutcome) => void = () => {}
    const onSendCoverage = vi.fn(
      () => new Promise<CoverageSubmitOutcome>((resolve) => { resolveSend = resolve }),
    )
    renderSessionPanel({ onSendCoverage })
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '问题 Q1' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(onSendCoverage).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '问题 Q2' } })
    await act(async () => { resolveSend(ACCEPTED_OUTCOME) })
    expect(screen.getByTestId('chat-input')).toHaveValue('问题 Q2')
  })

  it('§9.6：consent 取消（not_dispatched）零副作用，保留输入且不显示受理/错误', async () => {
    renderSessionPanel({ onSendCoverage: vi.fn(async () => ({ status: 'not_dispatched' as const })) })
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '覆盖问题' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    // 等 promise 结算与状态刷新：not_dispatched 绝不触发清稿
    await act(async () => {})
    expect(screen.getByTestId('chat-input')).toHaveValue('覆盖问题')
    expect(screen.queryByTestId('coverage-accepted')).not.toBeInTheDocument()
    expect(screen.queryByTestId('coverage-submit-error')).not.toBeInTheDocument()
  })

  it('§9.6：202 已受理但 Jobs 登记失败 → 显示“任务登记待刷新”，不得伪装未受理', async () => {
    renderSessionPanel({
      onSendCoverage: vi.fn(async () => ({
        ...ACCEPTED_OUTCOME,
        registration: 'failed' as const,
      })),
    })
    fireEvent.click(screen.getByTestId('scope-all-selected-option'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '覆盖问题' } })
    fireEvent.click(screen.getByTestId('chat-send'))
    await waitFor(() => expect(screen.getByTestId('coverage-registration-pending')).toBeInTheDocument())
    expect(screen.getByTestId('coverage-registration-pending')).toHaveTextContent(
      'research.coverage.registrationPending',
    )
  })

  it('PR-5b（Codex P1-#6）：controller 归档到 history 的上一轮不会消失', () => {
    const archived = {
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
        turnId: 'turn-old',
        draftToken: 'draft_old',
        attempt: 1,
        detached: false,
        terminal: 'done',
      },
      state: 'terminal',
      sse: {
        answer: '上一轮回答',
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
      query: '上一轮问题',
      operationId: null,
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
    } as unknown as ConversationTurn
    renderSessionPanel({ conversation: conversationStub(null, [archived]) })
    expect(screen.getByText('上一轮问题')).toBeInTheDocument()
    expect(screen.getByText('上一轮回答')).toBeInTheDocument()
  })

  it('PR-5b（Lead 核对 P1-1 / F10）：冷启动 terminal 查回不得把 durable 完整答案去重成空 assistant', () => {
    const durableUser = turn({
      id: 'msg_u1',
      role: 'user',
      content: '冷启动问题',
      serverMessageId: 'msg_u1',
    })
    const durableAssistant = turn({
      id: 'msg_gen_1_assistant',
      role: 'assistant',
      content: '完整答案（来自 durable 行）',
      generationId: 'gen_1',
      serverMessageId: 'msg_gen_1_assistant',
      status: 'done',
    })
    const externalTerminal = {
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
        turnId: 'external-1',
        draftToken: 'draft_1',
        attempt: 1,
        detached: false,
        terminal: 'done',
        generationId: 'gen_1',
      },
      state: 'terminal',
      sse: {
        answer: '',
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
      query: '冷启动问题',
      operationId: null,
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: true,
      external: true,
    } as unknown as ConversationTurn
    renderSessionPanel({
      turns: [durableUser, durableAssistant],
      conversation: conversationStub(externalTerminal),
    })
    // durable user 行必须保留其 message_id（身份不丢）
    expect(document.querySelector('[data-message-id="msg_u1"]')).not.toBeNull()
    // 完整答案只渲染一次（不出现空 assistant / “暂无答案”占位）
    expect(screen.getAllByText('完整答案（来自 durable 行）')).toHaveLength(1)
    expect(screen.queryByText('research.chatNoAnswer')).not.toBeInTheDocument()
    expect(screen.getAllByText('冷启动问题')).toHaveLength(1)
    expect(screen.getByTestId('research-submission-status')).toHaveAttribute(
      'data-kind',
      'terminal',
    )
  })

  it('PR-5b（Lead 复核新增 P1）：generation 不一致时不得用同 query 旧答案兜底', () => {
    const durableUser = turn({
      id: 'msg_u_old',
      role: 'user',
      content: '重复问题',
      serverMessageId: 'msg_u_old',
    })
    const durableAssistant = turn({
      id: 'msg_old_assistant',
      role: 'assistant',
      content: '旧答案',
      generationId: 'gen_old',
      serverMessageId: 'msg_old_assistant',
    })
    const liveTurn = {
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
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
    } as unknown as ConversationTurn
    renderSessionPanel({
      turns: [durableUser, durableAssistant],
      conversation: conversationStub(liveTurn),
    })
    // 旧 user/assistant 必须保留 message_id 且相邻（旧问答配对不被破坏）
    const oldUserEl = document.querySelector('[data-message-id="msg_u_old"]')
    expect(oldUserEl).not.toBeNull()
    const oldAssistantEl = document.querySelector('[data-message-id="msg_old_assistant"]')
    expect(oldAssistantEl).toHaveTextContent('旧答案')
    expect(oldUserEl?.nextElementSibling).toBe(oldAssistantEl)
    expect(screen.getAllByText('旧答案')).toHaveLength(1)
    // 新 generation 的空 assistant 不插入空占位（新问题独立呈现）
    expect(screen.queryByText('research.chatNoAnswer')).not.toBeInTheDocument()
  })

  it('PR-5b（Codex 复核 P1）：热恢复时 durable 与 controller history 同轮不得重复', () => {
    const durableUser = turn({
      id: 'msg_u1',
      role: 'user',
      content: '第一轮问题',
      serverMessageId: 'msg_u1',
    })
    const durableAssistant = turn({
      id: 'msg_gen_1_assistant',
      role: 'assistant',
      content: '第一轮答案',
      generationId: 'gen_1',
      serverMessageId: 'msg_gen_1_assistant',
    })
    const roundOne = {
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
        turnId: 'turn-old',
        draftToken: 'draft_old',
        attempt: 1,
        detached: false,
        terminal: 'done',
        generationId: 'gen_1',
        observedRevision: null,
      },
      state: 'terminal',
      sse: {
        answer: '第一轮答案',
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
      query: '第一轮问题',
      operationId: null,
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
    } as unknown as ConversationTurn
    const liveTurn = {
      ...roundOne,
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
        turnId: 'turn-new',
        draftToken: 'draft_new',
        attempt: 1,
        detached: false,
        terminal: null,
        generationId: 'gen_2',
        observedRevision: null,
      },
      state: 'streaming',
      sse: { ...roundOne.sse, answer: '', terminal: null },
      query: '第二轮问题',
      operationId: 'op-2',
    } as unknown as ConversationTurn
    renderSessionPanel({
      turns: [durableUser, durableAssistant],
      conversation: {
        getSnapshot: () => ({
          version: 2,
          sessionKey: 'global:p1:sess-1',
          authGeneration: 1,
          turn: liveTurn,
          history: [roundOne],
          detailMessages: [],
          detailCursor: null,
        }),
        subscribe: () => () => {},
        load: vi.fn(async () => ({ status: 'ok' })),
        lookupSubmission: vi.fn(async () => ({ status: 'ok' })),
        refreshStatus: vi.fn(async () => ({ status: 'ok' })),
      } as unknown as ConversationController,
    })
    // durable 第一轮保留一次；controller 同 generation 轮被跳过
    expect(screen.getAllByText('第一轮问题')).toHaveLength(1)
    expect(screen.getAllByText('第一轮答案')).toHaveLength(1)
    // 第二轮独立呈现（空 assistant 不投影空占位）
    expect(screen.getAllByText('第二轮问题')).toHaveLength(1)
    expect(screen.queryByText('research.chatNoAnswer')).not.toBeInTheDocument()
  })

  it('PR-5b（Codex 复核覆盖缺口）：真实 mapper 的 msg_<gen> 身份也能驱动热恢复去重', () => {
    const generationId = 'gen_a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6'
    const durableUser = messageRowToTurn({
      message_id: 'msg_u_real',
      role: 'user',
      content: '第一轮问题',
    } as never)
    const durableAssistant = messageRowToTurn({
      message_id: `msg_${generationId}_assistant`,
      role: 'assistant',
      content: '第一轮答案',
    } as never)
    expect(durableUser?.serverMessageId).toBe('msg_u_real')
    expect(durableAssistant?.generationId).toBe(generationId)
    const historyTurn = {
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
        turnId: 'turn-real',
        draftToken: 'draft_real',
        attempt: 1,
        detached: false,
        terminal: 'done',
        generationId,
        observedRevision: null,
      },
      state: 'terminal',
      sse: {
        answer: '第一轮答案',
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
      query: '第一轮问题',
      operationId: null,
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
    } as unknown as ConversationTurn
    renderSessionPanel({
      turns: [durableUser!, durableAssistant!],
      conversation: conversationStub(null, [historyTurn]),
    })
    expect(screen.getAllByText('第一轮问题')).toHaveLength(1)
    expect(screen.getAllByText('第一轮答案')).toHaveLength(1)
    expect(document.querySelector('[data-message-id="msg_u_real"]')).not.toBeNull()
  })

  it('#1502 P6（复审修复）：刷新回填——assistant 行的执行事实回填到 durable user 徽标', () => {
    // 后端只给 assistant 行注入 context_execution；durable 回放逐行映射后
    // user 轮没有事实，渲染层必须从相邻 assistant 轮回填，而不是恒「未记录」。
    const wireFacts = {
      contract: 'context-execution-v1',
      current: {
        send: 'sent',
        reason: 'completed',
        model_calls: 1,
        usage: { input_tokens: 3, output_tokens: 2 },
      },
      task: {
        send: 'sent',
        reason: 'completed',
        model_calls: 1,
        usage: { input_tokens: 3, output_tokens: 2 },
      },
    }
    const durableUser = messageRowToTurn({
      message_id: 'msg_u_backfill',
      role: 'user',
      content: '回填问题',
    } as never)
    const durableAssistant = messageRowToTurn({
      message_id: `msg_${'b'.repeat(32)}_assistant`,
      role: 'assistant',
      content: '回填答案',
      context_execution: wireFacts,
    } as never)
    expect(durableUser?.contextExecution).toBeUndefined()
    expect(durableAssistant?.contextExecution).not.toBeNull()
    renderSessionPanel({
      turns: [durableUser!, durableAssistant!],
      conversation: conversationStub(null, []),
    })
    const badge = screen.getByTestId('chat-turn-execution')
    expect(badge.getAttribute('data-send')).toBe('sent')
    expect(badge.textContent).toContain('research.execution.send.sent')
    expect(badge.textContent).not.toContain('research.execution.sendUnknownValue')
    expect(badge.textContent).not.toContain('research.execution.reason.unrecorded')
  })
})
// PR-6（3E）：布局结构（§8.4）、切换后焦点（§8.2）、锚点不抢焦点（§8.3）。
describe('ResearchChatPanel · PR-6 布局与切换焦点（§8.2/§8.3/§8.4）', () => {
  const REF_A: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-pr6-a',
    sourceId: null,
  }
  const REF_B: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-pr6-b',
    sourceId: null,
  }
  const REF_C: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-pr6-c',
    sourceId: null,
  }
  const LONG_TITLE = 'A very long research conversation title that must not overflow the panel header'

  function conversationStub(): ConversationController {
    return {
      getSnapshot: () => ({
        version: 1,
        sessionKey: 'global:p1:sess-pr6',
        authGeneration: 1,
        turn: null,
        history: [],
        detailMessages: [],
        detailCursor: null,
      }),
      subscribe: () => () => {},
      load: vi.fn(async () => ({ status: 'ok' })),
      lookupSubmission: vi.fn(async () => ({ status: 'ok' })),
      refreshStatus: vi.fn(async () => ({ status: 'ok' })),
    } as unknown as ConversationController
  }

  function panelUi(
    ref: ResearchSessionRef,
    options: {
      turns?: ResearchChatTurn[]
      anchor?: WireChatAnchor | null
      editorPhase?: 'ready' | 'loading' | 'missing'
      /** 模拟父层尚未切到目标 session 的旧 editor 快照。 */
      editorRefOverride?: ResearchSessionRef
      surfaceActive?: boolean
    } = {},
  ) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    const editorPhase = options.editorPhase ?? 'ready'
    const editorSnapshot =
      editorPhase === 'missing'
        ? null
        : {
            ...createEditorState({
              ref: options.editorRefOverride ?? ref,
              writerId: 'writer-pr6',
              transportAvailable: true,
            }),
            phase: editorPhase,
            loading: editorPhase === 'loading',
            draftText: 'hello',
            baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: null },
            chatAnchor: options.anchor ?? null,
          }
    return (
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={options.turns ?? []}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={editorSnapshot}
              conversation={conversationStub()}
              sessionRef={ref}
              surfaceActive={options.surfaceActive ?? true}
              sessionMeta={{ title: LONG_TITLE, recordVisibility: 'visible' }}
              onSendSession={vi.fn(async () => true)}
              scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
              scopeNotes={[]}
              onChangeScope={vi.fn()}
              onDraftChange={vi.fn()}
              onRetrySave={vi.fn()}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>
    )
  }

  beforeEach(() => {
    localStorage.clear()
    seedScope({ mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null })
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('滚动容器 min-h-0 flex-1 overflow-y-auto；输入区 shrink-0（§8.4）', () => {
    render(panelUi(REF_A))
    const messages = screen.getByTestId('chat-messages')
    expect(messages.className).toContain('min-h-0')
    expect(messages.className).toContain('flex-1')
    expect(messages.className).toContain('overflow-y-auto')
    const composer = screen.getByTestId('research-draft-composer')
    expect(composer.className).toContain('shrink-0')
  })

  it('长标题 truncate 且保留可访问全称（title）', () => {
    render(panelUi(REF_A))
    const title = screen.getByTestId('chat-session-title')
    expect(title.className).toContain('truncate')
    expect(title).toHaveAttribute('title', LONG_TITLE)
  })

  it('切换会话：此前焦点在输入框时，加载完成后焦点回到输入框（§8.2）', () => {
    const view = render(panelUi(REF_A))
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement
    input.focus()
    expect(input).toHaveFocus()

    view.rerender(panelUi(REF_B))
    expect(screen.getByTestId('chat-input')).toHaveFocus()
  })

  it('切换会话：此前焦点不在输入框时焦点落到面板标题（§8.1，不抢输入框）', () => {
    const view = render(panelUi(REF_A))
    const send = screen.getByTestId('chat-send') as HTMLButtonElement
    send.focus()
    expect(send).toHaveFocus()

    view.rerender(panelUi(REF_B))
    expect(screen.getByTestId('chat-session-header')).toHaveFocus()
    expect(screen.getByTestId('chat-input')).not.toHaveFocus()
  })

  it('焦点从输入框移到面板外普通元素后切换：不抢回输入框（§8.2）', () => {
    const external = document.createElement('button')
    external.setAttribute('data-testid', 'outside-plain')
    document.body.appendChild(external)
    try {
      const view = render(panelUi(REF_A))
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement
      input.focus()
      expect(input).toHaveFocus()
      external.focus()
      expect(external).toHaveFocus()

      view.rerender(panelUi(REF_B))
      expect(screen.getByTestId('chat-session-header')).toHaveFocus()
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
    } finally {
      external.remove()
    }
  })

  it('ready→ready 切换（真实导航：焦点在触发按钮）也会回焦输入框（P1 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const view = render(panelUi(REF_A))
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement
      input.focus()
      // 用户从输入框直接打开历史抽屉（焦点到触发按钮，意图保留）。
      trigger.focus()
      expect(trigger).toHaveFocus()

      view.rerender(panelUi(REF_B, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('连续切换（B loading → C ready）沿用挂起回焦请求（P1 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const view = render(panelUi(REF_A))
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      view.rerender(panelUi(REF_B, { editorPhase: 'loading' }))
      expect(trigger).toHaveFocus()
      view.rerender(panelUi(REF_C, { editorPhase: 'loading' }))
      expect(trigger).toHaveFocus()

      view.rerender(panelUi(REF_C, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('挂起回焦期间焦点被外部元素接管后失效（P1-4 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    const external = document.createElement('button')
    external.setAttribute('data-testid', 'outside-plain')
    document.body.append(trigger, external)
    try {
      const view = render(panelUi(REF_A))
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      view.rerender(panelUi(REF_B, { editorPhase: 'loading' }))
      expect(trigger).toHaveFocus()
      // 挂起期间用户把焦点移到面板外普通元素：挂起请求必须失效。
      external.focus()
      trigger.focus()

      view.rerender(panelUi(REF_B, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
      expect(trigger).toHaveFocus()
    } finally {
      trigger.remove()
      external.remove()
    }
  })

  it('surface 隐藏时挂起回焦失效，重新显示不执行旧请求（P1 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const view = render(panelUi(REF_A))
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      view.rerender(panelUi(REF_B, { editorPhase: 'loading' }))
      // 隐藏期间（身份不变）挂起请求必须失效，重新显示后不得执行。
      view.rerender(panelUi(REF_B, { editorPhase: 'loading', surfaceActive: false }))
      view.rerender(panelUi(REF_B, { editorPhase: 'ready', surfaceActive: true }))
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
      expect(screen.getByTestId('chat-session-header')).not.toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('过期意图：输入框→入口→外部控件→入口→切换不回焦输入框（P1 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    const external = document.createElement('button')
    external.setAttribute('data-testid', 'outside-plain')
    document.body.append(trigger, external)
    try {
      const view = render(panelUi(REF_A))
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()
      external.focus()
      trigger.focus()

      view.rerender(panelUi(REF_B, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
      expect(screen.getByTestId('chat-session-header')).toHaveFocus()
    } finally {
      trigger.remove()
      external.remove()
    }
  })

  it('目标 editor 未就绪时不提前抢焦，就绪后才回焦输入框（§8.2）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const view = render(panelUi(REF_A))
      const input = screen.getByTestId('chat-input') as HTMLTextAreaElement
      input.focus()
      // 用户打开历史抽屉：焦点从输入框移到导航触发按钮（意图保留）。
      trigger.focus()
      expect(trigger).toHaveFocus()

      view.rerender(panelUi(REF_B, { editorPhase: 'loading' }))
      // editor 加载期间不得抢焦。
      expect(trigger).toHaveFocus()

      view.rerender(panelUi(REF_B, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('旧会话 editor 快照（身份不匹配）不回焦，目标快照就绪后才回焦（P2 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const view = render(panelUi(REF_A))
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      // 父层尚未切到 B：仍传 A 的 ready 快照 → 身份不匹配，不得回焦。
      view.rerender(panelUi(REF_B, { editorPhase: 'ready', editorRefOverride: REF_A }))
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
      expect(trigger).toHaveFocus()

      view.rerender(panelUi(REF_B, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('blur relatedTarget=null 清除挂起回焦（P2 回归）', () => {
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'session-switcher-trigger')
    document.body.appendChild(trigger)
    try {
      const view = render(panelUi(REF_A))
      ;(screen.getByTestId('chat-input') as HTMLTextAreaElement).focus()
      trigger.focus()

      view.rerender(panelUi(REF_B, { editorPhase: 'loading' }))
      expect(trigger).toHaveFocus()

      // 程序化把焦点放回输入框后失焦（窗口失焦/点击不可聚焦背景 →
      // relatedTarget=null），挂起请求应失效。
      act(() => {
        const input = screen.getByTestId('chat-input') as HTMLTextAreaElement
        input.focus()
        input.blur()
      })

      view.rerender(panelUi(REF_B, { editorPhase: 'ready' }))
      expect(screen.getByTestId('chat-input')).not.toHaveFocus()
    } finally {
      trigger.remove()
    }
  })

  it('锚点恢复只写 scrollTop，不抢焦点（§8.3）', () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    let chatScroll: HTMLElement | null = null
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset?.messageId === 'msg-pr6') {
        return { top: 100 - (chatScroll?.scrollTop ?? 0), height: 80 } as DOMRect
      }
      if (this.dataset?.testid === 'chat-messages') {
        return { top: 0, height: 400 } as DOMRect
      }
      return { top: 0, height: 0 } as DOMRect
    }
    try {
      const anchor: WireChatAnchor = { messageId: 'msg-pr6', offsetPx: 20, followTail: false }
      const view = render(panelUi(REF_A, { anchor }))
      chatScroll = screen.getByTestId('chat-messages')
      Object.defineProperty(chatScroll, 'clientHeight', { value: 400, configurable: true })
      Object.defineProperty(chatScroll, 'scrollHeight', { value: 2000, configurable: true })
      // 目标消息随历史加载出现 → 稳定 ID 集合变化触发一次恢复。
      view.rerender(
        panelUi(REF_A, {
          anchor,
          turns: [turn({ id: 't-pr6', role: 'assistant', serverMessageId: 'msg-pr6' })],
        }),
      )
      // 公式：0 + 100 - 20 = 80。
      expect(chatScroll.scrollTop).toBe(80)
      // 恢复只设置滚动位置：活动焦点仍在 body，未被 focus()/scrollIntoView() 抢走。
      expect(document.activeElement).toBe(document.body)
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })
})

// ── PR-10（#602 6b 真实接入 P0）：冷启动草稿查回只对“加载时的持久非空草稿” ──
//
// 根因：此前的查回 effect 以“草稿非空”为唯一条件。新建会话里用户新输入的
// 草稿也满足该条件 → `refreshMarkerLookups(newToken)` 对一个从未提交过的
// token 查回 → `not_observed` → 控制器产出一个 `external` turn → 随后首次
// 真实发送被 `replay_snapshot_unavailable` 阻断（点 Send 无 POST /chat）。
// 本组用例钉死：①新建空会话后用户输入不查回；②加载时已存在的持久非空
// 草稿仍查回一次（F10 不回退）；③结束后控制器无 not_observed turn。
import { createConversationController } from '@/lib/research/session-runtime'

describe('ResearchChatPanel PR-10：冷启动草稿查回守卫（新建会话不查回）', () => {
  const REF: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-pr10',
    sourceId: null,
  }

  /**
   * 真实 controller + 可控 transport：查回返回 `not_observed`（新 token 在服务端
   * 没有任何提交，这正是线上触发路径），并记录是否发生过查回。
   */
  function mountCase(options: {
    /** 首次挂载时的 editor 草稿（模拟“加载时已存在的持久草稿”）。 */
    initialDraftText?: string
    initialDraftToken?: string
    /** 面板是否提供 refreshMarkerLookups（sessionMode 才提供）。 */
    withLookup?: boolean
    /** W1 #1104：目标壳外部 composer 拥有的草稿不做冷启动查回。 */
    suppressColdStartLookup?: boolean
  } = {}) {
    const submissionCalls: string[] = []
    const controller = createConversationController({
      ref: REF,
      authGeneration: 1,
      transport: {
        openStream: () => ({ abort: () => {} }),
        getSubmission: (input) => {
          submissionCalls.push(input.token)
          // 冷启动查回：该 token 无提交记录 → not_observed（与后端一致）。
          return {
            session_ref: {
              domain: 'research',
              kind: 'global',
              project_id: PROJECT_ID,
              session_id: 'sess-pr10',
              source_id: null,
            },
            draft_token: input.token,
            idempotency_key: `s1_${'b'.repeat(64)}`,
            acceptance_state: 'not_observed',
            generation_id: null,
            generation_state: null,
            accepted_editor_revision: null,
            editor_intent_hash: null,
            submitted_draft_text: null,
            context_report: null,
          }
        },
        releaseHold: () => {},
      },
    })
    const refreshMarkerLookups = vi.fn(async (token?: string | null) => {
      const result = await controller.lookupSubmission(token ?? undefined)
      return result.status === 'ok' ? 1 : 0
    })
    const onSendSession = vi.fn(async () => true)

    function Case(): React.ReactElement {
      const [snapshot, setSnapshot] = useState<EditorSnapshot>(() => ({
        ...createEditorState({
          ref: REF,
          writerId: 'writer-pr10',
          transportAvailable: true,
          draftToken: options.initialDraftToken ?? 'draft_initial',
        }),
        phase: 'ready',
        loading: false,
        draftText: options.initialDraftText ?? '',
        baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: null },
      }))
      return (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}>
          <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
            <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
              <ResearchChatPanel
                turns={[]}
                isStreaming={false}
                onSend={vi.fn(async () => true)}
                onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
                editorSnapshot={snapshot}
                conversation={controller}
                sessionRef={REF}
                onSendSession={onSendSession}
                refreshMarkerLookups={options.withLookup === false ? undefined : refreshMarkerLookups}
                scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
                scopeNotes={[]}
                onChangeScope={vi.fn()}
                // 模拟真实接线：输入经 editor 生成新 token（文本变化即换 token）。
                onDraftChange={(text) => setSnapshot((prev) => ({
                  ...prev,
                  draftText: text,
                  draftToken: `${'draft_input'}_${text.length}`,
                  dirty: text.length > 0,
                }))}
                onRetrySave={vi.fn()}
                suppressColdStartLookup={options.suppressColdStartLookup === true}
              />
            </ResearchScopeProvider>
          </ResearchWorkspaceProvider>
        </QueryClientProvider>
      )
    }

    render(<Case />)
    return { controller, refreshMarkerLookups, submissionCalls, onSendSession }
  }

  /** 控制器当前是否有 not_observed turn（= 会把首次发送挡在 replay 校验上）。 */
  function hasNotObservedTurn(controller: ReturnType<typeof createConversationController>): boolean {
    const snapshot = controller.getSnapshot()
    const turns = [snapshot.turn, ...snapshot.history].filter(
      (entry): entry is NonNullable<typeof entry> => entry !== null,
    )
    return turns.some((entry) => entry.state === 'not_observed')
  }

  it('①新建空会话初次 ready 为空 → 用户输入 → 不调用 refreshMarkerLookups', async () => {
    const { refreshMarkerLookups } = mountCase()
    // 初始空稿：不查回。
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '新会话第一问' } })
    // 用户输入后即使换 token、草稿非空，也不得查回。
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue('新会话第一问'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
  })

  it('①-b 目标壳 suppressColdStartLookup：外部 composer 草稿不查回、无 blocking turn', async () => {
    const { controller, refreshMarkerLookups } = mountCase({
      initialDraftText: '持久草稿',
      initialDraftToken: 'draft_persisted',
      suppressColdStartLookup: true,
    })
    // 与 ② 同输入，但目标壳声明草稿由外部 composer 拥有 → 不触发冷启动查回。
    await act(async () => {
      await Promise.resolve()
    })
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
    expect(controller.getSnapshot().turn).toBeNull()
    expect(hasNotObservedTurn(controller)).toBe(false)
  })

  it('②加载时已存在的非空持久草稿 → 仍查回一次（F10 不回退）', async () => {
    const { refreshMarkerLookups } = mountCase({
      initialDraftText: '持久草稿',
      initialDraftToken: 'draft_persisted',
    })
    await waitFor(() => expect(refreshMarkerLookups).toHaveBeenCalledTimes(1))
    expect(refreshMarkerLookups).toHaveBeenCalledWith('draft_persisted')
  })

  it('③新建会话输入并挂载后：控制器无 not_observed turn（首次发送不会被 replay 校验阻断）', async () => {
    const { controller, submissionCalls } = mountCase()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '新会话第一问' } })
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue('新会话第一问'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(submissionCalls).toEqual([])
    expect(hasNotObservedTurn(controller)).toBe(false)
    expect(controller.getSnapshot().turn).toBeNull()
  })

  it('对照：持久草稿查回后控制器确有 not_observed turn（说明 ③ 的断言可证伪）', async () => {
    const { controller } = mountCase({
      initialDraftText: '持久草稿',
      initialDraftToken: 'draft_persisted',
    })
    await waitFor(() => expect(hasNotObservedTurn(controller)).toBe(true))
    // 该 turn 是 external（不绑定编辑器快照），与 §6.7 冷启动语义一致。
    expect(controller.getSnapshot().turn?.external).toBe(true)
  })

  it('无 refreshMarkerLookups（未接线查回）时不产生 turn', async () => {
    const { controller } = mountCase({
      initialDraftText: '持久草稿',
      initialDraftToken: 'draft_persisted',
      withLookup: false,
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(controller.getSnapshot().turn).toBeNull()
  })
})

// PR-10 补：恢复“他人本机草稿”按钮同样产出从未提交过的新 token，也必须
// 归入用户/宿主写入（否则同样会生成 not_observed external turn 并阻断发送）。
describe('ResearchChatPanel PR-10：恢复他人草稿不触发冷启动查回', () => {
  it('点击恢复草稿 → 新 token 的非空文本不查回，且控制器无 not_observed turn', async () => {
    const REF_RESTORE: ResearchSessionRef = {
      domain: 'research',
      kind: 'global',
      projectId: PROJECT_ID,
      sessionId: 'sess-pr10-restore',
      sourceId: null,
    }
    // 真实 controller：查回走 getSubmission 并返回 not_observed（新 token 无提交）。
    const submissionCalls: string[] = []
    const controller = createConversationController({
      ref: REF_RESTORE,
      authGeneration: 1,
      transport: {
        openStream: () => ({ abort: () => {} }),
        getSubmission: (input) => {
          submissionCalls.push(input.token)
          return {
            session_ref: {
              domain: 'research',
              kind: 'global',
              project_id: PROJECT_ID,
              session_id: 'sess-pr10-restore',
              source_id: null,
            },
            draft_token: input.token,
            idempotency_key: `s1_${'b'.repeat(64)}`,
            acceptance_state: 'not_observed',
            generation_id: null,
            generation_state: null,
            accepted_editor_revision: null,
            editor_intent_hash: null,
            submitted_draft_text: null,
            context_report: null,
          }
        },
        releaseHold: () => {},
      },
    })
    const refreshMarkerLookups = vi.fn(async (token?: string | null) => {
      const result = await controller.lookupSubmission(token ?? undefined)
      return result.status === 'ok' ? 1 : 0
    })
    const onRestoreDraft = vi.fn()

    function Case(): React.ReactElement {
      const [snapshot, setSnapshot] = useState<EditorSnapshot>(() => ({
        ...createEditorState({
          ref: REF_RESTORE,
          writerId: 'writer-pr10-restore',
          transportAvailable: true,
          draftToken: 'draft_initial',
        }),
        phase: 'ready',
        loading: false,
        draftText: '',
        baseScope: { mode: 'selected' as const, sourceIds: ['src_1'], singleSourceId: null },
        restoreCandidates: [
          {
            writerId: 'w-other',
            text: '他人草稿',
            savedAt: '2026-10-27T00:00:00.000Z',
            localVersion: 1,
            baseRevision: 0,
            dirty: true,
          },
        ],
      }))
      return (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}>
          <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
            <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
              <ResearchChatPanel
                turns={[]}
                isStreaming={false}
                onSend={vi.fn(async () => true)}
                onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
                editorSnapshot={snapshot}
                conversation={controller}
                sessionRef={REF_RESTORE}
                onSendSession={vi.fn(async () => true)}
                refreshMarkerLookups={refreshMarkerLookups}
                scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
                scopeNotes={[]}
                onChangeScope={vi.fn()}
                onDraftChange={vi.fn()}
                onRetrySave={vi.fn()}
                onRestoreDraft={(writerId) => {
                  onRestoreDraft(writerId)
                  // 模拟 editor.restoreDraft：非空文本 + 全新 token。
                  setSnapshot((prev) => ({
                    ...prev,
                    draftText: '他人草稿',
                    draftToken: 'draft_restored',
                    dirty: true,
                  }))
                }}
              />
            </ResearchScopeProvider>
          </ResearchWorkspaceProvider>
        </QueryClientProvider>
      )
    }

    render(<Case />)
    // 初始空稿：不查回。
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('research-draft-restore'))
    expect(onRestoreDraft).toHaveBeenCalledWith('w-other')
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue('他人草稿'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
    expect(submissionCalls).toEqual([])
    expect(controller.getSnapshot().turn).toBeNull()
  })
})

// PR-10 补（Codex MEDIUM）：会话切走再回来时，用户本机写过的草稿**不得**
// 因重新加载而被当成“持久草稿”查回——否则 P0 会以更窄路径复现
// （输入→等保存→切走→回来→点 Send 又被 replay 校验阻断）。
// 同时：切回来重新加载出的**另一段**持久草稿仍按 F10 查回一次。
describe('ResearchChatPanel PR-10：会话切走再回来', () => {
  const REF_A: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-pr10-a',
    sourceId: null,
  }
  const REF_B: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-pr10-b',
    sourceId: null,
  }

  function editorReady(
    ref: ResearchSessionRef,
    draftText: string,
    draftToken: string,
    phase: 'ready' | 'loading' = 'ready',
  ): EditorSnapshot {
    return {
      ...createEditorState({ ref, writerId: 'w-pr10', transportAvailable: true, draftToken }),
      phase,
      loading: phase === 'loading',
      draftText,
      baseScope: { mode: 'all' as const, sourceIds: [], singleSourceId: null },
    }
  }

  const refreshMarkerLookups = vi.fn(async () => 1)

  /** 最小 controller 替身：只为满足 `sessionWired`（此刻不产生任何 turn）。 */
  const idleConversation = {
    getSnapshot: () => ({
      version: 1,
      sessionKey: 'global:p1:sess-pr10',
      authGeneration: 1,
      turn: null,
      history: [],
      detailMessages: [],
      detailCursor: null,
    }),
    subscribe: () => () => {},
    load: vi.fn(async () => ({ status: 'ok' })),
    lookupSubmission: vi.fn(async () => ({ status: 'ok' })),
    refreshStatus: vi.fn(async () => ({ status: 'ok' })),
  } as unknown as ConversationController

  /**
   * 受控双会话外壳：`initial` 是每个会话首次加载出的快照；用户输入会写回该
   * 会话快照（模拟 editor 的 draft/text + 新 token），`reloadA` 用于模拟
   * “切回来重新加载”（先 loading 再 ready，换 token）。
   */
  function SwitchCase({
    initial,
  }: {
    initial: { a: EditorSnapshot; b: EditorSnapshot }
  }): React.ReactElement {
    const [active, setActive] = useState<'a' | 'b'>('a')
    const [snaps, setSnaps] = useState(initial)
    const ref = active === 'a' ? REF_A : REF_B
    return (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <button type="button" data-testid="goto-b" onClick={() => setActive('b')}>
              goto b
            </button>
            <button type="button" data-testid="goto-a" onClick={() => setActive('a')}>
              goto a
            </button>
            <button
              type="button"
              data-testid="reload-a"
              onClick={() =>
                setSnaps((prev) => ({
                  ...prev,
                  a: { ...prev.a, phase: 'loading', loading: true },
                }))
              }
            >
              reload a
            </button>
            <button
              type="button"
              data-testid="reload-a-done"
              onClick={() =>
                setSnaps((prev) => ({
                  ...prev,
                  // 重新加载完成：服务端持久草稿换了新 token。
                  a: {
                    ...prev.a,
                    phase: 'ready',
                    loading: false,
                    draftToken: `${prev.a.draftToken}_reloaded`,
                  },
                }))
              }
            >
              reload a done
            </button>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={snaps[active]}
              conversation={idleConversation}
              sessionRef={ref}
              onSendSession={vi.fn(async () => true)}
              refreshMarkerLookups={refreshMarkerLookups}
              scopeSources={[]}
              scopeNotes={[]}
              onChangeScope={vi.fn()}
              onDraftChange={(text) =>
                setSnaps((prev) => ({
                  ...prev,
                  [active]: {
                    ...prev[active],
                    draftText: text,
                    draftToken: `draft_${active}_typed_${text.length}`,
                    dirty: text.length > 0,
                  },
                }))
              }
              onRetrySave={vi.fn()}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>
    )
  }

  beforeEach(() => {
    localStorage.clear()
    refreshMarkerLookups.mockClear()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('A 输入过 → 切 B → 回 A（重新加载出同一段文本）→ 不查回', async () => {
    render(
      <SwitchCase
        initial={{
          a: editorReady(REF_A, '', 'draft_a_empty'),
          b: editorReady(REF_B, '', 'draft_b_empty'),
        }}
      />,
    )
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '我在 A 输入的问题' } })
    await waitFor(() => expect(screen.getByTestId('chat-input')).toHaveValue('我在 A 输入的问题'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
    // 切到 B，再回到 A：A 重新加载出同一段（用户写过的）文本。
    fireEvent.click(screen.getByTestId('goto-b'))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId('reload-a'))
    fireEvent.click(screen.getByTestId('goto-a'))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId('reload-a-done'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(refreshMarkerLookups).not.toHaveBeenCalled()
  })

  it('F10 不回退：A 首次加载即有持久草稿 → 查回一次；切走回来重新加载 → 仍可查回', async () => {
    render(
      <SwitchCase
        initial={{
          a: editorReady(REF_A, '持久草稿 A', 'draft_a_persisted'),
          b: editorReady(REF_B, '', 'draft_b_empty'),
        }}
      />,
    )
    await waitFor(() => expect(refreshMarkerLookups).toHaveBeenCalledTimes(1))
    expect(refreshMarkerLookups).toHaveBeenCalledWith('draft_a_persisted')
    // 切到 B，再回到 A：重新进入加载后再次 ready，换 token。
    fireEvent.click(screen.getByTestId('goto-b'))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId('reload-a'))
    fireEvent.click(screen.getByTestId('goto-a'))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId('reload-a-done'))
    await waitFor(() => expect(refreshMarkerLookups).toHaveBeenCalledTimes(2))
    expect(refreshMarkerLookups).toHaveBeenLastCalledWith('draft_a_persisted_reloaded')
  })

})

// ── PR-13（F-1）：not_accepted（idle + 稳定码）必须渲染错误卡，不得静默 ──

describe('ResearchChatPanel PR-13：not_accepted 类 503 不得静默', () => {
  const PR13_REF: ResearchSessionRef = {
    domain: 'research',
    kind: 'global',
    projectId: PROJECT_ID,
    sessionId: 'sess-1',
    sourceId: null,
  }
  /** machine 的 not_accepted 落形态：state='idle' + errorCode，sse 无终态。 */
  function notAcceptedTurn(code: string): ConversationTurn {
    return {
      identity: {
        authGeneration: 1,
        sessionKey: 'global:p1:sess-1',
        sessionId: 'sess-1',
        turnId: 'turn-na',
        draftToken: 'draft_na',
        attempt: 1,
        detached: false,
        terminal: null,
        generationId: null,
        observedRevision: null,
      },
      state: 'idle',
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
      query: '未受理的问题',
      operationId: 'op_na',
      accepted: null,
      errorCode: code,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
    } as unknown as ConversationTurn
  }

  function conversationWith(
    turn: ConversationTurn,
    history: ConversationTurn[] = [],
  ): ConversationController {
    return {
      getSnapshot: () => ({
        version: 2,
        sessionKey: 'global:p1:sess-1',
        authGeneration: 1,
        turn,
        history,
        detailMessages: [],
        detailCursor: null,
      }),
      subscribe: () => () => {},
      load: vi.fn(async () => ({ status: 'ok' })),
      lookupSubmission: vi.fn(async () => ({ status: 'ok' })),
      refreshStatus: vi.fn(async () => ({ status: 'ok' })),
    } as unknown as ConversationController
  }

  function renderNa(
    turn: ConversationTurn,
    extra?: {
      onRetryWithPurpose?: (query: string) => Promise<boolean>
      onRetryTurn?: (turn: ResearchChatTurn, retryText: string) => Promise<boolean>
      onSend?: (query: string, selection?: ResearchChatSelection) => Promise<boolean>
      history?: ConversationTurn[]
    },
  ) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
          <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
            <ResearchChatPanel
              turns={[]}
              isStreaming={false}
              onSend={extra?.onSend ?? vi.fn(async () => true)}
              onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
              editorSnapshot={{
                ...createEditorState({
                  ref: PR13_REF,
                  writerId: 'w-1',
                  transportAvailable: true,
                }),
                phase: 'ready',
                loading: false,
                draftText: '未受理的问题',
                dirty: true,
                baseScope: {
                  mode: 'selected' as const,
                  sourceIds: ['src_1'],
                  singleSourceId: null,
                },
              }}
              conversation={conversationWith(turn, extra?.history)}
              sessionRef={PR13_REF}
              onSendSession={vi.fn(async () => true)}
              onRetryWithPurpose={extra?.onRetryWithPurpose}
              onRetryTurn={extra?.onRetryTurn}
              scopeSources={[{ sourceId: 'src_1', title: 'Paper One' }]}
              scopeNotes={[]}
              onChangeScope={vi.fn()}
              onDraftChange={vi.fn()}
              onRetrySave={vi.fn()}
            />
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
  }

  const CODES = [
    'c05_contract_not_enabled',
    'c05_entry_not_ready',
    'editor_state_invalid',
    'session_contract_unsupported',
    'input_snapshot_invalid',
    'context_limit_exceeded',
    'invalid_request',
    'session_context_changed',
  ] as const

  it.each(CODES)('%s：idle+码 → 渲染 chat-error（role=alert）且显示稳定码文案', (code) => {
    renderNa(notAcceptedTurn(code))
    const card = screen.getByTestId('chat-error')
    expect(card).toBeInTheDocument()
    expect(card).toHaveAttribute('role', 'alert')
    // 主提示必须是该码的本地化文案（t 替身返回 key），不是 generic 兜底
    expect(card).toHaveTextContent(userErrorMessageKey(code))
    expect(userErrorMessageKey(code)).not.toBe(RESEARCH_GENERIC_ERROR_KEY)
  })

  it('show_unavailable 类（c05_entry_not_ready）不渲染 Retry：wire 动作不允许重试', () => {
    renderNa(notAcceptedTurn('c05_entry_not_ready'))
    expect(screen.getByTestId('chat-error')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'research.chatRetry' })).toBeNull()
  })

  it('idle 且无 errorCode（正常空闲）不渲染错误卡', () => {
    const idle = notAcceptedTurn('c05_entry_not_ready')
    renderNa({ ...idle, errorCode: null, errorMessage: null } as ConversationTurn)
    expect(screen.queryByTestId('chat-error')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('errorCode 为空的 idle 轮也不得当成错误（防误报）', () => {
    const idle = notAcceptedTurn('')
    renderNa(idle)
    expect(screen.queryByTestId('chat-error')).toBeNull()
  })

  it('#1106 live 合成 422 行（不在 durable turns 中）→ 仍用 submittedQuery 重发，不得静默 no-op', () => {
    // L2 回归（PR-B build 34794e0）：sessionWired 下错误行来自
    // renderedTurns = [...turns, ...controllerRows]，是重新投影的对象；
    // turns.indexOf(row) 恒为 -1；旧实现返回空 query 后在调用
    // onRetryWithPurpose 之前早退，按钮可见可点但没有请求。
    const retry = vi.fn(async () => true)
    renderNa(notAcceptedTurn('scope_selected_empty'), { onRetryWithPurpose: retry })
    expect(screen.getByTestId('chat-scope-purpose-recovery')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-scope-purpose-retry'))
    expect(retry).toHaveBeenCalledWith('未受理的问题')
  })

  it('#1731 HIGH-3：live 错误卡 Retry 走 onRetryTurn（沿用 turn 冻结档位），不调 onSend', () => {
    const live = {
      ...notAcceptedTurn('internal'),
      scopeSnapshot: { mode: 'selected', sourceIds: ['src_1'], noteIds: [] },
      contextLevel: 'document',
    } as unknown as ConversationTurn
    const onRetryTurn = vi.fn<(turn: ResearchChatTurn, retryText: string) => Promise<boolean>>(
      async () => true,
    )
    const onSend = vi.fn(async () => true)
    renderNa(live, { onRetryTurn, onSend })
    fireEvent.click(screen.getByRole('button', { name: 'research.chatRetry' }))
    expect(onRetryTurn).toHaveBeenCalledTimes(1)
    expect(onRetryTurn.mock.calls[0][1]).toBe('未受理的问题')
    expect(onSend).not.toHaveBeenCalled()
  })

  it('#1731 HIGH-2：历史（非 live）错误卡 Retry 走 onRetryTurn（带 turn 冻结档位/范围），不调 onSend', () => {
    const base = notAcceptedTurn('internal')
    const archived = {
      ...base,
      identity: { ...base.identity, turnId: 'turn-old' },
      scopeSnapshot: { mode: 'selected', sourceIds: ['src_1'], noteIds: ['note_1'] },
      contextLevel: 'document',
    } as unknown as ConversationTurn
    const liveDone = {
      ...base,
      identity: { ...base.identity, turnId: 'turn-live' },
      state: 'terminal',
      errorCode: null,
      errorMessage: null,
      sse: { ...base.sse, answer: 'ok', terminal: 'done' },
      scopeSnapshot: null,
    } as unknown as ConversationTurn
    const onRetryTurn = vi.fn<(turn: ResearchChatTurn, retryText: string) => Promise<boolean>>(
      async () => true,
    )
    const onSend = vi.fn(async () => true)
    renderNa(liveDone, { onRetryTurn, onSend, history: [archived] })
    fireEvent.click(screen.getByRole('button', { name: 'research.chatRetry' }))
    expect(onRetryTurn).toHaveBeenCalledTimes(1)
    expect(onRetryTurn.mock.calls[0][0]).toMatchObject({
      id: 'turn-old',
      contextLevel: 'document',
      scopeSnapshot: { mode: 'selected', sourceIds: ['src_1'], noteIds: ['note_1'] },
    })
    expect(onRetryTurn.mock.calls[0][1]).toBe('未受理的问题')
    expect(onSend).not.toHaveBeenCalled()
  })
})

// ── RDLens #892（迭代 2）：「加载更早的消息」入口 + prepend 滚动补偿 ──

describe('ResearchChatPanel：加载更早的消息（#892 迭代 2）', () => {
  interface ControllerStub {
    controller: ConversationController
    loadMore: ReturnType<typeof vi.fn>
    emit: (patch: { detailCursor: string | null }) => void
  }

  function makeControllerStub(options: {
    /** loadMore 的返回（默认：1 行）；传 `{rows: []}` 模拟「没有更早的行」。 */
    rows?: Array<{ message_id: string; role: 'assistant'; content: string }>
    /** loadMore 是否失败。 */
    fails?: boolean
  } = {}): ControllerStub {
    let snapshot = {
      version: 1,
      sessionKey: 'sk',
      authGeneration: 1,
      turn: null,
      history: [],
      detailMessages: [],
      detailCursor: 'back-1' as string | null,
    }
    const listeners: Array<() => void> = []
    const rows = options.rows ?? [{ message_id: 'msg_old', role: 'assistant' as const, content: '旧答案' }]
    const loadMore = vi.fn(async () => {
      if (options.fails === true) {
        throw new Error('load_more_failed')
      }
      return {
        status: 'ok' as const,
        value: { messages: rows },
      }
    })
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
    return {
      controller,
      loadMore,
      emit: (patch) => {
        snapshot = { ...snapshot, ...patch }
        for (const listener of [...listeners]) listener()
      },
    }
  }

  function renderPanelWithConversation(
    controller: ConversationController,
    initialTurns: ResearchChatTurn[],
    onLoaded?: () => void,
  ) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
    function Harness() {
      const [turns, setTurns] = useState<ResearchChatTurn[]>(initialTurns)
      return (
        <QueryClientProvider client={queryClient}>
          <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
            <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
              <ResearchChatPanel
                turns={turns}
                isStreaming={false}
                onSend={vi.fn()}
                onSendCoverage={vi.fn(async () => ACCEPTED_OUTCOME)}
                conversation={controller}
                sessionRef={{
                  domain: 'research',
                  kind: 'global',
                  projectId: PROJECT_ID,
                  sessionId: 'sess_1',
                  sourceId: null,
                }}
              />
              <button
                type="button"
                data-testid="prepend-older"
                onClick={() => {
                  setTurns((prev) => [
                    turn({ id: 'msg_old', role: 'assistant', content: '旧答案' }),
                    ...prev,
                  ])
                  onLoaded?.()
                }}
              >
                prepend
              </button>
              <button
                type="button"
                data-testid="unrelated-change"
                onClick={() => {
                  // 无关变化：更新已有行的正文（行数与顺序不变）。
                  setTurns((prev) => prev.map((item) => (
                    item.id === 't1' ? { ...item, content: `${item.content}（更新）` } : item
                  )))
                }}
              >
                unrelated
              </button>
              <button
                type="button"
                data-testid="append-tail"
                onClick={() => {
                  // 流式尾部追加：行数增长，但新行在**末尾**（不是 prepend）。
                  setTurns((prev) => [
                    ...prev,
                    turn({ id: 't2', role: 'assistant', content: '流式新答案' }),
                  ])
                }}
              >
                append
              </button>
            </ResearchScopeProvider>
          </ResearchWorkspaceProvider>
        </QueryClientProvider>
      )
    }
    return render(<Harness />)
  }

  it('存在「加载更早的消息」入口（复用既有通用 i18n 键），点击后调用 controller.loadMore()', async () => {
    const stub = makeControllerStub()
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])

    const button = screen.getByRole('button', { name: 'research.pagination.loadMore' })
    expect(button).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(button)
    })
    expect(stub.loadMore).toHaveBeenCalledTimes(1)
  })

  it('没有更早历史（后向游标为空）时不渲染该入口', () => {
    const stub = makeControllerStub()
    stub.emit({ detailCursor: null })
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])
    expect(screen.queryByRole('button', { name: 'research.pagination.loadMore' })).toBeNull()
  })

  it('prepend 后按 scrollHeight 差值补偿 scrollTop（视口不跳动）', async () => {
    const stub = makeControllerStub()
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])

    const container = screen.getByTestId('chat-messages')
    let scrollHeight = 100
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 20,
    })

    const button = screen.getByRole('button', { name: 'research.pagination.loadMore' })
    await act(async () => {
      fireEvent.click(button)
    })
    expect(stub.loadMore).toHaveBeenCalledTimes(1)

    // 更早的一页被 prepend（容器变高 60px）→ scrollTop 必须同步补 60px。
    await act(async () => {
      scrollHeight = 160
      fireEvent.click(screen.getByTestId('prepend-older'))
    })
    expect((container as HTMLElement).scrollTop).toBe(80)
  })

  it('F2：无关 turns 变化不得消费补偿意图（不得滚动）；真 prepend 才按差值补偿', async () => {
    const stub = makeControllerStub()
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])

    const container = screen.getByTestId('chat-messages')
    let scrollHeight = 100
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 20,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'research.pagination.loadMore' }))
    })

    // 请求在途期间的无关变化（流式新增 / 收敛合并 / 内容更新）：
    // 不得滚动，也不得把补偿意图消费掉。
    await act(async () => {
      scrollHeight = 130
      fireEvent.click(screen.getByTestId('unrelated-change'))
    })
    expect((container as HTMLElement).scrollTop).toBe(20)

    // 真正的 prepend 到达 → 按差值补偿（基线已被无关变化推进到 130）。
    await act(async () => {
      scrollHeight = 190
      fireEvent.click(screen.getByTestId('prepend-older'))
    })
    expect((container as HTMLElement).scrollTop).toBe(80)
  })

  it('L-2：流式尾部追加一行（行数增长但不是 prepend）不得滚动；真 prepend 才补偿', async () => {
    const stub = makeControllerStub()
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])

    const container = screen.getByTestId('chat-messages')
    let scrollHeight = 100
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 20,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'research.pagination.loadMore' }))
    })

    // 流式尾部追加：行数增长（2 行），但新行在末尾 → **不是** prepend。
    // 判别力：若判据退化为「行数增长即 prepend」，这里会错误补偿（scrollTop 变 50）。
    await act(async () => {
      scrollHeight = 130
      fireEvent.click(screen.getByTestId('append-tail'))
    })
    expect((container as HTMLElement).scrollTop).toBe(20)

    // 真正的 prepend（更早的一页插到顶部）→ 按差值补偿。
    await act(async () => {
      scrollHeight = 190
      fireEvent.click(screen.getByTestId('prepend-older'))
    })
    expect((container as HTMLElement).scrollTop).toBe(80)
  })

  it('loadMore 返回 0 行 → 补偿意图被丢弃（后续 prepend 不产生滚动）', async () => {
    const stub = makeControllerStub({ rows: [] })
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])

    const container = screen.getByTestId('chat-messages')
    let scrollHeight = 100
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 20,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'research.pagination.loadMore' }))
    })
    expect(stub.loadMore).toHaveBeenCalledTimes(1)

    // 没有新行 → 补偿意图必须被丢弃：随后的 prepend 不得触发任何滚动。
    await act(async () => {
      scrollHeight = 190
      fireEvent.click(screen.getByTestId('prepend-older'))
    })
    expect((container as HTMLElement).scrollTop).toBe(20)
  })

  it('loadMore 失败 → 补偿意图被丢弃（不产生滚动）', async () => {
    const stub = makeControllerStub({ fails: true })
    renderPanelWithConversation(stub.controller, [turn({ id: 't1', role: 'assistant', content: '新答案' })])

    const container = screen.getByTestId('chat-messages')
    let scrollHeight = 100
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 20,
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'research.pagination.loadMore' }))
    })
    expect(stub.loadMore).toHaveBeenCalledTimes(1)

    // 失败 → 补偿意图必须被丢弃：随后的 prepend 不得触发任何滚动。
    await act(async () => {
      scrollHeight = 190
      fireEvent.click(screen.getByTestId('prepend-older'))
    })
    expect((container as HTMLElement).scrollTop).toBe(20)
  })
})


// ---------------------------------------------------------------------------
// Issue #1013（D1-E-2）F07/F08/F09：user turn 选段 chip、citation return target、
// 返回原回答（目标缺失 → position_unavailable 文案，不跳最新）
// ---------------------------------------------------------------------------

const SELECTION_PROJECTION: WireSelectionProjection = {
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

describe('ResearchChatPanel · Issue #1013', () => {
  it('F07 user turn 选段 chip：visible 可跳转，restricted 禁用且不泄露摘录', () => {
    const onSelectionJump = vi.fn()
    renderPanel(
      [
        turn({
          id: 'user_1',
          role: 'user',
          content: 'question',
          serverMessageId: 'msg_user',
          selectionContext: SELECTION_PROJECTION,
        }),
        turn({
          id: 'user_2',
          role: 'user',
          content: 'question 2',
          serverMessageId: 'msg_user_2',
          selectionContext: {
            ...SELECTION_PROJECTION,
            visibility: 'restricted',
            reasonCode: 'content_restricted',
            quote: null,
            quoteHash: null,
          },
        }),
      ],
      vi.fn(),
      { onSelectionJump },
    )
    const chips = screen.getAllByTestId('message-selection-chip')
    expect(chips).toHaveLength(2)
    // F03（复审）：真实插值后的文案包含 source/page/1-based 范围/quote；
    // 缺任一参数会留下 `{{name}}`，下面的断言即失败。
    expect(chips[0]).toHaveTextContent('src_1 · p.1 · 7–11 · world')
    expect(chips[0].textContent ?? '').not.toContain('{{')
    expect(translationMock.t).toHaveBeenCalledWith(
      'research.selection.chip',
      expect.objectContaining({ source: 'src_1' }),
    )
    fireEvent.click(chips[0])
    expect(onSelectionJump).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'visible' }))
    expect(chips[1]).toHaveAttribute('data-selection-visibility', 'restricted')
    expect(chips[1]).toBeDisabled()
    expect(chips[1]).toHaveTextContent('research.selection.restricted')
  })

  it('F07 形状损坏的选段 → 显示不可用占位（不渲染摘录）', () => {
    renderPanel([
      turn({
        id: 'user_1',
        role: 'user',
        content: 'q',
        serverMessageId: 'msg_user',
        selectionContextInvalid: true,
      }),
    ])
    expect(screen.getByTestId('message-selection-unavailable')).toHaveTextContent(
      'research.selection.unavailable',
    )
    expect(screen.queryByTestId('message-selection-chip')).toBeNull()
  })

  it('F08 assistant citation 点击：携带 citation 身份 + durable message_id', () => {
    const onCitationReturn = vi.fn()
    renderPanel(
      [
        turn({
          id: 'a1',
          role: 'assistant',
          content: 'answer',
          serverMessageId: 'msg_assistant',
          citations: [citation],
        }),
      ],
      vi.fn(),
      { onCitationReturn },
    )
    fireEvent.click(screen.getByTestId(`research-citation-click-${citation.citation_id}`))
    expect(onCitationReturn).toHaveBeenCalledWith(
      expect.objectContaining({ doc_id: 'doc_1', doc_version: 'v3', page_idx: 3 }),
      'msg_assistant',
    )
  })

  it('F52（迁移）：live citation（无 durable message_id）仍触发 onCitationReturn(citation, null)，上层可打开/高亮来源但不记录返回目标', () => {
    const onCitationReturn = vi.fn()
    renderPanel(
      [
        turn({
          id: 'a-live',
          role: 'assistant',
          content: 'answer',
          // live/流式轮：尚无持久 message_id（citation 点击不得整条失效）
          serverMessageId: null,
          citations: [citation],
        }),
      ],
      vi.fn(),
      { onCitationReturn },
    )
    fireEvent.click(screen.getByTestId(`research-citation-click-${citation.citation_id}`))
    expect(onCitationReturn).toHaveBeenCalledWith(
      expect.objectContaining({ doc_id: 'doc_1', page_idx: 3 }),
      null,
    )
  })

  it('F09 返回原回答目标缺失 → position_unavailable 文案（不跳最新）', () => {
    const onScrollToMessageResult = vi.fn()
    renderPanel(
      [turn({ id: 'a1', role: 'assistant', content: 'answer', serverMessageId: 'msg_1' })],
      vi.fn(),
      {
        scrollToMessage: { sessionId: 'sess_x', messageId: 'msg_missing', seq: 7 },
        sessionRef: {
          domain: 'research',
          kind: 'global',
          projectId: PROJECT_ID,
          sessionId: 'sess_x',
          sourceId: null,
        },
        onScrollToMessageResult,
      },
    )
    expect(screen.getByTestId('chat-return-target-unavailable')).toHaveTextContent(
      'research.source.returnUnavailable',
    )
    expect(onScrollToMessageResult).toHaveBeenCalledWith(false)
  })

  it('F09 目标在已加载消息中 → 命中不显示失败 banner', () => {
    const onScrollToMessageResult = vi.fn()
    renderPanel(
      [turn({ id: 'a1', role: 'assistant', content: 'answer', serverMessageId: 'msg_1' })],
      vi.fn(),
      {
        scrollToMessage: { sessionId: 'sess_x', messageId: 'msg_1', seq: 8 },
        sessionRef: {
          domain: 'research',
          kind: 'global',
          projectId: PROJECT_ID,
          sessionId: 'sess_x',
          sourceId: null,
        },
        onScrollToMessageResult,
      },
    )
    expect(screen.queryByTestId('chat-return-target-unavailable')).toBeNull()
    expect(onScrollToMessageResult).toHaveBeenCalledWith(true)
  })
})

// W1 #1106 PR-B：assistant 脚注 purpose + 来源（诚实映射）+ 改用途入口 +
// 422 scope_selected_empty 的「改为探索讨论并重发」纠正动作。
describe('ResearchChatPanel #1106 本次用途脚注与纠正', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  const userTurn = turn({ id: 'u1', role: 'user', content: 'Q1', status: 'done' })

  it.each([
    ['document_qa', 'explicit', 'research.target.composer.purpose.footnote'],
    ['exploration', 'inferred', 'research.target.composer.purpose.footnote'],
    ['writing', 'default_legacy', 'research.target.composer.purpose.footnote'],
  ] as const)(
    '来源映射原样展示：%s/%s（文本键 + data 属性）',
    (purpose, source, footnoteKey) => {
      renderPanel([
        userTurn,
        turn({ id: 'a1', content: 'A1', workPurpose: purpose, workPurposeSource: source }),
      ])
      const footnote = screen.getByTestId('chat-turn-purpose')
      expect(footnote).toHaveAttribute('data-purpose', purpose)
      expect(footnote).toHaveAttribute('data-purpose-source', source)
      expect(footnote).toHaveTextContent(footnoteKey)
    },
  )

  it('旧行/未记录：null+not_recorded → 「未记录」，不回填 document_qa', () => {
    renderPanel([
      userTurn,
      turn({ id: 'a1', content: 'A1', workPurpose: null, workPurposeSource: 'not_recorded' }),
    ])
    const footnote = screen.getByTestId('chat-turn-purpose')
    expect(footnote).not.toHaveAttribute('data-purpose')
    expect(footnote).toHaveAttribute('data-purpose-source', 'not_recorded')
    expect(footnote).toHaveTextContent('research.target.composer.purpose.footnoteNotRecorded')
  })

  it('live turn 未收到 usage（source=null）→ 不显示脚注（不冒充未记录）', () => {
    renderPanel([userTurn, turn({ id: 'a1', content: 'A1' })])
    expect(screen.queryByTestId('chat-turn-purpose')).toBeNull()
  })

  it('「改用途」把该轮提问交给上一级（prefill 回 composer 的新请求入口）', () => {
    const onChange = vi.fn()
    renderPanel(
      [
        userTurn,
        turn({
          id: 'a1',
          content: 'A1',
          workPurpose: 'exploration',
          workPurposeSource: 'inferred',
        }),
      ],
      vi.fn(),
      { onRequestPurposeChange: onChange },
    )
    fireEvent.click(screen.getByTestId('chat-turn-purpose-change'))
    expect(onChange).toHaveBeenCalledWith('Q1')
  })

  it('未传 onRequestPurposeChange → 不渲染「改用途」动作（旧壳/能力关闭）', () => {
    renderPanel(
      [
        userTurn,
        turn({
          id: 'a1',
          content: 'A1',
          workPurpose: 'exploration',
          workPurposeSource: 'inferred',
        }),
      ],
    )
    expect(screen.queryByTestId('chat-turn-purpose-change')).toBeNull()
  })

  it('422 scope_selected_empty → 显示「改为探索讨论并重发」并回传原 query', async () => {
    const retry = vi.fn(async () => true)
    renderPanel(
      [
        userTurn,
        turn({
          id: 'a1',
          content: '',
          status: 'error',
          errorCode: 'scope_selected_empty',
          errorMessage: 'scope_selected_empty',
          submittedQuery: 'Q1',
        }),
      ],
      vi.fn(),
      { onRetryWithPurpose: retry },
    )
    expect(screen.getByTestId('chat-scope-purpose-recovery')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-scope-purpose-retry'))
    expect(retry).toHaveBeenCalledWith('Q1')
  })

  it('其他错误码不显示 scope 用途纠正动作', () => {
    renderPanel(
      [
        userTurn,
        turn({ id: 'a1', content: '', status: 'error', errorCode: 'internal', errorMessage: 'x' }),
      ],
      vi.fn(),
      { onRetryWithPurpose: vi.fn(async () => true) },
    )
    expect(screen.queryByTestId('chat-scope-purpose-recovery')).toBeNull()
  })
})
