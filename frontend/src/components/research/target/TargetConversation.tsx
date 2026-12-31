'use client'

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import type { CoverageSubmitOutcome } from '@/lib/hooks/use-research-chat'
import { ResearchChatPanel } from '../ResearchChatPanel'
import { noteContextResubmitQuery } from '@/lib/research/note-context-handoff'
import type { ResearchCitationDisplayItem } from '@/lib/research/types'
import type { WireSelectionProjection } from '@/lib/research/session-contract'
import type { TargetCitationPreview, TargetRightPaneKind } from './target-types'
import type {
  TargetAutoReadingState,
  TargetConversationState,
} from './use-target-conversation'
import { CapacityRecoveryDialog } from './CapacityRecoveryDialog'
import { TargetComposer } from './TargetComposer'

/**
 * §3.2：中央对话正文列/面板的水平内边距（双侧一致的 clamp）。
 *
 * 宽度语义按规格是**分别定义**：正文列 max-width 850、composer max-width
 * 682，各自在外层同 padding 容器内居中——两者左缘相差 (850−682)/2 = 84px
 * 属规格定义，不是残留错位；不要为了“左缘完全对齐”把 composer 拉宽到 850。
 */
const CENTER_INLINE_PADDING = 'clamp(28px, 5vw, 84px)'
const CENTER_BODY_MAX_WIDTH = '850px'
// #1718 §3.3：输入区与正文列对齐，最大宽度同为 850px。
const CENTER_COMPOSER_MAX_WIDTH = CENTER_BODY_MAX_WIDTH

/**
 * #1234（R-14）：消息区最小高度（px）。
 *
 * 目标壳在 1024 视口 + 右栏打开时，标题区/概览入口/composer 占去大部分高度；
 * 若消息区可被 flex 压到 0，回答动作行会落到 composer 覆盖区（指针拦截）。
 * #1718 §3.2：单一消息滚动——消息区保持至少 160px 可用高度，短视口下
 * 优先压缩可伸缩空间，composer 固定在底部；#1234（R-14）的 1024 视口 +
 * 右栏打开回答动作可达性回归继续成立。
 */
const MESSAGE_AREA_MIN_HEIGHT_PX = 160

/**
 * #1768 PR6：自动阅读通知卡片（澄清 / 无法判定 / 缺件 / 不可用）。
 *
 * 只展示状态与缺件清单——不提供模型切换、新对话或减选历史动作（PR6 范围
 * 裁定）；澄清回答仍走下方输入区与主按钮（由 hook 状态机处理）。卡片挂在
 * 消息滚动面与 composer 之间且为 `shrink-0` 收缩块，不覆盖消息/输入区。
 */
function AutoReadingNoticeCard({
  notice,
}: {
  notice: NonNullable<TargetAutoReadingState['notice']>
}) {
  const { t } = useTranslation()
  const question =
    notice.question !== null && notice.question.trim() !== '' ? notice.question : null
  const hint = notice.hint !== null && notice.hint.trim() !== '' ? notice.hint : null
  const missing = notice.kind === 'missing' ? notice.missing : []
  return (
    <div
      className="rounded-[4px] border px-3 py-2"
      style={{
        backgroundColor: 'var(--rdlens-field)',
        borderColor: 'var(--rdlens-line)',
      }}
      role="status"
      data-testid="rdlens-auto-reading-notice"
      data-kind={notice.kind}
    >
      <p className="text-sm font-medium" data-testid="rdlens-auto-reading-notice-title">
        {notice.title}
      </p>
      {question !== null && (
        <p
          className="mt-1 whitespace-pre-wrap text-sm"
          data-testid="rdlens-auto-reading-notice-question"
        >
          {question}
        </p>
      )}
      {missing.length > 0 && (
        <ul
          className="mt-1.5 space-y-1 text-xs"
          data-testid="rdlens-auto-reading-notice-missing"
        >
          {missing.map((entry, index) => (
            <li
              key={entry.source_id ?? `missing-${index}`}
              className="flex min-w-0 flex-wrap items-baseline gap-x-1"
              data-testid="rdlens-auto-reading-notice-missing-item"
            >
              <span className="font-medium">
                {entry.label !== null && entry.label.trim() !== ''
                  ? entry.label
                  : t('research.target.autoReading.missing.unknownSource')}
              </span>
              {entry.reason !== null && entry.reason.trim() !== '' && (
                <span style={{ color: 'var(--rdlens-ink-muted)' }}>{entry.reason}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {hint !== null && (
        <p
          className="mt-1 text-xs"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-auto-reading-notice-hint"
        >
          {hint}
        </p>
      )}
    </div>
  )
}

/**
 * UI-07 中央对话（W1 #1104；UI 规格 v1 §5.4）。
 *
 * #1718 §3.2 起：
 * - 旧标题区（上下文 kicker + 标题 + 说明 + 历史/新对话）由统一顶栏承担，
 *   本组件仅保留 `onOpenHistory`/`onNewConversation` 兼容签名（`onNewConversation`
 *   仍用于无会话空态的新建入口）；
 * - 消息区：复用 `ResearchChatPanel` 作为**唯一纵向滚动面**（`chat-messages`），
 *   加性 props 关闭面板内的会话标题/范围条/composer/coverage 范围选择器；
 * - `overviewSlot`（可选，由 shell 注入 #1125 主题概览入口）与无活动会话
 *   空态（F3）经 `contentSlot` 进入同一消息流首部；
 * - composer 固定在中央列底部，不随消息滚走；
 * - W1 允许「引用点击 → 右栏引用预览」的最小可用行为；W2/W3 能力明确不可用。
 */
export function TargetConversation({
  conversation,
  onNewConversation,
  onOpenCitation,
  onViewNote,
  onOpenRightPane,
  onOpenCompare,
  compareAvailable,
  compareBlockedReason = null,
  onOpenMindMap,
  mindMapAvailable = false,
  mindMapBlockedReason = null,
  secondaryBlockedReason,
  compactScopeChip,
  onCompactScopeChipActivate,
  selectionChip,
  scrollToMessage,
  onSelectionJump,
  overviewSlot,
}: {
  conversation: TargetConversationState
  onOpenHistory: (trigger: HTMLElement) => void
  onNewConversation: () => void
  onOpenCitation: (
    preview: TargetCitationPreview,
    trigger: HTMLElement | null,
    messageId: string | null,
  ) => void
  /**
   * #1191 W3-G1（BEH-09）：回答结果「查看笔记」→ 目标壳打开右栏成果目录并
   * reveal 该行（不自动打开编辑器；不传时既有 ResultActions 行为不变）。
   */
  onViewNote?: (noteId: string) => void
  /** 当前右栏面板（aria-expanded 与真实状态一致） */
  rightPane: TargetRightPaneKind | null
  onOpenRightPane: (kind: TargetRightPaneKind, trigger: HTMLElement | null) => void
  onOpenCompare: () => void
  /**
   * @deprecated #1429：默认工作台不再提供独立「证据搜索」入口（入口收敛到
   * 对话内仅查证）；仅为未改动的 `TargetTopicOverview.test.tsx` 保留可编译，
   * 组件内不再使用。
   */
  onOpenSearch?: () => void
  /** @deprecated #1429：同上，组件内不再使用。 */
  searchAvailable?: boolean
  compareAvailable: boolean
  /** #1718 T5：比较不可用的可访问原因（如项目尚无资料）。 */
  compareBlockedReason?: string | null
  /** #1482：打开思维导图中央视图（`mind_map_read` 严格 true 时渲染入口）。 */
  onOpenMindMap?: () => void
  mindMapAvailable?: boolean
  mindMapBlockedReason?: string | null
  /** 空 selected 时次级操作的阻断原因（F4，与 composer 同源） */
  secondaryBlockedReason: string | null
  compactScopeChip: string | null
  onCompactScopeChipActivate: () => void
  /** W2 #1077/BEH-11：阅读器选段 chip（由 shell 计算，独立于单篇 pin） */
  selectionChip?: {
    readonly label: string
    readonly title?: string
    readonly onRemove: () => void
  } | null
  /** W2 #1077/#1013 §2.10：返回原回答的 durable message 滚动请求 */
  scrollToMessage?: {
    readonly sessionId: string
    readonly messageId: string
    readonly seq: number
  } | null
  /** W2 #1077/#1013 §2.10：user turn 选段 chip 点击 → 打开阅读器定位选段 */
  onSelectionJump?: (selection: WireSelectionProjection) => void
  /**
   * #1125/D-UI-04=A：中央对话起始位置的轻量概览入口（由 shell 注入，仅在
   * 对话中心视图传入）。可选——不传时保持既有结构（次级视图不走对话列）。
   */
  overviewSlot?: ReactNode
}) {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement | null>(null)
  // #1718 R21：真实可见性（壳用 hidden/inert/aria-hidden 隐藏中央列或叠加
  // 阅读器/笔记编辑器 overlay）。surfaceActive 决定跟尾消费、锚点结算与恢复
  // 是否生效；未隐藏（含既有单测环境）时为 true。
  const [surfaceActive, setSurfaceActive] = useState(true)
  const surfaceActiveRef = useRef(true)
  // useLayoutEffect：在 commit 后、任何被动 effect 消费跟尾通知之前同步隐藏态，
  // 避免初始隐藏渲染把面板误当可见而消费 / 滚底。
  useLayoutEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const sync = (): void => {
      let node: Element | null = root
      let hidden = false
      while (node !== null) {
        if (
          (node instanceof HTMLElement &&
            (node.hidden ||
              node.inert ||
              window.getComputedStyle(node).display === 'none')) ||
          node.hasAttribute('inert') ||
          node.getAttribute('aria-hidden') === 'true'
        ) {
          hidden = true
          break
        }
        node = node.parentElement
      }
      const next = !hidden
      if (next === surfaceActiveRef.current) return
      surfaceActiveRef.current = next
      setSurfaceActive(next)
    }
    sync()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(sync)
    let node: Element | null = root
    while (node !== null) {
      observer.observe(node, {
        attributes: true,
        attributeFilter: ['hidden', 'inert', 'aria-hidden', 'class', 'style'],
      })
      node = node.parentElement
    }
    return () => observer.disconnect()
  }, [])
  const sessions = conversation.sessions
  const sessionsLoading = sessions !== null && sessions.loading
  const createUnavailableReason =
    sessions === null
      ? t('research.target.conversation.newUnavailable')
      : sessionsLoading
        ? t('research.target.conversation.loading')
        : !sessions.canCreate
          ? t('research.target.conversation.newUnavailable')
          : null
  const createAvailable = createUnavailableReason === null && !sessions?.creating

  // #1768 PR6：自动阅读通知（缺失/澄清/不可用）与容量恢复弹窗宿主。
  // 旧调用/只读测试不提供 autoReading（undefined），二者均不渲染。
  const autoReadingNotice = conversation.autoReading?.notice ?? null
  const capacityDialog = conversation.autoReading?.dialog ?? null

  // W2 #1077/BEH-05：#1013 citation 点击继续走既有右栏引用预览；durable
  // message_id 一并透传（shell 据此记录「返回原回答」目标 + 阅读器请求）。
  const handleCitationReturn = (
    citation: ResearchCitationDisplayItem,
    messageId: string | null,
  ): void => {
    const active = typeof document === 'undefined' ? null : document.activeElement
    onOpenCitation(
      { citation, sourceId: null },
      active instanceof HTMLElement ? active : null,
      messageId,
    )
  }

  const contentSlot =
    overviewSlot !== undefined || conversation.noActiveSession ? (
      <>
        {overviewSlot !== undefined && (
          <div className="shrink-0" data-testid="rdlens-target-overview-slot">
            {overviewSlot}
          </div>
        )}
        {conversation.noActiveSession && (
          <div
            className="rounded-[4px] border px-3 py-2"
            style={{
              backgroundColor: 'var(--rdlens-field)',
              borderColor: 'var(--rdlens-line)',
            }}
            data-testid="rdlens-target-no-session"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">
                {t('research.target.conversation.noActiveSession')}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!createAvailable}
                title={createAvailable ? undefined : createUnavailableReason ?? undefined}
                aria-describedby={createAvailable ? undefined : 'rdlens-target-new-reason'}
                onClick={onNewConversation}
                data-testid="rdlens-target-no-session-new"
              >
                {t('research.target.conversation.newConversation')}
              </Button>
            </div>
            {!createAvailable && (
              <p
                id="rdlens-target-new-reason"
                className="mt-1.5 text-xs"
                style={{ color: 'var(--rdlens-ink-muted)' }}
                data-testid="rdlens-target-new-unavailable"
              >
                {createUnavailableReason ??
                  t('research.target.conversation.newUnavailable')}
              </p>
            )}
          </div>
        )}
      </>
    ) : undefined

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 flex-col"
      data-testid="rdlens-target-conversation"
    >
      {/* #1718 §3.2：单一纵向滚动——不再有外层滚动容器/旧标题区；标题、历史
          与新对话入口由统一顶栏承担。消息区（panel 的 chat-messages）是唯一
          滚动面，主题概览/空态作为 contentSlot 进入同一消息流。 */}
      <div
        className="flex min-h-0 flex-1 flex-col"
        style={{
          minHeight: MESSAGE_AREA_MIN_HEIGHT_PX,
          paddingInline: CENTER_INLINE_PADDING,
        }}
        data-testid="rdlens-target-message-area-padded"
      >
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-testid="rdlens-target-message-area"
          style={{ maxWidth: CENTER_BODY_MAX_WIDTH, width: '100%', marginInline: 'auto' }}
        >
          <ResearchChatPanel
            turns={conversation.turns}
            isStreaming={conversation.isStreaming}
            onSend={() => Promise.resolve(false)}
            onSendCoverage={(): Promise<CoverageSubmitOutcome> =>
              Promise.resolve({ status: 'not_dispatched' })
            }
            sendDisabled={!conversation.canExecute}
            blockedHint={conversation.blockedHint}
            onCitationReturn={handleCitationReturn}
            onViewNote={onViewNote}
            scrollToMessage={scrollToMessage}
            onSelectionJump={onSelectionJump}
            backgroundNotice={conversation.backgroundNotice}
            resolveChatOrigin={conversation.resolveChatOrigin}
            editorSnapshot={conversation.sessionWired ? conversation.editorSnapshot : undefined}
            submissionReady={conversation.submissionReady}
            editorHandle={conversation.editor}
            conversation={conversation.conversation}
            sessionRef={conversation.activeRef}
            sessionMeta={conversation.sessionMeta}
            sessionCards={conversation.sessionCards}
            submissionLookup={conversation.submissionLookup}
            markerWriteFailed={conversation.markerWriteFailed}
            refreshMarkerLookups={conversation.refreshMarkerLookups}
            onSendSession={async () => false}
            onNewSession={onNewConversation}
            onAdjustScope={onCompactScopeChipActivate}
            onDraftChange={(text) => conversation.editor.setDraftText(text)}
            onRetrySave={() => void conversation.editor.retrySave()}
            hideComposer
            suppressColdStartLookup
            onRetryWithPurpose={
              conversation.purposeInferenceAvailable
                ? (query) => conversation.sendWithPurpose(query, 'exploration')
                : undefined
            }
            onRetryTurn={(turn, retryText) => conversation.retryTurn(retryText, turn)}
            canRetryTurn={conversation.canRetryTurn}
            onRetrySubmission={() => {
              void conversation.retrySubmission()
            }}
            showCoverageScopeSelector={false}
            showSessionScopeBar={false}
            showSessionHeader={false}
            submissionStatusPlacement="scrolled"
            noteContextModelLabel={conversation.noteContextModelLabel}
            confirmedModelId={conversation.confirmedModelId}
            onNoteContextResubmit={(turn) => {
              const query = noteContextResubmitQuery(turn)
              // #1731 HIGH-3：交接重提沿用该轮冻结档位（不读当前 composer 选择）。
              if (query.trim() !== '') {
                void conversation.sendWithContextLevel(query, turn.contextLevel ?? null)
              }
            }}
            onOpenNoteContextJob={(_jobId, trigger) => {
              onOpenRightPane('tasks', trigger)
            }}
            // #1718 §3.2/R21/R22：滚动契约接线——锚点写入/强制 flush、真实
            // 可见性、会话代际、一次性跟尾通知、位置 flush 注册与用户接管。
            onChatAnchorChange={conversation.writeChatAnchor}
            onFlushPosition={conversation.flushPosition}
            surfaceActive={surfaceActive}
            viewGeneration={conversation.viewGeneration}
            followTailNotice={conversation.followTailNotice}
            onConsumeFollowTailNotice={conversation.consumeFollowTailNotice}
            onRegisterPositionFlush={conversation.registerPositionFlush}
            onUserScrollTakeover={conversation.reportUserScrollTakeover}
            contentSlot={contentSlot}
            targetCompact
          />
        </div>
      </div>

      {/* #1768 PR6：自动阅读通知卡片——位于消息滚动面与 composer 之间，
          收缩块不覆盖消息/输入区；不提供模型切换/新对话/减选历史动作。 */}
      {autoReadingNotice !== null && (
        <div className="shrink-0 pb-2" style={{ paddingInline: CENTER_INLINE_PADDING }}>
          <div
            className="max-h-[32vh] overflow-y-auto"
            style={{ maxWidth: CENTER_BODY_MAX_WIDTH, width: '100%', marginInline: 'auto' }}
          >
            <AutoReadingNoticeCard notice={autoReadingNotice} />
          </div>
        </div>
      )}

      <div
        className="shrink-0 border-t pt-3"
        style={{
          borderColor: 'var(--rdlens-line)',
          backgroundColor: 'var(--rdlens-surface-subtle)',
          paddingInline: CENTER_INLINE_PADDING,
        }}
      >
        <div
          style={{ maxWidth: CENTER_COMPOSER_MAX_WIDTH, width: '100%', marginInline: 'auto' }}
        >
          <TargetComposer
            compact
            sessionWired={conversation.sessionWired}
            editor={conversation.editor}
            editorSnapshot={conversation.editorSnapshot}
            submissionReady={conversation.submissionReady}
            isStreaming={conversation.isStreaming}
            canExecute={conversation.canExecute}
            blockedHint={conversation.blockedHint}
            scopeBlockedText={conversation.scopeBlockedText}
            noActiveSession={conversation.noActiveSession}
            sendError={conversation.sendError}
            onClearSendError={conversation.clearSendError}
            onSend={conversation.send}
            onOpenCompare={onOpenCompare}
            compareAvailable={compareAvailable}
            compareBlockedReason={compareBlockedReason}
            onOpenMindMap={onOpenMindMap}
            mindMapAvailable={mindMapAvailable}
            mindMapBlockedReason={mindMapBlockedReason}
            secondaryBlockedReason={secondaryBlockedReason}
            compactScopeChip={compactScopeChip}
            onCompactScopeChipActivate={onCompactScopeChipActivate}
            selectionChip={selectionChip}
            workPurpose={conversation.workPurpose}
            onWorkPurposeChange={conversation.setWorkPurpose}
            purposeInferenceAvailable={conversation.purposeInferenceAvailable}
            contextLevel={conversation.contextLevel}
            allowedContextLevels={conversation.allowedContextLevels}
            onContextLevelChange={conversation.setContextLevel}
            contextLevelBlockedText={conversation.contextLevelBlockedText}
            confirmedModel={conversation.confirmedModel}
            autoReading={conversation.autoReading}
            historyTurnCount={
              conversation.turns.filter((turn) => turn.role === 'user').length
            }
          />
        </div>
      </div>

      {/* #1768 PR6：容量恢复弹窗宿主——`dialog` 为 null 不渲染；其余字段
          逐一透传 CapacityRecoveryDialog 的 props。取消/Esc 由组件内部
          `onOpenChange` 调用 `onCancel` 一次（Cancel 按钮直接调 `onCancel`，
          不会双触发）。 */}
      {capacityDialog !== null && (
        <CapacityRecoveryDialog
          open
          description={capacityDialog.description}
          unit={capacityDialog.unit}
          requiredInput={capacityDialog.requiredInput}
          inputBudget={capacityDialog.inputBudget}
          reduceBy={capacityDialog.reduceBy}
          sources={capacityDialog.sources}
          missing={capacityDialog.missing}
          checking={capacityDialog.checking}
          failed={capacityDialog.failed}
          notChecked={capacityDialog.notChecked}
          hint={capacityDialog.hint}
          applyEnabled={capacityDialog.applyEnabled}
          applying={capacityDialog.applying}
          actions={capacityDialog.actions}
          modelOptions={capacityDialog.modelOptions}
          selectedModelId={capacityDialog.selectedModelId}
          onSelectModel={capacityDialog.onSelectModel}
          switchEnabled={capacityDialog.switchEnabled}
          onSwitchModelAndSend={capacityDialog.onSwitchModelAndSend}
          newConversationEnabled={capacityDialog.newConversationEnabled}
          onNewConversation={capacityDialog.onNewConversation}
          showReferenceHint={capacityDialog.showReferenceHint}
          modelError={capacityDialog.modelError}
          onToggleSource={capacityDialog.onToggleSource}
          onApply={capacityDialog.onApply}
          onEditQuestion={capacityDialog.onEditQuestion}
          onCancel={capacityDialog.onCancel}
        />
      )}
    </div>
  )
}
