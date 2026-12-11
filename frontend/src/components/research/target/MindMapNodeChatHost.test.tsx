/**
 * #1482 PR6 follow-up P1-2：稳定 Host 验收。
 *
 * 关键路径：A→B→A 不 remount、草稿保留；两个槽都被流占用时 C 排队且
 * 不 abort；身份切换/离开视图统一卸载。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useRef } from 'react'

import type {
  ResearchMindMapDocument,
  ResearchMindMapNode,
} from '@/lib/research/types'
import {
  MindMapNodeChatHostProvider,
  useMindMapNodeChatHostOptional,
} from './MindMapNodeChatHost'
import type { MindMapNodeChatTarget } from './MindMapNodeChatHost'

const pane = vi.hoisted(() => ({
  mounts: {} as Record<string, number>,
  elements: {} as Record<string, HTMLElement | null>,
  streaming: {} as Record<string, boolean>,
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'zh-CN' }),
}))

vi.mock('./MindMapNodePane', () => ({
  MindMapNodePane: ({
    node,
    enabled,
    onStreamingChange,
  }: {
    node: ResearchMindMapNode
    enabled?: boolean
    onStreamingChange?: (streaming: boolean) => void
  }) => {
    const ref = useRef<HTMLDivElement>(null)
    useEffect(() => {
      const id = node.node_id
      pane.mounts[id] = (pane.mounts[id] ?? 0) + 1
      pane.elements[id] = ref.current
      return () => {
        pane.elements[id] = null
      }
    }, [node.node_id])
    return (
      <div
        ref={ref}
        data-testid={`pane-${node.node_id}`}
        data-enabled={enabled === false ? 'false' : 'true'}
      >
        <input data-testid={`draft-${node.node_id}`} defaultValue="" />
        <button
          type="button"
          data-testid={`toggle-stream-${node.node_id}`}
          onClick={() => {
            pane.streaming[node.node_id] = !pane.streaming[node.node_id]
            onStreamingChange?.(pane.streaming[node.node_id])
          }}
        >
          stream
        </button>
      </div>
    )
  },
}))

function target(nodeId: string): MindMapNodeChatTarget {
  return {
    jobId: 'job_1',
    nodeId,
    document: { job_id: 'job_1' } as ResearchMindMapDocument,
    node: { node_id: nodeId } as ResearchMindMapNode,
  }
}

function Harness() {
  const host = useMindMapNodeChatHostOptional()
  if (host === null) return null
  return (
    <div>
      <div ref={host.setViewport} data-testid="viewport" />
      <span data-testid="active-key">{host.activeKey ?? ''}</span>
      {['a', 'b', 'c'].map((nodeId) => (
        <button
          key={nodeId}
          type="button"
          data-testid={`open-${nodeId}`}
          onClick={() => host.openNode(target(nodeId))}
        >
          open {nodeId}
        </button>
      ))}
      <button
        type="button"
        data-testid="close-b"
        onClick={() => host.closeNode({ jobId: 'job_1', nodeId: 'b' })}
      >
        close b
      </button>
    </div>
  )
}

function renderHost(
  overrides: Partial<{ authGeneration: number; active: boolean; role: string }> = {},
) {
  return render(
    <MindMapNodeChatHostProvider
      projectId="proj_1"
      viewerId="user_1"
      role={overrides.role ?? 'owner'}
      authGeneration={overrides.authGeneration ?? 2}
      active={overrides.active ?? true}
      jobId="job_1"
      onOpenExactVersion={vi.fn()}
    >
      <Harness />
    </MindMapNodeChatHostProvider>,
  )
}

describe('MindMapNodeChatHost', () => {
  beforeEach(() => {
    pane.mounts = {}
    pane.elements = {}
    pane.streaming = {}
  })

  it('keeps A mounted across A→B→A and preserves the draft', async () => {
    renderHost()
    fireEvent.click(screen.getByTestId('open-a'))
    fireEvent.change(screen.getByTestId('draft-a'), { target: { value: 'A 的草稿' } })
    const firstElement = pane.elements.a

    fireEvent.click(screen.getByTestId('open-b'))
    fireEvent.click(screen.getByTestId('open-a'))

    await waitFor(() => expect(screen.getByTestId('active-key').textContent).toBe('job_1:a'))
    expect(pane.mounts.a).toBe(1)
    expect(pane.mounts.b).toBe(1)
    // 同一个 DOM 实例（未 remount），草稿还在。
    expect(pane.elements.a).toBe(firstElement)
    expect((screen.getByTestId('draft-a') as HTMLInputElement).value).toBe('A 的草稿')
    expect(screen.getByTestId('pane-a').closest('[data-surface-key]')?.getAttribute('data-surface-active')).toBe('true')
    expect(screen.getByTestId('pane-b').closest('[data-surface-key]')?.getAttribute('data-surface-active')).toBe('false')
  })

  it('queues C when both slots are streaming instead of aborting A/B', async () => {
    renderHost()
    fireEvent.click(screen.getByTestId('open-a'))
    fireEvent.click(screen.getByTestId('toggle-stream-a'))
    fireEvent.click(screen.getByTestId('open-b'))
    fireEvent.click(screen.getByTestId('toggle-stream-b'))

    fireEvent.click(screen.getByTestId('open-c'))
    expect(screen.getByTestId('rdlens-mind-map-node-chat-waiting')).toBeDefined()
    expect(screen.queryByTestId('pane-c')).toBeNull()
    expect(pane.mounts.a).toBe(1)
    expect(pane.mounts.b).toBe(1)
    // 排队时不再让右栏继续把 C 的选中态显示成 B 的面板。
    expect(screen.getByTestId('active-key').textContent).toBe('')
    expect(screen.getByTestId('pane-b').closest('[data-surface-key]')?.getAttribute('data-surface-active')).toBe('false')

    // A 变为闲置后只淘汰 A，B 的流不受影响。
    fireEvent.click(screen.getByTestId('toggle-stream-a'))
    await waitFor(() => expect(screen.getByTestId('pane-c')).toBeDefined())
    expect(pane.elements.a).toBeNull()
    expect(pane.mounts.b).toBe(1)
    expect(screen.getByTestId('active-key').textContent).toBe('job_1:c')
    expect(screen.queryByTestId('rdlens-mind-map-node-chat-waiting')).toBeNull()
  })

  it('closing one slot keeps the other hidden slot and its stream mounted', async () => {
    renderHost()
    fireEvent.click(screen.getByTestId('open-a'))
    fireEvent.click(screen.getByTestId('toggle-stream-a'))
    fireEvent.click(screen.getByTestId('open-b'))
    fireEvent.click(screen.getByTestId('toggle-stream-b'))

    fireEvent.click(screen.getByTestId('close-b'))
    expect(screen.queryByTestId('pane-b')).toBeNull()
    expect(pane.elements.a).not.toBeNull()
    expect(pane.mounts.a).toBe(1)
    expect(screen.getByTestId('active-key').textContent).toBe('')
    expect(pane.streaming.a).toBe(true)
  })

  it('disables node chat for admin readonly even when read entry is allowed', () => {
    renderHost({ role: 'admin_readonly' })
    fireEvent.click(screen.getByTestId('open-a'))
    expect(screen.getByTestId('pane-a').getAttribute('data-enabled')).toBe('false')
  })

  it('unbinds everything on auth generation change and when leaving the view', async () => {
    const { rerender } = renderHost()
    fireEvent.click(screen.getByTestId('open-a'))
    expect(screen.getByTestId('pane-a')).toBeDefined()

    rerender(
      <MindMapNodeChatHostProvider
        projectId="proj_1"
        viewerId="user_1"
        role="owner"
        authGeneration={3}
        active
        jobId="job_1"
        onOpenExactVersion={vi.fn()}
      >
        <Harness />
      </MindMapNodeChatHostProvider>,
    )
    await waitFor(() => expect(screen.queryByTestId('pane-a')).toBeNull())

    fireEvent.click(screen.getByTestId('open-a'))
    rerender(
      <MindMapNodeChatHostProvider
        projectId="proj_1"
        viewerId="user_1"
        role="owner"
        authGeneration={3}
        active={false}
        jobId="job_1"
        onOpenExactVersion={vi.fn()}
      >
        <Harness />
      </MindMapNodeChatHostProvider>,
    )
    await waitFor(() => expect(screen.queryByTestId('pane-a')).toBeNull())
  })
})
