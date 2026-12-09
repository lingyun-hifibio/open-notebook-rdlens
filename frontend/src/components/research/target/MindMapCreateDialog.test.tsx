/**
 * #1482 PR6 follow-up P1-1：创建对话框不再依赖全局选材。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { MindMapCreateDialog } from './MindMapCreateDialog'

const state = vi.hoisted(() => ({
  modelId: 'm1' as string | null,
  consentCancelled: false,
  sources: [
    { source_id: 'src_ready', document_id: 'doc_ready', document_version: 'v1', status: 'ready' },
    { source_id: 'src_pending', document_id: 'doc_pending', document_version: 'v1', status: 'pending' },
    { source_id: 'src_stale', document_id: 'doc_stale', document_version: 'v1', status: 'stale' },
  ] as Array<Record<string, unknown>>,
  sourcesLoading: false,
  createMindMap: vi.fn(async (input: Record<string, unknown>) => {
    void input
    return ({
    ok: true as const,
    jobId: 'job_created',
  })
  }),
  registerJob: vi.fn(),
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key} ${Object.values(opts).join(' ')}` : key,
    language: 'zh-CN',
  }),
}))

vi.mock('@/lib/hooks/use-research', () => ({
  useResearchSources: () => ({
    data: state.sourcesLoading ? undefined : { items: state.sources },
    isLoading: state.sourcesLoading,
    isSuccess: !state.sourcesLoading,
    isError: false,
  }),
}))

vi.mock('@/lib/hooks/use-research-global-model', () => ({
  useResearchGlobalModel: () => ({
    canExecute: state.modelId !== null,
    blockedReason: 'none',
    confirmedModelId: state.modelId,
    confirmedModelIsExternal: state.modelId !== null,
    runGuarded: async <T,>(operation: (modelId: string) => Promise<T>) =>
      state.consentCancelled || state.modelId === null ? undefined : operation(state.modelId),
  }),
}))

vi.mock('../ResearchJobsProvider', () => ({
  useResearchJobsController: () => ({
    createMindMap: state.createMindMap,
    registerJob: state.registerJob,
  }),
}))

function dialogElement(
  props: Partial<React.ComponentProps<typeof MindMapCreateDialog>>,
  onOpenChange: (open: boolean) => void,
  onCreated: (jobId: string) => void,
) {
  return (
    <MindMapCreateDialog
      open
      onOpenChange={onOpenChange}
      projectId="proj_1"
      onCreated={onCreated}
      {...props}
    />
  )
}

function renderDialog(
  props: Partial<React.ComponentProps<typeof MindMapCreateDialog>> = {},
) {
  const onOpenChange = vi.fn()
  const onCreated = vi.fn()
  const utils = render(dialogElement(props, onOpenChange, onCreated))
  return {
    onOpenChange,
    onCreated,
    rerender: (next: Partial<React.ComponentProps<typeof MindMapCreateDialog>> = {}) =>
      utils.rerender(dialogElement({ ...props, ...next }, onOpenChange, onCreated)),
  }
}

describe('MindMapCreateDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.modelId = 'm1'
    state.consentCancelled = false
    state.sourcesLoading = false
    state.sources = [
      { source_id: 'src_ready', document_id: 'doc_ready', document_version: 'v1', status: 'ready' },
      { source_id: 'src_pending', document_id: 'doc_pending', document_version: 'v1', status: 'pending' },
      { source_id: 'src_stale', document_id: 'doc_stale', document_version: 'v1', status: 'stale' },
    ]
  })

  it('selects ready/stale sources without reading any global selection', async () => {
    renderDialog()
    expect(screen.getByTestId('rdlens-mind-map-create-source-count').textContent).toContain('2')
    expect(screen.getByTestId('rdlens-mind-map-create-model').textContent).toContain('m1')
    // pending 资料不可选
    expect(screen.getByLabelText('doc_pending')).toHaveProperty('disabled', true)
    expect(screen.getByLabelText('doc_ready')).toHaveProperty('disabled', false)

    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(1))
    expect(state.createMindMap.mock.calls[0][0]).toMatchObject({
      sourceIds: ['src_ready', 'src_stale'],
      modelId: 'm1',
      responseLanguage: 'zh',
    })
    expect(state.registerJob).toHaveBeenCalledWith('job_created')
  })

  it('seeds default selection once sources finish loading from a cold cache', async () => {
    state.sourcesLoading = true
    const { rerender } = renderDialog()
    expect(screen.getByTestId('rdlens-mind-map-create-submit')).toHaveProperty('disabled', true)

    state.sourcesLoading = false
    rerender()
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-mind-map-create-source-count').textContent).toContain('2'),
    )
    expect(screen.getByTestId('rdlens-mind-map-create-submit')).toHaveProperty('disabled', false)
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).toHaveBeenCalledTimes(1))
    expect(state.createMindMap.mock.calls[0][0]).toMatchObject({
      sourceIds: ['src_ready', 'src_stale'],
      modelId: 'm1',
    })
  })

  it('keeps the dialog open and does no dispatch when consent is cancelled', async () => {
    state.consentCancelled = true
    const { onCreated } = renderDialog()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-submit'))
    await waitFor(() => expect(state.createMindMap).not.toHaveBeenCalled())
    expect(onCreated).not.toHaveBeenCalled()
    expect(screen.getByTestId('rdlens-mind-map-create-dialog')).toBeDefined()
  })

  it('never dispatches without a confirmed external model', async () => {
    state.modelId = null
    renderDialog()
    const submit = screen.getByTestId('rdlens-mind-map-create-submit')
    expect(submit).toHaveProperty('disabled', true)
    fireEvent.click(submit)
    await waitFor(() => expect(state.createMindMap).not.toHaveBeenCalled())
  })

  it('honours an explicit blocked reason and empty source lists', () => {
    state.sources = []
    renderDialog({ blockedReason: 'project read-only' })
    expect(screen.getByTestId('rdlens-mind-map-create-dialog-blocked').textContent).toContain(
      'project read-only',
    )
    expect(screen.getByTestId('rdlens-mind-map-create-submit')).toHaveProperty('disabled', true)
  })

  it('cancels with zero POST', () => {
    const { onOpenChange, onCreated } = renderDialog()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-create-cancel'))
    expect(state.createMindMap).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
