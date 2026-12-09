import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/lib/api/client'
import * as researchApi from './api'
import type { ResearchChatStreamOptions } from './api'
import { coverageAllSelectedFrom, localModelCapabilityFrom } from './types'

// UI-02 Red：Research Gateway API 模块（契约 v0 §6/§7/§9，REQ-API-01、
// REQ-DIS-01/02/03、REQ-SRC-04）——全部请求经 UI-01 apiClient（嵌入式
// baseURL 只指向 Gateway），路径精确匹配白名单，保存 Note 永不触发
// Embedding，Transformation 只走 Gateway run 端点（prompt-only 字段）。

vi.mock('@/lib/embedded/config', () => ({
  isEmbeddedMode: vi.fn(() => true),
  getEmbeddedGatewayUrl: vi.fn(() => 'https://gateway.example.com'),
}))

vi.mock('@/lib/embedded/token-store', () => ({
  getResearchToken: vi.fn(() => 'memory-token'),
}))

interface Captured {
  url: string
  method: string
  params?: Record<string, unknown>
  data?: unknown
  headers?: Record<string, string>
}

const calls: Captured[] = []

async function capture(fn: () => Promise<unknown>): Promise<Captured> {
  const before = calls.length
  await fn()
  return calls[before]
}

/** PR-5b：Coverage 受理响应必须是 202 + 合法 generation/job 标识。 */
function installCoverageAcceptedAdapter(): void {
  apiClient.defaults.adapter = async (config) => {
    const raw = config.data
    calls.push({
      url: String(config.url),
      method: String(config.method ?? 'get').toUpperCase(),
      params: config.params as Record<string, unknown> | undefined,
      data: typeof raw === 'string' ? JSON.parse(raw) : raw,
      headers: (config.headers ?? {}) as Record<string, string>,
    })
    return {
      data: {
        generation_id: 'gen_1',
        job_id: 'job_1',
        status: 'accepted',
        session_id: 'sess_1',
      },
      status: 202,
      statusText: 'Accepted',
      headers: {},
      config,
    }
  }
}

function installAdapter() {
  apiClient.defaults.adapter = async (config) => {
    // axios 在 interceptor 之后、adapter 之前已序列化 JSON body
    const raw = config.data
    calls.push({
      url: String(config.url),
      method: String(config.method ?? 'get').toUpperCase(),
      params: config.params as Record<string, unknown> | undefined,
      data: typeof raw === 'string' ? JSON.parse(raw) : raw,
      headers: (config.headers ?? {}) as Record<string, string>,
    })
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config }
  }
}

const P = 'proj_1'

describe('researchApi（Gateway 白名单契约）', () => {
  beforeEach(() => {
    calls.length = 0
    installAdapter()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('listSources → GET /v1/research/projects/{project}/sources（非 /api 上游路径）', async () => {
    const captured = await capture(() => researchApi.listSources(P))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/sources`)
    expect(captured.url.startsWith('/api/')).toBe(false)
  })

  it('listSources 支持 cursor/limit 分页参数（列表查询用）', async () => {
    const captured = await capture(() =>
      researchApi.listSources(P, { limit: 100, cursor: 'c_aGVsbG8' }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/sources`)
    expect(captured.params).toEqual({ limit: 100, cursor: 'c_aGVsbG8' })
  })

  it('getSource → GET .../sources/{source_id}', async () => {
    const captured = await capture(() => researchApi.getSource(P, 'src_1'))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/sources/src_1`)
  })

  it('getSource 不传 ref → 不带 query 参数（既有调用零变化）', async () => {
    const captured = await capture(() => researchApi.getSource(P, 'src_1'))
    expect(captured.params).toBeUndefined()
    expect(captured.headers?.Authorization).toBe('Bearer memory-token')
    // token 不得进入 URL（NORMATIVE 16）
    expect(captured.url).not.toMatch(/token|bearer|authorization/i)
  })

  it('getSource 传成对版本 ref → 带 document_id/document_version（#1077 精确版本）', async () => {
    const captured = await capture(() =>
      researchApi.getSource(P, 'src_1', {
        documentId: 'doc_1',
        documentVersion: 'v3',
      }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/sources/src_1`)
    expect(captured.params).toEqual({ document_id: 'doc_1', document_version: 'v3' })
    // 成对参数里不得混入 token（Bearer 只在 header）
    expect(JSON.stringify(captured.params)).not.toMatch(/token|bearer/i)
  })

  it('createNote → POST .../notes，载荷仅 title/content（无 Embedding 字段，REQ-DIS-01）', async () => {
    const captured = await capture(() => researchApi.createNote(P, { title: 't', content: 'c' }))
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/notes`)
    expect(captured.data).toEqual({ title: 't', content: 'c' })
  })

  it('listNotes → GET .../notes 携带 q/cursor 查询参数', async () => {
    const captured = await capture(() => researchApi.listNotes(P, { q: 'keyword', cursor: 'abc' }))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/notes`)
    expect(captured.params).toEqual({ q: 'keyword', cursor: 'abc' })
  })

  it('updateNote → PATCH .../notes/{note_id}；deleteNote → DELETE', async () => {
    const patched = await capture(() => researchApi.updateNote(P, 'note_1', { title: 't2' }))
    expect(patched.method).toBe('PATCH')
    expect(patched.url).toBe(`/v1/research/projects/${P}/notes/note_1`)
    expect(patched.data).toEqual({ title: 't2' })
    const deleted = await capture(() => researchApi.deleteNote(P, 'note_1'))
    expect(deleted.method).toBe('DELETE')
    expect(deleted.url).toBe(`/v1/research/projects/${P}/notes/note_1`)
  })

  it('createInsight → POST .../insights（manual 不带 model_id；ai 携带）', async () => {
    const manual = await capture(() => researchApi.createInsight(P, { title: 't', content: 'c', insight_type: 'manual' }))
    expect(manual.url).toBe(`/v1/research/projects/${P}/insights`)
    expect(manual.data).toEqual({ title: 't', content: 'c', insight_type: 'manual' })
    const ai = await capture(() => researchApi.createInsight(P, { title: 't', content: 'c', insight_type: 'ai', model_id: 'qwen3.6' }))
    expect(ai.data).toEqual({ title: 't', content: 'c', insight_type: 'ai', model_id: 'qwen3.6' })
  })

  it('createTransformation 载荷仅 prompt-only 四字段（无 code/tool/url，REQ-DIS-03）', async () => {
    const captured = await capture(() => researchApi.createTransformation(P, {
      name: 'summarize',
      prompt_template: '请总结',
      model_id: 'qwen3.6-35b-a3b-fp8',
      scope: 'project_private',
    }))
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/transformations`)
    expect(captured.data).toEqual({
      name: 'summarize',
      prompt_template: '请总结',
      model_id: 'qwen3.6-35b-a3b-fp8',
      scope: 'project_private',
    })
  })

  it('runTransformation → POST .../transformations/{id}/run，输入 source_ids/note_ids + 运行时 model_id + v1 契约头 + 幂等键（REQ-DIS-02；#243 §6.7 model_id 为 required；v1 契约 Phase 6）', async () => {
    const captured = await capture(() => researchApi.runTransformation(P, 'trans_1', {
      source_ids: ['src_1'],
      note_ids: [],
      model_id: 'm-global',
    }))
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/transformations/trans_1/run`)
    expect(captured.data).toEqual({
      source_ids: ['src_1'],
      note_ids: [],
      model_id: 'm-global',
    })
    expect(captured.headers?.['X-Research-Contract']).toBe('v1')
    // Rerun 为新派发：每次新 `ui-` 前缀幂等键（后端重放/409 语义见 #330 备忘）
    expect(captured.headers?.['Idempotency-Key']).toMatch(/^ui-/)
  })

  it('runTransformation 幂等键可由调用方显式提供（Rerun 新键前端接线；同键重试=后端幂等）', async () => {
    const captured = await capture(() => researchApi.runTransformation(P, 'trans_1', {
      source_ids: ['src_1'],
      note_ids: [],
      model_id: 'm-global',
    }, { idempotencyKey: 'ui-key-rerun-1' }))
    expect(captured.headers?.['Idempotency-Key']).toBe('ui-key-rerun-1')
  })

  it('listTransformationResults → GET .../transformation-results?cursor&limit，响应解包 ResearchPage（RWV2-20）', async () => {
    const captured = await capture(() =>
      researchApi.listTransformationResults(P, { cursor: 'c1', limit: 20 }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/transformation-results`)
    expect(captured.params).toEqual({ cursor: 'c1', limit: 20 })
  })

  it('getTransformationResult → GET .../transformation-results/{result_id}（RWV2-20）', async () => {
    const captured = await capture(() => researchApi.getTransformationResult(P, 'tres_api3'))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/transformation-results/tres_api3`)
  })

  it('runTransformation：RWV2-35 双语变体显式 response_language=zh → 请求体携带（单 prompt 缺省不发送）', async () => {
    const captured = await capture(() => researchApi.runTransformation(P, 'trans_1', {
      source_ids: ['src_1'],
      note_ids: [],
      model_id: 'm-global',
      response_language: 'zh',
    }))
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/transformations/trans_1/run`)
    expect(captured.data).toEqual({
      source_ids: ['src_1'],
      note_ids: [],
      model_id: 'm-global',
      response_language: 'zh',
    })
  })

  it('createExport → GET .../export?artifacts=note,insight,transformation_result,report', async () => {
    const captured = await capture(() => researchApi.createExport(P))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/export`)
    expect(captured.params).toEqual({ artifacts: 'note,insight,transformation_result,report' })
  })

  it('downloadExport → GET 下载路径，blob 响应', async () => {
    const captured = await capture(() => researchApi.downloadExport(P, '/v1/research/projects/proj_1/export/exp_1/file'))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/export/exp_1/file`)
  })

  it('所有端点均未使用 /api 前缀（REQ-DEP-02：浏览器只访问 Gateway）', async () => {
    await researchApi.listSources(P)
    await researchApi.listNotes(P, {})
    await researchApi.listTransformations(P, {})
    await researchApi.listInsights(P, {})
    for (const call of calls) {
      expect(call.url.startsWith('/api/')).toBe(false)
      expect(call.url.startsWith('/v1/research/')).toBe(true)
    }
  })
})

// ── RDLens #892：会话消息尾部窗口读取（order/limit/cursor 查询参数） ──

describe('researchApi 会话详情尾部窗口（#892）', () => {
  beforeEach(() => {
    calls.length = 0
    installAdapter()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('getResearchChatSession：order=desc + limit=50 透传为查询参数', async () => {
    const captured = await capture(() =>
      researchApi.getResearchChatSession(P, 'sess_1', { order: 'desc', limit: 50 }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/chat/sessions/sess_1`)
    expect(captured.params).toEqual({ order: 'desc', limit: 50 })
  })

  it('getResearchChatSession：后向游标与方向同时携带（更早一页）', async () => {
    const captured = await capture(() =>
      researchApi.getResearchChatSession(P, 'sess_1', {
        order: 'desc',
        limit: 50,
        cursor: 'eyJ0cyI6IjIwMjYifQ',
      }),
    )
    expect(captured.params).toEqual({
      order: 'desc',
      limit: 50,
      cursor: 'eyJ0cyI6IjIwMjYifQ',
    })
  })

  it('getResearchChatSession：不传参数时不带查询参数（legacy 行为不变）', async () => {
    const captured = await capture(() => researchApi.getResearchChatSession(P, 'sess_1'))
    expect(captured.url).toBe(`/v1/research/projects/${P}/chat/sessions/sess_1`)
    expect(captured.params).toBeUndefined()
  })

  it('getSourceChatSession：同样支持 order/limit/cursor（源会话尾部窗口）', async () => {
    const captured = await capture(() =>
      researchApi.getSourceChatSession(P, 'src_1', 'sess_1', {
        order: 'desc',
        limit: 50,
      }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/sources/src_1/chat/sessions/sess_1`)
    expect(captured.params).toEqual({ order: 'desc', limit: 50 })
  })

  it('getSourceChatSession：不传参数时不带查询参数', async () => {
    const captured = await capture(() =>
      researchApi.getSourceChatSession(P, 'src_1', 'sess_1'),
    )
    expect(captured.params).toBeUndefined()
  })
})

// ── COV-09：Coverage 提交 / 报告读取 / 人工重试（COV-08 §12.1/§12.2） ──

describe('researchApi coverage（COV-09）', () => {
  beforeEach(() => {
    calls.length = 0
    installAdapter()
  })

  it('createCoverageChat → POST /chat 携带 synthesis_scope=all_selected + v1 契约头', async () => {
    installCoverageAcceptedAdapter()
    const captured = await capture(() =>
      researchApi.createCoverageChat(
        P,
        {
          query: '覆盖全部所选来源',
          source_ids: ['src-1', 'src-2'],
          note_ids: [],
          model_id: 'm-local',
          synthesis_scope: 'all_selected',
        },
        'ui-key-1',
      ),
    )
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/chat`)
    expect(captured.data).toMatchObject({
      query: '覆盖全部所选来源',
      source_ids: ['src-1', 'src-2'],
      note_ids: [],
      model_id: 'm-local',
      synthesis_scope: 'all_selected',
    })
    const headers = captured.headers as Record<string, string> | undefined
    expect(headers?.['X-Research-Contract']).toBe('v1')
    expect(headers?.['Idempotency-Key']).toBe('ui-key-1')
  })

  it('createCoverageChat → 非 202 视为未受理（抛 CoverageAcceptanceError，不改口径）', async () => {
    apiClient.defaults.adapter = async (config) => ({
      data: { generation_id: 'gen_1', job_id: 'job_1', status: 'accepted' },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    })
    await expect(
      researchApi.createCoverageChat(
        P,
        { query: 'q', note_ids: [], model_id: 'm', synthesis_scope: 'all_selected' },
        'k',
      ),
    ).rejects.toMatchObject({
      name: 'CoverageAcceptanceError',
      code: 'coverage_acceptance_invalid',
    })
  })

  it('createCoverageChat → 202 缺合法 generation/job 也视为未受理', async () => {
    for (const data of [
      { job_id: 'job_1', status: 'accepted' },
      { generation_id: '', job_id: 'job_1', status: 'accepted' },
      { generation_id: 'gen_1', status: 'accepted' },
    ]) {
      apiClient.defaults.adapter = async (config) => ({
        data,
        status: 202,
        statusText: 'Accepted',
        headers: {},
        config,
      })
      await expect(
        researchApi.createCoverageChat(
          P,
          { query: 'q', note_ids: [], model_id: 'm', synthesis_scope: 'all_selected' },
          'k',
        ),
      ).rejects.toMatchObject({
        name: 'CoverageAcceptanceError',
        code: 'coverage_acceptance_invalid',
      })
    }
  })

  it('getCoverageReport → GET .../jobs/{id}/report（渲染完成后只读）', async () => {
    const captured = await capture(() => researchApi.getCoverageReport(P, 'job_1'))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/jobs/job_1/report`)
  })

  it('getCompareReport → 同一 report 端点（#307 deep_compare 分支）', async () => {
    const captured = await capture(() => researchApi.getCompareReport(P, 'job_1'))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/jobs/job_1/report`)
  })

  it('retryCoverageJob → POST .../jobs/{id}/retry 确认计费风险 + 新幂等键', async () => {
    const captured = await capture(() => researchApi.retryCoverageJob(P, 'job_1', 'ui-key-2'))
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/jobs/job_1/retry`)
    expect(captured.data).toEqual({ confirm_billing_risk: true })
    const headers = captured.headers as Record<string, string> | undefined
    expect(headers?.['X-Research-Contract']).toBe('v1')
    expect(headers?.['Idempotency-Key']).toBe('ui-key-2')
  })

  it('coverage 端点均未使用 /api 前缀（REQ-DEP-02）', async () => {
    installCoverageAcceptedAdapter()
    await researchApi.createCoverageChat(
      P, { query: 'q', source_ids: ['s'], note_ids: [], model_id: 'm', synthesis_scope: 'all_selected' }, 'k',
    )
    await researchApi.getCoverageReport(P, 'job_1')
    await researchApi.retryCoverageJob(P, 'job_1', 'k2')
    for (const call of calls) {
      expect(call.url.startsWith('/api/')).toBe(false)
      expect(call.url.startsWith('/v1/research/')).toBe(true)
    }
  })
})

// ── #358：结构化错误解析（detail.code/detail.message，替代通用 Axios 503） ──

describe('researchApiErrorDetail（#358）', () => {
  it('FastAPI HTTPException detail 对象 → code + message', () => {
    const error = Object.assign(new Error('Request failed with status code 503'), {
      response: {
        data: {
          detail: {
            code: 'coverage_not_enabled',
            message: 'research coverage is not enabled; relevant synthesis remains available',
          },
        },
      },
    })
    expect(researchApi.researchApiErrorDetail(error)).toEqual({
      code: 'coverage_not_enabled',
      message: 'research coverage is not enabled; relevant synthesis remains available',
    })
  })

  it('纯字符串 detail → message（兼容旧后端）', () => {
    const error = Object.assign(new Error('Request failed with status code 422'), {
      response: { data: { detail: 'synthesis_scope must be relevant or all_selected' } },
    })
    expect(researchApi.researchApiErrorDetail(error)).toEqual({
      code: null,
      message: 'synthesis_scope must be relevant or all_selected',
    })
  })

  it('非 axios 错误（无 response）→ 双 null（调用方兜底 error.message）', () => {
    expect(researchApi.researchApiErrorDetail(new Error('network down'))).toEqual({
      code: null,
      message: null,
    })
  })

  it('detail 缺失/数组（FastAPI 校验错误）/类型非法 → 双 null（fail-closed 不误读）', () => {
    expect(researchApi.researchApiErrorDetail({ response: { data: {} } })).toEqual({
      code: null,
      message: null,
    })
    expect(
      researchApi.researchApiErrorDetail({
        response: { data: { detail: [{ msg: 'field required' }] } },
      }),
    ).toEqual({ code: null, message: null })
    expect(researchApi.researchApiErrorDetail(null)).toEqual({ code: null, message: null })
  })

  it('detail 对象只有 code 或只有 message → 保留可解析项', () => {
    expect(
      researchApi.researchApiErrorDetail({
        response: { data: { detail: { code: 'some_code' } } },
      }),
    ).toEqual({ code: 'some_code', message: null })
    expect(
      researchApi.researchApiErrorDetail({
        response: { data: { detail: { message: 'some message' } } },
      }),
    ).toEqual({ code: null, message: 'some message' })
  })
})

// ── #358：能力归一（fail-closed） ──

describe('coverageAllSelectedFrom（#358）', () => {
  it('严格 true → 允许', () => {
    expect(coverageAllSelectedFrom({ coverage_all_selected: true })).toBe(true)
  })
  it('false / 缺失 / 非法类型 → false（fail-closed）', () => {
    expect(coverageAllSelectedFrom({ coverage_all_selected: false })).toBe(false)
    expect(coverageAllSelectedFrom(undefined)).toBe(false)
    expect(coverageAllSelectedFrom({})).toBe(false)
    expect(coverageAllSelectedFrom({ coverage_all_selected: 'yes' })).toBe(false)
    expect(coverageAllSelectedFrom({ coverage_all_selected: 1 })).toBe(false)
    expect(coverageAllSelectedFrom({ coverage_all_selected: null })).toBe(false)
  })
})

// ── #813：shared 模式本地模型能力（后端单源；缺失/畸形 → null） ──

/** 后端逐字文案（RDLens #820 冻结常量；测试内写死字面量，不 import 常量）。 */
const SHARED_GPU_MESSAGE =
  '当前 GPU 正与其他任务共用，可用显存不足以支撑 Research 使用本地模型，请改用外部 AI 模型。'

describe('localModelCapabilityFrom（#813）', () => {
  it('shared：三键原样解析（available=false / reason / message 逐字）', () => {
    expect(
      localModelCapabilityFrom({
        local_model: { available: false, reason: 'shared_gpu', message: SHARED_GPU_MESSAGE },
      }),
    ).toEqual({ available: false, reason: 'shared_gpu', message: SHARED_GPU_MESSAGE })
  })

  it('exclusive：available=true 且 reason/message 为 null（三键恒在）', () => {
    expect(
      localModelCapabilityFrom({
        local_model: { available: true, reason: null, message: null },
      }),
    ).toEqual({ available: true, reason: null, message: null })
  })

  it('旧后端（无 capabilities / 无 local_model）→ null（保持既有行为，不臆造状态）', () => {
    expect(localModelCapabilityFrom(undefined)).toBeNull()
    expect(localModelCapabilityFrom({})).toBeNull()
    expect(localModelCapabilityFrom({ coverage_all_selected: true })).toBeNull()
    expect(localModelCapabilityFrom({ local_model: null })).toBeNull()
  })

  it('缺失 reason/message 键按 null 归一（加性容错）；其它加性键不影响', () => {
    expect(
      localModelCapabilityFrom({
        local_model: { available: false },
        search_history: true,
      }),
    ).toEqual({ available: false, reason: null, message: null })
  })

  it('畸形（非对象 / available 非 boolean / reason 或 message 类型非法）→ null', () => {
    expect(localModelCapabilityFrom({ local_model: 'shared' })).toBeNull()
    expect(localModelCapabilityFrom({ local_model: [] })).toBeNull()
    expect(localModelCapabilityFrom({ local_model: { available: 'false' } })).toBeNull()
    expect(
      localModelCapabilityFrom({ local_model: { available: false, reason: 1 } }),
    ).toBeNull()
    expect(
      localModelCapabilityFrom({ local_model: { available: false, message: {} } }),
    ).toBeNull()
  })
})

// ── Issue #1011 F12（计划 §2.8）：来源媒体 blob 读路径 ──
//
// 页图/原文件都经既有 apiClient（自动 Bearer = Research Token）以
// `responseType: 'blob'` 获取；URL 只用 researchPath + encodeURIComponent，
// token 不得出现在 URL/查询串；document_id/document_version 成对作为查询
// 参数；错误（410 envelope / 404 纯 detail / 503 envelope / 网络）归一化为
// 可分类的 ResearchMediaError（§2.10 矩阵的唯一输入）。

describe('source media（F12：blob 请求 / URL / 参数 / 错误透传）', () => {
  interface MediaCaptured {
    url: string
    params?: Record<string, unknown>
    responseType?: unknown
    headers?: Record<string, string>
  }

  const mediaCalls: MediaCaptured[] = []
  const DOC_REF = { documentId: 'doc_1', documentVersion: 'v3' }

  function installBlobAdapter(
    data: unknown,
    headers: Record<string, string> = {},
  ): void {
    apiClient.defaults.adapter = async (config) => {
      mediaCalls.push({
        url: String(config.url),
        params: config.params as Record<string, unknown> | undefined,
        responseType: config.responseType,
        headers: (config.headers ?? {}) as Record<string, string>,
      })
      return { data, status: 200, statusText: 'OK', headers, config }
    }
  }

  function rejectAdapter(status: number, data: unknown, headers: Record<string, string> = {}): void {
    apiClient.defaults.adapter = async (config) => {
      mediaCalls.push({
        url: String(config.url),
        params: config.params as Record<string, unknown> | undefined,
        responseType: config.responseType,
        headers: (config.headers ?? {}) as Record<string, string>,
      })
      const error = Object.assign(new Error(`Request failed with status code ${status}`), {
        isAxiosError: true,
        response: { status, data, headers, config },
      })
      throw error
    }
  }

  function envelopeBlob(code: string, message = 'x'): Blob {
    return new Blob([JSON.stringify({ detail: { code, message } })], {
      type: 'application/json',
    })
  }

  function plainDetailBlob(detail: string): Blob {
    return new Blob([JSON.stringify({ detail })], { type: 'application/json' })
  }

  beforeEach(() => {
    mediaCalls.length = 0
    installBlobAdapter(new Blob(['jpeg-bytes'], { type: 'image/jpeg' }))
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('getSourcePageImage → GET .../sources/{id}/pages/{idx}/image，blob + 成对版本参数', async () => {
    const blob = await researchApi.getSourcePageImage('proj_1', 'src_1', 3, DOC_REF)
    expect(blob).toBeInstanceOf(Blob)
    expect(mediaCalls).toHaveLength(1)
    const call = mediaCalls[0]
    expect(call.url).toBe('/v1/research/projects/proj_1/sources/src_1/pages/3/image')
    expect(call.params).toEqual({ document_id: 'doc_1', document_version: 'v3' })
    expect(call.responseType).toBe('blob')
    // Bearer 由 apiClient 注入（嵌入式 = 内存 Research Token）
    expect(call.headers?.Authorization).toBe('Bearer memory-token')
    // token 不出现在 URL/查询串（NORMATIVE 16）
    expect(call.url).not.toMatch(/token|bearer|authorization/i)
    expect(JSON.stringify(call.params)).not.toMatch(/token|bearer/i)
  })

  it('getSourcePageImage → source_id 用 encodeURIComponent，page_idx 0-based 原样传递', async () => {
    await researchApi.getSourcePageImage('proj_1', 'src/1', 0, DOC_REF)
    expect(mediaCalls[0].url).toBe('/v1/research/projects/proj_1/sources/src%2F1/pages/0/image')
  })

  it('getSourceFile → GET .../sources/{id}/file，blob + 成对版本参数', async () => {
    installBlobAdapter(new Blob(['pptx-bytes']), {
      'content-disposition': 'attachment; filename="B01 slides.pptx"',
    })
    const result = await researchApi.getSourceFile('proj_1', 'src_1', DOC_REF)
    expect(result.blob).toBeInstanceOf(Blob)
    expect(result.filename).toBe('B01 slides.pptx')
    expect(mediaCalls[0].url).toBe('/v1/research/projects/proj_1/sources/src_1/file')
    expect(mediaCalls[0].params).toEqual({
      document_id: 'doc_1',
      document_version: 'v3',
    })
    expect(mediaCalls[0].responseType).toBe('blob')
    expect(mediaCalls[0].headers?.Authorization).toBe('Bearer memory-token')
    expect(mediaCalls[0].url).not.toMatch(/token|bearer/i)
  })

  it('getSourceFile → 文件名优先 RFC 5987 filename*（UTF-8），回落 ASCII filename', async () => {
    installBlobAdapter(new Blob(['x']), {
      'content-disposition':
        "attachment; filename=\"fallback.pdf\"; filename*=UTF-8''B05%20paper.pdf",
    })
    expect((await researchApi.getSourceFile('proj_1', 'src_1', DOC_REF)).filename).toBe(
      'B05 paper.pdf',
    )

    installBlobAdapter(new Blob(['x']), {
      'content-disposition': 'attachment; filename="plain.xlsx"',
    })
    expect((await researchApi.getSourceFile('proj_1', 'src_1', DOC_REF)).filename).toBe(
      'plain.xlsx',
    )

    installBlobAdapter(new Blob(['x']))
    expect((await researchApi.getSourceFile('proj_1', 'src_1', DOC_REF)).filename).toBeNull()
  })

  it('410 envelope source_access_restricted → ResearchMediaError(status 410, code)', async () => {
    rejectAdapter(410, envelopeBlob('source_access_restricted', 'revoked'))
    await expect(
      researchApi.getSourcePageImage('proj_1', 'src_1', 3, DOC_REF),
    ).rejects.toMatchObject({
      name: 'ResearchMediaError',
      status: 410,
      code: 'source_access_restricted',
      detail: null,
    })
    // 只有 envelope 码表示撤权；调用方据 code 分类，不得据 status 单独判定
    expect(researchApi.isResearchMediaError).toBeTypeOf('function')
  })

  it('404 纯 detail（unsupported / 位置不可用）→ code=null + detail 逐字保留', async () => {
    rejectAdapter(404, plainDetailBlob('Source file is not available'))
    await expect(
      researchApi.getSourceFile('proj_1', 'src_1', DOC_REF),
    ).rejects.toMatchObject({
      name: 'ResearchMediaError',
      status: 404,
      code: null,
      detail: 'Source file is not available',
    })

    rejectAdapter(
      404,
      plainDetailBlob('Preview not supported for xlsx; open source file directly'),
    )
    await expect(
      researchApi.getSourcePageImage('proj_1', 'src_1', 0, DOC_REF),
    ).rejects.toMatchObject({
      status: 404,
      code: null,
      detail: 'Preview not supported for xlsx; open source file directly',
    })
  })

  it('503 envelope session_store_unavailable → status 503 + code（可重试语义由调用方判定）', async () => {
    rejectAdapter(503, envelopeBlob('session_store_unavailable', 'store down'))
    await expect(
      researchApi.getSourcePageImage('proj_1', 'src_1', 3, DOC_REF),
    ).rejects.toMatchObject({
      status: 503,
      code: 'session_store_unavailable',
    })
  })

  it('网络错误（无 response）→ status/code/detail 全 null（§2.10 网络错误可重试）', async () => {
    apiClient.defaults.adapter = async (config) => {
      mediaCalls.push({
        url: String(config.url),
        params: config.params as Record<string, unknown> | undefined,
        responseType: config.responseType,
        headers: (config.headers ?? {}) as Record<string, string>,
      })
      throw new Error('Network Error')
    }
    const error = await researchApi
      .getSourcePageImage('proj_1', 'src_1', 3, DOC_REF)
      .then(() => null)
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      name: 'ResearchMediaError',
      status: null,
      code: null,
      detail: null,
    })
    expect(researchApi.isResearchMediaError(error)).toBe(true)
    expect(researchApi.isResearchMediaError(new Error('other'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// RDLens #1500 P10：note context 协商头（仅 session 提交/查回/兑换三处）
// ---------------------------------------------------------------------------

const NOTE_REF = `nch_${'d'.repeat(64)}`
const SESSION_REF = {
  domain: 'research',
  kind: 'global',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
} as const

function sessionStreamOptions(
  over: Record<string, unknown> = {},
): ResearchChatStreamOptions {
  return {
    protocol: 'research-session-v1',
    projectId: P,
    kind: 'global',
    sessionRef: SESSION_REF,
    request: { query: 'q1', model_id: 'model-1' },
    editorRevision: 3,
    draftToken: 'draft_1',
    editorIntentHash: 'a'.repeat(64),
    idempotencyKey: `s1_${'b'.repeat(64)}`,
    onEvent: () => {},
    ...over,
  } as unknown as ResearchChatStreamOptions
}

function stubSseFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () =>
    new Response('', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function fetchHeaders(mock: ReturnType<typeof vi.fn>): Record<string, string> {
  const init = mock.mock.calls[0][1] as RequestInit
  return (init.headers ?? {}) as Record<string, string>
}

describe('#1500 P10 协商头挂载点（C-03 P10）', () => {
  afterEach(() => {
    researchApi.__setNoteContextNegotiationEnabledForTest(true)
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('session 提交 POST 同时携带 session 契约头与 note context 头（逐字值）', () => {
    const fetchMock = stubSseFetch()
    const abort = researchApi.openResearchChatStream(sessionStreamOptions())
    abort('terminal_reached')
    const headers = fetchHeaders(fetchMock)
    expect(headers['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(headers['X-Research-Note-Context']).toBe('note-context-v1')
  })

  it('列表/创建会话不挂 note context 头（旧端点零变化）', async () => {
    researchApi.__setNoteContextNegotiationEnabledForTest(true)
    installAdapter()
    const listed = await capture(() =>
      researchApi.listChatSessions(P, { kind: 'global' }),
    )
    expect(listed.headers?.['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(listed.headers?.['X-Research-Note-Context']).toBeUndefined()
    const created = await capture(() =>
      researchApi.createChatSession(P, { kind: 'global', sessionId: 'sess_1' }),
    )
    expect(created.headers?.['X-Research-Note-Context']).toBeUndefined()
  })

  it('legacy v1 提交不挂 note context 头', () => {
    const fetchMock = stubSseFetch()
    const abort = researchApi.openResearchChatStream({
      projectId: P,
      path: '/chat',
      request: { query: 'q1', model_id: 'm-test' },
      onEvent: () => {},
    })
    abort('terminal_reached')
    const headers = fetchHeaders(fetchMock)
    expect(headers['X-Research-Contract']).toBe('v1')
    expect(headers['X-Research-Note-Context']).toBeUndefined()
  })

  it('模块开关关闭：提交/查回/兑换三处都不发 note context 头', async () => {
    const fetchMock = stubSseFetch()
    researchApi.__setNoteContextNegotiationEnabledForTest(false)
    const abort = researchApi.openResearchChatStream(sessionStreamOptions())
    abort('terminal_reached')
    expect(fetchHeaders(fetchMock)['X-Research-Note-Context']).toBeUndefined()

    installAdapter()
    const submission = await capture(() =>
      researchApi.getChatSubmission(P, { kind: 'global' }, 'sess_1', 'draft_1'),
    )
    expect(submission.headers?.['X-Research-Session-Contract']).toBe(
      'research-session-v1',
    )
    expect(submission.headers?.['X-Research-Note-Context']).toBeUndefined()

    const exchanged = await capture(() =>
      researchApi.exchangeNoteContext(P, {
        noteContextRef: NOTE_REF,
        synthesisScope: 'relevant',
        sessionId: 'sess_1',
        draftToken: 'draft_1',
        executionEpoch: 12,
        modelId: 'model-frozen',
        kind: 'global',
      }),
    )
    expect(exchanged.headers?.['X-Research-Note-Context']).toBeUndefined()
  })
})

describe('#1502 P6 执行事实协商头挂载点', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('session 提交 POST 携带 X-Research-Context-Execution: context-execution-v1', () => {
    const fetchMock = stubSseFetch()
    const abort = researchApi.openResearchChatStream(sessionStreamOptions())
    abort('terminal_reached')
    const headers = fetchHeaders(fetchMock)
    expect(headers['X-Research-Context-Execution']).toBe('context-execution-v1')
    // 不挤掉既有会话契约头（只增不减）
    expect(headers['X-Research-Session-Contract']).toBe('research-session-v1')
  })

  it('legacy 提交不挂执行事实协商头（旧端点零变化）', () => {
    const fetchMock = stubSseFetch()
    const abort = researchApi.openResearchChatStream({
      projectId: P,
      path: '/chat',
      request: { query: 'q1', model_id: 'm-test' },
      onEvent: () => {},
    })
    abort('terminal_reached')
    expect(fetchHeaders(fetchMock)['X-Research-Context-Execution']).toBeUndefined()
  })

  it('getChatSubmission 查回携带执行事实协商头（刷新沿用协商）', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.getChatSubmission(P, { kind: 'global' }, 'sess_1', 'draft_1'),
    )
    expect(captured.headers?.['X-Research-Context-Execution']).toBe('context-execution-v1')
    expect(captured.headers?.['X-Research-Session-Contract']).toBe('research-session-v1')
  })

  // 第四轮审查（Med）：Job 详情读面未挂执行头 → 后端不投影执行事实，
  // Job 卡恒「未记录」。Job 不是会话读面，只挂执行头，不挂 session 头。
  it('getJob 详情 GET 携带执行事实协商头，但不携带 session 契约头', async () => {
    installAdapter()
    const captured = await capture(() => researchApi.getJob(P, 'job_1'))
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/jobs/job_1`)
    expect(captured.headers?.['X-Research-Context-Execution']).toBe('context-execution-v1')
    expect(captured.headers?.['X-Research-Session-Contract']).toBeUndefined()
  })

  it('exchangeNoteContext 提交携带执行事实协商头', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.exchangeNoteContext(P, {
        noteContextRef: NOTE_REF,
        synthesisScope: 'relevant',
        sessionId: 'sess_1',
        draftToken: 'draft_1',
        executionEpoch: 12,
        modelId: 'model-frozen',
        kind: 'global',
      }),
    )
    expect(captured.headers?.['X-Research-Context-Execution']).toBe('context-execution-v1')
    expect(captured.headers?.['X-Research-Session-Contract']).toBe('research-session-v1')
  })

  // 第四轮审查（High）：详情读面此前只挂 session 头——服务端因此不下发
  // `context_execution`，刷新回填的 user 徽标恒「未知（未记录）」。
  it('getResearchChatSession 详情 GET 同时携带 session + 执行事实协商头', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.getResearchChatSession(P, 'sess_1', {
        order: 'desc',
        limit: 50,
        sessionContract: true,
      }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/chat/sessions/sess_1`)
    expect(captured.headers?.['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(captured.headers?.['X-Research-Context-Execution']).toBe('context-execution-v1')
  })

  it('getSourceChatSession 详情 GET 同时携带 session + 执行事实协商头', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.getSourceChatSession(P, 'src_1', 'sess_1', {
        order: 'desc',
        limit: 50,
        sessionContract: true,
      }),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(`/v1/research/projects/${P}/sources/src_1/chat/sessions/sess_1`)
    expect(captured.headers?.['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(captured.headers?.['X-Research-Context-Execution']).toBe('context-execution-v1')
  })

  it('详情 GET 未声明 sessionContract（legacy）时不挂任何协商头（只增不减）', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.getResearchChatSession(P, 'sess_1', { order: 'desc', limit: 50 }),
    )
    expect(captured.headers?.['X-Research-Session-Contract']).toBeUndefined()
    expect(captured.headers?.['X-Research-Context-Execution']).toBeUndefined()
  })
})

describe('#1500 P10 查回/兑换传输', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('getChatSubmission 携带 session + note context 头并返回原始 JSON', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.getChatSubmission(P, { kind: 'global' }, 'sess_1', 'draft_1'),
    )
    expect(captured.method).toBe('GET')
    expect(captured.url).toBe(
      `/v1/research/projects/${P}/chat/sessions/sess_1/submissions/draft_1`,
    )
    expect(captured.headers?.['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(captured.headers?.['X-Research-Note-Context']).toBe('note-context-v1')
  })

  it('exchangeNoteContext：POST 固定路由、8 键 body、两枚契约头', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.exchangeNoteContext(P, {
        noteContextRef: NOTE_REF,
        synthesisScope: 'all_selected',
        sessionId: 'sess_1',
        draftToken: 'draft_1',
        executionEpoch: 12,
        modelId: 'model-frozen',
        kind: 'source',
        sourceId: 'src_1',
      }),
    )
    expect(captured.method).toBe('POST')
    expect(captured.url).toBe(`/v1/research/projects/${P}/note-context/exchange`)
    expect(captured.data).toEqual({
      note_context_ref: NOTE_REF,
      synthesis_scope: 'all_selected',
      session_id: 'sess_1',
      draft_token: 'draft_1',
      execution_epoch: 12,
      model_id: 'model-frozen',
      kind: 'source',
      source_id: 'src_1',
    })
    expect(captured.headers?.['X-Research-Session-Contract']).toBe(
      'research-session-v1',
    )
    expect(captured.headers?.['X-Research-Note-Context']).toBe('note-context-v1')
  })

  it('exchangeNoteContext global 不发送 source_id（后端拒绝多余键）', async () => {
    installAdapter()
    const captured = await capture(() =>
      researchApi.exchangeNoteContext(P, {
        noteContextRef: NOTE_REF,
        synthesisScope: 'relevant',
        sessionId: 'sess_1',
        draftToken: 'draft_1',
        executionEpoch: 12,
        modelId: 'model-frozen',
        kind: 'global',
        sourceId: 'src_1',
      }),
    )
    expect(captured.data).not.toHaveProperty('source_id')
    expect(captured.data).toMatchObject({ kind: 'global' })
  })
})
