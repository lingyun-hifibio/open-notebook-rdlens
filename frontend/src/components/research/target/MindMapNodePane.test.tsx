/**
 * #1482 PR4：节点侧栏会话面板交互/降级/引用回链。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MindMapNodeSessionController } from '@/lib/hooks/use-mind-map-node-session'
import type { ResearchMindMapDocument, ResearchMindMapNode } from '@/lib/research/types'
import { MindMapNodePane } from './MindMapNodePane'

const controller = {
  status: 'ready',
  turns: [],
  isStreaming: false,
  sessionId: 'sess_1',
  firstTurnState: 'accepted',
  needsFirstTurnRetry: false,
  recoveringFirstTurn: false,
  errorCode: null,
  canSend: true,
  send: vi.fn(async () => true),
  retryFirstTurn: vi.fn(async () => true),
  reload: vi.fn(),
} as unknown as MindMapNodeSessionController

vi.mock('@/lib/hooks/use-mind-map-node-session', () => ({
  useMindMapNodeSession: () => controller,
}))

vi.mock('../ResearchChatPanel', () => ({
  ResearchChatPanel: ({
    turns,
    onCitationJump,
  }: {
    turns: Array<{ id: string; content: string; citations: unknown[] }>
    onCitationJump?: (citation: unknown) => void
  }) => (
    <div data-testid="chat-panel-stub">
      <input data-testid="chat-input" />
      {turns.map((turn) => (
        <span key={turn.id}>{turn.content}</span>
      ))}
      {turns[0]?.citations[0] !== undefined ? (
        <button type="button" data-testid="stub-citation" onClick={() => onCitationJump?.(turns[0].citations[0])}>
          citation
        </button>
      ) : null}
    </div>
  ),
}))

const node = {
  node_id: 'node_1',
  title: 'Theme',
  summary: 'Summary',
  depth: 0,
  children_order: [],
  source_deps: ['src_1'],
  available: true,
} as unknown as ResearchMindMapNode

const document = {
  job_id: 'mmjob_1',
  status: 'completed',
  sources: [
    { source_id: 'src_1', doc_id: 'doc_1', title: 'Doc One' },
    { source_id: 'src_2', doc_id: 'doc_2', title: 'Doc Two' },
  ],
  coverage: { selected_sources: 2, processed_sources: 2, partial_sources: 0 },
  root_node_id: 'node_1',
  nodes: [node],
  citations: [],
} as unknown as ResearchMindMapDocument

function renderPane(onOpenExactVersion = vi.fn()) {
  render(
    <MindMapNodePane
      projectId="proj_1"
      jobId="mmjob_1"
      node={node}
      document={document}
      modelId="model-1"
      enabled
      onOpenExactVersion={onOpenExactVersion}
    />,
  )
  return onOpenExactVersion
}

describe('MindMapNodePane', () => {
  beforeEach(() => {
    Object.assign(controller, {
      status: 'ready',
      turns: [],
      isStreaming: false,
      needsFirstTurnRetry: false,
      recoveringFirstTurn: false,
      errorCode: null,
      canSend: true,
    })
    vi.clearAllMocks()
  })

  it('renders evidence sources and the empty conversation state', () => {
    renderPane()
    expect(screen.getByTestId('rdlens-mind-map-node-evidence')).toHaveTextContent('Doc One')
    expect(screen.getByTestId('rdlens-mind-map-node-evidence')).not.toHaveTextContent('Doc Two')
    expect(screen.getByTestId('rdlens-mind-map-node-chat-empty')).toBeInTheDocument()
    expect(screen.getByTestId('chat-panel-stub')).toBeInTheDocument()
  })

  it('shows loading until the binding/history resolves', () => {
    Object.assign(controller, { status: 'loading' })
    renderPane()
    expect(screen.getByTestId('rdlens-mind-map-node-chat-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-panel-stub')).toBeNull()
  })

  it('offers retry after a failed first turn and calls the same-key retry', () => {
    Object.assign(controller, { needsFirstTurnRetry: true })
    renderPane()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-node-chat-retry'))
    expect(controller.retryFirstTurn).toHaveBeenCalledTimes(1)
  })

  it('degrades to invalid binding with reload, not a chat composer', () => {
    Object.assign(controller, { status: 'invalid', errorCode: 'mind_map_binding_not_found' })
    renderPane()
    expect(screen.getByTestId('rdlens-mind-map-node-chat-invalid')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-panel-stub')).toBeNull()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-node-chat-reload'))
    expect(controller.reload).toHaveBeenCalledTimes(1)
  })

  it('opens citations at the exact document version with the mind-map job', () => {
    Object.assign(controller, {
      turns: [
        {
          id: 't1',
          content: 'answer',
          citations: [
            {
              citation_id: 'c1',
              claim: 'claim',
              doc_id: 'doc_1',
              doc_version: 'v3',
              page_idx: 2,
              confidence: 'high',
            },
          ],
        },
      ],
    })
    const onOpen = renderPane()
    fireEvent.click(screen.getByTestId('stub-citation'))
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: 'citation',
        sourceId: 'src_1',
        mindMap: { jobId: 'mmjob_1' },
        documentRef: { documentId: 'doc_1', documentVersion: 'v3' },
        initialPageIdx: 2,
      }),
    )
  })

  it('disables citation jump when the citation lacks an exact version', () => {
    Object.assign(controller, {
      turns: [
        {
          id: 't1',
          content: 'answer',
          citations: [
            { citation_id: 'c1', claim: 'claim', doc_id: 'doc_1', doc_version: undefined, page_idx: 1 },
          ],
        },
      ],
    })
    const onOpen = renderPane()
    fireEvent.click(screen.getByTestId('stub-citation'))
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('focuses the composer from the “ask” affordance', () => {
    renderPane()
    fireEvent.click(screen.getByTestId('rdlens-mind-map-node-chat-ask'))
    expect(screen.getByTestId('chat-input')).toHaveFocus()
  })
})
