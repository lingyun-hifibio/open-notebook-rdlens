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
import { newIdempotencyKey } from '@/lib/research/api'
import { useResearchC05 } from '@/lib/hooks/use-research-c05'
import {
  researchModelBlockedHint,
  useResearchGlobalModel,
} from '@/lib/hooks/use-research-global-model'
import { useResearchSources, useResearchNotes } from '@/lib/hooks/use-research'
import { useTranslation } from '@/lib/hooks/use-translation'
import { readDisplayPointer, readPointer } from '@/lib/research/session-cache'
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

  const {
    runGuarded,
    canExecute,
    blockedReason,
    confirmedModelId,
    confirmedModel,
    localModelUnavailableMessage,
    models,
  } = useResearchGlobalModel()
  const blockedHint = researchModelBlockedHint(blockedReason, t, localModelUnavailableMessage)
  const allowedContextLevels = useMemo(
    () => modelEntryContextLevels(confirmedModel),
    [confirmedModel],
  )
  const contextLevel = normalizeChatContextLevel(contextLevelState, allowedContextLevels)
  const contextLevelRef = useRef<ResearchContextLevel>(contextLevel)
  contextLevelRef.current = contextLevel
  const setContextLevel = useCallback(
    (level: ResearchContextLevel) => {
      const normalized = normalizeChatContextLevel(level, allowedContextLevels)
      if (activeContextSessionKey !== null) {
        explicitContextLevelSessionsRef.current.add(activeContextSessionKey)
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
      const sent = await runGuarded(
        async (modelId) => {
          const operationId =
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `op_${Date.now()}_${Math.random().toString(36).slice(2)}`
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
          if (fresh === null || fresh.draftText !== query) {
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
          pendingSubmitTextRef.current = query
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
          pendingClearControllersRef.current.set(operationId, chatConversation)
          const result = await chatConversation.send({
            query,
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
            pendingSubmitTextRef.current = null
            pendingClearControllersRef.current.delete(operationId)
            editor.release(operationId)
            const blockedCode = result.status === 'blocked'
              ? result.error?.code ?? null
              : null
            const turnState = chatConversation.getSnapshot().turn?.state ?? null
            if (
              blockedCode === 'replay_snapshot_unavailable'
              || blockedCode === 'duplicate_execution_confirmation_required'
              || blockedCode === 'clear_settlement_pending'
              || (
                blockedCode === 'session_busy'
                && (turnState === 'unknown'
                  || turnState === 'not_observed'
                  || turnState === 'lookup_pending')
              )
            ) {
              // 上一条消息状态未知时先查回服务端事实，避免把未知误报成模型/范围错误。
              setSendError(t('research.submission.outcomeUnknownHint'))
              void chatConversation.lookupSubmission()
            } else {
              setSendError(t('research.target.composer.sendFailed'))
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
        { scopeLabel },
      )
      if (sent !== true) {
        // consent 取消/身份失效：runGuarded 未派发（零副作用），原因可见。
        setSendError((current) => current ?? t('research.target.composer.sendFailed'))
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
    ): Promise<boolean> => {
      const query = text
      if (query.trim().length === 0) return false
      setSendError(null)
      if (noActiveSession) {
        setSendError(t('research.target.composer.noActiveSession'))
        return false
      }
      if (!canExecute) {
        setSendError(blockedHint.length > 0 ? blockedHint : t('research.target.composer.modelUnavailable'))
        return false
      }
      if (!confirmedModelId) {
        setSendError(t('research.target.composer.modelUnavailable'))
        return false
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
      return sendSession(query, purpose, effectiveSendLevel)
    },
    [
      blockedHint,
      canExecute,
      confirmedModelId,
      contextLevelBlockedText,
      contextLevel,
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
  }
}
