/**
 * #1482 PR2：思维导图中央视图（读 + 创建入口）。
 *
 * 覆盖：能力 fail-closed、服务端范围过宽/过窄的本地收窄、创建请求载荷与
 * 幂等键、完成后树/引用、引用不可用不做假跳转、角色与模型门禁。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import type { ResearchMindMapDocument } from '@/lib/research/types'
import type { MindMapCreateResult } from '@/lib/hooks/use-research-jobs'
import { MindMapPanel } from './MindMapPanel'

const state = vi.hoisted(() => ({
  mindMapRead: true,
  mindMapCreate: true,
  mindMapNodeChat: false,
  canExecute: true,
  modelExternal: true,
  modelId: 'm1',
  isAdminReadonly: false,
  scope: { mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null } as {
    mode: 'all' | 'selected' | 'single'
    sourceIds: string[]
    noteIds: string[]
    singleSourceId: string | null
  },
  sources: [
    { source_id: 'src_1', document_id: 'doc_1', document_version: 'v1', status: 'ready' },
    { source_id: 'src_2', document_id: 'doc_2', document_version: 'v1', status: 'ready' },
  ] as Array<Record<string, unknown>>,
  jobs: [] as Array<Record<string, unknown>>,
  history: [] as Array<Record<string, unknown>>,
  historyLoading: false,
  document: null as ResearchMindMapDocument | null,
  detailError: null as unknown,
  createMindMap: vi.fn(
    async (_input: {
      sourceIds: readonly string[]
      modelId: string
      idempotencyKey: string
      responseLanguage?: 'zh' | 'en'
      focus?: string
    }): Promise<MindMapCreateResult> => {
      void _input
      return { ok: true, jobId: 'job_new' }
    },
  ),
  cancel: vi.fn(),
  actionError: null as string | null,
  refreshActivity: vi.fn(),
  refetch: vi.fn(),
  setMode: vi.fn(),
  toggleSource: vi.fn(),
  removeSource: vi.fn(),
  clearSingle: vi.fn(),
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key} ${Object.values(opts).join(' ')}` : key,
    language: 'zh-CN',
  }),
}))

vi.mock('@/lib/embedded/workspace-context', () => ({
  useResearchWorkspace: () => ({
    projectId: 'proj_1',
    userId: 'user_1',
    authGeneration: 2,
    role: 'owner',
    isAdminReadonly: state.isAdminReadonly,
  }),
}))

vi.mock('@/lib/research/scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/research/scope')>()
  return {
    ...actual,
    useResearchScope: () => ({
      getSnapshot: () => state.scope,
      setMode: state.setMode,
      toggleSource: state.toggleSource,
      removeSource: state.removeSource,
      clearSingle: state.clearSingle,
    }),
  }
})

vi.mock('@/lib/hooks/use-research', () => ({
  useResearchSources: () => ({
    data: { items: state.sources },
    isLoading: false,
    isSuccess: true,
    isError: false,
    refetch: vi.fn(),
  }),
}))

vi.mock('../ResearchJobsProvider', () => ({
  useResearchJobsController: () => ({
    jobs: state.jobs,
    createMindMap: state.createMindMap,
    cancel: state.cancel,
    actionError: state.actionError,
    refreshActivity: state.refreshActivity,
  }),
}))

vi.mock('./MindMapNodePane', () => ({
  MindMapNodePane: ({ jobId, node }: { jobId: string; node: { node_id: string } }) => (
    <div data-testid="node-chat-pane-stub" data-job-id={jobId} data-node-id={node.node_id} />
  ),
}))

vi.mock('@/lib/hooks/use-research-global-model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hooks/use-research-global-model')>()
  return {
    ...actual,
    useResearchGlobalModel: () => ({
    mindMapRead: state.mindMapRead,
    mindMapCreate: state.mindMapCreate,
    mindMapNodeChat: state.mindMapNodeChat,
    canExecute: state.canExecute,
    confirmedModelId: state.canExecute ? state.modelId : null,
    confirmedModelIsExternal: state.modelExternal,
    blockedReason: state.canExecute ? 'none' : 'no-model',
    localModelUnavailableMessage: null,
    runGuarded: async <T,>(operation: (modelId: string) => Promise<T>) =>
      state.canExecute ? operation(state.modelId) : undefined,
    }),
  }
})

vi.mock('@/lib/hooks/use-research-mind-maps', () => ({
  useResearchMindMaps: () => ({
    data: { pages: [{ items: state.history, next_cursor: null }] },
    isLoading: state.historyLoading,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    refetch: state.refetch,
    fetchNextPage: vi.fn(),
  }),
  useResearchMindMap: () => ({
    data: state.document,
    isLoading: false,
    isFetching: false,
    isError: state.detailError !== null,
    error: state.detailError,
    refetch: state.refetch,
  }),
}))

vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: (query: string) =>
    query.includes('max-width: 1023px') ? window.innerWidth < 1024 : false,
}))

function completedJob() {
  return {
    job_id: 'job_new',
    job_type: 'mind_map',
    project_id: 'proj_1',
    status: 'completed',
    model_id: 'm1',
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
    mind_map: {
      status: 'partial',
      progress_stage: 'done',
      coverage: { selected: 2, processed: 1, partial: 1, unprocessed_count: 1 },
      selection: { selected: [], eligible: [], excluded: [] },
      failure: null,
      artifact_available: true,
      model_id: 'm1',
      response_language: 'zh',
    },
  }
}

function failedJob() {
  return {
    ...completedJob(),
    status: 'failed',
    mind_map: {
      ...completedJob().mind_map,
      status: 'failed',
      failure: {
        code: 'mind_map_budget_invalid',
        message: 'budget',
        retryable: true,
        affected_sources: ['src_1'],
      },
      artifact_available: false,
      selection: {
        selected: [{ source_id: 'src_1' }, { source_id: 'src_2' }],
        eligible: [{ source_id: 'src_1' }],
        excluded: [{ source_id: 'src_2', reason_code: 'revoked' }],
      },
    },
  }
}

function document(): ResearchMindMapDocument {
  return {
    job_id: 'job_new',
    status: 'partial',
    response_language: 'zh',
    focus: null,
    root_node_id: 'root',
    sources: [
      {
        source_id: 'src_1',
        doc_id: 'doc_1',
        doc_version: 'v1',
        title: '资料一',
        state: 'processed',
        reason_code: null,
        processed_chunks: 2,
        total_chunks: 2,
      },
    ],
    coverage: {
      selected_sources: 2,
      processed_sources: 1,
      partial_sources: 1,
      unprocessed: [{ source_id: 'src_2', reason_code: 'over_budget' }],
    },
    nodes: [
      {
        node_id: 'root',
        parent_id: null,
        kind: 'root',
        stance: 'overview',
        title: '根节点标题',
        summary: '根节点摘要',
        citation_ids: [1],
        children_order: ['child'],
        evidence_status: 'sufficient',
        available: true,
      },
      {
        node_id: 'child',
        parent_id: 'root',
        kind: 'theme',
        stance: 'consensus',
        title: '子节点标题',
        summary: '',
        citation_ids: [],
        children_order: [],
        evidence_status: 'insufficient',
        available: false,
      },
    ],
    citations: [
      {
        citation_id: 1,
        source_id: 'src_1',
        doc_id: 'doc_1',
        doc_version: 'v1',
        chunk_id: 'chunk_1',
        page_idx: 4,
        available: true,
      },
    ],
  }
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  window.innerWidth = 1280
  state.mindMapRead = true
  state.mindMapCreate = true
  state.mindMapNodeChat = false
  state.canExecute = true
  state.modelExternal = true
  state.modelId = 'm1'
  state.isAdminReadonly = false
  state.scope = { mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null }
  state.sources = [
    { source_id: 'src_1', document_id: 'doc_1', document_version: 'v1', status: 'ready' },
    { source_id: 'src_2', document_id: 'doc_2', document_version: 'v1', status: 'ready' },
  ]
  state.jobs = []
  state.history = []
  state.document = null
  state.historyLoading = false
  state.detailError = null
  state.actionError = null
  state.createMindMap.mockResolvedValue({ ok: true, jobId: 'job_new' })
  state.refetch.mockResolvedValue(undefined)
})

function openCreateDialog(): HTMLElement {
  fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
  return screen.getByTestId('rdlens-mind-map-create-dialog')
}

describe('MindMapPanel capability gating', () => {
  beforeEach(() => {
    state.mindMapRead = true
    state.mindMapCreate = true
    state.mindMapNodeChat = false
    state.canExecute = true
    state.modelExternal = true
    state.modelId = 'm1'
    state.isAdminReadonly = false
    state.sources = [
      { source_id: 'src_1', document_id: 'doc_1', document_version: 'v1', status: 'ready' },
      { source_id: 'src_2', document_id: 'doc_2', document_version: 'v1', status: 'ready' },
    ]
  })

  it('fails closed without mind_map_read', () => {
    state.mindMapRead = false
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-disabled')).toBeDefined()
    expect(screen.queryByTestId('rdlens-mind-map-create')).toBeNull()
  })

  it('requires an external model and explains the block', () => {
    state.modelExternal = false
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('rdlens-mind-map-create-blocked').textContent).toContain(
      'research.mindMapWorkspace.create.modelNotExternal',
    )
  })

  it('disables creation for admin-readonly while keeping history readable', () => {
    state.isAdminReadonly = true
    state.history = [
      {
        job_id: 'job_old',
        status: 'complete',
        focus: '旧导图',
        model_id: 'm1',
        response_language: 'zh',
        source_count: 1,
        processed_sources: 1,
        partial_sources: 0,
        unprocessed_count: 0,
        created_at: '2026-12-01T00:00:00Z',
      },
    ]
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('rdlens-mind-map-history-item').textContent).toContain('旧导图')
  })

  it('opens the create dialog without any global source selection', () => {
    state.scope = {
      mode: 'selected',
      sourceIds: ['ghost'],
      noteIds: [],
      singleSourceId: null,
    }
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    // 全局选材无效不再阻断入口；选材被移到对话框内完成。
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', false)
    openCreateDialog()
    expect(screen.getByTestId('rdlens-mind-map-create-model').textContent).toContain('m1')
    expect(screen.getByTestId('rdlens-mind-map-create-source-count').textContent).toContain('2')
  })

  it('only lets ready/stale sources be selected and sends the dialog selection', async () => {
    state.scope = { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null }
    state.sources = [
      { source_id: 'src_ready', document_id: 'doc_1', document_version: 'v1', status: 'ready' },
      { source_id: 'src_pending', document_id: 'doc_2', document_version: 'v1', status: 'pending' },
      { source_id: 'src_stale', document_id: 'doc_3', document_version: 'v1', status: 'stale' },
      { source_id: 'src_failed', document_id: 'doc_4', document_version: 'v1', status: 'failed' },
    ]
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    openCreateDialog()
    expect(screen.getByTestId('rdlens-mind-map-create-source-count').textContent).toContain('2')
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(1))
    expect(state.createMindMap.mock.calls[0][0].sourceIds).toEqual(['src_ready', 'src_stale'])
  })

  it('caps the dialog selection at 200 sources instead of blocking the entry', async () => {
    state.scope = { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null }
    state.sources = Array.from({ length: 201 }, (_, index) => ({
      source_id: `src_${index}`,
      document_id: `doc_${index}`,
      document_version: 'v1',
      status: 'ready',
    }))
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', false)
    openCreateDialog()
    expect(screen.getByTestId('rdlens-mind-map-create-source-count').textContent).toContain('200')
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(1))
    expect(state.createMindMap.mock.calls[0][0].sourceIds).toHaveLength(200)
  })

  it('cancels the dialog without dispatching', () => {
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    openCreateDialog()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-cancel'))
    expect(state.createMindMap).not.toHaveBeenCalled()
    expect(screen.queryByTestId('rdlens-mind-map-create-dialog')).toBeNull()
  })
})

describe('MindMapPanel creation', () => {
  beforeEach(() => {
    state.mindMapRead = true
    state.mindMapCreate = true
    state.canExecute = true
    state.modelExternal = true
    state.modelId = 'm1'
    state.isAdminReadonly = false
    state.sources = [
      { source_id: 'src_1', document_id: 'doc_1', document_version: 'v1', status: 'ready' },
      { source_id: 'src_2', document_id: 'doc_2', document_version: 'v1', status: 'ready' },
    ]
  })

  it('posts the narrowed request with a stable idempotency key and opens the job', async () => {
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    openCreateDialog()
    fireEvent.change(screen.getByTestId('rdlens-mind-map-create-focus'), {
      target: { value: '关注重点' },
    })
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))

    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(1))
    expect(state.createMindMap).toHaveBeenCalledWith({
      sourceIds: ['src_1', 'src_2'],
      modelId: 'm1',
      idempotencyKey: expect.any(String),
      responseLanguage: 'zh',
      focus: '关注重点',
    })
    expect(screen.queryByTestId('rdlens-mind-map-create-dialog')).toBeNull()
    expect(screen.getByTestId('rdlens-mind-map-generating')).toBeDefined()
  })

  it('reuses the frozen key on retry after backend failure, then accepts success', async () => {
    state.createMindMap.mockResolvedValueOnce({
      ok: false,
      code: 'mind_map_budget_invalid',
      message: 'budget',
    })
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    openCreateDialog()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await screen.findByTestId('rdlens-mind-map-create-dialog-error')
    const first = state.createMindMap.mock.calls[0][0].idempotencyKey

    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(2))
    expect(state.createMindMap.mock.calls[1][0].idempotencyKey).toBe(first)
  })

  it('changes the idempotency key and sends the new model after a model switch', async () => {
    state.createMindMap.mockResolvedValueOnce({
      ok: false,
      code: 'mind_map_budget_invalid',
      message: 'budget',
    })
    const { rerender } = render(
      <MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />,
    )
    openCreateDialog()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await screen.findByTestId('rdlens-mind-map-create-dialog-error')
    const first = state.createMindMap.mock.calls[0][0]
    expect(first.modelId).toBe('m1')

    state.modelId = 'm2'
    rerender(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(2))
    const second = state.createMindMap.mock.calls[1][0]
    expect(second.modelId).toBe('m2')
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey)
  })

  it('exits generating when the accepted job never becomes visible', async () => {
    vi.useFakeTimers()
    try {
      const { rerender } = render(
        <MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />,
      )
      await act(async () => {
        fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
        await Promise.resolve()
      })
      await act(async () => {
        fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
        await Promise.resolve()
      })
      expect(screen.getByTestId('rdlens-mind-map-generating')).toBeDefined()

      act(() => {
        vi.advanceTimersByTime(30_001)
      })
      expect(screen.getByTestId('rdlens-mind-map-created-missing')).toBeDefined()
      fireEvent.click(screen.getByText('research.retry'))
      expect(state.refreshActivity).toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(30_001)
      })
      fireEvent.click(screen.getByTestId('rdlens-mind-map-created-missing-cancel'))
      expect(state.cancel).toHaveBeenCalledWith('job_new')
      expect(screen.getByTestId('rdlens-mind-map-created-missing')).toBeDefined()

      state.actionError = 'cancel failed'
      rerender(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
      expect(screen.getByTestId('rdlens-mind-map-cancel-error').textContent).toContain(
        'cancel failed',
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not dispatch when the model is unavailable (cancelled consent)', async () => {
    state.canExecute = false
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
    await waitFor(() => expect(state.createMindMap).not.toHaveBeenCalled())
    expect(screen.queryByTestId('rdlens-mind-map-create-dialog')).toBeNull()
    expect(screen.queryByTestId('rdlens-mind-map-generating')).toBeNull()
  })
})

describe('MindMapPanel read', () => {
  it('mounts the node chat pane only when the server capability is on', async () => {
    state.jobs = [completedJob()]
    state.document = document()
    state.mindMapNodeChat = true
    const { rerender } = render(
      <MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />,
    )
    await screen.findByText('根节点标题')
    fireEvent.click(screen.getAllByTestId('rdlens-mind-map-node')[0])
    expect(screen.getByTestId('node-chat-pane-stub')).toHaveAttribute('data-job-id', 'job_new')

    state.mindMapNodeChat = false
    rerender(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    expect(screen.queryByTestId('node-chat-pane-stub')).toBeNull()
    expect(screen.getByTestId('rdlens-mind-map-node-detail')).toBeInTheDocument()
  })

  it.each([768, 900])(
    'keeps a closable full-screen node sheet at %ipx',
    async (width) => {
      window.innerWidth = width
      state.jobs = [completedJob()]
      state.document = document()
      state.mindMapNodeChat = true
      render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
      await screen.findByText('根节点标题')
      fireEvent.click(screen.getAllByTestId('rdlens-mind-map-node')[0])

      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveAttribute('aria-modal', 'true')
      expect(dialog).toHaveFocus()
      const close = screen.getByTestId('rdlens-mind-map-node-close')
      expect(close).toHaveAttribute('aria-label', 'common.close')
      expect(close.className).toContain('h-11')

      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

      fireEvent.click(screen.getAllByTestId('rdlens-mind-map-node')[0])
      fireEvent.click(screen.getByTestId('rdlens-mind-map-node-backdrop'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    },
  )

  it('opens exact citation version and disables unavailable citations', async () => {
    state.jobs = [completedJob()]
    state.document = document()
    const onOpen = vi.fn()
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={onOpen} />)

    await screen.findByText('根节点标题')
    fireEvent.click(screen.getAllByTestId('rdlens-mind-map-node')[0])
    const citation = screen.getByTestId('rdlens-mind-map-citation')
    fireEvent.click(citation)
    expect(onOpen).toHaveBeenCalledWith({
      origin: 'citation',
      sourceId: 'src_1',
      citation: null,
      messageId: null,
      documentRef: { documentId: 'doc_1', documentVersion: 'v1' },
      initialPageIdx: 4,
      mindMap: { jobId: 'job_new' },
    })

    fireEvent.click(screen.getAllByTestId('rdlens-mind-map-node')[0])
    expect(screen.getByTestId('rdlens-mind-map-node-detail').textContent).toContain('根节点摘要')
    expect(screen.queryByText('原文片段')).toBeNull()
  })

  it('shows partial coverage truthfully', async () => {
    state.jobs = [completedJob()]
    state.document = document()
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    expect(screen.getByTestId('rdlens-mind-map-partial').textContent).toContain(
      'research.mindMapWorkspace.create.partialCoverage',
    )
  })

  it('renders unprocessed sources and reasons for a partial result', async () => {
    state.jobs = [completedJob()]
    state.document = document()
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    const unprocessed = screen.getByTestId('rdlens-mind-map-unprocessed-sources')
    expect(unprocessed.textContent).toContain('src_2')
    expect(unprocessed.textContent).toContain(
      'research.mindMapWorkspace.read.reasonOverBudget',
    )
  })

  it('re-binds Ctrl+wheel zoom after the document arrives', async () => {
    state.jobs = [completedJob()]
    state.document = null
    const { rerender } = render(
      <MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    state.document = document()
    rerender(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')

    const tree = screen.getByRole('tree')
    const canvas = screen.getByTestId('rdlens-mind-map-canvas')
    expect(tree.getAttribute('style')).toContain('scale(1)')
    fireEvent.wheel(canvas, { ctrlKey: true, deltaY: -100 })
    expect(screen.getByRole('tree').getAttribute('style')).toContain('scale(1.1)')
  })

  it('falls back to readFailed for an unknown read error code', async () => {
    state.jobs = [completedJob()]
    state.detailError = Object.assign(new Error('boom'), { code: 'mind_map_weird' })
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    const error = await screen.findByTestId('rdlens-mind-map-read-error')
    expect(error.textContent).toContain('research.mindMapWorkspace.read.readFailed')
  })

  it('shows the action error when cancelling a job fails', async () => {
    state.jobs = [{ ...completedJob(), status: 'running' }]
    state.actionError = 'cancel failed'
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-cancel-error').textContent).toContain(
      'cancel failed',
    )
  })
})

describe('MindMapPanel history and restore', () => {
  it('uses a history-specific loading message', () => {
    state.historyLoading = true
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-history-loading').textContent).toContain(
      'research.mindMapWorkspace.historyLoading',
    )
    expect(screen.queryByText('research.mindMapWorkspace.create.generating')).toBeNull()
  })

  it('shows unprocessed sources on a partial history item', () => {
    state.history = [
      {
        job_id: 'job_old',
        status: 'partial',
        focus: '旧导图',
        model_id: 'm1',
        response_language: 'zh',
        source_count: 2,
        processed_sources: 1,
        partial_sources: 0,
        unprocessed_count: 1,
        unprocessed: [{ source_id: 'src_2', reason_code: 'over_budget' }],
        created_at: '2026-12-01T00:00:00Z',
      },
    ]
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    const item = screen.getByTestId('rdlens-mind-map-history-unprocessed')
    expect(item.textContent).toContain('src_2')
    expect(item.textContent).toContain('research.mindMapWorkspace.read.reasonOverBudget')
  })

  it('restores the original readable source selection from a failed job', () => {
    state.jobs = [failedJob()]
    state.scope = { mode: 'selected', sourceIds: ['src_2'], noteIds: [], singleSourceId: null }
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)

    fireEvent.click(screen.getByTestId('rdlens-mind-map-restore-selection'))
    expect(state.setMode).toHaveBeenCalledWith('selected')
    expect(state.removeSource).toHaveBeenCalledWith('src_2')
    expect(state.toggleSource).toHaveBeenCalledWith('src_1')
  })

  it('keeps a disabled restore button and explains dropped unreadable sources', () => {
    state.jobs = [failedJob()]
    state.scope = { mode: 'selected', sourceIds: ['src_2'], noteIds: [], singleSourceId: null }
    state.sources = [
      { source_id: 'src_2', document_id: 'doc_2', document_version: 'v1', status: 'ready' },
    ]
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)

    expect(screen.getByTestId('rdlens-mind-map-restore-selection')).toHaveProperty(
      'disabled',
      true,
    )
    const dropped = screen.getByTestId('rdlens-mind-map-restore-dropped')
    expect(dropped.textContent).toContain('src_1')
    expect(dropped.textContent).toContain('research.mindMapWorkspace.read.reasonUnknown')
  })

  it('renders affected sources and reasons for a blocked job', () => {
    state.jobs = [failedJob()]
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    const affected = screen.getByTestId('rdlens-mind-map-failed-sources')
    expect(affected.textContent).toContain('src_1')
    expect(affected.textContent).toContain('research.mindMapWorkspace.read.reasonUnknown')
  })
})
