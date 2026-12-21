'use client'

/**
 * 草稿 composer（#602 第三批 PR-4，DESIGN §5.4 / §5.8 / §6.1 / §8.2 / §9.2）。
 *
 * 职责：
 * - 多行 textarea：自动增高到上限后内部滚动；保留换行/首尾空白/非 ASCII；
 *   绝不本地 `trim()` 覆盖 editor 草稿；
 * - 键盘：Enter 发送（非 IME 组合、无 Shift），Shift+Enter 换行，IME 期间不发送；
 * - 可见保存状态（未保存/保存中/已保存/冲突/受阻/只读）与重试保存入口；
 * - 发送门禁：按钮 `disabled` 不是唯一信号，非空原因必须显示在输入区。
 *
 * 本 PR 不接发送/SSE/submit hold（PR-5a）；`onSend` 只做既有分派的转发，
 * 发送后不清稿（清稿由 PR-5a 的原子提交协议承接）。adopt-server-version /
 * save-local-over-server / submission 恢复回调仅暴露，不渲染（PR-5b）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import { hasUnpairedSurrogate } from '@/lib/research/editor-machine'
import type {
  EditorSnapshot,
  ResearchConversationSnapshot,
  ResearchDraftGate,
  ResearchDraftGateReason,
  ResearchDraftSaveState,
} from '@/lib/research/types'

export interface ResearchDraftComposerProps {
  readonly editorSnapshot: EditorSnapshot | null
  readonly conversationSnapshot: ResearchConversationSnapshot
  readonly gate: ResearchDraftGate
  /** 门禁原因文案（父层已 `t()` 映射）；空表示无需展示。 */
  readonly gateReasonText: string | null
  readonly onDraftChange: (text: string) => void
  readonly onSend: () => void
  readonly onRetrySave: () => void
  /** 本机草稿恢复入口（DESIGN §3.5）；PR-5b 完整呈现。 */
  readonly onRestoreDraft?: (writerId: string) => void
  /**
   * Issue #1013（D1-E-2）§2.11：选段 chip（composer 上方）。
   * - 存在时发送可用性**不变**（不额外 gate）；
   * - `onRemove` 移除后请求不再携带 selection_context；
   * - capability 不可用时父层不渲染该 chip（UI 全部隐藏）。
   */
  readonly selectionChip?: {
    readonly label: string
    readonly title?: string
    readonly onRemove: () => void
    readonly disabled?: boolean
  } | null
  /** 仅暴露给后续 PR（本 PR 不渲染按钮）：采纳服务端版本。 */
  readonly onAdoptServerVersion?: () => void
  /** 仅暴露给后续 PR（本 PR 不渲染按钮）：用本机版本覆盖服务端。 */
  readonly onSaveLocalOverServer?: () => void
  /** 仅暴露给后续 PR（本 PR 不渲染按钮）：提交结果查回/结算。 */
  readonly onReconcileSubmission?: () => void
  /**
   * Coverage 本地草稿模式（PR-4 修复：all_selected 使用独立本地草稿）：
   * 不渲染会话保存状态/重试/恢复入口，也不受会话 editor 保存状态影响。
   */
  readonly localDraftMode?: boolean
  /**
   * PR-6（§8.2）：父层在“切换会话前焦点在输入框”时递增该 token，
   * 加载完成后把焦点还给 textarea；其它情况不抢焦点。
   */
  readonly focusRequestToken?: number
  /**
   * W1 #1104（目标壳 UI-10）：提交快捷键。
   * - `enter`（默认，旧壳行为不变）：Enter 发送、Shift+Enter 换行；
   * - `mod-enter`：Ctrl/Cmd+Enter 发送、Enter 换行（目标壳规格 §5.5）。
   */
  readonly submitShortcut?: 'enter' | 'mod-enter'
  /** W1 #1104：textarea 最小高度（px，默认 36；目标壳 52，§3.4）。 */
  readonly minHeightPx?: number
  /** W1 #1104：textarea 自动增高上限（px，默认 160；目标壳 170，§3.4）。 */
  readonly maxHeightPx?: number
  /**
   * W1 #1104：composer 下方附加区（目标壳次级操作行：证据搜索/比较/深入研究）。
   * 渲染在 gate 原因之前；不改变任何发送门禁。
   */
  readonly footerSlot?: React.ReactNode
  /** W1 #1104：textarea 的额外 `aria-describedby`（如快捷键说明）。 */
  readonly describedById?: string
  /**
   * #1718 R14：紧凑密度（目标壳输入区收紧内边距/间距）。默认 false 保持
   * 旧壳视觉与既有测试不变。
   */
  readonly compact?: boolean
  /**
   * #1718 F3：仅 compact 使用的加性插槽——渲染在输入框下方底部工具栏内、
   * 发送按钮之前（目标壳把用途与次级研究操作收敛到同一控制行）。
   * 默认（非 compact）调用方传入时被忽略，旧布局不变。
   */
  readonly toolbarSlot?: React.ReactNode
  /**
   * #1718 F3：仅 compact 使用——并入唯一紧凑状态行（保存状态/重试/恢复同侧），
   * 承载快捷键提示、空输入禁用说明等常态信息，避免多行堆叠。
   */
  readonly statusSlot?: React.ReactNode
  /**
   * #1718 F3：仅 compact 使用——异常原因附加区（渲染在工具栏之后、状态行之前，
   * 限高 `max-h-20` 并局部滚动；输入框与工具栏不被挤压）。
   */
  readonly auxSlot?: React.ReactNode
}

/** 门禁原因 → 既有 i18n 键（不使用 `defaultValue` 兜底）。 */
const GATE_REASON_KEYS: Record<ResearchDraftGateReason, string> = {
  runtime_unavailable: 'research.errors.internal',
  editor_not_ready: 'research.loading',
  editor_unreadable: 'research.errors.internal',
  submission_not_ready: 'research.errors.admissionUnavailable',
  save_failed: 'research.resultActions.saveFailed',
  saving: 'research.resultActions.saving',
  conflict: 'research.errors.revisionChanged',
  blocked: 'research.editor.blocked',
  readonly: 'research.workbench.adminWriteDenied',
  invalidated: 'research.errors.internal',
  oversize: 'research.editor.blocked',
  empty_draft: 'research.chatPlaceholder',
  invalid_text: 'research.editor.invalidDraft',
  scope_invalid: 'research.layout.scope.selectItemRequired',
  turn_active: 'research.errors.generationInProgress',
  selection_unavailable: 'research.errors.selectionUnavailable',
}

export function researchDraftGateReasonKey(reason: ResearchDraftGateReason): string {
  return GATE_REASON_KEYS[reason]
}

/** 保存状态投影（DESIGN §5.8 用户可见状态；纯函数便于复用与测试）。 */
export function researchDraftSaveState(snapshot: EditorSnapshot | null): ResearchDraftSaveState {
  if (snapshot === null) return 'unavailable'
  if (snapshot.readOnly || snapshot.phase === 'readonly') return 'readonly'
  if (snapshot.blocked || snapshot.phase === 'blocked') return 'blocked'
  if (snapshot.conflict !== null || snapshot.phase === 'conflict') return 'conflict'
  if (snapshot.saving || snapshot.phase === 'saving' || snapshot.phase === 'loading') {
    return 'saving'
  }
  if (snapshot.dirty) return 'dirty'
  return 'clean'
}

/**
 * 发送门禁（DESIGN §6.1）。
 *
 * 允许“正常编辑产生的 pending dirty”，但保存失败/冲突/blocked/readonly/
 * 未就绪/空草稿/范围无效/本会话仍有活动轮时禁止派发；原因必须可见。
 */
export function deriveResearchDraftGate(input: {
  readonly editorSnapshot: EditorSnapshot | null
  readonly conversationSnapshot: ResearchConversationSnapshot
  /** `false` = 会话 submission capability 未就绪（§6.1 条件 2）；缺省不额外门禁。 */
  readonly submissionReady?: boolean
  /**
   * 会话种类（缺省 `global`）。**source 会话的 editor `base_scope` 按设计恒为
   * `null`**（DESIGN §4.3：`base_scope=null / single_source_id=null`，范围由
   * source 绑定隐式给出、且不可变），因此不能套用全局的
   * “legacy 必须先重选范围”规则——否则 source 面板发送按钮永久禁用
   * （生产实测 2026-10-28，`research-draft-gate-hint` 恒为
   * “Select a source or note…”，`POST …/sources/{id}/chat` 从不发出）。
   */
  readonly kind?: 'global' | 'source'
  /**
   * Issue #1013（D1-E-2）§2.11：composer 持有选段 chip 但 d1e 能力已不可用
   * （能力翻转边界）。缺省/`false` 不改变任何既有 gate 行为。
   */
  readonly selectionUnavailable?: boolean
  /**
   * W1 #1106/D5（§8.7）：目标壳 headed global Chat 上空 selected 允许按
   * purpose 放行——显式 exploration/writing，或 inference 能力可用时的
   * 「自动判断」（服务端推断；无强信号由后端 422 可纠正）。缺省 `false`
   * 保持既有 `scope_invalid` 门禁（旧壳零回归）；仅 TargetComposer 在能力位
   * 严格 true 时传入与 D5 一致的值。
   */
  readonly allowEmptySelectedScope?: boolean
  /**
   * #1731 R12：后端协商 `scope_capabilities.all_with_note === true` 时允许
   * all+Note 组合；缺省/旧契约保持本地阻断（all 与 Note 不共存）。
   */
  readonly allWithNote?: boolean
}): ResearchDraftGate {
  const { editorSnapshot, conversationSnapshot } = input
  if (editorSnapshot === null) return { allowed: false, reason: 'runtime_unavailable' }
  if (editorSnapshot.invalidated) return { allowed: false, reason: 'invalidated' }
  if (editorSnapshot.readOnly || editorSnapshot.phase === 'readonly') {
    return { allowed: false, reason: 'readonly' }
  }
  if (editorSnapshot.blocked || editorSnapshot.phase === 'blocked') {
    return { allowed: false, reason: 'blocked' }
  }
  if (editorSnapshot.conflict !== null || editorSnapshot.phase === 'conflict') {
    return { allowed: false, reason: 'conflict' }
  }
  if (editorSnapshot.saveFailure !== null) return { allowed: false, reason: 'save_failed' }
  if (editorSnapshot.saving || editorSnapshot.phase === 'saving') {
    return { allowed: false, reason: 'saving' }
  }
  if (editorSnapshot.oversize) return { allowed: false, reason: 'oversize' }
  // §5.4：未配对 surrogate 无法编码为 wire 草稿，禁止派发（不允许静默替换）。
  if (hasUnpairedSurrogate(editorSnapshot.draftText)) {
    return { allowed: false, reason: 'invalid_text' }
  }
  if (editorSnapshot.unreadable) return { allowed: false, reason: 'editor_unreadable' }
  if (
    editorSnapshot.loading ||
    editorSnapshot.phase === 'idle' ||
    editorSnapshot.phase === 'loading'
  ) {
    return { allowed: false, reason: 'editor_not_ready' }
  }
  if (!editorSnapshot.transportAvailable) {
    return { allowed: false, reason: 'runtime_unavailable' }
  }
  if (input.submissionReady === false) {
    return { allowed: false, reason: 'submission_not_ready' }
  }
  if (editorSnapshot.draftText.trim().length === 0) {
    return { allowed: false, reason: 'empty_draft' }
  }
  // legacy（base_scope=null）必须先重选范围，不得默认 all（DESIGN §7.2）。
  // source 会话例外：其 base_scope 按 §4.3 恒为 null，范围由来源绑定隐式确定，
  // 不需要（也无法）在编辑器里重选。
  if (
    input.kind !== 'source'
    && editorSnapshot.baseScope === null
    && editorSnapshot.singleSourceId === null
  ) {
    return { allowed: false, reason: 'scope_invalid' }
  }
  if (
    input.allowEmptySelectedScope !== true &&
    editorSnapshot.baseScope?.mode === 'selected' &&
    editorSnapshot.baseScope.sourceIds.length === 0 &&
    editorSnapshot.noteIds.length === 0 &&
    editorSnapshot.singleSourceId === null
  ) {
    return { allowed: false, reason: 'scope_invalid' }
  }
  // effective all 不得携带非空 Note（§5.3/§6.1）：all 的语义是当前全部可用资料，
  // 单独 Note 必须显式走 selected（Note-only 合法）。#1731 R12：仅当后端
  // 显式协商 all_with_note 时放行（缺省/旧契约保持阻断）。
  if (
    input.allWithNote !== true &&
    editorSnapshot.singleSourceId === null &&
    editorSnapshot.baseScope?.mode === 'all' &&
    editorSnapshot.noteIds.length > 0
  ) {
    return { allowed: false, reason: 'scope_invalid' }
  }
  if (
    conversationSnapshot.isBusy ||
    conversationSnapshot.isStreaming ||
    conversationSnapshot.activeTurnId !== null
  ) {
    return { allowed: false, reason: 'turn_active' }
  }
  // Issue #1013 §2.11：选段能力在编写期间失效 → 禁止携带已失效的选段发送
  // （capability off 时父层本就不渲染选段 UI；此分支只覆盖翻转边界）。
  if (input.selectionUnavailable === true) {
    return { allowed: false, reason: 'selection_unavailable' }
  }
  return { allowed: true, reason: null }
}

/** textarea 自动增高上限（px）：超过后内部滚动（DESIGN §5.4）。 */
const TEXTAREA_MAX_HEIGHT_PX = 160

export function ResearchDraftComposer({
  editorSnapshot,
  conversationSnapshot,
  gate,
  gateReasonText,
  onDraftChange,
  onSend,
  onRetrySave,
  onRestoreDraft,
  selectionChip = null,
  localDraftMode = false,
  focusRequestToken,
  submitShortcut = 'enter',
  minHeightPx = 36,
  maxHeightPx = TEXTAREA_MAX_HEIGHT_PX,
  footerSlot,
  describedById,
  compact = false,
  toolbarSlot,
  statusSlot,
  auxSlot,
}: ResearchDraftComposerProps) {
  const { t } = useTranslation()
  const [localDraft, setLocalDraft] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)

  const value = editorSnapshot === null ? localDraft : editorSnapshot.draftText
  const saveState = localDraftMode ? 'clean' : researchDraftSaveState(editorSnapshot)
  const connectionBusy = conversationSnapshot.isStreaming || conversationSnapshot.isBusy

  // 自动增高：先重置为 auto 再按 scrollHeight 截断；不改变文本内容。
  const measureTextareaHeight = useCallback(() => {
    const textarea = textareaRef.current
    if (textarea === null) return
    textarea.style.height = 'auto'
    const next = Math.min(textarea.scrollHeight, maxHeightPx)
    textarea.style.height = `${next}px`
    textarea.style.overflowY = textarea.scrollHeight > maxHeightPx ? 'auto' : 'hidden'
  }, [maxHeightPx])

  useEffect(() => {
    measureTextareaHeight()
  }, [value, measureTextareaHeight])

  // #1718 R14：容器宽度变化（窗口缩放/栏宽变化）会改变折行行数，即使草稿
  // 文本未变也必须重测 scrollHeight；只响应宽度变化，避免高度写入触发循环。
  // 不依赖 ResizeObserver 的环境（旧浏览器/测试）跳过即可，行为保持原样。
  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea === null || typeof ResizeObserver === 'undefined') return
    let lastWidth: number | null = null
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      const rect = entry?.contentRect
      const width =
        rect !== undefined && rect.width > 0
          ? rect.width
          : textarea.getBoundingClientRect().width
      if (width === lastWidth) return
      lastWidth = width
      measureTextareaHeight()
    })
    const initialRect = textarea.getBoundingClientRect()
    lastWidth = initialRect.width > 0 ? initialRect.width : null
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [measureTextareaHeight])

  // §8.2：切换会话后把焦点还给输入框（仅父层明确请求时；不抢锚点恢复/其它焦点）。
  const lastFocusRequestRef = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (focusRequestToken === undefined) return
    if (lastFocusRequestRef.current === undefined) {
      lastFocusRequestRef.current = focusRequestToken
      return
    }
    if (lastFocusRequestRef.current === focusRequestToken) return
    lastFocusRequestRef.current = focusRequestToken
    textareaRef.current?.focus()
  }, [focusRequestToken])

  const saveStateText = (() => {
    switch (saveState) {
      case 'dirty':
        return t('research.editor.unsavedDraft')
      case 'saving':
        return t('research.resultActions.saving')
      case 'conflict':
        return t('research.errors.revisionChanged')
      case 'blocked':
        return t('research.editor.blocked')
      case 'readonly':
        return t('research.workbench.adminWriteDenied')
      case 'unavailable':
        return t('research.loading')
      case 'clean':
      default:
        return t('research.editor.saved')
    }
  })()

  const handleChange = (next: string): void => {
    if (editorSnapshot === null) setLocalDraft(next)
    onDraftChange(next)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter') return
    // W1 #1104（UI-10）：目标壳用 Ctrl/Cmd+Enter 提交、Enter 换行；
    // 旧壳默认 Enter 提交、Shift+Enter 换行（默认行为保持不变）。
    const isSubmit =
      submitShortcut === 'mod-enter'
        ? (event.ctrlKey || event.metaKey) && !event.shiftKey
        : !event.shiftKey
    if (!isSubmit) return
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    ) {
      return
    }
    event.preventDefault()
    if (gate.allowed) onSend()
  }

  const showRetry =
    !localDraftMode &&
    editorSnapshot !== null &&
    (editorSnapshot.saveFailure !== null || editorSnapshot.phase === 'blocked')
  const restoreCandidate = editorSnapshot?.restoreCandidates?.[0] ?? null
  const showRestore =
    !localDraftMode && restoreCandidate !== null && onRestoreDraft !== undefined

  // #1718 F3：紧凑态底座 = 多行 textarea + 单一底部工具栏（发送按钮）+ 单一状态行。
  // 目标壳通过加性插槽把本次用途、次级操作与常态状态并入；默认（非 compact）
  // 调用方继续走原布局，行为与 DOM 结构保持不变。
  if (compact) {
    return (
      <div
        className="shrink-0 space-y-0.5"
        data-testid="research-draft-composer"
        data-local-draft={localDraftMode ? 'true' : undefined}
        data-compact="true"
      >
        <div className="min-w-0 space-y-1">
          {selectionChip !== null && (
            <div
              className="flex min-w-0 items-center gap-2 rounded-md border border-primary/40 bg-primary/5 px-2 py-1"
              data-testid="selection-chip"
              data-selection-disabled={selectionChip.disabled === true ? 'true' : undefined}
            >
              <span className="truncate text-xs" title={selectionChip.title}>
                {selectionChip.label}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-5 shrink-0 px-1 text-xs"
                data-testid="selection-chip-remove"
                aria-label={t('research.selection.remove')}
                onClick={selectionChip.onRemove}
              >
                ×
              </Button>
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={value}
            rows={1}
            style={{ minHeight: `${minHeightPx}px` }}
            // #1718 F3：紧凑态用 block 消除 textarea 下方约 5px 的行盒/基线间隙。
            className="block w-full min-w-0 resize-none rounded-md border bg-background px-3 py-2 text-sm"
            placeholder={t('research.chatPlaceholder')}
            aria-label={t('research.editor.composerLabel')}
            aria-describedby={
              [
                ...(describedById === undefined ? [] : [describedById]),
                ...(gateReasonText !== null ? ['research-draft-gate-hint'] : []),
              ].join(' ') || undefined
            }
            onChange={event => handleChange(event.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            data-testid="chat-input"
          />
        </div>

        <div
          className="flex min-w-0 flex-wrap items-center gap-1"
          data-testid="research-draft-toolbar"
        >
          {toolbarSlot}
          <Button
            type="button"
            size="sm"
            className="ml-auto h-7 shrink-0 px-2 text-xs max-lg:ml-0"
            disabled={!gate.allowed}
            onClick={() => {
              if (gate.allowed) onSend()
            }}
            aria-label={t('research.chatSend')}
            data-testid="chat-send"
          >
            {connectionBusy ? t('research.chatStreaming') : t('research.chatSend')}
          </Button>
        </div>

        {footerSlot}

        {auxSlot !== undefined && auxSlot !== null && (
          <div
            className="max-h-20 space-y-0.5 overflow-y-auto"
            data-testid="research-draft-aux"
          >
            {auxSlot}
          </div>
        )}

        <div
          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-muted-foreground"
          data-testid="research-draft-status-row"
        >
          {!localDraftMode && (
            <p
              className="min-w-0 text-[11px] leading-4"
              role="status"
              aria-live="polite"
              data-testid="research-draft-save-state"
            >
              {saveStateText}
            </p>
          )}
          {showRetry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 shrink-0 px-1.5 text-xs"
              onClick={onRetrySave}
              data-testid="research-draft-save-retry"
            >
              {t('research.retry')}
            </Button>
          )}
          {showRestore && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 shrink-0 px-1.5 text-xs"
              onClick={() => onRestoreDraft(restoreCandidate.writerId)}
              data-testid="research-draft-restore"
            >
              {t('research.editor.restoreDraft')}
            </Button>
          )}
          {statusSlot}
        </div>

        {gateReasonText !== null && (
          <div className="max-h-20 overflow-y-auto">
            <p
              id="research-draft-gate-hint"
              className="text-xs text-amber-700"
              role="alert"
              data-testid="research-draft-gate-hint"
            >
              {gateReasonText}
            </p>
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className={
        compact
          ? 'shrink-0 space-y-1'
          : 'shrink-0 space-y-1.5 border-t px-4 py-2'
      }
      data-testid="research-draft-composer"
      data-local-draft={localDraftMode ? 'true' : undefined}
      data-compact={compact ? 'true' : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        {!localDraftMode && (
          <p
            className="min-w-0 text-xs text-muted-foreground"
            role="status"
            aria-live="polite"
            data-testid="research-draft-save-state"
          >
            {saveStateText}
          </p>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {showRetry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 px-2 text-xs"
              onClick={onRetrySave}
              data-testid="research-draft-save-retry"
            >
              {t('research.retry')}
            </Button>
          )}
          {showRestore && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 px-2 text-xs"
              onClick={() => onRestoreDraft(restoreCandidate.writerId)}
              data-testid="research-draft-restore"
            >
              {t('research.editor.restoreDraft')}
            </Button>
          )}
        </div>
      </div>

      <div className="flex min-w-0 items-end gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          {selectionChip !== null && (
            <div
              className="flex min-w-0 items-center gap-2 rounded-md border border-primary/40 bg-primary/5 px-2 py-1"
              data-testid="selection-chip"
              data-selection-disabled={selectionChip.disabled === true ? 'true' : undefined}
            >
              <span className="truncate text-xs" title={selectionChip.title}>
                {selectionChip.label}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-5 shrink-0 px-1 text-xs"
                data-testid="selection-chip-remove"
                aria-label={t('research.selection.remove')}
                onClick={selectionChip.onRemove}
              >
                ×
              </Button>
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={value}
            rows={1}
            style={{ minHeight: `${minHeightPx}px` }}
            className="w-full min-w-0 resize-none rounded-md border bg-background px-3 py-2 text-sm"
            placeholder={t('research.chatPlaceholder')}
            aria-label={t('research.editor.composerLabel')}
            aria-describedby={
              [
                ...(describedById === undefined ? [] : [describedById]),
                ...(gateReasonText !== null ? ['research-draft-gate-hint'] : []),
              ].join(' ') || undefined
            }
            onChange={event => handleChange(event.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            data-testid="chat-input"
          />
        </div>
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          disabled={!gate.allowed}
          onClick={() => {
            if (gate.allowed) onSend()
          }}
          aria-label={t('research.chatSend')}
          data-testid="chat-send"
        >
          {connectionBusy ? t('research.chatStreaming') : t('research.chatSend')}
        </Button>
      </div>

      {footerSlot}

      {gateReasonText !== null && (
        <div className={compact ? 'max-h-20 overflow-y-auto' : undefined}>
          <p
            id="research-draft-gate-hint"
            className="text-xs text-amber-700"
            role="alert"
            data-testid="research-draft-gate-hint"
          >
            {gateReasonText}
          </p>
        </div>
      )}
    </div>
  )
}
