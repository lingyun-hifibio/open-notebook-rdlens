/**
 * TargetRightPane（UI-12）增量测试：**outcomes 面板替换**（Issue #1191 W3-G1）。
 *
 * 旧只读 `OutcomesCatalog`（`useResearchNotes` 旧投影 + outcomesReadOnly 文案）
 * 随 W3 目录替换删除；其余四类面板行为不变。完整目录/编辑器行为由
 * `TargetOutcomesPane.test.tsx` 与 `TargetNotesWorkspace.test.tsx` 覆盖。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import type {
  NoteCapabilities,
  NoteEditorActions,
  NoteEditorState,
  ResearchNoteD2,
} from '@/lib/research/notes/types'
import {
  TargetNotesWorkspaceContext,
  type TargetNotesWorkspaceValue,
} from './TargetNotesWorkspace'
import { TargetRightPane } from './TargetRightPane'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key} ${Object.values(opts).join(' ')}` : key,
    language: 'zh-CN',
  }),
}))

vi.mock('@/lib/embedded/workspace-context', () => ({
  useResearchWorkspace: () => ({ projectId: 'proj_1', isAdminReadonly: false }),
}))

vi.mock('@/lib/hooks/use-research', () => ({
  useResearchSources: () => ({ data: { items: [] }, isLoading: false, isError: false, refetch: vi.fn() }),
}))

// 目标壳卡的重试入口现在取**唯一** Jobs 控制器（context）。测试不挂真实
// Provider，用可变 stub 模拟；默认 undefined → 不渲染入口（与旧壳 Admin 一致）。
const jobsStub = vi.hoisted(() => ({
  retryCoverage: undefined as undefined | ((jobId: string) => Promise<boolean>),
  cancel: vi.fn(),
  actionError: null as string | null,
  clearActionError: vi.fn(),
}))
vi.mock('@/components/research/ResearchJobsProvider', () => ({
  useResearchJobsController: () => jobsStub,
}))

const noteD2: ResearchNoteD2 = {
  note_id: 'note_1',
  project_id: 'proj_1',
  title: '笔记一',
  content: '正文',
  note_type: 'human',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  revision: 2,
  snapshot_hash: 'a'.repeat(64),
  edit_schema: 'd2-v1',
  access_state: 'visible',
}

function makeState(): NoteEditorState {
  return {
    status: 'idle',
    note: null,
    title: '',
    content: '',
    saveStatus: 'idle',
    conflict: null,
    pendingMutationId: null,
    cacheStatus: 'ok',
    restoredFromCache: false,
    canUndo: false,
    blockReason: null,
    error: null,
    authGeneration: 0,
    leaveBlockReason: null,
  }
}

function makeActions(): NoteEditorActions {
  return {
    openNote: vi.fn(async () => undefined),
    createBlankNote: vi.fn(async () => null),
    closeEditor: vi.fn(async () => true),
    setTitle: vi.fn(),
    setContent: vi.fn(),
    beginComposition: vi.fn(),
    endComposition: vi.fn(),
    saveNow: vi.fn(async () => undefined),
    retrySave: vi.fn(async () => undefined),
    confirmPendingMutation: vi.fn(async () => undefined),
    undo: vi.fn(),
    copyLocalContent: vi.fn(async () => undefined),
    downloadLocalMarkdown: vi.fn(),
    saveAsCopy: vi.fn(async () => null),
    loadLatest: vi.fn(async () => undefined),
    discardLocal: vi.fn(),
    flushBeforeLeave: vi.fn(async () => null),
  }
}

const capabilities: NoteCapabilities = {
  noteEditor: { available: true, reason: null },
  noteEditorExisting: { available: true, reason: null },
  markdownExport: { available: false, reason: 'not_ready' },
  writingLocal: { available: false, reason: 'not_ready' },
  writingExternal: { available: false, reason: 'not_ready' },
}

function fakeWorkspace(): TargetNotesWorkspaceValue {
  return {
    projectId: 'proj_1',
    isAdminReadonly: false,
    catalog: {
      items: [noteD2],
      isLoading: false,
      error: null,
      refresh: vi.fn(async () => undefined),
    },
    capabilities: {
      capabilities,
      isLoading: false,
      error: null,
      refresh: vi.fn(async () => undefined),
    },
    editor: { state: makeState(), actions: makeActions() },
    search: '',
    setSearch: vi.fn(),
    revealId: null,
    revealNoteInCatalog: vi.fn(),
    canCreate: true,
    createBlockedReason: null,
    createPending: false,
    onCreateBlank: vi.fn(),
    onOpenNote: vi.fn(),
    excerptAvailable: true,
    onExcerptNote: vi.fn(),
    canDeleteNote: () => true,
    onRequestDelete: vi.fn(),
    editorDeleteAvailable: false,
    onRequestDeleteEditor: vi.fn(),
    canEnableProtected: true,
    onRequestEnable: vi.fn(),
    recoverableDrafts: [],
    restrictedNoteIds: new Set<string>(),
    onOpenRecovery: vi.fn(),
    onCopyRecovery: vi.fn(),
    onDownloadRecovery: vi.fn(),
    editorRequest: null,
    openEditor: vi.fn(),
    requestCloseEditor: vi.fn(async () => true),
    takeEditorTrigger: vi.fn(() => null),
    retryOpenNoteId: null,
    retryOpenEditor: vi.fn(),
    refreshCatalog: vi.fn(async () => undefined),
    refreshCapabilities: vi.fn(),
    onEditorCopySaved: vi.fn(),
  }
}

function renderPane(kind: 'outcomes' | 'tasks') {
  return render(
    <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
      <TargetRightPane
        kind={kind}
        onClose={vi.fn()}
        citationPreview={null}
        sourceId={null}
        sessions={null}
        activeRef={null}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onAskThisSource={vi.fn()}
        jobs={[]}
        canPinSingleSource={false}
        readerReady={false}
        onOpenCitationOriginal={vi.fn()}
        onOpenSourceOriginal={vi.fn()}
      />
    </TargetNotesWorkspaceContext.Provider>,
  )
}

afterEach(() => cleanup())

describe('TargetRightPane outcomes 面板替换（#1191 W3-G1）', () => {
  it('outcomes 渲染 W3 目录面板（d2-v1 行），不再渲染旧只读列表/文案', () => {
    renderPane('outcomes')
    expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
      'data-pane-kind',
      'outcomes',
    )
    expect(screen.getByTestId('rdlens-target-outcomes-panel')).toBeInTheDocument()
    expect(screen.getByTestId('note-catalog-row-note_1')).toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-target-outcome-item')).toBeNull()
    expect(screen.queryByText('research.target.rightPane.outcomesReadOnly')).toBeNull()
  })

  it('tasks 面板保持既有空态（未被 outcomes 替换影响）', () => {
    renderPane('tasks')
    expect(screen.getByTestId('rdlens-target-tasks-panel')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-pane-empty')).toBeInTheDocument()
  })
})

// ── G5-D B2：目标壳任务历史的显式取消入口与动作错误 ──

describe('G5-D 任务历史取消入口', () => {
  const runningJob = {
    job_id: 'job_run',
    project_id: 'proj_1',
    job_type: 'research_coverage',
    status: 'running',
    stage: 'per_doc_analysis',
    progress: 0.2,
    model_id: 'm1',
    generation_epoch: 1,
    retry_count: 0,
    last_error: null,
    result_ref: null,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:01:00Z',
  } as unknown as import('@/lib/research/types').ResearchJob

  function renderTaskPane(jobs: readonly import('@/lib/research/types').ResearchJob[]) {
    return render(
      <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
        <TargetRightPane
          kind="tasks"
          onClose={vi.fn()}
          citationPreview={null}
          sourceId={null}
          sessions={null}
          activeRef={null}
          onOpenSession={vi.fn()}
          onNewSession={vi.fn()}
          onAskThisSource={vi.fn()}
          jobs={jobs}
          canPinSingleSource={false}
          readerReady={false}
          onOpenCitationOriginal={vi.fn()}
          onOpenSourceOriginal={vi.fn()}
        />
      </TargetNotesWorkspaceContext.Provider>,
    )
  }

  it('running 任务提供取消入口并调用 controller.cancel', () => {
    jobsStub.cancel.mockClear()
    renderTaskPane([runningJob])
    fireEvent.click(screen.getByTestId('rdlens-target-task-cancel-job_run'))
    expect(jobsStub.cancel).toHaveBeenCalledWith('job_run')
  })

  it('终态任务不渲染取消入口', () => {
    renderTaskPane([{ ...runningJob, status: 'completed' } as never])
    expect(screen.queryByTestId('rdlens-target-task-cancel-job_run')).not.toBeInTheDocument()
  })

  it('取消/重试动作错误在任务面板如实呈现并可关闭', () => {
    jobsStub.actionError = 'job.cancelFailed'
    jobsStub.clearActionError.mockClear()
    try {
      renderTaskPane([runningJob])
      expect(screen.getByTestId('rdlens-target-task-action-error')).toHaveTextContent('job.cancelFailed')
      fireEvent.click(screen.getByText('research.activity.actionErrorDismiss'))
      expect(jobsStub.clearActionError).toHaveBeenCalled()
    } finally {
      jobsStub.actionError = null
    }
  })
})

describe('#1482 任务历史导图入口', () => {
  const mindMapJob = {
    job_id: 'job_mind',
    job_type: 'mind_map',
    project_id: 'proj_1',
    status: 'completed',
    model_id: 'm1',
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
  } as unknown as import('@/lib/research/types').ResearchJob

  it('mind_map_read 可用时打开对应 job', () => {
    const onOpen = vi.fn()
    render(
      <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
        <TargetRightPane
          kind="tasks"
          onClose={vi.fn()}
          citationPreview={null}
          sourceId={null}
          sessions={null}
          activeRef={null}
          onOpenSession={vi.fn()}
          onNewSession={vi.fn()}
          onAskThisSource={vi.fn()}
          jobs={[mindMapJob]}
          canPinSingleSource={false}
          readerReady={false}
          onOpenCitationOriginal={vi.fn()}
          onOpenSourceOriginal={vi.fn()}
          mindMapReadable
          onOpenMindMap={onOpen}
        />
      </TargetNotesWorkspaceContext.Provider>,
    )
    expect(screen.getByTestId('rdlens-target-task-item').textContent).toContain(
      'research.mindMapWorkspace.title',
    )
    fireEvent.click(screen.getByTestId('rdlens-target-task-open-mind-map'))
    expect(onOpen).toHaveBeenCalledWith('job_mind')
  })

  it('能力关闭时 task 行保持只读', () => {
    render(
      <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
        <TargetRightPane
          kind="tasks"
          onClose={vi.fn()}
          citationPreview={null}
          sourceId={null}
          sessions={null}
          activeRef={null}
          onOpenSession={vi.fn()}
          onNewSession={vi.fn()}
          onAskThisSource={vi.fn()}
          jobs={[mindMapJob]}
          canPinSingleSource={false}
          readerReady={false}
          onOpenCitationOriginal={vi.fn()}
          onOpenSourceOriginal={vi.fn()}
        />
      </TargetNotesWorkspaceContext.Provider>,
    )
    expect(screen.queryByTestId('rdlens-target-task-open-mind-map')).toBeNull()
  })
})

describe('#1502 P7 任务历史：阶段/执行事实/按需详情', () => {
  const baseJob = {
    job_id: 'job_a',
    job_type: 'research_coverage',
    project_id: 'proj_1',
    status: 'completed',
    stage: null,
    progress: 100,
    model_id: 'm1',
    generation_epoch: 1,
    retry_count: 2,
    last_error: 'admission timeout',
    result_ref: 'report://r1',
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T01:00:00Z',
  } as unknown as import('@/lib/research/types').ResearchJob

  function renderTasks(extra: {
    job?: import('@/lib/research/types').ResearchJob
    jobDetails?: Record<string, { status: 'idle' | 'loading' | 'ready' | 'denied' | 'error'; job: import('@/lib/research/types').ResearchJob | null }>
    onEnsureJobDetails?: (
      jobIds: readonly string[],
      opts?: { retryFailed?: boolean },
    ) => Promise<void>
  }) {
    const job = extra.job ?? baseJob
    return render(
      <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
        <TargetRightPane
          kind="tasks"
          onClose={vi.fn()}
          citationPreview={null}
          sourceId={null}
          sessions={null}
          activeRef={null}
          onOpenSession={vi.fn()}
          onNewSession={vi.fn()}
          onAskThisSource={vi.fn()}
          jobs={[job]}
          jobDetails={extra.jobDetails as never}
          onEnsureJobDetails={extra.onEnsureJobDetails}
          canPinSingleSource={false}
          readerReady={false}
          onOpenCitationOriginal={vi.fn()}
          onOpenSourceOriginal={vi.fn()}
        />
      </TargetNotesWorkspaceContext.Provider>,
    )
  }

  it('阶段未记录 → 「未知（未记录）」，不猜测阶段', () => {
    renderTasks({})
    const stage = screen.getByTestId('rdlens-target-task-stage')
    expect(stage.textContent).toContain('research.target.rightPane.stageNotRecorded')
    expect(stage.textContent).not.toContain('research.target.rightPane.stageUnrecognized')
  })

  it('已记录但词表外 → 保留原文并标注「已记录但无法识别」，不说成未记录', () => {
    renderTasks({ job: { ...baseJob, stage: 'mystery_stage' } as never })
    const stage = screen.getByTestId('rdlens-target-task-stage')
    expect(stage.textContent).toContain('mystery_stage')
    expect(stage.textContent).toContain('research.target.rightPane.stageUnrecognized')
    expect(stage.textContent).not.toContain('research.target.rightPane.stageNotRecorded')
  })

  it('执行事实缺段 → 未知（未记录），绝不显示「未发送」', () => {
    renderTasks({})
    const facts = screen.getByTestId('rdlens-target-task-execution')
    expect(facts.textContent).toContain('research.execution.sendUnknownValue')
    expect(facts.textContent).not.toContain('research.execution.send.not_sent')
  })

  it('执行事实已记录 → 呈现 sent 与原因', () => {
    renderTasks({
      job: {
        ...baseJob,
        context_execution: {
          contract: 'context-execution-v1',
          current: {
            send: 'sent',
            reason: 'completed',
            modelCalls: 1,
            usage: { inputTokens: 10, outputTokens: 4, estimated: false },
            stageKey: 'final_report',
          },
          task: { send: 'unknown', reason: 'unrecorded', modelCalls: null, usage: null, stageKey: null },
        },
      } as never,
    })
    const facts = screen.getByTestId('rdlens-target-task-execution')
    expect(facts.textContent).toContain('research.execution.send.sent')
    expect(facts.textContent).not.toContain('sendUnknownValue')
  })

  it('挂载时对可见行按需取详情（含终态任务）', async () => {
    const onEnsure = vi.fn<(jobIds: readonly string[]) => Promise<void>>(async () => undefined)
    renderTasks({ onEnsureJobDetails: onEnsure })
    await Promise.resolve()
    expect(onEnsure).toHaveBeenCalled()
    expect(onEnsure.mock.calls[0]?.[0]).toContain('job_a')
  })

  it('详情授权拒绝 → 只报不可用，不渲染旧详情字段', () => {
    renderTasks({
      jobDetails: { job_a: { status: 'denied', job: null } },
    })
    expect(screen.getByTestId('job-detail-denied')).toBeInTheDocument()
    expect(screen.queryByTestId('job-detail-denied')).not.toBeNull()
    // 详情行仍只显示列表行公共字段；受限段（coverage/verification）不渲染
    expect(screen.queryByTestId('job-detail-coverage')).toBeNull()
    expect(screen.queryByTestId('job-detail-verification')).toBeNull()
  })

  it('详情落地 → 展示尝试次数/错误/结果引用；加载失败可重试', () => {
    const onEnsure = vi.fn<(jobIds: readonly string[]) => Promise<void>>(async () => undefined)
    renderTasks({
      onEnsureJobDetails: onEnsure,
      jobDetails: {
        job_a: { status: 'ready', job: { ...baseJob, retry_count: 3 } as never },
      },
    })
    expect(screen.getByTestId('job-detail-attempts').textContent).toContain('3')
    expect(screen.getByTestId('job-detail-error-text').textContent).toContain(
      'admission timeout',
    )
    expect(screen.getByTestId('job-detail-result').textContent).toContain('report://r1')
  })

  it('详情瞬时失败 → 可重试且不显示受限段', async () => {
    const onEnsure = vi.fn<(
      jobIds: readonly string[],
      opts?: { retryFailed?: boolean },
    ) => Promise<void>>(async () => undefined)
    renderTasks({
      onEnsureJobDetails: onEnsure,
      jobDetails: { job_a: { status: 'error', job: null } },
    })
    expect(screen.getByTestId('job-detail-error')).toBeInTheDocument()
    // 挂载预取会调用一次，必须先清掉，否则下面的断言会被它满足（L5）。
    await Promise.resolve()
    expect(onEnsure).toHaveBeenCalledTimes(1)
    onEnsure.mockClear()
    fireEvent.click(screen.getByTestId('job-detail-retry'))
    // 显式重试必须是带 retryFailed 的独立调用，不能被挂载预取冒充。
    expect(onEnsure).toHaveBeenCalledTimes(1)
    expect(onEnsure).toHaveBeenCalledWith(['job_a'], { retryFailed: true })
  })
})

// ── #1502 P8：research_coverage 任务卡接入 CoverageJobDetails ──

describe('TargetRightPane tasks — coverage 详情（P8）', () => {
  const baseJob = {
    job_id: 'job_a',
    project_id: 'proj_1',
    job_type: 'research_coverage',
    status: 'running',
    stage: 'per_doc_analysis',
    progress: 0.5,
    model_id: 'm1',
    generation_epoch: 1,
    retry_count: 1,
    last_error: null,
    result_ref: null,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T01:00:00Z',
  }
  function renderCoverageTasks(extra: {
    job?: import('@/lib/research/types').ResearchJob
    jobDetails?: Record<string, { status: 'idle' | 'loading' | 'ready' | 'denied' | 'error'; job: import('@/lib/research/types').ResearchJob | null }>
    onCoverageRetry?: (jobId: string) => Promise<boolean>
  }) {
    const job = extra.job ?? (coverageDetail as unknown as import('@/lib/research/types').ResearchJob)
    return render(
      <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
        <TargetRightPane
          kind="tasks"
          onClose={vi.fn()}
          citationPreview={null}
          sourceId={null}
          sessions={null}
          activeRef={null}
          onOpenSession={vi.fn()}
          onNewSession={vi.fn()}
          onAskThisSource={vi.fn()}
          jobs={[job]}
          jobDetails={extra.jobDetails as never}
          onCoverageRetry={extra.onCoverageRetry}
          canPinSingleSource={false}
          readerReady={false}
          onOpenCitationOriginal={vi.fn()}
          onOpenSourceOriginal={vi.fn()}
        />
      </TargetNotesWorkspaceContext.Provider>,
    )
  }

  const coverageDetail = {
    ...baseJob,
    job_type: 'research_coverage',
    status: 'running',
    coverage: {
      synthesis_scope: 'all_selected',
      contract_version: 'v1',
      execution_plan_version: 'v2',
      prompt_bundle_version: 'v1',
      generation_id: 'gen_1',
      target_units: [
        {
          ordinal: 0, source_id: 'src-1', document_id: 'doc-ok', document_revision: 'v1',
          state: 'analyzed', failure_code: null, failure_reason: null, failure_detail: null,
          citation_count: 2, evidence_state: 'citable', chunk_count: 3, token_estimate: 100,
        },
        {
          ordinal: 1, source_id: 'src-2', document_id: 'doc-later', document_revision: 'v1',
          state: 'not_processed', failure_code: 'document_not_ready', failure_reason: 'document_not_ready',
          failure_detail: null, citation_count: null, evidence_state: 'unknown', chunk_count: null, token_estimate: null,
        },
      ],
      target_progress: { requested: 2, analyzed: 1, failed: 0, not_processed: 1, running: 0 },
    },
    context_execution: {
      contract: 'context-execution-v1',
      current: {
        send: 'sent',
        reason: 'completed',
        modelCalls: 2,
        usage: { inputTokens: 10, outputTokens: 4, estimated: false },
        stageKey: 'per_doc_analysis',
      },
      task: { send: 'unknown', reason: 'unrecorded', modelCalls: null, usage: null, stageKey: null },
    },
  } as unknown as import('@/lib/research/types').ResearchJob

  it('详情落地后任务卡渲染逐篇状态与执行事实槽', () => {
    renderCoverageTasks({
      job: { ...coverageDetail, coverage: undefined } as never,
      jobDetails: { job_a: { status: 'ready', job: coverageDetail } },
    })
    expect(screen.getByTestId('coverage-job-details')).toBeInTheDocument()
    expect(screen.getByTestId('coverage-target-doc-ok')).toHaveTextContent('research.coverage.evidence.withCitations')
    expect(screen.getByTestId('coverage-target-doc-later')).toHaveTextContent('research.coverage.notProcessed')
    const slot = screen.getByTestId('coverage-execution-facts')
    expect(slot).toContainElement(screen.getByTestId('rdlens-target-task-coverage-execution'))
    expect(slot.textContent).toContain('research.execution.send.sent')
  })

  it('详情未回源 → 渲染同步中占位，不伪造逐篇状态', () => {
    renderCoverageTasks({
      job: { ...coverageDetail, coverage: undefined } as never,
    })
    expect(screen.getByTestId('coverage-syncing')).toBeInTheDocument()
    expect(screen.queryByTestId('coverage-target-units')).not.toBeInTheDocument()
  })

  it('刷新后卡仍可用：同一详情快照 rerender 仍渲染逐篇状态', () => {
    const job = { ...coverageDetail, coverage: undefined } as never
    const details = { job_a: { status: 'ready', job: coverageDetail } } as never
    const view = renderCoverageTasks({ job, jobDetails: details })
    expect(screen.getByTestId('coverage-target-units')).toBeInTheDocument()
    view.rerender(
      <TargetNotesWorkspaceContext.Provider value={fakeWorkspace()}>
        <TargetRightPane
          kind="tasks"
          onClose={vi.fn()}
          citationPreview={null}
          sourceId={null}
          sessions={null}
          activeRef={null}
          onOpenSession={vi.fn()}
          onNewSession={vi.fn()}
          onAskThisSource={vi.fn()}
          jobs={[job]}
          jobDetails={details}
          canPinSingleSource={false}
          readerReady={false}
          onOpenCitationOriginal={vi.fn()}
          onOpenSourceOriginal={vi.fn()}
        />
      </TargetNotesWorkspaceContext.Provider>,
    )
    expect(screen.getByTestId('coverage-target-units')).toBeInTheDocument()
    expect(screen.getByTestId('coverage-target-doc-ok')).toBeInTheDocument()
  })

  it('详情被拒（denied）→ 不泄漏受限 coverage 段，只显示同步中', () => {
    renderCoverageTasks({
      job: { ...coverageDetail, coverage: undefined } as never,
      jobDetails: { job_a: { status: 'denied', job: null } },
    })
    expect(screen.getByTestId('job-detail-denied')).toBeInTheDocument()
    expect(screen.getByTestId('coverage-syncing')).toBeInTheDocument()
    expect(screen.queryByTestId('coverage-target-units')).not.toBeInTheDocument()
  })

  it('非 coverage 任务不渲染 CoverageJobDetails', () => {
    renderCoverageTasks({
      job: { ...baseJob, job_type: 'research_long', coverage: undefined } as never,
    })
    expect(screen.queryByTestId('coverage-job-details')).not.toBeInTheDocument()
  })

  // #1502 P8 修复：[Med] 目标壳「重试」曾接详情回源（ready 短路且恒 true），
  // 计费确认后实质不发 retry。这里锁定真实 retryCoverage 回调被调用，且
  // 返回 false 时如实报错，不再静默 false→true。
  const unknownDetail = {
    ...coverageDetail,
    status: 'failed',
    coverage: {
      ...(coverageDetail.coverage as unknown as Record<string, unknown>),
      generation: { generation_id: 'gen_1', state: 'outcome_unknown', failure_code: null },
    },
  } as unknown as import('@/lib/research/types').ResearchJob

  it('outcome_unknown 重试走唯一 controller 的真实 retryCoverage；false 如实报错', async () => {
    const retry = vi.fn<(jobId: string) => Promise<boolean>>(async () => false)
    jobsStub.retryCoverage = retry
    try {
      renderCoverageTasks({
        job: { ...unknownDetail, coverage: undefined } as never,
        jobDetails: { job_a: { status: 'ready', job: unknownDetail } },
      })
      fireEvent.click(screen.getByTestId('coverage-retry-trigger'))
      fireEvent.click(await screen.findByTestId('coverage-retry-confirm'))
      await waitFor(() => expect(retry).toHaveBeenCalledWith('job_a'))
      // 失败提示在计费确认框关闭后仍可见（不再静默 false→true）。
      expect(await screen.findByTestId('coverage-retry-error')).toHaveTextContent(
        'research.coverage.retryFailed',
      )
    } finally {
      jobsStub.retryCoverage = undefined
    }
  })

  it('controller 未提供 retryCoverage（Admin 只读/未就绪）→ 不渲染重试入口', () => {
    jobsStub.retryCoverage = undefined
    renderCoverageTasks({
      job: { ...unknownDetail, coverage: undefined } as never,
      jobDetails: { job_a: { status: 'ready', job: unknownDetail } },
    })
    expect(screen.getByTestId('coverage-outcome-unknown')).toBeInTheDocument()
    expect(screen.queryByTestId('coverage-retry-trigger')).not.toBeInTheDocument()
  })
})
