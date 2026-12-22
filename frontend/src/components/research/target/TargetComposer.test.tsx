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
import type {
  EditorSnapshot,
  ResearchContextLevel,
  ResearchModelOption,
  ResearchWorkPurpose,
} from '@/lib/research/types'
import { deriveResearchDraftGate } from '../ResearchDraftComposer'

// W1 #1106 PR-B（UI-11）：composer「本次用途」专属测试——
// 摘要/展开三选/自动判断控件态/能力关闭静态摘要/写作 W3 诚实文案/
// 键盘 Esc+焦点/状态非仅颜色（aria-pressed）。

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
      onSend={async () => true}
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

describe('TargetComposer #1106 本次用途', () => {
  it('默认自动判断：摘要显示自动判断，展开后四选项、auto aria-pressed', () => {
    renderComposer()
    const container = screen.getByTestId('rdlens-target-purpose')
    expect(container).toHaveAttribute('data-purpose', 'auto')
    expect(container).toHaveAttribute('data-purpose-inference', 'true')
    const toggle = screen.getByTestId('rdlens-target-purpose-toggle')
    expect(toggle).toHaveTextContent('research.target.composer.purpose.summary')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    // LOW：未展开时不得输出悬空 aria-controls。
    expect(toggle).not.toHaveAttribute('aria-controls')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAttribute('aria-controls', 'rdlens-target-purpose-options')
    expect(screen.getByTestId('rdlens-target-purpose-options')).toBeInTheDocument()
    for (const id of ['auto', 'document_qa', 'exploration', 'writing']) {
      expect(screen.getByTestId(`rdlens-target-purpose-option-${id}`)).toBeInTheDocument()
    }
    expect(screen.getByTestId('rdlens-target-purpose-option-auto')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByTestId('rdlens-target-purpose-option-exploration')).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  it('选择探索讨论 → 回调 exploration、摘要更新、菜单收起', () => {
    const onChange = vi.fn()
    renderComposer({ onChange })
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-toggle'))
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-option-exploration'))
    expect(onChange).toHaveBeenCalledWith('exploration')
    expect(screen.getByTestId('rdlens-target-purpose')).toHaveAttribute(
      'data-purpose',
      'exploration',
    )
    expect(screen.getByTestId('rdlens-target-purpose-toggle')).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
  })

  it('写作选项展示诚实 W3 文案；选择写作 → writing', () => {
    const onChange = vi.fn()
    renderComposer({ onChange })
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-toggle'))
    expect(screen.getByTestId('rdlens-target-purpose-writing-hint')).toHaveTextContent(
      'research.target.composer.purpose.writingHint',
    )
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-option-writing'))
    expect(onChange).toHaveBeenCalledWith('writing')
  })

  it('显式态下选择自动判断 → null（省略字段由服务端推断）', () => {
    const onChange = vi.fn()
    renderComposer({ initialPurpose: 'exploration', onChange })
    expect(screen.getByTestId('rdlens-target-purpose')).toHaveAttribute(
      'data-purpose',
      'exploration',
    )
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-toggle'))
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-option-auto'))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('能力位非严格 true：只显示「默认（资料问答）」静态摘要，不渲染假控件', () => {
    renderComposer({ capability: false })
    const container = screen.getByTestId('rdlens-target-purpose')
    expect(container).toHaveAttribute('data-purpose', 'default')
    expect(container).toHaveAttribute('data-purpose-inference', 'false')
    expect(screen.getByTestId('rdlens-target-purpose-default')).toHaveTextContent(
      'research.target.composer.purpose.defaultSummary',
    )
    expect(screen.queryByTestId('rdlens-target-purpose-toggle')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
  })

  it('键盘：Esc 关闭展开并把焦点还给用途控件', () => {
    renderComposer({ initialMenuOpen: true })
    const toggle = screen.getByTestId('rdlens-target-purpose-toggle')
    expect(screen.getByTestId('rdlens-target-purpose-options')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByTestId('rdlens-target-purpose-options'), { key: 'Escape' })
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
    expect(document.activeElement).toBe(toggle)
  })

  it('外部打开（回答「改用途」入口）时把焦点送到用途控件', () => {
    renderComposer({ initialMenuOpen: true })
    expect(document.activeElement).toBe(screen.getByTestId('rdlens-target-purpose-toggle'))
  })

  it('#120 L3：点面板内不关闭；点面板外关闭（不抢焦点）', () => {
    renderComposer({ initialMenuOpen: true })
    fireEvent.pointerDown(screen.getByTestId('rdlens-target-purpose-options'))
    expect(screen.getByTestId('rdlens-target-purpose-options')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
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
  it('compact：根标记 data-compact，用途选项浮层不占文档流；比较/导图/深入研究始终独立渲染', () => {
    renderComposer({ compact: true, initialMenuOpen: true })

    expect(screen.getByTestId('rdlens-target-composer')).toHaveAttribute(
      'data-compact',
      'true',
    )
    expect(screen.getByTestId('rdlens-target-secondary-compare')).toBeInTheDocument()
    const mindMap = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(mindMap).toBeInTheDocument()
    // 未声明 onOpenMindMap/能力时禁用（不隐藏，不造假入口）。
    expect(mindMap).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-secondary-compare')).toBeEnabled()
    expect(screen.getByTestId('rdlens-target-secondary-deep-research')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-deep-research-reason')).toBeInTheDocument()

    const options = screen.getByTestId('rdlens-target-purpose-options')
    expect(options.className).toContain('absolute')
    expect(options.className).toContain('top-full')
  })

  it('默认（旧调用）：不加 data-compact，用途选项保持既有文档流布局', () => {
    renderComposer({ initialMenuOpen: true })

    expect(screen.getByTestId('rdlens-target-composer')).not.toHaveAttribute(
      'data-compact',
    )
    const options = screen.getByTestId('rdlens-target-purpose-options')
    expect(options.className).not.toContain('absolute')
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
// 以下契约锁定「单工具栏 + 单状态行」结构，防止再退回独立用途行 / 常显保存行 /
// 三按钮原因行 / 独立快捷键行的多行堆叠（旧结构约 194px）。
describe('TargetComposer · #1718 F3 紧凑布局契约', () => {
  it('compact：用途、比较/导图/深入研究与发送收敛到同一条底部工具栏', () => {
    renderComposer({ compact: true })
    const toolbar = screen.getByTestId('research-draft-toolbar')
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-purpose'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-compare'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-mind-map'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-deep-research'))
    expect(toolbar).toContainElement(screen.getByTestId('chat-send'))
    // 旧独立用途行不再占用文档流：用途控件不在 composer 根的直接子块层。
    const purpose = screen.getByTestId('rdlens-target-purpose')
    expect(purpose.parentElement).not.toBe(screen.getByTestId('rdlens-target-composer'))
  })

  it('compact：保存状态、快捷键、空输入禁用说明、深入研究原因合并为唯一状态行', () => {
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
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.target.composer.noActiveSession',
    )
    expect(screen.queryByTestId('rdlens-target-empty-disabled')).toBeNull()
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

  it('非 compact 旧调用：不出现紧凑工具栏/状态行，用途与按钮保持旧布局', () => {
    renderComposer({ sessionWired: true, editorSnapshot: editorSnapshot({ draftText: '' }) })
    expect(screen.queryByTestId('research-draft-toolbar')).toBeNull()
    expect(screen.queryByTestId('research-draft-status-row')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-empty-disabled')).toBeNull()
    // 用途控件仍是 composer 根的直接子块（独立一行），不与按钮合并。
    const purpose = screen.getByTestId('rdlens-target-purpose')
    const composerRoot = screen.getByTestId('rdlens-target-composer')
    expect(purpose.parentElement).toBe(composerRoot)
    // 旧位置快捷键说明仍存在（独立行 id 不变）。
    expect(document.getElementById('rdlens-target-composer-shortcut')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-deep-research-reason')).toBeInTheDocument()
  })

  it('compact：<1024 视口 purpose 独占一行、Send 左对齐；≥1024 保留 flex-1/ml-auto 基线', () => {
    // <1024 时 TargetShell 的 main 为既有 min-w-[640px]（767 下右侧被裁切），
    // purpose 若继续 flex-1 会把 Compare/Mind map 推到可视区之外（F3 回归）。
    // 用 max-lg 变体让 purpose 在窄视口独占一行、Send 不再被 ml-auto 推到行尾；
    // 无前缀类保持原样，确保 ≥1024 视觉与高度预算不变。
    const first = renderComposer({ compact: true })
    const purpose = screen.getByTestId('rdlens-target-purpose')
    expect(purpose.className).toContain('flex-1')
    expect(purpose.className).toContain('max-lg:flex-none')
    expect(purpose.className).toContain('max-lg:basis-full')
    const send = screen.getByTestId('chat-send')
    expect(send.className).toContain('ml-auto')
    expect(send.className).toContain('max-lg:ml-0')
    first.unmount()

    // 能力关闭时的缺省摘要分支同样需要窄视口独占行。
    renderComposer({ compact: true, capability: false })
    const defaultPurpose = screen.getByTestId('rdlens-target-purpose')
    expect(defaultPurpose.className).toContain('flex-1')
    expect(defaultPurpose.className).toContain('max-lg:flex-none')
    expect(defaultPurpose.className).toContain('max-lg:basis-full')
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

  it('#1731 MEDIUM-1：提交前显示当前模型窗口与预算方式（随档位更新）', () => {
    renderComposer({
      contextLevel: 'focused',
      allowedContextLevels: ['focused', 'document'],
      confirmedModel: { model_id: 'm1', context_window: 128000, interactive_input_cap: 0 },
      historyTurnCount: 3,
    })
    const plan = screen.getByTestId('rdlens-target-context-plan')
    expect(plan).toHaveAttribute('data-plan-level', 'focused')
    expect(plan).toHaveAttribute('data-plan-window', '128000')
    expect(plan).toHaveAttribute('data-plan-budget', 'research.target.composer.contextLevel.plan.budgetAutomatic')
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.snippets',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.history',
    )
  })

  it('#1731 MEDIUM-1：显式预算上限与 document 档位计划上下文', () => {
    renderComposer({
      contextLevel: 'document',
      allowedContextLevels: ['focused', 'document'],
      confirmedModel: { model_id: 'm1', context_window: 128000, interactive_input_cap: 32000 },
      historyTurnCount: 3,
    })
    const plan = screen.getByTestId('rdlens-target-context-plan')
    expect(plan).toHaveAttribute(
      'data-plan-budget',
      'research.target.composer.contextLevel.plan.budgetExplicit',
    )
    expect(plan).toHaveAttribute('data-plan-level', 'document')
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.fullDocument',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.notes',
    )
    expect(plan.getAttribute('data-plan-context')).toContain(
      'research.target.composer.contextLevel.plan.history',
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
