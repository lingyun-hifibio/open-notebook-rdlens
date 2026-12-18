import { describe, expect, it } from 'vitest'

import { scanUsageNumbers } from './usage-scan'

describe('scanUsageNumbers', () => {
  it('检测真实 usage 字段（含 usage/token_usage 子树）', () => {
    const scan = scanUsageNumbers({
      detail: {
        usage: { input_tokens: 3, output_tokens: 4 },
        context_execution: { current: { usage: { thinking_tokens: 2 } } },
        token_usage: 9,
      },
    })
    expect(scan.positive).toEqual([
      { path: '$.detail.usage.input_tokens', value: 3 },
      { path: '$.detail.usage.output_tokens', value: 4 },
      {
        path: '$.detail.context_execution.current.usage.thinking_tokens',
        value: 2,
      },
      { path: '$.detail.token_usage', value: 9 },
    ])
  })

  it('不把受限零哨兵当作正数 usage', () => {
    const scan = scanUsageNumbers({
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0 },
    })
    expect(scan.positive).toEqual([])
    expect(scan.values).toHaveLength(3)
  })

  it('不把合法序列化/估算/结算 token 当作真实 usage 泄漏', () => {
    const scan = scanUsageNumbers({
      context_report: {
        serialized_input_tokens: 5000,
        input_budget: 10000,
      },
      detail: {
        estimated_input_tokens: 50,
        charged_tokens: 20,
        reserved_tokens: 30,
        provider_input_tokens: 12,
        provider_total_tokens: 13,
        settlement_outcome: 'charged',
      },
      usage: {
        serialized_input_tokens: 5000,
        estimated_input_tokens: 50,
        charged_tokens: 20,
        reserved_tokens: 30,
        provider_input_tokens: 12,
        provider_total_tokens: 13,
      },
    })
    expect(scan.positive).toEqual([])
    expect(scan.values).toEqual([])
  })

  it('扫描数组内的真实 usage', () => {
    const scan = scanUsageNumbers({
      items: [
        { usage: { prompt_tokens: 1 } },
        { usage: { completion_tokens: 2 } },
      ],
    })
    expect(scan.positive.map((entry) => entry.value)).toEqual([1, 2])
  })

  it('暴露字符串化/布尔 usage 而非静默忽略', () => {
    const scan = scanUsageNumbers({
      usage: { input_tokens: '3', output_tokens: 0 },
      token_usage: true,
      other: { input_tokens: '0' },
    })
    expect(scan.values).toEqual([
      { path: '$.usage.output_tokens', value: 0 },
    ])
    expect(scan.nonNumeric).toEqual([
      { path: '$.usage.input_tokens', value: '3' },
      { path: '$.token_usage', value: true },
      { path: '$.other.input_tokens', value: '0' },
    ])
  })

  it('usage: null 是合法未知/受限投影，不计入 nonNumeric', () => {
    const scan = scanUsageNumbers({
      usage: null,
      token_usage: null,
      context_execution: { current: { usage: null } },
    })
    expect(scan.nonNumeric).toEqual([])
  })
})
