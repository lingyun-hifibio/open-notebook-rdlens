'use client'

import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Check,
  ChevronDown,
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
import {
  RESEARCH_WORK_PURPOSES,
  workPurposeLabelKey,
  type ResearchWorkPurpose,
} from '@/lib/research/types'
import type { UseResearchEditorResult } from '@/lib/hooks/use-research-editor'

/**
 * 目标壳 composer（W1 #1104；UI 规格 v1 §5.5 UI-10/UI-11，§3.4）。
 *
 * - 复用 `ResearchDraftComposer`（加性 props：`mod-enter` 提交、52/170px、
 *   footerSlot、describedById），既有旧壳默认行为不变；
 * - 最小 52px、最大 170px；空输入不可提交、提交中禁用重复；
 * - 单篇限定 chip（BEH-02，可清除）可见可移除；
 * - 次级操作行：比较资料 → 打开既有面板作为中央次级视图；
 *   空 selected 时与 composer 同源阻断（BEH-03/F4）；深入研究在 P6 前
 *   **明确不可用**（不建假任务）；
 * - 「本次用途」（UI-11，#1106）：摘要常显 + 展开三选（资料查询/探索讨论/
 *   写作业）+「自动判断」控件态；默认自动判断，显式选择才在请求携带
 *   `work_purpose`（自动判断 = 省略字段）；后端 `purpose_inference` 非严格
 *   true 时只显示「默认（资料问答）」静态摘要，**不造假控件**（fail-closed）；
 * - 门禁包含模型可用性（canExecute）与 submission capability（仅 true 放行），
 *   并对发送被阻断/失败给出可见原因（F1/F5/F12）。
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
  onWorkPurposeChange,
  purposeInferenceAvailable,
  purposeMenuOpen,
  onPurposeMenuOpenChange,
  contextLevel = 'focused',
  allowedContextLevels = ['focused'],
  onContextLevelChange = () => {},
  contextLevelBlockedText = null,
  confirmedModel = null,
  historyTurnCount = 0,
  compact = false,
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
  /** #1106：下一请求的显式目的（null = 自动判断） */
  workPurpose: ResearchWorkPurpose | null
  onWorkPurposeChange: (purpose: ResearchWorkPurpose | null) => void
  /** 后端严格 `purpose_inference === true` 才渲染真实用途控件（fail-closed） */
  purposeInferenceAvailable: boolean
  /** 展开态由父层拥有（回答脚注「改用途」入口也能打开） */
  purposeMenuOpen: boolean
  onPurposeMenuOpenChange: (open: boolean) => void
  /** #1731 R12：当前上下文档位（默认 focused；仅后端协商时可选 document）。 */
  contextLevel?: ResearchContextLevel
  /** #1731 R12：后端协商的可用档位（focused 恒在首位）。 */
  allowedContextLevels?: readonly ResearchContextLevel[]
  onContextLevelChange?: (level: ResearchContextLevel) => void
  /** #1731 R12：all+document 的阻断提示（null = 未阻断）。 */
  contextLevelBlockedText?: string | null
  /**
   * #1731 MEDIUM-1：当前已确认模型（提交前展示窗口/预算方式与计划上下文）。
   * 缺失/旧 payload → 未知（不伪造已验证窗口）。
   */
  confirmedModel?: ResearchModelOption | null
  /** #1731 MEDIUM-1：当前会话历史轮数（计划上下文的「历史」部分）。 */
  historyTurnCount?: number
  /** #1718 §3.3：目标壳一体式输入区的紧凑布局（加性；默认 false 保持旧行为）。 */
  compact?: boolean
}) {
  const { t } = useTranslation()
  const { isAdminReadonly } = useResearchWorkspace()
  const { mode, singlePin, clearSingle, selectedSourceIds, selectedNoteIds } = useResearchScope()
  const { allWithNote } = useResearchScopeCapabilities()
  // legacy（未装配会话）路径没有 editor 快照：本地草稿由 composer 内部维护，
  // 父层镜像一份用于发送（不改变既有输入行为）。
  const [localDraft, setLocalDraft] = useState('')
  const purposeToggleRef = useRef<HTMLButtonElement | null>(null)
  const purposeRootRef = useRef<HTMLDivElement | null>(null)
  // 从回答脚注「改用途」打开时，显式把焦点送到用途控件（键盘可达）；
  // 由控件自身展开时焦点已在按钮上，重复 focus 无副作用。
  useEffect(() => {
    if (purposeMenuOpen) purposeToggleRef.current?.focus()
  }, [purposeMenuOpen])
  // #120 L3：展开时点面板外关闭（与 Esc/再次点 toggle 并列）；点外关闭不抢焦点。
  useEffect(() => {
    if (!purposeMenuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const root = purposeRootRef.current
      const target = event.target
      if (root !== null && target instanceof Node && !root.contains(target)) {
        onPurposeMenuOpenChange(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [purposeMenuOpen, onPurposeMenuOpenChange])
  const closePurposeMenu = (): void => {
    onPurposeMenuOpenChange(false)
    purposeToggleRef.current?.focus()
  }
  // A11Y-02 / T4：浮层打开时在 document 捕获阶段独占 Esc——关闭浮层并把焦点
  // 还给 purpose trigger；同时阻断同一按键冒泡触发的右栏关闭，避免焦点被
  // 右栏触发控件抢回（真实浏览器以 document 为 React 根时 stopPropagation
  // 不能阻止同一节点上的右栏 Esc 监听）。
  useEffect(() => {
    if (!purposeMenuOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onPurposeMenuOpenChange(false)
      purposeToggleRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [purposeMenuOpen, onPurposeMenuOpenChange])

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

  const singleChip =
    mode === 'single' && singlePin !== null
      ? {
          label: t('research.target.composer.singleChip', { name: singlePin.sourceId }),
          onRemove: clearSingle,
        }
      : null

  const handleSend = (): void => {
    if (!gate.allowed) return
    onClearSendError()
    void onSend(draftText)
  }

  // #1106（UI-11）：三契约值 + 「自动判断」控件态（null = 省略请求字段）。
  const purposeOptions: ReadonlyArray<{
    value: ResearchWorkPurpose | null
    testId: string
    labelKey: string
  }> = [
    { value: null, testId: 'auto', labelKey: 'research.target.composer.purpose.auto' },
    ...RESEARCH_WORK_PURPOSES.map((value) => ({
      value,
      testId: value,
      labelKey: workPurposeLabelKey(value),
    })),
  ]
  const purposeSummary =
    workPurpose === null
      ? t('research.target.composer.purpose.auto')
      : t(workPurposeLabelKey(workPurpose))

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
  // MEDIUM-1：提交前上下文计划（随模型/档位/范围变化更新）。
  const modelWindow =
    typeof confirmedModel?.context_window === 'number' && confirmedModel.context_window > 0
      ? String(confirmedModel.context_window)
      : t('research.target.composer.contextLevel.plan.unknown')
  // 已验证窗口来自服务端生成后核验（verified_route）；提交前不可知，绝不用
  // 目录窗口冒充。
  const verifiedWindowText = t('research.target.composer.contextLevel.plan.unknown')
  const budgetCap = confirmedModel?.interactive_input_cap
  const budgetMethodText =
    typeof budgetCap !== 'number'
      ? t('research.target.composer.contextLevel.plan.unknown')
      : budgetCap === 0
        ? t('research.target.composer.contextLevel.plan.budgetAutomatic')
        : t('research.target.composer.contextLevel.plan.budgetExplicit', {
            cap: String(budgetCap),
          })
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
        data-plan-window={modelWindow}
        data-plan-budget={budgetMethodText}
        data-plan-context={plannedContextText}
      >
        <span data-testid="rdlens-target-context-plan-window">
          {t('research.target.composer.contextLevel.plan.window', { value: modelWindow })}
        </span>
        <span data-testid="rdlens-target-context-plan-verified-window">
          {t('research.target.composer.contextLevel.plan.verifiedWindow', {
            value: verifiedWindowText,
          })}
        </span>
        <span data-testid="rdlens-target-context-plan-budget">
          {t('research.target.composer.contextLevel.plan.budget', { value: budgetMethodText })}
        </span>
        <span data-testid="rdlens-target-context-plan-context">
          {t('research.target.composer.contextLevel.plan.context', { value: plannedContextText })}
        </span>
      </div>
    </div>
  )

  const purposeControl = !purposeInferenceAvailable ? (
    <div
      className={
        compact
          ? 'flex min-w-[12rem] flex-1 items-center max-lg:flex-none max-lg:basis-full'
          : 'flex min-w-0 px-1 pb-1.5'
      }
      data-testid="rdlens-target-purpose"
      data-purpose="default"
      data-purpose-inference="false"
    >
      {/* 后端未声明推断能力（flag off/旧后端）：诚实显示缺省资料问答，
          不渲染三选/自动判断假控件（BEH-14/ST-09）。 */}
      <p
        className={compact ? 'min-w-0 truncate text-xs' : 'text-xs'}
        title={compact ? t('research.target.composer.purpose.defaultSummary') : undefined}
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-purpose-default"
      >
        {t('research.target.composer.purpose.defaultSummary')}
      </p>
    </div>
  ) : (
    <div
      ref={purposeRootRef}
      className={
        compact
          ? 'relative flex min-w-[12rem] flex-1 items-center self-stretch max-lg:flex-none max-lg:basis-full'
          : 'relative flex min-w-0 flex-col gap-1 px-1 pb-1.5'
      }
      data-testid="rdlens-target-purpose"
      data-purpose={workPurpose ?? 'auto'}
      data-purpose-inference="true"
    >
      <div
        className={
          compact
            ? 'flex min-w-0 flex-1 items-center gap-x-2'
            : 'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1'
        }
      >
        <button
          ref={purposeToggleRef}
          type="button"
          className={
            compact
              ? 'inline-flex min-w-0 max-w-full items-center gap-1 rounded-[3px] px-1 py-0.5 text-xs'
              : 'inline-flex max-w-full items-center gap-1 rounded-[3px] px-1 py-0.5 text-xs'
          }
          style={{ color: 'var(--rdlens-ink)' }}
          aria-expanded={purposeMenuOpen}
          aria-controls={purposeMenuOpen ? 'rdlens-target-purpose-options' : undefined}
          aria-label={t('research.target.composer.purpose.aria', { value: purposeSummary })}
          title={
            compact
              ? t('research.target.composer.purpose.summary', { value: purposeSummary })
              : undefined
          }
          onClick={() => onPurposeMenuOpenChange(!purposeMenuOpen)}
          data-testid="rdlens-target-purpose-toggle"
        >
          <span className="min-w-0 truncate">
            {t('research.target.composer.purpose.summary', { value: purposeSummary })}
          </span>
          <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0" />
        </button>
        {!compact && (
          <span className="text-[11px]" style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.target.composer.purpose.autoHint')}
          </span>
        )}
      </div>
      {purposeMenuOpen && (
        <div
          id="rdlens-target-purpose-options"
          role="group"
          aria-label={t('research.target.composer.purpose.optionsAria')}
          className={
            compact
              ? 'absolute left-0 top-full z-20 mt-1 flex w-full min-w-[180px] max-w-[320px] flex-col gap-0.5 rounded-[4px] border p-1 shadow-md'
              : 'flex min-w-0 flex-col gap-0.5 rounded-[4px] border p-1'
          }
          style={{ borderColor: 'var(--rdlens-line)', backgroundColor: 'var(--rdlens-paper)' }}
          data-testid="rdlens-target-purpose-options"
        >
          {compact && (
            <p
              className="px-1.5 pb-0.5 text-[11px]"
              style={{ color: 'var(--rdlens-ink-muted)' }}
              data-testid="rdlens-target-purpose-autohint"
            >
              {t('research.target.composer.purpose.autoHint')}
            </p>
          )}
          {purposeOptions.map((option) => {
            const selected = workPurpose === option.value
            const writingHintId = 'rdlens-target-purpose-writing-hint'
            return (
              <button
                key={option.testId}
                type="button"
                aria-pressed={selected}
                aria-describedby={
                  option.value === 'writing' ? writingHintId : undefined
                }
                onClick={() => {
                  onWorkPurposeChange(option.value)
                  closePurposeMenu()
                }}
                data-testid={`rdlens-target-purpose-option-${option.testId}`}
                data-selected={selected ? 'true' : 'false'}
                className="flex min-w-0 items-start gap-1.5 rounded-[3px] px-1.5 py-1 text-left text-xs"
                style={{
                  color: 'var(--rdlens-ink)',
                  backgroundColor: selected ? 'var(--rdlens-cite-field)' : 'transparent',
                }}
              >
                {/* 状态不只靠颜色：选中项有勾选图标 + aria-pressed。 */}
                <Check
                  aria-hidden="true"
                  className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${selected ? '' : 'invisible'}`}
                />
                <span className="min-w-0">
                  <span className="block font-medium">{t(option.labelKey)}</span>
                  {option.value === 'writing' && (
                    // D8/W1 诚实边界：写作行为仍是 legacy，完整写作属 W3。
                    <span
                      id={writingHintId}
                      className="block"
                      style={{ color: 'var(--rdlens-ink-muted)' }}
                      data-testid="rdlens-target-purpose-writing-hint"
                    >
                      {t('research.target.composer.purpose.writingHint')}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
      )}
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
    /* #1718 §3.3：比较资料/思维导图/深入研究始终作为三个独立控件呈现；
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
    <>
      {contextLevelControl}
      {purposeControl}
      {secondaryLabel}
      {compareButton}
      {compactCompareReason}
      {mindMapButton}
      {compactMindMapReason}
      {deepResearchButton}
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
        id="rdlens-target-composer-shortcut"
        className="whitespace-nowrap"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-composer-shortcut-hint"
      >
        {t('research.target.composer.shortcutHint')}
      </span>
      <span
        id="rdlens-target-deep-research-reason"
        className="whitespace-nowrap"
        style={{ color: 'var(--rdlens-ink-muted)' }}
        data-testid="rdlens-target-deep-research-reason"
      >
        {t('research.target.secondary.deepResearchUnavailable')}
      </span>
    </>
  )

  const compactDescribedBy = compactEmptyOnly
    ? 'rdlens-target-composer-shortcut rdlens-target-composer-empty-hint'
    : 'rdlens-target-composer-shortcut'

  return (
    <div
      id="rdlens-target-composer"
      className={
        compact
          ? 'shrink-0 space-y-1 rounded-[6px] border px-2 py-0.5'
          : 'shrink-0'
      }
      style={
        compact
          ? { borderColor: 'var(--rdlens-line)', backgroundColor: 'var(--rdlens-paper)' }
          : undefined
      }
      data-compact={compact ? 'true' : undefined}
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
      {!compact && contextLevelControl}
      {!compact && purposeControl}
      <ResearchDraftComposer
        editorSnapshot={sessionWired ? editorSnapshot : null}
        conversationSnapshot={conversationSnapshot}
        gate={gate}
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
        footerSlot={compact ? undefined : secondary}
        toolbarSlot={compact ? compactToolbarSlot : undefined}
        statusSlot={compact ? compactStatusSlot : undefined}
        auxSlot={compact && hasCompactAux ? compactAux : undefined}
        compact={compact}
      />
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
