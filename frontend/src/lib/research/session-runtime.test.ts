/**
 * RDLens #892：会话消息「尾部窗口」读取的控制器语义（fork 侧）。
 *
 * 契约来源：`dev_docs/设计方案/Research/issue892_会话消息尾部窗口读取_20261030.md`
 * §2.2/§2.3/§3.2。
 *
 * 钉死的行为：
 * - `load()`（首读）= 尾部窗口：请求携带 `order=desc` + `limit=50`；
 * - `loadMore()` = 取**更早的一页**（后向游标），返回行 **prepend**；
 * - `durable_restored` 的 complete 判定在 desc 模式下不再要求
 *   `next_cursor === null`（首读即最新，游标非空只表示还有更早历史）；
 * - asc 模式的判定保持现状不变（前向游标未到尾页即不完整）；
 * - 合并去重：按 `message_id` 首见保留。
 */

import { describe, expect, it } from 'vitest'
import { createConversationController } from './session-runtime'
import type {
  ConversationStreamInput,
  ConversationTransport,
} from './session-runtime'
import { sessionKey, type ResearchSessionRef } from './session-contract'
import type { ResearchSseEvent } from './types'

const REF: ResearchSessionRef = {
  domain: 'research',
  kind: 'global',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
}
const SESSION_KEY = sessionKey(REF)
const HASH = 'a'.repeat(64)
const TOKEN = 'draft_1'
const KEY = `s1_${'b'.repeat(64)}`
const GEN = `gen_${'c'.repeat(32)}`

function sse(
  event_id: number,
  type: ResearchSseEvent['type'],
  extra: Record<string, unknown> = {},
): ResearchSseEvent {
  return { event_id, type, ...extra } as ResearchSseEvent
}

function submissionResponse(over: Record<string, unknown> = {}) {
  return {
    session_ref: {
      domain: 'research',
      kind: 'global',
      project_id: 'proj_1',
      session_id: 'sess_1',
      source_id: null,
    },
    draft_token: TOKEN,
    idempotency_key: KEY,
    acceptance_state: 'not_observed',
    generation_id: null,
    generation_state: null,
    accepted_editor_revision: null,
    editor_intent_hash: null,
    submitted_draft_text: null,
    context_report: null,
    ...over,
  }
}

function sendInput(over: Record<string, unknown> = {}) {
  return {
    query: 'q1',
    modelId: 'model-1',
    sourceIds: [],
    noteIds: [],
    scope: { mode: 'all' as const, sourceIds: [] as string[], singleSourceId: null },
    editorRevision: 3,
    draftToken: TOKEN,
    editorIntentHash: HASH,
    idempotencyKey: KEY,
    operationId: 'op-1',
    ...over,
  }
}

interface DetailCall {
  readonly cursor: string | null
  readonly order: string | undefined
  readonly limit: number | undefined
}

interface Harness {
  readonly controller: ReturnType<typeof createConversationController>
  readonly detailCalls: DetailCall[]
  readonly streams: ConversationStreamInput[]
}

function harness(options: {
  readonly loadDetail?: (input: {
    sessionRef: ResearchSessionRef
    cursor?: string | null
    order?: 'asc' | 'desc'
    limit?: number
  }) => unknown
  readonly detailOrder?: 'asc' | 'desc'
  readonly submission?: () => unknown
} = {}): Harness {
  const detailCalls: DetailCall[] = []
  const streams: ConversationStreamInput[] = []
  const transport: ConversationTransport = {
    openStream: (input) => {
      streams.push(input)
      return { abort: () => {} }
    },
    getSubmission: () => submissionResponse(
      options.submission === undefined
        ? {}
        : (options.submission() as Record<string, unknown>),
    ),
    loadDetail: (input) => {
      detailCalls.push({
        cursor: input.cursor ?? null,
        order: input.order,
        limit: input.limit,
      })
      if (options.loadDetail === undefined) {
        return { messages: [], next_cursor: null }
      }
      return options.loadDetail(input)
    },
  }
  const controller = createConversationController({
    ref: REF,
    authGeneration: 1,
    transport,
    ...(options.detailOrder === undefined ? {} : { detailOrder: options.detailOrder }),
  })
  return { controller, detailCalls, streams }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}

describe('#892 尾部窗口：首读与向更早一页', () => {
  it('load() 请求尾部窗口：order=desc + limit=50 + cursor=null', async () => {
    const h = harness({
      loadDetail: () => ({
        messages: [{ message_id: 'msg_new', role: 'assistant', content: '最新答案' }],
        next_cursor: 'back-1',
      }),
    })
    const result = await h.controller.load()
    expect(result.status).toBe('ok')
    expect(h.detailCalls).toEqual([{ cursor: null, order: 'desc', limit: 50 }])
    expect(h.controller.getSnapshot().detailMessages).toHaveLength(1)
    expect(h.controller.getSnapshot().detailCursor).toBe('back-1')
  })

  it('loadMore() 带后向游标取更早一页，并 prepend 到已有窗口之前（阅读顺序）', async () => {
    const h = harness({
      loadDetail: (input) => {
        if (input.cursor === null || input.cursor === undefined) {
          return {
            messages: [
              { message_id: 'msg_3', role: 'user', content: '第三问' },
              { message_id: 'msg_4', role: 'assistant', content: '第三个答案' },
            ],
            next_cursor: 'back-1',
          }
        }
        return {
          messages: [
            { message_id: 'msg_1', role: 'user', content: '第一问' },
            { message_id: 'msg_2', role: 'assistant', content: '第一个答案' },
          ],
          next_cursor: null,
        }
      },
    })
    await h.controller.load()
    const more = await h.controller.loadMore()
    expect(more.status).toBe('ok')
    // 后向游标 + 同方向（desc）→ 不得方向错配
    expect(h.detailCalls).toEqual([
      { cursor: null, order: 'desc', limit: 50 },
      { cursor: 'back-1', order: 'desc', limit: 50 },
    ])
    const ids = (h.controller.getSnapshot().detailMessages as Array<{ message_id: string }>)
      .map((row) => row.message_id)
    expect(ids).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4'])
  })

  it('更早一页与已有窗口有重复 message_id 时按首见保留去重', async () => {
    const h = harness({
      loadDetail: (input) => {
        if (input.cursor === null || input.cursor === undefined) {
          return {
            messages: [{ message_id: 'msg_2', role: 'assistant', content: '答案' }],
            next_cursor: 'back-1',
          }
        }
        return {
          messages: [
            { message_id: 'msg_1', role: 'user', content: '问题' },
            { message_id: 'msg_2', role: 'assistant', content: '答案' },
          ],
          next_cursor: null,
        }
      },
    })
    await h.controller.load()
    await h.controller.loadMore()
    const ids = (h.controller.getSnapshot().detailMessages as Array<{ message_id: string }>)
      .map((row) => row.message_id)
    expect(ids).toEqual(['msg_1', 'msg_2'])
  })

  it('没有更早历史时 loadMore() 如实 blocked（no_more_detail）', async () => {
    const h = harness({
      loadDetail: () => ({
        messages: [{ message_id: 'msg_1', role: 'assistant', content: '答案' }],
        next_cursor: null,
      }),
    })
    await h.controller.load()
    const more = await h.controller.loadMore()
    expect(more.status).toBe('blocked')
    expect(more.status === 'blocked' ? more.error?.code : null).toBe('no_more_detail')
  })

  it('F7：更早页的游标只由「更早一页」推进；新鲜尾部读不得把游标退回', async () => {
    const h = harness({
      loadDetail: (input) => {
        if (input.cursor === null || input.cursor === undefined) {
          // 新鲜尾部读：后向游标锚在窗口内最旧那条（back-1）。
          return {
            messages: [{ message_id: 'msg_3', role: 'assistant', content: '最新' }],
            next_cursor: 'back-1',
          }
        }
        // 更早一页：后向游标继续往更早推进（back-2）。
        return {
          messages: [{ message_id: 'msg_1', role: 'assistant', content: '更早' }],
          next_cursor: 'back-2',
        }
      },
    })
    await h.controller.load()
    expect(h.controller.getSnapshot().detailCursor).toBe('back-1')
    await h.controller.loadMore()
    expect(h.controller.getSnapshot().detailCursor).toBe('back-2')

    // 收敛 tick 的新鲜尾部读不得把游标退回 back-1（否则按钮复活成死按钮、
    // 用户会重复取同一页）。
    await h.controller.load()
    expect(h.controller.getSnapshot().detailCursor).toBe('back-2')
  })

  it('F7：翻到最旧后游标为空 → 「更早一页」如实 blocked，且不再复活', async () => {
    let page = 0
    const h = harness({
      loadDetail: (input) => {
        if (input.cursor === null || input.cursor === undefined) {
          page = 0
          return {
            messages: [{ message_id: 'msg_3', role: 'assistant', content: '最新' }],
            next_cursor: 'back-1',
          }
        }
        page += 1
        return {
          messages: [{ message_id: `msg_${page}`, role: 'assistant', content: `更早${page}` }],
          next_cursor: null,
        }
      },
    })
    await h.controller.load()
    await h.controller.loadMore()
    expect(h.controller.getSnapshot().detailCursor).toBeNull()
    // 再点一次：如实 blocked，不得重复取同一页
    const again = await h.controller.loadMore()
    expect(again.status).toBe('blocked')
    // 新鲜尾部读不得让游标复活
    await h.controller.load()
    expect(h.controller.getSnapshot().detailCursor).toBeNull()
  })

  it('F4：同一 message_id 的受限副本替换非受限副本（更严格的可见性胜出）', async () => {
    const h = harness({
      loadDetail: (input) => {
        if (input.cursor === null || input.cursor === undefined) {
          return {
            messages: [{
              message_id: 'msg_1',
              role: 'assistant',
              content: '机密答案',
            }],
            next_cursor: 'back-1',
          }
        }
        // 同一 id 的后到副本被服务端按当前 viewer 权限投影为受限。
        return {
          messages: [{
            message_id: 'msg_1',
            role: 'assistant',
            content: '机密答案',
            record_visibility: 'restricted',
          }],
          next_cursor: null,
        }
      },
    })
    await h.controller.load()
    await h.controller.loadMore()
    const rows = h.controller.getSnapshot().detailMessages as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.record_visibility).toBe('restricted')
  })
})

describe('#892 尾部窗口：durable_restored 的 complete 判定', () => {
  /** 制造一个「已终态但 incomplete」的 turn（真实 SSE 缺口 → 查回 completed）。 */
  async function incompleteTurn(h: Harness): Promise<void> {
    await h.controller.send(sendInput())
    h.streams[0].onEvent(sse(1, 'answer', { delta: 'prefix' }))
    h.streams[0].onEvent(sse(2, 'answer', { delta: 'more' }))
    h.streams[0].onEvent(sse(4, 'answer', { delta: 'gap' }))
    h.controller.detach()
    await h.controller.reattach()
    await flush()
    await flush()
  }

  it('desc：窗口内已出现目标 generation 的 assistant 行 → 即完整（不要求 next_cursor=null）', async () => {
    const h = harness({
      submission: () => submissionResponse({
        acceptance_state: 'terminal',
        generation_id: GEN,
        generation_state: 'completed',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
      }),
      loadDetail: () => ({
        messages: [{
          message_id: `msg_${GEN}_assistant`,
          role: 'assistant',
          content: '完整答案',
        }],
        // 还有更早的历史（非空）——desc 首读即最新，不得据此判定不完整
        next_cursor: 'back-1',
      }),
    })
    await incompleteTurn(h)
    expect(h.controller.getSnapshot().turn?.state).toBe('terminal')
    await flush()
    // 响应里 next_cursor 非空（还有更早的历史），但恢复目标已在尾部窗口内
    // → desc 模式判定为完整（asc 模式见下一用例：仍不完整）。
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(false)
    expect(h.detailCalls[0]).toMatchObject({ order: 'desc', cursor: null })
  })

  it('desc：无目标 generation 时，窗口内**最后一条**是有正文的 assistant 行 → 完整', async () => {
    const h = harness({
      // 冷启动 external 查回未观测到 generation（not_observed）→ 目标 generation
      // 为空，判定退到「窗口内最后一条是有正文的 assistant 行」。
      submission: () => submissionResponse(),
      loadDetail: () => ({
        messages: [{
          message_id: 'msg_other_assistant',
          role: 'assistant',
          content: '别的答案',
        }],
        next_cursor: 'back-1',
      }),
    })
    await h.controller.lookupSubmission('tok_cold')
    await flush()
    expect(h.controller.getSnapshot().turn?.identity.generationId).toBeNull()
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(true)
    await h.controller.load()
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(false)
  })

  it('desc：无目标 generation 时，窗口内最后一条**不是**有正文的 assistant 行 → 不完整', async () => {
    const h = harness({
      submission: () => submissionResponse(),
      // 窗口里只有**更早一轮**的 assistant 行（不是最后一条）→ 不得宣告完整
      // （complete 是单向闩锁，误判无法回退）。
      loadDetail: () => ({
        messages: [
          {
            message_id: 'msg_earlier_assistant',
            role: 'assistant',
            content: '更早一轮的答案',
          },
          { message_id: 'msg_latest_user', role: 'user', content: '最新问题' },
        ],
        next_cursor: 'back-1',
      }),
    })
    await h.controller.lookupSubmission('tok_cold')
    await flush()
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(true)
    await h.controller.load()
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(true)
  })

  it('desc：窗口内没有目标 generation → 仍不完整', async () => {
    const h = harness({
      submission: () => submissionResponse({
        acceptance_state: 'terminal',
        generation_id: GEN,
        generation_state: 'completed',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
      }),
      loadDetail: () => ({
        messages: [{ message_id: 'msg_other', role: 'user', content: '问题' }],
        next_cursor: 'back-1',
      }),
    })
    await incompleteTurn(h)
    await flush()
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(true)
  })

  it('asc：判定保持现状——前向游标未到尾页即不完整', async () => {
    const h = harness({
      detailOrder: 'asc',
      submission: () => submissionResponse({
        acceptance_state: 'terminal',
        generation_id: GEN,
        generation_state: 'completed',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
      }),
      loadDetail: () => ({
        messages: [{
          message_id: `msg_${GEN}_assistant`,
          role: 'assistant',
          content: '完整答案',
        }],
        next_cursor: 'c1',
      }),
    })
    await incompleteTurn(h)
    await flush()
    expect(h.detailCalls[0]).toMatchObject({ order: 'asc', cursor: null })
    expect(h.controller.getSnapshot().turn?.incomplete).toBe(true)
  })
})

describe('#892 尾部窗口：会话身份与代次守卫不变', () => {
  it('SESSION_KEY 与控制器一致（控制器按会话隔离）', () => {
    expect(SESSION_KEY).toBe('research.v1|proj_1|global||sess_1')
  })
})

// ---------------------------------------------------------------------------
// RDLens #1500 P10：note context 交接——C1/C3 投影落地 + exchange 门禁与错误映射
// ---------------------------------------------------------------------------

const NOTE_REF = `nch_${'d'.repeat(64)}`
const NOTE_EXPIRES_AT = '2026-12-09T03:44:44.000Z'

function noteRedemption(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: 'offered',
    synthesis_scope: null,
    generation_id: null,
    job_id: null,
    retryable: true,
    ...overrides,
  }
}

function redeemedRedemption(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return noteRedemption({
    state: 'redeemed',
    synthesis_scope: 'relevant',
    generation_id: 'gen_9',
    job_id: 'job_9',
    retryable: false,
    ...overrides,
  })
}

function noteContextWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract: 'note-context-v1',
    ref: NOTE_REF,
    expires_at: NOTE_EXPIRES_AT,
    execution_epoch: 12,
    synthesis_scopes: ['relevant', 'all_selected'],
    model: {
      model_id: 'model-frozen',
      provider_id: 'prov-1',
      execution_revision: 4,
      provider_execution_revision: 2,
      context_level: 'long',
      work_purpose: { level: 'final', source: 'explicit' },
    },
    frozen: {
      notes: 3,
      documents: 2,
      note_chars: 1200,
      document_chars: 4000,
      frozen_input_tokens: 9000,
      model_input_cap: 32000,
      zero_send: false,
    },
    redemption: noteRedemption(),
    ...overrides,
  }
}

function exchangeResponse(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: 'req_ex_1',
    note_context_ref: noteContextWire({ redemption: redeemedRedemption() }),
    session_ref: {
      domain: 'research',
      kind: 'global',
      project_id: 'proj_1',
      session_id: 'sess_1',
      source_id: null,
    },
    generation_id: 'gen_9',
    job_id: 'job_9',
    status: 'queued',
    ...over,
  }
}

function httpFailure(status: number, code: string | null): unknown {
  return {
    response: {
      status,
      data: {
        detail: {
          code,
          message: 'm',
          retryable: status >= 500,
          request_id: 'req_err',
        },
      },
    },
  }
}

interface ExchangeCall {
  readonly sessionRef: ResearchSessionRef
  readonly body: Record<string, unknown>
}

interface NoteContextHarness {
  readonly controller: ReturnType<typeof createConversationController>
  readonly streams: ConversationStreamInput[]
  readonly exchangeCalls: ExchangeCall[]
}

function noteContextHarness(options: {
  readonly ref?: ResearchSessionRef
  readonly exchange?: (input: {
    sessionRef: ResearchSessionRef
    body: Record<string, unknown>
  }) => unknown | Promise<unknown>
  readonly submission?: () => Record<string, unknown>
} = {}): NoteContextHarness {
  const streams: ConversationStreamInput[] = []
  const exchangeCalls: ExchangeCall[] = []
  const transport: ConversationTransport = {
    openStream: (input) => {
      streams.push(input)
      return { abort: () => {} }
    },
    getSubmission: () => submissionResponse(
      options.submission === undefined ? {} : options.submission(),
    ),
    ...(options.exchange === undefined
      ? {}
      : {
          exchangeNoteContext: (input: {
            sessionRef: ResearchSessionRef
            body: Record<string, unknown>
          }) => {
            exchangeCalls.push({ sessionRef: input.sessionRef, body: input.body })
            return options.exchange!(input)
          },
        }),
  }
  const controller = createConversationController({
    ref: options.ref ?? REF,
    authGeneration: 1,
    transport,
  })
  return { controller, streams, exchangeCalls }
}

async function projectViaC1(
  h: NoteContextHarness,
  wire: Record<string, unknown> = noteContextWire(),
): Promise<void> {
  expect((await h.controller.send(sendInput())).status).toBe('ok')
  expect(h.streams).toHaveLength(1)
  h.streams[0].onHttpError(422, {
    detail: {
      code: 'context_limit_exceeded',
      message: 'm',
      retryable: false,
      request_id: 'req_1',
      note_context_ref: wire,
    },
  })
  await flush()
}

describe('#1500 P10 exchangeNoteContext：门禁', () => {
  it('transport 不支持交换 → blocked transport_unavailable（不抛异常）', async () => {
    const h = noteContextHarness()
    const result = await h.controller.exchangeNoteContext({ scope: 'relevant' })
    expect(result.status).toBe('blocked')
    if (result.status !== 'blocked') return
    expect(result.error?.code).toBe('transport_unavailable')
  })

  it('尚无投影 → blocked no_handoff，不调用 transport', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    const result = await h.controller.exchangeNoteContext({ scope: 'relevant' })
    expect(result.status).toBe('blocked')
    if (result.status !== 'blocked') return
    expect(result.error?.code).toBe('no_handoff')
    expect(h.exchangeCalls).toHaveLength(0)
  })

  it('投影已过期（state=expired）→ blocked handoff_not_offered，不调用 transport', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    await projectViaC1(
      h,
      noteContextWire({ redemption: noteRedemption({ state: 'expired', retryable: false }) }),
    )
    expect(h.controller.getSnapshot().turn?.noteContext?.phase).toBe('expired')
    const result = await h.controller.exchangeNoteContext({ scope: 'relevant' })
    expect(result.status).toBe('blocked')
    if (result.status !== 'blocked') return
    expect(result.error?.code).toBe('handoff_not_offered')
    expect(h.exchangeCalls).toHaveLength(0)
  })

  it('scope 不在 synthesisScopes → blocked scope_not_allowed，不调用 transport', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    await projectViaC1(h, noteContextWire({ synthesis_scopes: ['relevant'] }))
    const result = await h.controller.exchangeNoteContext({ scope: 'all_selected' })
    expect(result.status).toBe('blocked')
    if (result.status !== 'blocked') return
    expect(result.error?.code).toBe('scope_not_allowed')
    expect(h.exchangeCalls).toHaveLength(0)
  })
})

describe('#1500 P10 exchangeNoteContext：请求体与成功路径', () => {
  it('source 会话成功：body 恰 8 键（含 kind/source_id），model 取冻结投影', async () => {
    const sourceRef: ResearchSessionRef = {
      domain: 'research',
      kind: 'source',
      projectId: 'proj_1',
      sessionId: 'sess_src_1',
      sourceId: 'src_1',
    }
    const h = noteContextHarness({
      ref: sourceRef,
      exchange: () =>
        exchangeResponse({
          session_ref: {
            domain: 'research',
            kind: 'source',
            project_id: 'proj_1',
            session_id: 'sess_src_1',
            source_id: 'src_1',
          },
        }),
    })
    await projectViaC1(h)
    const result = await h.controller.exchangeNoteContext({ scope: 'relevant' })
    expect(result.status).toBe('ok')
    expect(result.value).toEqual({ generationId: 'gen_9', jobId: 'job_9' })
    expect(h.exchangeCalls).toHaveLength(1)
    expect(h.exchangeCalls[0].sessionRef).toEqual(sourceRef)
    expect(h.exchangeCalls[0].body).toEqual({
      note_context_ref: NOTE_REF,
      synthesis_scope: 'relevant',
      session_id: 'sess_src_1',
      draft_token: TOKEN,
      execution_epoch: 12,
      model_id: 'model-frozen',
      kind: 'source',
      source_id: 'src_1',
    })
    expect(h.controller.getSnapshot().turn?.noteContext).toMatchObject({
      phase: 'redeemed',
      generationId: 'gen_9',
      jobId: 'job_9',
      chosenScope: 'relevant',
    })
  })

  it('global 会话成功：body 恰 7 键，不含 source_id/query/note_ids', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    await projectViaC1(h)
    expect((await h.controller.exchangeNoteContext({ scope: 'relevant' })).status).toBe('ok')
    expect(h.exchangeCalls).toHaveLength(1)
    expect(Object.keys(h.exchangeCalls[0].body).sort()).toEqual([
      'draft_token',
      'execution_epoch',
      'kind',
      'model_id',
      'note_context_ref',
      'session_id',
      'synthesis_scope',
    ])
    expect(h.exchangeCalls[0].body).toMatchObject({
      kind: 'global',
      session_id: 'sess_1',
      note_context_ref: NOTE_REF,
      synthesis_scope: 'relevant',
      draft_token: TOKEN,
      execution_epoch: 12,
      model_id: 'model-frozen',
    })
    expect(h.exchangeCalls[0].body).not.toHaveProperty('source_id')
    expect(h.exchangeCalls[0].body).not.toHaveProperty('query')
    expect(h.exchangeCalls[0].body).not.toHaveProperty('note_ids')
  })

  it('成功后 scope 锁定：再次交换被 blocked（redeemed 吸收）', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    await projectViaC1(h)
    expect((await h.controller.exchangeNoteContext({ scope: 'relevant' })).status).toBe('ok')
    const again = await h.controller.exchangeNoteContext({ scope: 'all_selected' })
    expect(again.status).toBe('blocked')
    if (again.status !== 'blocked') return
    expect(again.error?.code).toBe('handoff_not_offered')
    expect(h.exchangeCalls).toHaveLength(1)
  })
})

describe('#1500 P10 exchangeNoteContext：错误映射与重试', () => {
  it('409 scope_conflict → 已映射：status ok、phase conflict、offer 保留', async () => {
    const h = noteContextHarness({
      exchange: () => Promise.reject(httpFailure(409, 'note_context_scope_conflict')),
    })
    await projectViaC1(h)
    expect((await h.controller.exchangeNoteContext({ scope: 'relevant' })).status).toBe('ok')
    const handoff = h.controller.getSnapshot().turn?.noteContext
    expect(handoff).toMatchObject({
      phase: 'conflict',
      lastError: { status: 409, code: 'note_context_scope_conflict', retryable: false },
    })
    expect(handoff?.projection.redemption.state).toBe('offered')
  })

  it('410 → expired；426 → unavailable；无码 404 → unavailable（route_unavailable）', async () => {
    const cases = [
      [410, 'note_context_expired', 'expired', 'note_context_expired'],
      [426, 'note_context_contract_unsupported', 'unavailable', 'note_context_contract_unsupported'],
      [404, null, 'unavailable', 'route_unavailable'],
    ] as const
    for (const [status, code, phase, recordedCode] of cases) {
      const h = noteContextHarness({ exchange: () => Promise.reject(httpFailure(status, code)) })
      await projectViaC1(h)
      expect((await h.controller.exchangeNoteContext({ scope: 'relevant' })).status).toBe('ok')
      expect(h.controller.getSnapshot().turn?.noteContext?.phase).toBe(phase)
      expect(h.controller.getSnapshot().turn?.noteContext?.lastError).toMatchObject({
        status,
        code: recordedCode,
      })
    }
  })

  it('503 → failed retryable，连续 3 次后 attempts 达上限 → blocked attempts_exhausted', async () => {
    const h = noteContextHarness({
      exchange: () => Promise.reject(httpFailure(503, 'quota_unavailable')),
    })
    await projectViaC1(h)
    for (let i = 0; i < 3; i += 1) {
      expect((await h.controller.exchangeNoteContext({ scope: 'relevant' })).status).toBe('ok')
    }
    expect(h.exchangeCalls).toHaveLength(3)
    expect(h.controller.getSnapshot().turn?.noteContext).toMatchObject({
      phase: 'failed',
      attempts: 3,
      lastError: { status: 503, code: 'quota_unavailable', retryable: true },
    })
    const blocked = await h.controller.exchangeNoteContext({ scope: 'relevant' })
    expect(blocked.status).toBe('blocked')
    if (blocked.status !== 'blocked') return
    expect(blocked.error?.code).toBe('attempts_exhausted')
    expect(h.exchangeCalls).toHaveLength(3)
  })

  it('网络异常不抛出：phase failed，投影与候选 scope 保留', async () => {
    const h = noteContextHarness({
      exchange: () => Promise.reject(new Error('boom')),
    })
    await projectViaC1(h)
    expect((await h.controller.exchangeNoteContext({ scope: 'relevant' })).status).toBe('ok')
    const handoff = h.controller.getSnapshot().turn?.noteContext
    expect(handoff).toMatchObject({ phase: 'failed', chosenScope: 'relevant' })
    expect(handoff?.projection.ref).toBe(NOTE_REF)
    expect(handoff?.lastError).toEqual({ status: null, code: null, retryable: true })
  })
})

describe('#1500 P10 通道端到端：C1/C2/C3 → 交换', () => {
  it('C1：http_failure detail.note_context_ref → turn 投影为 projected', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    await projectViaC1(h)
    expect(h.controller.getSnapshot().turn?.noteContext).toMatchObject({
      phase: 'projected',
      chosenScope: 'relevant',
    })
    expect(h.controller.getSnapshot().turn?.noteContext?.projection.ref).toBe(NOTE_REF)
  })

  it('C2：SSE error 顶层 note_context_ref → turn 投影落地且错误码照常', async () => {
    const h = noteContextHarness({ exchange: () => exchangeResponse() })
    await h.controller.send(sendInput())
    h.streams[0].onEvent(
      sse(1, 'error', {
        code: 'context_limit_exceeded',
        message: 'm',
        note_context_ref: noteContextWire(),
      }),
    )
    await flush()
    const turn = h.controller.getSnapshot().turn
    expect(turn?.sse.errorCode).toBe('context_limit_exceeded')
    expect(turn?.noteContext?.phase).toBe('projected')
  })

  it('C3：查回第 11 键 note_context_ref（redeemed）→ phase redeemed', async () => {
    const h = noteContextHarness({
      exchange: () => exchangeResponse(),
      submission: () =>
        submissionResponse({
          acceptance_state: 'accepted',
          generation_id: 'gen_9',
          generation_state: 'running',
          accepted_editor_revision: 3,
          editor_intent_hash: HASH,
          submitted_draft_text: 'q1',
          note_context_ref: noteContextWire({ redemption: redeemedRedemption() }),
        }),
    })
    await h.controller.send(sendInput())
    h.streams[0].onNetworkError(new Error('net'))
    await flush()
    await flush()
    const turn = h.controller.getSnapshot().turn
    expect(turn?.state).toBe('accepted')
    expect(turn?.noteContext).toMatchObject({
      phase: 'redeemed',
      generationId: 'gen_9',
      jobId: 'job_9',
      chosenScope: 'relevant',
    })
  })
})

describe('#1731 HIGH-3/MEDIUM-2：档位与范围冻结（controller）', () => {
  const FROZEN_SCOPE = {
    mode: 'selected' as const,
    sourceIds: ['src_1'],
    noteIds: ['note_1'],
    singleSourceId: null,
  }

  it('send 冻结 contextLevel 与 noteIds 到 turn 和 stream', async () => {
    const h = harness()
    await h.controller.send(
      sendInput({
        contextLevel: 'document',
        scope: FROZEN_SCOPE,
        noteIds: ['note_1'],
      }),
    )
    expect(h.streams).toHaveLength(1)
    expect(h.streams[0].contextLevel).toBe('document')
    expect(h.streams[0].noteIds).toEqual(['note_1'])
    expect(h.streams[0].scope).toEqual(FROZEN_SCOPE)
    const turn = h.controller.getSnapshot().turn
    expect(turn?.contextLevel).toBe('document')
    expect(turn?.scopeSnapshot).toEqual(FROZEN_SCOPE)
  })

  it('retryTerminal 沿用 turn 冻结档位/范围（input 未给 contextLevel/scope/noteIds）', async () => {
    const h = harness()
    await h.controller.send(
      sendInput({ contextLevel: 'document', scope: FROZEN_SCOPE, noteIds: ['note_1'] }),
    )
    h.streams[0].onEvent(sse(1, 'error', { code: 'gateway_unavailable', message: 'boom' }))
    await flush()
    expect(h.controller.getSnapshot().turn?.identity.terminal).toBe('error')

    const retry = await h.controller.retryTerminal({
      query: 'q2',
      modelId: 'model-1',
      editorRevision: 4,
      draftToken: 'draft_2',
      editorIntentHash: HASH,
      idempotencyKey: `s1_${'c'.repeat(64)}`,
      operationId: 'op-2',
    })
    expect(retry.status).toBe('ok')
    expect(h.streams).toHaveLength(2)
    expect(h.streams[1].contextLevel).toBe('document')
    expect(h.streams[1].noteIds).toEqual(['note_1'])
    expect(h.streams[1].scope?.mode).toBe('selected')
    expect(h.controller.getSnapshot().turn?.contextLevel).toBe('document')
  })

  it('normalizeContextLevel：越界 workspace 归一为 focused（LOW-1）', async () => {
    const h = harness()
    await h.controller.send(sendInput({ contextLevel: 'workspace' as never }))
    expect(h.streams[0].contextLevel).toBe('focused')
    expect(h.controller.getSnapshot().turn?.contextLevel).toBe('focused')
  })

  it('send 的 scope 缺 noteIds 时回填 input.noteIds（不丢显式 Note 上下文）', async () => {
    const h = harness()
    await h.controller.send(
      sendInput({
        scope: { mode: 'selected', sourceIds: ['src_1'], singleSourceId: null },
        noteIds: ['note_1'],
      }),
    )
    expect(h.controller.getSnapshot().turn?.scopeSnapshot?.noteIds).toEqual(['note_1'])
    expect(h.streams[0].scope?.noteIds).toEqual(['note_1'])
  })
})

describe('#1731 HIGH-1：刷新查回后冻结事实保留与重试', () => {
  const FROZEN_SCOPE = {
    mode: 'selected' as const,
    sourceIds: ['src_1'],
    noteIds: ['note_1'],
    singleSourceId: null,
  }

  it('external 查回保留 marker 冻结档位/范围/正文，终态错误后 retryTerminal 仍带 document/原范围', async () => {
    const h = harness({
      submission: () => submissionResponse({
        acceptance_state: 'terminal',
        generation_id: GEN,
        generation_state: 'failed',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
      }),
    })
    await h.controller.lookupSubmission(TOKEN, {
      contextLevel: 'document',
      scopeSnapshot: FROZEN_SCOPE,
      query: 'q1',
    })
    await flush()
    await flush()
    const turn = h.controller.getSnapshot().turn
    expect(turn?.external).toBe(true)
    expect(turn?.contextLevel).toBe('document')
    expect(turn?.scopeSnapshot).toEqual(FROZEN_SCOPE)
    expect(turn?.query).toBe('q1')
    expect(turn?.state).toBe('terminal')

    const retry = await h.controller.retryTerminal({
      query: 'q1',
      modelId: 'model-1',
      editorRevision: 4,
      draftToken: 'draft_2',
      editorIntentHash: HASH,
      idempotencyKey: `s1_${'c'.repeat(64)}`,
      operationId: 'op-2',
      turnId: turn!.identity.turnId,
    })
    expect(retry.status).toBe('ok')
    expect(h.streams).toHaveLength(1)
    expect(h.streams[0].contextLevel).toBe('document')
    expect(h.streams[0].scope).toEqual(FROZEN_SCOPE)
    expect(h.streams[0].noteIds).toEqual(['note_1'])
  })

  it('服务端查回携带的冻结事实优先于本地 marker（context_level/scope_snapshot）', async () => {
    const serverScope = {
      mode: 'selected',
      source_ids: ['src_server'],
      note_ids: ['note_server'],
      single_source_id: null,
    }
    const h = harness({
      submission: () => submissionResponse({
        acceptance_state: 'terminal',
        generation_id: GEN,
        generation_state: 'failed',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
        context_level: 'focused',
        scope_snapshot: serverScope,
      }),
    })
    await h.controller.lookupSubmission(TOKEN, {
      contextLevel: 'document',
      scopeSnapshot: FROZEN_SCOPE,
      query: 'q1',
    })
    await flush()
    await flush()
    const turn = h.controller.getSnapshot().turn
    expect(turn?.contextLevel).toBe('focused')
    expect(turn?.scopeSnapshot).toEqual({
      mode: 'selected',
      sourceIds: ['src_server'],
      noteIds: ['note_server'],
      singleSourceId: null,
    })
  })

  it('查回不返回冻结事实时保留 marker 冻结值（不降级 focused/null）', async () => {
    const h = harness({
      submission: () => submissionResponse({
        acceptance_state: 'outcome_unknown',
        generation_id: GEN,
        generation_state: 'outcome_unknown',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
      }),
    })
    await h.controller.lookupSubmission(TOKEN, {
      contextLevel: 'document',
      scopeSnapshot: FROZEN_SCOPE,
      query: 'q1',
    })
    await flush()
    await flush()
    const turn = h.controller.getSnapshot().turn
    expect(turn?.state).toBe('unknown')
    expect(turn?.contextLevel).toBe('document')
    expect(turn?.scopeSnapshot).toEqual(FROZEN_SCOPE)
    expect(turn?.query).toBe('q1')
  })
})

describe('#1731 R2-M2：lookup→外部恢复轮保留 workspace', () => {
  it('marker 与查回原样携带 workspace/scope 时外部轮不降级 focused', async () => {
    const safeScope = {
      mode: 'all' as const,
      sourceIds: [],
      noteIds: [],
      singleSourceId: null,
    }
    const h = harness({
      submission: () => submissionResponse({
        acceptance_state: 'terminal',
        generation_id: GEN,
        generation_state: 'failed',
        accepted_editor_revision: 3,
        editor_intent_hash: HASH,
        submitted_draft_text: 'q1',
        context_level: 'workspace',
        scope_snapshot: {
          mode: 'all',
          source_ids: [],
          note_ids: [],
          single_source_id: null,
        },
      }),
    })
    await h.controller.lookupSubmission(TOKEN, {
      contextLevel: 'workspace',
      scopeSnapshot: safeScope,
      query: 'q1',
    })
    await flush()
    await flush()
    const turn = h.controller.getSnapshot().turn
    expect(turn?.external).toBe(true)
    expect(turn?.state).toBe('terminal')
    expect(turn?.contextLevel).toBe('workspace')
    expect(turn?.scopeSnapshot).toEqual(safeScope)
  })
})
