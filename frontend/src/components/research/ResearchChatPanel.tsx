'use client'

import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react'
import { useTranslation } from '@/lib/hooks/use-translation'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { MarkdownRenderer } from '@/components/ui/markdown-renderer'
import { ResearchCitationList } from './ResearchCitationList'
import { selectionDisplayRange } from '@/lib/research/selection-range'
import type { WireSelectionProjection } from '@/lib/research/session-contract'
import { ResultActions } from './ResultActions'
import { COVERAGE_SOURCE_HARD_MAX, CoverageScopeSelector } from './CoverageScopeSelector'
import { CoverageJobDetails } from './CoverageJobDetails'
import { NoteContextHandoffCard } from './NoteContextHandoffCard'
import { RETRYABLE_SSE_ERROR_CODES } from '@/lib/research/sse'
import { allowsRetryAction } from '@/lib/research/c05-error-actions'
import { userErrorMessageKey } from '@/lib/research/errors'
import type {
  CoverageSubmitOutcome,
  ResearchBackgroundNotice,
  ResearchChatSaveOrigin,
  ResearchChatSessionMeta,
  ResearchChatTurn,
  ResearchChatSelection,
  ResearchSubmissionLookupSnapshot,
} from '@/lib/hooks/use-research-chat'
import type { UseResearchEditorResult } from '@/lib/hooks/use-research-editor'
import type {
  ConversationController,
  ConversationSnapshot,
} from '@/lib/research/session-runtime'
import type {
  ConversationScopeSnapshot,
  ConversationTurn,
} from '@/lib/research/conversation-machine'
import type { ResearchCitation } from '@/lib/research/types'
import {
  backfillUserTurnExecution,
  resolveExecutionTaskView,
  resolveExecutionView,
  type ContextExecution,
  type ExecutionView,
} from '@/lib/research/execution-state'
import {
  projectSessionVisibility,
  sessionKey,
  type ResearchContextReportProjection,
  type ResearchSessionRef,
} from '@/lib/research/session-contract'
import type { ResearchGlobalChatCard } from '@/lib/research/api'
import {
  workPurposeLabelKey,
  workPurposeSourceLabelKey,
  type ResearchContextLevel,
} from '@/lib/research/types'
import { ResearchContextReport } from './ResearchContextReport'
import {
  ResearchSubmissionStatus,
  type ResearchSubmissionStatusView,
} from './ResearchSubmissionStatus'
import type { ResearchCitationDisplayItem, ResearchJob, ResearchSynthesisScope } from '@/lib/research/types'
import { formatScopeLabel, useResearchScope, type ResearchScopeSnapshot } from '@/lib/research/scope'
import { ResearchSessionScopeBar } from './ResearchSessionScopeBar'
import { hasUnpairedSurrogate } from '@/lib/research/editor-machine'
import {
  ResearchDraftComposer,
  deriveResearchDraftGate,
  researchDraftGateReasonKey,
} from './ResearchDraftComposer'
import { useResearchScopeCapabilities } from '@/lib/research/scope-capabilities'
import {
  measureChatAnchorCandidates,
  restoreScrollTop,
} from '@/lib/research/reading-anchor'
import type {
  EditorSnapshot,
  ResearchConversationPhase,
  ResearchConversationSnapshot,
  ResearchDraftGate,
  ResearchScopeBarNoteOption,
  ResearchScopeBarSourceOption,
  ScopeEdit,
} from '@/lib/research/types'
import type { WireChatAnchor } from '@/lib/research/session-contract'
import type { TargetFollowTailNotice } from './target/use-target-conversation'

/**
 * Research Chat 面板（UI-03，REQ-ENG-04/REQ-API-02；COV-09 §12.3）。
 *
 * - 「相关证据回答」走同步 SSE（既有流式 turn）；「覆盖全部所选来源
 *   （Sources）」显式选择（REQ-COV-01），提交后 202 受理并绑定持久 Job，
 *   以 CoverageJobDetails 展示 stage/progress/逐文档状态/最终报告。
 * - 选择 Notes 时 all_selected 选项禁用并展示文字说明（Notes Coverage
 *   首期不支持，§6.1）；1～50 Source 前端预检（服务端仍是权威）。
 * - 普通 QA raw Thinking 防御性丢弃：thinking 事件只展示固定进度摘要
 *   （客户端 i18n 文案），即使后端误发 reasoning 也不进入用户内容
 *   （§12.3 验收：raw Thinking、Prompt、内部 JSON 不可见）。
 * - 断线自动重连时显示重连徽标；错误终态展示 code/可重试标记。
 * - #292 P0：error 且空正文不渲染「暂无答案」占位（交由错误卡片呈现）；
 *   RWV2-42（AC8）：稳定错误码统一走集中表映射（lib/research/errors），
 *   raw code/errorMessage 仅作诊断行，不作主消息（未知码回落通用文案）。
 */
/** P2-6：Coverage 本地草稿的合成快照基座（不含任何会话 editor 状态）。 */
const EMPTY_COVERAGE_EDITOR_SNAPSHOT: EditorSnapshot = {
  ref: { domain: 'research', kind: 'global', projectId: '', sessionId: '', sourceId: null },
  phase: 'ready',
  loading: false,
  revision: 0,
  intentHash: null,
  draftText: '',
  draftToken: '',
  consumedToken: null,
  baseScope: null,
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
  localVersion: 0,
  confirmedLocalVersion: 0,
  writerId: '',
  lastSavedAt: null,
  pendingMutations: 0,
  restoreCandidates: [],
  holds: [],
  transportAvailable: false,
  positionUnavailable: false,
  invalidated: false,
  oversize: false,
}

/** PR-4：由会话 editor 快照派生 legacy `ResearchChatSelection`（§5.3 执行范围编码）。 */
function selectionFromEditorSnapshot(snapshot: EditorSnapshot): ResearchChatSelection {
  if (snapshot.singleSourceId !== null) {
    // mode 必须是 'single'：legacy deriveScopeSnapshot 仅在 mode==='single' 时
    // 保留 singleSourceId，否则限定在派发链路被丢弃（§5.3 执行范围编码）。
    return {
      mode: 'single',
      sourceIds: [],
      noteIds: [...snapshot.noteIds],
      singleSourceId: snapshot.singleSourceId,
    }
  }
  return {
    mode: snapshot.baseScope?.mode ?? 'all',
    sourceIds: snapshot.baseScope !== null ? [...snapshot.baseScope.sourceIds] : [],
    noteIds: [...snapshot.noteIds],
    singleSourceId: null,
  }
}

/**
 * PR-5b（Codex P1-#6）：controller 的 turn → 面板可渲染的 user/assistant 两行。
 * 同一个投影同时用于 `history`（已被新轮归档的旧轮）与 live turn，保证新一轮
 * 开始后上一轮问答不会从界面消失。
 */
/**
 * #1731 MEDIUM-2：controller 轮已冻结实际派发范围，投影到报告/重试所需的
 * 不可变快照（noteIds 缺失按 [] 归一；single 保留 singleSourceId）。
 */
function frozenScopeSnapshot(
  snapshot: ConversationScopeSnapshot | null | undefined,
): ResearchScopeSnapshot | null {
  if (snapshot === null || snapshot === undefined) return null
  return {
    mode: snapshot.mode,
    sourceIds: [...snapshot.sourceIds],
    noteIds: [...(snapshot.noteIds ?? [])],
    singleSourceId: snapshot.singleSourceId,
  }
}

export interface ConversationTurnTerminalView {
  readonly outcome: 'completed' | 'failed'
  readonly failureCode: string | null
}

/**
 * #1731 F3：统一 terminal 解析——identity.terminal / sse.terminal / errorCode
 * 任一给出失败事实都投影为 failed（409 submission_intent_conflict、session_busy
 * 等 HTTP 终态不走 SSE terminal，旧逻辑会误投影为 completed）。
 */
export function resolveConversationTurnTerminal(
  turn: ConversationTurn,
): ConversationTurnTerminalView | null {
  const errorCode = turn.sse.errorCode ?? turn.errorCode ?? null
  const terminal =
    turn.state === 'terminal'
    || turn.identity.terminal !== null
    || turn.sse.terminal !== null
    || (turn.state === 'idle' && turn.errorCode !== null && turn.errorCode !== '')
  if (!terminal) return null
  const failed =
    turn.identity.terminal === 'error'
    || turn.sse.terminal === 'error'
    || (errorCode !== null && errorCode !== '')
  return failed
    ? { outcome: 'failed', failureCode: errorCode ?? 'failed' }
    : { outcome: 'completed', failureCode: null }
}

export function conversationTurnToTurns(turn: ConversationTurn): ResearchChatTurn[] {
  // Lead 定向复核 P1：external（冷启动查回）turn 不在消息流投影——历史问答
  // 由 durable detail 行原样呈现（保留 message_id 与旧问答配对）；外部 turn
  // 只用于提交状态卡/查回，不得生成空 assistant 占位。
  if (turn.external) return []
  const terminal = resolveConversationTurnTerminal(turn)
  const terminalStatus: ResearchChatTurn['status'] =
    terminal?.outcome === 'failed' ? 'error' : 'done'
  // PR-13（F-1）：not_accepted 在 machine 里落成 `state='idle'` + `errorCode`
  // （见 conversation-machine 的 http_failure 分支，明确未受理、零副作用）。
  // 若此处仍按“idle → streaming”投影，错误卡永远不渲染（它会吞掉空答案的
  // assistant 行），用户看到的是“发送了但什么都没有”，可无限重复提交。
  const notAcceptedCode =
    turn.state === 'idle' && turn.errorCode !== null && turn.errorCode !== ''
      ? turn.errorCode
      : null
  const status: ResearchChatTurn['status'] =
    notAcceptedCode !== null
      ? 'error'
      : turn.state === 'terminal'
        ? terminalStatus
        : turn.state === 'unknown' || turn.state === 'lookup_pending'
          ? terminalStatus === 'error'
            ? 'error'
            : 'streaming'
          : 'streaming'
  const generationId = turn.identity.generationId
  const userTurn: ResearchChatTurn = {
    id: `user_${turn.identity.turnId}`,
    role: 'user',
    content: turn.query,
    thinking: '',
    citations: [],
    usage: null,
    resolvedMode: null,
    status: 'done',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
    coverageJobId: null,
    scopeSnapshot: frozenScopeSnapshot(turn.scopeSnapshot),
    serverMessageId: null,
    generationId,
    contextLevel: turn.contextLevel,
    // #1502 P6：执行事实旁挂 user 行（「本轮是否真的发给模型」），
    // 与 assistant 行同源；缺失 = 未知（未记录）。
    contextExecution: turn.contextExecution ?? null,
  }
  // 空 answer 的非 error turn 不投影 assistant 行（避免“暂无答案”空占位；
  // 流式进度由面板 streaming 指示器承担）。error 保留行以渲染错误卡——
  // 包括 PR-13 的 not_accepted（`sse.terminal` 仍是 null，只能看投影后的
  // status 判断）。
  if (turn.sse.answer === '' && status !== 'error') {
    return [userTurn]
  }
  const assistantTurn: ResearchChatTurn = {
    id: turn.identity.turnId,
    role: 'assistant',
    content: turn.sse.answer,
    thinking: turn.sse.thinking,
    citations: (turn.sse.citations as readonly ResearchCitation[]).map((citation) => ({
      citation_id: citation.citation_id,
      claim: citation.claim,
      doc_id: citation.doc_id,
      page_idx: citation.page_idx,
      confidence: citation.confidence,
      // 复审 F52：controller/流式投影不得丢弃 citation 身份；「返回原回答」
      // 与 citation 高亮按 doc_version/chunk_id 做确定性匹配。
      doc_version: citation.doc_version,
      chunk_id: citation.chunk_id,
    })),
    usage: turn.sse.usage,
    resolvedMode: turn.sse.resolvedMode,
    // #1106（W1 PR-B）：首流 usage 投影的持久化 purpose 两级事实（与历史/
    // completed 重放同一来源）；未收到 usage 前为 undefined → 不显示脚注。
    workPurpose: turn.sse.workPurpose,
    workPurposeSource: turn.sse.workPurposeSource,
    status,
    reconnectCount: 0,
    errorCode: notAcceptedCode ?? terminal?.failureCode ?? turn.sse.errorCode ?? turn.errorCode,
    errorMessage: turn.sse.errorMessage ?? turn.errorMessage,
    coverageJobId: null,
    // #1731 MEDIUM-2：controller 投影轮冻结了实际派发范围/档位（turn 上
    // scopeSnapshot/contextLevel），历史与报告按真实值呈现；缺失（旧
    // controller 轮）仍为 null → 不显示 Retry，不用当前选择冒充。
    scopeSnapshot: frozenScopeSnapshot(turn.scopeSnapshot),
    serverMessageId: null,
    generationId,
    contextLevel: turn.contextLevel,
    contextReport: turn.sse.contextReport,
    contextCoverage: turn.sse.contextCoverage,
    recordVisibility: null,
    submittedQuery: turn.query,
    // #1500 P11：交接状态旁挂在同一 turn 上，历史/live 投影都保留。
    noteContext: turn.noteContext,
    contextExecution: turn.contextExecution ?? null,
  }
  return [userTurn, assistantTurn]
}

/** 最近一条带执行事实的 turn（用于面板状态区的会话级摘要）。 */
function latestExecution(turns: readonly ResearchChatTurn[]): ContextExecution | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const execution = turns[index]?.contextExecution ?? null
    if (execution !== null) return execution
  }
  return null
}

/**
 * #1502 P6：执行事实证明徽标。
 *
 * 诚实呈现（优先级：真实事实 > 乐观状态）：
 * - `send` 只有 sent/not_sent/unknown；响应缺段 → 「未知（未记录）」，
 *   绝不显示成已发送或未发送；
 * - reason 已记录但未知 → 「未知（<原文>）」，与整段未记录的「未记录」区分；
 * - `usage` 缺失显示「未知」，不显示 0；`current.model_calls` 只表示本轮
 *   是否调用过模型（已调用/未调用），`task.model_calls` 才是次数。
 */
function ExecutionFacts({
  execution,
  scope,
  testId,
  className,
}: {
  execution: ContextExecution | null | undefined
  scope: 'current' | 'task'
  testId: string
  className?: string
}) {
  const { t } = useTranslation()
  const view: ExecutionView =
    scope === 'task' ? resolveExecutionTaskView(execution ?? null) : resolveExecutionView(execution ?? null)
  const send = view.recorded
    ? t(view.sendLabelKey)
    : t('research.execution.sendUnknownValue')
  const reason = !view.recorded || view.reason === 'unrecorded'
    ? t('research.execution.reason.unrecorded')
    : scope === 'task' && view.reason === 'completed'
      // #1502 P6（复审修复）：task 是整段会话的汇总，「本轮已完成」会让人
      // 误读成当前轮；会话摘要单给「最近一轮已完成」文案。
      ? t('research.execution.reason.completedTask')
      : view.isKnownReason
        ? t(view.reasonLabelKey)
        : t(view.reasonLabelKey, { reason: view.reason })
  // #1502 P6（复审修复）：current 的 model_calls 是 0/1 存在性，只回答
  // 「本轮是否调用过模型」；次数语义只属于 task 汇总，不能把 1 当次数展示。
  // send=unknown 时 model_calls=0 不能证明「未调用」——只报「模型调用未知」，
  // 只有 send 已确认（sent/not_sent）才允许 0/1 的已调用/未调用文案。
  // task 同理：会话级 send 未确认时 0 也不能断言「0 次模型调用」。
  const modelCalls = view.modelCalls === null
    || view.send === 'unknown'
    ? t('research.execution.modelCallsUnknown')
    : scope === 'current'
      ? t(
          view.modelCalls > 0
            ? 'research.execution.modelCallsCurrentCalled'
            : 'research.execution.modelCallsCurrentNotCalled',
        )
      : t('research.execution.modelCalls', { count: view.modelCalls })
  const usage = view.usage === null
    ? t('research.execution.usageUnknown')
    : (
        <>
          {t('research.execution.usage', {
            input: view.usage.inputTokens,
            output: view.usage.outputTokens,
          })}
          {view.usage.estimated === true && (
            <span className="ml-1" data-testid="chat-execution-usage-estimated">
              ({t('research.usageEstimatedBadge')})
            </span>
          )}
        </>
      )
  return (
    <span
      className={className ?? 'text-xs text-muted-foreground'}
      data-testid={testId}
      data-send={view.send}
      data-reason={view.reason}
    >
      {scope === 'task'
        ? t('research.execution.sessionLabel')
        : t('research.execution.currentLabel')}
      {' · '}
      {send}
      {' · '}
      {reason}
      {' · '}
      {modelCalls}
      {' · '}
      {usage}
    </span>
  )
}

/**
 * PR-6（§8.1）：判断焦点目标是否属于“会话导航入口”（会话切换触发按钮/抽屉）。
 * 用户从输入框切到导航入口时，“此前焦点在输入框”的意图保留（激活后回焦输入框）；
 * 焦点移到面板内其它控件或面板外普通元素则清除该意图（不抢焦点）。
 */
function isSessionNavigationTarget(node: HTMLElement | null): boolean {
  if (node === null) return false
  // 只认会话切换器触发按钮与项目级历史抽屉（id 前缀固定），
  // 不把任意 portal 对话框当作会话导航。
  return (
    node.closest('[data-testid="session-switcher-trigger"]') !== null ||
    node.closest('[id^="research-session-drawer-"]') !== null
  )
}

/**
 * RDLens #892（审查 F2）：消息行的稳定身份（durable 行 = message_id；live 行
 * 退化为 turn id）。
 */
function chatTurnIdentity(turn: ResearchChatTurn): string {
  return turn.serverMessageId ?? turn.id
}

/**
 * RDLens #892（审查 F2）：`now` 是否是「在 `before` 之前插入了更早的行」。
 *
 * 判据：`before` 的 id 序列在 `now` 中仍是**连续子序列**，且其前面还有行
 * （= 更早的一页被 prepend 到顶部）。仅比较行数会把「流式新增/收敛合并」
 * 这类无关变化误判成 prepend。
 */
function earlierPagePrepended(before: readonly string[], now: readonly string[]): boolean {
  if (before.length === 0) return false
  if (now.length <= before.length) return false
  for (let start = 0; start + before.length <= now.length; start += 1) {
    let matched = true
    for (let index = 0; index < before.length; index += 1) {
      if (now[start + index] !== before[index]) {
        matched = false
        break
      }
    }
    if (matched) return start > 0
  }
  return false
}

/**
 * #1106（W1 PR-B）：assistant 回答脚注——显示该轮持久化 purpose 与来源。
 *
 * - 来源映射（计划 §5，诚实显示，不互相冒充）：explicit→「你选择」、
 *   inferred→「自动判断」、default_legacy→「默认（资料问答）」、
 *   not_recorded→「未记录」；
 * - 旧行/未记录不回填、不推断；live turn 未收到 usage 前（source 为空）
 *   不渲染，避免把「未知」冒充成「未记录」；
 * - 「改用途」只把焦点送回 composer 用途控件（改用途作用于**下一请求**，
 *   已生成回答不重写）。
 */
function PurposeFootnote({
  turn,
  onChange,
}: {
  turn: ResearchChatTurn
  onChange?: () => void
}) {
  const { t } = useTranslation()
  const source = turn.workPurposeSource
  if (source === null || source === undefined) return null
  const purpose = turn.workPurpose
  const recorded = source === 'not_recorded' || purpose === null || purpose === undefined
  return (
    <>
      <span
        data-testid="chat-turn-purpose"
        data-purpose={recorded ? undefined : purpose}
        data-purpose-source={source}
      >
        {purpose === null || purpose === undefined || source === 'not_recorded'
          ? t('research.target.composer.purpose.footnoteNotRecorded')
          : t('research.target.composer.purpose.footnote', {
              purpose: t(workPurposeLabelKey(purpose)),
              source: t(workPurposeSourceLabelKey(source)),
            })}
      </span>
      {onChange !== undefined && (
        <button
          type="button"
          className="underline underline-offset-2 hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          aria-label={t('research.target.composer.purpose.changeAria')}
          onClick={onChange}
          data-testid="chat-turn-purpose-change"
        >
          {t('research.target.composer.purpose.change')}
        </button>
      )}
    </>
  )
}

/**
 * #1731 R9/R11：这些稳定错误码需要「有效恢复入口」而不只是文案。
 * 恢复动作只做本地面板导航（调整范围/新建会话），绝不自动重发或
 * 把失败 Chat 重新提交为 Focused Search。
 */
const CONTEXT_RECOVERY_ERROR_CODES = new Set<string>([
  'persistent_job_required',
  'context_limit_exceeded',
  'scope_requires_specific_source',
  'scope_all_with_notes',
  'engine_window_unavailable',
  'research_output_budget_insufficient',
  'research_context_level_not_enabled',
  'note_context_note_budget_exceeded',
])

/** #1731 F3：409 意图冲突/会话忙同样需要恢复 CTA（但不提供原地手动重试）。 */
const CONVERSATION_RECOVERY_ERROR_CODES = new Set<string>([
  ...CONTEXT_RECOVERY_ERROR_CODES,
  'submission_intent_conflict',
  'session_busy',
])

export function ResearchChatPanel({
  turns,
  isStreaming,
  onSend,
  onSendCoverage,
  sendDisabled,
  blockedHint,
  coverageEnabled = false,
  coverageJobs,
  onCoverageRetry,
  onCitationJump,
  backgroundNotice,
  resolveChatOrigin,
  onViewInsight,
  onViewNote,
  prefill,
  editorSnapshot,
  conversationSnapshot,
  submissionReady,
  scopeSources,
  scopeNotes,
  onChangeScope,
  onDraftChange,
  onRetrySave,
  onRestoreDraft,
  onChatAnchorChange,
  onFlushPosition,
  surfaceActive = true,
  contentSlot,
  targetCompact = false,
  viewGeneration,
  followTailNotice = null,
  onRegisterPositionFlush,
  onConsumeFollowTailNotice,
  onUserScrollTakeover,
  editorHandle,
  conversation,
  sessionRef,
  sessionMeta,
  sessionCards,
  submissionLookup,
  markerWriteFailed = false,
  refreshMarkerLookups,
  onSendSession,
  onNewSession,
  onAdjustScope,
  selectionChip = null,
  onRequestPurposeChange,
  onRetryWithPurpose,
  onRetryTurn,
  canRetryTurn,
  onRetrySubmission,
  onCitationReturn,
  scrollToMessage,
  onScrollToMessageResult,
  onSelectionJump,
  onSelectionConsumed,
  hideComposer = false,
  suppressColdStartLookup = false,
  showCoverageScopeSelector = true,
  showSessionScopeBar = true,
  showSessionHeader = true,
  submissionStatusPlacement = 'pinned',
  noteContextModelLabel,
  confirmedModelId = null,
  noteContextEnabled,
  onNoteContextResubmit,
  onOpenNoteContextJob,
  initialQuery = '',
  onQueryChange,
}: {
  turns: ResearchChatTurn[]
  isStreaming: boolean
  /**
   * 返回是否已真正派发。Issue #243 §6.4：外部模型需确认时执行被推迟，
   * 调用方据此决定「派发后」的清理（如清空输入），使取消零副作用。
   */
  onSend: (query: string, selection?: ResearchChatSelection) => Promise<boolean>
  /**
   * COV-09：all_selected 提交；RWV2-11（K9）携带派发时冻结的快照。
   * PR-5b（DESIGN §9.6）：返回真实受理结果（202 + Generation/Job 标识 +
   * Jobs 登记状态）；`not_dispatched` 表示 consent 取消/身份失效。
   */
  onSendCoverage: (
    query: string,
    snapshot: ResearchScopeSnapshot,
  ) => Promise<CoverageSubmitOutcome>
  /** #243：无可用全局模型时禁用发送（不变量 2/7 的 Chat 侧表达） */
  sendDisabled?: boolean
  blockedHint?: string | null
  /**
   * #358：后端 Coverage 能力（GET models 顶层 capabilities
   * coverage_all_selected）。false/缺失/加载中一律 false（fail-closed）——
   * 禁用 all_selected 且不发送 Coverage 创建请求；普通 relevant 不受影响。
   * 既有 Coverage Job 的展示与轮询不依赖本值（§17.2 准入开关而非终止开关）。
   */
  coverageEnabled?: boolean
  /** COV-09：Coverage Job 快照列表（Chat 任务卡按 job_id 查找） */
  coverageJobs?: ResearchJob[]
  /** COV-09：outcome_unknown 人工重试（§12.2） */
  onCoverageRetry?: (jobId: string) => Promise<boolean>
  /** COV-09：报告 Citation 跳转到现有授权预览/来源链路 */
  onCitationJump?: (citation: ResearchCitationDisplayItem) => void
  /**
   * Issue #1013（D1-E-2）§2.11：选段 chip（来自页级 pending selection）。
   * 存在时发送可用性不变；移除后请求不再携带 selection_context。
   */
  selectionChip?: {
    readonly label: string
    readonly title?: string
    readonly onRemove: () => void
    readonly disabled?: boolean
  } | null
  /**
   * #1106（W1 PR-B）：回答脚注的「改用途」入口。仅在目标壳、且后端声明
   * `capabilities.purpose_inference === true` 时传入（旧壳不传 → 不渲染
   * 纠正动作，不制造假能力）。点击把该轮提问放回 composer 并把焦点送到
   * 用途控件（新请求/旧回答不重写）；用途变更只作用于下一请求。
   */
  onRequestPurposeChange?: (query: string) => void
  /**
   * #1106/D6：422 `scope_selected_empty` 的可纠正动作「改为探索讨论并重发」。
   * 仅在目标壳、inference 能力严格 true 时传入；点击 = 以显式 exploration
   * 重发同一 query（新请求，旧记录不变；不改后端 action 词表）。
   */
  onRetryWithPurpose?: (query: string) => Promise<boolean>
  /**
   * #1731 HIGH-3：错误卡 Retry（会话控制器通路）。沿用该 turn 冻结的档位/
   * 范围/用途（不读 composer 当前选择）；未提供时回退旧 onSend 行为。
   */
  onRetryTurn?: (turn: ResearchChatTurn, retryText: string) => Promise<boolean>
  /**
   * #1731 HIGH-2：错误轮是否可由 onRetryTurn 真正重试（target 历史/恢复轮
   * 无控制器记录且无冻结范围时隐藏 Retry，不落回 onSend stub）。
   */
  canRetryTurn?: (turn: ResearchChatTurn) => boolean
  /**
   * #1731 HIGH-1：提交状态卡显式人工重试（outcome_unknown / terminal failed），
   * 由调用方走会话控制器冻结档位/范围；未提供时不渲染该按钮。
   */
  onRetrySubmission?: () => void | Promise<void>
  /**
   * Issue #1013 §2.10：assistant 消息 citation 点击 → 记录 return target
   * （citation 身份 + durable message_id）并打开来源。`messageId` 为
   * service message id；缺失（旧行/未解析）时调用方不记录返回目标。
   */
  onCitationReturn?: (citation: ResearchCitationDisplayItem, messageId: string | null) => void
  /**
   * Issue #1013 §2.10：「返回原回答」请求：切回本 surface 后滚动到目标
   * durable message（offset 0）。目标不在已加载页时最多继续取 10 页。
   */
  scrollToMessage?: { readonly sessionId: string; readonly messageId: string; readonly seq: number } | null
  /** 滚动结果回调（found=false → 父层/面板显示 position_unavailable，不跳最新）。 */
  onScrollToMessageResult?: (found: boolean) => void
  /**
   * Issue #1013 §2.10：user turn 选段 chip 点击 → 切到来源详情并按
   * selection（source/version/chunk/offsets）高亮滚动；restricted 禁用跳转。
   */
  onSelectionJump?: (selection: WireSelectionProjection) => void
  /** Issue #1013 §2.11：headed 提交成功后清除页级 pending 选段（失败不清）。 */
  onSelectionConsumed?: () => void
  /**
   * Issue #302：刷新恢复后仍在后台/未完成的后台 Generation 提示——静态
   * 如实呈现（绝不渲染为假「进行中」流式态）。
   */
  backgroundNotice?: ResearchBackgroundNotice | null
  /** RWV2-23（D2）：live 轮 Save 的惰性 chat origin 解析（generation_id） */
  resolveChatOrigin?: (turnId: string) => Promise<ResearchChatSaveOrigin | null>
  /** RWV2-23（AC3）：保存成功后跳转 Results/Insights 或 Materials/Notes */
  onViewInsight?: (insightId: string) => void
  onViewNote?: (noteId: string) => void
  /** RWV2-23（AC4）：Continue research 预填草稿（seq 递增触发；挂载时生效） */
  prefill?: { text: string; seq: number } | null
  /**
   * PR-4 会话 editor 接线（DESIGN §9.6）：`undefined` = 宿主未装配 session
   * runtime（保持 PR-2 前的本地输入回退路径，PR-5a 移除）；`null` = runtime
   * 已装配但当前无可用全局会话（composer 禁用并显示原因）。
   */
  editorSnapshot?: EditorSnapshot | null
  /** PR-4：对话快照（isStreaming/busy/activeTurnId）；缺省由 props 推导。 */
  conversationSnapshot?: ResearchConversationSnapshot
  /** 会话 `submission_ready` capability（§6.1 条件 2）；缺省表示未接入该门禁。 */
  submissionReady?: boolean
  /** PR-4：范围条投射的工作区资料（不写工作区选择，只读呈现）。 */
  scopeSources?: readonly ResearchScopeBarSourceOption[]
  scopeNotes?: readonly ResearchScopeBarNoteOption[]
  onChangeScope?: (edit: ScopeEdit) => void
  onDraftChange?: (text: string) => void
  onRetrySave?: () => void
  onRestoreDraft?: (writerId: string) => void
  /** PR-4：滚动空闲 1000ms 后上报消息锚点（§5.7.1）。 */
  onChatAnchorChange?: (anchor: WireChatAnchor | null) => void
  /** 切 tab/隐藏前尽力写回位置（§5.7.1 flush('position')）；不阻塞 UI。 */
  onFlushPosition?: () => void
  /** 当前 Chat 面板是否可见（keep-alive 隐藏时不保存/不恢复锚点，§8.3/N9）。 */
  surfaceActive?: boolean
  /**
   * #1718 R14：渲染在消息滚动区首部的内容槽（目标壳把主题总览/无会话空态
   * 放进消息流，取消其独立的滚动兄弟容器）。默认不渲染，旧调用不变。
   */
  contentSlot?: ReactNode
  /** #1718 R14：目标壳紧凑密度（消息间距/内边距收紧）；默认 false 保持旧壳。 */
  targetCompact?: boolean
  /** #1718 R21/R22：目标壳视图活性代际（切换会话/视图/身份时变化）。 */
  viewGeneration?: number
  /**
   * #1718 R21/R22：统一发送成功的一次性跟尾通知；面板可见时消费（校验身份/
   * 会话/代际/controller 全匹配才滚底，过期通知丢弃）。隐藏时延迟到可见。
   */
  followTailNotice?: TargetFollowTailNotice | null
  /** 向宿主注册当前位置 flush（切换会话前同步调用）；返回反注册。 */
  onRegisterPositionFlush?: (flush: () => void) => () => void
  /** 消费跟尾通知：宿主校验当前视图匹配返回 true（一次消费）。 */
  onConsumeFollowTailNotice?: (notice: TargetFollowTailNotice | null) => boolean
  /** 用户接管阅读位置（非恢复/程序化的滚动）→ 宿主观测并失效未消费意图。 */
  onUserScrollTakeover?: () => void
  /** PR-5b（D1）：会话 editor 句柄（恢复已提交稿/当前草稿）。 */
  editorHandle?: UseResearchEditorResult
  /** PR-5b（D1）：当前会话 conversation controller（新协议发送/查回权威）。 */
  conversation?: ConversationController | null
  /** PR-5b：当前会话 ref（受限占位展示短 id；不用于请求）。 */
  sessionRef?: ResearchSessionRef | null
  /** PR-5b（D2）：同一次详情响应捕获的会话元数据（标题/可见性）。 */
  sessionMeta?: ResearchChatSessionMeta | null
  /** PR-5b（D2）：同一次详情响应捕获的 Generation 卡。 */
  sessionCards?: readonly ResearchGlobalChatCard[]
  /** PR-5b（D3）：最近一次提交查回观测（含失败卡共用容量报告）。 */
  submissionLookup?: ResearchSubmissionLookupSnapshot | null
  /** PR-5b（D3）：开流前 marker 写失败（如实提示，不阻断发送）。 */
  markerWriteFailed?: boolean
  /** PR-5b（D3）：显式刷新未结算标记查回。 */
  refreshMarkerLookups?: (currentDraftToken?: string | null) => Promise<number>
  /**
   * PR-5b（D1）：session 模式发送入口——workspace 负责 consent/模型快照/
   * editor hold+flush/controller.send 与清稿派发；面板只负责 UI 状态。
   */
  onSendSession?: (query: string, selection: ResearchChatSelection) => Promise<boolean>
  /** §7.3：用户在新会话保护本机稿（调整范围/缩短问题/新建会话动作）。 */
  onNewSession?: () => void
  /**
   * #1731 R9/R11：错误卡的可读恢复入口——调整范围（目标壳聚焦左栏范围控件）。
   * 不传时错误卡只展示稳定码文案与既有重试/purpose 动作。
   */
  onAdjustScope?: () => void
  /**
   * W1 #1104（目标壳）：隐藏面板内部 composer——目标壳在中央列底部固定渲染
   * composer（UI-10），面板只承担消息内容面。默认 false：旧壳行为不变。
   */
  hideComposer?: boolean
  /**
   * W1 #1104（真实 harness 缺陷修复，精确语义）：
   *
   * - 目标壳的 draft 由 shell 的外部 composer 拥有（`hideComposer`），本面板
   *   收不到自身 composer 的 `markDraftUserAuthored` 事件；因此**跨端草稿的
   *   draft-token 级冷启动提交查回**（本 effect 对"非本面板输入"的持久草稿
   *   调用 `refreshMarkerLookups`）不适用于该接入方式。
   * - 该接入下仍保留 mount 的 `reconcileMarkers(null)`：active submission 与
   *   本地 marker 状态照常恢复/结算；只是不再对未识别草稿发起 submissions
   *   查回（避免生成 `external_lookup` turn 阻断真实发送）。
   * - 旧壳（面板自己的 composer）默认 false，完整冷启动恢复语义不变。
   */
  suppressColdStartLookup?: boolean
  /**
   * W1 #1104：隐藏面板内 Coverage 范围选择器。目标壳范围权威只在左栏
   * （D-UI-06/D-UI-07），面板不再提供第二套范围控件。默认 true 保持旧壳。
   */
  showCoverageScopeSelector?: boolean
  /** W1 #1104：隐藏面板内会话范围条（第二套范围控件同样由左栏承担）。 */
  showSessionScopeBar?: boolean
  /** W1 #1104：隐藏面板内会话标题条（目标壳 UI-07 自己渲染标题/历史/新对话）。 */
  showSessionHeader?: boolean
  /**
   * #1234（R-14）：提交状态卡的呈现位置。
   * - `pinned`（默认，旧壳行为不变）：固定在消息区上方，不随消息滚动；
   * - `scrolled`：作为消息内容随消息区滚动。目标壳在 1024 视口 + 右栏打开时
   *   消息区高度有限，固定状态卡会把消息列表压到不可用（R-14）；目标壳显式
   *   选择随消息滚动，保证消息区拿到完整高度且状态卡仍可滚动查看。
   */
  submissionStatusPlacement?: 'pinned' | 'scrolled'
  /**
   * #1500 P11：长笔记上下文交接卡。`noteContextModelLabel` 把冻结 model_id
   * 映射为展示名；`confirmedModelId` 用于模型不一致门禁。
   */
  noteContextModelLabel?: (modelId: string) => string
  confirmedModelId?: string | null
  /** 测试 seam；缺省读 `NEXT_PUBLIC_RD_NOTE_CONTEXT_HANDOFF`。 */
  noteContextEnabled?: boolean
  onNoteContextResubmit?: (turn: ResearchChatTurn) => void
  onOpenNoteContextJob?: (jobId: string, trigger: HTMLElement | null) => void
  /** 非 editor 接线模式的初始输入（如节点对话的本地草稿）。 */
  initialQuery?: string
  /** 非 editor 接线模式的输入变化（宿主可持久化；发送成功会收到空串）。 */
  onQueryChange?: (text: string) => void
}) {
  const scopeCapabilities = useResearchScopeCapabilities()
  const { t, language } = useTranslation()
  const [query, setQuery] = useState(initialQuery)
  const [scope, setScope] = useState<ResearchSynthesisScope>('relevant')
  // PR-4：editor 接线标记——undefined 表示宿主未装配 runtime（过渡回退）。
  const wired = editorSnapshot !== undefined
  const chatScrollRef = useRef<HTMLDivElement | null>(null)
  const panelRootRef = useRef<HTMLDivElement | null>(null)
  const sessionHeaderRef = useRef<HTMLDivElement | null>(null)
  // PR-6（§8.2）：切换后回焦输入框的意图与请求。
  const [composerFocusToken, setComposerFocusToken] = useState(0)
  // “此前焦点在输入框”的意图：焦点在会话导航入口之间移动时保留；移到
  // 面板内其它控件或面板外普通元素时清除（document focusin 监听，见下）。
  const composerFocusIntentRef = useRef(false)
  // 目标 editor 尚未就绪时挂起回焦，就绪后消费（§8.2“加载完成后回到输入框”）。
  const pendingComposerFocusRef = useRef(false)
  const sessionIdentityRef = useRef<string | null>(sessionRef ? sessionKey(sessionRef) : null)

  const currentSessionIdentity = sessionRef ? sessionKey(sessionRef) : null
  const editorSnapshotIdentity =
    editorSnapshot !== null && editorSnapshot !== undefined ? sessionKey(editorSnapshot.ref) : null
  // 只有“当前会话自己的 editor 已就绪”才允许回焦（避免用旧会话快照抢焦）。
  const editorFocusReady =
    editorSnapshot !== null &&
    editorSnapshot !== undefined &&
    editorSnapshotIdentity !== null &&
    editorSnapshotIdentity === currentSessionIdentity &&
    editorSnapshot.phase === 'ready' &&
    !editorSnapshot.loading
  // #1718 R22：显式提供 sessionRef 时，只有身份与当前会话一致的快照才可读取
  // 锚点/位置状态；上一会话迟到的快照（渲染顺序造成首帧仍可见）不得污染
  // 当前会话的位置恢复与 position_unavailable 呈现。
  const snapshotIdentityMatches =
    sessionRef === undefined ||
    (editorSnapshotIdentity !== null &&
      editorSnapshotIdentity === currentSessionIdentity)
  const currentEditorSnapshot = snapshotIdentityMatches
    ? editorSnapshot ?? null
    : null
  const onConsumeFollowTailNoticeRef = useRef(onConsumeFollowTailNotice)
  onConsumeFollowTailNoticeRef.current = onConsumeFollowTailNotice
  const onUserScrollTakeoverRef = useRef(onUserScrollTakeover)
  onUserScrollTakeoverRef.current = onUserScrollTakeover
  const consumedFollowTailSeqRef = useRef<number | null>(null)

  // 面板外焦点变化：意图只对“面板内/会话导航入口”有效。用户若从入口移到
  // 其它控件再回来，意图已失效（P1：不因过期意图抢焦）。
  useEffect(() => {
    if (typeof document === 'undefined') return
    const handleDocumentFocusIn = (event: Event): void => {
      // intent 或 pending 任一存在都要跟踪：进入 loading 后 intent 已被消费，
      // 但挂起请求仍可能因用户离开而失效。
      if (!composerFocusIntentRef.current && !pendingComposerFocusRef.current) return
      const target = event.target as HTMLElement | null
      if (target === null) return
      if (panelRootRef.current?.contains(target)) return
      if (isSessionNavigationTarget(target)) return
      composerFocusIntentRef.current = false
      pendingComposerFocusRef.current = false
    }
    document.addEventListener('focusin', handleDocumentFocusIn)
    return () => document.removeEventListener('focusin', handleDocumentFocusIn)
  }, [])

  // surface 隐藏时让挂起请求失效：重新显示后不得执行旧会话的回焦。
  useEffect(() => {
    if (surfaceActive) return
    composerFocusIntentRef.current = false
    pendingComposerFocusRef.current = false
  }, [surfaceActive])

  useEffect(() => {
    const nextIdentity = sessionRef ? sessionKey(sessionRef) : null
    if (sessionIdentityRef.current === nextIdentity) return
    sessionIdentityRef.current = nextIdentity
    if (!surfaceActive) {
      composerFocusIntentRef.current = false
      pendingComposerFocusRef.current = false
      return
    }
    // §8.1/§8.2：此前焦点在输入框 → 回输入框（目标 editor 就绪则立即请求，
    // 否则挂起等就绪；连续切换沿用同一挂起请求）；否则焦点落到面板标题。
    if (composerFocusIntentRef.current) {
      composerFocusIntentRef.current = false
      if (editorFocusReady) {
        pendingComposerFocusRef.current = false
        setComposerFocusToken((token) => token + 1)
      } else {
        pendingComposerFocusRef.current = true
      }
      return
    }
    if (pendingComposerFocusRef.current) return
    sessionHeaderRef.current?.focus()
  }, [sessionRef, surfaceActive, editorFocusReady])

  // 目标 editor 就绪且用户未把焦点移到别处时才消费挂起的回焦请求。
  useEffect(() => {
    if (!pendingComposerFocusRef.current || !surfaceActive || !editorFocusReady) return
    const active = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    const focusSafe =
      active === null ||
      active === document.body ||
      isSessionNavigationTarget(active) ||
      active.getAttribute('data-testid') === 'chat-input'
    if (!focusSafe) {
      pendingComposerFocusRef.current = false
      return
    }
    pendingComposerFocusRef.current = false
    setComposerFocusToken((token) => token + 1)
  }, [editorFocusReady, surfaceActive, sessionRef])

  const handlePanelFocusCapture = (event: FocusEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement | null
    if (target === null) return
    if (
      target.getAttribute('data-testid') === 'chat-input' &&
      target.closest('[data-local-draft="true"]') === null
    ) {
      composerFocusIntentRef.current = true
      return
    }
    if (!isSessionNavigationTarget(target)) composerFocusIntentRef.current = false
  }

  const handlePanelBlurCapture = (event: FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget as HTMLElement | null
    if (next !== null && event.currentTarget.contains(next)) return
    if (isSessionNavigationTarget(next)) return
    // 焦点离开允许区域（含 relatedTarget=null，如 iframe/失焦）：
    // intent 与挂起请求都失效，避免后续抢焦。
    composerFocusIntentRef.current = false
    pendingComposerFocusRef.current = false
  }
  const anchorTimerRef = useRef<number | null>(null)
  // F3：滚动 16ms 节流缓存最近一次可测量的锚点；隐藏/卸载时容器已不可度量，
  // flush 用缓存把 <1000ms 内的滚动位置写回，避免丢位置。
  const measureFrameRef = useRef<number | null>(null)
  const latestAnchorRef = useRef<WireChatAnchor | null>(null)
  const restoringRef = useRef(false)
  // 恢复只对“当前保存锚点”尝试一次成功；失败后仅在稳定消息 ID 集变化且用户未接管时重试，
  // 避免 live assistant 回填 ID 时把用户手动滚动打回旧位置（review round 3）。
  const restoreAttemptRef = useRef<{
    key: string
    failed: boolean
    succeeded: boolean
  } | null>(null)
  const userScrolledRef = useRef(false)
  // 恢复抑制窗口内区分“程序化滚动”与“用户接管”：记录恢复写入/保持的 scrollTop。
  const restoreExpectedScrollTopRef = useRef<number | null>(null)
  // §5.7.1：恢复失败（缺目标/越界/非法偏移）→ 稳定原因可见，停在有权版本顶部。
  const [anchorUnavailable, setAnchorUnavailable] = useState(false)
  // 发送/成功恢复后清除服务端 position_unavailable 的可见性（§5.7.1/Lead F5）。
  const [positionUnavailableDismissed, setPositionUnavailableDismissed] = useState(false)
  // P1-2：发送成功后写 follow_tail；无稳定 message_id 时先置 pending。
  const followTailPendingRef = useRef(false)
  // #1718 R21/R22：本轮程序化 scrollTop 写入的预期位置（prepend 补偿/跟尾）。
  // 对应的 scroll 事件不得被误判为用户接管；位置不符时立即清除（仍按用户处理）。
  const programmaticScrollTopRef = useRef<number | null>(null)
  // P1-1：Coverage 使用独立本地草稿（不读/写会话 editor 草稿，不触发会话保存）。
  const [coverageDraft, setCoverageDraft] = useState<{ text: string; version: number }>({
    text: '',
    version: 0,
  })
  const coverageDraftVersionRef = useRef(0)
  const [coverageOutcome, setCoverageOutcome] = useState<CoverageSubmitOutcome | null>(null)
  // PR-5b（§9.6/D1）：新协议 turn 的唯一权威是 conversation controller——
  // 面板订阅其快照渲染 live turn（hook 的 turns 只承载 durable 历史）。
  const sessionConversation = conversation ?? null
  const sessionWired = sessionConversation !== null && onSendSession !== undefined
  /**
   * O-3（#602）：当前没有任何活动会话（宿主显式传 `sessionRef=null`）。
   *
   * `editorSnapshot === null` 有两种完全不同的语义，必须分开处理：
   * - runtime 已装配、但**尚未创建/选择会话**（`sessionRef === null`）——
   *   正常空态，DESIGN §4.3 要求“没有活动会话时不提供可持久化的 composer
   *   输入，只展示新对话入口”；把它当成会话加载失败会渲染出
   *   “Loading research workspace…” + “An unexpected error occurred…”，
   *   把正常空态误报成故障（生产实测 2026-10-28/29，O-3）。
   * - 会话存在但 editor 尚未就绪——真正的加载中/失败，保持既有门禁与文案。
   *
   * 只有**显式 `null`** 才表示“确认无会话”：`sessionRef` 缺省（`undefined`）
   * 表示宿主未提供该信息，此时不得改变既有门禁语义（回归安全）。
   */
  const noActiveSession = wired && sessionRef === null
  const [liveSnapshot, setLiveSnapshot] = useState<ConversationSnapshot | null>(null)
  useEffect(() => {
    if (sessionConversation === null) {
      setLiveSnapshot(null)
      return
    }
    const sync = (): void => setLiveSnapshot(sessionConversation.getSnapshot())
    sync()
    return sessionConversation.subscribe(sync)
  }, [sessionConversation])
  const liveTurn = liveSnapshot?.turn ?? null
  /**
   * RDLens #892（迭代 2）：「加载更早的消息」入口。
   *
   * - 尾部窗口（desc）首读只拿到最新一段历史；更早的一页由 controller 的
   *   `loadMore()` 取回（后向游标），返回行 prepend 到消息列表顶部；
   * - prepend 会改变容器 `scrollHeight` → 必须做差值补偿，否则视口跳动、
   *   阅读位置锚点错乱（复用既有 `chatScrollRef` 与 scrollTop 机制）。
   */
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  /**
   * prepend 补偿意图：请求前记录容器几何与当时的行 id 序列，等**确实出现更早
   * 的行**时按差值补偿。
   *
   * 审查 F2：补偿意图必须按「prepend 事实」消费——请求在途期间的任何无关
   * turns 变化（流式新增、收敛合并、内容更新）都不得消费它（否则要么虚假
   * 跳动，要么真 prepend 到达时意图已清空 → 正确锚定值丢失）。
   */
  const pendingPrependRef = useRef<{
    scrollHeight: number
    scrollTop: number
    ids: readonly string[]
  } | null>(null)
  /** 是否还有更早的历史（控制器快照的后向游标非空 = 还有更早的一页）。 */
  const hasEarlierMessages =
    sessionConversation !== null && (liveSnapshot?.detailCursor ?? null) !== null
  const handleLoadEarlier = (): void => {
    const controller = sessionConversation
    if (controller === null || loadingEarlier) return
    const container = chatScrollRef.current
    pendingPrependRef.current = container === null
      ? null
      : {
        scrollHeight: container.scrollHeight,
        scrollTop: container.scrollTop,
        ids: turns.map(chatTurnIdentity),
      }
    setLoadingEarlier(true)
    void controller
      .loadMore()
      .then((result) => {
        setLoadingEarlier(false)
        const rows = result.status === 'ok' ? result.value?.messages : null
        if (!Array.isArray(rows) || rows.length === 0) {
          // 没有新行（无更多/失败）→ 无需补偿，丢弃补偿意图。
          pendingPrependRef.current = null
        }
      })
      .catch(() => {
        setLoadingEarlier(false)
        pendingPrependRef.current = null
      })
  }
  /**
   * prepend 后的滚动补偿：容器 `scrollHeight` 增加了多少，`scrollTop` 就补回
   * 多少 → 视口停在原来那条消息上（不跳动）。
   *
   * 审查 F2：只有**确实新增了更早的行**（prepend 事实）才补偿；无关变化只
   * 推进基线（scrollHeight/scrollTop/id 序列），不滚动、不消费意图。
   */
  useEffect(() => {
    const pending = pendingPrependRef.current
    if (pending === null) return
    const container = chatScrollRef.current
    const now = turns.map(chatTurnIdentity)
    if (!earlierPagePrepended(pending.ids, now)) {
      // 无关变化 → 不滚动、不消费意图；只把基线推进到当前几何（后续 prepend
      // 的差值才只含 prepend 自身的高度）。
      if (container !== null) {
        pending.scrollHeight = container.scrollHeight
        pending.scrollTop = container.scrollTop
      }
      pending.ids = now
      return
    }
    pendingPrependRef.current = null
    if (container === null) return
    const delta = container.scrollHeight - pending.scrollHeight
    if (delta <= 0) return
    const nextTop = pending.scrollTop + delta
    container.scrollTop = nextTop
    // 审查 F1：浏览器会把 scrollTop 夹取到可滚动上限，以写入后的实际值作为
    // 程序化滚动期望，避免异步 scroll 事件按未夹取的位置误判为用户接管。
    programmaticScrollTopRef.current = container.scrollTop
  }, [turns])
  // PR-5b（Codex P2-#9）：冷启动恢复出的非空持久草稿也必须先查回一次当前
  // draft token（marker 写失败/被清除且 cards 为空时 F10 的兜底路径）。
  //
  // PR-10（#602 6b 真实接入 P0）：查回**只允许**针对“加载时已存在的持久非空
  // 草稿”。此前按“非空即查回”会让新建会话里用户新输入的草稿也触发查回：
  // 该 token 尚无任何提交，查回必然 not_observed，控制器由此产出一个
  // `external` turn，使随后首次真实发送被 `replay_snapshot_unavailable`
  // 阻断（用户点 Send 无 POST /chat）。
  //
  // 判定按会话维护：
  // - `userTexts`：本面板生命周期内由用户/宿主写入过的草稿文本（trim 后）。
  //   命中即视为“本机输入”，永不查回——包括切走再回来、editor 控制器被
  //   重建后重新加载出同一段文本的情形（否则 P0 会以更窄的路径复现：
  //   输入→等保存→切走→回来→直接点 Send 又被阻断）。
  // - `lookedUpToken`：本会话已发起过查回的 token，避免同一 token 重复查回；
  //   editor 重新进入加载（非 ready/loading）时清空，使重新加载出的**另一段**
  //   持久草稿仍能按 F10 查回一次。
  type ColdStartEntry = { lookedUpToken: string | null; userTexts: Set<string> }
  const coldStartLookupRef = useRef<Map<string, ColdStartEntry>>(new Map())
  /**
   * 手动恢复本机草稿后的抑制：恢复会生成「全新 token + 从未提交过的文本」，
   * 而恢复文本只有 editor 知道（候选记录不含文本），故发起恢复时记下当时的
   * token，等观察到 token 变化后把新文本登记为用户写入、不查回。
   */
  const restoreSuppressRef = useRef<{ fromToken: string } | null>(null)
  const coldStartEntry = (key: string): ColdStartEntry => {
    const existing = coldStartLookupRef.current.get(key)
    if (existing !== undefined) return existing
    const created: ColdStartEntry = { lookedUpToken: null, userTexts: new Set() }
    coldStartLookupRef.current.set(key, created)
    return created
  }
  /**
   * 把某会话标记为“当前草稿来自用户/宿主写入，无需冷启动查回”。
   * `text` 是写入后的草稿文本（trim 后非空才记录）；未知时可省略，此时仅
   * 放弃当前 token 的查回资格。
   */
  const markDraftUserAuthored = (text?: string | null): void => {
    if (currentSessionIdentity === null) return
    const entry = coldStartEntry(currentSessionIdentity)
    const trimmed = typeof text === 'string' ? text.trim() : ''
    if (trimmed !== '') entry.userTexts.add(trimmed)
    const token = editorSnapshot?.draftToken ?? ''
    if (token !== '') entry.lookedUpToken = token
  }
  useEffect(() => {
    if (!sessionWired || refreshMarkerLookups === undefined) return
    // 目标壳：外部 composer 拥有的草稿不参与冷启动查回（见 prop 注释）。
    if (suppressColdStartLookup) return
    const key = currentSessionIdentity
    if (key === null) return
    // 只处理“当前会话自己的” editor 快照：切换瞬间可能仍拿到上一会话的快照，
    // 用它判定会污染新会话的冷启动结论。
    if (editorSnapshot === null || editorSnapshot === undefined) return
    if (editorSnapshotIdentity !== key) return
    const entry = coldStartEntry(key)
    // 手动恢复草稿后的首个新 token：登记其文本为用户写入，不做冷启动查回。
    const suppressed = restoreSuppressRef.current
    if (
      suppressed !== null &&
      editorSnapshot.phase === 'ready' &&
      !editorSnapshot.loading &&
      editorSnapshot.draftToken !== suppressed.fromToken
    ) {
      restoreSuppressRef.current = null
      const restoredText = editorSnapshot.draftText.trim()
      if (restoredText !== '') entry.userTexts.add(restoredText)
      if (editorSnapshot.draftToken !== '') entry.lookedUpToken = editorSnapshot.draftToken
      return
    }
    // 必须等 editor 真正加载完成，否则初始本地 token 会占用“本会话已判定”。
    if (editorSnapshot.phase !== 'ready' || editorSnapshot.loading) {
      // 重新进入加载：让本轮加载出的草稿重新获得一次查回资格（F10）。
      // 用户本机写过的文本仍由 userTexts 拦住，不会退回 P0。
      entry.lookedUpToken = null
      return
    }
    const text = editorSnapshot.draftText.trim()
    // 空草稿无需查回（新建空会话即停在此处；此后用户输入走 userTexts 拦截）。
    if (text === '') return
    if (entry.userTexts.has(text)) return
    const token = editorSnapshot.draftToken ?? ''
    if (token === '') return
    if (entry.lookedUpToken === token) return
    entry.lookedUpToken = token
    void refreshMarkerLookups(token)
  }, [
    sessionWired,
    refreshMarkerLookups,
    editorSnapshot?.draftToken,
    editorSnapshot?.draftText,
    editorSnapshot?.phase,
    editorSnapshot?.loading,
    editorSnapshotIdentity,
    currentSessionIdentity,
    suppressColdStartLookup,
  ])
  const surfaceActiveRef = useRef(surfaceActive)
  surfaceActiveRef.current = surfaceActive
  const wiredConversation: ResearchConversationSnapshot = conversationSnapshot ?? {
    isBusy: isStreaming,
    isStreaming,
    activeTurnId: null,
    phase: isStreaming ? 'streaming' : 'idle',
  }
  // PR-5b（Codex P2-#7）：session 模式的 busy/streaming 必须以 controller 快照
  // 为权威；legacy `isStreaming` 在 controller 执行时通常仍是 idle，会让发送
  // 按钮误开放、点击后才被 controller 拒绝。
  const sessionConversationSnapshot: ResearchConversationSnapshot | null = (() => {
    if (!sessionWired || liveSnapshot === null) return null
    const turn = liveSnapshot.turn
    // PR-5b（Codex 第 2 轮 N1）：只有“仍未落定/仍占用”的状态才算 busy；
    // `idle`（明确未受理）与 `not_observed`（查回未观察到）必须允许重试，
    // 否则一次 202 失败或空稿查回会让 composer 永久禁用。
    const active =
      turn !== null &&
      (turn.clearPending ||
        turn.state === 'preparing' ||
        turn.state === 'submitting' ||
        turn.state === 'accepted' ||
        turn.state === 'streaming' ||
        turn.state === 'lookup_pending' ||
        turn.state === 'unknown')
    const streaming = turn !== null && turn.state === 'streaming'
    const phase: ResearchConversationPhase = !active
      ? 'idle'
      : turn.state === 'preparing' || turn.state === 'submitting'
        ? 'busy'
        : turn.state === 'unknown' || turn.state === 'not_observed'
          ? 'unknown'
          : streaming
            ? 'streaming'
            : 'awaiting'
    return {
      activeTurnId: active ? turn.identity.turnId : null,
      phase,
      isStreaming: streaming,
      isBusy: active,
    }
  })()
  const effectiveConversation: ResearchConversationSnapshot =
    sessionConversationSnapshot ?? wiredConversation
  // PR-5b：Coverage 是独立工作流——composer 不得共享 Chat 的 isStreaming。
  const coverageConversation: ResearchConversationSnapshot = {
    isBusy: false,
    isStreaming: false,
    activeTurnId: null,
    phase: 'idle',
  }
  /** PR-5b（Codex P1-#6）：controller 快照 = history（已归档旧轮）+ 当前轮。 */
  // #1502 P6（复审修复）：durable 行只有 assistant 行带 `context_execution`，
  // 逐行映射后刷新回来的 user 轮没有任何事实，徽标会恒为「未知（未记录）」。
  // 渲染前按阅读顺序把该轮 assistant 的事实回填给相邻 user 轮（live 轮已有
  // 事实则不覆盖；后面不是 assistant 行则不猜）。
  const durableTurns = backfillUserTurnExecution(turns)
  const controllerTurns: ResearchChatTurn[] = (() => {
    if (!sessionWired || liveSnapshot === null) return []
    // Lead 定向复核 / Codex 复核 P1：热恢复时 durable detail 行与 controller
    // history 可能指向**同一轮**（切走再返回，runtime 保留 controller）。用
    // generationId（durable assistant 由 msg_<gen>_assistant 解析）作为可证明
    // 身份：durable 已有该 generation 时跳过 controller 重复轮（durable 行
    // 原样保留；只跳过 controller 副本，不删 durable user）。
    const durableGenerations = new Set(
      durableTurns
        .map((row) => row.generationId)
        .filter((id): id is string => id !== null && id !== ''),
    )
    const rows: ResearchChatTurn[] = []
    const seen = new Set<string>()
    const appendTurn = (turn: ConversationTurn): void => {
      const generationId = turn.identity.generationId
      if (generationId !== null && durableGenerations.has(generationId)) return
      for (const row of conversationTurnToTurns(turn)) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        rows.push(row)
      }
    }
    for (const turn of liveSnapshot.history) appendTurn(turn)
    if (liveSnapshot.turn !== null) appendTurn(liveSnapshot.turn)
    return rows
  })()
  const renderedTurns: ResearchChatTurn[] = (() => {
    if (!sessionWired) return durableTurns
    // Lead 定向复核 P1：**durable user 行永不得按正文删除**。
    // 只有可证明身份匹配才去重：durable 与 controller 行 serverMessageId 相等
    // （controller 投影仅在 external 场景可带 message_id，而 external 已不投影）。
    // 不能确定时保留两行（宁可多一条历史，不猜配对）。
    const durableMessageIds = new Set(
      durableTurns
        .map((turn) => turn.serverMessageId)
        .filter((id): id is string => id !== null && id !== ''),
    )
    const controllerRows = controllerTurns.filter(
      (turn) => turn.serverMessageId === null || !durableMessageIds.has(turn.serverMessageId),
    )
    return [...durableTurns, ...controllerRows]
  })()
  // #1502 P6：状态区会话级执行事实（task 汇总）。乐观 pending 只影响
  // 「进行中」指示；是否真的发送/完成以执行事实为准（not_sent 时不显示
  // 进行中，避免把「未发送」呈现成「正在生成」）。
  const sessionExecution = latestExecution(renderedTurns)
  // #1502 P6（复审修复）：进行中判定只认**正在流式的那一轮**的执行事实。
  // 会话级「最近一条带事实的 turn」会在「上一轮 not_sent + 新一轮刚开始
  // 流式（尚无事实）」时落到上一轮，把本轮进行中误隐藏。命中正在流式的
  // 一轮即停，即使它还没有执行事实也不得回落到更早轮次。
  const streamingExecution: ContextExecution | null = (() => {
    const live = liveSnapshot?.turn ?? null
    if (live !== null && live.state !== 'terminal' && live.state !== 'idle') {
      return live.contextExecution ?? null
    }
    for (let index = renderedTurns.length - 1; index >= 0; index -= 1) {
      const row = renderedTurns[index]
      if (row !== undefined && (row.status === 'streaming' || row.status === 'reconnecting')) {
        return row.contextExecution ?? null
      }
    }
    return null
  })()
  const streamingExecutionView = resolveExecutionView(streamingExecution)

  // Issue #1013（D1-E-2）§2.10：返回原回答滚动——目标不在已加载页时按既有
  // 游标继续取（最多 10 页 / 1000 条）；仍找不到 → position_unavailable 文案
  // （不跳最新、不伪造位置）。
  const [returnTargetUnavailable, setReturnTargetUnavailable] = useState(false)
  const [returnScrollTick, setReturnScrollTick] = useState(0)
  const returnScrollRef = useRef<{ seq: number; attempts: number } | null>(null)
  useEffect(() => {
    if (scrollToMessage === undefined || scrollToMessage === null) return
    // 复审 F02：只在**目标会话即当前 active 会话**时滚动；page 负责先切会话，
    // 切换完成后本 effect 因 activeSessionId 变化重跑（绝不把目标 message id
    // 用于其它会话的已加载消息）。
    const activeSessionId = sessionRef?.sessionId ?? null
    if (activeSessionId === null || scrollToMessage.sessionId !== activeSessionId) {
      // 复审 F53：同 source 面板——切会话宽限期后仍未就绪 → position_unavailable。
      const timer = window.setTimeout(() => setReturnTargetUnavailable(true), 1500)
      return () => window.clearTimeout(timer)
    }
    const current = returnScrollRef.current
    if (current === null || current.seq !== scrollToMessage.seq) {
      returnScrollRef.current = { seq: scrollToMessage.seq, attempts: 0 }
      setReturnTargetUnavailable(false)
    }
    const container = chatScrollRef.current
    if (container === null) return
    const target = Array.from(
      container.querySelectorAll<HTMLElement>('[data-message-id]'),
    ).find((node) => node.dataset.messageId === scrollToMessage.messageId)
    if (target !== undefined) {
      target.scrollIntoView?.({ block: 'start' })
      setReturnTargetUnavailable(false)
      onScrollToMessageResult?.(true)
      return
    }
    const state = returnScrollRef.current
    if (state === null) return
    if (sessionWired && hasEarlierMessages && state.attempts < 10) {
      state.attempts += 1
      handleLoadEarlier()
      const timer = window.setTimeout(() => setReturnScrollTick((tick) => tick + 1), 400)
      return () => window.clearTimeout(timer)
    }
    setReturnTargetUnavailable(true)
    onScrollToMessageResult?.(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅响应返回请求/翻页结果
  }, [scrollToMessage?.seq, renderedTurns, hasEarlierMessages, returnScrollTick, sessionWired, sessionRef?.sessionId])

  // PR-5b（§4.2-4/§4.6）：详情侧可见性投影。当前批次 detail 恒可读 title+
  // record_visibility；不先占位等确认（有 detail 就立即按响应渲染）。
  const sessionVisibility = projectSessionVisibility(
    null,
    (sessionMeta ?? null)?.recordVisibility ?? null,
  )
  const restrictedSession = sessionVisibility.visibility === 'restricted'
  const legacySession = sessionVisibility.visibility === 'legacy_context_unverifiable'
  const sessionMetaValue = sessionMeta ?? null
  // PR-5b（Codex P1-#4 / §4.2-4）：detail 的 title 只在可见性已知时渲染；
  // visibility 缺失（旧 DTO/字段缺失）→ 只显示 degraded 占位，绝不先展示标题。
  const sessionHeaderTitle =
    sessionMetaValue === null || sessionVisibility.visibility === null
      ? null
      : sessionMetaValue.title ?? t('research.session.untitled')
  const sessionShortId = sessionRef !== null && sessionRef !== undefined
    ? sessionRef.sessionId.slice(0, 8)
    : null

  // PR-5b（§6.7）：提交状态投影——live turn 优先，其次最近一次查回。
  const submissionView: ResearchSubmissionStatusView | null = (() => {
    if (!sessionWired) return null
    if (liveTurn !== null && !liveTurn.external) {
      const generationId = liveTurn.identity.generationId
      const terminal = resolveConversationTurnTerminal(liveTurn)
      if (terminal !== null) {
        return {
          kind: 'terminal',
          outcome: terminal.outcome,
          failureCode: terminal.failureCode,
          generationId,
          submittedDraftText: liveTurn.query.trim().length > 0 ? liveTurn.query : null,
        }
      }
      if (liveTurn.state === 'unknown' || liveTurn.state === 'lookup_pending') {
        return {
          kind: 'outcome_unknown',
          generationId,
          submittedDraftText: liveTurn.query.trim().length > 0 ? liveTurn.query : null,
        }
      }
      if (liveTurn.state === 'accepted' || liveTurn.accepted !== null) {
        return {
          kind: 'accepted',
          generationId,
          generationState: liveTurn.accepted !== null ? 'accepted' : null,
          submittedDraftText: liveTurn.query.trim().length > 0 ? liveTurn.query : null,
        }
      }
    }
    // PR-5b（Lead 核对 P1-1）：冷启动 terminal 查回生成的是 external turn
    // （不绑定编辑器快照），也必须渲染真实提交状态，而不是退回 not_observed。
    if (liveTurn !== null && liveTurn.external) {
      const generationId = liveTurn.identity.generationId
      const submittedDraftText = liveTurn.query.trim().length > 0 ? liveTurn.query : null
      const terminal = resolveConversationTurnTerminal(liveTurn)
      if (terminal !== null) {
        return {
          kind: 'terminal',
          outcome: terminal.outcome,
          failureCode: terminal.failureCode,
          generationId,
          submittedDraftText,
        }
      }
      if (liveTurn.state === 'accepted' || liveTurn.accepted !== null) {
        return {
          kind: 'accepted',
          generationId,
          generationState: 'accepted',
          submittedDraftText,
        }
      }
      if (liveTurn.state === 'unknown' || liveTurn.state === 'lookup_pending') {
        return { kind: 'outcome_unknown', generationId, submittedDraftText }
      }
    }
    const lookup = submissionLookup ?? null
    if (lookup === null) {
      return markerWriteFailed ? { kind: 'not_observed' } : null
    }
    if (lookup.lookupFailed) {
      return {
        kind: 'lookup_failed',
        generationId: lookup.generationId,
        submittedDraftText: lookup.submittedDraftText,
      }
    }
    if (lookup.acceptance === 'accepted') {
      return {
        kind: 'accepted',
        generationId: lookup.generationId,
        generationState: lookup.generationState,
        submittedDraftText: lookup.submittedDraftText,
      }
    }
    if (lookup.acceptance === 'terminal') {
      return {
        kind: 'terminal',
        outcome: lookup.generationState === 'failed' ? 'failed' : 'completed',
        failureCode: null,
        generationId: lookup.generationId,
        submittedDraftText: lookup.submittedDraftText,
      }
    }
    if (lookup.acceptance === 'outcome_unknown') {
      return {
        kind: 'outcome_unknown',
        generationId: lookup.generationId,
        submittedDraftText: lookup.submittedDraftText,
      }
    }
    return { kind: 'not_observed' }
  })()

  // #1731 3b/U1：状态卡容量报告投影。
  // - 实时 turn 优先消费 SSE 携带的 context_report（v2 / 失败轮均可），
  //   否则实时终态会因尚未触发查回而恒显示 Unknown；
  // - 无 SSE 报告时，只允许回退 generation 匹配的查回报告（不串用旧轮）；
  // - 无 live turn 时维持原查回报告语义。
  const submissionStatusContextReport: ResearchContextReportProjection | null = (() => {
    const lookupReport = submissionLookup?.contextReport ?? null
    if (liveTurn === null) return lookupReport
    const liveReport = liveTurn.sse.contextReport ?? null
    const liveGeneration = liveTurn.identity.generationId ?? null
    const lookupMatchesLive =
      lookupReport !== null &&
      liveGeneration !== null &&
      submissionLookup?.generationId === liveGeneration
    if (liveTurn.state === 'terminal' || liveTurn.state === 'unknown') {
      return liveReport ?? (lookupMatchesLive ? lookupReport : null)
    }
    return lookupMatchesLive ? lookupReport : null
  })()

  // RWV2-23（AC4）：Continue research 预填（跨 keep-alive：首访挂载与后续
  // 递增 seq 都生效）；不自动派发——发送仍需用户点 Send（既有守卫）。
  useEffect(() => {
    if (prefill && prefill.text.trim() !== '') {
      // PR-10：宿主写入的预填文本不是“加载时已存在的持久草稿”，不得触发冷启动查回。
      markDraftUserAuthored(prefill.text)
      if (wired) onDraftChange?.(prefill.text)
      else {
        setQuery(prefill.text)
        onQueryChange?.(prefill.text)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅响应 seq 递增
  }, [prefill?.seq])
  const generationBlocked = sendDisabled === true
  // RWV2-11（K7）：Scope 真源唯一——面板直接消费共享 Provider
  const { mode, getSnapshot } = useResearchScope()
  // RWV2-11（K3）：all_selected 只适用于显式 selected 范围（1～50 Source、无
  // Notes）。`all` 无显式 Source 集合（后端空数组必 422
  // coverage_sources_empty）——提交闸门单点（K3/W4），CoverageScopeSelector
  // 只出 notice。
  const dispatchSnapshot = getSnapshot()
  // #358：能力门禁并入提交闸门——后端未开启 Coverage 时（capability
  // false/缺失/加载中）不允许 all_selected，且不发送创建请求；既有
  // Coverage Job 的展示与轮询与 coverageEnabled 无关（§17.2）。
  const coverageAllowed =
    coverageEnabled &&
    mode === 'selected' &&
    dispatchSnapshot.sourceIds.length > 0 &&
    dispatchSnapshot.sourceIds.length <= COVERAGE_SOURCE_HARD_MAX &&
    dispatchSnapshot.noteIds.length === 0

  // PR-4 发送门禁（§6.1）：composer 按钮 disabled 之外必须给出稳定原因。
  const composerGate: ResearchDraftGate = (() => {
    if (!wired) return { allowed: true, reason: null }
    const derived = deriveResearchDraftGate({
      editorSnapshot: editorSnapshot ?? null,
      conversationSnapshot: effectiveConversation,
      submissionReady,
      allWithNote: scopeCapabilities.allWithNote,
    })
    if (derived.allowed && generationBlocked) {
      return { allowed: false, reason: 'turn_active' }
    }
    if (derived.allowed && scope === 'all_selected' && !coverageAllowed) {
      return { allowed: false, reason: 'scope_invalid' }
    }
    return derived
  })()
  // P1-1（§9.6）：Coverage 草稿与门禁完全独立于会话 editor——不复用会话草稿、
  // 不触发会话保存，也不被 legacy/saving/blocked/conflict/readonly 误禁用；
  // 只受工作区范围合法性（coverageAllowed）与自身文本上限（256KiB）约束。
  const coverageGate: ResearchDraftGate = (() => {
    if (!wired) return { allowed: true, reason: null }
    // P2-7：全局执行门禁（模型/会话 busy 等）同样约束 Coverage；本项不重新耦合
    // 会话 editor 的草稿/保存状态（§9.6 只隔离 editor 侧）。
    if (generationBlocked) return { allowed: false, reason: 'turn_active' }
    if (!coverageAllowed) return { allowed: false, reason: 'scope_invalid' }
    if (new TextEncoder().encode(coverageDraft.text).length > 256 * 1024) {
      return { allowed: false, reason: 'oversize' }
    }
    if (hasUnpairedSurrogate(coverageDraft.text)) {
      return { allowed: false, reason: 'invalid_text' }
    }
    if (coverageDraft.text.trim().length === 0) {
      return { allowed: false, reason: 'empty_draft' }
    }
    return { allowed: true, reason: null }
  })()
  const activeComposerGate: ResearchDraftGate =
    wired && scope === 'all_selected' ? coverageGate : composerGate
  const composerGateReasonText: string | null = (() => {
    if (activeComposerGate.allowed) return null
    // P2-7：全局门禁优先展示外部稳定原因（模型不可用等），Coverage 也适用。
    if (generationBlocked) return blockedHint ?? t('research.errors.generationInProgress')
    if (wired && scope === 'all_selected' && !coverageAllowed) {
      return t('research.coverage.capabilityDisabled')
    }
    return t(researchDraftGateReasonKey(activeComposerGate.reason ?? 'runtime_unavailable'))
  })()

  /** 该 error turn 对应的提问：向前找最近一条 user turn（不假设紧邻）。 */
  const queryForTurn = (target: ResearchChatTurn): string => {
    const index = turns.indexOf(target)
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const candidate = turns[cursor]
      if (candidate.role === 'user' && candidate.content.trim() !== '') {
        return candidate.content
      }
    }
    // #1106（W1 PR-B，L2 422 纠正回归）：live/controller 错误行来自
    // `renderedTurns = [...turns, ...controllerRows]` 的合成数组，不是
    // `turns` 里的同一对象 ⇒ indexOf 为 -1。合成行由 controller 投影携带
    // `submittedQuery`（conversationTurnToTurns 固定写入 `turn.query`），
    // 用它回落；durable 行无该字段时仍返回空，不猜测、不读取当前 draft。
    return target.submittedQuery ?? ''
  }

  /** 最近一条具备稳定服务端 message_id 的 turn（live 轮可能尚无）。 */
  const latestStableMessageId = (): string | null => {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const id = turns[index].serverMessageId
      if (id !== null) return id
    }
    return null
  }

  /** P1-2（§5.7.1）：把阅读位置固定到最新（follow_tail=true）并滚到底部。 */
  const settleFollowTail = (): void => {
    // P2-N9：隐藏（keep-alive tab）期间不写位置、不滚隐藏容器；保留意图，回到可见时结算。
    if (!surfaceActiveRef.current) {
      followTailPendingRef.current = true
      return
    }
    const container = chatScrollRef.current
    if (container !== null) {
      // 审查 F1：浏览器将 scrollTop 夹取到 scrollHeight - clientHeight；
      // 写入后读回实际值作为期望，异步 scroll 事件才能识别为程序化滚底。
      container.scrollTop = container.scrollHeight
      programmaticScrollTopRef.current = container.scrollTop
    }
    restoringRef.current = false
    restoreExpectedScrollTopRef.current = null
    restoreAttemptRef.current = null
    userScrolledRef.current = false
    setAnchorUnavailable(false)
    // P1-3（02 §4 / types.ts:532）：服务端 position_unavailable 会关闭位置保存，
    // controller 拒绝新锚点——不伪装已恢复、不隐藏提示，只保留 UI 滚底。
    if (currentEditorSnapshot?.positionUnavailable === true) return
    const messageId = latestStableMessageId()
    if (messageId === null) {
      // 新消息尚未落稳定 ID：先置内存 pending，等 ID 回填后再落盘（不写临时 id）。
      followTailPendingRef.current = true
      return
    }
    followTailPendingRef.current = false
    onChatAnchorChange?.({ messageId, offsetPx: 0, followTail: true })
  }
  // P1-4：发送 Promise 结算必须读“最新”渲染的 turns/editor（发送时旧闭包会把
  // 已回填的稳定 ID 判成 pending，此后 signature 不再变化而永不落盘）。
  const settleFollowTailRef = useRef<() => void>(() => {})
  settleFollowTailRef.current = settleFollowTail

  // #1718 R21/R22：统一发送成功的一次性跟尾通知——仅面板可见时消费；只有
  // 宿主校验身份/项目/会话/代际/controller 仍匹配（返回 true）才滚底。
  useEffect(() => {
    if (!surfaceActive) return
    if (followTailNotice === null || followTailNotice === undefined) return
    const consume = onConsumeFollowTailNoticeRef.current
    if (consume === undefined) return
    if (consumedFollowTailSeqRef.current === followTailNotice.seq) return
    consumedFollowTailSeqRef.current = followTailNotice.seq
    if (consume(followTailNotice)) settleFollowTailRef.current()
  }, [followTailNotice, surfaceActive, viewGeneration])

  // P1-1：Coverage 提交独立于会话 editor——只校验工作区范围与本地草稿上限。
  const submitCoverage = (dispatchText: string): void => {
    // #358：能力门禁在提交点再次校验（与 coverageAllowed 同源，且用
    // 派发时刻冻结快照）——能力 false/缺失时不发 Coverage 创建请求。
    const snapshot = getSnapshot()
    const allowed =
      coverageEnabled &&
      mode === 'selected' &&
      snapshot.sourceIds.length > 0 &&
      snapshot.sourceIds.length <= COVERAGE_SOURCE_HARD_MAX &&
      snapshot.noteIds.length === 0
    if (!allowed) return
    const sentVersion = coverageDraftVersionRef.current
    setCoverageOutcome(null)
    void onSendCoverage(dispatchText, snapshot).then((outcome) => {
      setCoverageOutcome(outcome)
      // §9.6：只有“已受理”才可能清空；未派发（consent 取消）零副作用。
      if (outcome.status !== 'accepted') return
      if (!wired) {
        // 未接线保留旧行为（清本地单行输入）。
        setQuery('')
        return
      }
      // 发送成功后只清“同一版本且文本未变”的 Coverage 文本，绝不触碰会话草稿。
      if (
        coverageDraftVersionRef.current === sentVersion &&
        coverageDraft.text === dispatchText
      ) {
        coverageDraftVersionRef.current += 1
        setCoverageDraft({ text: '', version: coverageDraftVersionRef.current })
      }
    })
  }

  const submit = () => {
    if (generationBlocked) return
    // P1-1：Coverage 与 Chat 草稿完全隔离——coverage 路径只读/只写本地
    // coverage 文本与范围合法性，不读取会话 editor 草稿，也不被会话
    // editor 的 saving/blocked/conflict/readonly/legacy 门禁误禁用。
    if (scope === 'all_selected') {
      const dispatchText = wired ? coverageDraft.text.trim() : query.trim()
      if (!dispatchText) return
      if (wired && !coverageGate.allowed) return
      submitCoverage(dispatchText)
      return
    }
    // PR-4：接线后草稿真源在会话 editor；发送不 trim 覆盖正文（§5.4）。
    const rawText = wired ? editorSnapshot?.draftText ?? '' : query
    const trimmed = rawText.trim()
    if (!trimmed) return
    if (wired && !composerGate.allowed) return
    // RWV2-11（K8/K9）：派发时刻冻结快照——submit 单次读取，提交闸门与载荷
    // 共用同一快照（P2-①，避免渲染期/提交期两次取值）；selection 携带 mode，
    // turn 记录由 hook 推导，consent/幂等/最终请求全部同源（K11）。
    const snapshot = getSnapshot()
    // R2-H4：显式提交路径的 selection 携带完整快照（含 singleSourceId），
    // 否则派发链路 deriveScopeSnapshot 会丢限定字段。
    const selectionWithScope: ResearchChatSelection =
      wired && editorSnapshot !== null && editorSnapshot !== undefined
        ? selectionFromEditorSnapshot(editorSnapshot)
        : {
            mode: snapshot.mode,
            sourceIds: [...snapshot.sourceIds],
            noteIds: [...snapshot.noteIds],
            singleSourceId: snapshot.singleSourceId,
          }
    // PR-5b（§9.3/D1）：session 模式发送只走 controller.send——由 workspace
    // 负责 consent/模型快照/editor hold+flush/清稿派发（不再经 legacy send）。
    if (sessionWired && onSendSession !== undefined) {
      void onSendSession(rawText, selectionWithScope).then((sent) => {
        // P1-2（§5.7.1）：派发成功后阅读位置固定到最新（follow_tail=true）。
        // #1718 R21/R22：宿主提供跟尾通知消费时，不得按发送 Promise 直接结算
        // 滚动（迟到的旧发送成功会抢新会话）；改由宿主校验代际/身份/controller
        // 后经 followTailNotice 一次消费再滚底。旧调用（无该 prop）保持原行为。
        if (sent) {
          if (onConsumeFollowTailNoticeRef.current === undefined) {
            settleFollowTailRef.current()
          }
          // Issue #1013 §2.11：已受理才清除选段 chip（失败保留可重试）。
          onSelectionConsumed?.()
        }
      })
      return
    }
    // PR-4：接线后正文原样提交（不 trim 覆盖草稿），空值校验仍用 trimmed。
    void onSend(wired ? rawText : trimmed, selectionWithScope).then((sent) => {
      if (sent && !wired) {
        setQuery('')
        onQueryChange?.('')
      }
      // P1-2（§5.7.1）：派发成功后阅读位置固定到最新（follow_tail=true）。
      // #1718 R21/R22：宿主提供跟尾通知消费时，同样不得直接结算（见上）。
      if (sent && wired && onConsumeFollowTailNoticeRef.current === undefined) {
        settleFollowTailRef.current()
      }
    })
  }

  // PR-4：按当前几何测量一次消息锚点（§5.7.1；帧内单点读取，定时器/flush 复用）。
  const measureChatAnchorNow = (): WireChatAnchor | null => {
    const container = chatScrollRef.current
    if (container === null) return null
    const rect = container.getBoundingClientRect()
    // §5.7.1：live/恢复 user 轮没有稳定 message_id——几何仍参与测量，
    // 但只把最近的稳定消息写入 chat_anchor（临时 turn id 不持久化）。
    const messages = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-message-id], [data-local-message-id]',
      ),
    ).map((node) => {
      const nodeRect = node.getBoundingClientRect()
      return {
        messageId: node.dataset.messageId ?? '',
        stableMessageId: node.dataset.messageId ?? null,
        top: nodeRect.top,
        height: nodeRect.height,
      }
    })
    return measureChatAnchorCandidates({
      messages,
      container: {
        containerTop: rect.top,
        scrollTop: container.scrollTop,
        clientHeight: container.clientHeight,
        scrollHeight: container.scrollHeight,
      },
    })
  }

  // PR-4：锚点上报——滚动空闲 1000ms 计算一次（§5.7.1），恢复期间不写。
  const scheduleChatAnchor = (): void => {
    // N9：隐藏（keep-alive tab）时不计划保存——避免切走后仍写位置。
    if (!wired || !surfaceActiveRef.current || onChatAnchorChange === undefined) return
    if (restoringRef.current) {
      const container = chatScrollRef.current
      const expected = restoreExpectedScrollTopRef.current
      // 恢复窗口内 scrollTop 仍等于预期值＝程序化滚动，抑制上报。
      if (
        container === null ||
        expected === null ||
        Math.abs(container.scrollTop - expected) <= 1
      ) {
        return
      }
      // 抑制窗口内用户已滚动到别处：立即结束抑制并记录接管（不再回填旧锚点）。
      restoringRef.current = false
      restoreExpectedScrollTopRef.current = null
    }
    // #1718 R21/R22：本轮程序化 scrollTop 写入（跟尾/prepend 补偿）触发的
    // scroll 事件不是用户接管；位置不符（或已过期）一律按用户滚动处理。
    const scrollContainer = chatScrollRef.current
    const expectedProgrammaticTop = programmaticScrollTopRef.current
    const isProgrammaticScroll =
      scrollContainer !== null &&
      expectedProgrammaticTop !== null &&
      Math.abs(scrollContainer.scrollTop - expectedProgrammaticTop) <= 1
    programmaticScrollTopRef.current = null
    if (!isProgrammaticScroll) {
      // 非程序化滚动＝用户接管阅读位置；此后的 ID 回填不得再触发恢复。
      // #1718 R21/R22：用户接管同时丢弃未消费的跟尾意图与延迟结算的 pending。
      followTailPendingRef.current = false
      onUserScrollTakeoverRef.current?.()
      userScrolledRef.current = true
    }
    if (measureFrameRef.current !== null) window.clearTimeout(measureFrameRef.current)
    measureFrameRef.current = window.setTimeout(() => {
      measureFrameRef.current = null
      // N9：隐藏时不写位置，只缓存可见时的最近锚点，供隐藏瞬间 flush 使用。
      if (!surfaceActiveRef.current) return
      const anchor = measureChatAnchorNow()
      if (anchor !== null) latestAnchorRef.current = anchor
    }, 16)
    if (anchorTimerRef.current !== null) window.clearTimeout(anchorTimerRef.current)
    anchorTimerRef.current = window.setTimeout(() => {
      anchorTimerRef.current = null
      // N9：定时器触发时若已切 tab/隐藏，则丢弃本次位置写入。
      if (!surfaceActiveRef.current) return
      const anchor = measureChatAnchorNow()
      if (anchor !== null) {
        latestAnchorRef.current = anchor
        onChatAnchorChange?.(anchor)
      }
    }, 1000)
  }

  const flushPositionRef = useRef<() => void>(() => {})
  flushPositionRef.current = (): void => {
    // P1-1：<1000ms 内切走时定时器被取消——离开前先测量；隐藏/卸载时容器
    // 已不可度量（display:none / ref 置 null），退回 16ms 节流缓存的最近锚点，
    // 避免把 <1s 的滚动位置静默丢掉（F3）。
    const pendingTimer = anchorTimerRef.current
    const pendingFrame = measureFrameRef.current
    const hadPending = pendingTimer !== null || pendingFrame !== null
    if (pendingTimer !== null) {
      window.clearTimeout(pendingTimer)
      anchorTimerRef.current = null
    }
    if (pendingFrame !== null) {
      window.clearTimeout(pendingFrame)
      measureFrameRef.current = null
    }
    if (wired && hadPending && !restoringRef.current) {
      let anchor = measureChatAnchorNow()
      const cached = latestAnchorRef.current
      // 会话切换后旧缓存可能指向已不在当前消息列表里的 message_id：只有
      // 缓存目标仍存在于当前 DOM 才回退写入，避免把上一会话的锚点写进新会话。
      if (
        anchor === null &&
        cached !== null &&
        chatScrollRef.current?.querySelector(
          `[data-message-id="${cached.messageId}"]`,
        ) !== null
      ) {
        anchor = cached
      }
      if (anchor !== null) onChatAnchorChange?.(anchor)
    }
    onFlushPosition?.()
  }
  useEffect(() => {
    return () => {
      // F3：切 tab/隐藏或卸载前尽力 flush('position')（不阻塞 UI）。
      flushPositionRef.current()
    }
  }, [])
  // #1718 R21/R22：向宿主注册位置 flush；会话切换前由宿主同步调用，完成
  // 当前面板的测量/缓存结算与 controller.flush('position')。
  useEffect(() => {
    if (onRegisterPositionFlush === undefined) return
    return onRegisterPositionFlush(() => {
      flushPositionRef.current()
    })
  }, [onRegisterPositionFlush])

  const surfaceActivePrevRef = useRef(surfaceActive)
  useEffect(() => {
    // F3：可见 → 隐藏的瞬间 flush 一次，避免 <1000ms 的滚动位置丢失。
    if (surfaceActivePrevRef.current && !surfaceActive) flushPositionRef.current()
    // N9：隐藏期间成功/回填被延迟的 follow_tail 意图，回到可见时结算。
    if (!surfaceActivePrevRef.current && surfaceActive && followTailPendingRef.current) {
      settleFollowTailRef.current()
    }
    surfaceActivePrevRef.current = surfaceActive
  }, [surfaceActive])

  // PR-4：恢复消息锚点（§5.7.1）——只设 scrollTop，不动焦点、不写回锚点。
  const savedChatAnchor = wired ? currentEditorSnapshot?.chatAnchor ?? null : null
  // live 轮解析出稳定 message_id 后要重新尝试恢复（turns.length 不变但 ID 集变了）。
  const stableMessageIdSignature = turns
    .map(turn => turn.serverMessageId ?? '')
    .join('|')
  // P1-3（02_INTERFACE_FREEZE §4）：服务端净化锚点（position_unavailable）后
  // 关闭位置保存——不尝试恢复，也不再伪装“已恢复”；能力恢复后重置隐藏标记。
  useEffect(() => {
    if (!wired) return
    if (currentEditorSnapshot?.positionUnavailable === true) {
      restoringRef.current = false
      restoreExpectedScrollTopRef.current = null
      restoreAttemptRef.current = null
      setAnchorUnavailable(true)
      return
    }
    setPositionUnavailableDismissed(false)
  }, [wired, currentEditorSnapshot?.positionUnavailable])

  useEffect(() => {
    if (!wired || !surfaceActive || savedChatAnchor === null || currentEditorSnapshot?.positionUnavailable === true) {
      restoringRef.current = false
      if (!surfaceActive) return
      restoreAttemptRef.current = null
      userScrolledRef.current = false
      return
    }
    const container = chatScrollRef.current
    if (container === null) {
      restoringRef.current = false
      return
    }
    const attemptKey = `${savedChatAnchor.messageId}|${savedChatAnchor.offsetPx}|${savedChatAnchor.followTail}`
    const attempt = restoreAttemptRef.current
    if (attempt?.key === attemptKey) {
      // 已成功恢复，或用户已手动接管 → 不再重设 scrollTop。
      if (attempt.succeeded) return
      if (userScrolledRef.current) {
        // 用户已接管阅读位置：ID 回填不再重试，失败提示也不再成立。
        restoringRef.current = false
        restoreExpectedScrollTopRef.current = null
        setAnchorUnavailable(false)
        return
      }
    } else {
      restoreAttemptRef.current = { key: attemptKey, failed: false, succeeded: false }
      userScrolledRef.current = false
    }
    const target = Array.from(
      container.querySelectorAll<HTMLElement>('[data-message-id]'),
    ).find(node => node.dataset.messageId === savedChatAnchor.messageId) ?? null
    const rect = container.getBoundingClientRect()
    const targetRect = target?.getBoundingClientRect() ?? null
    restoringRef.current = true
    const result = restoreScrollTop({
      container: {
        containerTop: rect.top,
        scrollTop: container.scrollTop,
        clientHeight: container.clientHeight,
        scrollHeight: container.scrollHeight,
      },
      savedOffsetPx: savedChatAnchor.offsetPx,
      followTail: savedChatAnchor.followTail,
      currentTargetTop: targetRect !== null ? targetRect.top : null,
      targetHeightPx: targetRect !== null ? targetRect.height : undefined,
    })
    if (result.ok) container.scrollTop = result.scrollTop
    restoreExpectedScrollTopRef.current = container.scrollTop
    setAnchorUnavailable(!result.ok)
    if (result.ok) setPositionUnavailableDismissed(true)
    restoreAttemptRef.current = {
      key: attemptKey,
      failed: !result.ok,
      succeeded: result.ok,
    }
    // 程序化恢复期间忽略滚动上报；用 rAF 释放，确保浏览器补发的 scroll
    // 事件仍被抑制（不把刚恢复的位置当作新锚点写回）。
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        restoringRef.current = false
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      if (secondFrame !== 0) window.cancelAnimationFrame(secondFrame)
      // 取消恢复帧时必须释放抑制标记，否则后续用户滚动不再保存锚点。
      restoringRef.current = false
      restoreExpectedScrollTopRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在锚点/消息集变化时恢复
  }, [
    wired,
    surfaceActive,
    savedChatAnchor?.messageId,
    savedChatAnchor?.offsetPx,
    savedChatAnchor?.followTail,
    stableMessageIdSignature,
    viewGeneration,
  ])

  // F4：范围条稳定禁用原因（只读/受阻/冲突/不可读）——不能用 null 静默禁用。
  // legacy（base_scope=null）保持可交互：§7.2 要求用户显式重选才能修复。
  const scopeBarDisabledReason: string | null = (() => {
    if (editorSnapshot === null || editorSnapshot === undefined) return t('research.loading')
    if (editorSnapshot.readOnly || editorSnapshot.phase === 'readonly') {
      return t('research.workbench.adminWriteDenied')
    }
    if (editorSnapshot.blocked || editorSnapshot.phase === 'blocked') {
      return t('research.editor.blocked')
    }
    if (editorSnapshot.conflict !== null || editorSnapshot.phase === 'conflict') {
      return t('research.errors.revisionChanged')
    }
    if (editorSnapshot.invalidated || editorSnapshot.unreadable) {
      return t('research.errors.internal')
    }
    if (!editorSnapshot.transportAvailable) return t('research.errors.internal')
    return null
  })()

  // P1-1：Coverage 草稿的合成快照——只承载文本投影，保存/门禁状态与
  // 会话 editor 隔离（composer 以 localDraft 模式渲染）。
  // P2-6：Coverage 输入始终由本地 coverageDraft 直接受控——快照不依赖会话
  // editor 是否存在（尚无全局会话时 coverage 仍可输入/发送）。
  const coverageEditorSnapshot: EditorSnapshot = {
          ...(editorSnapshot ?? EMPTY_COVERAGE_EDITOR_SNAPSHOT),
          phase: 'ready',
          loading: false,
          draftText: coverageDraft.text,
          dirty: false,
          saving: false,
          readOnly: false,
          blocked: false,
          unreadable: false,
          invalidated: false,
          conflict: null,
          saveFailure: null,
          oversize: false,
          positionUnavailable: false,
  }

  // P1-2/P1-4：发送时还没有稳定 message_id → pending；ID 回填（signature 变化）
  // 或重新可见时统一走最新闭包结算（隐藏期间只保留意图）。
  useEffect(() => {
    if (!wired || !followTailPendingRef.current) return
    settleFollowTailRef.current()
  }, [wired, surfaceActive, stableMessageIdSignature, currentEditorSnapshot?.positionUnavailable])

  // #1234（R-14）：提交状态卡唯一节点——按 `submissionStatusPlacement` 决定
  // 渲染在消息区上方（pinned，旧壳默认）或消息滚动内容内（scrolled，目标壳）。
  const submissionStatusNode =
    sessionWired && submissionView !== null ? (
      <ResearchSubmissionStatus
        submissionView={submissionView}
        currentDraft={editorSnapshot?.draftText ?? null}
        contextReport={submissionStatusContextReport}
        scopeSnapshot={
          frozenScopeSnapshot(liveTurn?.scopeSnapshot) ?? submissionLookup?.scopeSnapshot ?? null
        }
        contextLevel={liveTurn?.contextLevel ?? submissionLookup?.contextLevel ?? null}
        visibility={sessionVisibility.visibility ?? undefined}
        onLookup={() => {
          void sessionConversation?.lookupSubmission(submissionLookup?.token)
          void refreshMarkerLookups?.(editorSnapshot?.draftToken ?? null)
        }}
        onRestore={(text) => {
          editorHandle?.setDraftText(text)
          void sessionConversation?.lookupSubmission(submissionLookup?.token)
        }}
        onCopy={(text) => {
          if (typeof navigator !== 'undefined' && navigator.clipboard) {
            void navigator.clipboard.writeText(text)
          }
        }}
        onAdjustScope={onAdjustScope}
        onNewSession={onNewSession}
        onRetryManually={
          onRetrySubmission !== undefined &&
          liveTurn !== null &&
          (liveTurn.state === 'terminal' || liveTurn.state === 'unknown')
            ? () => {
                void onRetrySubmission()
              }
            : undefined
        }
      />
    ) : null

  return (
    <div
      ref={panelRootRef}
      className="flex h-full min-h-0 flex-col"
      data-target-compact={targetCompact ? 'true' : undefined}
      onFocusCapture={handlePanelFocusCapture}
      onBlurCapture={handlePanelBlurCapture}
    >
      {showSessionHeader && sessionWired && (
        <div
          ref={sessionHeaderRef}
          tabIndex={-1}
          className="shrink-0 border-b px-3 py-2 focus:outline-none"
          data-testid="chat-session-header"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {restrictedSession ? (
              <span
                className="text-sm font-medium"
                data-testid="chat-session-restricted"
              >
                {t('research.session.visibility.restricted')}
                {sessionShortId !== null && (
                  <span className="ml-1 text-xs text-muted-foreground">
                    {t('research.session.shortId', { id: sessionShortId })}
                  </span>
                )}
              </span>
            ) : sessionHeaderTitle === null ? (
              <span
                className="text-sm text-muted-foreground"
                data-testid={
                  sessionVisibility.visibility === null
                    ? 'chat-session-title-unknown'
                    : 'chat-session-title-loading'
                }
              >
                {sessionVisibility.visibility === null
                  ? t('research.session.visibility.unknownBadge')
                  : t('research.loading')}
              </span>
            ) : (
              <span
                className="min-w-0 truncate text-sm font-medium"
                title={sessionHeaderTitle}
                data-testid="chat-session-title"
              >
                {sessionHeaderTitle}
              </span>
            )}
            {legacySession && (
              <Badge variant="outline" data-testid="chat-session-legacy-badge">
                {t('research.session.visibility.legacyBadge')}
              </Badge>
            )}
            {sessionVisibility.visibility === null && (
              <Badge variant="outline" data-testid="chat-session-visibility-unknown">
                {t('research.session.visibility.unknownBadge')}
              </Badge>
            )}
            {markerWriteFailed && (
              <span
                className="text-xs font-medium text-amber-600"
                data-testid="chat-marker-write-failed"
              >
                {t('research.submission.markerWriteFailed')}
              </span>
            )}
          </div>
        </div>
      )}
      {submissionStatusPlacement === 'pinned' && submissionStatusNode !== null && (
        <div className="shrink-0 border-b px-3 py-2" data-testid="chat-submission-status-band">
          {submissionStatusNode}
        </div>
      )}
      {showSessionScopeBar && wired && !noActiveSession && (
        <div className="shrink-0 border-b px-3 py-2">
          <ResearchSessionScopeBar
            editorSnapshot={editorSnapshot ?? null}
            sources={scopeSources ?? []}
            notes={scopeNotes ?? []}
            disabledReason={scopeBarDisabledReason}
            onChangeScope={onChangeScope ?? (() => {})}
          />
        </div>
      )}
      <div
        ref={chatScrollRef}
        className={
          targetCompact
            ? 'min-h-0 flex-1 space-y-3 overflow-y-auto p-3 pb-4'
            : 'min-h-0 flex-1 space-y-4 overflow-y-auto p-4'
        }
        onScroll={scheduleChatAnchor}
        data-testid="chat-messages"
      >
        {contentSlot}
        {wired &&
          (anchorUnavailable ||
            (positionUnavailableDismissed !== true &&
              currentEditorSnapshot?.positionUnavailable === true)) && (
          <p
            className="text-xs font-medium text-amber-600"
            role="status"
            data-testid="chat-position-unavailable"
          >
            {t('research.editor.positionUnavailable')}
          </p>
        )}
        {returnTargetUnavailable && (
          <p
            className="text-xs font-medium text-amber-600"
            role="status"
            data-testid="chat-return-target-unavailable"
          >
            {t('research.source.returnUnavailable')}
          </p>
        )}
        {hasEarlierMessages && (
          <div className="flex justify-center pb-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleLoadEarlier}
              disabled={loadingEarlier}
              data-testid="chat-load-earlier"
            >
              {loadingEarlier
                ? t('research.pagination.loadingMore')
                : t('research.pagination.loadMore')}
            </Button>
          </div>
        )}
        {turns.length === 0 && (
          <p className="text-sm text-muted-foreground">{t('research.chatEmpty')}</p>
        )}
        {backgroundNotice && (
          <p
            className="text-xs font-medium text-amber-600"
            data-testid="chat-restore-notice"
          >
            {backgroundNotice.kind === 'running'
              ? t('research.chatRestoreRunning')
              : t('research.chatRestoreFailed')}
            {backgroundNotice.kind === 'failed' && backgroundNotice.failureCode
              ? ` · ${backgroundNotice.failureCode}`
              : ''}
          </p>
        )}
        {/* #1502 P6：面板状态区的会话级执行事实（整段 task 汇总）。
            无记录时如实显示「未知（未记录）」，不以 0 或「已完成」填充。 */}
        {renderedTurns.length > 0 && (
          <ExecutionFacts
            execution={sessionExecution}
            scope="task"
            testId="chat-execution-summary"
            className="text-xs text-muted-foreground"
          />
        )}
        {renderedTurns.map((turn) =>
          turn.role === 'user' ? (
            <div
              key={turn.id}
              className="flex flex-col items-end gap-1"
              data-message-id={turn.serverMessageId ?? undefined}
              data-local-message-id={
                turn.serverMessageId === null ? turn.id : undefined
              }
            >
              <div className="max-w-[80%] rounded-lg bg-primary/10 px-3 py-2 text-sm">
                {turn.content}
              </div>
              {turn.selectionContextInvalid === true ? (
                <span
                  className="text-xs text-amber-700"
                  role="status"
                  data-testid="message-selection-unavailable"
                >
                  {t('research.selection.unavailable')}
                </span>
              ) : turn.selectionContext !== undefined && turn.selectionContext !== null ? (
                <SelectionContextChip
                  selection={turn.selectionContext}
                  onClick={onSelectionJump}
                />
              ) : null}
              {/* RWV2-11：会话内 turn 显示派发 Scope 徽标。PR5（T9/D-01）：
                  刷新恢复的历史 turn 无法证明当时的范围 → 显式标注"范围
                  不可用"，**绝不**回填当前选择冒充历史范围。 */}
              {turn.scopeSnapshot !== null ? (
                <span
                  className="text-xs text-muted-foreground"
                  data-testid="chat-turn-scope-badge"
                >
                  {t('research.chatScopeBadge', {
                    scope: formatScopeLabel(turn.scopeSnapshot, t),
                  })}
                </span>
              ) : (
                <span
                  className="text-xs text-muted-foreground"
                  data-testid="chat-turn-scope-unavailable"
                >
                  {t('research.scopeDetails.turnScopeUnavailable')}
                </span>
              )}
              {/* #1502 P6：用户消息附近的执行事实（本轮是否真的发送给模型）。 */}
              <ExecutionFacts
                execution={turn.contextExecution}
                scope="current"
                testId="chat-turn-execution"
              />
            </div>
          ) : turn.recordVisibility === 'restricted' ? (
            <div
              key={turn.id}
              className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground"
              data-testid="chat-restricted-message"
              data-message-id={turn.serverMessageId ?? undefined}
            >
              {t('research.session.visibility.restricted')}
              {turn.serverMessageId !== null && (
                <span className="ml-1 font-mono">
                  {turn.serverMessageId.slice(0, 12)}
                </span>
              )}
            </div>
          ) : (
            <div key={turn.id} className="space-y-2" data-message-id={turn.serverMessageId ?? undefined}>
              {turn.coverageJobId !== null ? (
                <CoverageJobDetails
                  job={coverageJobs?.find((j) => j.job_id === turn.coverageJobId)}
                  onRetry={onCoverageRetry}
                  onCitationJump={onCitationJump}
                  // #1502 P8：Job 详情的执行事实（send/usage/stage）也在该卡
                  // 呈现；缺段仍按「未记录」显示，不伪造已发送。
                  executionFactsSlot={
                    <ExecutionFacts
                      execution={
                        coverageJobs?.find((j) => j.job_id === turn.coverageJobId)
                          ?.context_execution
                      }
                      scope="current"
                      testId="coverage-chat-execution"
                    />
                  }
                />
              ) : (
                <>
                  {turn.thinking && (
                    <details className="rounded-lg border px-3 py-2">
                      <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                        {t('research.chatThinking')}
                      </summary>
                      {/* COV-09：raw Thinking 防御性丢弃——只展示固定进度摘要，
                          不渲染后端 thinking 内容（§12.3） */}
                      <div className="mt-2 text-sm text-muted-foreground">
                        {t('research.chatThinkingNotice')}
                      </div>
                    </details>
                  )}
                  {/* #292 P0：error 且空正文不渲染「暂无答案」——错误内容由
                      下方错误卡片呈现，避免占位与错误框同屏误导 */}
                  {(turn.content || turn.status !== 'error') && (
                    <div className="rounded-lg border px-3 py-2 text-sm">
                      {turn.content ? (
                        <MarkdownRenderer>{turn.content}</MarkdownRenderer>
                      ) : (
                        <span className="text-muted-foreground">{t('research.chatNoAnswer')}</span>
                      )}
                    </div>
                  )}

                  {/* #1731 F3 残余：仅当服务端/本地确实有 contextReport 对象时才渲染
                      inline 上下文说明；缺失/null（如 409 拒绝轮、无报告的失败轮）
                      不得渲染成全 Unknown 占位伪报告。 */}
                  {turn.contextReport != null ? (
                    <ResearchContextReport
                      report={turn.contextReport as ResearchContextReportProjection}
                      scopeSnapshot={turn.scopeSnapshot ?? null}
                      contextLevel={turn.contextLevel ?? null}
                      onAdjustScope={onAdjustScope}
                      onNewSession={onNewSession}
                    />
                  ) : null}

                  {(turn.usage || turn.resolvedMode || turn.workPurposeSource != null) && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {turn.resolvedMode && <Badge variant="outline">{turn.resolvedMode}</Badge>}
                      {turn.usage && (
                        <span>
                          {t('research.chatUsage')}: {turn.usage.input_tokens} in
                          {turn.usage.thinking_tokens ? ` / ${turn.usage.thinking_tokens} think` : ''}
                          {' / '}
                          {turn.usage.output_tokens} out
                        </span>
                      )}
                      <PurposeFootnote
                        turn={turn}
                        onChange={
                          onRequestPurposeChange === undefined
                            ? undefined
                            : () => onRequestPurposeChange(queryForTurn(turn))
                        }
                      />
                    </div>
                  )}

                  <ResearchCitationList
                    citations={turn.citations}
                    onCitationClick={
                      onCitationReturn === undefined
                        ? undefined
                        : (citation) => onCitationReturn(citation, turn.serverMessageId)
                    }
                  />

                  {/* RWV2-23：已完成 Chat 答案的结果动作（Save/Copy）。
                      - generationId 已解析（恢复行或 live 完成即绑定）→ 直存；
                      - live 轮未解析 → 点击 Save 时经 resolveChatOrigin 惰性
                        解析（成功前 pending，失败给不可用文案）；
                      - 恢复行但 message_id 非 gen 形态 → 禁存 + 原因文案，
                        不猜测、不向后端发必然 404 的请求。 */}
                  {turn.status === 'done' &&
                    turn.content !== '' &&
                    turn.coverageJobId === null && (
                      <ResultActions
                        originKind="chat"
                        originId={turn.generationId}
                        resolveOriginId={
                          turn.generationId === null && turn.serverMessageId === null
                            ? () => (resolveChatOrigin
                                ? resolveChatOrigin(turn.id).then(
                                    (origin) => origin?.generationId ?? null,
                                  )
                                : Promise.resolve(null))
                            : undefined
                        }
                        excerptSource={
                          turn.serverMessageId !== null
                            ? {
                                sourceKind: 'chat_message',
                                sourceId: turn.serverMessageId,
                              }
                            : null
                        }
                        showSave={
                          turn.generationId !== null ||
                          turn.serverMessageId !== null
                        }
                        saveDisabledReasonKey={
                          turn.generationId === null && turn.serverMessageId !== null
                            ? 'research.resultActions.chatSaveUnavailable'
                            : null
                        }
                        content={turn.content}
                        citations={turn.citations}
                        onViewInsight={onViewInsight}
                        onViewNote={onViewNote}
                      />
                    )}
                </>
              )}

              {turn.status === 'reconnecting' && (
                <p className="text-xs font-medium text-amber-600" data-testid="chat-reconnecting">
                  {t('research.chatReconnecting', { count: turn.reconnectCount })}
                </p>
              )}

              {turn.status === 'error' && turn.coverageJobId === null && (
                <div
                  className="space-y-1 rounded-lg border border-destructive/50 px-3 py-2 text-xs"
                  data-testid="chat-error"
                  role="alert"
                >
                  {/* #292 P0：稳定码展示本地化用户文案（集中映射，RWV2-42）；
                      未知码回落通用文案；errorMessage 仅作诊断行，不作主要提示 */}
                  <p className="font-medium text-destructive">
                    {t(userErrorMessageKey(turn.errorCode))}
                  </p>
                  {turn.errorMessage && (
                    <p className="text-muted-foreground">{turn.errorMessage}</p>
                  )}
                  <div className="flex items-center gap-2">
                    {/* RWV2-11（K12）：重试必须复用原 turn 的冻结快照——派发后
                        修改 Scope 不得影响重试；null（恢复轮）不渲染重试按钮，
                        永不静默以空数组=全项目派发（P1-①）。 */}
                    {turn.errorCode &&
                      // #109（round-3 N1）：错误卡 Retry 也是重新生成入口——
                      // 模型禁用/冻结时不渲染（点击会经 onSend→runGuarded 静默
                      // no-op；隐藏与其它 retry 入口一致）。
                      !generationBlocked &&
                      (RETRYABLE_SSE_ERROR_CODES.includes(turn.errorCode) ||
                        // PR-13：明确未受理（idle+code）轮只在 wire 动作为
                        // retry_same_key/reconcile_then_retry 时允许 Retry；
                        // show_unavailable（如 c05_entry_not_ready）不提供。
                      allowsRetryAction(turn.errorCode)) &&
                      turn.scopeSnapshot !== null &&
                      (canRetryTurn === undefined || canRetryTurn(turn)) && (
                        <>
                          <Badge variant="secondary">{t('research.chatRetryable')}</Badge>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              const userTurn = turns[turns.indexOf(turn) - 1]
                              const retryText =
                                turn.submittedQuery ?? userTurn?.content ?? ''
                              if (onRetryTurn !== undefined) {
                                void onRetryTurn(turn, retryText)
                              } else {
                                void onSend(retryText, {
                                  mode: turn.scopeSnapshot!.mode,
                                  sourceIds: [...turn.scopeSnapshot!.sourceIds],
                                  noteIds: [...turn.scopeSnapshot!.noteIds],
                                })
                              }
                            }}
                          >
                            {t('research.chatRetry')}
                          </Button>
                        </>
                      )}
                  </div>
                  {/* #1106/D6：空 selected 的 422 不静默换目的——显式提供
                      「改为探索讨论并重发」纠正动作（真实 purpose=explicit，
                      同一 query 的新请求；旧回答不重写）。 */}
                  {turn.errorCode !== null &&
                    CONVERSATION_RECOVERY_ERROR_CODES.has(turn.errorCode) &&
                    (onAdjustScope !== undefined || onNewSession !== undefined) && (
                      <div
                        className="space-y-1 rounded border px-2 py-1.5"
                        data-testid="chat-error-recovery"
                      >
                        {turn.errorCode === 'persistent_job_required' && (
                          <p className="text-muted-foreground">
                            {t('research.errors.persistentJobHint')}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          {onAdjustScope !== undefined && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={onAdjustScope}
                              data-testid="chat-error-adjust-scope"
                            >
                              {t('research.capacity.action.adjustScope')}
                            </Button>
                          )}
                          {onNewSession !== undefined && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={onNewSession}
                              data-testid="chat-error-new-session"
                            >
                              {t('research.capacity.action.newSession')}
                            </Button>
                          )}
                        </div>
                      </div>
                    )}
                  {turn.errorCode === 'scope_selected_empty' &&
                    onRetryWithPurpose !== undefined && (
                      <div
                        className="space-y-1 rounded border px-2 py-1.5"
                        data-testid="chat-scope-purpose-recovery"
                      >
                        <p className="text-muted-foreground">
                          {t('research.target.composer.purpose.scopeEmptyHint')}
                        </p>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            const query = queryForTurn(turn)
                            if (query.trim() === '') return
                            void onRetryWithPurpose(query)
                          }}
                          data-testid="chat-scope-purpose-retry"
                        >
                          {t('research.target.composer.purpose.scopeEmptyAction')}
                        </Button>
                      </div>
                    )}
                </div>
              )}
              <NoteContextHandoffCard
                handoff={turn.noteContext ?? null}
                turnStatus={turn.status}
                errorCode={turn.errorCode}
                isCurrentTurn={
                  liveTurn !== null && liveTurn.identity.turnId === turn.id
                }
                editor={editorSnapshot ?? null}
                currentModelId={confirmedModelId}
                modelLabel={noteContextModelLabel}
                enabled={noteContextEnabled}
                transportAvailable={sessionConversation !== null}
                language={language}
                onChooseScope={(scope) => {
                  void sessionConversation?.exchangeNoteContext({ scope })
                }}
                onOpenJob={(jobId, trigger) => {
                  onOpenNoteContextJob?.(jobId, trigger)
                }}
                onResubmit={() => {
                  onNoteContextResubmit?.(turn)
                }}
              />
            </div>
          ),
        )}
        {/* PR-5b（§6.9）：失败/排队/运行中 Generation 卡（completed 已交付
            不出卡；失败卡必须携带失败码与可选容量报告）。 */}
        {sessionWired &&
          sessionCards !== undefined &&
          sessionCards
            .filter((card) => card.status !== 'completed')
            .map((card) => {
              const sameGenerationLookup =
                submissionLookup !== null &&
                submissionLookup !== undefined &&
                submissionLookup.generationId !== null &&
                submissionLookup.generationId === card.generation_id
                  ? submissionLookup
                  : null
              return (
                <div
                  key={`${card.generation_id}:${card.job_id ?? ''}`}
                  className="rounded-lg border px-3 py-2 text-xs"
                  data-testid="chat-generation-card"
                  data-status={card.status}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{card.status}</Badge>
                    <code className="font-mono">{card.generation_id}</code>
                    {card.failure_code !== null && card.failure_code !== undefined && (
                      <span className="text-destructive" data-testid="chat-generation-failure-code">
                        {t(userErrorMessageKey(card.failure_code))}
                      </span>
                    )}
                  </div>
                  {card.status === 'failed' && (
                    <div className="mt-2 space-y-2">
                      {card.failure_code !== null && card.failure_code !== undefined && (
                        <code
                          data-testid="chat-generation-raw-code"
                          className="block text-[11px] text-muted-foreground"
                        >
                          {card.failure_code}
                        </code>
                      )}
                      {(() => {
                        const cardCode = card.failure_code ?? ''
                        const needsRecovery =
                          CONVERSATION_RECOVERY_ERROR_CODES.has(cardCode)
                        if (!needsRecovery || (onAdjustScope === undefined && onNewSession === undefined)) {
                          return null
                        }
                        return (
                          <div
                            className="flex flex-wrap items-center gap-2"
                            data-testid="chat-generation-recovery"
                          >
                            {onAdjustScope !== undefined && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={onAdjustScope}
                                data-testid="chat-generation-adjust-scope"
                              >
                                {t('research.capacity.action.adjustScope')}
                              </Button>
                            )}
                            {onNewSession !== undefined && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={onNewSession}
                                data-testid="chat-generation-new-session"
                              >
                                {t('research.capacity.action.newSession')}
                              </Button>
                            )}
                          </div>
                        )
                      })()}
                      {(() => {
                        const cardReport = card.context_report as
                          | ResearchContextReportProjection
                          | null
                          | undefined
                        const report =
                          cardReport !== null && cardReport !== undefined
                            ? cardReport
                            : (sameGenerationLookup?.contextReport ?? null)
                        // #1731 F1/F3：context_report 为 null 时不渲染全 Unknown 伪报告。
                        if (report === null) return null
                        const cardContextLevel =
                          (card.context_level as ResearchContextLevel | null | undefined)
                          ?? null
                        return (
                          <ResearchContextReport
                            report={report}
                            scopeSnapshot={sameGenerationLookup?.scopeSnapshot ?? null}
                            contextLevel={sameGenerationLookup?.contextLevel ?? cardContextLevel}
                            variant="failed-card"
                            defaultOpen
                            onNewSession={onNewSession}
                          />
                        )
                      })()}
                    </div>
                  )}
                </div>
              )
            })}
        {isStreaming && streamingExecutionView.send !== 'not_sent' && (
          <p className="text-xs text-muted-foreground" data-testid="chat-streaming">
            {t('research.chatStreaming')}
          </p>
        )}
        {submissionStatusPlacement === 'scrolled' && submissionStatusNode !== null && (
          <div className="pt-1" data-testid="chat-submission-status-band">
            {submissionStatusNode}
          </div>
        )}
      </div>

      {/* #109（round-3 F-5）：wired 路径的同一 blockedHint 已由 composer 门禁行
          渲染（防双呈现）；legacy/未接线路径无 composer 门禁，保留面板级提示。 */}
      {!wired && generationBlocked && blockedHint && (
        <p
          className="border-t px-3 pt-2 text-xs text-muted-foreground"
          data-testid="chat-model-blocked-hint"
        >
          {blockedHint}
        </p>
      )}

      {coverageOutcome !== null && coverageOutcome.status === 'accepted' && (
        <p
          className={
            coverageOutcome.registration === 'failed'
              ? 'border-t px-3 pt-2 text-xs font-medium text-amber-600'
              : 'border-t px-3 pt-2 text-xs text-muted-foreground'
          }
          data-testid={
            coverageOutcome.registration === 'failed'
              ? 'coverage-registration-pending'
              : 'coverage-accepted'
          }
          role="status"
        >
          {coverageOutcome.registration === 'failed'
            ? t('research.coverage.registrationPending')
            : t('research.coverage.accepted')}
          {' · '}
          <code>{coverageOutcome.jobId}</code>
        </p>
      )}
      {coverageOutcome !== null && coverageOutcome.status === 'failed' && (
        <p
          className="border-t px-3 pt-2 text-xs text-destructive"
          data-testid="coverage-submit-error"
          role="alert"
        >
          {t(userErrorMessageKey(coverageOutcome.errorCode))}
          {coverageOutcome.errorMessage && (
            <span className="text-muted-foreground"> · {coverageOutcome.errorMessage}</span>
          )}
        </p>
      )}
      {!hideComposer && (
      <div className="space-y-2 border-t p-3">
        {showCoverageScopeSelector && (
        <CoverageScopeSelector
          value={scope}
          onChange={setScope}
          scopeMode={mode}
          capabilityEnabled={coverageEnabled}
          selectedSourceCount={dispatchSnapshot.sourceIds.length}
          selectedNoteCount={dispatchSnapshot.noteIds.length}
        />
        )}
        {wired ? (
          scope === 'all_selected' ? (
            <ResearchDraftComposer
              editorSnapshot={coverageEditorSnapshot}
              conversationSnapshot={coverageConversation}
              gate={coverageGate}
              gateReasonText={composerGateReasonText}
              onDraftChange={(text) => {
                // Coverage 独立草稿：只更新本地状态与版本，不触发会话保存。
                coverageDraftVersionRef.current += 1
                setCoverageDraft({ text, version: coverageDraftVersionRef.current })
              }}
              onSend={submit}
              onRetrySave={() => {}}
              localDraftMode
            />
          ) : noActiveSession ? (
            // O-3：没有活动会话是正常空态，不是加载失败——按 §4.3 不渲染
            // 可持久化输入，也不显示任何故障文案。
            //
            // 这里**不放创建按钮**：Header 的会话切换器（`New session`）
            // 已经是 DESIGN §4.3 的唯一创建入口，且自带 single-flight、
            // capability 门禁、creating/aria-busy 与 unauthorized 隐藏。
            // 面板内再放一个按钮会产生第二套创建状态（门禁不同步、创建
            // 成功后按钮卸载导致焦点落 body），故此处只指路。
            <div
              className="rounded-md border border-dashed p-3"
              data-testid="chat-no-session"
            >
              <p className="text-sm font-medium text-muted-foreground">
                {t('research.session.newConversation')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('chat.createToStart')}
              </p>
            </div>
          ) : (
            <ResearchDraftComposer
              editorSnapshot={editorSnapshot ?? null}
              conversationSnapshot={wiredConversation}
              gate={composerGate}
              gateReasonText={composerGateReasonText}
              onDraftChange={(text) => {
                // PR-10：用户在会话里输入＝当前 token 与“加载时的持久草稿”无关，
                // 不得触发冷启动查回（否则会产出 not_observed 的 external turn
                // 并阻断随后首次真实发送）。
                markDraftUserAuthored(text)
                ;(onDraftChange ?? (() => {}))(text)
              }}
              onSend={submit}
              onRetrySave={onRetrySave ?? (() => {})}
              selectionChip={selectionChip}
              onRestoreDraft={
                onRestoreDraft === undefined
                  ? undefined
                  : (writerId) => {
                      // PR-10：恢复他人草稿同样产出“从未提交过的新 token”，归入
                      // 用户/宿主写入，不得触发冷启动查回（否则同样会生成
                      // not_observed external turn 并阻断首次真实发送）。
                      // 恢复文本只有 editor 知道（候选记录不含文本）：记下当前
                      // token，等观察到 token 变化后把恢复出的文本登记为用户写入。
                      restoreSuppressRef.current = {
                        fromToken: editorSnapshot?.draftToken ?? '',
                      }
                      onRestoreDraft(writerId)
                    }
              }
              focusRequestToken={composerFocusToken}
            />
          )
        ) : (
          <div className="flex gap-2">
            <Input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                onQueryChange?.(event.target.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') submit()
              }}
              disabled={generationBlocked}
              placeholder={t('research.chatPlaceholder')}
              data-testid="chat-input"
            />
            <Button
              onClick={submit}
              disabled={!query.trim() || isStreaming || generationBlocked || (scope === 'all_selected' && !coverageAllowed)}
              data-testid="chat-send"
            >
              {t('research.chatSend')}
            </Button>
          </div>
        )}
      </div>
      )}
    </div>
  )
}


/**
 * Issue #1013（D1-E-2）§2.11：user turn 选段 chip。
 *
 * - `visible`：显示来源身份摘要（page / 1-based 位置 / quote 摘要），可点击
 *   跳回来源详情高亮；
 * - `position_unavailable`：显示「选段位置已失效」并允许重选（点击不跳）；
 * - `restricted`：显示「摘录不可访问」且禁用跳转（不泄露摘录）。
 */
export function SelectionContextChip({
  selection,
  onClick,
}: {
  selection: WireSelectionProjection
  onClick?: (selection: WireSelectionProjection) => void
}) {
  const { t } = useTranslation()
  const restricted = selection.visibility === 'restricted'
  const positionUnavailable = selection.visibility === 'position_unavailable'
  const range = selectionDisplayRange(selection)
  const quote = selection.quote ?? ''
  const summary = quote.length > 40 ? `${quote.slice(0, 40)}…` : quote
  const label = restricted
    ? t('research.selection.restricted')
    : positionUnavailable
      ? t('research.selection.positionUnavailable')
      : t('research.selection.chip', {
          // 复审 F03：模板带 `{{source}}`；消息投影没有来源展示名，使用稳定
          // 的 source_id（绝不让占位符原样出现在用户界面）。
          source: selection.sourceId,
          page: selection.pageIdx === null ? '-' : selection.pageIdx + 1,
          start: range.start,
          end: range.end,
          quote: summary,
        })
  const disabled = restricted || positionUnavailable || onClick === undefined
  return (
    <button
      type="button"
      className="max-w-[80%] truncate rounded-full border px-2 py-0.5 text-left text-xs text-muted-foreground disabled:opacity-70"
      data-testid="message-selection-chip"
      data-selection-visibility={selection.visibility}
      title={label}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onClick?.(selection)
      }}
    >
      {label}
    </button>
  )
}
