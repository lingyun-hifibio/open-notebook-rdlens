/**
 * 嵌入式安全会话状态机（UI-01，设计 §4.1/§4.2；REQ-AUTH-02/REQ-EMB-01/02，
 * 契约 v0 §12）。
 *
 * 生命周期：构建 → 生成会话 nonce/channel → 向父页面精确 targetOrigin
 * 发送 `ready`（携带 schema/channel/nonce）→ 等待父页面 `token` →
 * `authenticated`。父页面驱动：`token`/`refresh`/`error`/`logout`/`destroy`。
 *
 * 安全规则：
 * - 每条入站消息经 `validateIncomingMessage` 五要素校验（origin / window
 *   source / schema / nonce / channel），伪造消息**静默丢弃**：不响应、
 *   不转换状态、不落日志正文。
 * - Token 只写 `token-store` 内存（REQ-EMB-02）；日志/指标不得包含 Token。
 * - `logout` 清除 Token 回到 `ready`；`destroy` 清除 Token、移除监听、
 *   进入终态 `destroyed`，之后不再接受任何消息。
 *
 * #1718 host_topbar_v1（加性扩展，契约 v0 §12.4）：
 * - `ready` 声明 `host_topbar_v1: true`；仅接受当前会话 authenticated、
 *   Token 未过期且字段合法的 `host_topbar` offer（offer_id 水位单调）。
 * - 顶栏实际提交 DOM 且可操作后由 UI 调用 `setTopbarAvailable(true)`，
 *   会话据此发送 `host_topbar_state { ready: true }` 并每 5 秒心跳；
 *   不可用/隐藏时停止心跳（隐藏不再确认，由宿主租期兜底）。
 * - Token 到期、身份失效、refresh 错误、pagehide 永久作废旧 offer 并发送
 *   一次 `offer_invalidated`；`temporarily_unavailable` 仅暂停。
 */

import {
  HOST_LANGUAGES,
  validateIncomingMessage,
  type HostLanguage,
  type PmErrorCode,
  type ValidatedInboundMessage,
} from './messages'
import {
  clearResearchToken,
  setResearchToken,
} from './token-store'
import {
  decodeResearchClaims,
  type ResearchRole,
} from './claims'

export type SessionStatus = 'booting' | 'ready' | 'authenticated' | 'error' | 'destroyed'

/** #1718：已协商的宿主顶栏接管状态；null/缺省表示当前无有效 offer。 */
export interface HostTopbarState {
  offerId: number
  username: string
  /** 已向宿主发送针对当前 offer 的有效 `ready: true` */
  ready: boolean
}

/** #1718：子端向宿主请求的有限顶栏动作。 */
export type HostTopbarActionRequest =
  | { action: 'back' }
  | { action: 'logout' }
  | { action: 'set_language'; language: HostLanguage }

/** #1718：子端心跳间隔（宿主租期 15 秒，连续 3 次心跳）。 */
export const HOST_TOPBAR_HEARTBEAT_INTERVAL_MS = 5000

export interface SessionState {
  status: SessionStatus
  /**
   * 认证代际（单调递增；DESIGN §3.2）：每条 `token`/`refresh` 消息处理成功
   * 都 +1（同一 token 重发也算），`logout`/`destroy` 也 +1。不得从
   * `tokenExpiresAt`/`projectId`/effect 派生——刷新后它必须可观察地变化，
   * 否则旧代响应无法与新一代区分。
   */
  authEpoch: number
  errorCode?: PmErrorCode
  errorMessage?: string
  tokenExpiresAt?: number
  /** Token subject; only used to namespace browser-local Research Scope state. */
  userId?: string
  /** UI-02：Token claims 中的项目 ID（工作台 Gateway 路径；服务端权威） */
  projectId?: string
  /** UI-02：Owner 写 / Admin 只读矩阵数据源（设计 §4.4） */
  role?: ResearchRole
  /** RWV2-50：父页下发的解析主题；仅 authenticated 态存续，离开即清 */
  embeddedTheme?: 'light' | 'dark'
  /**
   * W1 契约 v1（D-UI-02）：父页下发的语言偏好；仅 authenticated 态存续，
   * 离开即清。同值消息去重（与 theme 一致），非法值由消息层静默丢弃。
   */
  embeddedLanguage?: HostLanguage
  /**
   * W1 契约 v1（D-UI-01）：父页下发的项目可读名（token/refresh 可选字段）。
   * token 刷新**缺字段时保留**已有名字；logout/destroy 清除。
   * 缺失时顶栏回退到通用「Research」，不伪造项目身份。
   */
  embeddedProjectName?: string
  /**
   * #1718 host_topbar_v1：当前已协商的顶栏 offer；仅 authenticated 态存在，
   * 无 offer / 未认证 / offer 作废 / logout / error / destroy 时缺省。
   */
  hostTopbar?: HostTopbarState
}

export interface EmbeddedSessionOptions {
  /** 父页面精确 origin 白名单（五要素 origin 绑定） */
  allowedOrigins: readonly string[]
  /** postMessage targetOrigin（ready 使用精确 targetOrigin） */
  parentOrigin: string
  /** 期望的父窗口引用（event.source 校验）；默认 window.parent */
  expectedSource?: Window | null
  /** 测试注入：postMessage 发送；默认 window.parent.postMessage */
  post?: (data: unknown, targetOrigin: string) => void
  /** 测试注入：注册 message 监听；默认 window.addEventListener */
  addListener?: (handler: (event: MessageEvent) => void) => void
  /** 测试注入：移除 message 监听；默认 window.removeEventListener */
  removeListener?: (handler: (event: MessageEvent) => void) => void
}

export interface EmbeddedSession {
  /** PR5（D1）：请求宿主打开「添加资料」入库对话框 */
  requestIngest(): void
  /**
   * #1718：顶栏已实际提交 DOM 且具备全部宿主操作（true）或不可操作（false，
   * 如宽屏阅读/编辑遮蔽、卸载）。仅在有当前有效 offer 时产生协议消息。
   */
  setTopbarAvailable(available: boolean): void
  /** #1718：页面可见性（后台不发出可操作确认；恢复可见立即重新确认）。 */
  setPageVisible(visible: boolean): void
  /** #1718：pagehide/本地失效：永久废弃当前 offer 并尽力发送一次 false/offer_invalidated。 */
  invalidateTopbar(): void
  /** #1718：请求宿主动作；返回是否实际发出协议消息（门禁/幂等拒绝返回 false）。 */
  requestTopbarAction(request: HostTopbarActionRequest): boolean
  getState(): SessionState
  subscribe(listener: (state: SessionState) => void): () => void
  /** 清除 Token、移除监听、进入终态（组件卸载或 destroy 消息） */
  destroy(): void
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function createEmbeddedSession(options: EmbeddedSessionOptions): EmbeddedSession {
  const nonce = randomId('n_')
  const channel = randomId('ch_')
  const expectedSource = options.expectedSource !== undefined
    ? options.expectedSource
    : (typeof window !== 'undefined' ? window.parent : null)
  const post = options.post ?? ((data, targetOrigin) => window.parent.postMessage(data, targetOrigin))
  const addListener = options.addListener ?? ((handler) => window.addEventListener('message', handler))
  const removeListener = options.removeListener ?? ((handler) => window.removeEventListener('message', handler))

  let state: SessionState = { status: 'booting', authEpoch: 0 }
  let authEpoch = 0
  const listeners = new Set<(state: SessionState) => void>()
  let destroyed = false

  // ── #1718 host_topbar_v1 状态 ──
  // offer_id 水位与已作废集合在基础绑定（本 session 实例）存活期间保留，
  // logout 不清除；只有 destroy 才丢弃。
  let highestOfferId = 0
  const retiredOfferIds = new Set<number>()
  let currentOffer: HostTopbarState | null = null
  let topbarAvailable = false
  let pageVisible = true
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let tokenExpiryTimer: ReturnType<typeof setTimeout> | null = null
  const terminatedActions = new Set<'back' | 'logout'>()

  function setState(next: SessionState): void {
    const normalized: SessionState = { ...next }
    delete normalized.hostTopbar
    if (currentOffer !== null) {
      normalized.hostTopbar = { ...currentOffer }
    }
    state = normalized
    for (const listener of listeners) {
      listener(state)
    }
  }

  function tokenIsValid(): boolean {
    return (
      typeof state.tokenExpiresAt === 'number' &&
      Number.isFinite(state.tokenExpiresAt) &&
      Date.now() < state.tokenExpiresAt * 1000
    )
  }

  function clearHeartbeat(): void {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function clearExpiryTimer(): void {
    if (tokenExpiryTimer !== null) {
      clearTimeout(tokenExpiryTimer)
      tokenExpiryTimer = null
    }
  }

  function stopTopbarTimers(): void {
    clearHeartbeat()
    clearExpiryTimer()
  }

  function postTopbarState(
    offerId: number,
    ready: boolean,
    reason?: 'temporarily_unavailable' | 'offer_invalidated',
  ): void {
    const payload: Record<string, unknown> = {
      schema: 'research-v0',
      channel,
      nonce,
      type: 'host_topbar_state',
      offer_id: offerId,
      ready,
    }
    if (!ready && reason !== undefined) {
      payload.reason = reason
    }
    post(payload, options.parentOrigin)
  }

  /**
   * 作废当前 offer：停止定时器、永久退役该 ID、尽力发送一次
   * `false / offer_invalidated` 并清除本地接管状态。
   */
  function invalidateTopbarInternal(): void {
    stopTopbarTimers()
    const offer = currentOffer
    if (offer === null) return
    retiredOfferIds.add(offer.offerId)
    currentOffer = null
    if (!destroyed) {
      postTopbarState(offer.offerId, false, 'offer_invalidated')
      setState({ ...state })
    }
  }

  function scheduleExpiryTimer(): void {
    clearExpiryTimer()
    if (destroyed || currentOffer === null || state.status !== 'authenticated') return
    if (typeof state.tokenExpiresAt !== 'number' || !Number.isFinite(state.tokenExpiresAt)) {
      return
    }
    const remainingMs = state.tokenExpiresAt * 1000 - Date.now()
    if (remainingMs <= 0) {
      invalidateTopbarInternal()
      return
    }
    tokenExpiryTimer = setTimeout(() => {
      tokenExpiryTimer = null
      if (destroyed || currentOffer === null) return
      if (state.status !== 'authenticated' || !tokenIsValid()) {
        invalidateTopbarInternal()
      } else {
        scheduleExpiryTimer()
      }
    }, remainingMs)
  }

  function startHeartbeat(): void {
    if (heartbeatTimer !== null || destroyed) return
    heartbeatTimer = setInterval(() => {
      if (destroyed || currentOffer === null) {
        clearHeartbeat()
        return
      }
      if (state.status !== 'authenticated' || !tokenIsValid()) {
        invalidateTopbarInternal()
        return
      }
      if (!pageVisible || !topbarAvailable || !currentOffer.ready) {
        clearHeartbeat()
        return
      }
      postTopbarState(currentOffer.offerId, true)
    }, HOST_TOPBAR_HEARTBEAT_INTERVAL_MS)
  }

  /**
   * 在满足条件时确认当前 offer：发送 true、标记就绪并启动心跳。
   * 未认证/Token 过期/不可见/顶栏不可操作时静默等待；Token 过期则作废 offer。
   */
  function maybeConfirmTopbar(): void {
    if (destroyed || currentOffer === null) return
    if (state.status !== 'authenticated') return
    if (!tokenIsValid()) {
      invalidateTopbarInternal()
      return
    }
    if (!topbarAvailable || !pageVisible) return
    if (!currentOffer.ready) {
      currentOffer = { ...currentOffer, ready: true }
      setState({ ...state })
      postTopbarState(currentOffer.offerId, true)
      startHeartbeat()
      return
    }
    // 已就绪且心跳运行中：不重复确认（同身份 refresh 保留 offer 时
    // 由下一次心跳延续租期）；仅在曾暂停（如页面恢复可见）时立即重发。
    if (heartbeatTimer === null) {
      postTopbarState(currentOffer.offerId, true)
      startHeartbeat()
    }
  }

  function handleTopbarOffer(offerId: number, username: string): void {
    // offer 仅在当前会话已认证且 Token 未过期时接受；不推进水位。
    if (destroyed || state.status !== 'authenticated' || !tokenIsValid()) return
    if (retiredOfferIds.has(offerId)) return
    if (offerId < highestOfferId) return
    if (offerId === highestOfferId) {
      // 相同且仍有效的 offer 幂等重放；已作废的 ID 已在上方拒绝。
      return
    }
    // 更大的 offer 替换旧 offer（旧 ID 永久退役，旧确认/动作不再泄露）
    if (currentOffer !== null) {
      retiredOfferIds.add(currentOffer.offerId)
    }
    stopTopbarTimers()
    highestOfferId = offerId
    currentOffer = { offerId, username, ready: false }
    setState({ ...state })
    scheduleExpiryTimer()
    maybeConfirmTopbar()
  }

  function setTopbarAvailable(available: boolean): void {
    if (destroyed) return
    if (topbarAvailable === available) {
      if (available) maybeConfirmTopbar()
      return
    }
    topbarAvailable = available
    if (!available) {
      clearHeartbeat()
      if (currentOffer !== null && currentOffer.ready) {
        currentOffer = { ...currentOffer, ready: false }
        setState({ ...state })
        postTopbarState(currentOffer.offerId, false, 'temporarily_unavailable')
      }
      return
    }
    maybeConfirmTopbar()
  }

  function setPageVisible(visible: boolean): void {
    if (destroyed || pageVisible === visible) return
    pageVisible = visible
    if (!visible) {
      // 后台不视为可操作确认：停止心跳（宿主租期兜底）；不发 false
      clearHeartbeat()
      return
    }
    maybeConfirmTopbar()
  }

  function requestTopbarAction(request: HostTopbarActionRequest): boolean {
    if (destroyed || currentOffer === null) return false
    if (state.status !== 'authenticated') return false
    if (!tokenIsValid()) {
      invalidateTopbarInternal()
      return false
    }
    if (!currentOffer.ready) return false
    if (request.action === 'back' || request.action === 'logout') {
      if (terminatedActions.has(request.action)) return false
      terminatedActions.add(request.action)
      post(
        {
          schema: 'research-v0',
          channel,
          nonce,
          type: 'host_topbar_action',
          offer_id: currentOffer.offerId,
          action: request.action,
        },
        options.parentOrigin,
      )
      return true
    }
    if (request.action === 'set_language') {
      if (!(HOST_LANGUAGES as readonly string[]).includes(request.language)) return false
      // 同值幂等：不重复请求宿主，直到宿主经既有 language 消息回传。
      if (state.embeddedLanguage === request.language) return false
      post(
        {
          schema: 'research-v0',
          channel,
          nonce,
          type: 'host_topbar_action',
          offer_id: currentOffer.offerId,
          action: 'set_language',
          language: request.language,
        },
        options.parentOrigin,
      )
      return true
    }
    return false
  }

  function clearOfferOnTermination(): void {
    stopTopbarTimers()
    if (currentOffer !== null) {
      retiredOfferIds.add(currentOffer.offerId)
      currentOffer = null
    }
  }

  function handleMessage(message: ValidatedInboundMessage): void {
    switch (message.type) {
      case 'token':
      case 'refresh': {
        // UI-02：claims 解码 fail-closed——无法确定项目/角色时拒绝
        // authenticated，不驻留 Token，工作台不猜测 Gateway 路径或权限
        // （契约 v0 §4.1；设计 §4.4）。签名/权威校验仍在 Gateway。
        const claims = decodeResearchClaims(message.token)
        if (claims === null) {
          // session_invalid 属于“令牌不可信”：立即清空身份（§3.2 清空分支），
          // 并推进代际使旧代请求/回调一律失效。
          invalidateTopbarInternal()
          clearResearchToken()
          authEpoch += 1
          setState({
            status: 'error',
            errorCode: 'session_invalid',
            errorMessage: 'research token claims are invalid',
            authEpoch,
          })
          break
        }
        // 旧 Token 已过期而过期定时器尚未触发（如事件循环延迟）：
        // 同身份有效 refresh 也不得让旧 offer 继续存活（契约 §12.4：Token
        // 到期即撤销 offer；新 Token 由宿主发新 offer 重建接管）。
        const previousOfferExpired = currentOffer !== null && !tokenIsValid()
        // 首次交付或过期前刷新：替换内存 Token（REQ-EMB-02）。
        // 每条成功 token/refresh（含同 token 重发）都推进 authEpoch：
        // 新代 transport 与旧代在途回调据此区分。
        setResearchToken(message.token, message.expiresAt)
        authEpoch += 1
        const previousAuthenticated = state.status === 'authenticated'
        const sameIdentity =
          previousAuthenticated &&
          state.userId === claims.userId &&
          state.projectId === claims.projectId &&
          state.role === claims.role
        if (!sameIdentity) {
          // 身份变化（或从未认证）：旧 offer 立即作废；单次终止动作重新计数。
          if (currentOffer !== null) {
            invalidateTopbarInternal()
          }
          terminatedActions.clear()
        } else if (previousOfferExpired) {
          invalidateTopbarInternal()
        }
        setState({
          status: 'authenticated',
          authEpoch,
          tokenExpiresAt: message.expiresAt,
          userId: claims.userId,
          projectId: claims.projectId,
          role: claims.role,
          // RWV2-50：Token 刷新不抹掉已应用主题（仅 authenticated 前态携带）
          embeddedTheme: previousAuthenticated ? state.embeddedTheme : undefined,
          // W1 契约 v1（D-UI-02）：语言随认证存续，刷新同值保留。
          embeddedLanguage: previousAuthenticated ? state.embeddedLanguage : undefined,
          // W1 契约 v1（D-UI-01）：project 缺省时保留已有项目名（refresh 不丢名）。
          embeddedProjectName:
            message.project !== undefined
              ? message.project.name
              : previousAuthenticated
                ? state.embeddedProjectName
                : undefined,
        })
        if (currentOffer !== null) {
          // 同身份 refresh 保留 offer；按新到期时间重排失效定时器，
          // 已就绪且心跳运行时不重复确认。
          scheduleExpiryTimer()
          maybeConfirmTopbar()
        }
        break
      }
      case 'error':
        // bootstrap/刷新失败：不清除既有 Token（过期前仍有效，父页面重试刷新）。
        // 若此前已认证成功，显式保留最后身份（projectId/role/userId）供 shell
        // 维持 Provider 挂载并遮蔽（DESIGN §3.2）；从未认证过则保持空白错误页。
        invalidateTopbarInternal()
        setState({
          status: 'error',
          authEpoch,
          errorCode: message.code,
          errorMessage: message.message,
          ...(state.userId !== undefined
            ? {
                tokenExpiresAt: state.tokenExpiresAt,
                userId: state.userId,
                projectId: state.projectId,
                role: state.role,
                embeddedTheme: state.embeddedTheme,
                embeddedLanguage: state.embeddedLanguage,
                embeddedProjectName: state.embeddedProjectName,
              }
            : {}),
        })
        break
      case 'logout':
        // 立即清除 Token 与内存状态，回到等待状态；代际 +1 使旧代全部失效。
        clearOfferOnTermination()
        terminatedActions.clear()
        clearResearchToken()
        authEpoch += 1
        setState({ status: 'ready', authEpoch })
        break
      case 'destroy':
        destroy()
        break
      case 'language':
        // W1 契约 v1（D-UI-02）：与 theme 同一 fail-closed 语义——只在
        // authenticated 后应用；同值去重，避免宿主重放触发冗余 changeLanguage。
        if (state.status === 'authenticated' && state.embeddedLanguage !== message.language) {
          setState({ ...state, embeddedLanguage: message.language })
        }
        break
      case 'theme':
        // RWV2-50：父页主题仅在 authenticated 后应用（fail-closed）；
        // 未认证时忽略——父页在每次成功 token 交付后重放当前主题。
        // 同值消息跳过：父页重放（bind/refresh）与手动切换可能重复同值，
        // 会话层去重避免向 shell 推冗余通知（store 侧另有 early-return）。
        if (state.status === 'authenticated' && state.embeddedTheme !== message.theme) {
          setState({ ...state, embeddedTheme: message.theme })
        }
        break
      case 'host_topbar':
        handleTopbarOffer(message.offerId, message.username)
        break
    }
  }

  function onMessage(event: MessageEvent): void {
    if (destroyed) {
      return
    }
    const validated = validateIncomingMessage(event.data, {
      origin: event.origin,
      sourceMatches: event.source === expectedSource,
      allowedOrigins: options.allowedOrigins,
      nonce,
      channel,
    })
    if (validated === null) {
      // 伪造/非法消息：静默拒绝，不响应、不落日志
      return
    }
    handleMessage(validated)
  }

  addListener(onMessage)

  // ready 握手：精确 targetOrigin；nonce/channel 由本会话生成并由父页面回显
  post(
    {
      schema: 'research-v0',
      channel,
      type: 'ready',
      nonce,
      // #1718：显式声明 host_topbar_v1 扩展能力（旧主体忽略未知字段）
      host_topbar_v1: true,
    },
    options.parentOrigin,
  )
  setState({ status: 'ready', authEpoch })

  function destroy(): void {
    if (destroyed) {
      return
    }
    destroyed = true
    stopTopbarTimers()
    retiredOfferIds.add(currentOffer?.offerId ?? 0)
    currentOffer = null
    terminatedActions.clear()
    removeListener(onMessage)
    clearResearchToken()
    authEpoch += 1
    setState({ status: 'destroyed', authEpoch })
  }

  /**
   * PR5（D1/D-06）：请求宿主打开入库对话框（无载荷；project_id 由宿主路由
   * 决定）。未绑定/已销毁时静默忽略（宿主在握手前也不接受）。
   */
  function requestIngest(): void {
    post({ schema: 'research-v0', channel, type: 'open_ingest' }, options.parentOrigin)
  }

  return {
    requestIngest,
    setTopbarAvailable,
    setPageVisible,
    invalidateTopbar: invalidateTopbarInternal,
    requestTopbarAction,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      // 立即回放当前状态（订阅即快照）
      listener(state)
      return () => {
        listeners.delete(listener)
      }
    },
    destroy,
  }
}
