/**
 * #1502 P6：SSE 纯 reducer 对 `context_execution` 的承接单测。
 *
 * 证据类型：`simulated`（构造帧对象，不触网）。
 */

import { describe, expect, it } from 'vitest'
import { applySseEvent, createSseState } from './sse'
import type { ResearchSseEvent } from './types'
import { parseContextExecution, type ContextExecution } from './execution-state'

function event(over: Partial<ResearchSseEvent> & Pick<ResearchSseEvent, 'event_id' | 'type'>): ResearchSseEvent {
  return { ...over } as ResearchSseEvent
}

function executionWire(over: Record<string, unknown> = {}): Record<string, unknown> {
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
    ...over,
  }
}

describe('sse：context_execution 状态承接', () => {
  it('初始为 null（未知，不是未发送）', () => {
    expect(createSseState().contextExecution).toBeNull()
  })

  it('usage 事件的执行事实写入后由后续无该键事件透传', () => {
    const first = applySseEvent(createSseState(), event({
      event_id: 1,
      type: 'usage',
      context_execution: parseContextExecution(executionWire()) as ContextExecution,
    }))
    expect(first.contextExecution?.current.send).toBe('not_sent')
    expect(first.contextExecution?.current.modelCalls).toBe(0)
    const second = applySseEvent(first, event({ event_id: 2, type: 'answer', delta: 'x' }))
    expect(second.contextExecution).toEqual(first.contextExecution)
  })

  it('done 事件携带执行事实并保持', () => {
    const state = applySseEvent(createSseState(), event({
      event_id: 1,
      type: 'done',
      completion_status: 'success',
      context_execution: parseContextExecution(executionWire({
        current: { send: 'sent', reason: 'completed', model_calls: 1, usage: { input_tokens: 3, output_tokens: 2 } },
      })) as ContextExecution,
    }))
    expect(state.terminal).toBe('done')
    expect(state.contextExecution?.current.send).toBe('sent')
    expect(state.contextExecution?.current.usage).toEqual({
      inputTokens: 3,
      outputTokens: 2,
      estimated: false,
    })
  })

  it('无执行事实的事件不阻断其他字段，且不伪造 0 值', () => {
    const state = applySseEvent(createSseState(), event({
      event_id: 1,
      type: 'done',
      completion_status: 'success',
    }))
    expect(state.terminal).toBe('done')
    expect(state.contextExecution).toBeNull()
  })
})
