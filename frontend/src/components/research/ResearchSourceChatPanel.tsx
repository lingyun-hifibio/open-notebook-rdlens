'use client'

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from '@/lib/hooks/use-translation'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { MarkdownRenderer } from '@/components/ui/markdown-renderer'
import { ResearchCitationList } from './ResearchCitationList'
import { SelectionContextChip } from './ResearchChatPanel'
import {
  ResearchDraftComposer,
  deriveResearchDraftGate,
  researchDraftGateReasonKey,
} from './ResearchDraftComposer'
import {
  useResearchSessionRuntimeOptional,
  useSessionSnapshot,
} from '@/lib/hooks/research-session-runtime'
import { useResearchEditor } from '@/lib/hooks/use-research-editor'
import {
  useResearchSourceChat,
  type ResearchSourceChatTurn,
  type UseResearchSourceChatSessionOptions,
} from '@/lib/hooks/use-research-source-chat'
import { buildSubmissionKey } from '@/lib/research/session-idempotency'
import { isRedactedOrUnknownUsage } from '@/lib/research/usage-display'
import { sessionKey } from '@/lib/research/session-contract'
import type { ResearchConversationSnapshot } from '@/lib/research/types'
import type { ConversationController, ConversationSnapshot } from '@/lib/research/session-runtime'
import type { ConversationTurn } from '@/lib/research/conversation-machine'
import {
  researchModelBlockedHint,
  useResearchGlobalModel,
} from '@/lib/hooks/use-research-global-model'
import { formatScopeLabel } from '@/lib/research/scope'
import { userErrorMessageKey } from '@/lib/research/errors'
import { translateOrFallback } from '@/lib/locales/translate-or-fallback'
import {
  measureChatAnchorCandidates,
  restoreScrollTop,
  type ScrollContainerMetrics,
} from '@/lib/research/reading-anchor'
import type { WireSelectionContext, WireSelectionProjection } from '@/lib/research/session-contract'
import type { ResearchCitationDisplayItem } from '@/lib/research/types'

/**
 * Source-scoped Chat 面板（Issue #182，/research 下半屏选中 Source 时）。
 *
 * 最小会话 UI：「新会话」+ 会话选择（title + updated_at，首页列表）；
 * 消息气泡展示 thinking（折叠）/answer/citation/usage 元数据徽标
 * （resolved_mode、降级原因、source_ref.document_version）；streaming 中
 * 输入禁用；断线重连与两类错误（活动冲突 / Gateway 不可用）状态条。
 *
 * Citation 点击 → `onHighlightPage(page_idx)` 联动上半屏 SourceDetailPanel
 * 高亮对应 chunk/page（0-based 存储仅展示 +1）。浏览器断开 ≠ 取消——
 * 本面板没有「取消 Chat」入口。
 */
/**
 * PR-6（§8.1）：source 面板的会话切换焦点接管辅助——只把会话切换触发按钮与
 * 项目级历史抽屉视为“导航入口”，其它元素（含普通 dialog）不算。
 */
function isSourceSessionNavigationTarget(node: HTMLElement | null): boolean {
  if (node === null) return false
  return (
    node.closest('[data-testid="session-switcher-trigger"]') !== null ||
    node.closest('[id^="research-session-drawer-"]') !== null
  )
}

/**
 * RDLens #892（审查 F2）：`now` 是否是「在 `before` 之前插入了更早的行」。
 *
 * 判据：`before` 的 id 序列在 `now` 中仍是**连续子序列**，且其前面还有行
 * （= 更早的一页被 prepend 到顶部）。仅比较行数会把「流式新增/收敛合并」
 * 这类无关变化误判成 prepend。与全局面板同款逻辑（各自面板内联，避免
 * 跨面板共享模块）。
 */
function earlierSourcePagePrepended(before: readonly string[], now: readonly string[]): boolean {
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

export function ResearchSourceChatPanel({
  projectId,
  sourceId,
  onHighlightPage,
  onNewSession,
  selectionChip = null,
  selectionContext = null,
  onSelectionConsumed,
  onCitationReturn,
  scrollToMessage,
  onSelectionJump,
}: {
  projectId: string
  sourceId: string
  onHighlightPage: (pageIdx: number) => void
  /**
   * PR-14（方案 A）：会话身份统一创建入口。提供时“新会话”走 `POST
   * .../sources/{id}/chat/sessions`（新契约，返回可持久化 ref），确保刷新/
   * 重开可由 display/.source 指针直接恢复；缺省（无运行时宿主）保留 legacy
   * `selectSession(null)` 语义。
   */
  onNewSession?: () => void | Promise<void>
  /** Issue #1013 §2.11：composer 上方的选段 chip（来源详情选段）。 */
  selectionChip?: {
    readonly label: string
    readonly title?: string
    readonly onRemove: () => void
    readonly disabled?: boolean
  } | null
  /**
   * Issue #1013 §2.11：随本轮 source headed 提交的选段上下文（页级 pending
   * 中归属本来源且 target=source 的那一条）。未提供/来源不匹配 → 不携带。
   */
  selectionContext?: WireSelectionContext | null
  /**
   * 选段随 headed 提交成功后清除页级 pending（失败不清，可重试）。
   * 只在本次请求确实携带了 `selectionContext` 时调用。
   */
  onSelectionConsumed?: () => void
  /**
   * Issue #1013 §2.10：citation 点击 → 记录 return target（citation 身份 +
   * durable message_id）并打开来源高亮。
   */
  onCitationReturn?: (citation: ResearchCitationDisplayItem, messageId: string | null) => void
  /** Issue #1013 §2.10：「返回原回答」滚动到目标 durable message。 */
  scrollToMessage?: { readonly sessionId: string; readonly messageId: string; readonly seq: number } | null
  /** Issue #1013 §2.10：user turn 选段 chip 点击 → 来源详情高亮。 */
  onSelectionJump?: (selection: WireSelectionProjection) => void
}) {
  const { t } = useTranslation()

  /**
   * G5-D B4：受限/不可确认的 usage 显示为「未知」，绝不把受限零哨兵渲染成
   * `0 in / 0 out`；正常正数保持既有数字格式。
   */
  const sourceTurnUsageText = (turn: ResearchSourceChatTurn): string => {
    const hasSignal =
      turn.usage !== null ||
      turn.recordVisibility === 'restricted' ||
      turn.degradationReasons.includes('content_restricted') ||
      turn.contextExecution != null
    if (!hasSignal) return ''
    if (
      isRedactedOrUnknownUsage({
        usage: turn.usage,
        contextExecution: turn.contextExecution ?? null,
        recordVisibility: turn.recordVisibility ?? null,
        degradationReasons: turn.degradationReasons,
      })
    ) {
      return t('research.execution.usageUnknown')
    }
    if (turn.usage === null) return ''
    return `${turn.usage.input_tokens} in${
      turn.usage.thinking_tokens ? ` / ${turn.usage.thinking_tokens} think` : ''
    } / ${turn.usage.output_tokens} out`
  }
  const [query, setQuery] = useState('')
  // #243 §6.4：模型来自顶层全局设置；外部模型需确认时由守卫登记并弹窗，
  // 未确认不发请求（不变量 9）。
  const {
    canExecute,
    runGuarded,
    blockedReason,
    localModelUnavailableMessage,
  } = useResearchGlobalModel()
  const canExecuteModel = canExecute
  // PR-5b（D5 / Codex P1-#3）：Source 面板补编辑器草稿 + composer。运行时
  // 存在时草稿、发送与提交身份统一由该 source 会话 controller 承担；否则
  // 保留 legacy 单行入口（未接线宿主）。
  const sessionRuntime = useResearchSessionRuntimeOptional()
  const runtimeSnapshot = useSessionSnapshot()
  const sourceRef = sessionRuntime?.active('source') ?? null
  const sourceSessionId = sourceRef?.sessionId ?? ''
  const editorEnabled =
    sessionRuntime !== null && sourceRef !== null && sourceRef.sourceId === sourceId
  const editor = useResearchEditor({
    kind: 'source',
    sessionId: sourceSessionId,
    sourceId,
    enabled: editorEnabled,
  })
  // 提交时的草稿文本快照（ResearchAcceptedReceipt 不含正文，清稿核对需要）。
  const pendingSubmitTextRef = useRef<string | null>(null)
  // PR-5b（Codex 第 2 轮 P1-#1/#3）：清稿 ACK 必须结算给**发起清稿的** controller
  // （切换会话后 chatControllerRef 已指向新会话，不能拿“当前”实例结算）。
  const pendingClearControllersRef = useRef(new Map<string, ConversationController>())
  const sourceControllerRef = useRef<ConversationController | null>(null)
  // Issue #1013 F01（复审 BLOCKING）：选段 getter 必须是读取时刻真值，且不能
  // 形成 stale closure——ref 每渲染更新，hook 在真正提交时读取。
  const selectionContextRef = useRef<WireSelectionContext | null>(selectionContext)
  selectionContextRef.current = selectionContext
  // 仅有可绑定的持久 session_id 时才启用 controller：新会话仍由 legacy
  // 路径创建（PR-6 负责新会话与新协议的统一创建）。
  const chatSession = useMemo<UseResearchSourceChatSessionOptions | undefined>(() => {
    if (sessionRuntime === null || sourceRef === null || sourceSessionId === '') {
      return undefined
    }
    return {
      runtime: sessionRuntime,
      ref: sourceRef,
      // §2.11：只携带**本来源**的选段；跨来源 pending 绝不误发（host 会以
      // source_ref 不一致拒绝）。
      getSelectionContext: () => {
        const selection = selectionContextRef.current
        return selection !== null && selection.sourceId === sourceId ? selection : null
      },
      onReleaseHold: (operationId: string) => editor.release(operationId),
      onClearAfterSubmission: (receipt, operationId) => {
        // Lead 核对 P2-7：runtime 存活时重挂后 map 不跨实例；回退到当前
        // controller（同一 runtime/session 复用同一实例）保证 ACK 仍被结算。
        const controller =
          pendingClearControllersRef.current.get(operationId) ??
          sourceControllerRef.current ??
          null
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
            pendingSubmitTextRef.current = null
            pendingClearControllersRef.current.delete(operationId)
            // 失败/被覆盖也必须结算，否则 clearPending 永挂、首轮后无法再发。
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
  }, [sessionRuntime, sourceRef, sourceSessionId, sourceId, editor])
  const chat = useResearchSourceChat({ projectId, sourceId, session: chatSession })
  sourceControllerRef.current = chat.conversation ?? null
  const editorSnapshot = editorEnabled ? editor.snapshot : null
  const wired = editorSnapshot !== null
  // PR-6（§8.1/§8.2）：source 面板会话切换的焦点接管（输入框/面板标题）。
  const sourcePanelRef = useRef<HTMLDivElement | null>(null)
  const sourceHeaderRef = useRef<HTMLHeadingElement | null>(null)
  const [sourceComposerFocusToken, setSourceComposerFocusToken] = useState(0)
  const sourceComposerIntentRef = useRef(false)
  const pendingSourceComposerFocusRef = useRef(false)
  const sourceIdentityRef = useRef<string | null>(sourceRef ? sessionKey(sourceRef) : null)
  const currentSourceIdentity = sourceRef ? sessionKey(sourceRef) : null
  // 只有“目标 source 会话自己的 editor 已就绪”才允许回焦（避免旧快照/loading 抢焦）。
  const sourceEditorFocusReady =
    editorSnapshot !== null &&
    sessionKey(editorSnapshot.ref) === currentSourceIdentity &&
    editorSnapshot.phase === 'ready' &&
    !editorSnapshot.loading

  // 离开允许区域（面板内/会话导航入口）时，intent 与挂起请求都失效。
  useEffect(() => {
    if (typeof document === 'undefined') return
    const handleDocumentFocusIn = (event: Event): void => {
      if (!sourceComposerIntentRef.current && !pendingSourceComposerFocusRef.current) return
      const target = event.target as HTMLElement | null
      if (target === null) return
      if (sourcePanelRef.current?.contains(target)) return
      if (isSourceSessionNavigationTarget(target)) return
      sourceComposerIntentRef.current = false
      pendingSourceComposerFocusRef.current = false
    }
    document.addEventListener('focusin', handleDocumentFocusIn)
    return () => document.removeEventListener('focusin', handleDocumentFocusIn)
  }, [])

  useEffect(() => {
    const nextIdentity = sourceRef ? sessionKey(sourceRef) : null
    if (sourceIdentityRef.current === nextIdentity) return
    sourceIdentityRef.current = nextIdentity
    if (sourceComposerIntentRef.current) {
      sourceComposerIntentRef.current = false
      if (sourceEditorFocusReady) {
        pendingSourceComposerFocusRef.current = false
        setSourceComposerFocusToken((token) => token + 1)
      } else {
        pendingSourceComposerFocusRef.current = true
      }
      return
    }
    if (pendingSourceComposerFocusRef.current) return
    sourceHeaderRef.current?.focus()
  }, [sourceRef, sourceEditorFocusReady])

  // 目标 editor 就绪且用户未离开允许区域时才消费挂起回焦。
  useEffect(() => {
    if (!pendingSourceComposerFocusRef.current || !sourceEditorFocusReady) return
    const active = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    const focusSafe =
      active === null ||
      active === document.body ||
      isSourceSessionNavigationTarget(active) ||
      active.getAttribute('data-testid') === 'chat-input'
    pendingSourceComposerFocusRef.current = false
    if (focusSafe) setSourceComposerFocusToken((token) => token + 1)
  }, [sourceEditorFocusReady])

  const handleSourcePanelFocusCapture = (
    event: React.FocusEvent<HTMLDivElement>,
  ): void => {
    const target = event.target as HTMLElement | null
    if (target === null) return
    sourceComposerIntentRef.current = target.getAttribute('data-testid') === 'chat-input'
  }

  // 与 Chat 面板对齐：焦点离开允许区域（含 relatedTarget=null 的窗口失焦/
  // 点击不可聚焦背景）时，intent 与挂起回焦请求都失效，避免稍后抢焦。
  const handleSourcePanelBlurCapture = (
    event: React.FocusEvent<HTMLDivElement>,
  ): void => {
    const next = event.relatedTarget as HTMLElement | null
    if (next !== null && event.currentTarget.contains(next)) return
    if (isSourceSessionNavigationTarget(next)) return
    sourceComposerIntentRef.current = false
    pendingSourceComposerFocusRef.current = false
  }

  // Codex P1-#3（围绕同一身份）：session 模式下 busy/streaming 以 controller
  // 快照为权威，legacy isStreaming 在 controller 执行时为 idle 会误开放发送。
  const [sessionBusy, setSessionBusy] = useState(false)
  const sessionConversation = chat.conversation ?? null
  useEffect(() => {
    if (sessionConversation === null) {
      setSessionBusy(false)
      return
    }
    const sync = (): void => {
      const turn = sessionConversation.getSnapshot().turn
      // Codex 第 2 轮 N1：idle/not_observed 表示明确未受理，必须允许重试。
      setSessionBusy(
        turn !== null &&
          (turn.clearPending ||
            turn.state === 'preparing' ||
            turn.state === 'submitting' ||
            turn.state === 'accepted' ||
            turn.state === 'streaming' ||
            turn.state === 'lookup_pending' ||
            turn.state === 'unknown'),
      )
    }
    sync()
    return sessionConversation.subscribe(sync)
  }, [sessionConversation])
  // PR-5b（Codex 第 2 轮 P1-#3）：消息区必须消费 controller 的当前轮/history
  // （新协议问答不写入 legacy chat.turns），并与 durable 消息去重。
  const [liveSnapshot, setLiveSnapshot] = useState<ConversationSnapshot | null>(null)
  useEffect(() => {
    const controller = chat.conversation ?? null
    if (controller === null) {
      setLiveSnapshot(null)
      return
    }
    const sync = (): void => setLiveSnapshot(controller.getSnapshot())
    sync()
    return controller.subscribe(sync)
  }, [chat.conversation])
  const controllerTurns: ResearchSourceChatTurn[] = (() => {
    if (liveSnapshot === null) return []
    const rows: ResearchSourceChatTurn[] = []
    const push = (turn: ConversationTurn): void => {
      const terminalStatus: ResearchSourceChatTurn['status'] =
        turn.sse.terminal === 'error' ? 'error' : 'done'
      const status =
        turn.state === 'terminal'
          ? terminalStatus
          : turn.state === 'unknown' || turn.state === 'lookup_pending'
            ? 'streaming'
            : 'streaming'
      rows.push(
        {
          id: `user_${turn.identity.turnId}`,
          role: 'user',
          content: turn.query,
          thinking: '',
          citations: [],
          usage: null,
          resolvedMode: null,
          degradationReasons: [],
          sourceRef: null,
          status: 'done',
          reconnectCount: 0,
          errorCode: null,
          errorMessage: null,
          external: turn.external,
        },
        {
          id: turn.identity.turnId,
          role: 'assistant',
          content: turn.sse.answer,
          thinking: turn.sse.thinking,
          citations: turn.sse.citations as ResearchSourceChatTurn['citations'],
          usage: turn.sse.usage,
          resolvedMode: turn.sse.resolvedMode,
          degradationReasons: turn.sse.degradationReasons ?? [],
          sourceRef: null,
          recordVisibility: null,
          contextExecution: turn.contextExecution ?? null,
          status,
          reconnectCount: 0,
          errorCode: turn.sse.errorCode ?? turn.errorCode,
          errorMessage: turn.sse.errorMessage ?? turn.errorMessage,
          external: turn.external,
        },
      )
    }
    for (const turn of liveSnapshot.history) push(turn)
    if (liveSnapshot.turn !== null) push(liveSnapshot.turn)
    return rows
  })()
  const renderedSourceTurns: ResearchSourceChatTurn[] = (() => {
    // Codex 聚焦复核（1248827..63fd600 P2）：不能凭“同 query”删除 durable user
    // （会破坏旧问答配对），也不能在没有执行身份证据时删除 durable assistant
    // （会丢 citations/usage/meta）。只处理**可证明是同一次执行**的冷启动
    // external 查回：controller external assistant 与 durable 成对内容唯一
    // 相同 → 丢弃 durable 副本；其它情况一律原样保留（宁可多一条历史，
    // 不猜测归属）。
    const durable = [...chat.turns]
    const pairKey = (user: string, assistant: string): string =>
      `${user}\u0000${assistant}`
    const durablePairCounts = new Map<string, number>()
    for (let index = 0; index < durable.length; index += 1) {
      const turn = durable[index]
      if (turn.role !== 'assistant') continue
      const previous = index > 0 ? durable[index - 1] : null
      if (previous === null || previous.role !== 'user') continue
      const key = pairKey(previous.content, turn.content)
      durablePairCounts.set(key, (durablePairCounts.get(key) ?? 0) + 1)
    }
    const externalPairKeys = new Set<string>()
    for (let index = 0; index < controllerTurns.length; index += 1) {
      const turn = controllerTurns[index]
      if (turn.role !== 'assistant' || turn.content.trim() === '') continue
      if (turn.external !== true) continue
      const previous = index > 0 ? controllerTurns[index - 1] : null
      if (previous === null || previous.role !== 'user') continue
      externalPairKeys.add(pairKey(previous.content, turn.content))
    }
    const dropped = new Set<number>()
    for (let index = 0; index < durable.length; index += 1) {
      const turn = durable[index]
      if (turn.role !== 'assistant') continue
      const previous = index > 0 ? durable[index - 1] : null
      if (previous === null || previous.role !== 'user') continue
      const key = pairKey(previous.content, turn.content)
      if ((durablePairCounts.get(key) ?? 0) !== 1) continue
      if (!externalPairKeys.has(key)) continue
      dropped.add(index)
      dropped.add(index - 1)
    }
    const remaining = durable.filter((_, index) => !dropped.has(index))
    return [...remaining, ...controllerTurns]
  })()

  /**
   * RDLens #892（审查补充）：源面板「加载更早的消息」入口。
   *
   * - 尾部窗口（desc）首读只拿到最新一段历史；更早的一页由 controller 的
   *   `loadMore()` 取回（后向游标），返回行 prepend 到消息列表顶部；
   * - prepend 改变容器 `scrollHeight` → 按差值补偿 `scrollTop`（与全局面板
   *   同款逻辑；复用既有通用 i18n 键，不新增 locale 键）。
   */
  const [loadingEarlierSourceMessages, setLoadingEarlierSourceMessages] = useState(false)
  const sourceMessagesRef = useRef<HTMLDivElement | null>(null)
  // Issue #1013（D1-E-2）§2.10：Source Chat 复用 source editor 的 chat_anchor。
  // 消息行写 `data-message-id`（仅 durable serverMessageId）；measure/save 与
  // 全局面板同源纯函数（16ms 节流 + 1000ms 空闲合并保存 + 离开 flush）。
  const editorRef = useRef(editor)
  editorRef.current = editor
  const chatAnchorRestoringRef = useRef(false)
  const chatAnchorTimerRef = useRef<number | null>(null)
  const chatAnchorFrameRef = useRef<number | null>(null)
  const [chatAnchorUnavailable, setChatAnchorUnavailable] = useState(false)
  /** prepend 补偿意图（按 prepend 事实消费，审查 F2）。 */
  const pendingSourcePrependRef = useRef<{
    scrollHeight: number
    scrollTop: number
    ids: readonly string[]
  } | null>(null)
  /** 是否还有更早的历史（控制器快照的后向游标非空 = 还有更早的一页）。 */
  const hasEarlierSourceMessages =
    sessionConversation !== null && (liveSnapshot?.detailCursor ?? null) !== null

  // Issue #1013（D1-E-2）§2.10：chat_anchor 测量（只持久化稳定 message id）。
  const measureSourceChatAnchorNow = useCallback((): void => {
    if (!editorEnabled || chatAnchorRestoringRef.current) return
    const container = sourceMessagesRef.current
    if (container === null) return
    const rect = container.getBoundingClientRect()
    const metrics: ScrollContainerMetrics = {
      containerTop: rect.top,
      scrollTop: container.scrollTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
    }
    const messages = Array.from(
      container.querySelectorAll<HTMLElement>('[data-message-id]'),
    ).map((node) => {
      const nodeRect = node.getBoundingClientRect()
      return {
        messageId: node.dataset.messageId ?? '',
        stableMessageId: node.dataset.messageId ?? null,
        top: nodeRect.top,
        height: nodeRect.height,
      }
    })
    const anchor = measureChatAnchorCandidates({ messages, container: metrics })
    if (anchor !== null) editorRef.current.setChatAnchor(anchor)
  }, [editorEnabled])

  const scheduleSourceChatAnchor = useCallback((): void => {
    if (!editorEnabled || chatAnchorRestoringRef.current) return
    if (chatAnchorFrameRef.current !== null) window.clearTimeout(chatAnchorFrameRef.current)
    chatAnchorFrameRef.current = window.setTimeout(() => {
      chatAnchorFrameRef.current = null
      if (!chatAnchorRestoringRef.current) measureSourceChatAnchorNow()
    }, 16)
    if (chatAnchorTimerRef.current !== null) window.clearTimeout(chatAnchorTimerRef.current)
    chatAnchorTimerRef.current = window.setTimeout(() => {
      chatAnchorTimerRef.current = null
      if (!chatAnchorRestoringRef.current) editorRef.current.flush('position')
    }, 1000)
  }, [editorEnabled, measureSourceChatAnchorNow])

  // 卸载/切来源：尽力写回最后一次位置（不阻塞 UI）。
  useLayoutEffect(() => {
    return () => {
      if (!editorEnabled) return
      if (chatAnchorFrameRef.current !== null) {
        window.clearTimeout(chatAnchorFrameRef.current)
        chatAnchorFrameRef.current = null
        measureSourceChatAnchorNow()
      }
      if (chatAnchorTimerRef.current !== null) {
        window.clearTimeout(chatAnchorTimerRef.current)
        chatAnchorTimerRef.current = null
      }
      // 受限测试替身可能只 mock 部分 editor API：尽力 flush，不阻断卸载。
      editorRef.current.flush?.('position')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在来源/启用状态变化/卸载时结算
  }, [sourceId, editorEnabled])

  // 恢复 chat_anchor：position_unavailable → banner（不跳最新、不伪造位置）。
  const savedChatAnchor = editorEnabled ? editor.snapshot?.chatAnchor ?? null : null
  useEffect(() => {
    if (!editorEnabled || savedChatAnchor === null) return
    if (editor.snapshot?.positionUnavailable === true) return
    const container = sourceMessagesRef.current
    if (container === null) return
    chatAnchorRestoringRef.current = true
    const rect = container.getBoundingClientRect()
    const metrics: ScrollContainerMetrics = {
      containerTop: rect.top,
      scrollTop: container.scrollTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
    }
    const target = Array.from(
      container.querySelectorAll<HTMLElement>('[data-message-id]'),
    ).find((node) => node.dataset.messageId === savedChatAnchor.messageId) ?? null
    const targetRect = target?.getBoundingClientRect() ?? null
    const result = restoreScrollTop({
      container: metrics,
      savedOffsetPx: savedChatAnchor.offsetPx,
      followTail: savedChatAnchor.followTail,
      currentTargetTop: targetRect !== null ? targetRect.top : null,
      targetHeightPx: targetRect !== null ? targetRect.height : undefined,
    })
    if (result.ok) {
      container.scrollTop = result.scrollTop
      setChatAnchorUnavailable(false)
    } else {
      setChatAnchorUnavailable(true)
    }
    const timer = window.setTimeout(() => {
      chatAnchorRestoringRef.current = false
    }, 0)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在锚点/消息变化时恢复
  }, [
    editorEnabled,
    savedChatAnchor?.messageId,
    savedChatAnchor?.offsetPx,
    savedChatAnchor?.followTail,
    renderedSourceTurns,
  ])

  // Issue #1013（D1-E-2）§2.10：返回原回答滚动（目标不在已加载页时最多 10 页）。
  const [returnTargetUnavailable, setReturnTargetUnavailable] = useState(false)
  const [returnScrollTick, setReturnScrollTick] = useState(0)
  const returnScrollRef = useRef<{ seq: number; attempts: number } | null>(null)
  useEffect(() => {
    if (scrollToMessage === undefined || scrollToMessage === null) return
    if (sourceSessionId === '' || scrollToMessage.sessionId !== sourceSessionId) {
      // 复审 F53：page 会先切目标会话；切换完成前不滚动。若宽限期内仍未切到
      // 目标会话（会话不存在/激活失败），显示 position_unavailable，绝不静默
      // no-op；切换成功时本 effect 重跑并清理定时器。
      const timer = window.setTimeout(() => setReturnTargetUnavailable(true), 1500)
      return () => window.clearTimeout(timer)
    }
    const current = returnScrollRef.current
    if (current === null || current.seq !== scrollToMessage.seq) {
      returnScrollRef.current = { seq: scrollToMessage.seq, attempts: 0 }
      setReturnTargetUnavailable(false)
    }
    const container = sourceMessagesRef.current
    if (container === null) return
    const target = Array.from(
      container.querySelectorAll<HTMLElement>('[data-message-id]'),
    ).find((node) => node.dataset.messageId === scrollToMessage.messageId)
    if (target !== undefined) {
      target.scrollIntoView?.({ block: 'start' })
      setReturnTargetUnavailable(false)
      return
    }
    const state = returnScrollRef.current
    if (state === null) return
    if (hasEarlierSourceMessages && state.attempts < 10) {
      state.attempts += 1
      handleLoadEarlierSourceMessages()
      const timer = window.setTimeout(() => setReturnScrollTick((tick) => tick + 1), 400)
      return () => window.clearTimeout(timer)
    }
    setReturnTargetUnavailable(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅响应返回请求/翻页结果
  }, [scrollToMessage?.seq, renderedSourceTurns, hasEarlierSourceMessages, returnScrollTick, sourceSessionId])

  const handleLoadEarlierSourceMessages = (): void => {
    const controller = sessionConversation
    if (controller === null || loadingEarlierSourceMessages) return
    const container = sourceMessagesRef.current
    pendingSourcePrependRef.current = container === null
      ? null
      : {
        scrollHeight: container.scrollHeight,
        scrollTop: container.scrollTop,
        ids: renderedSourceTurns.map((turn) => turn.id),
      }
    setLoadingEarlierSourceMessages(true)
    void controller
      .loadMore()
      .then((result) => {
        setLoadingEarlierSourceMessages(false)
        const rows = result.status === 'ok' ? result.value?.messages : null
        if (!Array.isArray(rows) || rows.length === 0) {
          pendingSourcePrependRef.current = null
        }
      })
      .catch(() => {
        setLoadingEarlierSourceMessages(false)
        pendingSourcePrependRef.current = null
      })
  }
  useEffect(() => {
    const pending = pendingSourcePrependRef.current
    if (pending === null) return
    const container = sourceMessagesRef.current
    const now = renderedSourceTurns.map((turn) => turn.id)
    if (!earlierSourcePagePrepended(pending.ids, now)) {
      // 无关变化 → 不滚动、不消费意图；只推进基线。
      if (container !== null) {
        pending.scrollHeight = container.scrollHeight
        pending.scrollTop = container.scrollTop
      }
      pending.ids = now
      return
    }
    pendingSourcePrependRef.current = null
    if (container === null) return
    const delta = container.scrollHeight - pending.scrollHeight
    if (delta <= 0) return
    container.scrollTop = pending.scrollTop + delta
  }, [renderedSourceTurns])

  const conversationSnapshot: ResearchConversationSnapshot = {
    isBusy: sessionConversation !== null ? sessionBusy : chat.isStreaming,
    isStreaming: sessionConversation !== null ? sessionBusy : chat.isStreaming,
    activeTurnId: null,
    phase: (sessionConversation !== null ? sessionBusy : chat.isStreaming)
      ? 'streaming'
      : 'idle',
  }
  const baseGate = deriveResearchDraftGate({
    editorSnapshot, conversationSnapshot, kind: 'source',
  })
  // #109（round-3）：模型被禁用（含 shared+本地）时，composer 门禁直接显示
  // 同一后端下发文案，而不是通用 admissionUnavailable；其它门禁原因不变。
  const modelBlockedGate = baseGate.allowed && !canExecuteModel
  const draftGate = modelBlockedGate
    ? { allowed: false as const, reason: 'submission_not_ready' as const }
    : baseGate
  const modelBlockedHint = researchModelBlockedHint(
    blockedReason,
    t,
    localModelUnavailableMessage,
  )
  const draftGateReasonText =
    draftGate.allowed || draftGate.reason === null || draftGate.reason === undefined
      ? null
      : modelBlockedGate
        // #109（round-3 F-9）：模型被禁但后端未下发 message → 不伪造通用文案
        //（契约下不可达；与 legacy 分支「无文案」一致）。
        ? (modelBlockedHint !== '' ? modelBlockedHint : null)
        : t(researchDraftGateReasonKey(draftGate.reason))

  /**
   * PR-5b（D5 / Codex P1-#3）：session 模式发送——正文来自 editor 草稿，
   * 且必须 hold→flush（确认保存结果）→用保存后快照发送；清稿由提交回执
   * 核对后触发，保存失败/用户在途中改动时**绝不清空**草稿。
   */
  const submitEditorDraft = () => {
    if (!wired || editorSnapshot === null || !draftGate.allowed) return
    const text = editorSnapshot.draftText
    if (text.trim().length === 0) return
    const conversation = chat.conversation ?? null
    void runGuarded(
      async (modelId) => {
        if (conversation === null) {
          // 新 source 会话：controller 尚无持久 session（PR-6 统一创建）。
          // Codex 第 2 轮 P1-#3：legacy 路径在受理前不得清稿（看不到 ACK），
          // 保留草稿让用户显式处理。
          chat.send(text, modelId)
          return true
        }
        const operationId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `op_${Date.now()}_${Math.random().toString(36).slice(2)}`
        editor.hold('submit', operationId)
        const flushed = await editor.flush('submit')
        if (flushed !== 'saved' && flushed !== 'skipped') {
          editor.release(operationId)
          return false
        }
        const current = editor.controller?.getSnapshot() ?? null
        if (current === null || current.draftText !== text) {
          editor.release(operationId)
          return false
        }
        let idempotencyKey: string
        try {
          idempotencyKey = buildSubmissionKey({
            projectId,
            ownerUserId: Number(runtimeSnapshot.viewerUserId),
            kind: 'source',
            sourceId,
            sessionId: sourceSessionId,
            draftToken: current.draftToken,
          })
        } catch {
          editor.release(operationId)
          return false
        }
        pendingSubmitTextRef.current = text
        pendingClearControllersRef.current.set(operationId, conversation)
        // Issue #1013 F01（复审）：只有**本次请求确实携带**了本来源选段时才
        // 在受理后清除页级 chip；legacy（无 controller）路径不携带选段，绝不
        // 假清除（chip 保留，用户可见未被消费）。
        const selection = selectionContextRef.current
        const selectionCarried = selection !== null && selection.sourceId === sourceId
        const result = await conversation.send({
          query: text,
          modelId,
          sourceIds: [sourceId],
          noteIds: [],
          scope: { mode: 'selected', sourceIds: [sourceId], singleSourceId: null },
          editorRevision: current.revision,
          draftToken: current.draftToken,
          editorIntentHash: current.intentHash ?? '',
          idempotencyKey,
          operationId,
        })
        if (result.status !== 'ok') {
          pendingSubmitTextRef.current = null
          pendingClearControllersRef.current.delete(operationId)
          editor.release(operationId)
          return false
        }
        // Issue #1013 §2.11：已受理且选段已随请求发出 → 清除页级 pending；
        // 失败/路径未携带 → 保留可重试。
        if (selectionCarried) onSelectionConsumed?.()
        // §2.10：发送后 follow_tail（滚动到底部，锚点在后续 scroll 中记录）。
        const container = sourceMessagesRef.current
        if (container !== null) container.scrollTop = container.scrollHeight
        return true
      },
      {
        scopeLabel: formatScopeLabel(
          { mode: 'selected', sourceIds: [sourceId], noteIds: [], singleSourceId: null },
          t,
        ),
      },
    )
  }

  /**
   * PR-5b（Codex 第 2 轮 P1-#3）：会话切换必须同时切换 runtime 身份，否则消息
   * 列表（legacy）与 editor/controller（session）指向不同会话。已有会话切到
   * 对应 ref；新会话清空 source 活动（PR-6 再统一新协议创建）。
   */
  const selectSourceSession = (next: string | null): void => {
    chat.selectSession(next)
    const runtime = sessionRuntime
    if (runtime === null) return
    // PR-5b（Lead 核对 P1-2）：从“新会话态”（active('source') === null）返回
    // 历史会话时也必须重新 activate，否则 editor/controller 继续禁用、发送
    // 落回 legacy。目标 ref 与当前 active 不一致才切换（含 null→ref / ref→null）。
    const target = next === null
      ? null
      : {
          domain: 'research' as const,
          kind: 'source' as const,
          projectId,
          sessionId: next,
          sourceId,
        }
    const current = runtime.active('source')
    const sameSession =
      current === null
        ? target === null
        : target !== null &&
          current.kind === 'source' &&
          current.sessionId === target.sessionId &&
          current.sourceId === target.sourceId
    if (!sameSession) runtime.activate('source', target)
  }

  /**
   * PR-14（方案 A）：从运行时指针直接恢复 source 会话，**不依赖旧列表**。
   *
   * 刷新/重开后 display/.source 指针把活动 source ref 交回运行时（页面级
   * effect 或 runtime `restoreActiveFromCache`）；面板此前只由列表点击
   * `selectSession` 绑定消息，导致“会话已激活但消息为空”。这里在运行时
   * 活动 ref 属于本来源、且面板尚未绑定该会话时，按 ref 冷恢复详情
   * （GET session detail），列表仅作身份枚举。
   *
   * 用户显式“新会话”（selectSourceSession(null) → active(null)）时
   * `restoredSessionId` 为 null，不会把旧会话拉回（F-M3 语义保持）。
   */
  const restoredSessionId =
    sourceRef !== null && sourceRef.sourceId === sourceId ? sourceRef.sessionId : null
  const restoredBindingRef = useRef<string | null>(null)
  useEffect(() => {
    if (restoredSessionId === null) {
      restoredBindingRef.current = null
      return
    }
    if (chat.activeSessionId === restoredSessionId) {
      restoredBindingRef.current = restoredSessionId
      return
    }
    if (restoredBindingRef.current === restoredSessionId) return
    restoredBindingRef.current = restoredSessionId
    chat.selectSession(restoredSessionId)
  }, [restoredSessionId, chat.activeSessionId, chat.selectSession])

  const submit = () => {
    const trimmed = query.trim()
    if (!trimmed || chat.isStreaming) return
    // 确认通过后才清空输入：取消/待确认不留任何痕迹（不变量 9）
    void runGuarded(
      (modelId) => {
        chat.send(trimmed, modelId)
        setQuery('')
      },
      // RWV2-42（D5a）：Source Chat 载荷固定绑定 sourceId（可证明快照），
      // consent Scope 行必须展示该来源摘要
      {
        scopeLabel: formatScopeLabel(
          { mode: 'selected', sourceIds: [sourceId], noteIds: [], singleSourceId: null },
          t,
        ),
      },
    )
  }

  const localizedError = (turn: ResearchSourceChatTurn): string | null => {
    if (turn.errorCode === 'conflict_busy') return t('research.sourceChat.conflictBusy')
    if (turn.errorCode === 'gateway_unavailable') return t('research.sourceChat.errorGatewayUnavailable')
    return null
  }

  // §8.1：Source 快捷列表复用会话抽屉的键盘模式（roving tabindex、↑/↓、Home/End）。
  const sessionItemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [sessionItemIndex, setSessionItemIndex] = useState(0)
  // 方案 A：列表只做身份枚举；旧读路径首页/404 不含已恢复会话时，用运行时
  // ref 合成一条“当前会话”身份行（不伪造 title/updated_at，排序置顶）。
  const sourceSessions = (() => {
    if (restoredSessionId === null) return chat.sessions
    if (chat.sessions.some((session) => session.session_id === restoredSessionId)) {
      return chat.sessions
    }
    return [
      {
        session_id: restoredSessionId,
        title: null,
        source_id: sourceId,
        created_at: '',
        updated_at: '',
      },
      ...chat.sessions,
    ]
  })()
  const activeSourceSessionIndex = sourceSessions.findIndex(
    (session) => session.session_id === chat.activeSessionId,
  )
  useEffect(() => {
    sessionItemRefs.current.length = sourceSessions.length
    setSessionItemIndex((prev) => {
      if (sourceSessions.length === 0) return 0
      const preferred = activeSourceSessionIndex >= 0 ? activeSourceSessionIndex : prev
      return Math.min(preferred, sourceSessions.length - 1)
    })
  }, [activeSourceSessionIndex, sourceSessions.length])

  const moveSourceSessionFocus = (next: number): void => {
    if (sourceSessions.length === 0) return
    const clamped = Math.max(0, Math.min(next, sourceSessions.length - 1))
    setSessionItemIndex(clamped)
    sessionItemRefs.current[clamped]?.focus()
  }

  const handleSourceSessionListKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const count = sourceSessions.length
    if (count === 0) return
    const focusedIndex = sessionItemRefs.current.findIndex(
      (element) => element === document.activeElement,
    )
    const base = focusedIndex >= 0 ? focusedIndex : sessionItemIndex
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        moveSourceSessionFocus(focusedIndex >= 0 ? (base + 1) % count : 0)
        break
      case 'ArrowUp':
        event.preventDefault()
        moveSourceSessionFocus(focusedIndex >= 0 ? (base - 1 + count) % count : count - 1)
        break
      case 'Home':
        event.preventDefault()
        moveSourceSessionFocus(0)
        break
      case 'End':
        event.preventDefault()
        moveSourceSessionFocus(count - 1)
        break
      default:
        break
    }
  }

  return (
    <div
      ref={sourcePanelRef}
      className="flex h-full min-h-0 flex-col"
      data-testid="srcchat-panel"
      onFocusCapture={handleSourcePanelFocusCapture}
      onBlurCapture={handleSourcePanelBlurCapture}
    >
      {/* RWV2-UIOPT-A：顶栏右侧为 ResearchLayout 展开/恢复按钮预留固定宽度
          （lg:pr-36 ≥ 按钮宽 + right-3 偏移）——New session 不被按钮遮挡，
          预留真实空间而非 z-index 遮盖；与按钮可见性同条件（compact
          <1024px 按钮隐藏，恢复原始 px-4）。 */}
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2 lg:pr-36" data-testid="srcchat-topbar">
        <h2
          ref={sourceHeaderRef}
          tabIndex={-1}
          className="min-w-0 truncate text-sm font-semibold focus:outline-none"
          data-testid="srcchat-topbar-title"
        >
          {t('research.sourceChat.title')}
        </h2>
        <Button
          size="sm"
          variant="outline"
          data-testid="srcchat-new-session"
          onClick={() => {
            if (onNewSession !== undefined) {
              void onNewSession()
              return
            }
            selectSourceSession(null)
          }}
        >
          {t('research.sourceChat.newSession')}
        </Button>
      </div>

      {chat.loadDetailError && (
        <div className="px-4 py-2 text-xs text-destructive" role="alert">
          {t('research.workbench.loadFailed')}: {chat.loadDetailError}
        </div>
      )}

      {sourceSessions.length > 0 && (
        <ul
          className="max-h-24 space-y-1 overflow-y-auto border-b px-4 py-2"
          data-testid="srcchat-sessions"
          aria-label={translateOrFallback(t, 'research.a11y.sessionList', 'Conversation list')}
          onKeyDown={handleSourceSessionListKeyDown}
        >
          {sourceSessions.map((session, index) => {
            const label = session.title ?? session.session_id
            return (
              <li key={session.session_id}>
                <button
                  type="button"
                  ref={(element) => {
                    sessionItemRefs.current[index] = element
                  }}
                  tabIndex={index === sessionItemIndex ? 0 : -1}
                  title={label}
                  className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent"
                  data-testid={`srcchat-session-${session.session_id}`}
                  aria-current={session.session_id === chat.activeSessionId}
                  onClick={() => selectSourceSession(session.session_id)}
                >
                  <span className="min-w-0 truncate font-medium">{label}</span>
                  <span className="ml-auto shrink-0 text-muted-foreground">{session.updated_at}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div
        ref={sourceMessagesRef}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"
        onScroll={scheduleSourceChatAnchor}
        data-testid="srcchat-messages"
      >
        {chatAnchorUnavailable && (
          <p
            className="text-xs font-medium text-amber-600"
            role="status"
            data-testid="srcchat-anchor-unavailable"
          >
            {t('research.editor.positionUnavailable')}
          </p>
        )}
        {returnTargetUnavailable && (
          <p
            className="text-xs font-medium text-amber-600"
            role="status"
            data-testid="srcchat-return-target-unavailable"
          >
            {t('research.source.returnUnavailable')}
          </p>
        )}
        {hasEarlierSourceMessages && (
          <div className="flex justify-center pb-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleLoadEarlierSourceMessages}
              disabled={loadingEarlierSourceMessages}
              data-testid="srcchat-load-earlier"
            >
              {loadingEarlierSourceMessages
                ? t('research.pagination.loadingMore')
                : t('research.pagination.loadMore')}
            </Button>
          </div>
        )}
        {chat.turns.length === 0 && (
          <p className="text-sm text-muted-foreground">{t('research.sourceChat.emptyState')}</p>
        )}
        {renderedSourceTurns.map((turn) =>
          turn.role === 'user' ? (
            <div
              key={turn.id}
              className="flex flex-col items-end gap-1"
              data-message-id={turn.serverMessageId ?? undefined}
            >
              <div className="max-w-[80%] rounded-lg bg-primary/10 px-3 py-2 text-sm">
                {turn.content}
              </div>
              {turn.selectionContextInvalid === true ? (
                <span
                  className="text-xs text-amber-700"
                  role="status"
                  data-testid="srcchat-selection-unavailable"
                >
                  {t('research.selection.unavailable')}
                </span>
              ) : turn.selectionContext !== undefined && turn.selectionContext !== null ? (
                <SelectionContextChip
                  selection={turn.selectionContext}
                  onClick={onSelectionJump}
                />
              ) : null}
            </div>
          ) : (
            <div key={turn.id} className="space-y-2" data-message-id={turn.serverMessageId ?? undefined}>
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
              <div className="rounded-lg border px-3 py-2 text-sm">
                {turn.content ? (
                  <MarkdownRenderer>{turn.content}</MarkdownRenderer>
                ) : (
                  <span className="text-muted-foreground">{t('research.chatNoAnswer')}</span>
                )}
              </div>

              {(sourceTurnUsageText(turn) !== '' ||
                turn.resolvedMode ||
                turn.degradationReasons.length > 0 ||
                turn.sourceRef) && (
                <div
                  className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                  data-testid={`srcchat-turn-meta-${turn.id}`}
                >
                  {turn.resolvedMode && (
                    <Badge variant="outline">
                      {t('research.sourceChat.modeLabel')}: {turn.resolvedMode}
                    </Badge>
                  )}
                  {turn.degradationReasons.length > 0 && (
                    <Badge variant="secondary">{t('research.sourceChat.degradedBadge')}</Badge>
                  )}
                  {turn.sourceRef && (
                    <span>
                      {t('research.sourceChat.sourceVersionLabel')}: {turn.sourceRef.documentVersion}
                    </span>
                  )}
                  {sourceTurnUsageText(turn) !== '' && (
                    <span>
                      {t('research.chatUsage')}: {sourceTurnUsageText(turn)}
                    </span>
                  )}
                </div>
              )}

              <ResearchCitationList
                citations={turn.citations}
                onCitationClick={(citation) => {
                  if (typeof citation.page_idx === 'number') {
                    onHighlightPage(citation.page_idx)
                  }
                  // Issue #1013 §2.10：记录 return target（citation 身份 +
                  // durable message_id）；不写/不依赖 chat_anchor。
                  onCitationReturn?.(citation, turn.serverMessageId ?? null)
                }}
              />

              {turn.status === 'reconnecting' && (
                <p className="text-xs font-medium text-amber-600" data-testid="srcchat-reconnecting">
                  {t('research.sourceChat.disconnected', { count: turn.reconnectCount })}
                </p>
              )}

              {turn.status === 'error' && (
                <div
                  className="space-y-1 rounded-lg border border-destructive/50 px-3 py-2 text-xs"
                  data-testid="srcchat-error"
                >
                  {/* RWV2-42（AC8/M1）：已知码 → sourceChat 专用文案或集中映射；
                      未知码 → generic 主文案；raw code/message 仅次级诊断 */}
                  <p className="font-medium text-destructive">
                    {localizedError(turn) ?? t(userErrorMessageKey(turn.errorCode))}
                  </p>
                  {!localizedError(turn) && (turn.errorMessage || turn.errorCode) && (
                    <p className="text-muted-foreground">
                      {turn.errorMessage || turn.errorCode}
                    </p>
                  )}
                  {/* #109（round-3 F-4）：Retry 是重新生成入口——模型禁用时
                      与其它入口一致不渲染（retry 直发 openResearchChatStream，
                      不经 runGuarded；shared+陈旧能力下点击会再拿 409）。 */}
                  {chat.retryableQuery !== null && canExecute && (
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="srcchat-error-retry"
                      onClick={chat.retry}
                    >
                      {t('research.sourceChat.retry')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ),
        )}
        {chat.isStreaming && (
          <p className="text-xs text-muted-foreground" data-testid="srcchat-streaming">
            {t('research.chatStreaming')}
          </p>
        )}
      </div>

      {wired && (
        <div className="border-t px-4 py-2 text-xs text-muted-foreground" data-testid="srcchat-draft-scope">
          <span className="font-medium">{t('research.sourceChat.title')}</span>
          {' · '}
          <code>{sourceId}</code>
        </div>
      )}
      {wired ? (
        <div className="border-t p-3">
          <ResearchDraftComposer
            editorSnapshot={editorSnapshot}
            conversationSnapshot={conversationSnapshot}
            gate={draftGate}
            gateReasonText={draftGateReasonText}
            onDraftChange={editor.setDraftText}
            onSend={submitEditorDraft}
            onRetrySave={editor.retrySave}
            onRestoreDraft={editor.restoreDraft}
            selectionChip={selectionChip}
            focusRequestToken={sourceComposerFocusToken}
          />
        </div>
      ) : (
      <>
      {/* #109（round-3）：legacy（未接线宿主）路径同样显示模型禁用原因——入口
          已由 canExecute 禁用，这里只补同一 blockedHint 文案，不新造文案。 */}
      {!canExecute && modelBlockedHint !== '' && (
        <p
          className="border-t px-3 py-2 text-xs text-amber-700"
          role="alert"
          data-testid="srcchat-model-blocked-hint"
        >
          {modelBlockedHint}
        </p>
      )}
      <div className="flex gap-2 border-t p-3">
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
          disabled={chat.isStreaming || !canExecute}
          placeholder={t('research.sourceChat.placeholder')}
          data-testid="srcchat-input"
        />
        <Button
          onClick={submit}
          disabled={!query.trim() || chat.isStreaming || !canExecute}
          data-testid="srcchat-send"
        >
          {t('research.sourceChat.send')}
        </Button>
      </div>
      </>
      )}
    </div>
  )
}
