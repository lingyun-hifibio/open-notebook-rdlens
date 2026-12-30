import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    language: 'zh-CN',
    setLanguage: vi.fn(),
  }),
}))

import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider, useResearchScope } from '@/lib/research/scope'
import { createEditorState } from '@/lib/research/editor-machine'
import { TargetComposer } from './TargetComposer'
import type { UseResearchEditorResult } from '@/lib/hooks/use-research-editor'
import type { TargetAutoReadingState } from './use-target-conversation'
import type {
  EditorSnapshot,
  ResearchContextLevel,
  ResearchModelOption,
  ResearchWorkPurpose,
} from '@/lib/research/types'
import { deriveResearchDraftGate } from '../ResearchDraftComposer'
import { enUS } from '@/lib/locales/en-US'
import { zhCN } from '@/lib/locales/zh-CN'
import { zhTW } from '@/lib/locales/zh-TW'

// issue #1766（PR 1）：composer 移除「本次用途」与模型窗口/预算展示（UI3），
// 保留聚焦/整篇文档手动档位与计划上下文；次级操作仍保留可访问禁用原因。
// 原 W1 #1106 PR-B（UI-11）用途专属测试改写为缺席断言（公开 props 仍兼容）。

const editorStub = {
  snapshot: null,
  controller: null,
  transportWired: false,
  setDraftText: vi.fn(),
  setScope: vi.fn(),
  setChatAnchor: vi.fn(),
  setReaderAnchor: vi.fn(),
  flush: vi.fn(async () => 'skipped' as const),
  hold: vi.fn(),
  release: vi.fn(),
  retrySave: vi.fn(async () => 'skipped' as const),
  adoptServerVersion: vi.fn(async () => 'skipped' as const),
  saveLocalOverServer: vi.fn(async () => 'skipped' as const),
  clearAfterSubmission: vi.fn(async () => 'cleared' as const),
  markTokenConsumed: vi.fn(),
  canSubmit: vi.fn(() => ({ allowed: true as const })),
  restoreDraft: vi.fn(),
  refreshDraftCandidates: vi.fn(),
  releaseDocument: vi.fn(),
} as unknown as UseResearchEditorResult

function Harness({
  capability = true,
  initialPurpose = null,
  initialMenuOpen = false,
  onChange = vi.fn(),
  sessionWired = false,
  editorSnapshot = null,
  selectionChip = null,
  compact = false,
  onSend = vi.fn(async () => true),
  noActiveSession = false,
  compareAvailable = true,
  compareBlockedReason = null,
  secondaryBlockedReason = null,
  mindMapAvailable = false,
  mindMapBlockedReason = null,
  contextLevel = 'focused',
  allowedContextLevels = ['focused'],
  onContextLevelChange = vi.fn(),
  contextLevelBlockedText = null,
  confirmedModel = null,
  historyTurnCount = 0,
  autoReading,
}: {
  capability?: boolean
  initialPurpose?: ResearchWorkPurpose | null
  initialMenuOpen?: boolean
  onChange?: (purpose: ResearchWorkPurpose | null) => void
  sessionWired?: boolean
  editorSnapshot?: EditorSnapshot | null
  selectionChip?: {
    label: string
    title?: string
    onRemove: () => void
  } | null
  compact?: boolean
  onSend?: (text: string) => Promise<boolean>
  noActiveSession?: boolean
  compareAvailable?: boolean
  compareBlockedReason?: string | null
  secondaryBlockedReason?: string | null
  mindMapAvailable?: boolean
  mindMapBlockedReason?: string | null
  contextLevel?: ResearchContextLevel
  allowedContextLevels?: readonly ResearchContextLevel[]
  onContextLevelChange?: (level: ResearchContextLevel) => void
  contextLevelBlockedText?: string | null
  confirmedModel?: ResearchModelOption | null
  historyTurnCount?: number
  autoReading?: TargetAutoReadingState
}) {
  const [purpose, setPurpose] = useState<ResearchWorkPurpose | null>(initialPurpose)
  const [open, setOpen] = useState(initialMenuOpen)
  const scope = useResearchScope()
  return (
    <>
    {/* 测试辅助：真实单篇 pin（验证选段 chip 与 single chip 并存）。 */}
    <button
      type="button"
      data-testid="harness-pin-single"
      onClick={() => scope.setSingle('src_1', 'sess_1')}
    />
    <TargetComposer
      sessionWired={sessionWired}
      editor={editorStub}
      editorSnapshot={editorSnapshot}
      submissionReady={undefined}
      isStreaming={false}
      canExecute
      blockedHint=""
      scopeBlockedText={null}
      noActiveSession={noActiveSession}
      sendError={null}
      onClearSendError={() => {}}
      onSend={onSend}
      onOpenCompare={() => {}}
      compareAvailable={compareAvailable}
      compareBlockedReason={compareBlockedReason}
      secondaryBlockedReason={secondaryBlockedReason}
      onOpenMindMap={mindMapAvailable ? () => {} : undefined}
      mindMapAvailable={mindMapAvailable}
      mindMapBlockedReason={mindMapBlockedReason}
      compactScopeChip={null}
      onCompactScopeChipActivate={() => {}}
      selectionChip={selectionChip}
      workPurpose={purpose}
      onWorkPurposeChange={(next) => {
        setPurpose(next)
        onChange(next)
      }}
      purposeInferenceAvailable={capability}
      purposeMenuOpen={open}
      onPurposeMenuOpenChange={setOpen}
      contextLevel={contextLevel}
      allowedContextLevels={allowedContextLevels}
      onContextLevelChange={onContextLevelChange}
      contextLevelBlockedText={contextLevelBlockedText}
      confirmedModel={confirmedModel}
      historyTurnCount={historyTurnCount}
      autoReading={autoReading}
      compact={compact}
    />
    </>
  )
}

function renderComposer(props: Parameters<typeof Harness>[0] = {}) {
  return render(
    <ResearchWorkspaceProvider projectId="proj_1" role="owner" userId="user_1">
      <ResearchScopeProvider userId="user_1" projectId="proj_1">
        <Harness {...props} />
      </ResearchScopeProvider>
    </ResearchWorkspaceProvider>,
  )
}

afterEach(() => {
  cleanup()
})

describe('TargetComposer · issue #1766 移除本次用途 UI', () => {
  it('用途控件整体移除：能力开启/菜单请求打开也不再渲染 purpose 容器、开关、菜单或默认摘要', () => {
    const { container } = renderComposer({ capability: true, initialMenuOpen: true })
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-toggle')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-option-auto')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-default')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-writing-hint')).toBeNull()
    expect(container.innerHTML).not.toContain('rdlens-target-purpose')
    expect(container.textContent).not.toContain('research.target.composer.purpose.')
    expect(container.textContent).not.toContain('research.workPurpose.')
  })

  it('能力位关闭时也不渲染「默认（资料问答）」静态摘要（不再有用途默认摘要）', () => {
    const { container } = renderComposer({ capability: false })
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-default')).toBeNull()
    expect(container.innerHTML).not.toContain('rdlens-target-purpose')
    expect(container.textContent).not.toContain('research.target.composer.purpose.')
  })

  it('旧 props 仍可传入（TargetConversation 兼容）：门禁继续读取 workPurpose / purposeInferenceAvailable', () => {
    renderComposer({
      sessionWired: true,
      editorSnapshot: editorSnapshot(),
      capability: true,
      initialPurpose: 'exploration',
    })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
  })

  it('不再有用途菜单交互：不渲染任何用途按钮/选项，回调不被触发', () => {
    const onChange = vi.fn()
    renderComposer({ onChange })
    expect(screen.queryByRole('button', { name: /purpose/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /用途/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /workPurpose/i })).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })
})

/** #1106/D5：最小可放行 EditorSnapshot（空 selected 范围）。 */
function editorSnapshot(overrides: Partial<EditorSnapshot> = {}): EditorSnapshot {
  return {
    ref: { domain: 'research', kind: 'global', projectId: 'p', sessionId: 's', sourceId: null },
    phase: 'ready',
    loading: false,
    revision: 1,
    intentHash: 'hash',
    draftText: 'Question',
    draftToken: 'tok',
    consumedToken: null,
    baseScope: { mode: 'selected', sourceIds: [], singleSourceId: null },
    singleSourceId: null,
    noteIds: [],
    chatAnchor: null,
    readerAnchor: null,
    dirty: false,
    saving: false,
    readOnly: false,
    blocked: false,
    unreadable: false,
    warnings: [],
    conflict: null,
    saveFailure: null,
    unsynced: false,
    localVersion: 1,
    confirmedLocalVersion: 1,
    writerId: 'w',
    lastSavedAt: null,
    pendingMutations: 0,
    restoreCandidates: [],
    holds: [],
    transportAvailable: true,
    positionUnavailable: false,
    invalidated: false,
    oversize: false,
    ...overrides,
  }
}

const IDLE_CONVERSATION = {
  isBusy: false,
  isStreaming: false,
  activeTurnId: null,
  phase: 'idle' as const,
}

describe('deriveResearchDraftGate #1106/D5 空 selected 用途放行', () => {
  it('缺省（旧壳/能力关闭）：空 selected 仍 scope_invalid 阻断', () => {
    const gate = deriveResearchDraftGate({
      editorSnapshot: editorSnapshot(),
      conversationSnapshot: IDLE_CONVERSATION,
      kind: 'global',
    })
    expect(gate).toEqual({ allowed: false, reason: 'scope_invalid' })
  })

  it('allowEmptySelectedScope=true（inference on + auto/exploration/writing）：不因空 selected 阻断', () => {
    const gate = deriveResearchDraftGate({
      editorSnapshot: editorSnapshot(),
      conversationSnapshot: IDLE_CONVERSATION,
      kind: 'global',
      allowEmptySelectedScope: true,
    })
    expect(gate).toEqual({ allowed: true, reason: null })
  })

  it('TargetComposer 真实 session 门禁：空 selected + auto + 能力 on → 可发送', () => {
    renderComposer({ sessionWired: true, editorSnapshot: editorSnapshot(), capability: true })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()
  })

  it('TargetComposer 真实 session 门禁：inference 能力关闭 → 空 selected 仍阻断', () => {
    renderComposer({ sessionWired: true, editorSnapshot: editorSnapshot(), capability: false })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toBeInTheDocument()
  })

  it('TargetComposer 真实 session 门禁：显式 document_qa + 空 selected → 仍阻断', () => {
    renderComposer({
      sessionWired: true,
      editorSnapshot: editorSnapshot(),
      capability: true,
      initialPurpose: 'document_qa',
    })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
  })
})

// W2 #1077（UI 规格 v1 §5.7/BEH-11）：阅读器「讨论选段」→ composer chip。
// chip 只是显式上下文提示，不改变发送门禁；移除后请求不再携带 selection_context，
// 且必须与既有单篇 pin chip 并存（两套独立上下文）。
describe('TargetComposer W2 #1077 阅读器选段 chip', () => {
  it('渲染独立选段 chip（data-testid/标签/title），移除按钮调用 onRemove', () => {
    const onRemove = vi.fn()
    renderComposer({
      selectionChip: {
        label: 'Source A · p.3 · 2–9 · quote',
        title: 'selected quote',
        onRemove,
      },
    })
    const chip = screen.getByTestId('rdlens-target-selection-chip')
    expect(chip).toHaveTextContent('Source A · p.3 · 2–9 · quote')
    expect(screen.getByTitle('selected quote')).toBeInTheDocument()
    const remove = screen.getByTestId('rdlens-target-selection-chip-remove')
    expect(remove).toHaveAttribute('aria-label', 'research.selection.remove')
    fireEvent.click(remove)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('无 pending 选段时不渲染选段 chip（composer 结构不变）', () => {
    renderComposer()
    expect(screen.queryByTestId('rdlens-target-selection-chip')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-selection-chip-remove')).toBeNull()
  })

  it('与既有单篇 pin chip 并存（两行独立；不合并、不互相清除）', () => {
    const onRemove = vi.fn()
    renderComposer({
      selectionChip: { label: 'selection chip', title: 'quote', onRemove },
    })
    fireEvent.click(screen.getByTestId('harness-pin-single'))
    // ResearchDraftComposer 既有单篇 chip。
    expect(screen.getByTestId('selection-chip')).toBeInTheDocument()
    // 阅读器选段 chip 独立存在。
    const readerChip = screen.getByTestId('rdlens-target-selection-chip')
    expect(readerChip).toBeInTheDocument()
    expect(readerChip).toHaveTextContent('selection chip')
    expect(onRemove).not.toHaveBeenCalled()
  })
})

describe('TargetComposer · #1718 R12/R14 紧凑一体输入区', () => {
  it('compact：根标记 data-compact；用途控件已移除；比较/导图/深入研究始终独立渲染', () => {
    renderComposer({ compact: true, initialMenuOpen: true })

    expect(screen.getByTestId('rdlens-target-composer')).toHaveAttribute(
      'data-compact',
      'true',
    )
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
    expect(screen.getByTestId('rdlens-target-secondary-compare')).toBeInTheDocument()
    const mindMap = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(mindMap).toBeInTheDocument()
    // 未声明 onOpenMindMap/能力时禁用（不隐藏，不造假入口）。
    expect(mindMap).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-secondary-compare')).toBeEnabled()
    expect(screen.getByTestId('rdlens-target-secondary-deep-research')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-deep-research-reason')).toBeInTheDocument()
  })

  it('默认（旧调用）：不加 data-compact；用途控件同样不渲染', () => {
    renderComposer({ initialMenuOpen: true })

    expect(screen.getByTestId('rdlens-target-composer')).not.toHaveAttribute(
      'data-compact',
    )
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
  })

  it('R12：sessionWired 时把 editor.restoreDraft 接到恢复候选动作（真实可点，不清库）', () => {
    const snapshot = {
      ...createEditorState({
        ref: {
          domain: 'research',
          kind: 'global',
          projectId: 'proj_1',
          sessionId: 'sess_1',
          sourceId: null,
        },
        writerId: 'writer-1',
        transportAvailable: true,
      }),
      phase: 'ready' as const,
      loading: false,
      restoreCandidates: [
        {
          writerId: 'writer-9',
          localVersion: 3,
          baseRevision: 2,
          savedAt: '2026-10-27T00:00:00Z',
          dirty: true,
        },
      ],
    }
    renderComposer({ sessionWired: true, editorSnapshot: snapshot })
    fireEvent.click(screen.getByTestId('research-draft-restore'))
    expect(editorStub.restoreDraft).toHaveBeenCalledWith('writer-9')
  })
})

// #1718 F3（第 1 轮审查 Medium）：紧凑 composer 常态高度应约 90–110px。
// #1766（PR 1 UI1/UI3）：工具区左对齐、发送按钮同排行末、状态行快捷键右对齐；
// 保留「聚焦／整篇文档」手动档位与计划上下文（PR 9 才移除）；用途与窗口/预算展示移除。
describe('TargetComposer · #1718 F3 + #1766 UI1 紧凑布局契约', () => {
  it('compact（UI1）：比较/导图/深入研究在工具栏左侧工具组，发送按钮同排行末', () => {
    renderComposer({ compact: true })
    const toolbar = screen.getByTestId('research-draft-toolbar')
    const tools = screen.getByTestId('rdlens-target-toolbar-tools')
    expect(toolbar).toContainElement(tools)
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-compare'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-mind-map'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-deep-research'))
    expect(toolbar).toContainElement(screen.getByTestId('chat-send'))
    // 单个左组紧邻发送按钮之前；flex-1 把发送推到行末（不改 ResearchDraftComposer）。
    expect(toolbar.firstElementChild).toBe(tools)
    expect(tools.nextElementSibling).toBe(screen.getByTestId('chat-send'))
    expect(toolbar.lastElementChild).toBe(screen.getByTestId('chat-send'))
    expect(tools.className).toContain('flex-1')
    expect(tools.className).toContain('min-w-0')
    expect(tools.className).toContain('flex-wrap')
    expect(within(tools).getByTestId('rdlens-target-secondary-compare')).toBeInTheDocument()
    expect(within(tools).getByTestId('rdlens-target-secondary-mind-map')).toBeInTheDocument()
    expect(
      within(tools).getByTestId('rdlens-target-secondary-deep-research'),
    ).toBeInTheDocument()
    // 用途 UI 已移除（UI3）。
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
  })

  it('compact（UI1/UI3）：聚焦/整篇文档手动入口与计划上下文保留，位于输入框上方且不占工具栏', () => {
    renderComposer({ compact: true, allowedContextLevels: ['focused', 'document'] })
    const composerRoot = screen.getByTestId('rdlens-target-composer')
    const contextLevel = screen.getByTestId('rdlens-target-context-level')
    const draftComposer = screen.getByTestId('research-draft-composer')
    expect(composerRoot).toContainElement(contextLevel)
    expect(composerRoot).toContainElement(draftComposer)
    // 档位控件在输入区之前，打开对话框时先见上下文再输入。
    expect(contextLevel.nextElementSibling).toBe(draftComposer)
    expect(screen.getByTestId('research-draft-toolbar')).not.toContainElement(contextLevel)
    expect(screen.getByTestId('rdlens-target-context-level-focused')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByTestId('rdlens-target-context-level-document')).toBeInTheDocument()
  })

  it('compact：保存状态、快捷键、空输入禁用说明、深入研究原因合并为唯一状态行；快捷键右对齐且为末项', () => {
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: '' }),
    })
    const statusRows = screen.getAllByTestId('research-draft-status-row')
    expect(statusRows).toHaveLength(1)
    const row = statusRows[0]
    expect(within(row).getByTestId('research-draft-save-state')).toHaveTextContent(
      'research.editor.saved',
    )
    const shortcut = within(row).getByTestId('rdlens-target-composer-shortcut-hint')
    expect(shortcut).toHaveTextContent('research.target.composer.shortcutHint')
    expect(shortcut).toHaveAttribute('id', 'rdlens-target-composer-shortcut')
    expect(within(row).getByTestId('rdlens-target-empty-disabled')).toHaveTextContent(
      'research.target.composer.emptyDisabled',
    )
    const deepReason = within(row).getByTestId('rdlens-target-deep-research-reason')
    expect(deepReason).toHaveTextContent('research.target.secondary.deepResearchUnavailable')
    // UI1：快捷键行提示右边缘与发送按钮（工具栏末项）对齐。
    expect(row.lastElementChild).toBe(shortcut)
    expect(shortcut.className).toContain('ml-auto')
    expect(shortcut.className).toContain('whitespace-nowrap')
    const toolbar = screen.getByTestId('research-draft-toolbar')
    expect(toolbar.lastElementChild).toBe(screen.getByTestId('chat-send'))
    const draftComposer = screen.getByTestId('research-draft-composer')
    expect(draftComposer).toContainElement(toolbar)
    expect(draftComposer).toContainElement(row)
    // 正常空输入不是异常告警：不额外渲染占一行的 alert 区。
    expect(screen.queryByTestId('research-draft-gate-hint')).toBeNull()
    // 状态信息各只渲染一次（不存在旧独立行/重复区）。
    expect(screen.getAllByText('research.target.composer.shortcutHint')).toHaveLength(1)
    expect(screen.getAllByText('research.target.composer.emptyDisabled')).toHaveLength(1)
    expect(screen.getAllByText('research.target.secondary.deepResearchUnavailable')).toHaveLength(1)
    expect(screen.getAllByText('research.editor.saved')).toHaveLength(1)
  })

  it('compact：空输入说明与快捷键经 aria-describedby 关联 textarea；深入研究原因关联按钮', () => {
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: '' }),
    })
    const textarea = screen.getByTestId('chat-input')
    const describedBy = (textarea.getAttribute('aria-describedby') ?? '').split(' ')
    expect(describedBy).toContain('rdlens-target-composer-shortcut')
    expect(describedBy).toContain('rdlens-target-composer-empty-hint')
    expect(document.getElementById('rdlens-target-composer-empty-hint')).toBe(
      screen.getByTestId('rdlens-target-empty-disabled'),
    )
    const deepButton = screen.getByTestId('rdlens-target-secondary-deep-research')
    expect(deepButton).toHaveAttribute('aria-describedby', 'rdlens-target-deep-research-reason')
    expect(document.getElementById('rdlens-target-deep-research-reason')).toBe(
      screen.getByTestId('rdlens-target-deep-research-reason'),
    )
    // 三个研究按钮仍独立、禁用态与可访问名称不丢。
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    expect(compare).toBeEnabled()
    expect(compare).toHaveAccessibleName()
    expect(screen.getByTestId('rdlens-target-secondary-mind-map')).toBeDisabled()
    expect(deepButton).toBeDisabled()
    expect(deepButton).toHaveAccessibleName()
  })

  it('compact：异常门禁原因仍走可增长的 alert 行（不误标为常态空输入说明）', () => {
    renderComposer({ compact: true, noActiveSession: true })
    const hint = screen.getByTestId('research-draft-gate-hint')
    expect(hint).toHaveTextContent('research.target.composer.noActiveSession')
    expect(hint).toHaveAttribute('role', 'alert')
    expect(screen.queryByTestId('rdlens-target-empty-disabled')).toBeNull()
    // UI4：未选择对话时发送禁用，深入研究保持禁用。
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-secondary-deep-research')).toBeDisabled()
  })

  it('compact：R12 恢复草稿按钮位于状态行且真实可点（不弱化恢复能力）', () => {
    const restoreDraft = editorStub.restoreDraft as unknown as ReturnType<typeof vi.fn>
    restoreDraft.mockClear()
    const snapshot = {
      ...createEditorState({
        ref: {
          domain: 'research',
          kind: 'global',
          projectId: 'proj_1',
          sessionId: 'sess_1',
          sourceId: null,
        },
        writerId: 'writer-1',
        transportAvailable: true,
      }),
      phase: 'ready' as const,
      loading: false,
      restoreCandidates: [
        {
          writerId: 'writer-9',
          localVersion: 3,
          baseRevision: 2,
          savedAt: '2026-10-27T00:00:00Z',
          dirty: true,
        },
      ],
    }
    renderComposer({ compact: true, sessionWired: true, editorSnapshot: snapshot })
    const restore = screen.getByTestId('research-draft-restore')
    expect(screen.getByTestId('research-draft-status-row')).toContainElement(restore)
    fireEvent.click(restore)
    expect(restoreDraft).toHaveBeenCalledWith('writer-9')
  })

  it('非 compact 旧调用：不出现紧凑工具栏/状态行；用途控件移除；档位入口与旧快捷键行保留', () => {
    renderComposer({ sessionWired: true, editorSnapshot: editorSnapshot({ draftText: '' }) })
    expect(screen.queryByTestId('research-draft-toolbar')).toBeNull()
    expect(screen.queryByTestId('research-draft-status-row')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-empty-disabled')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose')).toBeNull()
    // 档位控件仍是 composer 根内的独立一行，位于输入区之前。
    const composerRoot = screen.getByTestId('rdlens-target-composer')
    const contextLevel = screen.getByTestId('rdlens-target-context-level')
    expect(contextLevel.parentElement).toBe(composerRoot)
    expect(contextLevel.nextElementSibling).toBe(screen.getByTestId('research-draft-composer'))
    // 旧位置快捷键说明仍存在（独立行 id 不变）。
    expect(document.getElementById('rdlens-target-composer-shortcut')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-deep-research-reason')).toBeInTheDocument()
  })

  it('compact（UI1）：工具组窄屏换行不重叠、发送保持 shrink-0；状态行与工具栏同属输入区宽度容器', () => {
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: '' }),
    })
    const toolbar = screen.getByTestId('research-draft-toolbar')
    const tools = screen.getByTestId('rdlens-target-toolbar-tools')
    expect(toolbar.className).toContain('flex-wrap')
    expect(tools.className).toContain('flex-1')
    expect(tools.className).toContain('min-w-0')
    expect(tools.className).toContain('flex-wrap')
    const send = screen.getByTestId('chat-send')
    expect(send.className).toContain('shrink-0')
    expect(send.className).toContain('ml-auto')
    expect(toolbar.lastElementChild).toBe(send)
    const statusRow = screen.getByTestId('research-draft-status-row')
    const shortcut = screen.getByTestId('rdlens-target-composer-shortcut-hint')
    expect(statusRow.lastElementChild).toBe(shortcut)
    expect(shortcut.className).toContain('ml-auto')
    expect(shortcut.className).toContain('whitespace-nowrap')
    // 两行都是 research-draft-composer 根的全宽块级子区（无横向内边距），右边缘一致。
    const draftComposer = screen.getByTestId('research-draft-composer')
    expect(draftComposer).toContainElement(toolbar)
    expect(draftComposer).toContainElement(statusRow)
    expect(toolbar.parentElement?.className).not.toContain('px-')
    expect(statusRow.className).not.toContain('px-')
  })

  // #1718 F3 高度契约：目标壳沿用 UI 规格 §3.4 最小 52px；紧凑减高由 block（消除
  // textarea 下方约 5px 行盒间隙）+ outer py-0.5 提供，实际高度以浏览器测量为准。
  it('compact：textarea 为块级盒模型且最小高度 52px（UI 规格 §3.4），outer 垂直内边距 py-0.5；非 compact 保持 52px', () => {
    const first = renderComposer({ compact: true })
    const compactInput = screen.getByTestId('chat-input')
    expect(compactInput.style.minHeight).toBe('52px')
    expect(compactInput).toHaveClass('block')
    const compactRoot = screen.getByTestId('rdlens-target-composer')
    expect(compactRoot).toHaveClass('py-0.5')
    expect(compactRoot).not.toHaveClass('py-1')
    first.unmount()

    renderComposer()
    const defaultInput = screen.getByTestId('chat-input')
    expect(defaultInput.style.minHeight).toBe('52px')
    expect(defaultInput).not.toHaveClass('block')
  })

  it('compact：R14 自动增高窗口上限保持 170px（minHeight 52px 不改变上限）', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'scrollHeight',
    )
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => 320,
    })
    try {
      renderComposer({ compact: true })
      const textarea = screen.getByTestId('chat-input')
      expect(textarea.style.minHeight).toBe('52px')
      expect(textarea.style.height).toBe('170px')
      expect(textarea.style.overflowY).toBe('auto')
    } finally {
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
})

describe('issue #1766 UI2/UI4 交互与文案保持', () => {
  it('UI2：对比按钮无障碍名称/可见文案使用 secondary.compare', () => {
    renderComposer({ compact: true, compareAvailable: true })
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    expect(compare).toBeEnabled()
    expect(compare).toHaveAccessibleName('research.target.secondary.compare')
    expect(compare).toHaveTextContent('research.target.secondary.compare')
  })

  it('UI2：compare 禁用时 title/aria 描述仍指向 compareUnavailable（新文案 key）', () => {
    renderComposer({ compact: true, compareAvailable: false })
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    expect(compare).toBeDisabled()
    expect(compare).toHaveAccessibleName('research.target.secondary.compare')
    expect(compare).toHaveAttribute('title', 'research.target.secondary.compareUnavailable')
    expect(document.getElementById('rdlens-target-compare-reason')).toHaveTextContent(
      'research.target.secondary.compareUnavailable',
    )
  })

  it('UI4：Enter 换行不发送，Ctrl/Cmd+Enter 发送（可发送态）', () => {
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
    })
    const input = screen.getByTestId('chat-input')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenLastCalledWith('Question')
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(onSend).toHaveBeenCalledTimes(2)
  })

  it('UI4：深入研究保持禁用且可访问名称/原因不丢；未选择对话时发送禁用', () => {
    renderComposer({ compact: true, noActiveSession: true })
    const deep = screen.getByTestId('rdlens-target-secondary-deep-research')
    expect(deep).toBeDisabled()
    expect(deep).toHaveAttribute('aria-describedby', 'rdlens-target-deep-research-reason')
    expect(deep).toHaveAccessibleName('research.target.secondary.deepResearch')
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.target.composer.noActiveSession',
    )
  })
})

describe('issue #1766 UI2 对比文案（三份 locale 同步）', () => {
  function localeValue(locale: unknown, path: readonly string[]): unknown {
    return path.reduce<unknown>(
      (node, key) => (node as Record<string, unknown> | undefined)?.[key],
      locale,
    )
  }

  it('en-US：Compare documents；禁用提示同步为 document', () => {
    expect(localeValue(enUS, ['research', 'target', 'secondary', 'compare'])).toBe(
      'Compare documents',
    )
    expect(
      localeValue(enUS, ['research', 'target', 'secondary', 'compareUnavailable']),
    ).toBe('Add at least one document to compare documents.')
  })

  it('zh-CN：对比资料；禁用提示同步为对比资料', () => {
    expect(localeValue(zhCN, ['research', 'target', 'secondary', 'compare'])).toBe('对比资料')
    expect(
      localeValue(zhCN, ['research', 'target', 'secondary', 'compareUnavailable']),
    ).toBe('至少添加一份资料后才能对比资料。')
  })

  it('zh-TW：對比資料；禁用提示同步为對比資料', () => {
    expect(localeValue(zhTW, ['research', 'target', 'secondary', 'compare'])).toBe('對比資料')
    expect(
      localeValue(zhTW, ['research', 'target', 'secondary', 'compareUnavailable']),
    ).toBe('至少新增一份資料後才能對比資料。')
  })

  it('secondary 键集合在三份 locale 中保持一致（不新增/删除 key）', () => {
    const keys = (locale: unknown) =>
      Object.keys(
        localeValue(locale, ['research', 'target', 'secondary']) as Record<string, unknown>,
      ).sort()
    expect(keys(zhCN)).toEqual(keys(enUS))
    expect(keys(zhTW)).toEqual(keys(enUS))
    expect(keys(enUS)).toContain('compare')
    expect(keys(enUS)).toContain('compareUnavailable')
  })
})

describe('TargetComposer · T5 次级操作可访问原因', () => {
  it('compact：compare 因资料未就绪禁用时给出可访问原因，且保持 disabled', () => {
    renderComposer({
      compact: true,
      compareAvailable: false,
      compareBlockedReason: 'reason:no-sources',
    })
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    expect(compare).toBeDisabled()
    expect(compare).toHaveAttribute('title', 'reason:no-sources')
    expect(compare).toHaveAttribute('aria-describedby', 'rdlens-target-compare-reason')
    expect(document.getElementById('rdlens-target-compare-reason')).toHaveTextContent(
      'reason:no-sources',
    )
  })

  it('compact：compare 无具体原因时回退到通用不可用说明', () => {
    renderComposer({ compact: true, compareAvailable: false })
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    expect(compare).toBeDisabled()
    expect(compare).toHaveAttribute('title', 'research.target.secondary.compareUnavailable')
    expect(compare).toHaveAttribute('aria-describedby', 'rdlens-target-compare-reason')
    expect(document.getElementById('rdlens-target-compare-reason')).toHaveTextContent(
      'research.target.secondary.compareUnavailable',
    )
  })

  it('compact：范围阻断时 compare 复用可见的 secondary-blocked 作为描述，不重复渲染原因', () => {
    renderComposer({
      compact: true,
      compareAvailable: false,
      secondaryBlockedReason: 'research.target.composer.scopeBlocked',
    })
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    expect(compare).toBeDisabled()
    expect(compare).toHaveAttribute('title', 'research.target.composer.scopeBlocked')
    expect(compare).toHaveAttribute('aria-describedby', 'rdlens-target-secondary-blocked')
    expect(document.getElementById('rdlens-target-secondary-blocked')).toHaveTextContent(
      'research.target.composer.scopeBlocked',
    )
    expect(document.getElementById('rdlens-target-compare-reason')).toBeNull()
  })

  it('compact：mindmap 禁用但未传具体原因时仍给出可访问回退说明', () => {
    renderComposer({ compact: true })
    const mindMap = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(mindMap).toBeDisabled()
    expect(mindMap).toHaveAttribute('title', 'research.target.secondary.mindMapUnavailable')
    expect(mindMap).toHaveAttribute('aria-describedby', 'rdlens-target-mind-map-reason')
    expect(document.getElementById('rdlens-target-mind-map-reason')).toHaveTextContent(
      'research.target.secondary.mindMapUnavailable',
    )
  })

  it('compact：mindmap 具体原因优先于回退说明', () => {
    renderComposer({
      compact: true,
      mindMapAvailable: false,
      mindMapBlockedReason: 'reason:mind-map',
    })
    const mindMap = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(mindMap).toBeDisabled()
    expect(mindMap).toHaveAttribute('title', 'reason:mind-map')
    expect(mindMap).toHaveAttribute('aria-describedby', 'rdlens-target-mind-map-reason')
    expect(document.getElementById('rdlens-target-mind-map-reason')).toHaveTextContent(
      'reason:mind-map',
    )
  })

  it('compact：功能启用后不输出禁用原因关联', () => {
    renderComposer({
      compact: true,
      compareAvailable: true,
      mindMapAvailable: true,
    })
    const compare = screen.getByTestId('rdlens-target-secondary-compare')
    const mindMap = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(compare).toBeEnabled()
    expect(compare).not.toHaveAttribute('aria-describedby')
    expect(compare).not.toHaveAttribute('title')
    expect(mindMap).toBeEnabled()
    expect(mindMap).not.toHaveAttribute('aria-describedby')
    expect(mindMap).not.toHaveAttribute('title')
  })
})

describe('TargetComposer · #1731 R12 上下文档位', () => {
  it('旧契约仅 focused：只显示一个档位按钮且选中', () => {
    renderComposer()
    const group = screen.getByTestId('rdlens-target-context-level')
    expect(group).toHaveAttribute('data-context-level', 'focused')
    expect(screen.getByTestId('rdlens-target-context-level-focused')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('rdlens-target-context-level-document')).toBeNull()
    expect(screen.getByTestId('rdlens-target-context-level-summary')).toHaveTextContent(
      'research.target.composer.contextLevel.summaryFocused',
    )
  })

  it('后端声明 document：点击切换并回调 onContextLevelChange', () => {
    const onChange = vi.fn()
    renderComposer({
      contextLevel: 'focused',
      allowedContextLevels: ['focused', 'document'],
      onContextLevelChange: onChange,
    })
    // #1731 LOW-4：all 范围下 Document 禁用；先选定单篇（非 all）再切换。
    fireEvent.click(screen.getByTestId('harness-pin-single'))
    const doc = screen.getByTestId('rdlens-target-context-level-document')
    expect(doc).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(doc)
    expect(onChange).toHaveBeenCalledWith('document')
  })

  it('#1731 LOW-4：all 范围下 Document 按钮禁用并给出原因；选定具体文献后启用', () => {
    renderComposer({
      contextLevel: 'focused',
      allowedContextLevels: ['focused', 'document'],
    })
    const doc = screen.getByTestId('rdlens-target-context-level-document')
    expect(doc).toBeDisabled()
    expect(doc).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByTestId('rdlens-target-context-level-blocked')).toHaveTextContent(
      'research.target.composer.contextLevel.allDisabledHint',
    )
    fireEvent.click(screen.getByTestId('harness-pin-single'))
    expect(screen.getByTestId('rdlens-target-context-level-document')).toBeEnabled()
    expect(screen.queryByTestId('rdlens-target-context-level-blocked')).toBeNull()
  })

  it('#1766 UI3：不再展示模型窗口/已验证窗口/预算方式；计划上下文保留（focused）', () => {
    const { container } = renderComposer({
      contextLevel: 'focused',
      allowedContextLevels: ['focused', 'document'],
      confirmedModel: { model_id: 'm1', context_window: 128000, interactive_input_cap: 0 },
      historyTurnCount: 3,
    })
    expect(screen.queryByTestId('rdlens-target-context-plan-window')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-context-plan-verified-window')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-context-plan-budget')).toBeNull()
    const plan = screen.getByTestId('rdlens-target-context-plan')
    expect(plan).toHaveAttribute('data-plan-level', 'focused')
    expect(plan).not.toHaveAttribute('data-plan-window')
    expect(plan).not.toHaveAttribute('data-plan-budget')
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.snippets',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.notes',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.history',
    )
    expect(screen.getByTestId('rdlens-target-context-plan-context')).toHaveTextContent(
      'research.target.composer.contextLevel.plan.context',
    )
    expect(container.textContent).not.toContain('plan.window')
    expect(container.textContent).not.toContain('plan.verifiedWindow')
    expect(container.textContent).not.toContain('plan.budget')
  })

  it('#1766 UI3：document 档位计划上下文保留（PR 9 才移除），仍无窗口/预算展示', () => {
    renderComposer({
      contextLevel: 'document',
      allowedContextLevels: ['focused', 'document'],
      confirmedModel: { model_id: 'm1', context_window: 128000, interactive_input_cap: 32000 },
      historyTurnCount: 3,
    })
    const plan = screen.getByTestId('rdlens-target-context-plan')
    expect(plan).toHaveAttribute('data-plan-level', 'document')
    expect(plan).not.toHaveAttribute('data-plan-window')
    expect(plan).not.toHaveAttribute('data-plan-budget')
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.fullDocument',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.notes',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.history',
    )
    expect(screen.queryByTestId('rdlens-target-context-plan-window')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-context-plan-verified-window')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-context-plan-budget')).toBeNull()
    // 手动档位入口仍在（UI3 断言 1：仍有手动入口）。
    expect(screen.getByTestId('rdlens-target-context-level-document')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('document 选中时摘要显示 document；阻断提示单独渲染', () => {
    renderComposer({
      contextLevel: 'document',
      allowedContextLevels: ['focused', 'document'],
      contextLevelBlockedText: 'all+document 不可用',
    })
    expect(screen.getByTestId('rdlens-target-context-level-summary')).toHaveTextContent(
      'research.target.composer.contextLevel.summaryDocument',
    )
    expect(screen.getByTestId('rdlens-target-context-level-blocked')).toHaveTextContent(
      'all+document 不可用',
    )
    expect(screen.getByTestId('rdlens-target-context-level-document')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })
})

function makeAutoReading(
  overrides: {
    enabled?: boolean
    hint?: string | null
    primary?: Partial<TargetAutoReadingState['primary']>
  } = {},
): { state: TargetAutoReadingState; onActivate: ReturnType<typeof vi.fn> } {
  const onActivate = vi.fn()
  const state: TargetAutoReadingState = {
    enabled: overrides.enabled ?? true,
    status: null,
    primary: {
      kind: 'send',
      label: 'research.target.autoReading.primary.send',
      disabled: false,
      reason: null,
      onActivate,
      ...overrides.primary,
    },
    hint: overrides.hint ?? null,
    notice: null,
    dialog: null,
  }
  return { state, onActivate }
}

describe('TargetComposer · #1768 PR6 自动阅读主按钮', () => {
  it('enabled：渲染唯一主按钮（label/disabled=primary.disabled），隐藏并禁用原生 chat-send；点击只调用 onActivate 一次', () => {
    const { state, onActivate } = makeAutoReading()
    const onSend = vi.fn(async () => true)
    renderComposer({
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
      autoReading: state,
    })
    const root = screen.getByTestId('rdlens-target-composer')
    // 包裹层用 Tailwind 任意变体隐藏原生发送按钮，并附 class 便于断言。
    expect(root.className).toContain('[&_[data-testid=chat-send]]:hidden')
    expect(root).toHaveAttribute('data-auto-reading', 'true')
    const primary = screen.getByTestId('rdlens-target-primary')
    expect(primary).toHaveTextContent('research.target.autoReading.primary.send')
    expect(primary).toBeEnabled()
    expect(primary).not.toHaveAttribute('title')
    expect(primary).not.toHaveAttribute('aria-describedby')
    // 唯一主按钮：不重复渲染。
    expect(screen.getAllByTestId('rdlens-target-primary')).toHaveLength(1)
    // 原生发送按钮仍在 DOM（不改 ResearchDraftComposer），但被隐藏且 gate 收口为禁用。
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    fireEvent.click(primary)
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('disabled + reason：按钮 disabled、title 与 aria 理由指向 reason 文本，点击与 Ctrl+Enter 均不触发', () => {
    const { state, onActivate } = makeAutoReading({
      primary: {
        kind: 'adjust_sources',
        label: 'research.target.autoReading.primary.adjustSources',
        disabled: true,
        reason: 'research.target.autoReading.hint.overLimit',
      },
    })
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
      autoReading: state,
    })
    const primary = screen.getByTestId('rdlens-target-primary')
    expect(primary).toBeDisabled()
    expect(primary).toHaveTextContent('research.target.autoReading.primary.adjustSources')
    expect(primary).toHaveAttribute('title', 'research.target.autoReading.hint.overLimit')
    expect(primary).toHaveAttribute('aria-describedby', 'rdlens-auto-reading-primary-reason')
    expect(document.getElementById('rdlens-auto-reading-primary-reason')).toHaveTextContent(
      'research.target.autoReading.hint.overLimit',
    )
    fireEvent.click(primary)
    expect(onActivate).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter', ctrlKey: true })
    expect(onActivate).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('键盘：Ctrl+Enter 与 Cmd+Enter 各调用一次 onActivate 且事件被消费，不触发旧 onSend', () => {
    const { state, onActivate } = makeAutoReading()
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
      autoReading: state,
    })
    const input = screen.getByTestId('chat-input')
    const ctrlDispatch = fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(ctrlDispatch).toBe(false)
    expect(onActivate).toHaveBeenCalledTimes(1)
    const metaDispatch = fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
    expect(metaDispatch).toBe(false)
    expect(onActivate).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('Enter 仅换行：不触发主按钮也不触发旧发送，且不阻止默认换行', () => {
    const { state, onActivate } = makeAutoReading()
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
      autoReading: state,
    })
    const input = screen.getByTestId('chat-input')
    const dispatch = fireEvent.keyDown(input, { key: 'Enter' })
    expect(dispatch).toBe(true)
    expect(onActivate).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('kind=checking（即使 disabled=false）点击与 Ctrl+Enter 均不触发 onActivate，也不回落到旧 onSend', () => {
    const { state, onActivate } = makeAutoReading({
      primary: {
        kind: 'checking',
        label: 'research.target.autoReading.primary.send',
        disabled: false,
        reason: 'research.target.autoReading.hint.checking',
      },
    })
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
      autoReading: state,
    })
    fireEvent.click(screen.getByTestId('rdlens-target-primary'))
    expect(onActivate).not.toHaveBeenCalled()
    const input = screen.getByTestId('chat-input')
    const dispatch = fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(dispatch).toBe(false)
    expect(onActivate).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('IME composing 期间 Ctrl+Enter 不触发主按钮；composition 结束后恢复', () => {
    const { state, onActivate } = makeAutoReading()
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: '问题' }),
      autoReading: state,
    })
    const input = screen.getByTestId('chat-input')
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onActivate).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onActivate).toHaveBeenCalledTimes(1)
  })

  it('自动模式展示 autoReading.hint（非 null 时渲染 data-testid=rdlens-auto-reading-hint），null 时不渲染', () => {
    const { state } = makeAutoReading({ hint: 'research.target.autoReading.hint.checking' })
    const first = renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot(),
      autoReading: state,
    })
    expect(screen.getByTestId('rdlens-auto-reading-hint')).toHaveTextContent(
      'research.target.autoReading.hint.checking',
    )
    first.unmount()
    const { state: noHint } = makeAutoReading({ hint: null })
    renderComposer({
      sessionWired: true,
      editorSnapshot: editorSnapshot(),
      autoReading: noHint,
    })
    expect(screen.queryByTestId('rdlens-auto-reading-hint')).toBeNull()
  })

  it('enabled=false：不渲染主按钮，原生 chat-send 可见与旧发送语义不变；手动档位 hint 仍展示', () => {
    const { state, onActivate } = makeAutoReading({
      enabled: false,
      hint: 'research.target.autoReading.hint.manual',
    })
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
      autoReading: state,
    })
    expect(screen.queryByTestId('rdlens-target-primary')).toBeNull()
    const root = screen.getByTestId('rdlens-target-composer')
    expect(root.className).not.toContain('[&_[data-testid=chat-send]]:hidden')
    expect(root).not.toHaveAttribute('data-auto-reading')
    expect(screen.getByTestId('chat-send')).toBeEnabled()
    const input = screen.getByTestId('chat-input')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenLastCalledWith('Question')
    expect(onActivate).not.toHaveBeenCalled()
    expect(screen.getByTestId('rdlens-auto-reading-hint')).toHaveTextContent(
      'research.target.autoReading.hint.manual',
    )
  })

  it('未传 autoReading：完全保持旧行为（无主按钮/无 hint/无隐藏 class），Ctrl+Enter 仍走旧 onSend', () => {
    const onSend = vi.fn(async () => true)
    renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      onSend,
    })
    expect(screen.queryByTestId('rdlens-target-primary')).toBeNull()
    expect(screen.queryByTestId('rdlens-auto-reading-hint')).toBeNull()
    expect(screen.getByTestId('rdlens-target-composer')).not.toHaveAttribute('data-auto-reading')
    expect(screen.getByTestId('chat-send')).toBeEnabled()
    fireEvent.keyDown(screen.getByTestId('chat-input'), { key: 'Enter', ctrlKey: true })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('两宽度（compact / 非 compact）都渲染唯一主按钮且换行不溢出：compact 位于工具栏内、非 compact 位于独立换行行', () => {
    const { state: compactState, onActivate: compactActivate } = makeAutoReading()
    const first = renderComposer({
      compact: true,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      autoReading: compactState,
    })
    const compactPrimary = screen.getByTestId('rdlens-target-primary')
    const compactToolbar = screen.getByTestId('research-draft-toolbar')
    expect(compactToolbar).toContainElement(compactPrimary)
    expect(compactToolbar.className).toContain('flex-wrap')
    expect(compactPrimary.className).toContain('shrink-0')
    expect(screen.queryByTestId('rdlens-target-primary-row')).toBeNull()
    fireEvent.click(compactPrimary)
    expect(compactActivate).toHaveBeenCalledTimes(1)
    first.unmount()

    const { state: wideState, onActivate: wideActivate } = makeAutoReading()
    renderComposer({
      compact: false,
      sessionWired: true,
      editorSnapshot: editorSnapshot({ draftText: 'Question' }),
      autoReading: wideState,
    })
    const widePrimary = screen.getByTestId('rdlens-target-primary')
    const wideRow = screen.getByTestId('rdlens-target-primary-row')
    expect(wideRow).toContainElement(widePrimary)
    expect(wideRow.className).toContain('flex-wrap')
    expect(widePrimary.className).toContain('shrink-0')
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    fireEvent.click(widePrimary)
    expect(wideActivate).toHaveBeenCalledTimes(1)
  })
})
