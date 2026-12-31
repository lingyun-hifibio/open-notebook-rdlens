'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useToast } from '@/lib/hooks/use-toast'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import {
  useResearchSessionRuntimeOptional,
  useSessionSnapshot,
} from '@/lib/hooks/research-session-runtime'
import { useResearchSessions, type UseResearchSessionsResult } from '@/lib/hooks/use-research-sessions'
import { useResearchEditor, type UseResearchEditorResult } from '@/lib/hooks/use-research-editor'
import {
  useResearchChat,
  deriveScopeSnapshot,
  type ResearchChatSelection,
  type ResearchChatTurn,
} from '@/lib/hooks/use-research-chat'
import {
  getChatPreflight,
  newIdempotencyKey,
  type ChatPreflightResult,
  type ChatPreflightRequestBody,
} from '@/lib/research/api'
import {
  clearAutoReadingOutcome,
  readAutoReadingOutcome,
  registerAutoReadingSubmission,
  retainAutoReadingLookup,
  setSourceCostView,
  subscribeAutoReadingOutcomes,
  type AutoReadingMeta,
  type PreflightAction,
  type PreflightDiagnostic,
  type PreflightStatus,
  type ReadingPlanMissing,
} from '@/lib/research/chat-preflight'
import { buildSourceScope } from '@/lib/research/c05-request'
import type {
  CapacityRecoveryDescription,
  CapacityRecoverySourceRow,
} from './CapacityRecoveryDialog'
import type { CapacityRecoveryActionModelOption } from './CapacityRecoveryActions'
import { useResearchC05 } from '@/lib/hooks/use-research-c05'
import {
  researchModelBlockedHint,
  useResearchGlobalModel,
} from '@/lib/hooks/use-research-global-model'
import { useResearchSources, useResearchNotes } from '@/lib/hooks/use-research'
import { useTranslation } from '@/lib/hooks/use-translation'
import { readDisplayPointer, readPointer } from '@/lib/research/session-cache'
import { researchSourceTitle } from '@/lib/research/format'
import {
  formatScopeLabel,
  useResearchScope,
  type ResearchScopeSnapshot,
  type ResearchScopeMode,
} from '@/lib/research/scope'
import { buildSubmissionKey } from '@/lib/research/session-idempotency'
import {
  modelEntryContextLevels,
  normalizeChatContextLevel,
} from '@/lib/research/context-capabilities'
import type { ConversationController } from '@/lib/research/session-runtime'
import type { EditorController } from '@/lib/research/editor-machine'
import {
  sessionKey,
  type ResearchSessionRef,
  type WireChatAnchor,
} from '@/lib/research/session-contract'
import type {
  EditorSnapshot,
  ResearchContextLevel,
  ResearchPendingSelection,
  ResearchWorkPurpose,
  ScopeEdit,
} from '@/lib/research/types'
import type { ResearchSource } from '@/lib/types/research'

/**
 * 目标工作台对话接线（W1 #1104；UI 规格 v1 §5.4/§5.5，DESIGN §9.6）。
 *
 * 复用既有能力、不新建协议：
 * - 会话（UI-16）：`useResearchSessions` + runtime 的 active/display 指针；
 *   刷新恢复读 display 指针（与旧壳 `page.tsx` 同一路径与依赖）；
 * - 草稿（UI-10）：`useResearchEditor`（会话级 editor，保存/冲突/按需回填）；
 * - 范围（BEH-01/D-UI-06）：UI 唯一权威是 `ResearchScopeProvider`；左栏任何
 *   范围变更都会通过 `editor.setScope` 同步进会话 editor（镜像旧壳
 *   `ResearchWorkspace.tsx` 的 `onChangeScope` 接线），派发时两者必须一致，
 *   不再出现"UI 改了范围、editor 没改 → selected/single 发不出去"；
 * - 发送：runtime 可用且**存在活动会话**时走 `ConversationController.send`
 *   （research-session-v1）；runtime 可用但无活动会话时**明确阻断**（提示
 *   新建/选择会话），绝不静默退化到 legacy 单连续会话（F3）；
 *   仅当 runtime 完全不可用（非嵌入/孤立渲染）才保留 legacy `useResearchChat.send`
 *   的诚实回退；
 * - 门禁：模型可用性（canExecute）与 submission capability（仅 `=== true`
 *   放行）都进入 composer 门禁，不能"可点但静默无反应"（F5/F12）。
 *
 * 本 hook 不实现在 W1 未就绪的能力（深入研究执行、Coverage 全选合成）；
 * 「本次用途」（#1106 UI-11）在此接线：显式 purpose 随 ConversationSendInput
 * 透传（自动判断 = 省略字段），能力位严格 true 才由 composer 渲染控件。
 */

/** 范围快照 → editor scope 变更序列（基础范围 + 单篇；notes 一并同步）。 */
export function scopeSnapshotToEditorEdits(
  snapshot: ResearchScopeSnapshot,
  singleBaseMode: Exclude<ResearchScopeMode, 'single'> | null,
): ScopeEdit[] {
  if (snapshot.mode === 'single' && snapshot.singleSourceId !== null) {
    const base: ScopeEdit =
      singleBaseMode === 'selected'
        ? { mode: 'selected', sourceIds: [...snapshot.sourceIds], noteIds: [...snapshot.noteIds] }
        : { mode: 'all' }
    return [base, { mode: 'single', sourceId: snapshot.singleSourceId }]
  }
  if (snapshot.mode === 'all') {
    return [{ mode: 'all' }, { mode: 'note', noteIds: [...snapshot.noteIds] }]
  }
  return [
    { mode: 'selected', sourceIds: [...snapshot.sourceIds], noteIds: [...snapshot.noteIds] },
  ]
}

/**
 * W1 #1104（第 `3` 轮审查 H1）：wire 选择归一化。
 *
 * 后端 §5.3 对 `mode==='single'` 只要求 `source_ids=[]`（禁止 source 集合），
 * **不禁止 note_ids**（scope.py 只拒绝 legacy_source_ids/legacy_note_ids 字段）；
 * C-05 builder 也只构造 source_scope、不归一 note_ids。而 provider 快照在
 * single 态会同时携带 base（selected）的 sourceIds/noteIds。**raw 快照**用于
 * editor 同步与 frozen/fresh 一致性比较；**wire 选择**只把 source_ids 归一为
 * `[]`，note_ids 原样保留——否则用户显式选择的 Note 上下文会被静默删除
 * （M04「不静默删必要上下文」），且写坏 marker（sanitize 仅拒绝 single 的
 * 非空 source_ids）。
 */
export interface WireChatSelection {
  readonly mode: ResearchScopeMode
  readonly sourceIds: string[]
  readonly noteIds: string[]
  readonly singleSourceId: string | null
}

/**
 * #1731 R1-Retry：恢复轮/历史轮携带的是**展示用**范围快照（lookup 投影）。
 * 按 RDLens C-05 wire 契约，只有以下形态可安全重放，不会把展示用
 * document_id（selected.sourceIds）错当成 source_scope.source_ids：
 * - all：sourceIds=[] 且 singleSourceId=null；
 * - single：sourceIds=[] 且 singleSourceId 非空；
 * - selected：sourceIds=[]（不能是 lookup 投影的 document_id）且仅 note 上下文
 *   （noteIds 非空）才可重放；selected 带 sourceIds 的恢复轮本地拒绝。
 */
export function isRestorableScopeSnapshot(snapshot: {
  readonly mode: ResearchScopeMode
  readonly sourceIds: readonly string[]
  readonly noteIds?: readonly string[]
  readonly singleSourceId: string | null
}): boolean {
  if (snapshot.mode === 'all') {
    return snapshot.sourceIds.length === 0 && snapshot.singleSourceId === null
  }
  if (snapshot.mode === 'single') {
    return snapshot.sourceIds.length === 0 && snapshot.singleSourceId !== null
  }
  if (snapshot.mode === 'selected') {
    return (
      snapshot.sourceIds.length === 0
      && snapshot.singleSourceId === null
      && (snapshot.noteIds?.length ?? 0) > 0
    )
  }
  return false
}

/**
 * Controller 内 turn 的冻结事实同样可能被 lookup 展示投影覆盖（selected
 * sourceIds 为 document_id、workspace 档位等），重试前必须与恢复轮使用同一
 * fail-closed 判定，不能因为目标在 controller 内就跳过校验。
 */
function isRetryableControllerTurn(
  turn: {
    readonly contextLevel: ResearchContextLevel
    readonly scopeSnapshot: {
      readonly mode: ResearchScopeMode
      readonly sourceIds: readonly string[]
      readonly noteIds?: readonly string[]
      readonly singleSourceId: string | null
    } | null
  } | null,
): boolean {
  if (turn === null) return false
  if (turn.contextLevel !== 'focused' && turn.contextLevel !== 'document') return false
  if (turn.scopeSnapshot === null) return false
  return isRestorableScopeSnapshot(turn.scopeSnapshot)
}

export function normalizeSelectionForWire(
  selection: ResearchChatSelection,
): WireChatSelection {
  const mode: ResearchScopeMode = selection.mode ?? 'all'
  if (mode !== 'single') {
    // 非 single：显式给出空数组/null，避免 undefined 进入 wire 构造。
    return {
      mode,
      sourceIds: [...(selection.sourceIds ?? [])],
      noteIds: [...(selection.noteIds ?? [])],
      singleSourceId: null,
    }
  }
  return {
    mode: 'single',
    // 只归一 source 集合；note_ids 属于显式用户上下文，single 下保留。
    sourceIds: [],
    noteIds: [...(selection.noteIds ?? [])],
    singleSourceId: selection.singleSourceId ?? null,
  }
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/** editor 快照是否已与 provider 范围一致（避免重复 setScope/循环保存）。 */
export function editorScopeMatchesSnapshot(
  snapshot: EditorSnapshot,
  provider: ResearchScopeSnapshot,
  singleBaseMode: Exclude<ResearchScopeMode, 'single'> | null,
): boolean {
  const notesMatch = sameIds(snapshot.noteIds, provider.noteIds)
  if (provider.mode === 'single' && provider.singleSourceId !== null) {
    return (
      snapshot.singleSourceId === provider.singleSourceId &&
      notesMatch &&
      (singleBaseMode === 'selected'
        ? snapshot.baseScope?.mode === 'selected' &&
          sameIds(snapshot.baseScope.sourceIds, provider.sourceIds)
        : snapshot.baseScope?.mode === 'all')
    )
  }
  if (provider.mode === 'all') {
    return snapshot.singleSourceId === null && snapshot.baseScope?.mode === 'all' && notesMatch
  }
  return (
    snapshot.singleSourceId === null &&
    snapshot.baseScope?.mode === 'selected' &&
    sameIds(snapshot.baseScope.sourceIds, provider.sourceIds) &&
    notesMatch
  )
}

/**
 * 目标壳统一发送路径的跟尾通知（#1718 R21/R22）。
 *
 * 一次发送成功且本地结算路径调用 settle 时，由 `TargetConversation` 转交
 * `ResearchChatPanel` 一次消费。通知携带发送开始捕获的项目/身份/会话/视图
 * 代际/controller/editor controller/takeover 序号，消费方必须逐项校验仍与
 * 当前视图一致；任何不匹配都是过期意图（A→B→A、晚到旧发送、用户接管），
 * 不得作用于当前会话的滚动或位置。
 */
export interface TargetFollowTailNotice {
  /** 单调递增序号（一次消费；旧通知不覆盖新通知）。 */
  readonly seq: number
  readonly projectId: string | null
  readonly identityKey: string | null
  readonly sessionId: string
  readonly sessionKey: string
  readonly generation: number
  readonly controller: ConversationController
  /** 发送时绑定的 editor controller（旧壳/未挂载 editor 的测试 mock 可为 null）。 */
  readonly editorController: EditorController | null
  readonly takeoverSeq: number
}

/** 自动阅读主按钮动作（PR6 范围；无模型切换/新对话动作）。 */
export type TargetAutoReadingPrimaryKind =
  | 'send'
  | 'adjust_sources'
  | 'edit_question'
  | 'switch_model'
  | 'new_conversation'
  | 'answer'
  | 'checking'
  | 'unavailable'

/** 自动阅读主按钮（独立于原生 `chat-send` 的唯一显式主按钮）。 */
export interface TargetAutoReadingPrimary {
  readonly kind: TargetAutoReadingPrimaryKind
  /** 已翻译的按钮文案。 */
  readonly label: string
  readonly disabled: boolean
  /** 禁用/状态提示（已翻译；null = 无）。 */
  readonly reason: string | null
  readonly onActivate: () => void
}

/** 提交侧 200 状态体 / 422 缺件 / 预检不可用的可见说明。 */
export interface TargetAutoReadingNotice {
  readonly kind: 'clarification' | 'unresolved' | 'missing' | 'unavailable'
  readonly title: string
  readonly hint: string | null
  /** 澄清问题（仅 clarification）。 */
  readonly question: string | null
  /** 缺件清单（仅 missing）。 */
  readonly missing: readonly ReadingPlanMissing[]
}

/** 容量恢复弹窗的受控模型（PR6：仅资料暂选/预检联动/应用/编辑问题/取消）。 */
export interface TargetCapacityRecoveryState {
  readonly description: CapacityRecoveryDescription
  readonly unit: string | null
  readonly requiredInput: number | null
  readonly inputBudget: number | null
  readonly reduceBy: number | null
  readonly sources: readonly CapacityRecoverySourceRow[]
  readonly missing: readonly ReadingPlanMissing[]
  readonly checking: boolean
  readonly failed: boolean
  readonly notChecked: boolean
  readonly hint: string | null
  readonly applyEnabled: boolean
  readonly applying: boolean
  /** PR7：与数据可证明可解取交集后的有效动作。 */
  readonly actions: readonly PreflightAction[]
  readonly modelOptions: readonly CapacityRecoveryActionModelOption[]
  readonly selectedModelId: string | null
  readonly switchEnabled: boolean
  readonly newConversationEnabled: boolean
  readonly showReferenceHint: boolean
  readonly modelError: string | null
  readonly onSelectModel: (modelId: string) => void
  readonly onSwitchModelAndSend: () => void
  readonly onNewConversation: () => void
  readonly onToggleSource: (sourceId: string) => void
  readonly onApply: () => void
  readonly onEditQuestion: () => void
  readonly onCancel: () => void
}

/** #1768 PR6：composer 自动阅读接线（预检状态 + 主按钮 + 通知 + 弹窗）。 */
export interface TargetAutoReadingState {
  /** 自动阅读路径是否生效（session 装配、focused、未被用户显式选过档位）。 */
  readonly enabled: boolean
  /** 最近一次预检诊断状态（未预检/清空 = null）。 */
  readonly status: PreflightStatus | null
  readonly primary: TargetAutoReadingPrimary
  /** composer 旁的状态提示（已翻译；null = 无）。 */
  readonly hint: string | null
  readonly notice: TargetAutoReadingNotice | null
  readonly dialog: TargetCapacityRecoveryState | null
}

/** 待回答的澄清（200 `clarification_required`）；回答提交成功受理后清除。 */
interface TargetAutoReadingClarificationState {
  readonly clarificationId: string
  readonly question: string
  /** 触发澄清的原问题（回答提交的 wire `query` 保持原问题）。 */
  readonly originalQuery: string
}

/** 恢复弹窗内部状态（hook 拥有；onApply 提交后由 outcome/turn 结果清算）。 */
interface AutoReadingDialogState {
  readonly description: CapacityRecoveryDescription
  readonly trigger: number
  readonly requestSeq: number
  readonly openedScope: ResearchScopeSnapshot
  readonly openedDraftText: string
  /** 取消弹窗时，若草稿仍为 openedDraftText，则恢复到来的文本（澄清回答场景）。 */
  readonly restoreDraft: string | null
  readonly openedRevision: number | null
  readonly initialDiagnostic: PreflightDiagnostic | null
  readonly initialMissing: readonly ReadingPlanMissing[]
  readonly tempSelected: readonly string[]
  readonly tempPreflight: PreflightDiagnostic | null
  /**
   * 弹窗试算遇到 409/404 decision 过时后丢弃旧标识（后续一律无 decision 预检）。
   * PR4 无 decision_id 的预检返回 200 unknown：视为新操作，允许 apply（提交时首次判定）。
   */
  readonly decisionDropped: boolean
  readonly checking: boolean
  readonly failed: boolean
  readonly applying: boolean
  readonly selectedModelId: string | null
  readonly openedModelId: string | null
  readonly modelError: string | null
  readonly showReferenceHint: boolean
}

/**
 * PR7：动作白名单只显示「数据可证明可解」的动作——switch_model 要求有
 * fitting_models 候选；new_conversation 要求 without_history 判定为 fit 且
 * 输入预算已证明（非 unknown）。其余动作沿用服务端下发。
 */
export const effectivePreflightActions = (
  diagnostic: PreflightDiagnostic | null,
): readonly PreflightAction[] => {
  if (diagnostic === null) return []
  return diagnostic.actions.filter((action) => {
    if (action === 'switch_model') return diagnostic.fittingModels.length > 0
    if (action === 'new_conversation') {
      const withoutHistory = diagnostic.withoutHistory
      return (
        diagnostic.status !== 'unknown' &&
        withoutHistory !== null &&
        withoutHistory.status === 'fit' &&
        withoutHistory.inputBudget !== null
      )
    }
    return true
  })
}

/** 一次提交逻辑操作（同一逻辑操作重试复用同一 idempotency key）。 */
interface PendingAutoReadingMeta {
  readonly decisionId: string | null
  readonly clarification: {
    readonly clarificationId: string
    readonly originalQuery: string
    /** 用户输入的澄清答案（随提交上送，不替换 draft/query）。 */
    readonly answer: string
  } | null
}

interface TrackedAutoReadingSubmission {
  readonly sessionKey: string
  /** 发送时的资料范围快照与输入标识：outcome 迟到时据此判定旧结果失效。 */
  readonly scopeKey: string
  readonly inputKey: string
  readonly originalQuery: string
  readonly isClarificationAnswer: boolean
  /** 澄清答案（仅 isClarificationAnswer；用于失败/迟到 outcome 时恢复草稿）。 */
  readonly answer: string | null
  /** 发送时登记的 lookup meta：受理清稿后保留查回归并能力。 */
  readonly meta: AutoReadingMeta
  readonly dispose: (() => void) | null
}

interface RetainedAutoReadingLookup extends TrackedAutoReadingSubmission {
  readonly releaseLookup: () => void
}

interface AutoReadingDialogOpening {
  readonly description: CapacityRecoveryDescription
  readonly preflight: PreflightDiagnostic | null
  readonly missing: readonly ReadingPlanMissing[]
  /** 显式问题文本（澄清回答提交的 outcome 以原问题打开弹窗/试算）；缺省用当前草稿。 */
  readonly question?: string
  /** 取消弹窗时恢复的草稿（澄清回答被替换为原问题后，取消回到答案）。 */
  readonly restoreDraft?: string | null
}

/** #1768 PR6：服务错误码 → `research.target.autoReading.error.*` 文案 key。 */
const AUTO_READING_ERROR_KEY_BY_CODE: Readonly<Record<string, string>> = {
  capability_unavailable: 'research.target.autoReading.error.capabilityUnavailable',
  intent_unavailable: 'research.target.autoReading.error.intentUnavailable',
  reading_decision_store_unavailable:
    'research.target.autoReading.error.readingDecisionStoreUnavailable',
  preflight_required: 'research.target.autoReading.error.preflightRequired',
  clarification_stale: 'research.target.autoReading.error.clarificationStale',
  clarification_expired: 'research.target.autoReading.error.clarificationStale',
  clarification_in_progress: 'research.target.autoReading.error.clarificationInProgress',
  clarification_invalid: 'research.target.autoReading.error.clarificationInvalid',
  clarification_answer_invalid: 'research.target.autoReading.error.clarificationInvalid',
  clarification_not_found: 'research.target.autoReading.error.clarificationNotFound',
  decision_stale: 'research.target.autoReading.error.decisionStale',
  decision_in_progress: 'research.target.autoReading.error.decisionInProgress',
  reading_decision_stale: 'research.target.autoReading.error.decisionStale',
  reading_decision_not_found: 'research.target.autoReading.error.decisionStale',
  reading_decision_in_progress: 'research.target.autoReading.error.decisionInProgress',
  full_unavailable: 'research.target.autoReading.error.fullUnavailable',
  research_auto_reading_full_unavailable: 'research.target.autoReading.error.fullUnavailable',
  context_capacity_unavailable: 'research.target.autoReading.error.fullUnavailable',
}

/** 把输入键里的 query 字段替换为指定草稿文本（用于澄清答案草稿对应的 notice/error 键）。 */
function autoReadingInputKeyForQuery(inputKey: string, query: string): string {
  try {
    const parsed: unknown = JSON.parse(inputKey)
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as { query?: unknown }).query === 'string'
    ) {
      return JSON.stringify({ ...(parsed as Record<string, unknown>), query })
    }
  } catch {
    // 非法 JSON 时退回原键
  }
  return inputKey
}

/** #1768 PR6：预检输入防抖（输入/资料/模型变化后等待用户停止输入）。 */
const AUTO_READING_PREFLIGHT_DEBOUNCE_MS = 300

/** 弹窗试算可重试的 decision 过时错误码（客户端丢弃旧标识，按新操作重新预检）。 */
const AUTO_READING_DECISION_STALE_CODES: ReadonlySet<string> = new Set([
  'reading_decision_stale',
  'reading_decision_not_found',
  'decision_stale',
  'decision_not_found',
])

export interface TargetConversationState {
  /** 是否已装配会话（runtime 可用且存在活动会话；composer 的 session 分支） */
  sessionWired: boolean
  /** 运行时是否可用（无 Provider/未初始化 → false） */
  runtimeAvailable: boolean
  /** runtime 可用但当前无活动会话（F3：明确阻断，不静默走 legacy） */
  noActiveSession: boolean
  /** 会话列表能力（UI-16）；null = 无运行时 */
  sessions: UseResearchSessionsResult | null
  activeRef: ResearchSessionRef | null
  /** #1500 P11：服务端确认的全局模型（交接卡的冻结模型门禁）。 */
  confirmedModelId: string | null
  /** #1731 MEDIUM-1：当前已确认模型条目（提交前窗口/预算方式展示）。 */
  confirmedModel: ReturnType<typeof useResearchGlobalModel>['confirmedModel']
  /** #1500 P11：model_id → 展示名（交给交接卡冻结模型行）。 */
  noteContextModelLabel: (modelId: string) => string

  // —— ResearchChatPanel（消息面）绑定 ——
  turns: ReturnType<typeof useResearchChat>['turns']
  isStreaming: boolean
  backgroundNotice: ReturnType<typeof useResearchChat>['backgroundNotice']
  resolveChatOrigin: ReturnType<typeof useResearchChat>['resolveChatOrigin']
  conversation: ConversationController | null
  sessionMeta: ReturnType<typeof useResearchChat>['sessionMeta']
  sessionCards: ReturnType<typeof useResearchChat>['sessionCards']
  submissionLookup: ReturnType<typeof useResearchChat>['submissionLookup']
  markerWriteFailed: boolean
  refreshMarkerLookups: ReturnType<typeof useResearchChat>['refreshMarkerLookups']

  // —— composer（UI-10）绑定 ——
  editor: UseResearchEditorResult
  editorSnapshot: UseResearchEditorResult['snapshot']
  /** session 模式：capabilities 明确 `true` 才放行（undefined → false，F12） */
  submissionReady: boolean | undefined
  canExecute: boolean
  blockedHint: string
  /** 空 selected 的阻断文字（null = 未阻断）；BEH-03 不静默扩大范围 */
  scopeBlockedText: string | null
  /** 最近一次发送被阻断/失败的可视原因（null = 无）；composer 必须展示 */
  sendError: string | null
  /** 单篇 pin 只允许绑定到当前活动会话（BEH-02/F3） */
  canPinSingleSource: boolean

  // —— composer「本次用途」（#1106 UI-11）——
  /** 下一请求的显式工作目的；null = 自动判断（省略请求字段）。 */
  workPurpose: ResearchWorkPurpose | null
  /** 修改用途：只作用于**下一请求**（不改写已生成回答/历史记录）。 */
  setWorkPurpose: (purpose: ResearchWorkPurpose | null) => void
  /** 后端是否声明严格 `purpose_inference === true`（fail-closed）。 */
  purposeInferenceAvailable: boolean

  // —— #1731 R12：上下文档位（默认 focused；仅后端协商时广告 document） ——
  /** 当前生效档位（不允许值归一为 focused）。 */
  contextLevel: ResearchContextLevel
  /** 后端协商的可用档位（来自已确认模型的 entry_context_levels.chat）。 */
  allowedContextLevels: readonly ResearchContextLevel[]
  /** 切换档位：不在 allowed 中的值归一为 focused。 */
  setContextLevel: (level: ResearchContextLevel) => void
  /** all+document 阻断文字（null = 未阻断）。 */
  contextLevelBlockedText: string | null

  // —— #1768 PR6：自动阅读（预检/主按钮/弹窗） ——
  /** 自动阅读状态；旧测试/缺省消费方可能不提供（TargetConversation 亦须容忍缺失）。 */
  autoReading?: TargetAutoReadingState

  // —— #1718 目标壳布局/滚动/位置（R5/R12/R14/R21/R22）——
  /** 每次不同会话激活（含恢复/身份重置）递增的视图活性代际。 */
  viewGeneration?: number
  /** 最近一次成功发送产生的一次性跟尾通知（null = 无待消费意图）。 */
  followTailNotice?: TargetFollowTailNotice | null
  /** 消费跟尾通知：仅当通知与当前视图/controller 全匹配时返回 true；无论匹配与否都清除待消费意图。 */
  consumeFollowTailNotice?: (notice: TargetFollowTailNotice | null) => boolean
  /** 用户上滚接管：递增 takeover 序号并清掉未消费的跟尾通知。 */
  reportUserScrollTakeover?: () => void
  /**
   * 注册面板当前的位置 flush（供切换会话前同步调用）；返回反注册。
   * 切换前完成测量 + 旧 controller 写入 + flush('position')，避免旧 controller 悬空。
   */
  registerPositionFlush?: (flush: () => void) => () => void
  /**
   * 绑定到当前视图代际/editor controller 的锚点写入与位置 flush。
   * 旧代际或旧 controller 上抛出的调用被拒绝，不写入新会话 editor。
   */
  writeChatAnchor?: (anchor: WireChatAnchor | null) => void
  flushPosition?: () => void

  // —— 动作 ——
  send: (text: string) => Promise<boolean>
  /**
   * #1106/D6：带显式 purpose 的同一文本重发（422 scope_selected_empty 的
   * 「改为探索讨论」纠正动作；新请求，旧记录不变）。
   */
  sendWithPurpose: (text: string, purpose: ResearchWorkPurpose | null) => Promise<boolean>
  /**
   * #1731 HIGH-3：以指定档位派发（Note 交接重提等沿历史轮次冻结档位重提；
   * 不修改用户当前选择）。level=null 时按当前档位。
   */
  sendWithContextLevel: (
    text: string,
    level: ResearchContextLevel | null,
  ) => Promise<boolean>
  /**
   * #1731 HIGH-2/HIGH-3：错误卡重试——控制器内 turn 走 controller.retryTerminal；
   * 历史/恢复轮按行冻结的 contextLevel/scopeSnapshot 显式重发（不读当前选择）。
   */
  retryTurn: (retryText: string, turn?: ResearchChatTurn | null) => Promise<boolean>
  /** #1731 HIGH-2：该错误轮是否可真正重试（面板据此隐藏不可处理的 Retry）。 */
  canRetryTurn: (turn: ResearchChatTurn) => boolean
  /** #1731 HIGH-1：提交状态卡人工重试（outcome_unknown / terminal failed）。 */
  retrySubmission: () => Promise<boolean>
  clearSendError: () => void
  /** 激活会话（不发送）；返回 false = 导航被拒绝（无 runtime/身份失效）。 */
  openSession: (ref: ResearchSessionRef) => boolean
  newSession: () => Promise<void>
  /** 「只问此来源」：无活动会话时返回 false（不制造未绑定 pin） */
  pinSingleSource: (sourceId: string) => boolean
}

export function useTargetConversation(options: {
  /** #1106：由 TargetShell 从 `useResearchPurposeCapability` 注入（fail-closed）。 */
  purposeInferenceAvailable?: boolean
  /**
   * W2 #1077（BEH-11 / #1013 §2.11）：读取**当前**页级 pending 选段。
   *
   * 只在显式「讨论选段」之后存在；目标壳恒为 headed global 会话，
   * `conversationSession.getSelectionContext` 仅当 `target === 'global'` 时
   * 把它随提交写入 `selection_context`（范围/检索载荷完全不变）。用 ref
   * 读取渲染时刻最新值，避免因选段变化重建 conversation controller。
   */
  getPendingSelection?: () => ResearchPendingSelection | null
} = {}): TargetConversationState {
  const purposeInferenceAvailable = options.purposeInferenceAvailable === true
  const { t } = useTranslation()
  const { toast } = useToast()
  const { projectId } = useResearchWorkspace()
  const scopeApi = useResearchScope()
  const runtime = useResearchSessionRuntimeOptional()
  const runtimeSnapshot = useSessionSnapshot()
  const runtimePhase = runtimeSnapshot.phase

  const sessionRuntime = runtime
  const [activeRef, setActiveRef] = useState<ResearchSessionRef | null>(null)
  const [restored, setRestored] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  // —— #1718 R21/R22：视图活性代际与统一发送跟尾通知（一次消费） ——
  const activeRefRef = useRef<ResearchSessionRef | null>(null)
  const [viewGeneration, setViewGeneration] = useState(0)
  const viewGenerationRef = useRef(0)
  const [followTailNotice, setFollowTailNotice] = useState<TargetFollowTailNotice | null>(null)
  const followTailNoticeRef = useRef<TargetFollowTailNotice | null>(null)
  const followTailSeqRef = useRef(0)
  // 审查 F2：最近一次实际发布的跟尾通知所属发送意图序号；更早意图的迟到
  // 成功不得覆盖更新/当前 pending 的通知。
  const followTailPublishedSeqRef = useRef(0)
  const takeoverSeqRef = useRef(0)
  const positionFlushCallbacksRef = useRef(new Set<() => void>())
  /**
   * #1106（W1 PR-B）：本次用途（UI-11）。null = 自动判断（请求省略
   * `work_purpose`，由服务端推断）；显式选择只作用于**下一请求**，发送成功
   * 后回到自动判断（计划 §9「无会话级 purpose 记忆」）。
   */
  const [workPurpose, setWorkPurposeState] = useState<ResearchWorkPurpose | null>(null)
  // #1731 R12：上下文档位（默认 focused；由已确认模型能力收窄）。
  const [contextLevelState, setContextLevelState] = useState<ResearchContextLevel>('focused')
  // #1731 HIGH-3：按会话记住档位，切换会话恢复对应会话的档位（不串用）。
  const contextLevelBySessionRef = useRef(new Map<string, ResearchContextLevel>())
  // Issue #1731 R12/F2：用户显式设置过档位的会话（服务端水合不得覆盖）。
  const explicitContextLevelSessionsRef = useRef(new Set<string>())
  const activeContextSessionKey = activeRef === null ? null : sessionKey(activeRef)
  // #1768 PR6：用户显式选过档位后自动阅读关闭（需要重渲染以更新推导状态）。
  const [explicitContextLevelTick, setExplicitContextLevelTick] = useState(0)
  void explicitContextLevelTick
  // —— #1768 PR6：自动阅读（预检 / 主按钮 / 澄清 / 缺件 / 恢复弹窗） ——
  const [autoReadingPreflight, setAutoReadingPreflight] = useState<{
    readonly key: string
    readonly diagnostic: PreflightDiagnostic
  } | null>(null)
  const [autoReadingChecking, setAutoReadingChecking] = useState(false)
  const [autoReadingFailed, setAutoReadingFailed] = useState(false)
  // F1：409/404 判定 decision 失效后旧诊断已丢弃；保留错误提示并允许再次主动发送
  // （下一次发送经 gate 走不带 decision_id 的即时预检）。
  const [autoReadingStaleReset, setAutoReadingStaleReset] = useState(false)
  const [autoReadingNotice, setAutoReadingNotice] = useState<{
    readonly key: string
    readonly notice: TargetAutoReadingNotice
  } | null>(null)
  const [autoReadingClarification, setAutoReadingClarification] =
    useState<TargetAutoReadingClarificationState | null>(null)
  const [autoReadingDialog, setAutoReadingDialog] = useState<AutoReadingDialogState | null>(null)
  const [autoReadingError, setAutoReadingError] = useState<{
    readonly key: string
    readonly message: string
  } | null>(null)
  const [autoReadingOutcomeTick, setAutoReadingOutcomeTick] = useState(0)
  void autoReadingOutcomeTick
  const autoReadingSeqRef = useRef(0)
  const autoReadingInputKeyRef = useRef('')
  const autoReadingEnabledRef = useRef(false)
  // react-i18next 的 t 身份可能随渲染变化；effect 只经由 ref 读取，避免防抖预检重排。
  const preflightTRef = useRef(t)
  preflightTRef.current = t
  const autoReadingDiagnosticRef = useRef<PreflightDiagnostic | null>(null)
  const autoReadingDraftTextRef = useRef('')
  const autoReadingClarificationRef = useRef<TargetAutoReadingClarificationState | null>(null)
  autoReadingClarificationRef.current = autoReadingClarification
  const autoReadingAbortRef = useRef<AbortController | null>(null)
  const autoReadingTrackedRef = useRef(new Map<string, TrackedAutoReadingSubmission>())
  // 受理清稿清理提交登记后保留的 lookup 映射（断线查回的 lookup_service_rejected 需命中）。
  const autoReadingRetainedRef = useRef(new Map<string, RetainedAutoReadingLookup>())
  const pendingAutoReadingMetaRef = useRef<PendingAutoReadingMeta | null>(null)
  const pendingAutoReadingClearRef = useRef(
    new Map<string, { readonly answer: boolean; readonly idempotencyKey: string }>(),
  )
  // outcome 已被 effect 消费的提交 operation（sendSession 失败分支需据此不设 sendFailed）。
  const consumedSubmissionOperationsRef = useRef(new Set<string>())
  const autoReadingDialogSeqRef = useRef(0)
  const autoReadingDialogRef = useRef<AutoReadingDialogState | null>(null)
  autoReadingDialogRef.current = autoReadingDialog
  const autoReadingDialogTriggerRef = useRef(0)
  const autoReadingScopeKeyRef = useRef('')
  const autoReadingRevisionRef = useRef<number | null>(null)
  const autoReadingClarificationScopeRef = useRef<string | null>(null)
  const autoReadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // PR7：同步防重入（apply/switch/new conversation 互斥）。
  const autoReadingApplyingRef = useRef(false)
  // PR7：新对话创建后待携带的草稿（等 editor 切到新会话首帧再写入）。
  const pendingNewConversationCarryRef = useRef<{
    readonly sessionKey: string
    readonly draftText: string
  } | null>(null)
  // PR7：打开弹窗时按原会话是否有历史固定参考提示。
  const autoReadingHistoryRef = useRef(false)
  const setWorkPurpose = useCallback((purpose: ResearchWorkPurpose | null) => {
    setWorkPurposeState(purpose)
  }, [])

  const invalidateFollowTailNotice = useCallback(() => {
    if (followTailNoticeRef.current === null) return
    followTailNoticeRef.current = null
    setFollowTailNotice(null)
  }, [])

  const advanceViewGeneration = useCallback(() => {
    viewGenerationRef.current += 1
    setViewGeneration(viewGenerationRef.current)
  }, [])

  const flushRegisteredPosition = useCallback(() => {
    for (const flush of Array.from(positionFlushCallbacksRef.current)) flush()
  }, [])

  const registerPositionFlush = useCallback((flush: () => void) => {
    positionFlushCallbacksRef.current.add(flush)
    return () => {
      positionFlushCallbacksRef.current.delete(flush)
    }
  }, [])

  const reportUserScrollTakeover = useCallback(() => {
    takeoverSeqRef.current += 1
    invalidateFollowTailNotice()
  }, [invalidateFollowTailNotice])

  const sessions = useResearchSessions({
    runtime: sessionRuntime,
    surface: 'global',
    projectHistory: true,
  })
  const sessionWired = sessionRuntime !== null && activeRef !== null
  const runtimeAvailable = sessionRuntime !== null
  const noActiveSession = runtimeAvailable && activeRef === null

  // —— 激活会话 / 刷新恢复（与旧壳组合根同一指针路径） ——
  const activate = useCallback(
    (ref: ResearchSessionRef | null): boolean => {
      if (sessionRuntime === null) return false
      const previous = activeRefRef.current
      const changed =
        previous === null
          ? ref !== null
          : ref === null || sessionKey(previous) !== sessionKey(ref)
      // R5：切换前同步 flush 面板位置（测量/缓存/旧 controller 写入+flush('position')）。
      if (changed) flushRegisteredPosition()
      if (ref === null) {
        sessionRuntime.activate('global', null)
        if (changed) {
          invalidateFollowTailNotice()
          advanceViewGeneration()
        }
        activeRefRef.current = null
        setActiveRef(null)
        return true
      }
      const accepted = sessionRuntime.activate('global', ref)
      if (!accepted) return false
      sessionRuntime.setDisplayPointer({ version: 1, surface: 'global', ref })
      if (changed) {
        invalidateFollowTailNotice()
        advanceViewGeneration()
      }
      activeRefRef.current = ref
      setActiveRef(ref)
      return true
    },
    [advanceViewGeneration, flushRegisteredPosition, invalidateFollowTailNotice, sessionRuntime],
  )

  // F2：runtime bootstrap 是异步的（初始 masked/未 ready）——依赖必须包含
  // runtime 快照的 phase，否则 ready 后 effect 不再重跑、刷新恢复永远失败。
  // `restored` 只在真正成功读取指针后置 true（phase 未 ready 时不消费）。
  useEffect(() => {
    if (sessionRuntime === null || restored) return
    if (runtimePhase !== 'ready') return
    const scope = sessionRuntime.cacheScope()
    const authority = sessionRuntime.cacheAuthority()
    if (!scope || !authority) return
    setRestored(true)
    const applyRestored = (next: ResearchSessionRef | null): void => {
      const previous = activeRefRef.current
      const changed =
        previous === null
          ? next !== null
          : next === null || sessionKey(previous) !== sessionKey(next)
      if (changed) {
        flushRegisteredPosition()
        invalidateFollowTailNotice()
        advanceViewGeneration()
      }
      activeRefRef.current = next
      setActiveRef(next)
    }
    const display = readDisplayPointer(scope, authority)
    if (display !== null && display.surface === 'global') {
      if (display.ref !== null) applyRestored(display.ref)
      return
    }
    const pointer = readPointer(scope, authority, 'global', null)
    if (pointer?.ref) applyRestored(pointer.ref)
  }, [
    advanceViewGeneration,
    flushRegisteredPosition,
    invalidateFollowTailNotice,
    restored,
    runtimePhase,
    sessionRuntime,
  ])

  // 身份代际变化（换人/换项目）→ 丢弃上一身份的 active ref（不沿用）。
  const identityKey = runtimeSnapshot
    ? `${runtimeSnapshot.role}|${runtimeSnapshot.viewerUserId ?? ''}|${runtimeSnapshot.projectId}|${runtimeSnapshot.authGeneration}`
    : null
  const identityRef = useRef<string | null>(identityKey)
  useEffect(() => {
    if (identityRef.current === identityKey) return
    if (activeRefRef.current !== null) flushRegisteredPosition()
    identityRef.current = identityKey
    activeRefRef.current = null
    // 身份变化使旧会话位置/跟尾意图全部失效（R22）。
    invalidateFollowTailNotice()
    advanceViewGeneration()
    setActiveRef(null)
    setRestored(false)
  }, [
    advanceViewGeneration,
    flushRegisteredPosition,
    identityKey,
    invalidateFollowTailNotice,
  ])

  // —— 草稿 editor + 对话控制器（DESIGN §9.6） ——
  const sessionId = activeRef?.sessionId ?? ''
  const editor = useResearchEditor({
    kind: 'global',
    sessionId,
    enabled: sessionWired,
  })
  const rawEditorSnapshot = sessionWired ? editor.snapshot : null
  // R22：会话切换后的首帧 editor hook 仍持有上一会话快照（effect cleanup 在
  // 子组件 passive effect 之后才执行）；按会话身份过滤，避免旧快照/旧锚点
  // 短暂冒充当前会话。
  const editorSnapshot =
    rawEditorSnapshot !== null &&
    activeRef !== null &&
    sessionKey(rawEditorSnapshot.ref) !== sessionKey(activeRef)
      ? null
      : rawEditorSnapshot
  const chatControllerRef = useRef<ConversationController | null>(null)
  const editorControllerRef = useRef<EditorController | null>(null)
  editorControllerRef.current = editor.controller ?? null
  const projectIdRef = useRef<string | null>(projectId ?? null)
  projectIdRef.current = projectId ?? null
  const identityKeyRef = useRef<string | null>(identityKey)
  identityKeyRef.current = identityKey
  // 绑定到当前视图代际/editor controller 的位置写入与 flush：旧代际/旧 controller
  // 抛出的迟到回调被拒绝，不写入新会话 editor（R21/R22）。
  const boundViewGeneration = viewGeneration
  const boundEditorController = editor.controller ?? null
  const writeChatAnchor = useCallback(
    (anchor: WireChatAnchor | null) => {
      if (viewGenerationRef.current !== boundViewGeneration) return
      const controller = editorControllerRef.current
      if (controller === null || controller !== boundEditorController) return
      controller.setChatAnchor(anchor)
    },
    [boundEditorController, boundViewGeneration],
  )
  const flushPosition = useCallback(() => {
    if (viewGenerationRef.current !== boundViewGeneration) return
    const controller = editorControllerRef.current
    if (controller === null || controller !== boundEditorController) return
    void controller.flush('position')
  }, [boundEditorController, boundViewGeneration])
  const consumeFollowTailNotice = useCallback(
    (notice: TargetFollowTailNotice | null): boolean => {
      if (notice === null) return false
      const current = followTailNoticeRef.current
      if (current === null || current.seq !== notice.seq) return false
      // 一次消费：无论最终是否仍与当前视图一致，都清除待消费意图。
      followTailNoticeRef.current = null
      setFollowTailNotice(null)
      const active = activeRefRef.current
      return (
        current.projectId === projectIdRef.current &&
        current.identityKey === identityKeyRef.current &&
        active !== null &&
        active.sessionId === current.sessionId &&
        sessionKey(active) === current.sessionKey &&
        current.generation === viewGenerationRef.current &&
        current.controller === chatControllerRef.current &&
        current.editorController === editorControllerRef.current &&
        current.takeoverSeq === takeoverSeqRef.current
      )
    },
    [],
  )
  // F12：capability 只有明确就绪（=== true）才放行；undefined/未加载一律 false。
  const submissionReady = sessionWired
    ? runtimeSnapshot.capabilities?.submissionReady.global === true
    : undefined

  // —— F1：范围变更贯通到会话 editor（唯一权威：provider → editor 同步） ——
  const scopeSnapshot = scopeApi.getSnapshot()
  const providerScopeKey = JSON.stringify({
    mode: scopeSnapshot.mode,
    sourceIds: scopeSnapshot.sourceIds,
    noteIds: scopeSnapshot.noteIds,
    singleSourceId: scopeSnapshot.singleSourceId,
  })
  const editorScopeKey =
    editorSnapshot === null
      ? ''
      : JSON.stringify({
          baseMode: editorSnapshot.baseScope?.mode ?? null,
          baseSourceIds: editorSnapshot.baseScope?.sourceIds ?? [],
          noteIds: editorSnapshot.noteIds,
          singleSourceId: editorSnapshot.singleSourceId,
        })
  // Issue #1731 F2 review：只有真正 ready 的快照才是权威服务端 scope。
  // idle/loading/error/blocked/conflict/readonly 下的 baseScope 可能只是
  // createEditorState 的 all 占位；若据此水合会标记 hydrated key，等 GET
  // 恢复 ready 后跳过水合并把占位 all 写回 editor（自动 PUT 覆盖服务端）。
  const editorScopeReady =
    editorSnapshot !== null &&
    editorSnapshot.phase === 'ready' &&
    !editorSnapshot.loading &&
    !editorSnapshot.invalidated &&
    !editorSnapshot.readOnly
  // Issue #1731（F2）：打开既有会话时以服务端 editor-state 为权威水合 scope，
  // 仅新建会话（无服务端快照）才把本地偏好同步进 editor。
  const hydratedSessionKeyRef = useRef<string | null>(null)
  const freshSessionKeyRef = useRef<string | null>(null)
  const hydrationKeyRef = useRef<string | null>(null)
  const hydrationBaselineRef = useRef(0)
  if (hydrationKeyRef.current !== activeContextSessionKey) {
    hydrationKeyRef.current = activeContextSessionKey
    hydrationBaselineRef.current = scopeApi.hydrationVersion
    hydratedSessionKeyRef.current = null
    if (
      freshSessionKeyRef.current !== null &&
      freshSessionKeyRef.current !== activeContextSessionKey
    ) {
      freshSessionKeyRef.current = null
    }
  }
  useEffect(() => {
    if (!sessionWired || activeRef === null || activeContextSessionKey === null) return
    if (editorSnapshot === null || !editorScopeReady) return
    const key = activeContextSessionKey
    if (hydratedSessionKeyRef.current === key) return
    // 新建会话没有服务端快照：保留/恢复本地偏好，由下方同步 effect 写入 editor。
    if (freshSessionKeyRef.current === key) {
      hydratedSessionKeyRef.current = key
      return
    }
    // 等待 editor-state 就绪期间用户已显式编辑：不覆盖用户当轮选择。
    if (scopeApi.hydrationVersion > hydrationBaselineRef.current) {
      hydratedSessionKeyRef.current = key
      return
    }
    const base = editorSnapshot.baseScope
    scopeApi.hydrateScope(
      {
        mode: base?.mode === 'selected' ? 'selected' : 'all',
        sourceIds: base?.sourceIds ?? [],
        noteIds: editorSnapshot.noteIds,
        singleSourceId: editorSnapshot.singleSourceId,
      },
      activeRef.sessionId,
    )
    hydratedSessionKeyRef.current = key
  }, [
    sessionWired,
    activeRef,
    activeContextSessionKey,
    editorSnapshot,
    editorScopeReady,
    scopeApi,
  ])
  useEffect(() => {
    if (!sessionWired || editorSnapshot === null || !editorScopeReady) return
    if (activeContextSessionKey === null) return
    if (hydratedSessionKeyRef.current !== activeContextSessionKey) return
    // 读取最新 provider 快照（水合/用户编辑同步写入 ref），避免同一 commit 内
    // 的旧闭包把本地偏好写回刚水合的服务端状态。
    const latestScope = scopeApi.getSnapshot()
    const latestSingleBaseMode = scopeApi.singlePin?.baseMode ?? null
    if (editorScopeMatchesSnapshot(editorSnapshot, latestScope, latestSingleBaseMode)) return
    for (const edit of scopeSnapshotToEditorEdits(latestScope, latestSingleBaseMode)) {
      editor.setScope(edit)
    }
    // 依赖使用序列化 key（provider 值/editor 快照变化才重跑，避免对象身份抖动）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sessionWired,
    providerScopeKey,
    editorScopeKey,
    editorScopeReady,
    editor,
    activeContextSessionKey,
  ])

  // 清稿 ACK 必须结算给**发起清稿的** controller（切换会话后 ref 已变）。
  const pendingClearControllersRef = useRef(new Map<string, ConversationController>())
  const pendingSubmitTextRef = useRef<string | null>(null)
  /**
   * W2 #1077：pending 选段读取器（渲染时刻最新值；配合 selection_context
   * 在 wire 组装时读取一次，避免重建 controller）。
   */
  const getPendingSelectionRef = useRef(options.getPendingSelection)
  getPendingSelectionRef.current = options.getPendingSelection

  const conversationSession = useMemo(() => {
    if (sessionRuntime === null || activeRef === null) return undefined
    return {
      runtime: sessionRuntime,
      ref: activeRef,
      onReleaseHold: (operationId: string) => editor.release(operationId),
      /**
       * W2 #1077（BEH-11）：阅读器显式「讨论选段」后，把 11 键
       * `selection_context` 随 headed global 提交流一次（读取时刻真值）。
       * 范围/检索载荷不变；`target !== 'global'`（来源会话）一律不携带。
       */
      getSelectionContext: () => {
        const pending = getPendingSelectionRef.current?.() ?? null
        return pending !== null && pending.target === 'global' ? pending.selection : null
      },
      onClearAfterSubmission: (
        receipt: { ref: ResearchSessionRef; draftToken: string; editorRevision: number },
        operationId: string,
      ) => {
        void editor
          .clearAfterSubmission(
            {
              sessionRef: receipt.ref,
              draftToken: receipt.draftToken,
              editorRevision: receipt.editorRevision,
              text: pendingSubmitTextRef.current ?? '',
            },
            operationId,
          )
          .then((outcome) => {
            const controller =
              pendingClearControllersRef.current.get(operationId) ??
              chatControllerRef.current ??
              null
            pendingClearControllersRef.current.delete(operationId)
            const pendingAutoReading = pendingAutoReadingClearRef.current.get(operationId)
            if (pendingAutoReading !== undefined) {
              pendingAutoReadingClearRef.current.delete(operationId)
              if (outcome === 'cleared') {
                // #1768 PR6：受理后清除澄清/通知态；原问题与选择保留（draft 清空由 editor 结算）。
                setAutoReadingClarification(null)
                setAutoReadingNotice(null)
                setAutoReadingError(null)
                // 受理成功清理该操作提交登记；lookup 映射保留到查回终态 outcome
                // 消费/新逻辑操作/会话切换/unmount（断线查回仍可归并 service_rejected）。
                const tracked = autoReadingTrackedRef.current.get(pendingAutoReading.idempotencyKey)
                if (tracked !== undefined) {
                  tracked.dispose?.()
                  autoReadingTrackedRef.current.delete(pendingAutoReading.idempotencyKey)
                  autoReadingRetainedRef.current.set(pendingAutoReading.idempotencyKey, {
                    ...tracked,
                    releaseLookup: retainAutoReadingLookup(tracked.meta),
                  })
                }
              }
            }
            const settled =
              outcome === 'cleared'
                ? 'cleared'
                : outcome === 'superseded' || outcome === 'cancelled'
                  ? 'superseded'
                  : outcome === 'unsynced'
                    ? 'failed'
                    : 'blocked'
            controller?.notifyClearSettled(operationId, settled)
          })
      },
    }
  }, [sessionRuntime, activeRef, editor])

  const c05 = useResearchC05(projectId ?? '')
  const bindSingleSession = scopeApi.bindSession
  const {
    turns,
    isStreaming,
    backgroundNotice,
    send: sendTurn,
    resolveChatOrigin,
    getCurrentSessionId,
    conversation: chatConversation,
    sessionMeta,
    sessionCards,
    submissionLookup,
    markerWriteFailed,
    refreshMarkerLookups,
  } = useResearchChat({
    projectId: projectId ?? '',
    c05DispatchReady: () => c05.dispatchReady('chat'),
    onBindSession: bindSingleSession,
    session: conversationSession,
  })
  chatControllerRef.current = chatConversation ?? null
  void getCurrentSessionId
  autoReadingHistoryRef.current =
    turns.some((turn) => turn.role === 'user') ||
    (chatConversation?.getSnapshot()?.history?.length ?? 0) > 0

  const {
    runGuarded,
    canExecute,
    blockedReason,
    confirmedModelId,
    confirmedModel,
    localModelUnavailableMessage,
    models,
    saveModel: saveModelPreference,
    restoreConfirmedModel,
    canExecuteModel,
    isSavingModel,
  } = useResearchGlobalModel()
  const blockedHint = researchModelBlockedHint(blockedReason, t, localModelUnavailableMessage)
  const allowedContextLevels = useMemo(
    () => modelEntryContextLevels(confirmedModel),
    [confirmedModel],
  )
  const contextLevel = normalizeChatContextLevel(contextLevelState, allowedContextLevels)
  // #1768 PR6：自动阅读仅在 session 装配、focused、且用户未显式选过档位时启用。
  // 用户显式选了 focused/document 后回到手动档位（旧协议），原生 chat-send 恢复。
  const autoReadingExplicit =
    activeContextSessionKey !== null
    && explicitContextLevelSessionsRef.current.has(activeContextSessionKey)
  const autoReadingEnabled = sessionWired && contextLevel === 'focused' && !autoReadingExplicit
  const contextLevelRef = useRef<ResearchContextLevel>(contextLevel)
  contextLevelRef.current = contextLevel
  const setContextLevel = useCallback(
    (level: ResearchContextLevel) => {
      const normalized = normalizeChatContextLevel(level, allowedContextLevels)
      if (activeContextSessionKey !== null) {
        if (!explicitContextLevelSessionsRef.current.has(activeContextSessionKey)) {
          explicitContextLevelSessionsRef.current.add(activeContextSessionKey)
          setExplicitContextLevelTick((value) => value + 1)
        }
      }
      // R12：档位实际变化轮换 draftToken（新意图 → 新 idempotency key）。
      if (normalized !== contextLevelRef.current) {
        editor.controller?.rotateDraftToken?.()
      }
      setContextLevelState(normalized)
      if (activeContextSessionKey !== null) {
        contextLevelBySessionRef.current.set(activeContextSessionKey, normalized)
      }
    },
    [activeContextSessionKey, allowedContextLevels, editor],
  )
  // R12：用户切换模型时轮换 draftToken（初始化/null → 模型不算变化）。
  const lastConfirmedModelIdRef = useRef<string | null>(null)
  useEffect(() => {
    const current = confirmedModelId ?? null
    if (current === null) return
    const previous = lastConfirmedModelIdRef.current
    if (previous !== null && previous !== current) {
      editor.controller?.rotateDraftToken?.()
    }
    lastConfirmedModelIdRef.current = current
  }, [confirmedModelId, editor])
  // Issue #1731（F2）：冷启动/重开已有会话时，从服务端 turn/卡恢复冻结档位
  // （document 等），不覆盖用户当轮显式选择；失败卡保持在 document 档位。
  useEffect(() => {
    if (activeContextSessionKey === null) return
    if (explicitContextLevelSessionsRef.current.has(activeContextSessionKey)) return
    let restored: ResearchContextLevel | null = null
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const level = turns[i]?.contextLevel
      if (level === 'focused' || level === 'document') {
        restored = level
        break
      }
    }
    const cardsForRestore = sessionCards ?? []
    if (restored === null) {
      for (let i = cardsForRestore.length - 1; i >= 0; i -= 1) {
        const raw = (cardsForRestore[i] as { context_level?: unknown } | undefined)?.context_level
        if (raw === 'focused' || raw === 'document') {
          restored = raw
          break
        }
      }
    }
    if (restored === null) return
    const normalized = normalizeChatContextLevel(restored, allowedContextLevels)
    if (normalized === contextLevelState) return
    contextLevelBySessionRef.current.set(activeContextSessionKey, normalized)
    setContextLevelState(normalized)
  }, [
    activeContextSessionKey,
    turns,
    sessionCards,
    allowedContextLevels,
    contextLevelState,
  ])
  // #1731 HIGH-3：会话切换时恢复该会话的档位（默认 focused；能力收窄时归一
  // 为 focused 并回写，避免切到别的模型后残留越界档位）。
  useEffect(() => {
    if (activeContextSessionKey === null) return
    const stored = contextLevelBySessionRef.current.get(activeContextSessionKey) ?? 'focused'
    const normalized = normalizeChatContextLevel(stored, allowedContextLevels)
    contextLevelBySessionRef.current.set(activeContextSessionKey, normalized)
    setContextLevelState(normalized)
  }, [activeContextSessionKey, allowedContextLevels])
  // #1500 P11：交接卡只展示冻结模型的可读名；未知 id 原样回显。
  const noteContextModelLabel = useCallback(
    (modelId: string) =>
      models.find((model) => model.model_id === modelId)?.display_name ?? modelId,
    [models],
  )

  // —— 范围有效性（BEH-03：空 selected 阻断资料查询，不静默扩大范围） ——
  // #1106/D5：headed global Chat 上空 selected 的放行条件——
  // - 显式 exploration/writing：后端 D5 放行（零检索）；
  // - 自动判断（null）且 inference 能力可用：交给服务端推断（强讨论信号 →
  //   inferred exploration 放行；无强信号 → 422 scope_selected_empty 可纠正）。
  // inference off/能力未知时保持现行本地阻断；显式 document_qa 仍本地阻断。
  const scopeEmptySelected =
    scopeSnapshot.mode === 'selected' &&
    scopeSnapshot.sourceIds.length === 0 &&
    scopeSnapshot.noteIds.length === 0
  const isScopeBlockedFor = useCallback(
    (purpose: ResearchWorkPurpose | null): boolean =>
      scopeEmptySelected &&
      !(purpose === 'exploration' || purpose === 'writing') &&
      !(purpose === null && purposeInferenceAvailable),
    [scopeEmptySelected, purposeInferenceAvailable],
  )
  const scopeBlocked = isScopeBlockedFor(workPurpose)
  const scopeBlockedText = scopeBlocked ? t('research.target.composer.scopeBlocked') : null
  // #1731 R12：all+document 无具体文献可读 → 必须提示并要求改选具体文献/档位。
  const contextLevelBlocked =
    contextLevel === 'document' && scopeSnapshot.mode === 'all'
  const contextLevelBlockedText = contextLevelBlocked
    ? t('research.target.composer.contextLevel.allBlocked')
    : null

  // —— 范围 reconcile：失效选中被移除后 toast（与旧壳同一 provider 语义） ——
  const sourcesQuery = useResearchSources(projectId ?? '')
  const notesQuery = useResearchNotes(projectId ?? '')
  const { reconcileSelection } = scopeApi
  useEffect(() => {
    if (!sourcesQuery.isSuccess && !notesQuery.isSuccess) return
    const sources = sourcesQuery.data?.items ?? []
    const notes = notesQuery.data?.items ?? []
    const removed = reconcileSelection(
      sourcesQuery.isSuccess
        ? sources
            .filter(
              (source): source is ResearchSource & { source_id: string } =>
                source.source_id !== null &&
                (source.status === 'ready' || source.status === 'stale'),
            )
            .map((source) => source.source_id)
        : undefined,
      notesQuery.isSuccess ? notes.map((note) => note.note_id) : undefined,
    )
    if (removed.sourceIds.length + removed.noteIds.length > 0) {
      toast({
        title: t('research.layout.scope.modeLabel'),
        description: t('research.layout.scope.reconciled'),
      })
    }
  }, [notesQuery.data, notesQuery.isSuccess, reconcileSelection, sourcesQuery.data, sourcesQuery.isSuccess, t, toast])

  const selectionFromSnapshot = useCallback((snapshot: ResearchScopeSnapshot): ResearchChatSelection => ({
    mode: snapshot.mode,
    sourceIds: [...snapshot.sourceIds],
    noteIds: [...snapshot.noteIds],
    singleSourceId: snapshot.singleSourceId,
  }), [])

  // ── #1768 PR6：自动阅读（预检 / 主按钮 / 澄清 / 缺件 / 恢复弹窗） ──
  const autoReadingDraftText = editorSnapshot?.draftText ?? ''
  const autoReadingQueryText = autoReadingDraftText.trim()
  const autoReadingScopeKey = JSON.stringify({
    mode: scopeSnapshot.mode,
    sourceIds: scopeSnapshot.sourceIds,
    noteIds: scopeSnapshot.noteIds,
    singleSourceId: scopeSnapshot.singleSourceId,
  })
  const autoReadingInputKey = JSON.stringify({
    session: activeContextSessionKey,
    query: autoReadingDraftText,
    modelId: confirmedModelId ?? null,
    scope: autoReadingScopeKey,
  })
  autoReadingEnabledRef.current = autoReadingEnabled
  autoReadingInputKeyRef.current = autoReadingInputKey
  autoReadingDraftTextRef.current = autoReadingDraftText
  autoReadingScopeKeyRef.current = autoReadingScopeKey
  autoReadingRevisionRef.current = editorSnapshot?.revision ?? null
  const autoReadingDiagnostic =
    autoReadingPreflight !== null && autoReadingPreflight.key === autoReadingInputKey
      ? autoReadingPreflight.diagnostic
      : null
  autoReadingDiagnosticRef.current = autoReadingDiagnostic
  const autoReadingMissingList = autoReadingDiagnostic?.readingPlan?.missing ?? []
  const autoReadingShowMissing =
    autoReadingDiagnostic !== null &&
    (autoReadingDiagnostic.status === 'missing_required' || autoReadingMissingList.length > 0)
  const autoReadingDialogOpen = autoReadingDialog !== null

  const autoReadingErrorText = useCallback(
    (code: string | null): string => {
      const key = code === null ? null : AUTO_READING_ERROR_KEY_BY_CODE[code] ?? null
      return t(key ?? 'research.target.autoReading.error.preflightFailed')
    },
    [t],
  )

  const autoReadingUnavailableText = useCallback(
    (diagnostic: PreflightDiagnostic | null): string => {
      const reason = diagnostic?.reason ?? diagnostic?.cause ?? null
      if (reason === 'intent_unavailable') {
        return t('research.target.autoReading.error.intentUnavailable')
      }
      if (reason === 'service_rejected') {
        return t('research.target.autoReading.error.fullUnavailable')
      }
      return t('research.target.autoReading.error.capabilityUnavailable')
    },
    [t],
  )

  const requestAutoReadingPreflight = useCallback(
    async (args: {
      readonly sessionId: string
      readonly query: string
      readonly scope: ResearchScopeSnapshot
      readonly modelId: string
      readonly editorRevision: number | null
      readonly decisionId: string | null
      readonly signal: AbortSignal
    }): Promise<ChatPreflightResult> => {
      // check_seq 由调用方推进并显式携带（用于丢弃迟到的旧响应）。
      const checkSeq = autoReadingSeqRef.current
      const body: ChatPreflightRequestBody = {
        query: args.query,
        model_id: args.modelId,
        source_scope: buildSourceScope({
          mode: args.scope.mode,
          sourceIds: args.scope.sourceIds,
          noteIds: args.scope.noteIds,
          singleSourceId: args.scope.singleSourceId,
        }),
        note_ids: [...args.scope.noteIds],
        editor_revision: args.editorRevision,
        check_seq: checkSeq,
        ...(args.decisionId !== null && args.decisionId.length > 0
          ? { decision_id: args.decisionId }
          : {}),
      }
      return getChatPreflight(
        { projectId: projectId ?? '', sessionId: args.sessionId, body },
        { signal: args.signal },
      )
    },
    [projectId],
  )

  const storeAutoReadingSourceCost = useCallback(
    (sessionId: string, diagnostic: PreflightDiagnostic): void => {
      const bySource: Record<string, number | null> = {}
      for (const entry of diagnostic.bySource) bySource[entry.sourceId] = entry.tokens
      setSourceCostView({
        sessionId,
        status: diagnostic.status,
        unit: diagnostic.unit,
        bySource,
        missing: diagnostic.readingPlan?.missing ?? [],
        reduceBy: diagnostic.reduceBy,
      })
    },
    [],
  )

  const applyAutoReadingDiagnostic = useCallback(
    (key: string, diagnostic: PreflightDiagnostic, sessionId: string): void => {
      setAutoReadingPreflight({ key, diagnostic })
      setAutoReadingError(null)
      setAutoReadingStaleReset(false)
      storeAutoReadingSourceCost(sessionId, diagnostic)
    },
    [storeAutoReadingSourceCost],
  )

  const clearAutoReadingState = useCallback((): void => {
    autoReadingAbortRef.current?.abort()
    autoReadingAbortRef.current = null
    autoReadingDialogSeqRef.current += 1
    // 作废所有登记与已记录 outcome：禁用/切会话/切手动后的迟到结果不得再生效。
    for (const [trackedKey, tracked] of Array.from(autoReadingTrackedRef.current.entries())) {
      tracked.dispose?.()
      autoReadingTrackedRef.current.delete(trackedKey)
      clearAutoReadingOutcome(trackedKey)
    }
    for (const [trackedKey, tracked] of Array.from(autoReadingRetainedRef.current.entries())) {
      tracked.releaseLookup()
      autoReadingRetainedRef.current.delete(trackedKey)
      clearAutoReadingOutcome(trackedKey)
    }
    pendingAutoReadingClearRef.current.clear()
    consumedSubmissionOperationsRef.current.clear()
    setAutoReadingPreflight(null)
    setAutoReadingChecking(false)
    setAutoReadingFailed(false)
    setAutoReadingStaleReset(false)
    setAutoReadingNotice(null)
    setAutoReadingClarification(null)
    setAutoReadingDialog(null)
    setAutoReadingError(null)
    autoReadingClarificationRef.current = null
    autoReadingClarificationScopeRef.current = null
    pendingAutoReadingMetaRef.current = null
    setSourceCostView(null)
  }, [])

  const autoReadingPrevSessionRef = useRef<string | null>(null)
  useEffect(() => {
    autoReadingEnabledRef.current = autoReadingEnabled
    if (!autoReadingEnabled) clearAutoReadingState()
  }, [autoReadingEnabled, clearAutoReadingState])

  useEffect(() => {
    const previous = autoReadingPrevSessionRef.current
    autoReadingPrevSessionRef.current = activeContextSessionKey
    if (previous !== null && previous !== activeContextSessionKey) clearAutoReadingState()
  }, [activeContextSessionKey, clearAutoReadingState])

  useEffect(() => {
    const trackedRef = autoReadingTrackedRef.current
    const retainedRef = autoReadingRetainedRef.current
    const pendingClearRef = pendingAutoReadingClearRef.current
    const consumedOperationsRef = consumedSubmissionOperationsRef.current
    return () => {
      autoReadingAbortRef.current?.abort()
      autoReadingAbortRef.current = null
      for (const tracked of trackedRef.values()) tracked.dispose?.()
      trackedRef.clear()
      for (const tracked of retainedRef.values()) tracked.releaseLookup()
      retainedRef.clear()
      pendingClearRef.clear()
      consumedOperationsRef.clear()
      pendingAutoReadingMetaRef.current = null
      setSourceCostView(null)
    }
  }, [])

  // clarification 期间改资料：旧 clarification 标识不得复用，直接丢弃；
  // 旧提交的迟到 outcome 由消费处的 scopeKey/inputKey 校验忽略。
  useEffect(() => {
    if (autoReadingClarificationRef.current === null) return
    if (autoReadingClarificationScopeRef.current === autoReadingScopeKey) return
    autoReadingClarificationRef.current = null
    autoReadingClarificationScopeRef.current = null
    setAutoReadingClarification(null)
    setAutoReadingNotice(null)
  }, [autoReadingScopeKey])

  // 输入 / 资料 / 模型 / 会话变化后的防抖预检。
  useEffect(() => {
    if (!autoReadingEnabled) return
    if (activeRef === null || activeContextSessionKey === null) return
    if (autoReadingClarification !== null) return
    if (autoReadingDialogOpen) return
    const abortCurrent = (): void => {
      autoReadingAbortRef.current?.abort()
      autoReadingAbortRef.current = null
    }
    if (!canExecute || confirmedModelId === null || autoReadingQueryText.length === 0) {
      abortCurrent()
      setAutoReadingChecking(false)
      setAutoReadingFailed(false)
      setAutoReadingError(null)
      setAutoReadingPreflight(null)
      setAutoReadingStaleReset(false)
      setSourceCostView(null)
      return
    }
    const key = autoReadingInputKey
    const sessionId = activeRef.sessionId
    const requestSeq = (autoReadingSeqRef.current += 1)
    const decisionId = autoReadingDiagnosticRef.current?.decisionId ?? null
    const timer = setTimeout(() => {
      autoReadingTimerRef.current = null
      abortCurrent()
      const controller = new AbortController()
      autoReadingAbortRef.current = controller
      setAutoReadingChecking(true)
      setAutoReadingFailed(false)
      const query = autoReadingQueryText
      const modelId = confirmedModelId
      const revision = autoReadingRevisionRef.current
      void requestAutoReadingPreflight({
        sessionId,
        query,
        scope: scopeApi.getSnapshot(),
        modelId,
        editorRevision: revision,
        decisionId,
        signal: controller.signal,
      }).then((result) => {
        if (controller.signal.aborted) return
        if (autoReadingSeqRef.current !== requestSeq) return
        if (autoReadingInputKeyRef.current !== key) return
        if (!autoReadingEnabledRef.current) return
        setAutoReadingChecking(false)
        if (!result.ok) {
          setAutoReadingFailed(true)
          setAutoReadingError({
            key,
            message: preflightTRef.current('research.target.autoReading.error.preflightFailed'),
          })
          setSourceCostView(null)
          return
        }
        applyAutoReadingDiagnostic(key, result.diagnostic, sessionId)
      })
    }, AUTO_READING_PREFLIGHT_DEBOUNCE_MS)
    autoReadingTimerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (autoReadingTimerRef.current === timer) autoReadingTimerRef.current = null
    }
  }, [
    autoReadingEnabled,
    autoReadingQueryText,
    autoReadingInputKey,
    autoReadingClarification,
    autoReadingDialogOpen,
    autoReadingScopeKey,
    activeRef,
    activeContextSessionKey,
    canExecute,
    confirmedModelId,
    editorSnapshot?.revision,
    requestAutoReadingPreflight,
    applyAutoReadingDiagnostic,
    scopeApi,
  ])

  const visibleAutoReadingSources = useMemo(
    () =>
      (sourcesQuery.data?.items ?? []).filter(
        (source): source is ResearchSource & { source_id: string } =>
          typeof source.source_id === 'string' && source.source_id.length > 0,
      ),
    [sourcesQuery.data],
  )

  const initialAutoReadingSelection = useCallback(
    (scope: ResearchScopeSnapshot): string[] => {
      if (scope.mode === 'single') {
        return scope.singleSourceId === null ? [] : [scope.singleSourceId]
      }
      if (scope.mode === 'selected') return [...scope.sourceIds]
      return visibleAutoReadingSources.map((source) => source.source_id)
    },
    [visibleAutoReadingSources],
  )

  const buildAutoReadingTempScope = useCallback(
    (opened: ResearchScopeSnapshot, selected: readonly string[]): ResearchScopeSnapshot => {
      if (
        opened.mode === 'single' &&
        opened.singleSourceId !== null &&
        selected.includes(opened.singleSourceId)
      ) {
        return {
          mode: 'single',
          sourceIds: [...opened.sourceIds],
          noteIds: [...opened.noteIds],
          singleSourceId: opened.singleSourceId,
        }
      }
      if (opened.mode === 'all') {
        const allIds = visibleAutoReadingSources.map((source) => source.source_id)
        if (
          allIds.length > 0 &&
          allIds.every((id) => selected.includes(id)) &&
          selected.every((id) => allIds.includes(id))
        ) {
          return {
            mode: 'all',
            sourceIds: [],
            noteIds: [...opened.noteIds],
            singleSourceId: null,
          }
        }
      }
      return {
        mode: 'selected',
        sourceIds: [...selected],
        noteIds: [...opened.noteIds],
        singleSourceId: null,
      }
    },
    [visibleAutoReadingSources],
  )

  const runAutoReadingDialogPreflight = useCallback(
    (
      state: AutoReadingDialogState,
      selected: readonly string[],
      modelIdOverride?: string | null,
    ): void => {
      if (selected.length === 0) {
        // LOW-A：清空全部暂选时没有可试算的资料，不发预检也不保留旧结果；
        // apply 另行要求暂选非空，避免把空选择交给服务端后 422。
        const requestSeq = (autoReadingDialogSeqRef.current += 1)
        autoReadingSeqRef.current += 1
        autoReadingAbortRef.current?.abort()
        autoReadingAbortRef.current = null
        setAutoReadingDialog({
          ...state,
          tempSelected: [],
          requestSeq,
          decisionDropped: state.decisionDropped,
          checking: false,
          failed: false,
          tempPreflight: null,
        })
        setSourceCostView(null)
        return
      }
      const sessionId = activeRef?.sessionId ?? null
      // PR7：候选模型预检显式指定目标；未选候选时沿用当前 confirmed。
      const targetModelId =
        modelIdOverride !== undefined ? modelIdOverride : state.selectedModelId ?? confirmedModelId
      if (
        sessionId === null ||
        targetModelId === null ||
        state.openedDraftText.trim().length === 0
      ) {
        const requestSeq = (autoReadingDialogSeqRef.current += 1)
        autoReadingSeqRef.current += 1
        setAutoReadingDialog({
          ...state,
          tempSelected: [...selected],
          requestSeq,
          decisionDropped: state.decisionDropped,
          checking: false,
          failed: true,
          tempPreflight: null,
        })
        return
      }
      const scope = buildAutoReadingTempScope(state.openedScope, selected)
      const trigger = state.trigger
      const query = state.openedDraftText.trim()
      const start = (decisionId: string | null, decisionDropped: boolean): void => {
        const requestSeq = (autoReadingDialogSeqRef.current += 1)
        autoReadingSeqRef.current += 1
        autoReadingAbortRef.current?.abort()
        const controller = new AbortController()
        autoReadingAbortRef.current = controller
        setAutoReadingDialog({
          ...state,
          tempSelected: [...selected],
          requestSeq,
          decisionDropped,
          checking: true,
          failed: false,
        })
        void requestAutoReadingPreflight({
          sessionId,
          query,
          scope,
          modelId: targetModelId,
          editorRevision: state.openedRevision,
          decisionId,
          signal: controller.signal,
        }).then((result) => {
          if (controller.signal.aborted) return
          if (autoReadingDialogSeqRef.current !== requestSeq) return
          const latest = autoReadingDialogRef.current
          if (latest === null || latest.trigger !== trigger) return
          if (!result.ok) {
            // PR4 把 scope_mode 纳入 decision 的 context_identity：取消/增加资料后
            // 旧 decision_id 会 409 reading_decision_stale（或 404 not_found）。
            // 客户端丢弃旧标识，同一弹窗内重试一次无 decision_id 预检（check_seq
            // 递增，仍受 abort/seq/trigger 校验，迟到旧响应照样丢弃）。
            if (
              !decisionDropped &&
              result.code !== null &&
              AUTO_READING_DECISION_STALE_CODES.has(result.code)
            ) {
              start(null, true)
              return
            }
            setAutoReadingDialog({
              ...latest,
              decisionDropped,
              checking: false,
              failed: true,
              tempPreflight: null,
            })
            setSourceCostView(null)
            return
          }
          setAutoReadingDialog({
            ...latest,
            decisionDropped,
            checking: false,
            failed: false,
            tempPreflight: result.diagnostic,
          })
          storeAutoReadingSourceCost(sessionId, result.diagnostic)
        })
      }
      // 弹窗内试算复用已判定 decision_id（判定身份含资料选择）：若此前已丢过旧标识
      // （decisionDropped），之后切源一律不再回退 initialDiagnostic 的旧 id。
      const decisionId = state.decisionDropped
        ? null
        : state.tempPreflight?.decisionId ?? state.initialDiagnostic?.decisionId ?? null
      start(decisionId, state.decisionDropped)
    },
    [
      activeRef,
      buildAutoReadingTempScope,
      confirmedModelId,
      requestAutoReadingPreflight,
      storeAutoReadingSourceCost,
    ],
  )

  const openAutoReadingDialog = useCallback(
    (opening: AutoReadingDialogOpening): void => {
      if (!autoReadingEnabledRef.current) return
      autoReadingAbortRef.current?.abort()
      autoReadingAbortRef.current = null
      const openedScope = scopeApi.getSnapshot()
      const tempSelected = initialAutoReadingSelection(openedScope)
      const trigger = (autoReadingDialogTriggerRef.current += 1)
      const requestSeq = (autoReadingDialogSeqRef.current += 1)
      const requestedQuestion = opening.question
      if (
        requestedQuestion !== undefined &&
        (editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current) !==
          requestedQuestion
      ) {
        // 显式 question（澄清回答的 outcome）：草稿对齐到原问题，取消时可按 restoreDraft 回退。
        editor.setDraftText(requestedQuestion)
      }
      const openedDraftText = requestedQuestion ?? autoReadingDraftTextRef.current
      const next: AutoReadingDialogState = {
        description: opening.description,
        trigger,
        requestSeq,
        openedScope,
        openedDraftText,
        restoreDraft: opening.restoreDraft ?? null,
        openedRevision: autoReadingRevisionRef.current,
        initialDiagnostic: opening.preflight,
        initialMissing: opening.missing,
        tempSelected,
        tempPreflight: opening.preflight,
        decisionDropped: false,
        checking: false,
        failed: false,
        applying: false,
        selectedModelId: null,
        openedModelId: confirmedModelId ?? null,
        modelError: null,
        showReferenceHint: autoReadingHistoryRef.current,
      }
      if (opening.preflight === null || opening.missing.length > 0) {
        runAutoReadingDialogPreflight(next, tempSelected)
      } else {
        setAutoReadingDialog(next)
      }
    },
    [
      confirmedModelId,
      editor,
      initialAutoReadingSelection,
      runAutoReadingDialogPreflight,
      scopeApi,
    ],
  )

  const toggleAutoReadingDialogSource = useCallback(
    (sourceId: string): void => {
      const current = autoReadingDialogRef.current
      if (
        current === null ||
        current.applying ||
        autoReadingApplyingRef.current
      ) {
        return
      }
      const nextSelected = current.tempSelected.includes(sourceId)
        ? current.tempSelected.filter((id) => id !== sourceId)
        : [...current.tempSelected, sourceId]
      runAutoReadingDialogPreflight(current, nextSelected)
    },
    [runAutoReadingDialogPreflight],
  )

  // PR7：选择候选模型 → 立即按该目标重做弹窗容量预检（旧请求被 abort/seq 丢弃）。
  const selectAutoReadingModel = useCallback(
    (modelId: string): void => {
      const current = autoReadingDialogRef.current
      if (
        current === null ||
        current.applying ||
        autoReadingApplyingRef.current
      ) {
        return
      }
      const board = current.initialDiagnostic ?? current.tempPreflight
      const candidates = board?.fittingModels ?? []
      if (!candidates.some((candidate) => candidate.modelId === modelId)) return
      const next: AutoReadingDialogState = {
        ...current,
        selectedModelId: modelId,
        // B-F4：候选切换后旧候选的 fit 诊断立即作废（必须等新候选自己的预检）。
        tempPreflight: null,
        modelError: null,
      }
      runAutoReadingDialogPreflight(next, current.tempSelected, modelId)
    },
    [runAutoReadingDialogPreflight],
  )

  const restoreAutoReadingScope = useCallback(
    (snapshot: ResearchScopeSnapshot): void => {
      const singleBaseMode: Exclude<ResearchScopeMode, 'single'> | null =
        snapshot.mode === 'single'
          ? scopeApi.singlePin?.baseMode ?? (snapshot.sourceIds.length > 0 ? 'selected' : 'all')
          : null
      scopeApi.hydrateScope(
        {
          mode:
            snapshot.mode === 'single'
              ? singleBaseMode ?? 'all'
              : snapshot.mode === 'selected'
                ? 'selected'
                : 'all',
          sourceIds:
            snapshot.mode === 'single'
              ? [...snapshot.sourceIds]
              : snapshot.mode === 'selected'
                ? [...snapshot.sourceIds]
                : [],
          noteIds: [...snapshot.noteIds],
          singleSourceId: snapshot.singleSourceId,
        },
        activeRef?.sessionId ?? null,
      )
      for (const edit of scopeSnapshotToEditorEdits(snapshot, singleBaseMode)) {
        editor.setScope(edit)
      }
    },
    [activeRef, editor, scopeApi],
  )

  const cancelAutoReadingDialog = useCallback((): void => {
    const current = autoReadingDialogRef.current
    if (
      current === null ||
      current.applying ||
      autoReadingApplyingRef.current
    ) {
      return
    }
    autoReadingAbortRef.current?.abort()
    autoReadingAbortRef.current = null
    autoReadingDialogSeqRef.current += 1
    const latestScope = scopeApi.getSnapshot()
    if (JSON.stringify(latestScope) !== JSON.stringify(current.openedScope)) {
      restoreAutoReadingScope(current.openedScope)
    }
    const latestDraft =
      editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
    if (current.restoreDraft !== null && latestDraft === current.openedDraftText) {
      // 取消只回退自动对齐的草稿（澄清回答场景回到答案）；用户已改的新输入保留。
      editor.setDraftText(current.restoreDraft)
    }
    setAutoReadingDialog(null)
  }, [editor, restoreAutoReadingScope, scopeApi])

  const focusAutoReadingInput = useCallback((): void => {
    const focusInput = (): void => {
      if (typeof document === 'undefined') return
      const input = document.querySelector<HTMLElement>('[data-testid="chat-input"]')
      input?.focus()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusInput)
    else setTimeout(focusInput, 0)
  }, [])

  const editQuestionFromAutoReadingDialog = useCallback((): void => {
    const current = autoReadingDialogRef.current
    if (current === null || current.applying || autoReadingApplyingRef.current) return
    autoReadingAbortRef.current?.abort()
    autoReadingAbortRef.current = null
    autoReadingDialogSeqRef.current += 1
    const latestDraft =
      editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
    if (latestDraft !== current.openedDraftText) {
      // 保留原问题；不恢复澄清答案。
      editor.setDraftText(current.openedDraftText)
    }
    setAutoReadingDialog(null)
    focusAutoReadingInput()
  }, [editor, focusAutoReadingInput])

  // PR7：新对话创建后，等 editor 切到新会话首帧再回填携带的草稿（不自动发送）。
  useEffect(() => {
    const carry = pendingNewConversationCarryRef.current
    if (carry === null || activeContextSessionKey !== carry.sessionKey) return
    if (editorSnapshot === null || sessionKey(editorSnapshot.ref) !== carry.sessionKey) return
    pendingNewConversationCarryRef.current = null
    editor.setDraftText(carry.draftText)
  }, [activeContextSessionKey, editor, editorSnapshot])

  useEffect(
    () =>
      subscribeAutoReadingOutcomes(() => {
        setAutoReadingOutcomeTick((value) => value + 1)
      }),
    [],
  )

  // outcome 版本推进后消费 tracked 登记的结果（迟到/旧会话/未登记一律忽略）。
  useEffect(() => {
    if (autoReadingOutcomeTick === 0) return
    if (!autoReadingEnabledRef.current) return
    const currentSessionKey = activeContextSessionKey
    const currentScopeKey = autoReadingScopeKeyRef.current
    const currentInputKey = autoReadingInputKeyRef.current
    const currentSessionId = activeRef?.sessionId ?? null
    const candidates = [
      ...Array.from(autoReadingTrackedRef.current.entries()).map(([trackedKey, entry]) => ({
        trackedKey,
        entry,
        forget: (): void => {
          autoReadingTrackedRef.current.delete(trackedKey)
          entry.dispose?.()
        },
      })),
      ...Array.from(autoReadingRetainedRef.current.entries()).map(([trackedKey, entry]) => ({
        trackedKey,
        entry,
        forget: (): void => {
          autoReadingRetainedRef.current.delete(trackedKey)
          entry.releaseLookup()
        },
      })),
    ]
    for (const { trackedKey, entry: tracked, forget } of candidates) {
      const outcome = readAutoReadingOutcome(trackedKey)
      if (outcome === null) continue
      clearAutoReadingOutcome(trackedKey)
      if (tracked.sessionKey !== currentSessionKey) {
        forget()
        continue
      }
      // 资料/问题/模型已变：除已受理终态（lookup_service_rejected，可能已清稿）外，
      // 迟到结果按新请求丢弃，不得复用旧标识或弹旧弹窗。
      if (
        outcome.kind !== 'lookup_service_rejected' &&
        (tracked.scopeKey !== currentScopeKey || tracked.inputKey !== currentInputKey)
      ) {
        forget()
        continue
      }
      // 消费完即注销：避免登记/registry 泄漏，同一幂等键重试时可重新登记。
      forget()
      if (tracked.meta.operationId != null && tracked.meta.operationId.length > 0) {
        consumedSubmissionOperationsRef.current.add(tracked.meta.operationId)
      }
      const key = currentInputKey
      // 澄清回答提交的草稿在发送时被对齐为原问题；答案文本对应的输入键用于
      // notice/error 显示（诊断回填仍用原问题键），避免恢复答案后提示不显示。
      const answerKey =
        tracked.isClarificationAnswer && tracked.answer !== null
          ? autoReadingInputKeyForQuery(tracked.inputKey, tracked.answer)
          : key
      const noticeKey = tracked.isClarificationAnswer ? answerKey : key
      const diagnosticKey = tracked.isClarificationAnswer ? tracked.inputKey : key
      const restoreClarificationAnswer = (): void => {
        if (!tracked.isClarificationAnswer || tracked.answer === null) return
        const latestDraft =
          editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
        if (latestDraft === tracked.originalQuery) {
          editor.setDraftText(tracked.answer)
        }
      }
      const clearClarification = (): void => {
        autoReadingClarificationRef.current = null
        autoReadingClarificationScopeRef.current = null
        setAutoReadingClarification(null)
      }
      setAutoReadingChecking(false)
      setAutoReadingFailed(false)
      if (outcome.kind === 'clarification_required') {
        const clarification = outcome.clarification
        if (clarification === null) continue
        autoReadingClarificationScopeRef.current = currentScopeKey
        setAutoReadingClarification({
          clarificationId: clarification.clarificationId,
          question: clarification.question,
          originalQuery: tracked.originalQuery,
        })
        setAutoReadingNotice(null)
        setAutoReadingError(null)
        restoreClarificationAnswer()
        continue
      }
      if (outcome.kind === 'unresolved') {
        // 澄清回答提交的 200 unresolved 是终态结果：旧澄清必须先清，否则残留 answer 主按钮/旧提示。
        if (tracked.isClarificationAnswer) clearClarification()
        setAutoReadingNotice({
          key: noticeKey,
          notice: {
            kind: 'unresolved',
            title: t('research.target.autoReading.unresolved.title'),
            hint: t('research.target.autoReading.unresolved.hint'),
            question: null,
            missing: [],
          },
        })
        setAutoReadingError(null)
        restoreClarificationAnswer()
        continue
      }
      if (outcome.kind === 'lookup_service_rejected') {
        if (tracked.isClarificationAnswer) clearClarification()
        setAutoReadingNotice(null)
        setAutoReadingError({
          key: noticeKey,
          message: autoReadingErrorText(outcome.code ?? outcome.reason ?? null),
        })
        openAutoReadingDialog({
          description: 'serviceRejected',
          preflight: outcome.preflight,
          missing: outcome.missing,
          question: tracked.originalQuery,
          restoreDraft: tracked.isClarificationAnswer ? tracked.answer : null,
        })
        continue
      }
      // preflight_rejected（422 / 503）
      const code = outcome.code ?? outcome.reason ?? null
      const missing =
        outcome.missing.length > 0
          ? outcome.missing
          : outcome.preflight?.readingPlan?.missing ?? []
      const unavailableRejection =
        outcome.preflight?.status === 'unavailable' ||
        (outcome.preflight === null &&
          (code === 'research_auto_reading_full_unavailable' ||
            code === 'intent_unavailable'))
      if (unavailableRejection) {
        // 检查不可用（能力/意图/服务）不是超限：不打开容量恢复弹窗、不清澄清、
        // 不覆盖答案草稿；先回填诊断再设置具体原因（apply 会清除旧错误）。
        if (outcome.preflight !== null && currentSessionId !== null) {
          applyAutoReadingDiagnostic(diagnosticKey, outcome.preflight, currentSessionId)
        }
        // 澄清回答提交的检查不可用：保留澄清以便重试回答，恢复答案草稿并
        // 以答案文本对应的输入键挂错误，使 hint 可见（原问题键会被诊断覆盖）。
        restoreClarificationAnswer()
        setAutoReadingError({
          key: noticeKey,
          message:
            outcome.preflight !== null
              ? autoReadingUnavailableText(outcome.preflight)
              : autoReadingErrorText(code),
        })
        setAutoReadingNotice(null)
        continue
      }
      const message = autoReadingErrorText(code)
      setAutoReadingError({ key: noticeKey, message })
      // 422/503 的 detail.preflight 回填主输入区诊断（含 decision_id）：取消弹窗后
      // 主按钮按已知超限/缺资料提示，不再以空 decision_id 重新触发判定。
      if (outcome.preflight !== null && currentSessionId !== null) {
        applyAutoReadingDiagnostic(diagnosticKey, outcome.preflight, currentSessionId)
      }
      const decisionStale = code !== null && AUTO_READING_DECISION_STALE_CODES.has(code)
      if (
        decisionStale ||
        code === 'clarification_stale' ||
        code === 'clarification_expired' ||
        code === 'clarification_invalid' ||
        code === 'clarification_answer_invalid' ||
        code === 'clarification_not_found' ||
        code === 'clarification_in_progress' ||
        code === 'decision_in_progress' ||
        code === 'reading_decision_in_progress'
      ) {
        clearClarification()
        setAutoReadingNotice(null)
        if (decisionStale) {
          // F1：服务端判定旧 decision 失效/不存在（409/404）：丢弃旧诊断与成本快照，
          // 保留草稿与错误文案；下一次主动发送先做不带 decision_id 的预检，绝不复用旧 id。
          setAutoReadingPreflight(null)
          setSourceCostView(null)
          setAutoReadingStaleReset(true)
        }
        if (!code.startsWith('clarification_')) {
          restoreClarificationAnswer()
          continue
        }
      }
      // 澄清回答提交的非 clarification_* 422（如 context_limit_exceeded）同样是旧澄清终态。
      if (tracked.isClarificationAnswer) clearClarification()
      setAutoReadingNotice(null)
      if (outcome.preflight === null && missing.length === 0) {
        restoreClarificationAnswer()
        continue
      }
      const description: CapacityRecoveryDescription =
        code === 'service_rejected' || outcome.preflight?.reason === 'service_rejected'
          ? 'serviceRejected'
          : missing.length > 0
            ? 'missingRequired'
            : 'default'
      openAutoReadingDialog({
        description,
        preflight: outcome.preflight,
        missing,
        question: tracked.originalQuery,
        restoreDraft: tracked.isClarificationAnswer ? tracked.answer : null,
      })
    }
  }, [
    activeContextSessionKey,
    activeRef,
    applyAutoReadingDiagnostic,
    autoReadingErrorText,
    autoReadingUnavailableText,
    autoReadingOutcomeTick,
    editor,
    openAutoReadingDialog,
    t,
  ])

  /**
   * runSend 的自动阅读闸门：fit/unknown 放行（fit 回传 decision_id），
   * over_limit/missing/unavailable 阻断并给出 notice/dialog/hint，
   * 无有效诊断时立即预检（同一 key 判定）；clarification 等待期走回答路径。
   */
  const gateAutoReadingSend = useCallback(
    async (text: string): Promise<boolean> => {
      if (!autoReadingEnabledRef.current) return true
      if (pendingAutoReadingMetaRef.current !== null) return true
      const clarification = autoReadingClarificationRef.current
      if (clarification !== null) {
        // 澄清回答必须是实际答案：空答案/未改答案不派发、不设 pending meta。
        const answer = text.trim()
        if (answer.length === 0 || answer === clarification.originalQuery.trim()) {
          setSendError(t('research.target.autoReading.hint.answerRequired'))
          return false
        }
        pendingAutoReadingMetaRef.current = {
          decisionId: null,
          clarification: {
            clarificationId: clarification.clarificationId,
            originalQuery: clarification.originalQuery,
            answer: text,
          },
        }
        return true
      }
      const rejectDiagnostic = (diagnostic: PreflightDiagnostic): false => {
        const missing = diagnostic.readingPlan?.missing ?? []
        if (diagnostic.status === 'unavailable') {
          setSendError(autoReadingUnavailableText(diagnostic))
          return false
        }
        const missingBlocked =
          diagnostic.status === 'missing_required' || missing.length > 0
        setSendError(
          missingBlocked
            ? t('research.target.autoReading.hint.missingRequired')
            : t('research.target.autoReading.hint.overLimit'),
        )
        openAutoReadingDialog({
          description: missingBlocked ? 'missingRequired' : 'default',
          preflight: diagnostic,
          missing,
        })
        return false
      }
      const diagnostic = autoReadingDiagnosticRef.current
      if (diagnostic !== null) {
        const missing = diagnostic.readingPlan?.missing ?? []
        if (
          diagnostic.status === 'unavailable' ||
          diagnostic.status === 'over_limit' ||
          diagnostic.status === 'missing_required' ||
          missing.length > 0
        ) {
          return rejectDiagnostic(diagnostic)
        }
        pendingAutoReadingMetaRef.current = {
          decisionId: diagnostic.status === 'fit' ? diagnostic.decisionId : null,
          clarification: null,
        }
        return true
      }
      const query = text.trim()
      if (query.length === 0) {
        setSendError(t('research.target.composer.emptyDisabled'))
        return false
      }
      const sessionId = activeRef?.sessionId ?? null
      if (sessionId === null) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      const modelId = confirmedModelId
      if (modelId === null) {
        setSendError(
          blockedHint.length > 0 ? blockedHint : t('research.target.composer.modelUnavailable'),
        )
        return false
      }
      const key = autoReadingInputKeyRef.current
      autoReadingSeqRef.current += 1
      // 取消尚未触发的防抖预检，避免其稍后 abort 本次立即预检。
      if (autoReadingTimerRef.current !== null) {
        clearTimeout(autoReadingTimerRef.current)
        autoReadingTimerRef.current = null
      }
      autoReadingAbortRef.current?.abort()
      const controller = new AbortController()
      autoReadingAbortRef.current = controller
      setAutoReadingChecking(true)
      setAutoReadingFailed(false)
      const result = await requestAutoReadingPreflight({
        sessionId,
        query,
        scope: scopeApi.getSnapshot(),
        modelId,
        editorRevision: autoReadingRevisionRef.current,
        decisionId: null,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return false
      if (!autoReadingEnabledRef.current || autoReadingInputKeyRef.current !== key) {
        setAutoReadingChecking(false)
        setSendError(t('research.target.autoReading.error.inputChanged'))
        return false
      }
      setAutoReadingChecking(false)
      if (!result.ok) {
        const message = t('research.target.autoReading.error.preflightFailed')
        setAutoReadingFailed(true)
        setAutoReadingError({ key, message })
        setSourceCostView(null)
        setSendError(message)
        return false
      }
      applyAutoReadingDiagnostic(key, result.diagnostic, sessionId)
      const diagnosticAfter = result.diagnostic
      const missingAfter = diagnosticAfter.readingPlan?.missing ?? []
      if (
        diagnosticAfter.status === 'unavailable' ||
        diagnosticAfter.status === 'over_limit' ||
        diagnosticAfter.status === 'missing_required' ||
        missingAfter.length > 0
      ) {
        return rejectDiagnostic(diagnosticAfter)
      }
      pendingAutoReadingMetaRef.current = {
        decisionId: diagnosticAfter.status === 'fit' ? diagnosticAfter.decisionId : null,
        clarification: null,
      }
      return true
    },
    [
      activeRef,
      applyAutoReadingDiagnostic,
      autoReadingUnavailableText,
      blockedHint,
      confirmedModelId,
      openAutoReadingDialog,
      requestAutoReadingPreflight,
      scopeApi,
      t,
    ],
  )

  /**
   * session 模式发送（DESIGN §9.6/I4）：editor hold → flush → 快照复核 →
   * controller.send。任一步失败都释放 hold、保留输入，并给出**可见原因**
   * （不再静默 `return false`）。
   */
  const sendSession = useCallback(
    async (
      query: string,
      purpose: ResearchWorkPurpose | null,
      contextLevelOverride?: ResearchContextLevel,
      sendOptions?: {
        readonly modelId?: string | null
        readonly blockedAsUnaccepted?: boolean
      },
    ): Promise<boolean> => {
      if (chatConversation === null || chatConversation === undefined) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      if (activeRef === null) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      const targetSessionId = activeRef.sessionId
      if (!targetSessionId) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      // #1768 PR6：捕获并消费一次性的自动阅读提交元数据（决策 id / 澄清回答）。
      const pendingAutoReading = pendingAutoReadingMetaRef.current
      pendingAutoReadingMetaRef.current = null
      const isClarificationAnswer = pendingAutoReading?.clarification != null
      // #1768 PR6：澄清回答只把答案文本随澄清标识上送；用户原问题仍作为
      // query（服务端按 clarification_id 关联原问题），且草稿在提交时刻须等于 query。
      const answer = isClarificationAnswer ? query : null
      if (isClarificationAnswer) {
        const clarification = pendingAutoReading?.clarification ?? null
        if (
          clarification === null ||
          answer === null ||
          answer.trim().length === 0 ||
          answer.trim() === clarification.originalQuery.trim()
        ) {
          setSendError(t('research.target.autoReading.hint.answerRequired'))
          return false
        }
      }
      const wireQuery =
        pendingAutoReading?.clarification != null
          ? pendingAutoReading.clarification.originalQuery
          : query
      // R21/R22：捕获本次发送意图所属视图代际/控制器/takeover 序号；迟到的
      // 异步成功只能进入这一意图的通知，不能作用于之后的会话/视图。
      const sendViewGeneration = viewGenerationRef.current
      const sendTakeoverSeq = takeoverSeqRef.current
      const sendController = chatConversation
      const sendEditorController = editorControllerRef.current
      // 审查 F2：发送意图在发起时分配序号并捕获视图/身份快照；迟到成功只有在
      // 仍是当前视图且未被用户接管、且未落后于已发布通知时才可发布通知。
      const sendIntentSeq = (followTailSeqRef.current += 1)
      const sendProjectId = projectId ?? null
      const sendIdentityKey = identityKey
      const sendSessionKey = sessionKey(activeRef)
      const sendContextLevel = contextLevelOverride ?? contextLevel
      const snapshot = scopeApi.getSnapshot()
      const selection = selectionFromSnapshot(snapshot)
      const base = deriveScopeSnapshot(selection)
      const frozenScope: ResearchScopeSnapshot = {
        mode: base.mode,
        sourceIds: [...base.sourceIds],
        noteIds: [...base.noteIds],
        singleSourceId: base.singleSourceId,
      }
      // H1：raw frozenScope 保留 base IDs 用于 fresh 一致性比较；wire 归一为
      // 互斥形态（single → source_ids=[] / note_ids=[]）。
      const wireSelection = normalizeSelectionForWire(selection)
      const scopeLabel = formatScopeLabel(frozenScope, t)
      let keepErrorSilent = false
      const sent = await runGuarded(
        async (modelId) => {
          const operationId =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `op_${Date.now()}_${Math.random().toString(36).slice(2)}`
          if (isClarificationAnswer && answer !== null) {
            // PR4：澄清绑定要求 facts.query == original question；提交时刻草稿也须等于
            // wire query（答案只由 clarification_answer 上送），因此先把草稿对齐原问题。
            const currentDraft =
              editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
            if (currentDraft !== wireQuery) {
              editor.setDraftText(wireQuery)
            }
          }
          editor.hold('submit', operationId)
          const flushed = await editor.flush('submit')
          // §9.3/I4：只有已保存/无需保存才允许发送（不以旧版本发出）。
          if (flushed !== 'saved' && flushed !== 'skipped') {
            editor.release(operationId)
            setSendError(t('research.target.composer.draftNotSaved'))
            return false
          }
          const controller = editor.controller
          const fresh = controller?.getSnapshot() ?? null
          if (fresh === null || fresh.draftText !== wireQuery) {
            pendingSubmitTextRef.current = null
            editor.release(operationId)
            setSendError(t('research.target.composer.draftNotSaved'))
            return false
          }
          const freshScope: ResearchScopeSnapshot =
            fresh.singleSourceId !== null
              ? {
                  // N1：single 叠加在 selected 基础范围上时，frozenScope 保留
                  // provider 的 base sourceIds（deriveScopeSnapshot 同形），
                  // freshScope 也必须保留同一组 base IDs 才能通过一致性复核
                  // （此前强制 [] 导致「先选资料再只问此来源」永远 sendError）。
                  mode: 'single',
                  sourceIds:
                    fresh.baseScope?.mode === 'selected'
                      ? [...fresh.baseScope.sourceIds]
                      : [],
                  noteIds: [...fresh.noteIds],
                  singleSourceId: fresh.singleSourceId,
                }
              : {
                  mode: (fresh.baseScope?.mode ?? 'all') as ResearchScopeSnapshot['mode'],
                  sourceIds: fresh.baseScope !== null ? [...fresh.baseScope.sourceIds] : [],
                  noteIds: [...fresh.noteIds],
                  singleSourceId: null,
                }
          if (JSON.stringify(freshScope) !== JSON.stringify(frozenScope)) {
            pendingSubmitTextRef.current = null
            editor.release(operationId)
            // F1 可见反馈：范围在派发瞬间被改变（含 editor 保存竞态）。
            setSendError(t('research.target.composer.scopeChanged'))
            return false
          }
          // 提交时刻草稿已对齐为 wire query（澄清回答也提交原问题）；清稿结算按它比对。
          pendingSubmitTextRef.current = wireQuery
          let idempotencyKey: string
          try {
            idempotencyKey = buildSubmissionKey({
              projectId: projectId ?? '',
              ownerUserId: Number(runtimeSnapshot.viewerUserId),
              kind: 'global',
              sourceId: null,
              sessionId: targetSessionId,
              draftToken: fresh.draftToken,
            })
          } catch {
            pendingSubmitTextRef.current = null
            editor.release(operationId)
            setSendError(t('research.target.composer.sendFailed'))
            return false
          }
          // #1768 PR6：自动阅读提交登记（api 层据此附带 v1 头 / decision_id 或
          // clarification_id+answer，并记录 200 状态 / 422 / 503 诊断 outcome）。
          if (autoReadingEnabledRef.current === true) {
            const meta: AutoReadingMeta = {
              projectId: projectId ?? '',
              sessionId: targetSessionId,
              target: { kind: 'global' },
              draftToken: fresh.draftToken,
              idempotencyKey,
              decisionId: isClarificationAnswer ? null : pendingAutoReading?.decisionId ?? null,
              clarification:
                isClarificationAnswer &&
                pendingAutoReading?.clarification != null &&
                answer !== null
                  ? {
                      id: pendingAutoReading.clarification.clarificationId,
                      answer,
                    }
                  : null,
              operationId,
            }
            const dispose = registerAutoReadingSubmission(meta)
            // 新问题 / 新澄清回答 = 新逻辑操作：同会话上一逻辑操作的登记与 outcome 作废。
            for (const [trackedKey, tracked] of Array.from(autoReadingTrackedRef.current.entries())) {
              if (tracked.sessionKey === sendSessionKey && trackedKey !== idempotencyKey) {
                tracked.dispose?.()
                autoReadingTrackedRef.current.delete(trackedKey)
                clearAutoReadingOutcome(trackedKey)
              }
            }
            for (const [trackedKey, tracked] of Array.from(autoReadingRetainedRef.current.entries())) {
              if (tracked.sessionKey === sendSessionKey && trackedKey !== idempotencyKey) {
                tracked.releaseLookup()
                autoReadingRetainedRef.current.delete(trackedKey)
                clearAutoReadingOutcome(trackedKey)
              }
            }
            // 用本次发送的实际冻结范围/模型/草稿组装 key（与渲染期
            // autoReadingScopeKey/autoReadingInputKey 形状一致），避免
            // 弹窗 apply 后 restore 范围尚未重渲染时被误判为迟到结果。
            const trackedScopeKey = JSON.stringify({
              mode: frozenScope.mode,
              sourceIds: frozenScope.sourceIds,
              noteIds: frozenScope.noteIds,
              singleSourceId: frozenScope.singleSourceId,
            })
            const trackedInputKey = JSON.stringify({
              session: sendSessionKey,
              query: fresh.draftText,
              modelId: modelId ?? null,
              scope: trackedScopeKey,
            })
            autoReadingTrackedRef.current.set(idempotencyKey, {
              sessionKey: sendSessionKey,
              scopeKey: trackedScopeKey,
              inputKey: trackedInputKey,
              originalQuery: wireQuery,
              isClarificationAnswer,
              answer: isClarificationAnswer ? answer : null,
              meta,
              dispose,
            })
            pendingAutoReadingClearRef.current.set(operationId, {
              answer: isClarificationAnswer,
              idempotencyKey,
            })
          }
          pendingClearControllersRef.current.set(operationId, chatConversation)
          const result = await chatConversation.send({
            query: wireQuery,
            modelId,
            contextLevel: sendContextLevel,
            sourceIds: [...wireSelection.sourceIds],
            noteIds: [...wireSelection.noteIds],
            scope: {
              mode: wireSelection.mode,
              sourceIds: [...wireSelection.sourceIds],
              singleSourceId: wireSelection.singleSourceId,
            },
            editorRevision: fresh.revision,
            draftToken: fresh.draftToken,
            editorIntentHash: fresh.intentHash ?? '',
            idempotencyKey,
            operationId,
            // #1106（W1 PR-B）：显式用途随冻结意图一起透传；null → 省略字段
            // （自动判断，绝不发送显式 null）。controller 的 sameSubmissionIntent
            // 会把 purpose 纳入重放一致性判定（防静默改意图）。
            workPurpose: purposeInferenceAvailable === true ? purpose : null,
          })
          if (result.status !== 'ok') {
            const trackedAuto = autoReadingTrackedRef.current.get(idempotencyKey)
            const outcomeConsumed = consumedSubmissionOperationsRef.current.has(operationId)
            const outcomePending = readAutoReadingOutcome(idempotencyKey) !== null
            const hadAutoReadingOutcome =
              trackedAuto !== undefined && (outcomePending || outcomeConsumed)
            consumedSubmissionOperationsRef.current.delete(operationId)
            // api 层已同步记录 422/503/200 状态体 outcome 时保留登记，等 outcome effect 消费
            // （否则提前清掉会让弹窗/澄清丢失）；无 outcome 的普通失败才立刻作废。
            if (trackedAuto !== undefined && !hadAutoReadingOutcome) {
              trackedAuto.dispose?.()
              autoReadingTrackedRef.current.delete(idempotencyKey)
              clearAutoReadingOutcome(idempotencyKey)
            }
            pendingAutoReadingClearRef.current.delete(operationId)
            pendingSubmitTextRef.current = null
            pendingClearControllersRef.current.delete(operationId)
            editor.release(operationId)
            const blockedCode = result.status === 'blocked'
              ? result.error?.code ?? null
              : null
            const turnState = chatConversation.getSnapshot().turn?.state ?? null
            const outcomeUnknown =
              sendOptions?.blockedAsUnaccepted !== true
              && (
              blockedCode === 'replay_snapshot_unavailable'
              || blockedCode === 'duplicate_execution_confirmation_required'
              || blockedCode === 'clear_settlement_pending'
              || (
                blockedCode === 'session_busy'
                && (turnState === 'unknown'
                  || turnState === 'not_observed'
                  || turnState === 'lookup_pending')
              )
              )
            if (outcomeUnknown) {
              // 上一条消息状态未知时先查回服务端事实，避免把未知误报成模型/范围错误。
              setSendError(t('research.submission.outcomeUnknownHint'))
              void chatConversation.lookupSubmission()
            } else if (sendOptions?.blockedAsUnaccepted === true) {
              // PR7 R3/HIGH-1：switch 的本次提交 blocked 即未派发，直接按明确未受理。
              setSendError(t('research.target.composer.sendFailed'))
            } else if (hadAutoReadingOutcome) {
              // 422/503/200 状态体 outcome 由 outcome effect 呈现澄清/弹窗/notice；
              // 不把受控拒绝显示为"消息未发送"。
              setSendError(null)
              keepErrorSilent = true
            } else {
              setSendError(t('research.target.composer.sendFailed'))
            }
            if (!hadAutoReadingOutcome && isClarificationAnswer && answer !== null) {
              // 无 outcome 的真实失败：把草稿从对齐用的原问题恢复为答案（仅当草稿未再变）。
              const currentDraft =
                editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
              if (currentDraft === wireQuery) {
                editor.setDraftText(answer)
              }
            }
            return false
          }
          // D7/§9：显式用途只作用于刚派发的这一请求；下一请求回到自动判断
          // （不扩 EditorStateWire，不做会话级记忆）。
          setWorkPurposeState(null)
          const currentActive = activeRefRef.current
          const stillCurrent =
            sendIntentSeq > followTailPublishedSeqRef.current &&
            sendProjectId === projectIdRef.current &&
            sendIdentityKey === identityKeyRef.current &&
            currentActive !== null &&
            currentActive.sessionId === targetSessionId &&
            sessionKey(currentActive) === sendSessionKey &&
            sendViewGeneration === viewGenerationRef.current &&
            sendController === chatControllerRef.current &&
            sendEditorController === editorControllerRef.current &&
            sendTakeoverSeq === takeoverSeqRef.current
          if (stillCurrent) {
            followTailPublishedSeqRef.current = sendIntentSeq
            const notice: TargetFollowTailNotice = {
              seq: sendIntentSeq,
              projectId: sendProjectId,
              identityKey: sendIdentityKey,
              sessionId: targetSessionId,
              sessionKey: sendSessionKey,
              generation: sendViewGeneration,
              controller: sendController,
              editorController: sendEditorController,
              takeoverSeq: sendTakeoverSeq,
            }
            followTailNoticeRef.current = notice
            setFollowTailNotice(notice)
          }
          return true
        },
        {
          scopeLabel,
          ...(sendOptions?.modelId !== undefined ? { modelId: sendOptions.modelId } : {}),
        },
      )
      if (sent !== true) {
        // consent 取消/身份失效：runGuarded 未派发（零副作用），原因可见。
        // outcome 已消费的受控拒绝保持 sendError 为空（由 clarification/notice/弹窗呈现）。
        if (!keepErrorSilent) {
          setSendError((current) => current ?? t('research.target.composer.sendFailed'))
        }
        return false
      }
      return true
    },
    [
      activeRef,
      chatConversation,
      contextLevel,
      editor,
      identityKey,
      projectId,
      purposeInferenceAvailable,
      runGuarded,
      runtimeSnapshot.viewerUserId,
      scopeApi,
      selectionFromSnapshot,
      t,
    ],
  )

  /** legacy 发送：仅 runtime 完全不可用时的诚实回退（非嵌入/孤立渲染）。 */
  const sendLegacy = useCallback(
    async (query: string, contextLevelOverride?: ResearchContextLevel): Promise<boolean> => {
      const snapshot = scopeApi.getSnapshot()
      const selection = normalizeSelectionForWire(selectionFromSnapshot(snapshot))
      const scopeLabel = formatScopeLabel(snapshot, t)
      const idempotencyKey = newIdempotencyKey()
      const contract = c05.dispatchReady('chat') ? 'c05-v1' : 'v1'
      const sendContextLevel = contextLevelOverride ?? contextLevel
      const sent = await runGuarded(
        (modelId) => {
          sendTurn(
            query,
            selection,
            modelId,
            idempotencyKey,
            contract,
            undefined,
            sendContextLevel,
          )
          return true
        },
        { scopeLabel },
      )
      if (sent !== true) {
        setSendError((current) => current ?? t('research.target.composer.sendFailed'))
        return false
      }
      return true
    },
    [c05, contextLevel, runGuarded, scopeApi, selectionFromSnapshot, sendTurn, t],
  )

  const clearSendError = useCallback(() => setSendError(null), [])

  const runSend = useCallback(
    async (
      text: string,
      purpose: ResearchWorkPurpose | null,
      contextLevelOverride?: ResearchContextLevel,
      sendOptions?: {
        readonly modelId?: string | null
        readonly blockedAsUnaccepted?: boolean
      },
    ): Promise<boolean> => {
      const query = text
      if (query.trim().length === 0) {
        // 澄清等待期空答案直接给出可见原因（不静默吞掉）。
        if (autoReadingEnabledRef.current && autoReadingClarificationRef.current !== null) {
          setSendError(t('research.target.autoReading.hint.answerRequired'))
        }
        return false
      }
      setSendError(null)
      if (noActiveSession) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      if (sendOptions?.modelId !== undefined) {
        // A-MED1/B-F1：显式目标模型只按目标判可用性，不受旧全局 confirmed 闸门拦截。
        const targetModelId = sendOptions.modelId
        const targetExecutable =
          targetModelId !== null &&
          (canExecuteModel !== undefined
            ? canExecuteModel(targetModelId)
            : canExecute)
        if (!targetExecutable) {
          setSendError(t('research.target.composer.modelUnavailable'))
          return false
        }
      } else {
        if (!canExecute) {
          setSendError(blockedHint.length > 0 ? blockedHint : t('research.target.composer.modelUnavailable'))
          return false
        }
        if (!confirmedModelId) {
          setSendError(t('research.target.composer.modelUnavailable'))
          return false
        }
      }
      // 空 selected 的放行与本次**实际派发**的 purpose 同源判定（而非上一次
      // 渲染的 state），保证「改为探索讨论并重发」在状态提交前也能正确放行。
      if (isScopeBlockedFor(purpose)) {
        setSendError(t('research.target.composer.scopeBlocked'))
        return false
      }
      const effectiveSendLevel = contextLevelOverride ?? contextLevel
      if (effectiveSendLevel === 'document' && scopeSnapshot.mode === 'all') {
        setSendError(
          contextLevelBlockedText ?? t('research.target.composer.contextLevel.allBlocked'),
        )
        return false
      }
      if (sessionRuntime === null) return sendLegacy(query, effectiveSendLevel)
      const autoReadingAllowed = await gateAutoReadingSend(query)
      if (!autoReadingAllowed) {
        pendingAutoReadingMetaRef.current = null
        return false
      }
      // LOW-5：gate 放行后 sendSession 可能在消费 meta 前早退（无会话/澄清校验失败），
      // 用 finally 兜底清空 pending meta，避免脏 decision/澄清答案带到下一次提交。
      try {
        return await sendSession(query, purpose, effectiveSendLevel, sendOptions)
      } finally {
        pendingAutoReadingMetaRef.current = null
      }
    },
    [
      blockedHint,
      canExecute,
      canExecuteModel,
      confirmedModelId,
      contextLevelBlockedText,
      contextLevel,
      gateAutoReadingSend,
      isScopeBlockedFor,
      noActiveSession,
      scopeSnapshot.mode,
      sendLegacy,
      sendSession,
      sessionRuntime,
      t,
    ],
  )

  const send = useCallback(
    (text: string): Promise<boolean> => runSend(text, workPurpose),
    [runSend, workPurpose],
  )

  /**
   * #1106/D6/D7：带显式 purpose 的重发（422 `scope_selected_empty` 的
   * 「改为探索讨论」纠正动作）。先落 UI 状态再以同一文本派发；旧回答/历史
   * 不重写。422 为零写入（无受理行），重发不会产生同键不同 purpose 的 409；
   * 成功后 editor 清稿会轮换 draft token（新请求身份），失败保留输入。
   */
  const sendWithPurpose = useCallback(
    async (text: string, purpose: ResearchWorkPurpose | null): Promise<boolean> => {
      setWorkPurposeState(purpose)
      return runSend(text, purpose)
    },
    [runSend],
  )

  const sendWithContextLevel = useCallback(
    (text: string, level: ResearchContextLevel | null): Promise<boolean> => {
      const normalized =
        level === null ? contextLevel : normalizeChatContextLevel(level, allowedContextLevels)
      return runSend(text, workPurpose, normalized)
    },
    [allowedContextLevels, contextLevel, runSend, workPurpose],
  )

  /**
   * #1731 HIGH-2：错误卡 Retry——优先按 turnId 走 controller.retryTerminal
   * （沿用控制器内冻结档位/范围/用途）；历史/恢复轮（不在控制器）用行携带的
   * 冻结 contextLevel/scopeSnapshot 显式重发（同一档位/范围，不读 composer
   * 当前选择、不落 onSend stub）；两者都不可用时明确失败（面板不渲染按钮）。
   */
  const retryTurn = useCallback(
    async (
      retryText: string,
      turn?: ResearchChatTurn | null,
    ): Promise<boolean> => {
      if (chatConversation === null || chatConversation === undefined) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      if (activeRef === null) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      const targetSessionId = activeRef.sessionId
      if (!targetSessionId) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      const query = retryText
      if (query.trim().length === 0) return false
      setSendError(null)
      if (!canExecute) {
        setSendError(blockedHint.length > 0 ? blockedHint : t('research.target.composer.modelUnavailable'))
        return false
      }
      if (!confirmedModelId) {
        setSendError(t('research.target.composer.modelUnavailable'))
        return false
      }
      const targetTurn = turn ?? null
      const targetScope: ResearchScopeSnapshot | null =
        targetTurn?.scopeSnapshot === null || targetTurn?.scopeSnapshot === undefined
          ? null
          : {
              mode: targetTurn.scopeSnapshot.mode,
              sourceIds: [...targetTurn.scopeSnapshot.sourceIds],
              noteIds: [...targetTurn.scopeSnapshot.noteIds],
              singleSourceId: targetTurn.scopeSnapshot.singleSourceId,
            }
      const controllerSnapshot = chatConversation.getSnapshot()
      const controllerTarget =
        targetTurn === null
          ? controllerSnapshot.turn
          : controllerSnapshot.turn?.identity.turnId === targetTurn.id
            ? controllerSnapshot.turn
            : controllerSnapshot.history.find(
                (candidate) => candidate.identity.turnId === targetTurn.id,
              ) ?? null
      const inController = targetTurn !== null && controllerTarget !== null
      const targetTurnId = inController ? targetTurn.id : undefined
      const explicitFrozenResend = targetTurnId === undefined && targetScope !== null
      if (targetTurn !== null && targetTurnId === undefined && !explicitFrozenResend) {
        // 无法定位控制器 turn 且无冻结范围：不静默用当前选择兜底。
        setSendError(t('research.target.composer.sendFailed'))
        return false
      }
      if (inController || (targetTurn === null && controllerTarget !== null)) {
        // 实际走 controller.retryTerminal：运行时使用 controller target 的
        // 冻结范围/档位，必须校验真实目标而不是展示 turn。
        if (!isRetryableControllerTurn(controllerTarget)) {
          setSendError(t('research.target.composer.sendFailed'))
          return false
        }
      } else if (targetTurn !== null && targetTurnId === undefined) {
        // #1731 R1-Retry：恢复轮不经过控制器冻结事实。展示用快照缺少可信
        // wire 身份时（selected 带 document_id、workspace/未知档位）本地拒绝，
        // 绝不按当前选择或畸形值重发。
        if (
          targetTurn.contextLevel !== 'focused'
          && targetTurn.contextLevel !== 'document'
        ) {
          setSendError(t('research.target.composer.sendFailed'))
          return false
        }
        if (targetScope === null || !isRestorableScopeSnapshot(targetScope)) {
          setSendError(t('research.target.composer.sendFailed'))
          return false
        }
      }
      const targetLevel: ResearchContextLevel =
        targetTurn?.contextLevel === 'document' ? 'document' : 'focused'
      const scopeLabel = formatScopeLabel(
        explicitFrozenResend && targetScope !== null
          ? targetScope
          : scopeApi.getSnapshot(),
        t,
      )
      const sent = await runGuarded(
        async (modelId) => {
          const operationId =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `op_${Date.now()}_${Math.random().toString(36).slice(2)}`
          editor.hold('submit', operationId)
          const flushed = await editor.flush('submit')
          if (flushed !== 'saved' && flushed !== 'skipped') {
            editor.release(operationId)
            setSendError(t('research.target.composer.draftNotSaved'))
            return false
          }
          const fresh = editor.controller?.getSnapshot() ?? null
          if (fresh === null) {
            editor.release(operationId)
            setSendError(t('research.target.composer.draftNotSaved'))
            return false
          }
          let idempotencyKey: string
          try {
            idempotencyKey = buildSubmissionKey({
              projectId: projectId ?? '',
              ownerUserId: Number(runtimeSnapshot.viewerUserId),
              kind: 'global',
              sourceId: null,
              sessionId: targetSessionId,
              draftToken: fresh.draftToken,
            })
          } catch {
            editor.release(operationId)
            setSendError(t('research.target.composer.sendFailed'))
            return false
          }
          // 重试的 query 来自已失败轮；清稿判定仅在当前草稿文本仍等于该
          // query 时才可能成立（用户已输入新内容时不误清）。
          pendingSubmitTextRef.current = fresh.draftText === query ? query : null
          pendingClearControllersRef.current.set(operationId, chatConversation)
          if (explicitFrozenResend && targetScope !== null) {
            // #1731 HIGH-2：历史/恢复轮不在控制器——以行冻结的档位/范围
            // 显式重发（与提交时 wire 同形；不改用当前 composer 选择）。
            if (targetLevel === 'document' && targetScope.mode === 'all') {
              editor.release(operationId)
              setSendError(t('research.target.composer.contextLevel.allBlocked'))
              return false
            }
            const wireSelection = normalizeSelectionForWire(
              selectionFromSnapshot(targetScope),
            )
            const result = await chatConversation.send({
              query,
              modelId,
              contextLevel: targetLevel,
              sourceIds: [...wireSelection.sourceIds],
              noteIds: [...wireSelection.noteIds],
              scope: {
                mode: wireSelection.mode,
                sourceIds: [...wireSelection.sourceIds],
                singleSourceId: wireSelection.singleSourceId,
              },
              editorRevision: fresh.revision,
              draftToken: fresh.draftToken,
              editorIntentHash: fresh.intentHash ?? '',
              idempotencyKey,
              operationId,
              workPurpose:
                purposeInferenceAvailable === true
                  ? (targetTurn?.workPurpose ?? null)
                  : null,
            })
            if (result.status !== 'ok') {
              pendingSubmitTextRef.current = null
              pendingClearControllersRef.current.delete(operationId)
              editor.release(operationId)
              const blockedCode =
                result.status === 'blocked' ? result.error?.code ?? null : null
              if (
                blockedCode === 'replay_snapshot_unavailable'
                || blockedCode === 'duplicate_execution_confirmation_required'
                || blockedCode === 'clear_settlement_pending'
              ) {
                setSendError(t('research.submission.outcomeUnknownHint'))
                void chatConversation.lookupSubmission()
              } else {
                setSendError(t('research.target.composer.sendFailed'))
              }
              return false
            }
            return true
          }
          const result = await chatConversation.retryTerminal({
            query,
            modelId,
            editorRevision: fresh.revision,
            draftToken: fresh.draftToken,
            editorIntentHash: fresh.intentHash ?? '',
            idempotencyKey,
            operationId,
            ...(targetTurnId !== undefined ? { turnId: targetTurnId } : {}),
          })
          if (result.status !== 'ok') {
            pendingSubmitTextRef.current = null
            pendingClearControllersRef.current.delete(operationId)
            editor.release(operationId)
            setSendError(t('research.target.composer.sendFailed'))
            return false
          }
          return true
        },
        { scopeLabel },
      )
      if (sent !== true) {
        setSendError((current) => current ?? t('research.target.composer.sendFailed'))
        return false
      }
      return true
    },
    [
      activeRef,
      blockedHint,
      canExecute,
      chatConversation,
      confirmedModelId,
      editor,
      projectId,
      purposeInferenceAvailable,
      runGuarded,
      runtimeSnapshot.viewerUserId,
      scopeApi,
      selectionFromSnapshot,
      t,
    ],
  )

  /**
   * #1731 HIGH-2：target 错误轮是否可真正重试——控制器内有该 turn，或行携带
   * 冻结范围与档位（可显式重发）；否则面板隐藏 Retry，不落 onSend stub。
   */
  const canRetryTurn = useCallback(
    (turn: ResearchChatTurn): boolean => {
      if (turn.scopeSnapshot === null) return false
      const controllerSnapshot = chatConversation?.getSnapshot() ?? null
      const controllerTarget =
        controllerSnapshot === null
          ? null
          : controllerSnapshot.turn?.identity.turnId === turn.id
            ? controllerSnapshot.turn
            : controllerSnapshot.history.find(
                (candidate) => candidate.identity.turnId === turn.id,
              ) ?? null
      if (controllerTarget !== null) {
        return isRetryableControllerTurn(controllerTarget)
      }
      if (turn.contextLevel !== 'focused' && turn.contextLevel !== 'document') {
        return false
      }
      // #1731 R1-Retry：非控制器恢复轮只能重放能证明 wire 同形的范围快照。
      return isRestorableScopeSnapshot(turn.scopeSnapshot)
    },
    [chatConversation],
  )

  /**
   * #1731 HIGH-1：提交状态卡的人工重试（outcome_unknown / terminal failed）——
   * 复用活动 turn 已冻结的档位/范围/正文，经 retryTurn 走 controller 通路
   * （刷新/查回后仍带原档位，不降级 focused、不读当前选择）。
   */
  const retrySubmission = useCallback(async (): Promise<boolean> => {
    const snapshot = chatConversation?.getSnapshot() ?? null
    const live = snapshot?.turn ?? null
    if (live === null) return false
    if (live.state !== 'terminal' && live.state !== 'unknown') return false
    const target: ResearchChatTurn = {
      id: live.identity.turnId,
      role: 'user',
      content: live.query,
      thinking: '',
      citations: [],
      usage: null,
      resolvedMode: null,
      status: 'error',
      reconnectCount: 0,
      errorCode: live.errorCode,
      errorMessage: live.errorMessage,
      coverageJobId: null,
      scopeSnapshot:
        live.scopeSnapshot === null
          ? null
          : {
              mode: live.scopeSnapshot.mode,
              sourceIds: [...live.scopeSnapshot.sourceIds],
              noteIds: [...(live.scopeSnapshot.noteIds ?? [])],
              singleSourceId: live.scopeSnapshot.singleSourceId,
            },
      serverMessageId: null,
      generationId: live.identity.generationId,
      contextLevel: live.contextLevel,
    }
    return retryTurn(live.query, target)
  }, [chatConversation, retryTurn])

  const openSession = useCallback(
    (ref: ResearchSessionRef): boolean => {
      // 打开已有会话：服务端 editor-state 为权威，不视为 fresh 新会话。
      freshSessionKeyRef.current = null
      return activate(ref)
    },
    [activate],
  )

  const create = sessions.create
  const newSession = useCallback(async () => {
    const created = await create()
    if (created) {
      freshSessionKeyRef.current = sessionKey(created.ref)
      hydratedSessionKeyRef.current = null
      // Issue #1731（F2）：新会话（无服务端快照）才使用本地范围偏好。
      scopeApi.restoreLocalPreferences()
      activate(created.ref)
      // BEH-02：新对话不继承单篇限定（显式核验会话身份，与旧壳一致）。
      scopeApi.bindSession(created.ref.sessionId)
    }
  }, [activate, create, scopeApi])

  const pinSingleSource = useCallback(
    (sourceId: string): boolean => {
      if (activeRef === null) return false
      scopeApi.setSingle(sourceId, activeRef.sessionId)
      return true
    },
    [activeRef, scopeApi],
  )

  /**
   * PR7：新建对话并把当前草稿与资料范围带入新会话（不自动发送）。
   * 失败时不切换会话、不清空草稿/范围；应用级 applying 同步互斥。
   */
  const runNewConversation = useCallback(
    async (options?: { onFailed?: () => void }): Promise<boolean> => {
    if (autoReadingApplyingRef.current) return false
    autoReadingApplyingRef.current = true
    const carriedDraft =
      editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
    const carriedScope = scopeApi.getSnapshot()
    const previousActiveRef = activeRefRef.current
    const previousFreshKey = freshSessionKeyRef.current
    const previousHydratedKey = hydratedSessionKeyRef.current
    const previousCarry = pendingNewConversationCarryRef.current
    let scopeHydrated = false
    let activatedNew = false
    try {
      let created: Awaited<ReturnType<typeof create>> = null
      try {
        created = await create()
      } catch {
        created = null
      }
      if (!created) {
        options?.onFailed?.()
        return false
      }
      const nextSessionKey = sessionKey(created.ref)
      try {
        // 先置位：hydrateScope 可能已部分写入后抛错，失败时仍需恢复原范围。
        scopeHydrated = true
        scopeApi.hydrateScope(
          {
            mode:
              carriedScope.mode === 'single'
                ? scopeApi.singlePin?.baseMode ??
                  (carriedScope.sourceIds.length > 0 ? 'selected' : 'all')
                : carriedScope.mode === 'selected'
                  ? 'selected'
                  : 'all',
            sourceIds: [...carriedScope.sourceIds],
            noteIds: [...carriedScope.noteIds],
            singleSourceId: carriedScope.singleSourceId,
          },
          created.ref.sessionId,
        )
        freshSessionKeyRef.current = nextSessionKey
        hydratedSessionKeyRef.current = null
        pendingNewConversationCarryRef.current = {
          sessionKey: nextSessionKey,
          draftText: carriedDraft,
        }
        const activated = activate(created.ref)
        if (!activated) throw new Error('activate_failed')
        activatedNew = true
        scopeApi.bindSession(created.ref.sessionId)
        return true
      } catch {
        // B-F5：任一步失败都回滚已改变的状态：切回旧会话、恢复范围/草稿携带、
        // 还原 fresh/hydrated 标记；绝不留下半切换状态。
        if (activatedNew) {
          try {
            activate(previousActiveRef)
          } catch {
            // 切换回来失败时不再抛出，交由调用方显示可重试错误。
          }
        }
        if (scopeHydrated) {
          try {
            restoreAutoReadingScope(carriedScope)
          } catch {
            // 范围恢复失败不掩盖错误提示。
          }
        }
        freshSessionKeyRef.current = previousFreshKey
        hydratedSessionKeyRef.current = previousHydratedKey
        pendingNewConversationCarryRef.current = previousCarry
        options?.onFailed?.()
        return false
      }
    } finally {
      autoReadingApplyingRef.current = false
    }
    },
    [activate, create, editor, restoreAutoReadingScope, scopeApi],
  )

  /**
   * G1：主按钮「新对话」——失败经既有 sendError 可见通道显示并允许重试；
   * 应用级或弹窗 applying 在途时忽略重复点击，不并发创建也不误报失败。
   */
  const startNewConversationFromPrimary = useCallback((): void => {
    if (autoReadingApplyingRef.current || autoReadingDialogRef.current?.applying) {
      return
    }
    setSendError(null)
    void runNewConversation({
      onFailed: () => {
        setSendError(t('research.target.capacityRecovery.newConversationFailed'))
      },
    }).then((created) => {
      if (created) setSendError(null)
    })
  }, [runNewConversation, t])

  /**
   * PR7：切换模型并发送（switch_model）。
   * 保存目标模型 → 恢复暂选范围/问题 → 以目标模型发送一次。
   * 保存失败：不发送，可手动重试；明确未受理：回写旧模型、恢复打开前范围、
   * 保留草稿、不自动重发。
   */
  const switchAutoReadingModelAndSend = useCallback((): void => {
    const current = autoReadingDialogRef.current
    if (
      current === null ||
      current.applying ||
      autoReadingApplyingRef.current
    ) {
      return
    }
    if (current.checking || current.failed) return
    const rootBoard = current.initialDiagnostic ?? current.tempPreflight
    const effectiveActions = effectivePreflightActions(rootBoard)
    if (!effectiveActions.includes('switch_model')) return
    const targetModelId = current.selectedModelId
    if (targetModelId === null) return
    const candidate = (rootBoard?.fittingModels ?? []).find(
      (option) => option.modelId === targetModelId,
    )
    if (!candidate) return
    // B-F4：只接受当前候选自己的预检结果，绝不回退 initialDiagnostic/旧候选诊断。
    const switchDiagnostic = current.tempPreflight
    if (switchDiagnostic === null || switchDiagnostic.status !== 'fit') return
    if ((switchDiagnostic.readingPlan?.missing ?? []).length > 0) return
    if (canExecuteModel !== undefined) {
      if (!canExecuteModel(targetModelId)) return
    } else if (targetModelId === confirmedModelId && !canExecute) {
      return
    }
    const prevModelId = current.openedModelId
    const openedScope = current.openedScope
    const openedDraftText = current.openedDraftText
    const trigger = current.trigger
    autoReadingApplyingRef.current = true
    setAutoReadingDialog({ ...current, applying: true, modelError: null })
    void (async () => {
      try {
        try {
          await saveModelPreference(targetModelId)
        } catch {
          const latest = autoReadingDialogRef.current
          if (latest !== null && latest.trigger === trigger) {
            setAutoReadingDialog({
              ...latest,
              applying: false,
              modelError: t('research.target.capacityRecovery.modelSaveFailed'),
            })
          }
          return
        }
        let ok = false
        try {
          const nextScope = buildAutoReadingTempScope(openedScope, current.tempSelected)
          restoreAutoReadingScope(nextScope)
          pendingAutoReadingMetaRef.current = {
            decisionId: switchDiagnostic.decisionId,
            clarification: null,
          }
          const latestDraft =
            editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
          if (latestDraft !== openedDraftText) {
            editor.setDraftText(openedDraftText)
          }
          ok = await runSend(openedDraftText, workPurpose, undefined, {
            modelId: targetModelId,
            blockedAsUnaccepted: true,
          })
        } catch {
          ok = false
        } finally {
          pendingAutoReadingMetaRef.current = null
        }
        if (ok) {
          autoReadingDialogSeqRef.current += 1
          autoReadingAbortRef.current?.abort()
          autoReadingAbortRef.current = null
          setAutoReadingDialog(null)
          return
        }
        // 明确未受理：把 confirmed 回写旧模型（失败不谎称一致），恢复打开前范围，
        // 草稿保持原问题；不自动重发。
        let restored = true
        try {
          if (restoreConfirmedModel !== undefined) {
            restored = await restoreConfirmedModel(prevModelId)
          }
        } catch {
          restored = false
        }
        try {
          restoreAutoReadingScope(openedScope)
        } catch {
          // 范围恢复失败不掩盖模型恢复错误，也不得让 applyingRef 永久挂死。
        }
        const latest = autoReadingDialogRef.current
        if (latest !== null && latest.trigger === trigger) {
          setAutoReadingDialog({
            ...latest,
            applying: false,
            selectedModelId: null,
            tempPreflight: null,
            checking: false,
            failed: false,
            modelError: restored
              ? t('research.target.composer.sendFailed')
              : t('research.target.capacityRecovery.modelRestoreFailed'),
          })
        }
      } finally {
        autoReadingApplyingRef.current = false
      }
    })()
  }, [
    buildAutoReadingTempScope,
    canExecute,
    canExecuteModel,
    confirmedModelId,
    editor,
    restoreAutoReadingScope,
    restoreConfirmedModel,
    runSend,
    saveModelPreference,
    t,
    workPurpose,
  ])

  /** PR7：弹窗内的「新对话」动作——创建成功即关弹窗，失败保留弹窗与选择。 */
  const newConversationFromAutoReadingDialog = useCallback((): void => {
    const current = autoReadingDialogRef.current
    if (
      current === null ||
      current.applying ||
      current.checking ||
      current.failed
    ) {
      return
    }
    if (autoReadingApplyingRef.current) return
    const rootBoard = current.initialDiagnostic ?? current.tempPreflight
    if (!effectivePreflightActions(rootBoard).includes('new_conversation')) return
    setAutoReadingDialog({ ...current, applying: true, modelError: null })
    void runNewConversation().then((created) => {
      if (created) {
        autoReadingDialogSeqRef.current += 1
        autoReadingAbortRef.current?.abort()
        autoReadingAbortRef.current = null
        setAutoReadingDialog(null)
        return
      }
      const latest = autoReadingDialogRef.current
      if (latest !== null && latest.trigger === current.trigger) {
        setAutoReadingDialog({
          ...latest,
          applying: false,
          modelError: t('research.target.capacityRecovery.newConversationFailed'),
        })
      }
    })
  }, [runNewConversation, t])

  const applyAutoReadingDialog = useCallback((): void => {
    const current = autoReadingDialogRef.current
    if (
      current === null ||
      current.applying ||
      current.checking ||
      current.failed ||
      autoReadingApplyingRef.current
    ) {
      return
    }
    const rootBoard = current.initialDiagnostic ?? current.tempPreflight
    if (!effectivePreflightActions(rootBoard).includes('adjust_sources')) return
    if (current.selectedModelId !== null) return
    if (current.tempSelected.length === 0) return
    const diagnostic = current.tempPreflight
    if (diagnostic === null) return
    const isFit = diagnostic.status === 'fit'
    // H1：409/404 后丢弃旧 decision_id 并以无 decision 重试；PR4 该路径返回
    // 200 unknown —— 视作新操作，允许 apply（服务端在提交时首次判定）。
    const isDroppedUnknown = current.decisionDropped && diagnostic.status === 'unknown'
    if (!isFit && !isDroppedUnknown) return
    if ((diagnostic.readingPlan?.missing ?? []).length > 0) return
    const nextScope = buildAutoReadingTempScope(current.openedScope, current.tempSelected)
    restoreAutoReadingScope(nextScope)
    pendingAutoReadingMetaRef.current = {
      decisionId: isFit ? diagnostic.decisionId : null,
      clarification: null,
    }
    const latestDraft =
      editor.controller?.getSnapshot()?.draftText ?? autoReadingDraftTextRef.current
    if (latestDraft !== current.openedDraftText) {
      // apply 以弹窗问题文本提交；草稿被用户改动时先对齐。
      editor.setDraftText(current.openedDraftText)
    }
    setAutoReadingDialog({ ...current, applying: true, failed: false })
    autoReadingApplyingRef.current = true
    const failApply = (): void => {
      autoReadingApplyingRef.current = false
      pendingAutoReadingMetaRef.current = null
      const latest = autoReadingDialogRef.current
      if (latest !== null && latest.trigger === current.trigger) {
        setAutoReadingDialog({ ...latest, applying: false, failed: true })
      }
    }
    void send(current.openedDraftText).then(
      (ok) => {
        autoReadingApplyingRef.current = false
        if (ok) {
          autoReadingDialogSeqRef.current += 1
          autoReadingAbortRef.current?.abort()
          autoReadingAbortRef.current = null
          setAutoReadingDialog(null)
          return
        }
        pendingAutoReadingMetaRef.current = null
        const latest = autoReadingDialogRef.current
        if (latest !== null && latest.trigger === current.trigger) {
          setAutoReadingDialog({ ...latest, applying: false, failed: true })
        }
      },
      () => {
        failApply()
      },
    )
  }, [buildAutoReadingTempScope, editor, restoreAutoReadingScope, send])

  const autoReadingStoredNotice =
    autoReadingNotice !== null && autoReadingNotice.key === autoReadingInputKey
      ? autoReadingNotice.notice
      : null
  const autoReadingMatchedError =
    autoReadingError !== null && autoReadingError.key === autoReadingInputKey
      ? autoReadingError.message
      : null
  const autoReadingClarificationNotice: TargetAutoReadingNotice | null =
    autoReadingClarification !== null
      ? {
          kind: 'clarification',
          title: t('research.target.autoReading.clarification.title'),
          hint: t('research.target.autoReading.clarification.hint'),
          question: autoReadingClarification.question,
          missing: [],
        }
      : null
  const autoReadingMissingNotice: TargetAutoReadingNotice | null =
    autoReadingEnabled && autoReadingShowMissing && autoReadingClarification === null
      ? {
          kind: 'missing',
          title: t('research.target.autoReading.missing.title'),
          hint: t('research.target.autoReading.missing.hint'),
          question: null,
          missing: autoReadingMissingList,
        }
      : null
  const autoReadingNoticeProjection = autoReadingEnabled
    ? autoReadingClarificationNotice ?? autoReadingStoredNotice ?? autoReadingMissingNotice
    : null

  const autoReadingModelBlocked = !canExecute
    ? blockedHint.length > 0
      ? blockedHint
      : t('research.target.composer.modelUnavailable')
    : null
  const autoReadingSendBlocked =
    autoReadingModelBlocked ??
    scopeBlockedText ??
    (autoReadingQueryText.length === 0
      ? t('research.target.composer.emptyDisabled')
      : isStreaming
        ? t('research.errors.generationInProgress')
        : null)

  const autoReadingPrimary: TargetAutoReadingPrimary = (() => {
    const disabledPrimary = (
      kind: TargetAutoReadingPrimary['kind'],
      label: string,
      reason: string | null,
    ): TargetAutoReadingPrimary => ({
      kind,
      label,
      disabled: true,
      reason,
      onActivate: () => {},
    })
    if (!autoReadingEnabled) {
      return disabledPrimary('send', t('research.target.autoReading.primary.send'), null)
    }
    if (autoReadingClarification !== null) {
      // P5：澄清等待期不改写原问题为答案——草稿仍等于原问题时视为尚未作答。
      const answerUnchanged =
        autoReadingQueryText.trim() === autoReadingClarification.originalQuery.trim()
      const answerBlocked =
        autoReadingQueryText.length === 0 || answerUnchanged
          ? t('research.target.autoReading.hint.answerRequired')
          : autoReadingModelBlocked ??
            (isStreaming ? t('research.errors.generationInProgress') : null)
      return {
        kind: 'answer',
        label: t('research.target.autoReading.primary.answer'),
        disabled: answerBlocked !== null,
        reason: answerBlocked,
        onActivate: () => {
          void send(autoReadingDraftTextRef.current)
        },
      }
    }
    if (autoReadingQueryText.length === 0) {
      return disabledPrimary(
        'send',
        t('research.target.autoReading.primary.send'),
        t('research.target.composer.emptyDisabled'),
      )
    }
    if (autoReadingChecking) {
      return disabledPrimary(
        'checking',
        t('research.target.autoReading.primary.send'),
        t('research.target.autoReading.hint.checking'),
      )
    }
    if (autoReadingFailed) {
      return disabledPrimary(
        'unavailable',
        t('research.target.autoReading.primary.unavailable'),
        t('research.target.autoReading.error.preflightFailed'),
      )
    }
    if (autoReadingDiagnostic === null) {
      if (autoReadingStaleReset && autoReadingMatchedError !== null) {
        // F1：decision 失效后旧诊断已清；主按钮保持可再次发送（hint 仍显示失效原因），
        // gate 会先做一次不带 decision_id 的即时预检（PR4 返回 unknown 后提交）。
        const disabled = autoReadingSendBlocked !== null
        return {
          kind: 'send',
          label: t('research.target.autoReading.primary.send'),
          disabled,
          reason: disabled ? autoReadingSendBlocked : null,
          onActivate: () => {
            void send(autoReadingDraftTextRef.current)
          },
        }
      }
      return disabledPrimary(
        'checking',
        t('research.target.autoReading.primary.send'),
        t('research.target.autoReading.hint.checking'),
      )
    }
    if (
      autoReadingShowMissing ||
      autoReadingDiagnostic.status === 'over_limit'
    ) {
      const isMissing =
        autoReadingDiagnostic.status === 'missing_required' ||
        autoReadingMissingList.length > 0
      const blockReason = isMissing
        ? t('research.target.autoReading.hint.missingRequired')
        : t('research.target.autoReading.hint.overLimit')
      const actions = effectivePreflightActions(autoReadingDiagnostic)
      // 契约：按有效动作优先级显示主按钮：adjust_sources → switch_model →
      // new_conversation → edit_question；无可用动作时禁用并给通用提示。
      if (actions.includes('adjust_sources')) {
        return {
          kind: 'adjust_sources',
          label: t('research.target.autoReading.primary.adjustSources'),
          disabled: false,
          reason: blockReason,
          onActivate: () => {
            openAutoReadingDialog({
              description: isMissing ? 'missingRequired' : 'default',
              preflight: autoReadingDiagnosticRef.current,
              missing: autoReadingDiagnosticRef.current?.readingPlan?.missing ?? [],
            })
          },
        }
      }
      if (actions.includes('switch_model')) {
        return {
          kind: 'switch_model',
          label: t('research.target.autoReading.primary.switchModel'),
          disabled: false,
          reason: blockReason,
          onActivate: () => {
            openAutoReadingDialog({
              description: isMissing ? 'missingRequired' : 'default',
              preflight: autoReadingDiagnosticRef.current,
              missing: autoReadingDiagnosticRef.current?.readingPlan?.missing ?? [],
            })
          },
        }
      }
      if (actions.includes('new_conversation')) {
        return {
          kind: 'new_conversation',
          label: t('research.target.autoReading.primary.newConversation'),
          disabled: false,
          reason: blockReason,
          onActivate: () => {
            startNewConversationFromPrimary()
          },
        }
      }
      if (actions.includes('edit_question')) {
        return {
          kind: 'edit_question',
          label: t('research.target.autoReading.primary.editQuestion'),
          disabled: false,
          reason: blockReason,
          onActivate: focusAutoReadingInput,
        }
      }
      return disabledPrimary(
        'unavailable',
        t('research.target.autoReading.primary.unavailable'),
        t('research.target.autoReading.hint.unavailable'),
      )
    }
    if (autoReadingDiagnostic.status === 'unavailable') {
      return disabledPrimary(
        'unavailable',
        t('research.target.autoReading.primary.unavailable'),
        autoReadingUnavailableText(autoReadingDiagnostic),
      )
    }
    const disabled = autoReadingSendBlocked !== null
    return {
      kind: 'send',
      label: t('research.target.autoReading.primary.send'),
      disabled,
      reason: disabled ? autoReadingSendBlocked : null,
      onActivate: () => {
        void send(autoReadingDraftTextRef.current)
      },
    }
  })()

  const autoReadingHintProjection: string | null = (() => {
    if (!autoReadingEnabled) {
      return sessionWired ? t('research.target.autoReading.hint.manual') : null
    }
    if (
      autoReadingPrimary.kind === 'new_conversation' &&
      autoReadingHistoryRef.current
    ) {
      return t('research.target.capacityRecovery.referenceHint')
    }
    if (autoReadingDialogOpen) return null
    if (autoReadingMatchedError !== null) return autoReadingMatchedError
    if (autoReadingClarification !== null) {
      return autoReadingQueryText.length === 0
        ? t('research.target.autoReading.hint.answerRequired')
        : null
    }
    // LOW-2：空草稿不是「正在检查」，主按钮显示空草稿禁用原因，hint 留空。
    if (autoReadingQueryText.length === 0) return null
    if (autoReadingChecking) return t('research.target.autoReading.hint.checking')
    if (autoReadingFailed) return t('research.target.autoReading.error.preflightFailed')
    if (autoReadingDiagnostic === null) return t('research.target.autoReading.hint.checking')
    if (autoReadingShowMissing) return t('research.target.autoReading.hint.missingRequired')
    if (autoReadingDiagnostic.status === 'over_limit') {
      return t('research.target.autoReading.hint.overLimit')
    }
    if (autoReadingDiagnostic.status === 'unavailable') {
      return autoReadingUnavailableText(autoReadingDiagnostic)
    }
    return null
  })()

  const autoReadingDialogProjection: TargetCapacityRecoveryState | null =
    autoReadingDialog === null
      ? null
      : (() => {
          const current = autoReadingDialog
          const diagnostic = current.tempPreflight ?? current.initialDiagnostic
          const tokenBySource = new Map<string, number | null>()
          for (const entry of diagnostic?.bySource ?? []) {
            tokenBySource.set(entry.sourceId, entry.tokens)
          }
          const labelBySource = new Map<string, string>()
          for (const source of visibleAutoReadingSources) {
            labelBySource.set(
              source.source_id,
              researchSourceTitle({
                title: source.title ?? null,
                document_id: source.document_id,
              }),
            )
          }
          const ids: string[] = []
          const addId = (id: string | null): void => {
            if (id !== null && id.length > 0 && !ids.includes(id)) ids.push(id)
          }
          for (const source of visibleAutoReadingSources) addId(source.source_id)
          for (const id of current.openedScope.sourceIds) addId(id)
          addId(current.openedScope.singleSourceId)
          for (const id of current.tempSelected) addId(id)
          for (const entry of diagnostic?.bySource ?? []) addId(entry.sourceId)
          const sources: CapacityRecoverySourceRow[] = ids.map((sourceId) => ({
            sourceId,
            label: labelBySource.get(sourceId) ?? sourceId,
            tokens: tokenBySource.get(sourceId) ?? null,
            checked: current.tempSelected.includes(sourceId),
          }))
          const missing = diagnostic?.readingPlan?.missing ?? current.initialMissing
          const notChecked =
            current.tempPreflight === null && !current.checking && !current.failed
          const dialogStatus = current.tempPreflight?.status ?? null
          const droppedUnknown =
            current.decisionDropped && dialogStatus === 'unknown'
          const selectionEmpty = current.tempSelected.length === 0
          const rootBoard = current.initialDiagnostic ?? current.tempPreflight
          const effectiveActions = effectivePreflightActions(rootBoard)
          const modelOptions: CapacityRecoveryActionModelOption[] = (
            rootBoard?.fittingModels ?? []
          ).map((option) => ({
            modelId: option.modelId,
            displayName:
              models.find((model) => model.model_id === option.modelId)?.display_name ??
              option.modelId,
            inputBudget: option.inputBudget,
          }))
          const selectedModelId = current.selectedModelId
          const selectedCandidate =
            selectedModelId !== null &&
            modelOptions.some((option) => option.modelId === selectedModelId)
          // B-F4：switchEnabled 只看当前候选自己的预检结果（不 fallback initial）。
          const latestSwitchDiagnostic = current.tempPreflight
          const switchEnabled =
            effectiveActions.includes('switch_model') &&
            selectedCandidate &&
            latestSwitchDiagnostic !== null &&
            latestSwitchDiagnostic.status === 'fit' &&
            (latestSwitchDiagnostic.readingPlan?.missing ?? []).length === 0 &&
            !current.checking &&
            !current.failed &&
            !current.applying &&
            !autoReadingApplyingRef.current &&
            isSavingModel !== true &&
            (canExecuteModel !== undefined
              ? canExecuteModel(selectedModelId)
              : selectedModelId === confirmedModelId
                ? canExecute
                : true)
          const newConversationEnabled =
            effectiveActions.includes('new_conversation') &&
            !current.checking &&
            !current.failed &&
            !current.applying &&
            !autoReadingApplyingRef.current
          const applyEnabled =
            current.tempPreflight !== null &&
            (current.tempPreflight.status === 'fit' || droppedUnknown) &&
            (current.tempPreflight.readingPlan?.missing ?? []).length === 0 &&
            !selectionEmpty &&
            !current.checking &&
            !current.failed &&
            !current.applying &&
            effectiveActions.includes('adjust_sources') &&
            selectedModelId === null
          const dialogHint =
            current.checking || current.failed || current.applying
              ? null
              : selectionEmpty
                ? t('research.target.autoReading.hint.selectionEmpty')
                : droppedUnknown
                  ? // H1：旧 decision 已被丢弃，暂选尚未经服务端判定（提交时首次判定）。
                    t('research.target.autoReading.hint.selectionPending')
                  : !notChecked && !applyEnabled
                  ? missing.length > 0 || dialogStatus === 'missing_required'
                    ? t('research.target.autoReading.hint.missingRequired')
                    : dialogStatus === 'over_limit'
                      ? t('research.target.autoReading.hint.overLimit')
                      : dialogStatus === 'unavailable'
                        ? autoReadingUnavailableText(diagnostic)
                        : dialogStatus === 'unknown' || dialogStatus === null
                          ? t('research.target.autoReading.hint.capacityUnknown')
                          : null
                  : null
          return {
            description: current.description,
            unit: diagnostic?.unit ?? null,
            requiredInput: diagnostic?.requiredInput ?? null,
            inputBudget: diagnostic?.inputBudget ?? null,
            reduceBy: diagnostic?.reduceBy ?? null,
            sources,
            missing,
            checking: current.checking,
            failed: current.failed,
            notChecked,
            hint: dialogHint,
            applyEnabled,
            applying: current.applying,
            actions: effectiveActions,
            modelOptions,
            selectedModelId,
            switchEnabled,
            newConversationEnabled,
            showReferenceHint:
              current.showReferenceHint && effectiveActions.includes('new_conversation'),
            modelError: current.modelError,
            onSelectModel: selectAutoReadingModel,
            onSwitchModelAndSend: switchAutoReadingModelAndSend,
            onNewConversation: newConversationFromAutoReadingDialog,
            onToggleSource: toggleAutoReadingDialogSource,
            onApply: applyAutoReadingDialog,
            onEditQuestion: editQuestionFromAutoReadingDialog,
            onCancel: cancelAutoReadingDialog,
          }
        })()

  const autoReadingState: TargetAutoReadingState = {
    enabled: autoReadingEnabled,
    status: autoReadingEnabled ? autoReadingDiagnostic?.status ?? null : null,
    primary: autoReadingPrimary,
    hint: autoReadingHintProjection,
    notice: autoReadingNoticeProjection,
    dialog: autoReadingDialogProjection,
  }

  return {
    sessionWired,
    runtimeAvailable,
    noActiveSession,
    sessions: sessionRuntime === null ? null : sessions,
    activeRef,
    confirmedModelId,
    confirmedModel,
    noteContextModelLabel,
    turns,
    isStreaming,
    backgroundNotice,
    resolveChatOrigin,
    conversation: chatConversation ?? null,
    sessionMeta: sessionMeta ?? null,
    sessionCards: sessionCards ?? [],
    submissionLookup: submissionLookup ?? null,
    markerWriteFailed: markerWriteFailed === true,
    refreshMarkerLookups,
    editor,
    editorSnapshot,
    submissionReady,
    canExecute,
    blockedHint,
    scopeBlockedText,
    sendError,
    canPinSingleSource: sessionWired,
    workPurpose,
    setWorkPurpose,
    purposeInferenceAvailable,
    contextLevel,
    allowedContextLevels,
    setContextLevel,
    contextLevelBlockedText,
    canRetryTurn,
    retryTurn,
    retrySubmission,
    viewGeneration,
    followTailNotice,
    consumeFollowTailNotice,
    reportUserScrollTakeover,
    registerPositionFlush,
    writeChatAnchor,
    flushPosition,
    send,
    sendWithPurpose,
    sendWithContextLevel,
    clearSendError,
    openSession,
    newSession,
    pinSingleSource,
    autoReading: autoReadingState,
  }
}
