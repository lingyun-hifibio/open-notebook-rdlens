/**
 * #1502 P6：状态机对执行事实的承接/透传单测。
 *
 * 证据类型：`simulated`（纯 reducer）。
 * 覆盖：SSE 写入 → 后续事件透传 → 终态/失败/查回仍保留（只增不减）。
 */

import { describe, expect, it } from 'vitest'
import {
  createConversationState,
  createTurnIdentity,
  reduceConversation,
  type ConversationState,
  type ConversationSubmissionView,
  type ConversationTurn,
} from './conversation-machine'
import { sessionKey, type ResearchSessionRef } from './session-contract'
import type { ResearchSseEvent } from './types'
import { parseContextExecution, type ContextExecution } from './execution-state'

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
const TURN = 'turn-1'

function identity() {
  return createTurnIdentity({
    authGeneration: 1,
    sessionKey: SESSION_KEY,
    turnId: TURN,
    draftToken: TOKEN,
    idempotencyKey: KEY,
    requestedRevision: 3,
    editorIntentHash: HASH,
  })
}

function sse(
  event_id: number,
  type: ResearchSseEvent['type'],
  extra: Record<string, unknown> = {},
): ResearchSseEvent {
  return { event_id, type, ...extra } as ResearchSseEvent
}

function execution(): ContextExecution {
  return parseContextExecution(executionWire()) as ContextExecution
}

function executionWire(): Record<string, unknown> {
  return {
    contract: 'context-execution-v1',
    current: {
      send: 'not_sent',
      reason: 'pre_send_blocked',
      model_calls: 0,
      usage: null,
      stage_key: 'stage_1',
    },
    task: {
      send: 'sent',
      reason: 'completed',
      model_calls: 4,
      usage: { input_tokens: 40, output_tokens: 20 },
    },
  }
}

function submitting(): ConversationState {
  const initial = createConversationState({ sessionKey: SESSION_KEY, authGeneration: 1 })
  const prepared = reduceConversation(initial, {
    type: 'prepare',
    identity: identity(),
    operationId: 'op-1',
    query: 'q1',
  }).state
  return reduceConversation(prepared, { type: 'prepare_succeeded', turnId: TURN }).state
}

function turnOf(state: ConversationState): ConversationTurn {
  if (state.turn === null) throw new Error('no turn')
  return state.turn
}

function view(over: Partial<ConversationSubmissionView> = {}): ConversationSubmissionView {
  return {
    ref: REF,
    token: TOKEN,
    idempotencyKey: KEY,
    acceptance: 'not_observed',
    generationId: null,
    generationState: null,
    acceptedEditorRevision: null,
    editorIntentHash: null,
    submittedDraftText: null,
    ...over,
  }
}

describe('conversation-machine：执行事实只增不减', () => {
  it('SSE 事件写入 contextExecution；后续无该键事件不清空', () => {
    const withUsage = reduceConversation(submitting(), {
      type: 'sse',
      turnId: TURN,
      attempt: 1,
      event: sse(1, 'usage', { context_execution: execution() }),
    }).state
    expect(turnOf(withUsage).contextExecution?.current.send).toBe('not_sent')
    expect(turnOf(withUsage).contextExecution?.task.modelCalls).toBe(4)

    const nextAnswer = reduceConversation(withUsage, {
      type: 'sse',
      turnId: TURN,
      attempt: 1,
      event: sse(2, 'answer', { delta: 'hi' }),
    }).state
    expect(turnOf(nextAnswer).contextExecution).toEqual(turnOf(withUsage).contextExecution)
  })

  it('done 未受理 → lookup_pending 仍保留执行事实', () => {
    const streaming = reduceConversation(submitting(), {
      type: 'sse',
      turnId: TURN,
      attempt: 1,
      event: sse(1, 'usage', { context_execution: execution() }),
    }).state
    const lookup = reduceConversation(streaming, {
      type: 'sse',
      turnId: TURN,
      attempt: 1,
      event: sse(2, 'done', { completion_status: 'success' }),
    }).state
    expect(turnOf(lookup).state).toBe('lookup_pending')
    expect(turnOf(lookup).contextExecution?.current.reason).toBe('pre_send_blocked')
  })

  it('http_failure/网络失败不清空已收到的执行事实', () => {
    const failed = reduceConversation(submitting(), {
      type: 'sse',
      turnId: TURN,
      attempt: 1,
      event: sse(1, 'usage', { context_execution: execution() }),
    }).state
    const errored = reduceConversation(failed, {
      type: 'http_failure',
      turnId: TURN,
      attempt: 1,
      status: 502,
      code: 'internal',
      acceptance: null,
    }).state
    expect(turnOf(errored).contextExecution?.current.send).toBe('not_sent')
  })

  it('查回（not_observed）携带的执行事实覆盖缺省值并保留', () => {
    const lookup = reduceConversation(submitting(), {
      type: 'sse',
      turnId: TURN,
      attempt: 1,
      event: sse(1, 'done', { completion_status: 'success' }),
    }).state
    const resolved = reduceConversation(lookup, {
      type: 'lookup_result',
      turnId: TURN,
      view: view({
        contextExecution: {
          contract: 'context-execution-v1',
          current: {
            send: 'not_sent',
            reason: 'pre_accept_blocked',
            modelCalls: 0,
            usage: null,
            stageKey: null,
          },
          task: {
            send: 'unknown',
            reason: 'unrecorded',
            modelCalls: null,
            usage: null,
            stageKey: null,
          },
        },
      }),
    }).state
    expect(turnOf(resolved).state).toBe('not_observed')
    expect(turnOf(resolved).contextExecution?.current.reason).toBe('pre_accept_blocked')
  })
})
