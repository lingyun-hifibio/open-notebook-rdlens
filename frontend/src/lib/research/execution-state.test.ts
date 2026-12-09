/**
 * #1502 P6：执行事实（context-execution-v1）解析器单测。
 *
 * 证据类型：`simulated`。全部为纯函数断言，覆盖 3×7 send/reason 矩阵与
 * 畸形输入的安全回退（缺失 ≠ 未发送、缺失 ≠ 0）。
 */

import { describe, expect, it } from 'vitest'
import {
  backfillUserTurnExecution,
  CONTEXT_EXECUTION_CONTRACT,
  parseContextExecution,
  resolveExecutionTaskView,
  resolveExecutionView,
  type TurnWithExecutionFacts,
} from './execution-state'

const SENDS = ['sent', 'not_sent', 'unknown'] as const
const REASONS = [
  'completed',
  'pre_accept_blocked',
  'pre_send_blocked',
  'provider_rejected',
  'output_budget_exhausted',
  'outcome_unknown',
  'unrecorded',
] as const

const SEND_LABEL: Record<(typeof SENDS)[number], string> = {
  sent: '已发送',
  not_sent: '未发送',
  unknown: '无法确认',
}

const REASON_LABEL: Record<(typeof REASONS)[number], string> = {
  completed: '本轮已完成',
  pre_accept_blocked: '受理前被阻止',
  pre_send_blocked: '发送前被阻止',
  provider_rejected: '供应商拒绝',
  output_budget_exhausted: '输出预算耗尽',
  outcome_unknown: '结果未知',
  unrecorded: '未记录',
}

function leg(send: string, reason: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    send,
    reason,
    model_calls: 2,
    usage: { input_tokens: 10, output_tokens: 5 },
    stage_key: 'stage_1',
    ...over,
  }
}

function wire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract: CONTEXT_EXECUTION_CONTRACT,
    current: leg('sent', 'completed'),
    task: {
      send: 'sent',
      reason: 'completed',
      model_calls: 7,
      usage: { input_tokens: 70, output_tokens: 30 },
    },
    ...over,
  }
}

describe('execution-state：3×7 矩阵', () => {
  for (const send of SENDS) {
    for (const reason of REASONS) {
      it(`send=${send} reason=${reason} → 标准短语与稳定键`, () => {
        const execution = parseContextExecution(wire({ current: leg(send, reason) }))
        expect(execution).not.toBeNull()
        const view = resolveExecutionView(execution)
        expect(view.send).toBe(send)
        expect(view.reason).toBe(reason)
        expect(view.sendLabel).toBe(SEND_LABEL[send])
        expect(view.reasonLabel).toBe(REASON_LABEL[reason])
        expect(view.sendLabelKey).toBe(`research.execution.send.${send}`)
        expect(view.reasonLabelKey).toBe(`research.execution.reason.${reason}`)
        expect(view.isKnownReason).toBe(true)
        expect(view.recorded).toBe(true)
        expect(view.modelCalls).toBe(2)
    expect(view.usage).toEqual({ inputTokens: 10, outputTokens: 5, estimated: false })
      })
    }
  }
})

describe('execution-state：后端权威 reason × send 合法组合', () => {
  // 后端语义（context-execution-v1）：completed/provider_rejected/
  // output_budget_exhausted 只可能出现在已发送轮；pre_* 阻断发生在发送前；
  // outcome_unknown 表示可能已发送但无法确认；unrecorded 是缺事实兜底。
  const LEGAL_SENDS: Record<(typeof REASONS)[number], readonly (typeof SENDS)[number][]> = {
    completed: ['sent'],
    pre_accept_blocked: ['not_sent'],
    pre_send_blocked: ['not_sent'],
    provider_rejected: ['sent'],
    output_budget_exhausted: ['sent'],
    outcome_unknown: ['sent', 'unknown'],
    unrecorded: ['sent', 'not_sent', 'unknown'],
  }

  it('每个真实码的合法 send 组合都原样呈现且判为已知', () => {
    for (const reason of REASONS) {
      for (const send of LEGAL_SENDS[reason]) {
        const view = resolveExecutionView(
          parseContextExecution(wire({ current: leg(send, reason) })),
        )
        expect(view.send).toBe(send)
        expect(view.reason).toBe(reason)
        expect(view.isKnownReason).toBe(true)
        expect(view.reasonLabelKey).toBe(`research.execution.reason.${reason}`)
      }
    }
  })

  it('解析器不按 reason 改写 send（异常组合原样保留，不伪造）', () => {
    const view = resolveExecutionView(
      parseContextExecution(wire({ current: leg('unknown', 'completed') })),
    )
    expect(view.send).toBe('unknown')
    expect(view.reason).toBe('completed')
  })
})

describe('execution-state：current 与 task 分开呈现', () => {
  it('task 保留整段会话的 model_calls/usage，不复用 current', () => {
    const execution = parseContextExecution(wire({
      current: leg('not_sent', 'pre_send_blocked', { model_calls: 0, usage: null }),
    }))
    const current = resolveExecutionView(execution)
    const task = resolveExecutionTaskView(execution)
    expect(current.send).toBe('not_sent')
    expect(current.modelCalls).toBe(0)
    expect(current.usage).toBeNull()
    expect(task.send).toBe('sent')
    expect(task.modelCalls).toBe(7)
    expect(task.usage).toEqual({ inputTokens: 70, outputTokens: 30, estimated: false })
  })

  it('task 缺 stage_key 时 stageKey 为 null（current 有值）', () => {
    const execution = parseContextExecution(wire())
    expect(resolveExecutionView(execution).stageKey).toBe('stage_1')
    expect(resolveExecutionTaskView(execution).stageKey).toBeNull()
  })
})

describe('execution-state：未知值回退', () => {
  it('已记录但未知的 reason 保留原文，文案为「未知（原文）」而不是未记录', () => {
    const execution = parseContextExecution(wire({ current: leg('sent', 'brand_new_reason') }))
    const view = resolveExecutionView(execution)
    expect(view.reason).toBe('brand_new_reason')
    expect(view.isKnownReason).toBe(false)
    expect(view.reasonLabel).toBe('未知')
    expect(view.reasonLabelKey).toBe('research.execution.reason.unknownValue')
  })

  it('reason 缺失/空白/非字符串 → unrecorded；超长截断到 128', () => {
    expect(resolveExecutionView(parseContextExecution(wire({
      current: leg('sent', ''),
    }))).reason).toBe('unrecorded')
    expect(resolveExecutionView(parseContextExecution(wire({
      current: { send: 'sent' },
    }))).reason).toBe('unrecorded')
    expect(resolveExecutionView(parseContextExecution(wire({
      current: { send: 'sent', reason: 42 },
    }))).reason).toBe('unrecorded')
    expect(resolveExecutionView(parseContextExecution(wire({
      current: leg('sent', 'x'.repeat(500)),
    }))).reason).toHaveLength(128)
  })

  it('send 非法值一律 unknown（绝不降级成 not_sent 或 sent）', () => {
    for (const bad of [null, undefined, '', 'SENT', 'not-sent', 1, true, ['sent']]) {
      const view = resolveExecutionView(parseContextExecution(wire({
        current: leg('sent', 'completed', { send: bad }),
      })))
      expect(view.send).toBe('unknown')
      expect(view.sendLabel).toBe('无法确认')
    }
  })
})

describe('execution-state：缺失与畸形输入（诚实回退）', () => {
  it('整段缺失 → null，视图为「未知（未记录）」且 recorded=false', () => {
    for (const value of [undefined, null, '{"contract":', 42, [], true]) {
      const execution = parseContextExecution(value)
      expect(execution).toBeNull()
      const view = resolveExecutionView(execution)
      expect(view.send).toBe('unknown')
      expect(view.recorded).toBe(false)
      expect(view.reason).toBe('unrecorded')
      expect(view.modelCalls).toBeNull()
      expect(view.usage).toBeNull()
    }
  })

  it('对象存在但 current/task 半截 → 对应 leg 全 unknown（不伪造）', () => {
    const execution = parseContextExecution({ contract: CONTEXT_EXECUTION_CONTRACT })
    expect(execution).not.toBeNull()
    const view = resolveExecutionView(execution)
    expect(view.recorded).toBe(true)
    expect(view.send).toBe('unknown')
    expect(view.reason).toBe('unrecorded')
    expect(view.modelCalls).toBeNull()
    expect(view.usage).toBeNull()
    expect(resolveExecutionTaskView(execution).send).toBe('unknown')
  })

  it('model_calls 负数/小数/字符串 → null；usage 半截 → null（不填 0）', () => {
    const view = resolveExecutionView(parseContextExecution(wire({
      current: leg('sent', 'completed', {
        model_calls: -1,
        usage: { input_tokens: 10 },
      }),
    })))
    expect(view.modelCalls).toBeNull()
    expect(view.usage).toBeNull()
    const view2 = resolveExecutionView(parseContextExecution(wire({
      current: leg('sent', 'completed', { model_calls: 1.5, usage: { input_tokens: '10', output_tokens: 2 } }),
    })))
    expect(view2.modelCalls).toBeNull()
    expect(view2.usage).toBeNull()
  })

  it('0 是合法的真实值（已记录但零调用/零用量不得显示为未知）', () => {
    const view = resolveExecutionView(parseContextExecution(wire({
      current: leg('not_sent', 'pre_accept_blocked', {
        model_calls: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    })))
    expect(view.modelCalls).toBe(0)
    expect(view.usage).toEqual({ inputTokens: 0, outputTokens: 0, estimated: false })
  })

  it('已投影形状再次解析幂等（camelCase 回灌不丢失事实）', () => {
    const once = parseContextExecution(wire())
    const twice = parseContextExecution(once as unknown)
    expect(twice).toEqual(once)
  })
})

describe('execution-state：estimated 用量标记', () => {
  it('wire 显式 estimated:true 保留；缺失/非布尔值一律视为非估算', () => {
    const estimated = resolveExecutionView(parseContextExecution(wire({
      current: leg('sent', 'completed', {
        usage: { input_tokens: 10, output_tokens: 5, estimated: true },
      }),
    })))
    expect(estimated.usage).toEqual({ inputTokens: 10, outputTokens: 5, estimated: true })
    for (const value of [undefined, false, 'true', 1, null]) {
      const view = resolveExecutionView(parseContextExecution(wire({
        current: leg('sent', 'completed', {
          usage: { input_tokens: 10, output_tokens: 5, estimated: value },
        }),
      })))
      expect(view.usage).toEqual({ inputTokens: 10, outputTokens: 5, estimated: false })
    }
  })
})

describe('execution-state：durable 刷新回填执行事实', () => {
  const facts = parseContextExecution(wire())

  it('user 缺事实、相邻 assistant 有事实 → 回填给该 user 轮', () => {
    const backfilled = backfillUserTurnExecution([
      { role: 'user' as const, contextExecution: null },
      { role: 'assistant' as const, contextExecution: facts },
      { role: 'user' as const, contextExecution: undefined },
      { role: 'assistant' as const, contextExecution: null },
    ])
    expect(backfilled[0].contextExecution).toBe(facts)
    // 相邻 assistant 自身没有事实时不猜、不伪造。
    expect(backfilled[2].contextExecution).toBeUndefined()
  })

  it('user 已有事实不覆盖；后面不是 assistant 行不回填；不修改原数组', () => {
    const own = parseContextExecution(wire({ current: leg('not_sent', 'pre_accept_blocked') }))
    const rows: TurnWithExecutionFacts[] = [
      { role: 'user', contextExecution: own },
      { role: 'assistant', contextExecution: facts },
      { role: 'user' },
      { role: 'user' },
    ]
    const backfilled = backfillUserTurnExecution(rows)
    expect(backfilled[0].contextExecution).toBe(own)
    expect(backfilled[2].contextExecution).toBeUndefined()
    expect(backfilled[3].contextExecution).toBeUndefined()
    expect(rows[0].contextExecution).toBe(own)
  })
})
