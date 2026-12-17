import { describe, expect, it } from 'vitest'

import type { ContextExecution } from './execution-state'
import { isRedactedOrUnknownUsage } from './usage-display'

function execution(currentUsage: ContextExecution['current']['usage']): ContextExecution {
  const leg = {
    send: 'sent',
    reason: 'sent',
    modelCalls: 1,
    usage: currentUsage,
    stageKey: null,
  } as const
  return { contract: 'context-execution-v1', current: leg, task: { ...leg, modelCalls: null } }
}

describe('isRedactedOrUnknownUsage（G5-D B4）', () => {
  it('正数 usage 正常显示（含 zero input 但非零 output 的边界）', () => {
    expect(
      isRedactedOrUnknownUsage({ usage: { input_tokens: 1200, thinking_tokens: 400, output_tokens: 300 } }),
    ).toBe(false)
    expect(isRedactedOrUnknownUsage({ usage: { input_tokens: 0, output_tokens: 5 } })).toBe(false)
    expect(
      isRedactedOrUnknownUsage({ usage: { input_tokens: 1, output_tokens: 1 }, contextExecution: execution({ inputTokens: 1, outputTokens: 1, estimated: false }) }),
    ).toBe(false)
  })

  it('零哨兵 0 in / 0 out 视为受限/未知，不显示为真实 0', () => {
    expect(isRedactedOrUnknownUsage({ usage: { input_tokens: 0, output_tokens: 0 } })).toBe(true)
    expect(
      isRedactedOrUnknownUsage({ usage: { input_tokens: 0, thinking_tokens: 0, output_tokens: 0 } }),
    ).toBe(true)
  })

  it('restricted 可见性或 content_restricted 降级强制未知（即使 usage 看似非零）', () => {
    expect(
      isRedactedOrUnknownUsage({
        usage: { input_tokens: 99, output_tokens: 88 },
        recordVisibility: 'restricted',
      }),
    ).toBe(true)
    expect(
      isRedactedOrUnknownUsage({
        usage: { input_tokens: 99, output_tokens: 88 },
        degradationReasons: ['content_restricted'],
      }),
    ).toBe(true)
  })

  it('协商 context_execution 且 current.usage 为 null 时未知', () => {
    expect(
      isRedactedOrUnknownUsage({
        usage: { input_tokens: 10, output_tokens: 5 },
        contextExecution: execution(null),
      }),
    ).toBe(true)
  })

  it('usage 缺失按未知处理', () => {
    expect(isRedactedOrUnknownUsage({ usage: null })).toBe(true)
    expect(isRedactedOrUnknownUsage({ usage: undefined })).toBe(true)
  })
})
