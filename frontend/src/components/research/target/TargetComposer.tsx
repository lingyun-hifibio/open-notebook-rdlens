'use client'

import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  ArrowRight,
  Check,
  GitCompareArrows,
  Telescope,
  Workflow,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import { useResearchScope } from '@/lib/research/scope'
import { useResearchScopeCapabilities } from '@/lib/research/scope-capabilities'
import {
  ResearchDraftComposer,
  deriveResearchDraftGate,
  researchDraftGateReasonKey,
} from '../ResearchDraftComposer'
import type {
  ResearchContextLevel,
  ResearchDraftGate,
  ResearchModelOption,
} from '@/lib/research/types'
import type { ResearchWorkPurpose } from '@/lib/research/types'
import type { UseResearchEditorResult } from '@/lib/hooks/use-research-editor'
import type { TargetAutoReadingState } from './use-target-conversation'

/**
 * 目标壳 composer（W1 #1104；UI 规格 v1 §5.5 UI-10/UI-11，§3.4）。
 *
 * - 复用 `ResearchDraftComposer`（加性 props：`mod-enter` 提交、52/170px、
 *   footerSlot、describedById），既有旧壳默认行为不变；
 * - 最小 52px、最大 170px；空输入不可提交、提交中禁用重复；
 * - 单篇限定 chip（BEH-02，可清除）可见可移除；
 * - 次级操作行：「对比资料」→ 打开既有面板作为中央次级视图；
 *   空 selected 时与 composer 同源阻断（BEH-03/F4）；深入研究在 P6 前
 *   **明确不可用**（不建假任务）；
 * - #1766（PR 1，UI3）：本次用途控件、模型窗口/已验证窗口/预算方式展示已移除；
 *   workPurpose / purposeInferenceAvailable 仅保留供空 selected 门禁兼容；
 *   其余旧用途 props 保留签名兼容，其中 purposeMenuOpen /
 *   onPurposeMenuOpenChange 已改为可选且不再被消费者使用；「聚焦／整篇文档」
 *   手动档位与计划上下文保留（PR 9 才移除）；
 * - #1766（PR 1，UI1）：compact 工具栏左侧工具组 + 同排行末发送；状态行
 *   快捷键提示右对齐（ml-auto）与发送按钮右边缘对齐，窄屏可换行不重叠；
 * - 门禁包含模型可用性（canExecute）与 submission capability（仅 true 放行），
 *   并对发送被阻断/失败给出可见原因（F1/F5/F12）。
 * - #1768（PR 6）：`autoReading.enabled === true` 时渲染自动阅读主按钮
 *   （`rdlens-target-primary`）并隐藏/禁用原生发送、接管 Ctrl/Cmd+Enter；
 *   缺省或 `enabled !== true` 时完全不改变旧行为。
 */

export function TargetComposer({
  sessionWired,
  editor,
  editorSnapshot,
  submissionReady,
  isStreaming,
  canExecute,
  blockedHint,
  scopeBlockedText,
  noActiveSession,
  sendError,
  onClearSendError,
  onSend,
  onOpenCompare,
  compareAvailable,
  compareBlockedReason = null,
  onOpenMindMap,
  mindMapAvailable = false,
  mindMapBlockedReason = null,
  secondaryBlockedReason,
  compactScopeChip,
  onCompactScopeChipActivate,
  selectionChip = null,
  workPurpose,
  purposeInferenceAvailable,
  contextLevel = 'focused',
  allowedContextLevels = ['focused'],
  onContextLevelChange = () => {},
  contextLevelBlockedText = null,
  historyTurnCount = 0,
  compact = false,
  autoReading,
}: {
  sessionWired: boolean
  editor: UseResearchEditorResult
  editorSnapshot: UseResearchEditorResult['snapshot']
  submissionReady: boolean | undefined
  isStreaming: boolean
  canExecute: boolean
  blockedHint: string
  scopeBlockedText: string | null
  /** runtime 可用但无活动会话（F3）：明确阻断并提示新建/选择会话 */
  noActiveSession: boolean
  /** 最近一次发送失败/被阻断的可见原因（F1/F5） */
  sendError: string | null
  onClearSendError: () => void
  onSend: (text: string) => Promise<boolean>
  onOpenCompare: () => void
  compareAvailable: boolean
  /** #1718 T5：比较不可用原因（如项目无资料）；缺省时回退通用说明。 */
  compareBlockedReason?: string | null
  /** #1482：思维导图入口（`capabilities.mind_map_read === true` 时渲染）。 */
  onOpenMindMap?: () => void
  mindMapAvailable?: boolean
  /** #1482：能力/模型/只读等入口阻断原因（选材不参与，选材在对话框内完成）。 */
  mindMapBlockedReason?: string | null
  /** 空 selected 时次级操作的阻断原因（与 composer 同源，F4） */
  secondaryBlockedReason: string | null
  /** §3.3 compact + 右栏打开时的当前范围紧凑标签 */
  compactScopeChip: string | null
  onCompactScopeChipActivate: () => void
  /**
   * W2 #1077（BEH-11 / UI 规格 v1 §5.7「选段带入讨论」）：阅读器选段 chip。
   * 与既有单篇 `singleChip` 并存；存在时**不改变**发送门禁，移除后请求不再
   * 携带 `selection_context`（壳层负责清理）。
   */
  selectionChip?: {
    readonly label: string
    readonly title?: string
    readonly onRemove: () => void
  } | null
  /**
   * #1106：下一请求的显式目的（null = 自动判断）。
   * #1766 PR 1：用途 UI 已移除，仅保留供空 selected 门禁（签名兼容）。
   */
  workPurpose: ResearchWorkPurpose | null
  /** #1766 PR 1：用途 UI 已移除；保留签名兼容 TargetConversation。 */
  onWorkPurposeChange: (purpose: ResearchWorkPurpose | null) => void
  /** 后端严格 `purpose_inference === true` 才放行空 selected（UI 已移除） */
  purposeInferenceAvailable: boolean
  /** #1766 PR 1：用途浮层已移除；保留为可选签名兼容。 */
  purposeMenuOpen?: boolean
  onPurposeMenuOpenChange?: (open: boolean) => void
  /** #1731 R12：当前上下文档位（默认 focused；仅后端协商时可选 document）。 */
  contextLevel?: ResearchContextLevel
  /** #1731 R12：后端协商的可用档位（focused 恒在首位）。 */
  allowedContextLevels?: readonly ResearchContextLevel[]
  onContextLevelChange?: (level: ResearchContextLevel) => void
  /** #1731 R12：all+document 的阻断提示（null = 未阻断）。 */
  contextLevelBlockedText?: string | null
  /**
   * #1731 MEDIUM-1：当前已确认模型。
   * #1766 PR 1：不再展示窗口/预算方式；保留签名兼容 TargetConversation。
   */
  confirmedModel?: ResearchModelOption | null
  /** #1731 MEDIUM-1：当前会话历史轮数（计划上下文的「历史」部分）。 */
  historyTurnCount?: number
  /** #1718 §3.3：目标壳一体式输入区的紧凑布局（加性；默认 false 保持旧行为）。 */
  compact?: boolean
  /**
   * #1768 PR6：自动阅读状态与主按钮（加性）。仅 `enabled === true` 时接管
   * 发送主按钮与快捷键；缺省/关闭时保持旧 composer 行为不变。
   */
  autoReading?: TargetAutoReadingState
}) {
  const { t } = useTranslation()
  const { isAdminReadonly } = useResearchWorkspace()
  const { mode, singlePin, clearSingle, selectedSourceIds, selectedNoteIds } = useResearchScope()
  const { allWithNote } = useResearchScopeCapabilities()
  // legacy（未装配会话）路径没有 editor 快照：本地草稿由 composer 内部维护，
  // 父层镜像一份用于发送（不改变既有输入行为）。
  const [localDraft, setLocalDraft] = useState('')
  // #1766（PR 1）：用途控件/浮层/焦点管理已移除；workPurpose 仅保留在门禁。
  const draftText = sessionWired ? editorSnapshot?.draftText ?? '' : localDraft
  const conversationSnapshot = {
    isBusy: isStreaming,
    isStreaming,
    activeTurnId: null,
    phase: isStreaming ? ('streaming' as const) : ('idle' as const),
  }

  // #1106/D5（§8.7）：headed global Chat 的空 selected 由 purpose 语义裁决——
  // 显式 exploration/writing，或 inference 能力严格 true 时的「自动判断」
  // （交服务端推断/422）；其余（inference off、显式 document_qa）保持既有
  // `scope_invalid` 本地阻断（旧壳 params 缺省 false，零回归）。
  const allowEmptySelectedScope =
    purposeInferenceAvailable &&
    (workPurpose === null || workPurpose === 'exploration' || workPurpose === 'writing')
  const rawGate: ResearchDraftGate = sessionWired
    ? deriveResearchDraftGate({
        editorSnapshot,
        conversationSnapshot,
        submissionReady,
        kind: 'global',
        allowEmptySelectedScope,
        allWithNote,
      })
    : {
        allowed: draftText.trim().length > 0 && !isStreaming && !isAdminReadonly,
        reason: null,
      }

  // 门禁收口（F1/F4/F5/F12 + F3）：
  // - 空 selected（BEH-03）与无活动会话（F3）不是"只显示原因"，必须真禁用；
  // - canExecute=false（无模型/不可用/保存中/只读）不能"可点但静默失败"；
  // - session 模式 submission capability 未确认时 `submissionReady===false`
  //   已由 deriveResearchDraftGate 阻断（hook 侧把 undefined 归一为 false）。
  const blockingReason =
    scopeBlockedText ??
    contextLevelBlockedText ??
    (noActiveSession ? t('research.target.composer.noActiveSession') : null) ??
    (!canExecute ? (blockedHint.length > 0 ? blockedHint : t('research.target.composer.modelUnavailable')) : null)
  const gate: ResearchDraftGate =
    blockingReason === null ? rawGate : { allowed: false, reason: rawGate.reason }

  // 阻断原因优先级：空 selected（BEH-03）> 无活动会话（F3）> 模型不可用
  // （F5）> 其他 session 门禁（保存/冲突/只读/空输入）。
  const gateReasonText =
    blockingReason ??
    (gate.allowed
      ? null
      : isAdminReadonly
        ? t('research.workbench.adminWriteDenied')
        : isStreaming
          ? t('research.errors.generationInProgress')
          : sessionWired && gate.reason !== null
            ? t(researchDraftGateReasonKey(gate.reason))
            : draftText.trim().length === 0
              ? t('research.target.composer.emptyDisabled')
              : null)

  // #1768 PR6：自动阅读主按钮（加性）。enabled 不为 true 时不渲染主按钮，
  // 原生 chat-send 与旧发送协议保持原样；hint 在两种模式下都按 hook 文案展示。
  const autoReadingEnabled = autoReading?.enabled === true
  const autoPrimary = autoReadingEnabled ? autoReading.primary : null
  const autoPrimaryReason = autoPrimary?.reason ?? null
  const autoPrimaryBlocked =
    autoPrimary === null || autoPrimary.disabled || autoPrimary.kind === 'checking'
  const autoReadingHint = autoReading?.hint ?? null
  const composingRef = useRef(false)

  const singleChip =
    mode === 'single' && singlePin !== null
      ? {
          label: t('research.target.composer.singleChip', { name: singlePin.sourceId }),
          onRemove: clearSingle,
        }
      : null

  const handleSend = (): void => {
    if (autoReadingEnabled) return
    if (!gate.allowed) return
    onClearSendError()
    void onSend(draftText)
  }

  const handleAutoPrimaryActivate = (): void => {
    if (autoPrimaryBlocked || autoPrimary === null) return
    autoPrimary.onActivate()
  }

  // #1768 PR6：自动模式 Ctrl/Cmd+Enter 在包裹层捕获并只调用 primary.onActivate；
  // Enter 继续由输入区作为换行处理；disabled/checking 时消费事件但不触发。
  const handleAutoKeyDownCapture = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!autoReadingEnabled) return
    if (event.key !== 'Enter') return
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey) return
    const native = event.nativeEvent
    // IME 组合输入期间不抢占、不发送，交给默认编辑行为。
    if (composingRef.current || native.isComposing || native.keyCode === 229) return
    event.preventDefault()
    event.stopPropagation()
    if (autoPrimaryBlocked || autoPrimary === null) return
    autoPrimary.onActivate()
  }

  const contextLevelLabelKey = (level: ResearchContextLevel): string =>
    level === 'document'
      ? 'research.target.composer.contextLevel.document'
      : 'research.target.composer.contextLevel.focused'
  const contextLevelSummary =
    contextLevel === 'document'
      ? t('research.target.composer.contextLevel.summaryDocument')
      : t('research.target.composer.contextLevel.summaryFocused')
  // LOW-1：入口契约只承认 focused/document（workspace 越界）；旧服务端若
  // 仍下发 workspace 按 focused 处理（allowedContextLevels 已由 capability
  // 归一过滤）。
  const normalizedContextLevel: ResearchContextLevel =
    contextLevel === 'document' && allowedContextLevels.includes('document')
      ? 'document'
      : 'focused'
  // LOW-4：all 下没有具体文献可读，Document 档位直接禁用并给出原因（不靠
  // 发送时静默失败/阻断）。显式阻断文案优先于通用禁用原因。
  const documentDisabled = mode === 'all' && allowedContextLevels.includes('document')
  const contextLevelHint =
    contextLevelBlockedText ??
    (documentDisabled ? t('research.target.composer.contextLevel.allDisabledHint') : null)
  // #1766（PR 1 UI3）：模型窗口/已验证窗口/预算方式展示已移除；仅保留
  // 计划上下文摘要（PR 9 才移除阅读与计划上下文）。
  const plannedDocumentSources =
    mode === 'single' ? 1 : mode === 'selected' ? selectedSourceIds.length : null
  const plannedContextParts = [
    normalizedContextLevel === 'document'
      ? t('research.target.composer.contextLevel.plan.fullDocument', {
          count: plannedDocumentSources ?? 0,
        })
      : t('research.target.composer.contextLevel.plan.snippets'),
    t('research.target.composer.contextLevel.plan.notes', {
      count: selectedNoteIds.length,
    }),
    t('research.target.composer.contextLevel.plan.history', {
      count: historyTurnCount,
    }),
  ]
  const plannedContextText = plannedContextParts.join(' · ')
  // #1731 R12：档位选择（默认 focused；仅后端声明时显示 document），并展示
  // 当前档位与实际计划上下文摘要（all+document 由阻断提示要求改选具体文献）。
  const contextLevelControl = (
    <div
      className={
        compact
          ? 'flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5'
          : 'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-1 pb-1'
      }
      data-testid="rdlens-target-context-level"
      data-context-level={normalizedContextLevel}
    >
      <span
        className="text-[11px]"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-context-level-label"
      >
        {t('research.target.composer.contextLevel.label')}
      </span>
      <div
        role="group"
        aria-label={t('research.target.composer.contextLevel.aria')}
        className="inline-flex min-w-0 items-center gap-0.5"
      >
        {allowedContextLevels.map((level) => {
          const selected = normalizedContextLevel === level
          const disabled = level === 'document' && mode === 'all'
          return (
            <button
              key={level}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              aria-disabled={disabled ? 'true' : undefined}
              className="inline-flex items-center gap-1 rounded-[3px] px-1.5 py-0.5 text-xs"
              style={{
                color: disabled ? 'var(--rdlens-ink-muted)' : 'var(--rdlens-ink)',
                backgroundColor: selected ? 'var(--rdlens-cite-field)' : 'transparent',
                opacity: disabled ? 0.6 : 1,
              }}
              onClick={() => {
                if (!disabled) onContextLevelChange(level)
              }}
              data-testid={`rdlens-target-context-level-${level}`}
              data-selected={selected ? 'true' : 'false'}
              data-disabled={disabled ? 'true' : 'false'}
            >
              {selected && <Check aria-hidden="true" className="h-3 w-3 shrink-0" />}
              {t(contextLevelLabelKey(level))}
            </button>
          )
        })}
      </div>
      <span
        className="min-w-0 text-[11px]"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-context-level-summary"
      >
        {contextLevelSummary}
      </span>
      {contextLevelHint !== null && (
        <span
          className="text-[11px]"
          role="status"
          style={{ color: 'var(--rdlens-warning)' }}
          data-testid="rdlens-target-context-level-blocked"
        >
          {contextLevelHint}
        </span>
      )}
      <div
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-context-plan"
        data-plan-level={normalizedContextLevel}
        data-plan-context={plannedContextText}
      >
        <span data-testid="rdlens-target-context-plan-context">
          {t('research.target.composer.contextLevel.plan.context', { value: plannedContextText })}
        </span>
      </div>
    </div>
  )

  // #1718 T5：比较/思维导图禁用必须给出可访问原因（保持 disabled 语义，
  // 不启用未完成功能）；空 selected 的范围阻断复用既有可见 secondary-blocked。
  const compareDisabled = !compareAvailable
  const compareReason = compareDisabled
    ? secondaryBlockedReason ?? compareBlockedReason ?? t('research.target.secondary.compareUnavailable')
    : null
  const compareReasonId =
    compareReason === null
      ? undefined
      : secondaryBlockedReason !== null
        ? 'rdlens-target-secondary-blocked'
        : 'rdlens-target-compare-reason'
  const mindMapDisabled = !mindMapAvailable || onOpenMindMap === undefined
  const mindMapReason = mindMapDisabled
    ? mindMapBlockedReason ?? t('research.target.secondary.mindMapUnavailable')
    : null

  const secondaryLabel = (
    <span className="sr-only">{t('research.target.secondary.label')}</span>
  )
  const compareButton = (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={compact ? 'h-7 gap-1 px-1.5 text-xs' : 'h-8 gap-1 px-2 text-xs'}
      disabled={!compareAvailable}
      title={compareReason ?? undefined}
      aria-describedby={compareReasonId}
      onClick={onOpenCompare}
      data-testid="rdlens-target-secondary-compare"
    >
      <GitCompareArrows aria-hidden="true" className="h-3.5 w-3.5" />
      {t('research.target.secondary.compare')}
    </Button>
  )
  const mindMapButton = (
    /* #1718 §3.3：对比资料/思维导图/深入研究始终作为三个独立控件呈现；
       能力未声明时控件禁用（不隐藏、不造第二套入口）。 */
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={compact ? 'h-7 gap-1 px-1.5 text-xs' : 'h-8 gap-1 px-2 text-xs'}
      disabled={mindMapDisabled}
      title={mindMapReason ?? undefined}
      aria-describedby={
        mindMapReason !== null ? 'rdlens-target-mind-map-reason' : undefined
      }
      onClick={() => onOpenMindMap?.()}
      data-testid="rdlens-target-secondary-mind-map"
    >
      <Workflow aria-hidden="true" className="h-3.5 w-3.5" />
      {t('research.target.secondary.mindMap')}
    </Button>
  )
  const deepResearchButton = (
    /* P6 前深入研究没有真实执行：只显示不可用原因，不建假任务、不弹确认。 */
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className={compact ? 'h-7 gap-1 px-1.5 text-xs' : 'h-8 gap-1 px-2 text-xs'}
      disabled
      aria-describedby="rdlens-target-deep-research-reason"
      data-testid="rdlens-target-secondary-deep-research"
    >
      <Telescope aria-hidden="true" className="h-3.5 w-3.5" />
      {t('research.target.secondary.deepResearch')}
    </Button>
  )

  const autoPrimaryButton =
    autoPrimary === null ? null : (
      <Button
        type="button"
        size="sm"
        className={
          compact ? 'ml-auto h-7 shrink-0 px-2 text-xs' : 'h-8 shrink-0 px-3 text-xs'
        }
        disabled={autoPrimary.disabled}
        title={autoPrimaryReason ?? undefined}
        aria-describedby={
          autoPrimaryReason === null
            ? undefined
            : autoPrimaryReason === autoReadingHint
              ? 'rdlens-auto-reading-hint'
              : 'rdlens-auto-reading-primary-reason'
        }
        onClick={handleAutoPrimaryActivate}
        data-testid="rdlens-target-primary"
        data-primary-kind={autoPrimary.kind}
      >
        {autoPrimary.label}
      </Button>
    )
  const autoPrimaryRow =
    autoPrimaryButton === null ? null : (
      <div
        className="flex min-w-0 flex-wrap items-center justify-end gap-2"
        data-testid="rdlens-target-primary-row"
      >
        {autoPrimaryButton}
      </div>
    )

  const secondaryButtons = (
    <>
      {secondaryLabel}
      {compareButton}
      {mindMapButton}
      {deepResearchButton}
    </>
  )

  const secondary = (
    <div className="flex min-w-0 flex-col gap-1">
      <div
        className={
          compact
            ? 'flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5'
            : 'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1'
        }
      >
        {secondaryButtons}
      </div>
      {compareReason !== null && compareReasonId === 'rdlens-target-compare-reason' && (
        <p
          id="rdlens-target-compare-reason"
          className="sr-only"
          data-testid="rdlens-target-secondary-compare-blocked"
        >
          {compareReason}
        </p>
      )}
      {mindMapReason !== null ? (
        <p
          id="rdlens-target-mind-map-reason"
          className={mindMapBlockedReason !== null ? 'text-xs' : 'sr-only'}
          data-testid="rdlens-target-secondary-mind-map-blocked"
          style={{ color: 'var(--rdlens-ink-muted)' }}
        >
          {mindMapReason}
        </p>
      ) : null}
      {/* 空 selected 时与 composer 同源阻断：说明原因与下一步（F4/BEH-03）。 */}
      {secondaryBlockedReason !== null && (
        <p
          id="rdlens-target-secondary-blocked"
          className="text-xs"
          role="status"
          style={{ color: 'var(--rdlens-warning)' }}
          data-testid="rdlens-target-secondary-blocked"
        >
          {secondaryBlockedReason}
        </p>
      )}
      <p
        id="rdlens-target-deep-research-reason"
        className="text-xs"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-deep-research-reason"
      >
        {t('research.target.secondary.deepResearchUnavailable')}
      </p>
    </div>
  )

  // #1718 F3：compact 的思维导图禁用原因内联在对应按钮旁（同一工具栏行，常态不增行）；
  // 只有空 selected 的范围阻断属于可增长异常区；深入研究原因在状态行内（唯一 id）。
  const compactMindMapReason =
    mindMapReason !== null ? (
      <p
        id="rdlens-target-mind-map-reason"
        className={
          mindMapBlockedReason !== null ? 'min-w-0 text-[11px] leading-4' : 'sr-only'
        }
        data-testid="rdlens-target-secondary-mind-map-blocked"
        style={{ color: 'var(--rdlens-ink-muted)' }}
      >
        {mindMapReason}
      </p>
    ) : null
  const compactCompareReason =
    compareReason !== null && compareReasonId === 'rdlens-target-compare-reason' ? (
      <p
        id="rdlens-target-compare-reason"
        className="sr-only"
        data-testid="rdlens-target-secondary-compare-blocked"
      >
        {compareReason}
      </p>
    ) : null

  const compactAux = (
    <>
      {secondaryBlockedReason !== null && (
        <p
          id="rdlens-target-secondary-blocked"
          className="text-xs"
          role="status"
          style={{ color: 'var(--rdlens-warning)' }}
          data-testid="rdlens-target-secondary-blocked"
        >
          {secondaryBlockedReason}
        </p>
      )}
    </>
  )
  const hasCompactAux = secondaryBlockedReason !== null

  // #1718 F3：常态空输入不是异常门禁——空输入禁用说明并入唯一状态行，不再占用
  // 独立 alert 行；任何真实阻断（无活动会话/范围/模型/保存等）仍走可增长 alert 区。
  const compactEmptyOnly =
    compact &&
    draftText.trim().length === 0 &&
    blockingReason === null &&
    !isAdminReadonly &&
    !isStreaming &&
    (!sessionWired || gate.reason === 'empty_draft')

  const compactToolbarSlot = (
    /* #1766 UI1：三工具收进单个弹性左组（flex-1 min-w-0 flex-wrap）；父工具栏中
       该组之后的发送按钮被推到行末，窄屏时组内/工具栏均可换行且互不重叠。 */
    <>
      <div
        className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5"
        data-testid="rdlens-target-toolbar-tools"
      >
        {secondaryLabel}
        {compareButton}
        {compactCompareReason}
        {mindMapButton}
        {compactMindMapReason}
        {deepResearchButton}
      </div>
      {/* #1768 PR6：自动模式主按钮占据原发送按钮的行末位置（原生发送由包裹层隐藏）。 */}
      {autoPrimaryButton}
    </>
  )

  const compactStatusSlot = (
    <>
      {compactEmptyOnly && (
        <span
          id="rdlens-target-composer-empty-hint"
          className="whitespace-nowrap"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-target-empty-disabled"
        >
          {t('research.target.composer.emptyDisabled')}
        </span>
      )}
      <span
        id="rdlens-target-deep-research-reason"
        className="whitespace-nowrap"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-deep-research-reason"
      >
        {t('research.target.secondary.deepResearchUnavailable')}
      </span>
      {/* #1766 UI1：快捷键提示作为状态行末项 + ml-auto，右边缘与发送按钮对齐。 */}
      <span
        id="rdlens-target-composer-shortcut"
        className="ml-auto whitespace-nowrap"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-composer-shortcut-hint"
      >
        {t('research.target.composer.shortcutHint')}
      </span>
    </>
  )

  const compactDescribedBy = compactEmptyOnly
    ? 'rdlens-target-composer-shortcut rdlens-target-composer-empty-hint'
    : 'rdlens-target-composer-shortcut'

  return (
    <div
      id="rdlens-target-composer"
      className={[
        compact
          ? 'shrink-0 space-y-1 rounded-[6px] border px-2 py-0.5'
          : 'shrink-0',
        autoReadingEnabled
          ? 'rdlens-auto-reading-active [&_[data-testid=chat-send]]:hidden'
          : null,
      ]
        .filter(Boolean)
        .join(' ')}
      style={
        compact
          ? { borderColor: 'var(--rdlens-line)', backgroundColor: 'var(--rdlens-paper)' }
          : undefined
      }
      data-compact={compact ? 'true' : undefined}
      data-auto-reading={autoReadingEnabled ? 'true' : undefined}
      onKeyDownCapture={autoReadingEnabled ? handleAutoKeyDownCapture : undefined}
      onCompositionStartCapture={
        autoReadingEnabled
          ? () => {
              composingRef.current = true
            }
          : undefined
      }
      onCompositionEndCapture={
        autoReadingEnabled
          ? () => {
              composingRef.current = false
            }
          : undefined
      }
      // A11Y-01：跳过链接指向输入区；tabIndex=-1 让片段导航真正把焦点落到
      // composer 容器（随后 Tab 进 textarea），而不只是滚动。
      tabIndex={-1}
      data-testid="rdlens-target-composer"
    >
      {compactScopeChip !== null && (
        <div className={compact ? 'min-w-0' : 'px-1 pb-1'}>
          {/* §3.3：compact + 右栏打开 → composer 显示范围紧凑标签，点击关闭右栏
              并聚焦左栏范围控件（不在此提供第二套范围控件）。 */}
          <button
            type="button"
            className="inline-flex max-w-full items-center gap-1 rounded-[4px] px-2 py-1 text-xs"
            style={{
              backgroundColor: 'var(--rdlens-cite-field)',
              color: 'var(--rdlens-ink)',
            }}
            aria-label={t('research.target.composer.scopeChipAria', { label: compactScopeChip })}
            onClick={onCompactScopeChipActivate}
            data-testid="rdlens-target-compact-scope-chip"
          >
            <span className="min-w-0 truncate">{compactScopeChip}</span>
            <ArrowRight aria-hidden="true" className="h-3 w-3 shrink-0" />
          </button>
        </div>
      )}
      {selectionChip !== null && (
        <div className={compact ? 'min-w-0' : 'px-1 pb-1'}>
          {/* W2 #1077/BEH-11：阅读器选段 → composer chip（独立于单篇 pin）。
              移除即清除 pending selection，后续请求不再携带 selection_context。 */}
          <div
            className="flex min-w-0 items-center gap-2 rounded-md border px-2 py-1"
            style={{
              borderColor: 'var(--rdlens-evidence)',
              backgroundColor: 'var(--rdlens-cite-field)',
            }}
            data-testid="rdlens-target-selection-chip"
          >
            <span className="min-w-0 truncate text-xs" title={selectionChip.title}>
              {selectionChip.label}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 shrink-0 px-1 text-xs"
              aria-label={t('research.selection.remove')}
              onClick={selectionChip.onRemove}
              data-testid="rdlens-target-selection-chip-remove"
            >
              ×
            </Button>
          </div>
        </div>
      )}
      {/* #1766 UI1/UI3：手动档位与计划上下文保留在输入区上方（两个形态一致，
          不占工具栏行）；输入框下方工具栏只放三工具与发送。 */}
      {contextLevelControl}
      <ResearchDraftComposer
        editorSnapshot={sessionWired ? editorSnapshot : null}
        conversationSnapshot={conversationSnapshot}
        gate={autoReadingEnabled ? { ...gate, allowed: false } : gate}
        gateReasonText={compactEmptyOnly ? null : gateReasonText}
        onDraftChange={(text) => {
          if (sessionWired) {
            editor.setDraftText(text)
          } else {
            setLocalDraft(text)
          }
        }}
        onSend={handleSend}
        onRetrySave={() => {
          if (sessionWired) void editor.retrySave()
        }}
        // #1718 R12：恢复草稿能力保持可达（旧壳/目标壳共用）。
        onRestoreDraft={editor.restoreDraft}
        selectionChip={singleChip}
        localDraftMode={!sessionWired}
        submitShortcut="mod-enter"
        // #1718 F3：目标壳（含 compact）输入最小高度按 UI 规格 §3.4 保持 52px；
        // 紧凑减高由 ResearchDraftComposer 的 block + outer py-0.5 提供；上限仍 170px。
        minHeightPx={52}
        maxHeightPx={170}
        describedById={compactDescribedBy}
        footerSlot={
          compact ? undefined : (
            <>
              {autoPrimaryRow}
              {secondary}
            </>
          )
        }
        toolbarSlot={compact ? compactToolbarSlot : undefined}
        statusSlot={compact ? compactStatusSlot : undefined}
        auxSlot={compact && hasCompactAux ? compactAux : undefined}
        compact={compact}
      />
      {autoReadingHint !== null && (
        <p
          id="rdlens-auto-reading-hint"
          className={
            compact ? 'min-w-0 break-words text-[11px] leading-4' : 'px-4 pb-1 text-xs'
          }
          role="status"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-auto-reading-hint"
        >
          {autoReadingHint}
        </p>
      )}
      {autoPrimaryReason !== null && autoPrimaryReason !== autoReadingHint && (
        <p
          id="rdlens-auto-reading-primary-reason"
          className={
            compact ? 'min-w-0 break-words text-[11px] leading-4' : 'px-4 pb-1 text-xs'
          }
          role="status"
          style={{ color: 'var(--rdlens-warning)' }}
          data-testid="rdlens-auto-reading-primary-reason"
        >
          {autoPrimaryReason}
        </p>
      )}
      {/* F1：发送被阻断/失败的可视原因（不再静默吞掉 false）。 */}
      {sendError !== null && (
        <div className={compact ? 'max-h-20 overflow-y-auto' : undefined}>
          <p
            className={
              compact
                ? 'text-xs font-medium'
                : 'px-4 pt-1 text-xs font-medium'
            }
            role="alert"
            style={{ color: 'var(--rdlens-warning)' }}
            data-testid="rdlens-target-send-error"
          >
            {sendError}
          </p>
        </div>
      )}
      {!compact && (
        <p
          id="rdlens-target-composer-shortcut"
          className="px-4 pb-2 text-[11px]"
          style={{ color: 'var(--rdlens-ink-muted)' }}
        >
          {t('research.target.composer.shortcutHint')}
        </p>
      )}
    </div>
  )
}
