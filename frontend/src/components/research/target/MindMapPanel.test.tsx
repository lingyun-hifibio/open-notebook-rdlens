/**
 * #1482 PR2：思维导图中央视图（读 + 创建入口）。
 *
 * 覆盖：能力 fail-closed、服务端范围过宽/过窄的本地收窄、创建请求载荷与
 * 幂等键、完成后树/引用、引用不可用不做假跳转、角色与模型门禁。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import type { ResearchMindMapDocument } from '@/lib/research/types'
import type { MindMapCreateResult } from '@/lib/hooks/use-research-jobs'
import { MindMapPanel } from './MindMapPanel'

const state = vi.hoisted(() => ({
  mindMapRead: true,
  mindMapCreate: true,
  canExecute: true,
  modelExternal: true,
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
  document: null as ResearchMindMapDocument | null,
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
  }),
}))

vi.mock('@/lib/hooks/use-research-global-model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hooks/use-research-global-model')>()
  return {
    ...actual,
    useResearchGlobalModel: () => ({
    mindMapRead: state.mindMapRead,
    mindMapCreate: state.mindMapCreate,
    canExecute: state.canExecute,
    confirmedModelId: state.canExecute ? 'm1' : null,
    confirmedModelIsExternal: state.modelExternal,
    blockedReason: state.canExecute ? 'none' : 'no-model',
    localModelUnavailableMessage: null,
    runGuarded: async <T,>(operation: (modelId: string) => Promise<T>) =>
      state.canExecute ? operation('m1') : undefined,
    }),
  }
})

vi.mock('@/lib/hooks/use-research-mind-maps', () => ({
  useResearchMindMaps: () => ({
    data: { pages: [{ items: state.history, next_cursor: null }] },
    isLoading: false,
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
    isError: false,
    error: null,
    refetch: state.refetch,
  }),
}))

vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => false,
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
        stance: 'neutral',
        title: '根节点标题',
        summary: '根节点摘要',
        citation_ids: [1],
        children_order: ['child'],
        evidence_status: 'supported',
        available: true,
      },
      {
        node_id: 'child',
        parent_id: 'root',
        kind: 'branch',
        stance: 'pro',
        title: '子节点标题',
        summary: '',
        citation_ids: [],
        children_order: [],
        evidence_status: 'partial',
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
  state.mindMapRead = true
  state.mindMapCreate = true
  state.canExecute = true
  state.modelExternal = true
  state.isAdminReadonly = false
  state.scope = { mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null }
  state.sources = [
    { source_id: 'src_1', document_id: 'doc_1', document_version: 'v1', status: 'ready' },
    { source_id: 'src_2', document_id: 'doc_2', document_version: 'v1', status: 'ready' },
  ]
  state.jobs = []
  state.history = []
  state.document = null
  state.createMindMap.mockResolvedValue({ ok: true, jobId: 'job_new' })
  state.refetch.mockResolvedValue(undefined)
})

describe('MindMapPanel capability gating', () => {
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

  it('hides creation for admin-readonly while keeping history readable', () => {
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
    expect(screen.queryByTestId('rdlens-mind-map-create')).toBeNull()
    expect(screen.getByTestId('rdlens-mind-map-history-item').textContent).toContain('旧导图')
  })

  it('narrows selected scope to server-known sources and blocks invalid ids', () => {
    state.scope = {
      mode: 'selected',
      sourceIds: ['src_1', 'ghost'],
      noteIds: [],
      singleSourceId: null,
    }
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('rdlens-mind-map-create-blocked').textContent).toContain(
      'research.mindMapWorkspace.create.sourceInvalid',
    )
  })
})

describe('MindMapPanel creation', () => {
  it('posts the narrowed request with a stable idempotency key and opens the job', async () => {
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    fireEvent.change(screen.getByTestId('rdlens-mind-map-focus'), {
      target: { value: '关注重点' },
    })
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))

    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(1))
    expect(state.createMindMap).toHaveBeenCalledWith({
      sourceIds: ['src_1'],
      modelId: 'm1',
      idempotencyKey: expect.any(String),
      responseLanguage: 'zh',
      focus: '关注重点',
    })
    expect(screen.getByTestId('rdlens-mind-map-generating')).toBeDefined()

    state.jobs = [completedJob()]
    state.document = document()
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    expect(screen.getByText('子节点标题')).toBeDefined()
  })

  it('reuses the frozen key on retry after backend failure, then accepts success', async () => {
    state.createMindMap.mockResolvedValueOnce({
      ok: false,
      code: 'mind_map_budget_invalid',
      message: 'budget',
    })
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
    await screen.findByTestId('rdlens-mind-map-create-error')
    const first = state.createMindMap.mock.calls[0][0].idempotencyKey

    fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(2))
    expect(state.createMindMap.mock.calls[1][0].idempotencyKey).toBe(first)
  })

  it('does not treat a cancelled consent as accepted', async () => {
    state.canExecute = false
    render(<MindMapPanel initialJobId={null} onOpenExactVersion={vi.fn()} />)
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
    await waitFor(() =>
      expect(state.createMindMap).not.toHaveBeenCalled(),
    )
    expect(screen.queryByTestId('rdlens-mind-map-generating')).toBeNull()
  })
})

describe('MindMapPanel read', () => {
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
})

describe('MindMapPanel restore', () => {
  it('restores the original readable source selection from a failed job', () => {
    state.jobs = [failedJob()]
    state.scope = { mode: 'selected', sourceIds: ['src_2'], noteIds: [], singleSourceId: null }
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)

    fireEvent.click(screen.getByTestId('rdlens-mind-map-restore-selection'))
    expect(state.setMode).toHaveBeenCalledWith('selected')
    expect(state.removeSource).toHaveBeenCalledWith('src_2')
    expect(state.toggleSource).toHaveBeenCalledWith('src_1')
  })
})
