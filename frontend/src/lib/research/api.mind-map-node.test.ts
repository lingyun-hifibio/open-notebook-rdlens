/**
 * #1482 PR4：绑定节点会话 API 契约（headers / body / GET 读面）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { apiClient } from '@/lib/api/client'
import * as researchApi from './api'

vi.mock('@/lib/embedded/config', () => ({
  isEmbeddedMode: vi.fn(() => true),
  getEmbeddedGatewayUrl: vi.fn(() => 'https://gateway.example.com'),
}))

vi.mock('@/lib/embedded/token-store', () => ({
  getResearchToken: vi.fn(() => 'memory-token'),
}))

const P = 'proj_1'
const SESSION = 'sess_12345678-1234-4234-8234-123456789012'
const KEY = '12345678-1234-4234-8234-123456789012'

interface Call {
  url: string
  method: string
  params?: Record<string, unknown>
  data?: unknown
  headers: Record<string, string>
}

const calls: Call[] = []

function installAdapter() {
  apiClient.defaults.adapter = async (config) => {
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

const createBinding = () =>
  researchApi.createChatSession(P, {
    kind: 'global',
    sessionId: SESSION,
    mindMap: { jobId: 'mmjob_1', nodeId: 'node_1' },
  })

describe('#1482 节点绑定会话 API', () => {
  beforeEach(() => {
    calls.length = 0
    installAdapter()
  })

  it('create 携带成对绑定 body 与两个契约头', async () => {
    await createBinding()
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(`/v1/research/projects/${P}/chat/sessions`)
    expect(calls[0].data).toEqual({
      session_id: SESSION,
      mind_map_job_id: 'mmjob_1',
      mind_map_node_id: 'node_1',
    })
    expect(calls[0].headers['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(calls[0].headers['X-Research-Mind-Map']).toBe('v1')
  })

  it('非绑定 create 形状保持不变（无绑定键/无导图头）', async () => {
    await researchApi.createChatSession(P, { kind: 'global', sessionId: 'sess_1' })
    expect(calls[0].data).toEqual({ session_id: 'sess_1' })
    expect(calls[0].headers['X-Research-Mind-Map']).toBeUndefined()
  })

  it('绑定历史 GET 携带导图头并保留分页参数', async () => {
    await researchApi.getResearchChatSession(P, SESSION, {
      sessionContract: true,
      mindMap: true,
      order: 'desc',
      limit: 50,
    })
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toBe(`/v1/research/projects/${P}/chat/sessions/${SESSION}`)
    expect(calls[0].params).toEqual({ order: 'desc', limit: 50 })
    expect(calls[0].headers['X-Research-Session-Contract']).toBe('research-session-v1')
    expect(calls[0].headers['X-Research-Mind-Map']).toBe('v1')
  })

  it('普通历史 GET 不携带导图头（旧读面零变化）', async () => {
    await researchApi.getResearchChatSession(P, SESSION, { sessionContract: true })
    expect(calls[0].headers['X-Research-Mind-Map']).toBeUndefined()
  })

  it('节点提交 SSE 携带导图头，首轮 key 原样进入 body', () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => {
        void _url
        void _init
        return new Response('', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    )
    vi.stubGlobal('fetch', fetchMock)
    const cancel = researchApi.openResearchChatStream({
      protocol: 'research-session-v1',
      projectId: P,
      kind: 'global',
      sessionRef: {
        domain: 'research',
        kind: 'global',
        projectId: P,
        sessionId: SESSION,
        sourceId: null,
      },
      request: {
        query: 'explain',
        model_id: 'model-1',
        source_scope: { mode: 'selected', source_ids: [], single_source_id: null },
        first_turn_idempotency_key: KEY,
      },
      editorRevision: 0,
      draftToken: 'draft_1',
      editorIntentHash: 'a'.repeat(64),
      idempotencyKey: `s1_${'b'.repeat(64)}`,
      mindMap: true,
      onEvent: () => {},
    })
    cancel('terminal_reached')
    const init = fetchMock.mock.calls[0][1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['X-Research-Mind-Map']).toBe('v1')
    expect(JSON.parse(String(init.body))).toMatchObject({
      session_id: SESSION,
      query: 'explain',
      first_turn_idempotency_key: KEY,
      context_level: 'focused',
      source_scope: { mode: 'selected', source_ids: [] },
    })
    vi.unstubAllGlobals()
  })

  it('后续轮不携带首轮 key 时 body 无该字段', () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => {
        void _url
        void _init
        return new Response('', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    )
    vi.stubGlobal('fetch', fetchMock)
    const cancel = researchApi.openResearchChatStream({
      protocol: 'research-session-v1',
      projectId: P,
      kind: 'global',
      sessionRef: {
        domain: 'research',
        kind: 'global',
        projectId: P,
        sessionId: SESSION,
        sourceId: null,
      },
      request: {
        query: 'follow',
        model_id: 'model-1',
        source_scope: { mode: 'selected', source_ids: [], single_source_id: null },
      },
      editorRevision: 0,
      draftToken: 'draft_1',
      editorIntentHash: 'a'.repeat(64),
      idempotencyKey: `s1_${'b'.repeat(64)}`,
      mindMap: true,
      onEvent: () => {},
    })
    cancel('terminal_reached')
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(init.body))).not.toHaveProperty('first_turn_idempotency_key')
    vi.unstubAllGlobals()
  })
})
