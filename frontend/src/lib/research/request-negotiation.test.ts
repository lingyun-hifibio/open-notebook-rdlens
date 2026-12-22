import { afterEach, describe, expect, it } from 'vitest'
import {
  RESEARCH_BUDGET_POLICY_VERSION_V6,
  RESEARCH_SCOPE_POLICY_VERSION_V6,
  negotiatedRequestVersions,
  negotiatedRequestVersionsFromSnapshot,
} from './request-negotiation'
import {
  resetResearchScopeCapabilities,
  setResearchScopeCapabilities,
} from './scope-capabilities'
import type { ResearchCapabilities } from './types'

const V6 = {
  request_budget_policy_version: 'research-budget-v2',
  scope_policy_version: 'research-scope-v2',
}

afterEach(() => {
  resetResearchScopeCapabilities()
})

describe('#1731 3b/U1：v6 版本协商纯函数', () => {
  it('仅当 /models 明确声明 scope_capabilities.all_with_note=true 时返回两个 v6 字段', () => {
    expect(RESEARCH_BUDGET_POLICY_VERSION_V6).toBe('research-budget-v2')
    expect(RESEARCH_SCOPE_POLICY_VERSION_V6).toBe('research-scope-v2')
    const capabilities = {
      scope_capabilities: { all_with_note: true },
    } as unknown as ResearchCapabilities
    expect(negotiatedRequestVersions(capabilities)).toEqual(V6)
  })

  it.each([
    ['all_with_note=false', { scope_capabilities: { all_with_note: false } }],
    ['字符串真值不算', { scope_capabilities: { all_with_note: 'true' } }],
    ['scope_capabilities 为数组', { scope_capabilities: [] }],
    ['scope_capabilities 为 null', { scope_capabilities: null }],
    ['空能力对象', {}],
  ])('旧/畸形/未声明能力（%s）不发送版本字段', (_label, capabilities) => {
    expect(
      negotiatedRequestVersions(capabilities as unknown as ResearchCapabilities),
    ).toEqual({})
  })

  it('undefined / null 能力保守走 legacy', () => {
    expect(negotiatedRequestVersions(undefined)).toEqual({})
    expect(negotiatedRequestVersions(null)).toEqual({})
  })

  it('snapshot：能力未知时即使 allWithNote=true 也不发送（保守 legacy）', () => {
    expect(
      negotiatedRequestVersionsFromSnapshot({ allWithNote: true, known: false }),
    ).toEqual({})
    setResearchScopeCapabilities({ allWithNote: true, known: false })
    expect(negotiatedRequestVersionsFromSnapshot()).toEqual({})
  })

  it('snapshot：known=true 且 allWithNote=true 才发送；默认未知态不发送', () => {
    resetResearchScopeCapabilities()
    expect(negotiatedRequestVersionsFromSnapshot()).toEqual({})
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    expect(negotiatedRequestVersionsFromSnapshot()).toEqual(V6)
    setResearchScopeCapabilities({ allWithNote: false, known: true })
    expect(negotiatedRequestVersionsFromSnapshot()).toEqual({})
  })
})
