import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createEmbeddedSession,
  type EmbeddedSession,
  type SessionState,
} from './session'
import { clearResearchToken, getResearchToken, getResearchTokenExpiry } from './token-store'

// UI-01 Red：安全会话状态机（REQ-AUTH-02/REQ-EMB-02，契约 v0 §12）——
// ready 精确 targetOrigin、token 只存内存、refresh/logout/destroy 正确、
// 伪造消息静默不响应、销毁后不再接受消息。

const PARENT_ORIGIN = 'https://rdlens.example.com'

interface Harness {
  session: EmbeddedSession
  posted: Array<{ data: Record<string, unknown>; targetOrigin: string }>
  states: SessionState[]
  dispatch: (payload: { data?: unknown; origin?: string; source?: unknown }) => void
  listeners: Array<(event: MessageEvent) => void>
}

function makeHarness(): Harness {
  const posted: Harness['posted'] = []
  const listeners: Harness['listeners'] = []
  const states: SessionState[] = []
  const session = createEmbeddedSession({
    allowedOrigins: [PARENT_ORIGIN],
    parentOrigin: PARENT_ORIGIN,
    post: (data, targetOrigin) => {
      posted.push({ data: data as Record<string, unknown>, targetOrigin })
    },
    addListener: (fn) => {
      listeners.push(fn)
    },
    removeListener: (fn) => {
      const idx = listeners.indexOf(fn)
      if (idx >= 0) listeners.splice(idx, 1)
    },
    expectedSource: 'window-parent-ref' as unknown as Window,
  })
  session.subscribe((state) => states.push(state))
  return {
    session,
    posted,
    states,
    dispatch: (payload) => {
      for (const fn of [...listeners]) {
        fn({
          data: payload.data,
          origin: payload.origin ?? PARENT_ORIGIN,
          // 合法消息默认携带期望的父窗口引用（expectedSource）
          source: payload.source ?? 'window-parent-ref',
        } as MessageEvent)
      }
    },
    listeners,
  }
}

/** 基于当前 harness 的 ready 握手（nonce/channel 回显）构造入站消息。 */
function inboundMessage(
  ready: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    schema: 'research-v0',
    channel: String(ready.channel),
    type: 'token',
    nonce: String(ready.nonce),
    token: validToken(),
    expires_at: 1754460300,
    ...overrides,
  }
}

// UI-02：携带合法 claims 的 Research Token（契约 v0 §4.1）。authenticated
// 状态从此携带 projectId/role（工作台 Gateway 路径与 Owner 写/Admin 只读
// 矩阵的数据源），Token 仍只驻留内存（REQ-EMB-02）。
function validToken(claims: Record<string, unknown> = {}): string {
  const payload = {
    sub: 'user_1',
    project_id: 'proj_abc',
    role: 'owner',
    scopes: ['workspace:read', 'notes:write', 'research:run'],
    aud: 'research-workspace',
    iat: 1754460000,
    nbf: 1754460000,
    exp: 1754460300,
    jti: 'j_1',
    ...claims,
  }
  const b64 = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url')
  return `header.${b64}.signature`
}

describe('createEmbeddedSession（REQ-EMB-01/02，契约 v0 §12）', () => {
  beforeEach(() => {
    clearResearchToken()
  })

  afterEach(() => {
    clearResearchToken()
    vi.restoreAllMocks()
  })

  it('构建后立即向精确 targetOrigin 发送 ready（携带 schema/channel/nonce）', () => {
    const h = makeHarness()
    expect(h.posted).toHaveLength(1)
    expect(h.posted[0].targetOrigin).toBe(PARENT_ORIGIN)
    expect(h.posted[0].data.schema).toBe('research-v0')
    expect(h.posted[0].data.type).toBe('ready')
    expect(String(h.posted[0].data.nonce)).toMatch(/^n_/)
    expect(String(h.posted[0].data.channel)).toMatch(/^ch_/)
    expect(h.posted[0].data.nonce).not.toBe(h.posted[0].data.channel)
  })

  it('合法 token 消息进入 authenticated，Token 只驻留内存', () => {
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data) })
    expect(h.session.getState().status).toBe('authenticated')
    expect(getResearchToken()).toBe(validToken())
    expect(getResearchTokenExpiry()).toBe(1754460300)
    // Token 不进入任何 Web Storage（REQ-EMB-02）
    expect(window.localStorage.getItem('auth-storage')).toBeNull()
    expect(window.sessionStorage.length).toBe(0)
  })

  it('refresh 替换 Token 与过期时间，状态保持 authenticated', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({
      data: inboundMessage(ready, {
        type: 'refresh',
        token: validToken({ project_id: 'proj_refreshed' }),
        expires_at: 1754460900,
      }),
    })
    expect(h.session.getState().status).toBe('authenticated')
    expect(getResearchToken()).toBe(validToken({ project_id: 'proj_refreshed' }))
    expect(getResearchTokenExpiry()).toBe(1754460900)
  })

  it('authEpoch 单调递增：每条成功 token/refresh（含同 token 重发）、logout、destroy 都 +1（review D8/F5）', () => {
    const h = makeHarness()
    expect(h.session.getState().authEpoch).toBe(0)
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    expect(h.session.getState().authEpoch).toBe(1)
    // 同一 token 重发也是新的认证代际（服务端可能已换权限/项目）
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh' }) })
    expect(h.session.getState().authEpoch).toBe(2)
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh', token: validToken({ project_id: 'proj_x' }) }) })
    expect(h.session.getState().authEpoch).toBe(3)
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    expect(h.session.getState().authEpoch).toBe(4)
    h.dispatch({ data: inboundMessage(ready, { type: 'destroy' }) })
    expect(h.session.getState().authEpoch).toBe(5)
    // 不得从 tokenExpiresAt/projectId 派生：destroy 后仍保留最后的递增计数
    expect(h.session.getState().authEpoch).toBeGreaterThan(3)
  })

  // ── UI-02：authenticated 携带 projectId/role（工作台路径与权限矩阵）──

  it('合法 token 进入 authenticated 并携带 userId、projectId 与 role（owner）', () => {
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data) })
    const state = h.session.getState()
    expect(state.status).toBe('authenticated')
    expect(state.userId).toBe('user_1')
    expect(state.projectId).toBe('proj_abc')
    expect(state.role).toBe('owner')
  })

  it('admin_readonly token 的角色正确透出（Admin 只读矩阵数据源）', () => {
    const h = makeHarness()
    h.dispatch({
      data: inboundMessage(h.posted[0].data, {
        token: validToken({ role: 'admin_readonly', scopes: ['workspace:read'] }),
      }),
    })
    const state = h.session.getState()
    expect(state.status).toBe('authenticated')
    expect(state.projectId).toBe('proj_abc')
    expect(state.role).toBe('admin_readonly')
  })

  it('claims 非法（非 JWT）的 token 拒绝进入 authenticated：error session_invalid', () => {
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data, { token: 'garbage-token' }) })
    const state = h.session.getState()
    expect(state.status).toBe('error')
    expect(state.errorCode).toBe('session_invalid')
    expect(getResearchToken()).toBeNull()
  })

  it('claims 缺 project_id 的 token 拒绝进入 authenticated（fail-closed，不猜测路径）', () => {
    const h = makeHarness()
    const bad = validToken({ project_id: undefined, role: 'owner' })
    h.dispatch({ data: inboundMessage(h.posted[0].data, { token: bad }) })
    expect(h.session.getState().status).toBe('error')
    expect(h.session.getState().errorCode).toBe('session_invalid')
  })

  it('refresh 携带非法 claims 时进入 error，不保留旧 claims 状态', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    expect(h.session.getState().projectId).toBe('proj_abc')
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh', token: 'bad.jwt' }) })
    expect(h.session.getState().status).toBe('error')
    expect(h.session.getState().errorCode).toBe('session_invalid')
  })

  it('logout 清除 Token 与 projectId/role（回到 ready 等待新 Token）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    expect(h.session.getState().projectId).toBe('proj_abc')
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    const state = h.session.getState()
    expect(state.status).toBe('ready')
    expect(state.projectId).toBeUndefined()
    expect(state.role).toBeUndefined()
    expect(getResearchToken()).toBeNull()
  })

  it('destroy 后 projectId/role 清空，不留工作台上下文残留', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'destroy' }) })
    expect(h.session.getState().status).toBe('destroyed')
    expect(h.session.getState().projectId).toBeUndefined()
    expect(h.session.getState().role).toBeUndefined()
  })

  it('error 消息进入 error 状态并携带 code/message', () => {
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data, { type: 'error', code: 'bootstrap_failed', message: 'mapping unavailable' }) })
    expect(h.session.getState().status).toBe('error')
    expect(h.session.getState().errorCode).toBe('bootstrap_failed')
    expect(h.session.getState().errorMessage).toBe('mapping unavailable')
  })

  it('logout 立即清除 Token 并回到 ready（等待新 Token）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    expect(getResearchToken()).not.toBeNull()
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    expect(h.session.getState().status).toBe('ready')
    expect(getResearchToken()).toBeNull()
    expect(window.localStorage.getItem('auth-storage')).toBeNull()
  })

  it('destroy 清除 Token、移除监听并进入终态，之后不再处理任何消息', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'destroy' }) })
    expect(h.session.getState().status).toBe('destroyed')
    expect(getResearchToken()).toBeNull()
    expect(h.listeners).toHaveLength(0)
    // 销毁后再来的合法 token 也静默忽略（不产生新的状态转换）
    h.dispatch({ data: inboundMessage(ready, { token: 'jwt.after.destroy' }) })
    expect(h.session.getState().status).toBe('destroyed')
    expect(getResearchToken()).toBeNull()
    expect(h.states.map((s) => s.status)).toEqual(['ready', 'authenticated', 'destroyed'])
  })

  it('外部 destroy()（组件卸载）与 destroy 消息语义一致', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.session.destroy()
    expect(h.session.getState().status).toBe('destroyed')
    expect(getResearchToken()).toBeNull()
    expect(h.listeners).toHaveLength(0)
  })

  it('伪造 origin/source/nonce/channel/schema 的消息一律静默：状态与 Token 不变', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    const forged = [
      inboundMessage(ready, { nonce: 'n_forged' }),
      inboundMessage(ready, { channel: 'ch_forged' }),
      inboundMessage(ready, { schema: 'research-v9' }),
      inboundMessage(ready, { type: 'hack' }),
    ]
    for (const data of forged) {
      h.dispatch({ data })
    }
    h.dispatch({ data: inboundMessage(ready), origin: 'https://evil.example.com' })
    h.dispatch({ data: inboundMessage(ready), source: 'not-the-parent' })
    expect(h.session.getState().status).toBe('ready')
    expect(getResearchToken()).toBeNull()
    expect(h.states.length).toBe(1) // 仅初始 ready 状态，无任何转换
    expect(h.posted).toHaveLength(1) // 未发送任何响应
    expect(ready.nonce).toBeTruthy()
  })

  it('Token 交付/刷新期间不写入 console 日志（REQ-EMB-02 日志无 Token）', () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh', token: 'jwt.secret.2' }) })
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    const all = [...consoleSpy.mock.calls, ...warnSpy.mock.calls].map((c) => c.join(' ')).join('\n')
    expect(all).not.toContain('research.jwt.payload')
    expect(all).not.toContain('jwt.secret.2')
  })

  it('消息校验失败不落日志正文（伪造消息静默拒绝）', () => {
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data), origin: 'https://evil.example.com' })
    expect(consoleSpy).not.toHaveBeenCalled()
  })

  // ── RWV2-50：embedded theme（authenticated 后应用；refresh 保留；离开即清）──

  it('authenticated 态收到 theme 消息后状态携带 embeddedTheme 且 claims 字段保留', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'dark' }) })
    const state = h.session.getState()
    expect(state.status).toBe('authenticated')
    expect(state.embeddedTheme).toBe('dark')
    expect(state.userId).toBe('user_1')
    expect(state.projectId).toBe('proj_abc')
    expect(state.role).toBe('owner')
  })

  it('未 authenticated（ready）时 theme 静默忽略（fail-closed）', () => {
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data, { type: 'theme', theme: 'dark' }) })
    expect(h.session.getState().status).toBe('ready')
    expect(h.session.getState().embeddedTheme).toBeUndefined()
    expect(h.states.length).toBe(1)
  })

  it('refresh 后 embeddedTheme 保留（不因 Token 刷新打回独立主题）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'dark' }) })
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh', expires_at: 1754460900 }) })
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.getState().embeddedTheme).toBe('dark')
  })

  it('logout 后 embeddedTheme 清空（回到独立 fallback 语义）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'dark' }) })
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    expect(h.session.getState().status).toBe('ready')
    expect(h.session.getState().embeddedTheme).toBeUndefined()
  })

  it('theme 载荷越界的消息被静默拒绝，状态不变', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    const transitionsBefore = h.states.length
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'system' }) })
    expect(h.states.length).toBe(transitionsBefore)
    expect(h.session.getState().embeddedTheme).toBeUndefined()
  })

  it('error 态收到 theme 被忽略（仅 authenticated 应用）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'error', code: 'refresh_failed', message: 'gateway outage' }) })
    expect(h.session.getState().status).toBe('error')
    const transitionsBefore = h.states.length
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'dark' }) })
    expect(h.states.length).toBe(transitionsBefore)
    expect(h.session.getState().embeddedTheme).toBeUndefined()
  })

  it('同值 theme 重复消息不产生新的状态转换（父页重放去重）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'dark' }) })
    const transitionsBefore = h.states.length
    h.dispatch({ data: inboundMessage(ready, { type: 'theme', theme: 'dark' }) })
    expect(h.states.length).toBe(transitionsBefore)
    expect(h.session.getState().embeddedTheme).toBe('dark')
  })
})

// ── W1 宿主契约 v1（#1104）：宿主语言与项目名（D-UI-01 / D-UI-02） ──

describe('createEmbeddedSession · 宿主语言（D-UI-02）', () => {
  beforeEach(() => {
    clearResearchToken()
  })

  afterEach(() => {
    clearResearchToken()
    vi.restoreAllMocks()
  })

  it('未认证时 language 消息被忽略（与 theme 同一 fail-closed 语义）', () => {
    const h = makeHarness()
    const transitionsBefore = h.states.length
    h.dispatch({ data: inboundMessage(h.posted[0].data, { type: 'language', language: 'zh-CN' }) })
    expect(h.session.getState().status).toBe('ready')
    expect(h.session.getState().embeddedLanguage).toBeUndefined()
    expect(h.states.length).toBe(transitionsBefore)
  })

  it('认证后 language 消息生效，同值去重', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'language', language: 'zh-CN' }) })
    expect(h.session.getState().embeddedLanguage).toBe('zh-CN')
    const transitionsBefore = h.states.length
    h.dispatch({ data: inboundMessage(ready, { type: 'language', language: 'zh-CN' }) })
    expect(h.states.length).toBe(transitionsBefore)
    h.dispatch({ data: inboundMessage(ready, { type: 'language', language: 'en-US' }) })
    expect(h.session.getState().embeddedLanguage).toBe('en-US')
  })

  it('非法 language 载荷被静默拒绝，状态不变', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    const transitionsBefore = h.states.length
    h.dispatch({ data: inboundMessage(ready, { type: 'language', language: 'fr-FR' }) })
    expect(h.states.length).toBe(transitionsBefore)
    expect(h.session.getState().embeddedLanguage).toBeUndefined()
  })

  it('token 刷新保留已应用语言；logout 清除', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready) })
    h.dispatch({ data: inboundMessage(ready, { type: 'language', language: 'zh-CN' }) })
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh', expires_at: 1754460900 }) })
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.getState().embeddedLanguage).toBe('zh-CN')
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    expect(h.session.getState().embeddedLanguage).toBeUndefined()
  })
})

describe('createEmbeddedSession · 宿主项目名（D-UI-01）', () => {
  beforeEach(() => {
    clearResearchToken()
  })

  afterEach(() => {
    clearResearchToken()
    vi.restoreAllMocks()
  })

  it('token 携带 project.name → 写入会话语义状态', () => {
    const h = makeHarness()
    h.dispatch({ data: inboundMessage(h.posted[0].data, { project: { name: 'CAR-T 研究' } }) })
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.getState().embeddedProjectName).toBe('CAR-T 研究')
  })

  it('refresh 缺 project 字段时保留已有项目名（不因刷新丢名）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready, { project: { name: 'Project A' } }) })
    h.dispatch({ data: inboundMessage(ready, { type: 'refresh', expires_at: 1754460900 }) })
    expect(h.session.getState().embeddedProjectName).toBe('Project A')
  })

  it('refresh 携带新 project 时更新项目名；logout/destroy 清除', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready, { project: { name: 'Project A' } }) })
    h.dispatch({
      data: inboundMessage(ready, {
        type: 'refresh',
        project: { name: 'Project B' },
        expires_at: 1754460900,
      }),
    })
    expect(h.session.getState().embeddedProjectName).toBe('Project B')
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    expect(h.session.getState().embeddedProjectName).toBeUndefined()

    h.dispatch({ data: inboundMessage(ready, { project: { name: 'Project C' } }) })
    h.dispatch({ data: inboundMessage(ready, { type: 'destroy' }) })
    expect(h.session.getState().embeddedProjectName).toBeUndefined()
  })

  it('非法 project 载荷整条消息丢弃（不进入 authenticated，不降级伪造项目名）', () => {
    const h = makeHarness()
    const stateBefore = h.session.getState()
    h.dispatch({ data: inboundMessage(h.posted[0].data, { project: { name: 'A'.repeat(201) } }) })
    expect(h.session.getState()).toEqual(stateBefore)
    expect(h.session.getState().status).toBe('ready')
  })

  it('曾认证后 error 态保留项目名（与 theme 的保留分支一致）', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    h.dispatch({ data: inboundMessage(ready, { project: { name: 'Project A' } }) })
    h.dispatch({
      data: inboundMessage(ready, {
        type: 'error',
        code: 'refresh_failed',
        message: 'gateway outage',
      }),
    })
    expect(h.session.getState().status).toBe('error')
    expect(h.session.getState().embeddedProjectName).toBe('Project A')
  })
})

// ── #1718 host_topbar_v1：顶栏扩展协商、心跳、水位与动作 ──

describe('createEmbeddedSession · host_topbar_v1（#1718）', () => {
  const NOW = Date.parse('2026-01-01T00:00:00Z')
  const EXPIRES_AT = Math.floor(NOW / 1000) + 300

  beforeEach(() => {
    clearResearchToken()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
    clearResearchToken()
    vi.restoreAllMocks()
  })

  function topbarMessage(
    ready: Record<string, unknown>,
    overrides: Record<string, unknown> = {},
  ) {
    return {
      schema: 'research-v0',
      channel: String(ready.channel),
      nonce: String(ready.nonce),
      type: 'host_topbar',
      offer_id: 1,
      username: 'researcher',
      ...overrides,
    }
  }

  function authenticate(h: Harness, overrides: Record<string, unknown> = {}) {
    const ready = h.posted[0].data
    h.dispatch({
      data: inboundMessage(ready, { expires_at: EXPIRES_AT, ...overrides }),
    })
    return ready
  }

  function acceptOffer(
    h: Harness,
    ready: Record<string, unknown>,
    offerId = 1,
    extra: Record<string, unknown> = {},
  ) {
    h.dispatch({ data: topbarMessage(ready, { offer_id: offerId, ...extra }) })
  }

  function topbarPosts(h: Harness) {
    return h.posted.filter((p) => String(p.data.type).startsWith('host_topbar'))
  }

  function statePosts(h: Harness) {
    return topbarPosts(h).filter((p) => p.data.type === 'host_topbar_state')
  }

  function actionPosts(h: Harness) {
    return topbarPosts(h).filter((p) => p.data.type === 'host_topbar_action')
  }

  it('ready 声明 host_topbar_v1 并保留既有基础字段', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    expect(ready.host_topbar_v1).toBe(true)
    expect(ready.schema).toBe('research-v0')
    expect(ready.type).toBe('ready')
    expect(String(ready.nonce)).toMatch(/^n_/)
    expect(String(ready.channel)).toMatch(/^ch_/)
  })

  it('未认证或字段非法时静默忽略 offer：无状态变化、无响应', () => {
    const h = makeHarness()
    const ready = h.posted[0].data
    const statesBefore = h.states.length
    acceptOffer(h, ready)
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(h.states.length).toBe(statesBefore)
    expect(topbarPosts(h)).toHaveLength(0)

    authenticate(h)
    const authedStates = h.states.length
    acceptOffer(h, ready, 1, { username: 'a'.repeat(65) })
    acceptOffer(h, ready, 0)
    acceptOffer(h, ready, 1, { token: validToken() })
    for (const extra of [{ extra: true }, { reason: 'temporarily_unavailable' }]) {
      acceptOffer(h, ready, 1, extra)
    }
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(h.states.length).toBe(authedStates)
    expect(topbarPosts(h)).toHaveLength(0)
  })

  it('认证后接受 offer；顶栏未渲染可操作前不确认', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    acceptOffer(h, ready)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 1,
      username: 'researcher',
      ready: false,
    })
    expect(statePosts(h)).toHaveLength(0)
  })

  it('顶栏可操作后立即确认并每 5 秒心跳（含完整绑定字段、true 禁 reason）', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    acceptOffer(h, ready)
    h.session.setTopbarAvailable(true)
    expect(statePosts(h)).toHaveLength(1)
    expect(statePosts(h)[0].targetOrigin).toBe(PARENT_ORIGIN)
    expect(statePosts(h)[0].data).toEqual({
      schema: 'research-v0',
      channel: ready.channel,
      nonce: ready.nonce,
      type: 'host_topbar_state',
      offer_id: 1,
      ready: true,
    })
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 1,
      username: 'researcher',
      ready: true,
    })

    vi.advanceTimersByTime(4999)
    expect(statePosts(h)).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(statePosts(h)).toHaveLength(2)
    vi.advanceTimersByTime(5000)
    expect(statePosts(h)).toHaveLength(3)
    expect(statePosts(h)[2].data).toMatchObject({ offer_id: 1, ready: true })
  })

  it('顶栏在 offer 到达前已可操作：offer 到达后立即确认', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    expect(statePosts(h)).toHaveLength(0)
    acceptOffer(h, ready)
    expect(statePosts(h)).toHaveLength(1)
    expect(statePosts(h)[0].data).toMatchObject({ offer_id: 1, ready: true })
  })

  it('暂不可用发送 temporarily_unavailable 并暂停心跳；恢复后对同一 offer 重新确认', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    acceptOffer(h, ready)
    h.session.setTopbarAvailable(true)
    vi.advanceTimersByTime(5000)
    expect(statePosts(h)).toHaveLength(2)

    h.session.setTopbarAvailable(false)
    expect(statePosts(h)).toHaveLength(3)
    expect(statePosts(h)[2].data).toEqual({
      schema: 'research-v0',
      channel: ready.channel,
      nonce: ready.nonce,
      type: 'host_topbar_state',
      offer_id: 1,
      ready: false,
      reason: 'temporarily_unavailable',
    })
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 1,
      username: 'researcher',
      ready: false,
    })
    vi.advanceTimersByTime(20000)
    expect(statePosts(h)).toHaveLength(3)

    h.session.setTopbarAvailable(true)
    expect(statePosts(h)).toHaveLength(4)
    expect(statePosts(h)[3].data).toMatchObject({ offer_id: 1, ready: true })
    expect(h.session.getState().hostTopbar?.offerId).toBe(1)
    expect(h.session.getState().hostTopbar?.ready).toBe(true)
    vi.advanceTimersByTime(5000)
    expect(statePosts(h)).toHaveLength(5)
  })

  it('动作门禁：未确认/不可操作时拒绝；确认后发送精确 host_topbar_action', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    acceptOffer(h, ready)
    expect(h.session.requestTopbarAction({ action: 'set_language', language: 'zh-CN' })).toBe(false)
    expect(actionPosts(h)).toHaveLength(0)

    h.session.setTopbarAvailable(true)
    expect(h.session.requestTopbarAction({ action: 'set_language', language: 'zh-CN' })).toBe(true)
    expect(actionPosts(h)).toHaveLength(1)
    expect(actionPosts(h)[0].targetOrigin).toBe(PARENT_ORIGIN)
    expect(actionPosts(h)[0].data).toEqual({
      schema: 'research-v0',
      channel: ready.channel,
      nonce: ready.nonce,
      type: 'host_topbar_action',
      offer_id: 1,
      action: 'set_language',
      language: 'zh-CN',
    })

    // 宿主经既有 language 回传后同值幂等
    h.dispatch({ data: inboundMessage(ready, { type: 'language', language: 'zh-CN' }) })
    expect(h.session.requestTopbarAction({ action: 'set_language', language: 'zh-CN' })).toBe(false)
    expect(actionPosts(h)).toHaveLength(1)
    expect(h.session.requestTopbarAction({ action: 'set_language', language: 'en-US' })).toBe(true)
    expect(actionPosts(h)[1].data).toMatchObject({ action: 'set_language', language: 'en-US' })

    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(true)
    expect(actionPosts(h)[2].data).toEqual({
      schema: 'research-v0',
      channel: ready.channel,
      nonce: ready.nonce,
      type: 'host_topbar_action',
      offer_id: 1,
      action: 'back',
    })
    // 返回/退出单次终止分派
    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(false)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(true)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(false)
    expect(actionPosts(h)).toHaveLength(4)

    // 暂不可用后动作同样被门禁
    h.session.setTopbarAvailable(false)
    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(false)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(false)
    h.session.setTopbarAvailable(true)
    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(false)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(false)
    expect(actionPosts(h)).toHaveLength(4)
  })

  it('offer_id 水位：更小/重复 offer 静默；更大 offer 替换旧 offer 并重新确认', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 2)
    vi.advanceTimersByTime(5000)
    const postsBefore = topbarPosts(h).length
    const statesBefore = h.states.length

    acceptOffer(h, ready, 1)
    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar).toMatchObject({ offerId: 2, ready: true })
    expect(topbarPosts(h)).toHaveLength(postsBefore)
    expect(h.states.length).toBe(statesBefore)

    acceptOffer(h, ready, 3)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 3,
      username: 'researcher',
      ready: true,
    })
    const afterReplace = statePosts(h)
    expect(afterReplace[afterReplace.length - 1].data).toMatchObject({
      offer_id: 3,
      ready: true,
    })
    // 旧 offer 2 的确认不泄露到新 offer：后续心跳只带 3
    vi.advanceTimersByTime(5000)
    const latest = statePosts(h)[statePosts(h).length - 1].data
    expect(latest).toMatchObject({ offer_id: 3, ready: true })
    expect(latest).not.toHaveProperty('reason')

    // 旧 offer 2 重放不覆盖当前 offer
    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar?.offerId).toBe(3)
  })

  it('失败/作废的 offer 永不再激活；新 offer 需全新确认', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    expect(statePosts(h)).toHaveLength(1)

    h.session.invalidateTopbar()
    expect(statePosts(h)).toHaveLength(2)
    expect(statePosts(h)[1].data).toEqual({
      schema: 'research-v0',
      channel: ready.channel,
      nonce: ready.nonce,
      type: 'host_topbar_state',
      offer_id: 1,
      ready: false,
      reason: 'offer_invalidated',
    })
    expect(h.session.getState().hostTopbar).toBeUndefined()
    // 重复失效调用与动作均无副作用
    h.session.invalidateTopbar()
    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(false)
    expect(statePosts(h)).toHaveLength(2)
    expect(actionPosts(h)).toHaveLength(0)

    // 已作废 ID 即使 Token 仍有效也不再激活
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(statePosts(h)).toHaveLength(2)

    // 新 ID 恢复，且需要针对新 offer 的确认
    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 2,
      username: 'researcher',
      ready: true,
    })
    expect(statePosts(h)[statePosts(h).length - 1].data).toMatchObject({
      offer_id: 2,
      ready: true,
    })
  })

  it('Token 到期：停止心跳、发送一次 offer_invalidated、清除 offer；refresh 后新 offer 恢复', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar?.ready).toBe(true)

    vi.advanceTimersByTime(300_000)
    const invalidated = statePosts(h).filter(
      (p) => p.data.ready === false && p.data.reason === 'offer_invalidated',
    )
    expect(invalidated).toHaveLength(1)
    expect(invalidated[0].data).toMatchObject({ offer_id: 1, ready: false, reason: 'offer_invalidated' })
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(false)

    const postsAfterExpiry = topbarPosts(h).length
    vi.advanceTimersByTime(30_000)
    expect(topbarPosts(h)).toHaveLength(postsAfterExpiry)

    // 过期/作废后的同 ID offer 不恢复
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(topbarPosts(h)).toHaveLength(postsAfterExpiry)

    // 同一身份刷新后仍需宿主新 offer
    h.dispatch({
      data: inboundMessage(ready, { type: 'refresh', expires_at: EXPIRES_AT + 300 }),
    })
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.getState().hostTopbar).toBeUndefined()
    vi.advanceTimersByTime(10_000)
    expect(topbarPosts(h)).toHaveLength(postsAfterExpiry)

    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 2,
      username: 'researcher',
      ready: true,
    })
    expect(statePosts(h)[statePosts(h).length - 1].data).toMatchObject({
      offer_id: 2,
      ready: true,
    })
  })

  it('动作时核对 Token 有效期：过期即撤销并发送 offer_invalidated', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar?.ready).toBe(true)

    vi.setSystemTime(NOW + 301_000)
    expect(h.session.requestTopbarAction({ action: 'back' })).toBe(false)
    expect(actionPosts(h)).toHaveLength(0)
    const invalidated = statePosts(h).filter((p) => p.data.reason === 'offer_invalidated')
    expect(invalidated).toHaveLength(1)
    expect(h.session.getState().hostTopbar).toBeUndefined()
    // 之后原到期定时器不再重复发送
    vi.advanceTimersByTime(1000)
    expect(statePosts(h).filter((p) => p.data.reason === 'offer_invalidated')).toHaveLength(1)
  })

  it('页面不可见时暂停心跳，恢复可见立即重发 true；隐藏期间 Token 到期仍失效', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    const confirmed = statePosts(h).length
    h.session.setPageVisible(false)
    vi.advanceTimersByTime(20_000)
    expect(statePosts(h)).toHaveLength(confirmed)
    h.session.setPageVisible(true)
    expect(statePosts(h)).toHaveLength(confirmed + 1)
    expect(statePosts(h)[confirmed].data).toMatchObject({ offer_id: 1, ready: true })
    vi.advanceTimersByTime(5000)
    expect(statePosts(h)).toHaveLength(confirmed + 2)

    // 隐藏后不再心跳，但 Token 到期仍会失效
    h.session.setPageVisible(false)
    const beforeExpiry = statePosts(h).length
    vi.advanceTimersByTime(300_000)
    expect(statePosts(h)).toHaveLength(beforeExpiry + 1)
    expect(statePosts(h)[beforeExpiry].data).toMatchObject({
      offer_id: 1,
      ready: false,
      reason: 'offer_invalidated',
    })
    expect(h.session.getState().hostTopbar).toBeUndefined()
    h.session.setPageVisible(true)
    expect(statePosts(h)).toHaveLength(beforeExpiry + 1)
  })

  it('同身份 refresh 保留 offer；身份变化作废旧 offer 并重协商', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    vi.advanceTimersByTime(5000)
    const beforeRefresh = statePosts(h).length

    h.dispatch({
      data: inboundMessage(ready, { type: 'refresh', expires_at: EXPIRES_AT + 300 }),
    })
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 1,
      username: 'researcher',
      ready: true,
    })
    vi.advanceTimersByTime(5000)
    expect(statePosts(h)).toHaveLength(beforeRefresh + 1)
    expect(statePosts(h)[statePosts(h).length - 1].data).toMatchObject({ offer_id: 1, ready: true })

    // 身份变化（project 变更）立即作废旧 offer
    h.dispatch({
      data: inboundMessage(ready, {
        type: 'refresh',
        token: validToken({ project_id: 'proj_other' }),
        expires_at: EXPIRES_AT + 600,
      }),
    })
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.getState().projectId).toBe('proj_other')
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(statePosts(h)[statePosts(h).length - 1].data).toMatchObject({
      offer_id: 1,
      ready: false,
      reason: 'offer_invalidated',
    })
    const afterIdentityChange = statePosts(h).length
    vi.advanceTimersByTime(10_000)
    expect(statePosts(h)).toHaveLength(afterIdentityChange)

    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar).toBeUndefined()
    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 2,
      username: 'researcher',
      ready: true,
    })
  })

  it('同身份 refresh 到达时旧 Token 已过期：先作废旧 offer，新 Token 不复活旧确认', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar?.ready).toBe(true)

    // 旧 Token 在定时器触发前已过期（例如事件循环延迟），随后同身份 refresh
    // 送达：新 Token 有效但旧 offer 必须已随旧 Token 到期而作废。
    vi.setSystemTime(NOW + 301_000)
    h.dispatch({
      data: inboundMessage(ready, {
        type: 'refresh',
        expires_at: Math.floor((NOW + 600_000) / 1000),
      }),
    })
    expect(h.session.getState().status).toBe('authenticated')
    expect(h.session.getState().hostTopbar).toBeUndefined()
    expect(statePosts(h)[statePosts(h).length - 1].data).toEqual({
      schema: 'research-v0',
      channel: ready.channel,
      nonce: ready.nonce,
      type: 'host_topbar_state',
      offer_id: 1,
      ready: false,
      reason: 'offer_invalidated',
    })
    const postsAfterInvalidation = topbarPosts(h).length
    vi.advanceTimersByTime(5000)
    expect(topbarPosts(h)).toHaveLength(postsAfterInvalidation)

    // 旧 ID 不复活；宿主用新 Token 发新 offer 后恢复接管
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar).toBeUndefined()
    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 2,
      username: 'researcher',
      ready: true,
    })
  })

  it('error/无效 claims 撤销扩展并清理定时器', () => {
    const h = makeHarness()
    const ready = authenticate(h, { project: { name: 'Project A' } })
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    h.dispatch({
      data: inboundMessage(ready, {
        type: 'error',
        code: 'refresh_failed',
        message: 'gateway outage',
      }),
    })
    expect(h.session.getState().status).toBe('error')
    expect(h.session.getState().embeddedProjectName).toBe('Project A')
    expect(h.session.getState().hostTopbar).toBeUndefined()
    const invalidated = statePosts(h).filter((p) => p.data.reason === 'offer_invalidated')
    expect(invalidated).toHaveLength(1)
    const postsAfterError = topbarPosts(h).length
    vi.advanceTimersByTime(30_000)
    expect(topbarPosts(h)).toHaveLength(postsAfterError)
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar).toBeUndefined()

    const h2 = makeHarness()
    const ready2 = authenticate(h2)
    h2.session.setTopbarAvailable(true)
    acceptOffer(h2, ready2, 1)
    h2.dispatch({ data: inboundMessage(ready2, { type: 'refresh', token: 'bad.jwt' }) })
    expect(h2.session.getState().status).toBe('error')
    expect(h2.session.getState().errorCode).toBe('session_invalid')
    expect(h2.session.getState().hostTopbar).toBeUndefined()
    expect(
      statePosts(h2).filter((p) => p.data.reason === 'offer_invalidated'),
    ).toHaveLength(1)
    const postsAfterInvalid = topbarPosts(h2).length
    vi.advanceTimersByTime(30_000)
    expect(topbarPosts(h2)).toHaveLength(postsAfterInvalid)
  })

  it('logout/destroy 清理 offer 与定时器；重新认证后新 offer 可恢复', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    const postsBeforeLogout = topbarPosts(h).length
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    expect(h.session.getState().status).toBe('ready')
    expect(h.session.getState().hostTopbar).toBeUndefined()
    vi.advanceTimersByTime(30_000)
    // 宿主发起的 logout 不需要子端回发 false，且心跳停止
    expect(topbarPosts(h)).toHaveLength(postsBeforeLogout)

    // 重新认证：新身份/新 Token，新 offer 恢复
    authenticate(h, { project: { name: 'Project B' } })
    acceptOffer(h, ready, 2)
    expect(h.session.getState().hostTopbar).toEqual({
      offerId: 2,
      username: 'researcher',
      ready: true,
    })
    const postsBeforeDestroy = topbarPosts(h).length
    h.session.destroy()
    expect(h.session.getState().status).toBe('destroyed')
    expect(h.session.getState().hostTopbar).toBeUndefined()
    vi.advanceTimersByTime(30_000)
    expect(topbarPosts(h)).toHaveLength(postsBeforeDestroy)
  })

  it('退出动作后重新认证允许新的单次终止分派', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(true)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(false)
    // 宿主完成注销并下发新的认证与 offer
    h.dispatch({ data: inboundMessage(ready, { type: 'logout' }) })
    authenticate(h)
    acceptOffer(h, ready, 2)
    expect(h.session.requestTopbarAction({ action: 'logout' })).toBe(true)
    expect(actionPosts(h).filter((p) => p.data.action === 'logout')).toHaveLength(2)
  })

  it('未就绪的 offer 在 pagehide/本地失效时也发送一次 offer_invalidated 并永久作废', () => {
    const h = makeHarness()
    const ready = authenticate(h)
    acceptOffer(h, ready, 1)
    expect(h.session.getState().hostTopbar?.ready).toBe(false)
    h.session.invalidateTopbar()
    expect(statePosts(h)).toHaveLength(1)
    expect(statePosts(h)[0].data).toMatchObject({
      offer_id: 1,
      ready: false,
      reason: 'offer_invalidated',
    })
    expect(h.session.getState().hostTopbar).toBeUndefined()
    h.session.setTopbarAvailable(true)
    acceptOffer(h, ready, 1)
    expect(statePosts(h)).toHaveLength(1)
    expect(h.session.getState().hostTopbar).toBeUndefined()
  })
})
