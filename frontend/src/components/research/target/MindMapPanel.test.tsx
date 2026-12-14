/**
 * #1482 PR2：思维导图中央视图（读 + 创建入口）。
 *
 * 覆盖：能力 fail-closed、服务端范围过宽/过窄的本地收窄、创建请求载荷与
 * 幂等键、完成后树/引用、引用不可用不做假跳转、角色与模型门禁。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { fitMindMapView } from '@/lib/research/mind-map-layout'
import type { ResearchMindMapDocument } from '@/lib/research/types'
import type { MindMapCreateResult } from '@/lib/hooks/use-research-jobs'
import { MindMapPanel, stepManualScale } from './MindMapPanel'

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
  // 按 max-width 查询真实判断：767px 决定画布/大纲布局，1023px 决定全屏 sheet。
  useMediaQuery: (query: string) => {
    const maxWidth = /max-width:\s*(\d+)px/.exec(query)
    return maxWidth !== null && window.innerWidth <= Number(maxWidth[1])
  },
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
        children_order: ['grandchild'],
        evidence_status: 'insufficient',
        available: false,
      },
      {
        node_id: 'grandchild',
        parent_id: 'child',
        kind: 'point',
        stance: 'consensus',
        title: '孙节点标题',
        summary: '孙节点摘要',
        citation_ids: [],
        children_order: [],
        evidence_status: 'sufficient',
        available: true,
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

/** 同一 job 的第二个 generation：根下面挂两个分支，c2 还有一个隐藏孙节点。 */
function documentWithGenerationTwo(): ResearchMindMapDocument {
  return {
    ...document(),
    generation_id: 'gen_2',
    root_node_id: 'root_2',
    nodes: [
      {
        node_id: 'root_2',
        parent_id: null,
        kind: 'root',
        stance: 'overview',
        title: '第二代根节点',
        summary: '',
        citation_ids: [],
        children_order: ['c1', 'c2'],
        evidence_status: 'sufficient',
        available: true,
      },
      {
        node_id: 'c1',
        parent_id: 'root_2',
        kind: 'theme',
        stance: 'consensus',
        title: '新分支一',
        summary: '',
        citation_ids: [],
        children_order: [],
        evidence_status: 'sufficient',
        available: true,
      },
      {
        node_id: 'c2',
        parent_id: 'root_2',
        kind: 'theme',
        stance: 'consensus',
        title: '新分支二',
        summary: '',
        citation_ids: [],
        children_order: ['g2'],
        evidence_status: 'sufficient',
        available: true,
      },
      {
        node_id: 'g2',
        parent_id: 'c2',
        kind: 'point',
        stance: 'consensus',
        title: '第二代孙节点',
        summary: '',
        citation_ids: [],
        children_order: [],
        evidence_status: 'sufficient',
        available: true,
      },
    ],
  }
}

/** 另一个 job 的文档（切换 job 场景）：根 + 两个叶子子节点。 */
function completedJobB() {
  return { ...completedJob(), job_id: 'job_b' }
}

function documentForJobB(): ResearchMindMapDocument {
  return {
    ...document(),
    job_id: 'job_b',
    generation_id: 'gen_b',
    root_node_id: 'root_b',
    nodes: [
      {
        node_id: 'root_b',
        parent_id: null,
        kind: 'root',
        stance: 'overview',
        title: '新任务根节点',
        summary: '',
        citation_ids: [],
        children_order: ['b1', 'b2'],
        evidence_status: 'sufficient',
        available: true,
      },
      {
        node_id: 'b1',
        parent_id: 'root_b',
        kind: 'theme',
        stance: 'consensus',
        title: '新任务分支一',
        summary: '',
        citation_ids: [],
        children_order: [],
        evidence_status: 'sufficient',
        available: true,
      },
      {
        node_id: 'b2',
        parent_id: 'root_b',
        kind: 'theme',
        stance: 'consensus',
        title: '新任务分支二',
        summary: '',
        citation_ids: [],
        children_order: [],
        evidence_status: 'sufficient',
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

afterEach(() => {
  // 只还原 spy（viewport 尺寸、matchMedia 等），不影响 vi.fn 工厂 mock 的队列/历史。
  vi.restoreAllMocks()
  // ResizeObserver 桩（见 installResizeObserverStub）也必须还原，避免泄漏到后续用例。
  vi.unstubAllGlobals()
})

function openCreateDialog(): HTMLElement {
  fireEvent.click(screen.getByTestId('rdlens-mind-map-create'))
  return screen.getByTestId('rdlens-mind-map-create-dialog')
}

/** 可见节点按钮（节点被折叠/移除时返回 null）。 */
function visibleNode(nodeId: string): HTMLElement | null {
  return (
    screen
      .queryAllByTestId('rdlens-mind-map-node')
      .find((element) => element.getAttribute('data-mind-map-node') === nodeId) ?? null
  )
}

function requireNode(nodeId: string): HTMLElement {
  const element = visibleNode(nodeId)
  if (element === null) throw new Error(`node ${nodeId} is not rendered`)
  return element
}

/** 节点所在 `<li>` 上的折叠按钮（桌面画布与窄屏大纲结构一致：都在同一 li 内）。 */
function nodeToggle(nodeId: string): HTMLElement {
  const toggle = requireNode(nodeId)
    .closest('li')
    ?.querySelector<HTMLElement>('[data-testid="rdlens-mind-map-toggle"]')
  if (toggle === undefined || toggle === null) {
    throw new Error(`node ${nodeId} has no collapse toggle`)
  }
  return toggle
}

/** 画布节点层的绝对定位 `left`（px）。 */
function nodeLeft(nodeId: string): number {
  const layer = requireNode(nodeId).closest<HTMLElement>('li[data-mind-map-node-layer]')
  if (layer === null) throw new Error(`node ${nodeId} is not on the canvas layer`)
  return Number.parseFloat(layer.style.left)
}

function visibleEdges(): string[] {
  return screen
    .queryAllByTestId('rdlens-mind-map-edge')
    .map((edge) => `${edge.getAttribute('data-edge-from')}->${edge.getAttribute('data-edge-to')}`)
}

function viewportTransform(): string {
  return screen.getByTestId('rdlens-mind-map-viewport').style.transform
}

/** jsdom 不布局：显式伪造画布容器尺寸，触发面板的首次 fit。 */
function mockViewportSize(width: number, height: number): void {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height)
}

/** 可变画布尺寸：模拟真实容器 resize（内容盒尺寸由 getter 实时读取）。 */
function mockMutableViewportSize(
  initialWidth: number,
  initialHeight: number,
): { setSize: (width: number, height: number) => void } {
  let width = initialWidth
  let height = initialHeight
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
  return {
    setSize(nextWidth: number, nextHeight: number): void {
      width = nextWidth
      height = nextHeight
    },
  }
}

/**
 * jsdom 没有 ResizeObserver；装一个可手动触发的桩，走 Tree 的真实上报路径：
 * `report()` 读当前 clientWidth/Height → `onViewportResize` → 面板同步写 ref。
 * 不能只 dispatch window resize —— 当前实现没有 window resize 兜底监听。
 */
function installResizeObserverStub(): { trigger: () => void } {
  const instances: ResizeObserverStub[] = []
  class ResizeObserverStub {
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      instances.push(this)
    }
    observe(): void {
      // 首帧尺寸由 Tree 的 report() 自行上报，这里无需额外动作。
    }
    unobserve(): void {
      // no-op
    }
    disconnect(): void {
      // no-op
    }
    fire(): void {
      this.callback([], this as unknown as ResizeObserver)
    }
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  return {
    trigger(): void {
      for (const instance of [...instances]) instance.fire()
    },
  }
}

/** 当前可见布局的包围盒（画布 svg 的 width/height 即 layout.bounds）。 */
function canvasBounds(): { width: number; height: number } {
  const svg = screen.getByTestId('rdlens-mind-map-viewport').querySelector('svg')
  if (svg === null) throw new Error('canvas svg is missing')
  return {
    width: Number(svg.getAttribute('width')),
    height: Number(svg.getAttribute('height')),
  }
}

/** 用可见布局的包围盒独立算出的期望 transform。 */
function expectedFitTransform(width: number, height: number): string {
  const fit = fitMindMapView(canvasBounds(), { width, height })
  return `translate(${fit.x}px, ${fit.y}px) scale(${fit.scale})`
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

    const canvas = screen.getByTestId('rdlens-mind-map-canvas')
    // jsdom 没有真实布局，clientWidth/Height=0 ⇒ 不做 fit，初始为 1:1。
    const viewport = screen.getByTestId('rdlens-mind-map-viewport')
    expect(viewport.style.transform).toContain('scale(1)')
    fireEvent.wheel(canvas, { ctrlKey: true, deltaY: -100 })
    expect(screen.getByTestId('rdlens-mind-map-viewport').style.transform).toContain('scale(1.1)')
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

describe('MindMapPanel desktop canvas', () => {
  beforeEach(() => {
    state.jobs = [completedJob()]
    state.document = document()
  })

  it('draws one edge per visible parent-child pair and keeps edges in sync with collapse', async () => {
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')

    expect(screen.getByTestId('rdlens-mind-map-canvas')).toHaveAttribute(
      'data-mind-map-layout',
      'canvas',
    )
    expect(screen.getByTestId('rdlens-mind-map-viewport')).toBeInTheDocument()
    // 首屏只展开根：root + child 可见，child 折叠 ⇒ 只有一条 root→child 连线。
    expect(screen.getAllByTestId('rdlens-mind-map-node')).toHaveLength(2)
    expect(visibleEdges()).toEqual(['root->child'])

    fireEvent.click(nodeToggle('child'))
    await screen.findByText('孙节点标题')
    expect(screen.getAllByTestId('rdlens-mind-map-node')).toHaveLength(3)
    expect(visibleEdges()).toEqual(['root->child', 'child->grandchild'])

    fireEvent.click(nodeToggle('child'))
    await waitFor(() => expect(visibleNode('grandchild')).toBeNull())
    expect(screen.getAllByTestId('rdlens-mind-map-node')).toHaveLength(2)
    expect(visibleEdges()).toEqual(['root->child'])
  })

  it('opens with only the root expanded and reveals a child on toggle', async () => {
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')

    expect(visibleNode('root')).not.toBeNull()
    expect(visibleNode('child')).not.toBeNull()
    expect(visibleNode('grandchild')).toBeNull()

    fireEvent.click(nodeToggle('child'))
    await screen.findByText('孙节点标题')
    expect(visibleNode('grandchild')).not.toBeNull()
  })

  it('offsets each depth by one 304px canvas column', async () => {
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    fireEvent.click(nodeToggle('child'))
    await screen.findByText('孙节点标题')

    expect(nodeLeft('root')).toBe(0)
    expect(nodeLeft('child')).toBe(304)
    expect(nodeLeft('grandchild')).toBe(608)
    expect(nodeLeft('grandchild') - nodeLeft('child')).toBe(304)
  })

  it('fits the canvas into the measured viewport when the document arrives', async () => {
    mockViewportSize(960, 700)
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')

    const transform = viewportTransform()
    expect(transform).toBe(expectedFitTransform(960, 700))
    // 初始值是 translate(0px, 0px)：非零平移证明 fit 真的执行过。
    expect(transform).not.toContain('translate(0px, 0px)')

    const scale = Number(/scale\(([^)]+)\)/.exec(transform)?.[1])
    expect(scale).toBeGreaterThan(0)
    expect(scale).toBeLessThanOrEqual(1)
    const bounds = canvasBounds()
    expect(bounds.width * scale).toBeLessThanOrEqual(960 - 64 + 0.001)
    expect(bounds.height * scale).toBeLessThanOrEqual(700 - 64 + 0.001)
  })

  it('resets back to the fitted transform after a manual zoom', async () => {
    mockViewportSize(960, 700)
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    const fitted = expectedFitTransform(960, 700)
    expect(viewportTransform()).toBe(fitted)

    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomIn'))
    expect(viewportTransform()).toContain('scale(1.1)')
    expect(viewportTransform()).not.toBe(fitted)

    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.resetView'))
    expect(viewportTransform()).toBe(fitted)
  })

  it('falls back to 1:1 when the viewport was never measured', async () => {
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    expect(viewportTransform()).toBe('translate(0px, 0px) scale(1)')

    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomOut'))
    expect(viewportTransform()).toContain('scale(0.9)')

    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.resetView'))
    expect(viewportTransform()).toBe('translate(0px, 0px) scale(1)')
  })

  it('keeps zoom and position when the node detail sidebar opens', async () => {
    mockViewportSize(960, 700)
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomIn'))
    const before = viewportTransform()
    expect(before).toContain('scale(1.1)')

    fireEvent.click(requireNode('root'))
    expect(screen.getByTestId('rdlens-mind-map-node-detail').textContent).toContain(
      '根节点摘要',
    )
    // 打开侧栏只换选中节点，不重置视图（transform 一字不变）。
    expect(viewportTransform()).toBe(before)
  })

  it('falls back to the outline list with summaries on narrow viewports', async () => {
    window.innerWidth = 600
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')

    const canvas = screen.getByTestId('rdlens-mind-map-canvas')
    expect(canvas).toHaveAttribute('data-mind-map-layout', 'outline')
    expect(screen.queryByTestId('rdlens-mind-map-viewport')).toBeNull()
    expect(screen.queryAllByTestId('rdlens-mind-map-edge')).toHaveLength(0)
    // 窄屏节点保留标题、摘要与不可读徽标。
    expect(screen.getByText('根节点摘要')).toBeInTheDocument()
    expect(screen.getAllByTestId('rdlens-mind-map-node-unavailable').length).toBeGreaterThan(0)

    // 首屏折叠规则与桌面一致，折叠按钮仍可用。
    const childItem = requireNode('child').closest('li')
    expect(childItem).toHaveAttribute('aria-expanded', 'false')
    expect(visibleNode('grandchild')).toBeNull()
    fireEvent.click(nodeToggle('child'))
    await screen.findByText('孙节点标题')
    expect(childItem).toHaveAttribute('aria-expanded', 'true')
  })

  // 回归测试（#1482 审查缺口）：下面 6 条都必须在“不修复”的实现上失败。

  it('真实容器 resize 不重新 fit：尺寸变化不得改变已适配的 transform', async () => {
    // 防回归点：自动 fit 每个 fitKey 只执行一次；ResizeObserver 上报只更新
    // 容器尺寸，绝不能重算 fit 抢走用户当前的缩放/平移。
    const viewport = mockMutableViewportSize(960, 700)
    const observer = installResizeObserverStub()
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    // 初始 fit 手算：bounds 544×72、视口 960×700、padding 32、scale 封顶 1：
    // x=(960-544)/2=208，y=(700-72)/2=314。
    expect(viewportTransform()).toBe('translate(208px, 314px) scale(1)')
    const fitted = viewportTransform()

    // 变宽：走 MindMapTree.report → onViewportResize → 面板同步写 viewportSizeRef。
    act(() => {
      viewport.setSize(1200, 800)
      observer.trigger()
    })
    expect(viewportTransform()).toBe(fitted)

    // 变窄。
    act(() => {
      viewport.setSize(700, 500)
      observer.trigger()
    })
    expect(viewportTransform()).toBe(fitted)

    // 同时派发 window resize：实现没有 window resize 兜底监听，也不得借此重 fit。
    act(() => {
      viewport.setSize(640, 480)
      window.dispatchEvent(new Event('resize'))
    })
    expect(viewportTransform()).toBe(fitted)
  })

  it('同 job 同 generation 重新取回文档时不重置折叠与缩放', async () => {
    // 防回归点：refetch 会换文档对象引用；只要 job_id + generation_id 不变，
    // fitKey 就不变，折叠状态与手动缩放必须原样保留。
    mockViewportSize(960, 700)
    state.document = { ...document(), generation_id: 'gen_1' }
    const { rerender } = render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    expect(viewportTransform()).toBe('translate(208px, 314px) scale(1)')

    fireEvent.click(nodeToggle('child'))
    await screen.findByText('孙节点标题')
    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomIn'))
    // 缩放只改 scale，平移保持 fit 值。
    expect(viewportTransform()).toBe('translate(208px, 314px) scale(1.1)')

    // 同一 job_id + generation_id 的新文档对象重新到达（refetch）。
    state.document = { ...document(), generation_id: 'gen_1' }
    rerender(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)

    expect(visibleNode('grandchild')).not.toBeNull()
    expect(nodeToggle('child').closest('li')).toHaveAttribute('aria-expanded', 'true')
    expect(viewportTransform()).toBe('translate(208px, 314px) scale(1.1)')
  })

  it('generation 变化时重置折叠并按新布局重新 fit', async () => {
    // 防回归点：新 generation = 新文档，折叠必须回到“只展开根”，视图必须按
    // 新布局重新 fit，不得沿用旧 generation 的折叠/缩放。
    mockViewportSize(900, 600)
    state.document = { ...document(), generation_id: 'gen_1' }
    const { rerender } = render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    expect(viewportTransform()).toBe('translate(178px, 264px) scale(1)')

    fireEvent.click(nodeToggle('child'))
    await screen.findByText('孙节点标题')
    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomIn'))
    expect(viewportTransform()).toContain('scale(1.1)')

    state.document = documentWithGenerationTwo()
    rerender(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('第二代根节点')

    // gen_2 首屏可见行 = root_2 + c1 + c2（两行子节点）：bounds 544×160。
    // 900×600 → raw=min((900-64)/544, (600-64)/160)=1.5368 → 封顶 1；
    // x=(900-544)/2=178，y=(600-160)/2=220。
    expect(viewportTransform()).toBe('translate(178px, 220px) scale(1)')
    expect(visibleNode('g2')).toBeNull()
    expect(nodeToggle('c2').closest('li')).toHaveAttribute('aria-expanded', 'false')
  })

  it('fit 结果等于手算常量（视口 336×100、bounds 544×72）', async () => {
    // 防回归点：fit 的 padding/下限/上限/居中公式不能漂移。期望值按公式手算
    // 后写死，不调用 fitMindMapView 自证。
    // 推导：fitPadding=32；
    //   rawScale = min((336-64)/544, (100-64)/72) = min(0.5, 0.5) = 0.5；
    //   0.5 ∈ [0.35, 1] → scale=0.5；
    //   x = (336 - 544*0.5)/2 = 32；y = (100 - 72*0.5)/2 = 32。
    mockViewportSize(336, 100)
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')

    expect(viewportTransform()).toBe('translate(32px, 32px) scale(0.5)')
  })

  it('M1：节点侧栏窄画布过期后，新 job 不得沿用旧尺寸 fit', async () => {
    // 防回归点：fit 必须读“当前”容器尺寸（viewportSizeRef）。document 变空
    // 时必须清零旧尺寸；否则 docA 开侧栏时的 454 宽会被当成 docB 的 fit 初值。
    const viewport = mockMutableViewportSize(454, 605)
    state.jobs = [completedJob()]
    state.document = document()
    const { rerender } = render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    // 打开节点侧栏（真实布局里画布被挤窄到 454）。
    fireEvent.click(requireNode('root'))
    expect(screen.getByTestId('rdlens-mind-map-node-detail')).toBeInTheDocument()
    // docA 在 454×605 的手算 fit：scale=min((454-64)/544,(605-64)/72)=0.7169117647058824；
    // x=(454-544*0.7169...)/2=32；y=(605-72*0.7169...)/2≈276.69。
    expect(viewportTransform()).toContain('scale(0.7169117647058824)')

    // 切 job：document 先变空（Tree 卸载），之后画布恢复全宽 774。
    state.jobs = [completedJob(), completedJobB()]
    state.document = null
    rerender(<MindMapPanel initialJobId="job_b" onOpenExactVersion={vi.fn()} />)
    expect(screen.queryByTestId('rdlens-mind-map-viewport')).toBeNull()
    viewport.setSize(774, 605)

    // docB 到达（bounds 544×160）：raw=min((774-64)/544,(605-64)/160)=1.305 → 封顶 1；
    // x=(774-544)/2=115，y=(605-160)/2=222.5。
    state.document = documentForJobB()
    rerender(<MindMapPanel initialJobId="job_b" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('新任务根节点')

    expect(viewportTransform()).toBe('translate(115px, 222.5px) scale(1)')
    // 未修复实现会沿用 454 得到 scale≈0.7169（而非 1）。
    expect(viewportTransform()).not.toContain('scale(0.7169117647058824)')
  })

  it('M3：fit scale 低于手动下限时 zoom out 不反向放大、zoom in 进入 0.6', async () => {
    // 防回归点：stepManualScale 的方向钳制。scale=0.35、delta=-0.1 时若只做
    // clamp 会得到 0.6（反向放大）；正确结果应保持 0.35。
    mockViewportSize(160, 640)
    render(<MindMapPanel initialJobId="job_new" onOpenExactVersion={vi.fn()} />)
    await screen.findByText('根节点标题')
    // 手算：rawScale=min((160-64)/544,(640-64)/72)≈0.176 → 钳到下限 0.35。
    expect(viewportTransform()).toContain('scale(0.35)')
    const fitted = viewportTransform()

    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomOut'))
    expect(viewportTransform()).toBe(fitted)

    fireEvent.click(screen.getByLabelText('research.mindMapWorkspace.read.zoomIn'))
    expect(viewportTransform()).toContain('scale(0.6)')

    // 纯函数方向语义（按钮与 Ctrl/Meta+wheel 共用同一函数）。
    expect(stepManualScale(0.35, -0.1)).toBe(0.35)
    expect(stepManualScale(0.35, 0.1)).toBe(0.6)
    expect(stepManualScale(0.65, -0.1)).toBe(0.6)
    expect(stepManualScale(1.95, 0.1)).toBe(2)
  })
})
