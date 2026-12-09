/**
 * #1482 PR4：绑定会话解析/存储纯函数测试。
 */

import { beforeEach, describe, expect, it } from 'vitest'

import {
  clearAllNodeSessions,
  isFirstTurnKey,
  isMindMapSessionId,
  MIND_MAP_NODE_SESSION_STORAGE_KEY,
  newFirstTurnKey,
  newNodeSessionId,
  nodeSessionStorageKey,
  parseMindMapNodeCreateResponse,
  readNodeSession,
  saveNodeSession,
} from './mind-map-node-session'

const SESSION_ID = 'sess_12345678-1234-4234-8234-123456789012'
const KEY = '12345678-1234-4234-8234-123456789012'

function createResponse(overrides: Record<string, unknown> = {}) {
  return {
    session_ref: {
      domain: 'research',
      kind: 'global',
      project_id: 'proj_1',
      session_id: SESSION_ID,
      source_id: null,
    },
    editor_revision: 0,
    editor_state: { schema_version: 'editor-v1', version: 0 },
    state_warnings: [],
    created: true,
    editor_intent_hash: 'hash-1',
    mind_map_job_id: 'mmjob_1',
    mind_map_node_id: 'node_1',
    mind_map_artifact_id: 'artifact_1',
    first_turn_state: 'not_started',
    first_turn_idempotency_key: null,
    ...overrides,
  }
}

describe('parseMindMapNodeCreateResponse', () => {
  it('parses the 11-key binding create response', () => {
    const result = parseMindMapNodeCreateResponse(createResponse(), {
      jobId: 'mmjob_1',
      nodeId: 'node_1',
    })
    expect(result).toEqual({
      ok: true,
      value: {
        sessionId: SESSION_ID,
        editorRevision: 0,
        editorIntentHash: 'hash-1',
        binding: {
          mindMapJobId: 'mmjob_1',
          mindMapNodeId: 'node_1',
          mindMapArtifactId: 'artifact_1',
          firstTurnState: 'not_started',
          firstTurnIdempotencyKey: null,
        },
      },
    })
  })

  it('accepts a server-assigned first-turn key and accepted state', () => {
    const result = parseMindMapNodeCreateResponse(
      createResponse({ first_turn_state: 'accepted', first_turn_idempotency_key: KEY }),
      { jobId: 'mmjob_1', nodeId: 'node_1' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.binding.firstTurnState).toBe('accepted')
    expect(result.value.binding.firstTurnIdempotencyKey).toBe(KEY)
  })

  it.each([
    ['wrong job', { mind_map_job_id: 'mmjob_2' }, 'job_mismatch'],
    ['wrong node', { mind_map_node_id: 'node_2' }, 'node_mismatch'],
    ['mm_ session id', { session_ref: { session_id: 'mm_abc' } }, 'session_ref'],
    ['negative revision', { editor_revision: -1 }, 'editor_revision'],
    ['float revision', { editor_revision: 1.5 }, 'editor_revision'],
    ['bad key', { first_turn_idempotency_key: 'bad key!' }, 'first_turn_idempotency_key'],
    ['bad artifact', { mind_map_artifact_id: 7 }, 'mind_map_artifact_id'],
  ])('fails closed on %s', (_label, overrides, reason) => {
    const result = parseMindMapNodeCreateResponse(createResponse(overrides), {
      jobId: 'mmjob_1',
      nodeId: 'node_1',
    })
    expect(result).toEqual({ ok: false, reason })
  })

  it('rejects non-object payloads', () => {
    expect(parseMindMapNodeCreateResponse(null, { jobId: 'j', nodeId: 'n' })).toEqual({
      ok: false,
      reason: 'not_object',
    })
  })
})

describe('node session ids', () => {
  it('generates sess_ ids accepted by the contract', () => {
    const id = newNodeSessionId()
    expect(id.startsWith('sess_')).toBe(true)
    expect(id.startsWith('mm_')).toBe(false)
    expect(isMindMapSessionId(id)).toBe(true)
  })

  it('generates key-shaped first-turn/idempotency values', () => {
    expect(isFirstTurnKey(newFirstTurnKey())).toBe(true)
  })
})

describe('node session storage', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearAllNodeSessions()
  })

  it('round-trips per project/job/node and keeps first-turn key', () => {
    saveNodeSession('proj_1', 'mmjob_1', 'node_1', {
      sessionId: SESSION_ID,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
      firstTurnQuery: 'explain',
    })
    expect(readNodeSession('proj_1', 'mmjob_1', 'node_1')).toEqual({
      sessionId: SESSION_ID,
      firstTurnAttempted: true,
      firstTurnKey: KEY,
      firstTurnQuery: 'explain',
    })
    expect(readNodeSession('proj_1', 'mmjob_1', 'node_2')).toBeNull()
    expect(readNodeSession('proj_2', 'mmjob_1', 'node_1')).toBeNull()
  })

  it('encodes separators so job/node pairs cannot collide', () => {
    saveNodeSession('p', 'a/b', 'c', { sessionId: SESSION_ID })
    saveNodeSession('p', 'a', 'b/c', { sessionId: SESSION_ID })
    expect(nodeSessionStorageKey('p', 'a/b', 'c')).not.toBe(
      nodeSessionStorageKey('p', 'a', 'b/c'),
    )
    expect(readNodeSession('p', 'a/b', 'c')).not.toBeNull()
  })

  it('fails closed on malformed storage instead of throwing', () => {
    window.localStorage.setItem(MIND_MAP_NODE_SESSION_STORAGE_KEY, '{not json')
    expect(readNodeSession('p', 'j', 'n')).toBeNull()
    clearAllNodeSessions()
    saveNodeSession('p', 'j', 'n', { sessionId: 'mm_legacy' })
    expect(readNodeSession('p', 'j', 'n')).toBeNull()
  })
})
