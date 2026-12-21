import { describe, expect, it, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen } from '@testing-library/react'

import type { ResearchSessionRef } from '@/lib/research/session-contract'
import { createEditorState } from '@/lib/research/editor-machine'
import type {
  EditorSnapshot,
  ResearchConversationSnapshot,
  ResearchDraftGate,
  ResearchDraftGateReason,
} from '@/lib/research/types'
import {
  ResearchDraftComposer,
  deriveResearchDraftGate,
  researchDraftGateReasonKey,
} from './ResearchDraftComposer'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${String(opts.count ?? '')}` : key,
  }),
}))

const REF: ResearchSessionRef = {
  domain: 'research',
  kind: 'global',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
}

const IDLE_CONVERSATION: ResearchConversationSnapshot = {
  activeTurnId: null,
  phase: 'idle',
  isStreaming: false,
  isBusy: false,
}

function makeSnapshot(overrides: Partial<EditorSnapshot> = {}): EditorSnapshot {
  const base = createEditorState({
    ref: REF,
    writerId: 'writer-1',
    transportAvailable: true,
  })
  return { ...base, phase: 'ready', loading: false, ...overrides }
}

const ALLOWED: ResearchDraftGate = { allowed: true, reason: null }

function renderComposer(overrides: {
  snapshot?: EditorSnapshot | null
  gate?: ResearchDraftGate
  gateReasonText?: string | null
  conversation?: ResearchConversationSnapshot
  onDraftChange?: (text: string) => void
  onSend?: () => void
  onRetrySave?: () => void
  onRestoreDraft?: (writerId: string) => void
  selectionChip?: {
    readonly label: string
    readonly title?: string
    readonly onRemove: () => void
    readonly disabled?: boolean
  } | null
  compact?: boolean
} = {}) {
  const onDraftChange = overrides.onDraftChange ?? vi.fn()
  const onSend = overrides.onSend ?? vi.fn()
  const onRetrySave = overrides.onRetrySave ?? vi.fn()
  render(
    <ResearchDraftComposer
      editorSnapshot={
        overrides.snapshot === undefined ? makeSnapshot({ draftText: 'hello' }) : overrides.snapshot
      }
      conversationSnapshot={overrides.conversation ?? IDLE_CONVERSATION}
      gate={overrides.gate ?? ALLOWED}
      gateReasonText={overrides.gateReasonText ?? null}
      onDraftChange={onDraftChange}
      onSend={onSend}
      onRetrySave={onRetrySave}
      onRestoreDraft={overrides.onRestoreDraft}
      selectionChip={overrides.selectionChip ?? null}
      compact={overrides.compact}
    />,
  )
  return { onDraftChange, onSend, onRetrySave }
}

describe('ResearchDraftComposer', () => {
  it('C1 多行输入原样上抛（保留换行/首尾空白），不本地 trim', () => {
    const { onDraftChange } = renderComposer()

    const textarea = screen.getByTestId('chat-input')
    fireEvent.change(textarea, { target: { value: '  first line\nsecond line  ' } })

    expect(onDraftChange).toHaveBeenCalledTimes(1)
    expect(onDraftChange).toHaveBeenCalledWith('  first line\nsecond line  ')
  })

  it('C1 受控 value 来自 editor 快照（父层驱动）', () => {
    renderComposer({ snapshot: makeSnapshot({ draftText: 'from editor' }) })

    expect(screen.getByTestId('chat-input')).toHaveValue('from editor')
  })

  it('D1 点击发送只派发，不改写/不清空草稿', () => {
    const { onSend } = renderComposer({ snapshot: makeSnapshot({ draftText: 'keep me' }) })

    fireEvent.click(screen.getByTestId('chat-send'))

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('chat-input')).toHaveValue('keep me')
  })

  it('C2 Enter 发送，Shift+Enter 换行不发送', () => {
    const { onSend } = renderComposer()

    const textarea = screen.getByTestId('chat-input')
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('C2 IME 组合期间 Enter 不发送；compositionend 后的 Enter 才发送', () => {
    const { onSend } = renderComposer()

    const textarea = screen.getByTestId('chat-input')
    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.compositionEnd(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('C3 保存状态可见：dirty/saving/clean', () => {
    const { unmount } = render(
      <ResearchDraftComposer
        editorSnapshot={makeSnapshot({ draftText: 'x', dirty: true })}
        conversationSnapshot={IDLE_CONVERSATION}
        gate={ALLOWED}
        gateReasonText={null}
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onRetrySave={vi.fn()}
      />,
    )
    expect(screen.getByTestId('research-draft-save-state')).toHaveTextContent(
      'research.editor.unsavedDraft',
    )
    unmount()

    renderComposer({ snapshot: makeSnapshot({ draftText: 'x', saving: true }) })
    expect(screen.getByTestId('research-draft-save-state')).toHaveTextContent(
      'research.resultActions.saving',
    )

    renderComposer({ snapshot: makeSnapshot({ draftText: 'x' }) })
    const states = screen.getAllByTestId('research-draft-save-state')
    expect(states[states.length - 1]).toHaveTextContent('research.editor.saved')
  })

  it('C3 blocked / conflict / readonly 显示稳定状态文案', () => {
    renderComposer({ snapshot: makeSnapshot({ blocked: true }) })
    expect(screen.getByTestId('research-draft-save-state')).toHaveTextContent(
      'research.editor.blocked',
    )

    renderComposer({
      snapshot: makeSnapshot({ conflict: { kind: 'revision' } }),
    })
    const conflictStates = screen.getAllByTestId('research-draft-save-state')
    expect(conflictStates[conflictStates.length - 1]).toHaveTextContent(
      'research.errors.revisionChanged',
    )
  })

  it('C4 保存失败时提供重试保存动作入口', () => {
    const { onRetrySave } = renderComposer({
      snapshot: makeSnapshot({ saveFailure: { code: 'editor_write_failed', retryable: true } }),
    })

    fireEvent.click(screen.getByTestId('research-draft-save-retry'))
    expect(onRetrySave).toHaveBeenCalledTimes(1)
  })

  it('C5 门禁：save_failed 时发送禁用并显示原因，aria-describedby 指向原因', () => {
    renderComposer({
      snapshot: makeSnapshot({ saveFailure: { code: 'editor_write_failed', retryable: true } }),
      gate: { allowed: false, reason: 'save_failed' },
      gateReasonText: 'research.resultActions.saveFailed',
    })

    expect(screen.getByTestId('chat-send')).toBeDisabled()
    const hint = screen.getByTestId('research-draft-gate-hint')
    expect(hint).toHaveTextContent('research.resultActions.saveFailed')
    expect(hint).toHaveAttribute('role', 'alert')
    expect(screen.getByTestId('chat-input')).toHaveAttribute(
      'aria-describedby',
      hint.getAttribute('id'),
    )
  })

  it('C6 全部门禁原因都有非空文案映射（不得静默禁用）', () => {
    const reasons: ResearchDraftGateReason[] = [
      'runtime_unavailable',
      'editor_not_ready',
      'editor_unreadable',
      'submission_not_ready',
      'save_failed',
      'saving',
      'conflict',
      'blocked',
      'readonly',
      'invalidated',
      'oversize',
      'empty_draft',
      'scope_invalid',
      'turn_active',
    ]

    for (const reason of reasons) {
      const { unmount } = render(
        <ResearchDraftComposer
          editorSnapshot={makeSnapshot({ draftText: 'x' })}
          conversationSnapshot={IDLE_CONVERSATION}
          gate={{ allowed: false, reason }}
          gateReasonText={`gate:${reason}`}
          onDraftChange={vi.fn()}
          onSend={vi.fn()}
          onRetrySave={vi.fn()}
        />,
      )
      expect(screen.getByTestId('chat-send')).toBeDisabled()
      expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(`gate:${reason}`)
      unmount()
    }
  })

  it('C7 scope_invalid 时发送禁用并提示选择资料', () => {
    renderComposer({
      snapshot: makeSnapshot({ draftText: 'x', baseScope: { mode: 'selected', sourceIds: [], singleSourceId: null } }),
      gate: { allowed: false, reason: 'scope_invalid' },
      gateReasonText: 'research.layout.scope.selectItemRequired',
    })

    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.layout.scope.selectItemRequired',
    )
  })

  it('C8 本机草稿恢复候选提供恢复动作入口', () => {
    const onRestoreDraft = vi.fn()
    renderComposer({
      snapshot: makeSnapshot({
        restoreCandidates: [
          {
            writerId: 'writer-9',
            localVersion: 3,
            baseRevision: 2,
            savedAt: '2026-10-27T00:00:00Z',
            dirty: true,
          },
        ],
      }),
      onRestoreDraft,
    })

    fireEvent.click(screen.getByTestId('research-draft-restore'))
    expect(onRestoreDraft).toHaveBeenCalledWith('writer-9')
  })

  it('C9 无 editor 快照时显示运行时不可用原因且发送禁用', () => {
    renderComposer({
      snapshot: null,
      gate: { allowed: false, reason: 'runtime_unavailable' },
      gateReasonText: 'research.errors.internal',
    })

    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.errors.internal',
    )
  })

  it('C14 submission capability 未就绪 → submission_not_ready（§6.1 条件 2）', () => {
    const gate = deriveResearchDraftGate({
      editorSnapshot: makeSnapshot({ draftText: '问题', dirty: true }),
      conversationSnapshot: IDLE_CONVERSATION,
      submissionReady: false,
    })
    expect(gate).toEqual({ allowed: false, reason: 'submission_not_ready' })
  })

  it('C15 effective all 携带非空 Note → scope_invalid（§5.3/§6.1）', () => {
    const gate = deriveResearchDraftGate({
      editorSnapshot: makeSnapshot({
        draftText: '问题',
        dirty: true,
        baseScope: { mode: 'all', sourceIds: [], singleSourceId: null },
        noteIds: ['note_1'],
      }),
      conversationSnapshot: IDLE_CONVERSATION,
    })
    expect(gate).toEqual({ allowed: false, reason: 'scope_invalid' })
  })

  it('#1731 R12：all+Note 仅在后端协商 all_with_note=true 时放行', () => {
    const snapshot = makeSnapshot({
      draftText: '问题',
      dirty: true,
      baseScope: { mode: 'all', sourceIds: [], singleSourceId: null },
      noteIds: ['note_1'],
    })
    expect(
      deriveResearchDraftGate({
        editorSnapshot: snapshot,
        conversationSnapshot: IDLE_CONVERSATION,
        allWithNote: true,
      }),
    ).toEqual({ allowed: true, reason: null })
    expect(
      deriveResearchDraftGate({
        editorSnapshot: snapshot,
        conversationSnapshot: IDLE_CONVERSATION,
        allWithNote: false,
      }),
    ).toEqual({ allowed: false, reason: 'scope_invalid' })
  })
})

describe('ResearchDraftComposer · PR-4 修复轮（F5/N2/N4）', () => {
  function derive(text: string, overrides: Partial<EditorSnapshot> = {}) {
    return deriveResearchDraftGate({
      editorSnapshot: makeSnapshot({ draftText: text, dirty: true, ...overrides }),
      conversationSnapshot: IDLE_CONVERSATION,
    })
  }

  it('F5：未配对代理项禁发（高/低位），合法 emoji 不误判', () => {
    expect(derive('\uD800')).toEqual({ allowed: false, reason: 'invalid_text' })
    expect(derive('abc\uDC00')).toEqual({ allowed: false, reason: 'invalid_text' })
    expect(derive('合法 😀 emoji')).toEqual({ allowed: true, reason: null })
  })

  it('F5：派生文案使用 research.editor.invalidDraft 且发送禁用', () => {
    const snapshot = makeSnapshot({ draftText: '\uD800', dirty: true })
    const gate = deriveResearchDraftGate({
      editorSnapshot: snapshot,
      conversationSnapshot: IDLE_CONVERSATION,
    })
    expect(researchDraftGateReasonKey('invalid_text')).toBe('research.editor.invalidDraft')
    renderComposer({
      snapshot,
      gate,
      gateReasonText: researchDraftGateReasonKey(gate.reason ?? 'runtime_unavailable'),
    })
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.editor.invalidDraft',
    )
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })

  it('N2：gate 分支——runtime_unavailable/invalidated/readonly/blocked/conflict/saveFailed/saving/oversize/editor_not_ready/submission_not_ready/empty/scope_invalid/turn_active', () => {
    expect(deriveResearchDraftGate({ editorSnapshot: null, conversationSnapshot: IDLE_CONVERSATION }))
      .toEqual({ allowed: false, reason: 'runtime_unavailable' })
    expect(derive('问题', { invalidated: true })).toEqual({ allowed: false, reason: 'invalidated' })
    expect(derive('问题', { readOnly: true })).toEqual({ allowed: false, reason: 'readonly' })
    expect(derive('问题', { blocked: true })).toEqual({ allowed: false, reason: 'blocked' })
    expect(derive('问题', { conflict: { kind: 'revision' } })).toEqual({
      allowed: false,
      reason: 'conflict',
    })
    expect(derive('问题', { saveFailure: { code: 'editor_revision_conflict', retryable: true } }))
      .toEqual({ allowed: false, reason: 'save_failed' })
    expect(derive('问题', { saving: true })).toEqual({ allowed: false, reason: 'saving' })
    expect(derive('问题', { oversize: true })).toEqual({ allowed: false, reason: 'oversize' })
    expect(derive('问题', { phase: 'idle', loading: false })).toEqual({
      allowed: false,
      reason: 'editor_not_ready',
    })
    expect(derive('问题', { baseScope: null, singleSourceId: null })).toEqual({
      allowed: false,
      reason: 'scope_invalid',
    })
    expect(
      deriveResearchDraftGate({
        editorSnapshot: makeSnapshot({ draftText: '问题', dirty: true }),
        conversationSnapshot: { ...IDLE_CONVERSATION, isBusy: true, phase: 'busy' },
      }),
    ).toEqual({ allowed: false, reason: 'turn_active' })
    expect(
      deriveResearchDraftGate({
        editorSnapshot: makeSnapshot({ draftText: '问题', dirty: true }),
        conversationSnapshot: IDLE_CONVERSATION,
        submissionReady: false,
      }),
    ).toEqual({ allowed: false, reason: 'submission_not_ready' })
    expect(derive('   ')).toEqual({ allowed: false, reason: 'empty_draft' })
    expect(derive('问题', { transportAvailable: false })).toEqual({
      allowed: false,
      reason: 'runtime_unavailable',
    })
    expect(derive('问题', { unreadable: true })).toEqual({
      allowed: false,
      reason: 'editor_unreadable',
    })
  })

  it('N4：textarea 与发送按钮使用不同 aria-label（composerLabel / chatSend）', () => {
    renderComposer()
    expect(screen.getByTestId('chat-input')).toHaveAttribute(
      'aria-label',
      'research.editor.composerLabel',
    )
    expect(screen.getByTestId('chat-send')).toHaveAttribute('aria-label', 'research.chatSend')
  })
})

// PR-6（3E）：IME 边界与切换后焦点（DESIGN §8.2、§10.3）。
describe('ResearchDraftComposer · PR-6 IME 与焦点（§8.2）', () => {
  it('keyCode=229（Safari/旧 IME）不发送', () => {
    const onSend = vi.fn()
    renderComposer({ onSend })
    const textarea = screen.getByTestId('chat-input')
    const event = createEvent.keyDown(textarea, { key: 'Enter' })
    Object.defineProperty(event, 'keyCode', { value: 229 })
    fireEvent(textarea, event)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('Shift+Enter 不发送且不阻止默认换行', () => {
    const onSend = vi.fn()
    renderComposer({ onSend })
    const textarea = screen.getByTestId('chat-input')
    const event = createEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    fireEvent(textarea, event)
    expect(onSend).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('focusRequestToken 变化才聚焦输入框；首次挂载不抢焦点', () => {
    const props = {
      editorSnapshot: makeSnapshot({ draftText: 'hello' }),
      conversationSnapshot: IDLE_CONVERSATION,
      gate: ALLOWED,
      gateReasonText: null,
      onDraftChange: vi.fn(),
      onSend: vi.fn(),
      onRetrySave: vi.fn(),
    }
    const view = render(<ResearchDraftComposer {...props} focusRequestToken={0} />)
    expect(screen.getByTestId('chat-input')).not.toHaveFocus()

    view.rerender(<ResearchDraftComposer {...props} focusRequestToken={1} />)
    expect(screen.getByTestId('chat-input')).toHaveFocus()

    // 同一 token 重复渲染不重复抢焦点（用户可自行移走焦点）。
    screen.getByTestId('chat-send').focus()
    view.rerender(<ResearchDraftComposer {...props} focusRequestToken={1} />)
    expect(screen.getByTestId('chat-send')).toHaveFocus()
  })
})


// ---------------------------------------------------------------------------
// Issue #1013（D1-E-2）F06：选段 chip + gate 行为
// ---------------------------------------------------------------------------

describe('ResearchDraftComposer · Issue #1013 F06 选段 chip', () => {
  it('chip 显示在 composer 上方；移除回调可清除；不禁用既有发送', () => {
    const onRemove = vi.fn()
    renderComposer({
      selectionChip: {
        label: 'Paper A · p.3 · 7–10 · beta',
        title: 'alpha beta gamma',
        onRemove,
      },
    })
    const chip = screen.getByTestId('selection-chip')
    expect(chip).toHaveTextContent('Paper A · p.3 · 7–10 · beta')
    expect(screen.getByTitle('alpha beta gamma')).toBeInTheDocument()
    expect(screen.getByTestId('chat-send')).toBeEnabled()
    fireEvent.click(screen.getByTestId('selection-chip-remove'))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('无 chip 时不渲染（capability off/未选段时 UI 完全隐藏）', () => {
    renderComposer()
    expect(screen.queryByTestId('selection-chip')).toBeNull()
  })

  it('gate：持有 chip 不改变既有发送可用性（空草稿仍被拦截）', () => {
    renderComposer({
      snapshot: makeSnapshot({ draftText: '' }),
      gate: deriveResearchDraftGate({
        editorSnapshot: makeSnapshot({ draftText: '' }),
        conversationSnapshot: IDLE_CONVERSATION,
      }),
      selectionChip: { label: 'x', onRemove: vi.fn() },
    })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })

  it('gate：selection_unavailable 原因可映射文案（能力翻转边界）', () => {
    const gate = deriveResearchDraftGate({
      editorSnapshot: makeSnapshot({ draftText: 'hello' }),
      conversationSnapshot: IDLE_CONVERSATION,
      selectionUnavailable: true,
    })
    expect(gate).toEqual({ allowed: false, reason: 'selection_unavailable' })
    expect(researchDraftGateReasonKey('selection_unavailable')).toBe(
      'research.errors.selectionUnavailable',
    )
    // 缺省/false 不改变既有 gate（允许发送）
    expect(
      deriveResearchDraftGate({
        editorSnapshot: makeSnapshot({ draftText: 'hello' }),
        conversationSnapshot: IDLE_CONVERSATION,
      }),
    ).toEqual({ allowed: true, reason: null })
  })
})

describe('ResearchDraftComposer · #1718 R14 宽度变化重测 / R21 紧凑模式', () => {
  it('输入区宽度变化时即使草稿文本不变也重新测量高度；同宽不重复写入', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'scrollHeight',
    )
    let scrollHeight = 60
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 320 } as DOMRect)
    const callbacks: ResizeObserverCallback[] = []
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    try {
      renderComposer({ snapshot: makeSnapshot({ draftText: 'hello world' }) })
      const textarea = screen.getByTestId('chat-input') as HTMLTextAreaElement
      expect(textarea.style.height).toBe('60px')
      expect(callbacks.length).toBeGreaterThan(0)

      // 文本不变、宽度变化：触发重新测量。
      scrollHeight = 120
      act(() => {
        callbacks[0]?.(
          [{ contentRect: { width: 200 } }] as unknown as ResizeObserverEntry[],
          {} as ResizeObserver,
        )
      })
      expect(textarea.style.height).toBe('120px')

      // 高度回写后若宽度未变：不重复测量（避免 ResizeObserver 循环）。
      scrollHeight = 150
      act(() => {
        callbacks[0]?.(
          [{ contentRect: { width: 200 } }] as unknown as ResizeObserverEntry[],
          {} as ResizeObserver,
        )
      })
      expect(textarea.style.height).toBe('120px')
    } finally {
      rectSpy.mockRestore()
      vi.unstubAllGlobals()
      if (originalDescriptor === undefined) {
        delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight
      } else {
        Object.defineProperty(
          HTMLTextAreaElement.prototype,
          'scrollHeight',
          originalDescriptor,
        )
      }
    }
  })

  it('compact：根标记 data-compact 并移除独立外框；阻止发送原因区限高可滚动', () => {
    renderComposer({
      compact: true,
      snapshot: makeSnapshot({ draftText: '' }),
      gate: { allowed: false, reason: 'empty_draft' },
      gateReasonText: '请先输入内容',
    })
    const root = screen.getByTestId('research-draft-composer')
    expect(root).toHaveAttribute('data-compact', 'true')
    expect(root.className).not.toContain('border-t')
    const reason = screen.getByText('请先输入内容')
    expect(reason.parentElement?.className).toContain('max-h-20')
    expect(reason.parentElement?.className).toContain('overflow-y-auto')
  })
})

// #1718 F3（第 1 轮审查 Medium）：紧凑模式以「输入框 + 单一底部工具栏 + 单一状态行」
// 为底座；插槽为加性 props，默认（旧壳）调用方布局不变。
describe('ResearchDraftComposer · #1718 F3 紧凑加性插槽', () => {
  const baseProps = {
    editorSnapshot: makeSnapshot({ draftText: '' }),
    conversationSnapshot: IDLE_CONVERSATION,
    gate: { allowed: false, reason: 'empty_draft' } as ResearchDraftGate,
    gateReasonText: null,
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    onRetrySave: vi.fn(),
  }

  it('compact：toolbarSlot 进入底部工具栏，statusSlot 进入唯一状态行，auxSlot 限高可滚动', () => {
    render(
      <ResearchDraftComposer
        {...baseProps}
        compact
        toolbarSlot={<span data-testid="slot-toolbar">purpose</span>}
        statusSlot={<span data-testid="slot-status">hint</span>}
        auxSlot={<p data-testid="slot-aux">reason</p>}
      />,
    )
    const root = screen.getByTestId('research-draft-composer')
    expect(root.className).not.toContain('border-t')
    const toolbar = screen.getByTestId('research-draft-toolbar')
    expect(toolbar).toContainElement(screen.getByTestId('slot-toolbar'))
    expect(toolbar).toContainElement(screen.getByTestId('chat-send'))
    expect(toolbar).not.toContainElement(screen.getByTestId('chat-input'))
    const statusRow = screen.getByTestId('research-draft-status-row')
    expect(statusRow).toContainElement(screen.getByTestId('slot-status'))
    expect(statusRow).toContainElement(screen.getByTestId('research-draft-save-state'))
    expect(statusRow).not.toContainElement(screen.getByTestId('chat-send'))
    const aux = screen.getByTestId('research-draft-aux')
    expect(aux).toContainElement(screen.getByTestId('slot-aux'))
    expect(aux.className).toContain('max-h-20')
    expect(aux.className).toContain('overflow-y-auto')
    // 输入框保持在工具栏之前、同容器内；不受辅助区限高影响。
    expect(root).toContainElement(screen.getByTestId('chat-input'))
    expect(
      screen.getByTestId('chat-input').compareDocumentPosition(toolbar)
      & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('compact：保存失败重试入口位于状态行且可点', () => {
    const onRetrySave = vi.fn()
    render(
      <ResearchDraftComposer
        {...baseProps}
        editorSnapshot={makeSnapshot({
          draftText: 'x',
          saveFailure: { code: 'editor_write_failed', retryable: true },
        })}
        gate={{ allowed: false, reason: 'save_failed' }}
        onRetrySave={onRetrySave}
        compact
        statusSlot={<span data-testid="slot-status">hint</span>}
      />,
    )
    const row = screen.getByTestId('research-draft-status-row')
    const retry = screen.getByTestId('research-draft-save-retry')
    expect(row).toContainElement(retry)
    fireEvent.click(retry)
    expect(onRetrySave).toHaveBeenCalledTimes(1)
  })

  it('默认非 compact：不渲染紧凑工具栏/状态行/辅助区，插槽不改变旧调用方布局', () => {
    render(
      <ResearchDraftComposer
        {...baseProps}
        toolbarSlot={<span data-testid="slot-toolbar">purpose</span>}
        statusSlot={<span data-testid="slot-status">hint</span>}
        auxSlot={<p data-testid="slot-aux">reason</p>}
      />,
    )
    expect(screen.queryByTestId('research-draft-toolbar')).toBeNull()
    expect(screen.queryByTestId('research-draft-status-row')).toBeNull()
    expect(screen.queryByTestId('research-draft-aux')).toBeNull()
    expect(screen.queryByTestId('slot-toolbar')).toBeNull()
    expect(screen.queryByTestId('slot-status')).toBeNull()
    expect(screen.queryByTestId('slot-aux')).toBeNull()
    // 旧布局：顶部保存状态行、textarea + 发送按钮同一行保持。
    expect(screen.getByTestId('research-draft-save-state')).toHaveTextContent(
      'research.editor.saved',
    )
    expect(screen.getByTestId('chat-send')).toBeInTheDocument()
    expect(
      screen.getByTestId('chat-input').parentElement?.contains(screen.getByTestId('chat-send')),
    ).toBe(false)
  })

  it('compact：textarea 使用 block 盒模型消除行盒间隙，默认最小高度 36px，根间距保持 space-y-0.5；非 compact 默认路径不变', () => {
    const first = render(<ResearchDraftComposer {...baseProps} compact />)
    const compactInput = screen.getByTestId('chat-input')
    expect(compactInput).toHaveClass('block')
    expect(compactInput.style.minHeight).toBe('36px')
    expect(screen.getByTestId('research-draft-composer')).toHaveClass('space-y-0.5')
    first.unmount()

    render(<ResearchDraftComposer {...baseProps} />)
    const defaultInput = screen.getByTestId('chat-input')
    expect(defaultInput).not.toHaveClass('block')
    expect(defaultInput.style.minHeight).toBe('36px')
  })
})
