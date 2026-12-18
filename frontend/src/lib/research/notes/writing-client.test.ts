/**
 * Issue #1048 PR7：写作传输适配层测试。
 *
 * 覆盖：写作提交以 11 键冻结请求走 `openResearchWritingStream`（不自行拼
 * 聊天字段）、会话创建解析/同 id 语义、读投影严格解析（受限/缺失/多余键）、
 * 错误归一化、结果消息定位。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResearchSseEvent } from '@/lib/research/types'
import type { WritingContextProjection } from './writing-types'

const apiMocks = vi.hoisted(() => ({
  createChatSession: vi.fn(),
  openResearchWritingStream: vi.fn(),
  buildResearchUrl: vi.fn(
    (projectId: string, path: string) => `/v1/research/projects/${projectId}${path}`,
  ),
  getResearchChatSession: vi.fn(),
  getSourceChatSession: vi.fn(),
}))

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return {
    ...actual,
    createChatSession: apiMocks.createChatSession,
    openResearchWritingStream: apiMocks.openResearchWritingStream,
    buildResearchUrl: apiMocks.buildResearchUrl,
    getResearchChatSession: apiMocks.getResearchChatSession,
    getSourceChatSession: apiMocks.getSourceChatSession,
    requireResearchGateway: () => '',
  }
})

const clientMocks = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>()
  return {
    ...actual,
    apiClient: { ...actual.apiClient, get: clientMocks.get },
  }
})

import {
  createWritingSession,
  getWritingCandidate,
  isWritingErrorCode,
  getWritingContext,
  locateWritingResultMessage,
  normalizeWritingApiError,
  normalizeWritingHttpFailure,
  parseWritingContextProjection,
  resolveWritingResultMessage,
  submitSegmentedWriting,
  submitWritingSubmission,
  WRITING_CONTEXT_HEADER,
  WRITING_RESUME_HEADER,
  writingOwnerUserId,
  writingResponseLanguage,
} from './writing-client'
import { writingApiErrorLabelKey } from './writing-ui-labels'
import type { WritingSubmissionRequest } from './writing-types'

const DOC = {
  note_id: 'note_abc',
  revision: 4,
  snapshot_hash: 'a'.repeat(64),
  selection: { kind: 'range', start_utf16: 0, end_utf16: 3 },
} as const

const REQUEST: WritingSubmissionRequest = {
  schema_version: 1,
  editor_revision: 5,
  draft_token: 'draft_a',
  editor_intent_hash: 'b'.repeat(64),
  writing_intent_hash: 'c'.repeat(64),
  query: '请改写选段',
  model: 'm-local',
  response_language: 'zh',
  work_purpose: 'writing',
  document_context: DOC,
  history_mode: 'none',
}

function projection(overrides: Partial<WritingContextProjection> = {}): WritingContextProjection {
  return {
    generation_id: 'gen_1',
    input_id: 'inp_' + 'd'.repeat(64),
    input_schema_version: 4,
    input_hash: 'e'.repeat(64),
    document_context: {
      note_id: 'note_abc',
      revision: 4,
      snapshot_hash: 'a'.repeat(64),
      selection_kind: 'range',
      start_utf16: 0,
      end_utf16: 3,
      selected_text: 'ABC',
      selected_text_hash: 'f'.repeat(64),
    },
    history: {
      mode: 'current',
      adopted: [
        {
          message_id: 'msg_1',
          role: 'user',
          text: '之前的问题',
          text_hash: '1'.repeat(64),
        },
      ],
      excluded: [
        {
          message_id: 'msg_2',
          reason: 'history_budget_excluded',
        },
      ],
    },
    integrity: {
      document_context_hash: '2'.repeat(64),
      history_hash: '3'.repeat(64),
      envelope_hash: '4'.repeat(64),
    },
    capacity: {
      input_utf8_bytes: 100,
      envelope_utf8_bytes: 120,
      limit_utf8_bytes: 1048576,
    },
    writing_checks: {
      version: 1,
      missing_binding_ids: ['bind_1'],
      unavailable_reason: null,
    },
    access_state: 'visible',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('submitWritingSubmission：写作 11 键请求', () => {
  it('以 writing 协议/会话路径/冻结请求提交，并透传回调与中止函数', () => {
    const abort = vi.fn()
    apiMocks.openResearchWritingStream.mockReturnValue(abort)
    const onEvent = vi.fn<(event: ResearchSseEvent) => void>()
    const onAcceptReceipt = vi.fn()
    const returned = submitWritingSubmission({
      projectId: 'p_demo',
      sessionRef: {
        domain: 'research',
        kind: 'source',
        projectId: 'p_demo',
        sessionId: 'sess_a',
        sourceId: 'src_1',
      },
      request: REQUEST,
      idempotencyKey: 'w1_key',
      onEvent,
      onAcceptReceipt,
    })
    expect(returned).toBe(abort)
    expect(apiMocks.openResearchWritingStream).toHaveBeenCalledTimes(1)
    const options = apiMocks.openResearchWritingStream.mock.calls[0][0]
    expect(options.protocol).toBe('research-writing-v1')
    expect(options.projectId).toBe('p_demo')
    expect(options.request).toBe(REQUEST)
    expect(options.idempotencyKey).toBe('w1_key')
    expect(options.sessionRef.sessionId).toBe('sess_a')
    expect(options.onEvent).toBe(onEvent)
    expect(options.onAcceptReceipt).toBe(onAcceptReceipt)
  })
})

describe('createWritingSession：客户端预生成 id 的创建响应校验', () => {
  const input = {
    projectId: 'p_demo',
    sessionId: 'sess_client_1',
    kind: 'global' as const,
    sourceId: null,
  }
  const validResponse = {
    session_ref: {
      domain: 'research',
      kind: 'global',
      project_id: 'p_demo',
      session_id: 'sess_client_1',
      source_id: null,
    },
    editor_revision: 0,
    editor_state: null,
    state_warnings: [],
    created: true,
    editor_intent_hash: null,
  }

  it('合法 create_response → ok 并返回会话身份', async () => {
    apiMocks.createChatSession.mockResolvedValue(validResponse)
    const result = await createWritingSession(input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.ref.sessionId).toBe('sess_client_1')
    expect(result.created).toBe(true)
    expect(apiMocks.createChatSession).toHaveBeenCalledWith('p_demo', {
      kind: 'global',
      sourceId: null,
      sessionId: 'sess_client_1',
    })
  })

  it('同 id 重试返回 created=false 也是同一会话（禁止重复创建）', async () => {
    apiMocks.createChatSession.mockResolvedValue({ ...validResponse, created: false })
    const result = await createWritingSession(input)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.created).toBe(false)
    expect(result.ref.sessionId).toBe('sess_client_1')
  })

  it('session_ref 不一致/多余键 → invalid_response（不冒充成功）', async () => {
    apiMocks.createChatSession.mockResolvedValue({
      ...validResponse,
      session_ref: { ...validResponse.session_ref, session_id: 'sess_other' },
    })
    const mismatched = await createWritingSession(input)
    expect(mismatched.ok).toBe(false)
    if (mismatched.ok) return
    expect(mismatched.error.code).toBe('invalid_response')

    apiMocks.createChatSession.mockResolvedValue({ ...validResponse, extra: true })
    const extra = await createWritingSession(input)
    expect(extra.ok).toBe(false)
  })

  it('传输失败归一化为写作错误码', async () => {
    apiMocks.createChatSession.mockRejectedValue({
      response: { status: 403, data: { detail: { code: 'chat_owner_required' } } },
    })
    const result = await createWritingSession(input)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('chat_owner_required')
  })
})

describe('getWritingContext / 读投影解析', () => {
  it('合法投影（含 writing_checks 缺失集）→ ok', async () => {
    clientMocks.get.mockResolvedValue({ data: projection() })
    const result = await getWritingContext('p_demo', 'gen_1')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.projection.writing_checks?.missing_binding_ids).toEqual(['bind_1'])
    expect(
      clientMocks.get.mock.calls[0][0],
    ).toBe('/v1/research/projects/p_demo/writing-contexts/gen_1')
    // #1190（W3-G13）：writing-contexts 属于新增会话路由，必须带 session 契约头；
    // 缺头服务端返回 422 session_contract_unsupported（UI 回看面板不可用）。
    expect(clientMocks.get.mock.calls[0][1]).toEqual({
      headers: { 'X-Research-Session-Contract': 'research-session-v1' },
    })
  })

  it('受限投影只能带 null 正文；带正文 → invalid_response', () => {
    const restricted = projection({
      access_state: 'restricted',
      document_context: {
        ...projection().document_context,
        selected_text: null,
      },
      history: {
        mode: 'current',
        adopted: [{ message_id: 'msg_1', role: 'user', text: null, text_hash: '1'.repeat(64) }],
        excluded: [],
      },
    })
    expect(parseWritingContextProjection(restricted).ok).toBe(true)

    const leaked = projection({
      access_state: 'restricted',
      history: {
        mode: 'none',
        adopted: [{ message_id: 'msg_1', role: 'user', text: '泄漏正文', text_hash: '1'.repeat(64) }],
        excluded: [],
      },
    })
    expect(parseWritingContextProjection(leaked).ok).toBe(false)
  })

  it('缺失/多余键、writing_checks 畸形 → invalid_response', () => {
    const valid = projection()
    expect(parseWritingContextProjection({ ...valid, extra: 1 }).ok).toBe(false)
    const { capacity: _capacity, ...missing } = valid
    void _capacity
    expect(parseWritingContextProjection(missing).ok).toBe(false)
    expect(
      parseWritingContextProjection({
        ...valid,
        writing_checks: { version: 2, missing_binding_ids: [], unavailable_reason: null },
      }).ok,
    ).toBe(false)
    expect(
      parseWritingContextProjection({
        ...valid,
        history: { mode: 'none', adopted: [], excluded: [{ message_id: 'm', reason: 'other' }] },
      }).ok,
    ).toBe(false)
    expect(
      parseWritingContextProjection({ ...valid, writing_checks: null }).ok,
    ).toBe(true)
    expect(
      parseWritingContextProjection({
        ...valid,
        writing_checks: { version: 1, missing_binding_ids: [], unavailable_reason: 'store_missing' },
      }).ok,
    ).toBe(true)
  })

  it('GET 失败 → 归一化错误码', async () => {
    clientMocks.get.mockRejectedValue({
      response: { status: 404, data: { detail: { code: 'session_not_found' } } },
    })
    const result = await getWritingContext('p_demo', 'gen_1')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('session_not_found')
  })
})

describe('错误归一化', () => {
  it('422 context_limit_exceeded / 409 writing_context_changed / 503 → 稳定码', () => {
    expect(
      normalizeWritingApiError({
        response: {
          status: 422,
          data: { detail: { code: 'context_limit_exceeded', retryable: false } },
        },
      }),
    ).toMatchObject({ code: 'context_limit_exceeded', retryable: false, status: 422 })
    expect(
      normalizeWritingApiError({
        response: { status: 409, data: { detail: { code: 'writing_context_changed' } } },
      }).code,
    ).toBe('writing_context_changed')
    expect(
      normalizeWritingApiError({
        response: { status: 503, data: { detail: { code: 'writing_input_unavailable' } } },
      }),
    ).toMatchObject({ code: 'writing_input_unavailable', retryable: true })
    expect(normalizeWritingApiError(new Error('boom')).code).toBe('network_error')
    expect(
      normalizeWritingApiError({
        response: { status: 500, data: null },
      }),
    ).toMatchObject({ code: 'unknown_error', retryable: true })
  })

  it('未知 422/409/403 不再冒充容量/上下文变化：归一到通用码', () => {
    expect(
      normalizeWritingApiError({
        response: {
          status: 422,
          data: { detail: { code: 'some_new_422_code', retryable: false } },
        },
      }),
    ).toMatchObject({ code: 'invalid_request', retryable: false, status: 422 })
    expect(
      normalizeWritingApiError({
        response: { status: 409, data: { detail: { code: 'new_conflict' } } },
      }),
    ).toMatchObject({ code: 'conflict', status: 409 })
    expect(
      normalizeWritingApiError({
        response: { status: 403, data: { detail: { message: 'denied' } } },
      }),
    ).toMatchObject({ code: 'access_denied', status: 403 })
    // host 写作入口契约头拒绝：422 + session_contract_unsupported 稳定码。
    expect(
      normalizeWritingApiError({
        response: {
          status: 422,
          data: { detail: { code: 'session_contract_unsupported' } },
        },
      }),
    ).toMatchObject({ code: 'session_contract_unsupported', status: 422 })
    // 409 稳定码 session_busy 保留 retryable。
    expect(
      normalizeWritingApiError({
        response: {
          status: 409,
          data: { detail: { code: 'session_busy', retryable: true } },
        },
      }),
    ).toMatchObject({ code: 'session_busy', retryable: true, status: 409 })
  })

  it('共享传输层归一化 normalizeWritingHttpFailure 与 axios 路径一致', () => {
    expect(
      normalizeWritingHttpFailure(422, {
        detail: { code: 'session_contract_unsupported', retryable: false },
      }),
    ).toMatchObject({ code: 'session_contract_unsupported', status: 422 })
    expect(normalizeWritingHttpFailure(422, { detail: { code: 'x' } })).toMatchObject({
      code: 'invalid_request',
    })
    expect(normalizeWritingHttpFailure(503, null)).toMatchObject({
      code: 'writing_input_unavailable',
      retryable: true,
    })
  })

  it('G5-C 权限/冻结/consent 漂移新码：axios 与 HTTP 两条路径均保留并映射文案', () => {
    const cases = [
      ['note_access_restricted', 403, 'research.errors.noteAccessRestricted'],
      ['note_revision_conflict', 409, 'research.errors.noteRevisionConflict'],
      ['note_snapshot_unavailable', 503, 'research.errors.noteSnapshotUnavailable'],
      ['note_dependency_unavailable', 503, 'research.errors.noteDependencyUnavailable'],
      ['conflict', 409, 'research.notes.writing.errors.conflict'],
      ['consent_scheme_upgrade_required', 403, 'research.errors.consentSchemeUpgradeRequired'],
      ['revision_changed', 409, 'research.errors.revisionChanged'],
      ['writing_segment_not_sent', 409, 'research.notes.writing.errors.writingSegmentNotSent'],
      ['selection_version_unavailable', 409, 'research.errors.selectionVersionUnavailable'],
      ['selection_source_unavailable', 409, 'research.errors.selectionSourceUnavailable'],
      ['selection_source_restricted', 403, 'research.errors.sourceAccessRestricted'],
      ['scope_selected_version_unavailable', 409, 'research.errors.selectionVersionUnavailable'],
      ['scope_selected_source_unavailable', 409, 'research.errors.selectionSourceUnavailable'],
      ['mind_map_version_unavailable', 410, 'research.errors.selectionVersionUnavailable'],
      ['content_restricted', 403, 'research.errors.sourceAccessRestricted'],
      ['scope_denied', 403, 'research.errors.policyDenied'],
      ['forbidden', 403, 'research.errors.policyDenied'],
      ['writing_access_revoked', 403, 'research.notes.writing.errors.accessDenied'],
      ['consent_expired', 403, 'research.errors.consentRequired'],
      ['data_egress_disabled', 403, 'research.errors.egressDisabled'],
      ['model_disabled', 403, 'research.errors.modelUnavailable'],
      ['egress_category_not_authorized', 403, 'research.errors.policyDenied'],
      ['task_scope_not_authorized', 403, 'research.errors.policyDenied'],
    ] as const
    for (const [code, status, labelKey] of cases) {
      expect(
        normalizeWritingApiError({
          response: { status, data: { detail: { code, retryable: false } } },
        }),
      ).toMatchObject({ code, status, retryable: false })
      expect(
        normalizeWritingHttpFailure(status, { detail: { code, retryable: false } }),
      ).toMatchObject({ code, status, retryable: false })
      expect(isWritingErrorCode(code)).toBe(true)
      expect(isWritingErrorCode('random_unrecognized')).toBe(false)
      expect(writingApiErrorLabelKey(code)).toBe(labelKey)
    }
  })
})

describe('结果消息定位（按 generation_id 精确匹配耐久 message_id）', () => {
  /**
   * host headed chat 投递的确定性 id 规则：
   * `msg_{generation_id}_assistant` / `msg_{generation_id}_user`
   * （`chat/delivery.py`）。
   */
  const detail = {
    session: {
      session_id: 'sess_a',
      title: null,
    },
    messages: [
      { message_id: 'msg_gen_1_user', role: 'user' as const, content: '请改写' },
      { message_id: 'msg_gen_1_assistant', role: 'assistant' as const, content: '改写结果' },
      // 同正文的其它轮次：按 generation 定位不得误取。
      { message_id: 'msg_gen_0_assistant', role: 'assistant' as const, content: '改写结果' },
      { message_id: 'msg_gen_1_assistant_dup', role: 'assistant' as const, content: '其它回答' },
    ],
    cards: [],
    next_cursor: null,
  }

  it('按 generation_id 返回对应 assistant/user；同正文重复轮次不影响', () => {
    expect(resolveWritingResultMessage(detail, '改写结果', 'gen_1')).toEqual({
      ok: true,
      messageId: 'msg_gen_1_assistant',
      content: '改写结果',
      userMessageId: 'msg_gen_1_user',
    })
  })

  it('generation 缺失 → no_generation（不按正文猜）', () => {
    expect(resolveWritingResultMessage(detail, '改写结果', null)).toEqual({
      ok: false,
      reason: 'no_generation',
    })
  })

  it('generation 对应消息不存在 → not_found', () => {
    expect(resolveWritingResultMessage(detail, '改写结果', 'gen_missing')).toEqual({
      ok: false,
      reason: 'not_found',
    })
  })

  it('generation 对应消息正文不一致 → content_mismatch（不回退按正文搜索）', () => {
    expect(resolveWritingResultMessage(detail, '改写结果', 'gen_x')).toEqual({
      ok: false,
      reason: 'not_found',
    })
    const mismatchDetail = {
      ...detail,
      messages: [
        {
          message_id: 'msg_gen_x_assistant',
          role: 'assistant' as const,
          content: '别的正文',
        },
      ],
    }
    expect(resolveWritingResultMessage(mismatchDetail, '改写结果', 'gen_x')).toEqual({
      ok: false,
      reason: 'content_mismatch',
    })
  })

  it('locateWritingResultMessage 读取会话详情（desc 尾部窗口）并按 generation 定位', async () => {
    apiMocks.getResearchChatSession.mockResolvedValue(detail)
    const located = await locateWritingResultMessage(
      'p_demo',
      {
        domain: 'research',
        kind: 'global',
        projectId: 'p_demo',
        sessionId: 'sess_a',
        sourceId: null,
      },
      'gen_1',
      '改写结果',
    )
    expect(located.ok).toBe(true)
    expect(apiMocks.getResearchChatSession).toHaveBeenCalledWith('p_demo', 'sess_a', {
      order: 'desc',
      limit: 50,
    })
    expect(apiMocks.getSourceChatSession).not.toHaveBeenCalled()
  })

  it('source 会话使用 getSourceChatSession 定位（全局详情对 source 会话 404）', async () => {
    apiMocks.getSourceChatSession.mockResolvedValue(detail)
    const located = await locateWritingResultMessage(
      'p_demo',
      {
        domain: 'research',
        kind: 'source',
        projectId: 'p_demo',
        sessionId: 'sess_src',
        sourceId: 'src_1',
      },
      'gen_1',
      '改写结果',
    )
    expect(located.ok).toBe(true)
    expect(apiMocks.getSourceChatSession).toHaveBeenCalledWith(
      'p_demo',
      'src_1',
      'sess_src',
      { order: 'desc', limit: 50 },
    )
    expect(apiMocks.getResearchChatSession).not.toHaveBeenCalled()
  })

  it('source 会话缺少 sourceId → not_found（不退回全局接口）', async () => {
    const located = await locateWritingResultMessage(
      'p_demo',
      {
        domain: 'research',
        kind: 'source',
        projectId: 'p_demo',
        sessionId: 'sess_src',
        sourceId: null,
      },
      'gen_1',
      '改写结果',
    )
    expect(located).toEqual({ ok: false, reason: 'not_found' })
    expect(apiMocks.getResearchChatSession).not.toHaveBeenCalled()
  })
})

describe('语言与 owner 映射', () => {
  it('response_language 只接受 zh/en', () => {
    expect(writingResponseLanguage('zh-CN')).toBe('zh')
    expect(writingResponseLanguage('zh-TW')).toBe('zh')
    expect(writingResponseLanguage('ja-JP')).toBe('en')
    expect(writingResponseLanguage(null)).toBe('en')
  })

  it('owner_user_id 必须是正整数', () => {
    expect(writingOwnerUserId('42')).toBe(42)
    expect(writingOwnerUserId('0')).toBeNull()
    expect(writingOwnerUserId('-1')).toBeNull()
    expect(writingOwnerUserId('abc')).toBeNull()
    expect(writingOwnerUserId(null)).toBeNull()
  })
})

// ── #1501 P12：分段提交 + 候选读回 ──

const SESSION_REF = {
  domain: 'research',
  kind: 'global',
  projectId: 'p_demo',
  sessionId: 'sess a/1',
  sourceId: null,
} as const

const SEGMENTED_RECEIPT = {
  schema_version: 1,
  request_id: 'req_1',
  generation_id: 'gen_1',
  job_id: 'job_1',
  plan_ref: 'plan_1',
  segment_count: 3,
  status: 'queued',
  accepted_editor_revision: 7,
}

/**
 * Golden：从服务端 `writing_submission.WRITING_RECEIPT_KEYS` / `writing_receipt()`
 *（origin/main）复制的 10 键 202 受理回执，不手写键集。
 */
const SINGLE_RECEIPT = {
  session_ref: {
    domain: 'research',
    kind: 'global',
    project_id: 'p_demo',
    session_id: 'sess a/1',
    source_id: null,
  },
  draft_token: 'draft_a',
  idempotency_key: 'w1_key',
  acceptance_state: 'accepted',
  generation_id: 'gen_1',
  generation_state: 'accepted',
  accepted_editor_revision: 5,
  editor_intent_hash: 'b'.repeat(64),
  submitted_draft_text: '请改写选段',
  context_report: null,
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

/** 单次路径已有 Job 时，服务端直接回放 SSE（即使探测请求 Accept JSON）。 */
function sseResponse(status = 200): { response: Response; cancel: ReturnType<typeof vi.fn> } {
  const cancel = vi.fn(async () => {})
  const response = {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null,
    },
    body: { cancel },
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON')
    },
  } as unknown as Response
  return { response, cancel }
}

describe('submitSegmentedWriting：202 窄回执与头协商', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('默认 auto：POST 独立请求、仅一次 fetch、不 attach SSE，返回窄回执', async () => {
    fetchMock.mockResolvedValue(jsonResponse(202, SEGMENTED_RECEIPT))
    const result = await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: SESSION_REF,
      request: REQUEST,
      idempotencyKey: 'w1_key',
    })
    expect(result).toEqual({ kind: 'segmented', receipt: SEGMENTED_RECEIPT })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(apiMocks.openResearchWritingStream).not.toHaveBeenCalled()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(
      '/v1/research/projects/p_demo/chat/sessions/sess%20a%2F1/writing',
    )
    expect(init.method).toBe('POST')
    expect(init.headers.Accept).toBe('application/json')
    expect(init.headers['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(init.headers['X-Research-Contract']).toBe('c05-v1')
    expect(init.headers[WRITING_CONTEXT_HEADER]).toBe('auto')
    expect(init.headers['Idempotency-Key']).toBe('w1_key')
    expect(init.headers[WRITING_RESUME_HEADER]).toBeUndefined()
    expect(JSON.parse(init.body)).toEqual(REQUEST)
  })

  it('显式 v1 强制分段；source 会话用 v1 契约头与 source 路径', async () => {
    fetchMock.mockResolvedValue(jsonResponse(202, SEGMENTED_RECEIPT))
    await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: {
        domain: 'research',
        kind: 'source',
        projectId: 'p_demo',
        sessionId: 'sess_s',
        sourceId: 'src_1',
      },
      request: REQUEST,
      idempotencyKey: 'w1_key',
      contextMode: 'v1',
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(
      '/v1/research/projects/p_demo/sources/src_1/chat/sessions/sess_s/writing',
    )
    expect(init.headers[WRITING_CONTEXT_HEADER]).toBe('v1')
    expect(init.headers['X-Research-Contract']).toBe('v1')
  })

  it('真实 10 键单次回执 → kind single（未知新键忽略；继续既有单次路径）', async () => {
    fetchMock.mockResolvedValue(jsonResponse(202, SINGLE_RECEIPT))
    const result = await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: SESSION_REF,
      request: REQUEST,
      idempotencyKey: 'w1_key',
    })
    expect(result).toEqual({ kind: 'single' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockClear()
    fetchMock.mockResolvedValue(
      jsonResponse(202, { ...SINGLE_RECEIPT, forward_compatible_hint: 'ignored' }),
    )
    const tolerant = await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: SESSION_REF,
      request: REQUEST,
      idempotencyKey: 'w1_key',
    })
    expect(tolerant).toEqual({ kind: 'single' })
  })

  it('显式续跑只加 Resume 头；不合法的续跑 id 不当作续跑', async () => {
    fetchMock.mockResolvedValue(jsonResponse(202, SEGMENTED_RECEIPT))
    await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: SESSION_REF,
      request: REQUEST,
      idempotencyKey: 'w1_key',
      resumeJobId: 'job_failed_1',
    })
    expect(fetchMock.mock.calls[0][1].headers[WRITING_RESUME_HEADER]).toBe('job_failed_1')

    fetchMock.mockClear()
    await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: SESSION_REF,
      request: REQUEST,
      idempotencyKey: 'w1_key',
      resumeJobId: '   ',
    })
    expect(fetchMock.mock.calls[0][1].headers[WRITING_RESUME_HEADER]).toBeUndefined()
  })

  it('重放既有计划的 202 当前状态（running/completed/failed）→ 仍按分段回执接收', async () => {
    for (const status of ['queued', 'running', 'completed', 'failed'] as const) {
      fetchMock.mockResolvedValue(
        jsonResponse(202, { ...SEGMENTED_RECEIPT, status }),
      )
      const result = await submitSegmentedWriting({
        projectId: 'p_demo',
        sessionRef: SESSION_REF,
        request: REQUEST,
        idempotencyKey: 'w1_key',
      })
      expect(result).toMatchObject({ kind: 'segmented', receipt: { status } })
    }
  })

  it('探测命中既有 Job 的 SSE 回放 → 取消流并回退既有单次传输', async () => {
    const { response, cancel } = sseResponse(200)
    fetchMock.mockResolvedValue(response)
    const result = await submitSegmentedWriting({
      projectId: 'p_demo',
      sessionRef: SESSION_REF,
      request: REQUEST,
      idempotencyKey: 'w1_key',
    })
    expect(result).toEqual({ kind: 'single' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('非闭集/非法窄回执 → invalid_response（不冒充受理）', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(202, { ...SEGMENTED_RECEIPT, status: 'paused' }),
    )
    await expect(
      submitSegmentedWriting({
        projectId: 'p_demo',
        sessionRef: SESSION_REF,
        request: REQUEST,
        idempotencyKey: 'w1_key',
      }),
    ).rejects.toMatchObject({ code: 'invalid_response' })

    fetchMock.mockResolvedValue(
      jsonResponse(202, { ...SEGMENTED_RECEIPT, extra: true }),
    )
    await expect(
      submitSegmentedWriting({
        projectId: 'p_demo',
        sessionRef: SESSION_REF,
        request: REQUEST,
        idempotencyKey: 'w1_key',
      }),
    ).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('503/422 稳定码映射为写作错误，不暴露段正文', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(503, {
        detail: { code: 'writing_segmented_unavailable', message: 'segmented writing disabled' },
      }),
    )
    await expect(
      submitSegmentedWriting({
        projectId: 'p_demo',
        sessionRef: SESSION_REF,
        request: REQUEST,
        idempotencyKey: 'w1_key',
        contextMode: 'v1',
      }),
    ).rejects.toMatchObject({ code: 'writing_segmented_unavailable' })

    fetchMock.mockResolvedValue(
      jsonResponse(422, { detail: { code: 'context_limit_exceeded' } }),
    )
    await expect(
      submitSegmentedWriting({
        projectId: 'p_demo',
        sessionRef: SESSION_REF,
        request: REQUEST,
        idempotencyKey: 'w1_key',
      }),
    ).rejects.toMatchObject({ code: 'context_limit_exceeded' })
  })

  it('网络失败 → network_error（可重试）', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    await expect(
      submitSegmentedWriting({
        projectId: 'p_demo',
        sessionRef: SESSION_REF,
        request: REQUEST,
        idempotencyKey: 'w1_key',
      }),
    ).rejects.toMatchObject({ code: 'network_error', retryable: true })
  })
})

describe('getWritingCandidate：只读候选投影', () => {
  const MARKDOWN = '候选正文'
  /**
   * Golden：服务端 `WritingCandidateReadback.to_dict()`（completed）真实 DTO。
   * GET readback 的 completed 段是 5 键（`writing_candidate_readback`，
   * writing_candidate.py:815-848）：index/state/failure_code/output_ref/
   * output_sha256，**不含 start/end**。6 键 `_SEGMENT_KEYS`
   * （:173-180 / 542-558）只存在于 candidate artifact 内部 schema，不是
   * GET 读回形状；未完成 Job 的 `_status_readback`（:1288-1313）同样是 5 键。
   */
  const CANDIDATE_BODY = {
    job_id: 'job_1',
    status: 'completed',
    candidate: { ref: 'fwc_1', markdown: MARKDOWN, sha256: '9'.repeat(64) },
    note: {
      note_id: 'note_abc',
      note_revision: 4,
      note_snapshot_hash: 'a'.repeat(64),
    },
    // Note 坐标：与候选正文长度不可比（真实 DTO 不要求 end<=markdown.length）。
    selection: { start_utf16: 0, end_utf16: MARKDOWN.length + 2 },
    coverage: { complete: true, expected: 3, completed: 3, missing: [] },
    segments: [
      {
        index: 0,
        state: 'completed',
        failure_code: null,
        output_ref: 'fws_job_1-s0',
        output_sha256: '1'.repeat(64),
      },
      {
        index: 1,
        state: 'completed',
        failure_code: null,
        output_ref: 'fws_job_1-s1',
        output_sha256: '2'.repeat(64),
      },
      {
        index: 2,
        state: 'completed',
        failure_code: null,
        output_ref: 'fws_job_1-s2',
        output_sha256: '3'.repeat(64),
      },
    ],
    missing: [],
    created_at: '2026-12-11T00:00:00Z',
  }
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('GET 带两个契约头且无 Content-Type；成功返回候选与锁定 Note/选区', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, CANDIDATE_BODY))
    const result = await getWritingCandidate('p_demo', 'job_1', 'global')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.candidate.ref).toBe('fwc_1')
    expect(result.candidate.markdown).toBe(MARKDOWN)
    expect(result.candidate.note.note_revision).toBe(4)
    expect(result.candidate.selection).toEqual({
      start_utf16: 0,
      end_utf16: MARKDOWN.length + 2,
    })
    expect(result.candidate.segments[0]).toMatchObject({
      output_ref: 'fws_job_1-s0',
      state: 'completed',
      failure_code: null,
    })
    expect(result.candidate.segments[0].start_utf16).toBeUndefined()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/v1/research/projects/p_demo/jobs/job_1/writing-candidate')
    expect(init.method).toBe('GET')
    expect(init.headers.Accept).toBe('application/json')
    expect(init.headers['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(init.headers['X-Research-Contract']).toBe('c05-v1')
    expect(init.headers['Content-Type']).toBeUndefined()
  })

  it('未完成（candidate=null, running）→ notReady，提示可稍后查看', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        ...CANDIDATE_BODY,
        status: 'running',
        candidate: null,
        coverage: {
          complete: false,
          expected: 3,
          completed: 1,
          missing: [
            { index: 1, reason: 'writing_candidate_not_ready' },
            { index: 2, reason: 'writing_candidate_not_ready' },
          ],
        },
        // `_status_readback`（writing_candidate.py:1288-1313）5 键段：
        // index/state/failure_code/output_ref/output_sha256。
        segments: [
          {
            index: 0,
            state: 'completed',
            failure_code: null,
            output_ref: 'fws_job_1-s0',
            output_sha256: '1'.repeat(64),
          },
          {
            index: 1,
            state: 'pending',
            failure_code: null,
            output_ref: null,
            output_sha256: null,
          },
          {
            index: 2,
            state: 'pending',
            failure_code: null,
            output_ref: null,
            output_sha256: null,
          },
        ],
        missing: [
          { index: 1, reason: 'writing_candidate_not_ready' },
          { index: 2, reason: 'writing_candidate_not_ready' },
        ],
      }),
    )
    const result = await getWritingCandidate('p_demo', 'job_1', 'global')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.notReady).toBe(true)
    expect(result.error.code).toBe('writing_candidate_not_ready')
  })

  it('404（flag 关闭）→ writing_candidate_unavailable，不冒充会话不存在', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(404, { detail: { code: 'session_not_found' } }),
    )
    const result = await getWritingCandidate('p_demo', 'job_1', 'global')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('writing_candidate_unavailable')
  })

  it('身份/哈希/选区越界 → invalid_response（fail-closed）', async () => {
    for (const body of [
      { ...CANDIDATE_BODY, job_id: 'job_other' },
      { ...CANDIDATE_BODY, candidate: { ...CANDIDATE_BODY.candidate, sha256: 'short' } },
      {
        ...CANDIDATE_BODY,
        selection: { start_utf16: 3, end_utf16: 3 },
      },
      {
        ...CANDIDATE_BODY,
        coverage: { complete: true, expected: 3, completed: 3, missing: [{ index: 1, reason: 'x' }] },
      },
      {
        ...CANDIDATE_BODY,
        segments: [{ index: 0, state: 'completed', failure_code: null }],
      },
    ]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, body))
      const result = await getWritingCandidate('p_demo', 'job_1', 'global')
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.error.code).toBe('invalid_response')
    }
  })
})
