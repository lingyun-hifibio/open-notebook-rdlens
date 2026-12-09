/**
 * #1482 PR2：思维导图 API 客户端（路径/幂等键/精确版本参数）。
 *
 * 替身位置 = axios adapter（沿 api.v1.test.ts 先例），断言真实序列化后的
 * header/body/query，避免只在 mock 函数层自证。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InternalAxiosRequestConfig } from 'axios'
import { apiClient } from '@/lib/api/client'
import {
  createMindMap,
  getMindMap,
  getMindMapSourceDocument,
  getMindMapSourcePageImage,
  listMindMaps,
} from './api'

vi.mock('@/lib/embedded/config', () => ({
  isEmbeddedMode: vi.fn(() => true),
  getEmbeddedGatewayUrl: vi.fn(() => 'https://gateway.example.com'),
}))
vi.mock('@/lib/embedded/token-store', () => ({
  getResearchToken: vi.fn(() => 'memory-token'),
}))

const P = 'proj_1'
const captured: Array<{
  url: string
  method: string
  data?: unknown
  params?: unknown
  headers: Record<string, unknown>
  responseType?: unknown
}> = []

function install(status: number, data: unknown): void {
  apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const raw = config.data
    captured.push({
      url: String(config.url),
      method: String(config.method ?? 'get').toUpperCase(),
      data: typeof raw === 'string' ? JSON.parse(raw) : raw,
      params: config.params,
      headers: (config.headers ?? {}) as Record<string, unknown>,
      responseType: config.responseType,
    })
    if (status >= 400) {
      throw Object.assign(new Error('failed'), {
        isAxiosError: true,
        code: 'ERR_BAD_REQUEST',
        response: { status, data, headers: {}, config },
      })
    }
    return {
      data,
      status,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      config,
    }
  }
}

beforeEach(() => {
  captured.length = 0
})

describe('mind-map API', () => {
  it('creates with Idempotency-Key and only contract body fields', async () => {
    install(202, {
      request_id: 'req',
      generation_id: 'gen',
      job_id: 'job_1',
      status: 'queued',
    })
    await createMindMap(
      P,
      {
        source_ids: ['src_1'],
        model_id: 'm1',
        response_language: 'zh',
        focus: '重点',
      },
      { idempotencyKey: 'idem-1' },
    )
    expect(captured[0]).toMatchObject({
      url: `/v1/research/projects/${P}/mind-maps/jobs`,
      method: 'POST',
      data: { source_ids: ['src_1'], model_id: 'm1', response_language: 'zh', focus: '重点' },
    })
    expect(captured[0].headers['Idempotency-Key']).toBe('idem-1')
    expect(captured[0].headers['X-Research-Contract']).toBe('v1')
  })

  it('lists with cursor/limit and reads a document by job id', async () => {
    install(200, { items: [], next_cursor: null })
    await listMindMaps(P, { cursor: 'c1', limit: 20 })
    expect(captured[0].url).toBe(`/v1/research/projects/${P}/mind-maps`)
    expect(captured[0].params).toEqual({ cursor: 'c1', limit: 20 })

    install(200, { job_id: 'job_1' })
    await getMindMap(P, 'job_1')
    expect(captured[1].url).toBe(`/v1/research/projects/${P}/mind-maps/job_1`)
  })

  it('reads an exact source version and page image from the job-scoped endpoint', async () => {
    install(200, {
      source_id: 'src_1',
      document_id: 'doc_1',
      document_version: 'v3',
    })
    await getMindMapSourceDocument(P, 'job_1', 'src_1', {
      documentId: 'doc_1',
      documentVersion: 'v3',
    })
    expect(captured[0].url).toBe(
      `/v1/research/projects/${P}/mind-maps/job_1/sources/src_1/document`,
    )
    expect(captured[0].params).toEqual({ doc_id: 'doc_1', doc_version: 'v3' })

    install(200, new Blob(['img'], { type: 'image/png' }))
    await getMindMapSourcePageImage(P, 'job_1', 'src_1', 4, {
      documentId: 'doc_1',
      documentVersion: 'v3',
    })
    expect(captured[1].url).toBe(
      `/v1/research/projects/${P}/mind-maps/job_1/sources/src_1/pages/4/image`,
    )
    expect(captured[1].params).toEqual({ doc_id: 'doc_1', doc_version: 'v3' })
    expect(captured[1].responseType).toBe('blob')
  })
})
