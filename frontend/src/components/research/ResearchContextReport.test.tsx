/**
 * PR-5b（DESIGN §7.3 / §10.2 F06 / §9.2 组件契约）：上下文说明报告。
 *
 * 投影规则（全部为「诚实呈现」断言，mock 证据，simulated）：
 * - complete/trimmed/blocked/unknown 四态各有独立文案；
 * - trimmed 展示省略类别/数量 + reason codes + 动作，且不声称「完整接续」；
 * - blocked 展示必要上下文缺失 + 动作，不自动重发；
 * - unknown 只显示「当时未记录容量信息」，**禁止把 null 显示成 0**、禁止显示完整；
 * - null 数字显示「未知」；
 * - 失败轮 variant（失败卡内）与成功消息同义渲染；
 * - 折叠默认收起，点击后展开。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ResearchContextReportProjection } from '@/lib/research/session-contract'
import { ResearchContextReport } from './ResearchContextReport'

// 真实 i18n 会插值参数；本文件 mock 返回 key，参数插值用于断言数值不被吞掉。
vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key
      const parts = Object.entries(opts).map(([name, value]) => `${name}=${String(value)}`)
      return `${key}(${parts.join(',')})`
    },
    language: 'en-US',
    setLanguage: vi.fn(),
  }),
}))

function report(
  overrides: Partial<ResearchContextReportProjection> = {},
): ResearchContextReportProjection {
  return {
    version: 1,
    status: 'trimmed',
    history: { availableTurns: 7, includedTurns: 4, omittedTurns: 3 },
    evidence: { includedChunks: 5, omittedChunks: 2 },
    inputBudget: 12000,
    serializedInputTokens: 9000,
    estimatorVersion: 'est-1',
    reasonCodes: ['history_trimmed', 'evidence_budget'],
    requiredContextMissing: false,
    measurementScope: 'final_reasoning_call',
    budget: null,
    usage: null,
    verifiedRoute: null,
    ...overrides,
  }
}

function renderReport(props: Partial<Parameters<typeof ResearchContextReport>[0]> = {}) {
  return render(<ResearchContextReport report={report()} {...props} />)
}

afterEach(() => {
  cleanup()
})

describe('ResearchContextReport（§7.3 上下文说明）', () => {
  it('默认收起；点击标题后展开状态、省略数量、reason codes 与动作', async () => {
    const onAdjustScope = vi.fn()
    const onShortenQuestion = vi.fn()
    const onNewSession = vi.fn()
    renderReport({ onAdjustScope, onShortenQuestion, onNewSession })

    const toggle = screen.getByRole('button', { name: /research\.capacity\.heading/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('research-context-report')).toHaveAttribute('data-status', 'trimmed')

    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('research.capacity.status.trimmed')).toBeInTheDocument()
    // 省略类别/数量：3 turns / 2 chunks 以数字呈现（t mock 返回键名）。
    expect(screen.getByTestId('ctx-omitted-history')).toHaveTextContent('3')
    expect(screen.getByTestId('ctx-omitted-evidence')).toHaveTextContent('2')
    // reason codes 原样列出（本地化映射缺失时不得吞掉）。
    expect(screen.getByText('history_trimmed')).toBeInTheDocument()
    expect(screen.getByText('evidence_budget')).toBeInTheDocument()
    // 不得声称完整接续。
    expect(screen.getByText('research.capacity.continuityDisclaimer')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'research.capacity.action.adjustScope' }))
    await userEvent.click(screen.getByRole('button', { name: 'research.capacity.action.shortenQuestion' }))
    await userEvent.click(screen.getByRole('button', { name: 'research.capacity.action.newSession' }))
    expect(onAdjustScope).toHaveBeenCalledTimes(1)
    expect(onShortenQuestion).toHaveBeenCalledTimes(1)
    expect(onNewSession).toHaveBeenCalledTimes(1)
  })

  it('blocked：展示必要上下文缺失与动作，不出现「重发」入口', async () => {
    renderReport({
      report: report({
        status: 'blocked',
        requiredContextMissing: true,
        reasonCodes: ['context_limit_exceeded'],
      }),
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('research-context-report')).toHaveAttribute('data-status', 'blocked')
    expect(screen.getByText('research.capacity.status.blocked')).toBeInTheDocument()
    expect(screen.getByText('research.capacity.requiredContextMissing')).toBeInTheDocument()
    expect(screen.getByText('context_limit_exceeded')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /resend/i })).toBeNull()
  })

  it('unknown：只显示「未记录」，不填零、不显示完整、数字为未知', async () => {
    renderReport({
      report: report({
        status: 'unknown',
        history: { availableTurns: null, includedTurns: null, omittedTurns: null },
        evidence: { includedChunks: null, omittedChunks: null },
        inputBudget: null,
        serializedInputTokens: null,
        reasonCodes: [],
        measurementScope: 'unknown',
      }),
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('research-context-report')).toHaveAttribute('data-status', 'unknown')
    expect(screen.getByText('research.capacity.status.unknown')).toBeInTheDocument()
    expect(screen.queryByText('research.capacity.status.complete')).toBeNull()
    // 未知计量不得显示 0。
    const budget = screen.getByTestId('ctx-budget')
    expect(budget).toHaveTextContent('research.capacity.unknownValue')
    expect(budget).not.toHaveTextContent('0')
    // #1731 MEDIUM-2：未知也如实展示（「未知」，不隐藏、不填 0）。
    expect(screen.getByTestId('ctx-history')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-history')).not.toHaveTextContent('0')
    expect(screen.getByTestId('ctx-evidence')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  it('complete：不显示裁剪数量，但如实显示实际 history/evidence 计数', async () => {
    renderReport({
      report: report({
        status: 'complete',
        history: { availableTurns: 7, includedTurns: 7, omittedTurns: 0 },
        evidence: { includedChunks: 5, omittedChunks: 0 },
        reasonCodes: [],
      }),
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByText('research.capacity.status.complete')).toBeInTheDocument()
    expect(screen.queryByTestId('ctx-omitted-history')).toBeNull()
    expect(screen.queryByTestId('ctx-omitted-evidence')).toBeNull()
    // #1731 MEDIUM-2：complete 也显示实际计数（不隐藏）。
    expect(screen.getByTestId('ctx-history')).toHaveTextContent('7')
    expect(screen.getByTestId('ctx-evidence')).toHaveTextContent('5')
  })

  it('complete 但计数缺失时如实显示「未知」，不隐藏也不填 0', async () => {
    renderReport({
      report: report({
        status: 'complete',
        history: { availableTurns: null, includedTurns: null, omittedTurns: null },
        evidence: { includedChunks: null, omittedChunks: null },
        reasonCodes: [],
      }),
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('ctx-history')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-history')).not.toHaveTextContent('0')
    expect(screen.getByTestId('ctx-evidence')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  it('#1731 HIGH-3：显示该轮实际档位；缺失显示未知（不按当前选择回填）', async () => {
    renderReport({
      contextLevel: 'document',
      report: report({ status: 'complete' }),
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('ctx-context-level')).toHaveTextContent(
      'research.target.composer.contextLevel.document',
    )
    cleanup()
    renderReport({ contextLevel: null, report: report({ status: 'complete' }) })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('ctx-context-level')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  it('#1731 R1-M1：workspace 档位显示为 Workspace（复用 levelWorkspace），不显示 Unknown/Focused', async () => {
    renderReport({
      contextLevel: 'workspace',
      report: report({ status: 'complete' }),
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    const level = screen.getByTestId('ctx-context-level')
    expect(level).toHaveTextContent('research.target.secondary.levelWorkspace')
    expect(level).not.toHaveTextContent('research.capacity.unknownValue')
    expect(level).not.toHaveTextContent('research.target.composer.contextLevel.focused')
  })

  it('report 为 null 时按 unknown 投影（四来源全缺）', async () => {
    renderReport({ report: null })
    expect(screen.getByTestId('research-context-report')).toHaveAttribute('data-status', 'unknown')
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByText('research.capacity.status.unknown')).toBeInTheDocument()
  })

  it('失败卡 variant 与成功消息同义：status/reason/动作 全部渲染', async () => {
    renderReport({
      variant: 'failed-card',
      report: report({ status: 'blocked', requiredContextMissing: true }),
      onShortenQuestion: vi.fn(),
    })
    expect(screen.getByTestId('research-context-report')).toHaveAttribute('data-variant', 'failed-card')
    expect(screen.getByText('research.capacity.status.blocked')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'research.capacity.action.shortenQuestion' })).toBeInTheDocument()
  })

  it('measurement_scope=final_reasoning_call 时注明只覆盖最后一次 REASON 调用', async () => {
    renderReport()
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByText('research.capacity.measurementScope.finalReasoningCall')).toBeInTheDocument()
  })

  it('restricted 会话仍只渲染报告本身，不泄露标题/正文', () => {
    renderReport({ visibility: 'restricted' })
    expect(screen.queryByTestId('ctx-session-title')).toBeNull()
    expect(screen.getByTestId('research-context-report')).toBeInTheDocument()
  })
})

describe('ResearchContextReport · #1731 R14 上下文报告 v2', () => {
  const budget = {
    budgetVersion: 'b1',
    effectiveWindowTokens: 32000,
    declaredMaxCompletionTokens: 4096,
    interactiveInputCap: 0,
    outputTargetTokens: 2048,
    effectiveOutputTokens: 2048,
    requiredInputEstimate: 1200,
    frozenHistoryTokens: 300,
    evidenceBudget: 5000,
    effectiveInputCapStaticReference: null,
  }
  const usage = {
    observedModelCalls: 2,
    measuredInputTokens: 9000,
    measuredOutputTokens: 700,
    estimated: false,
  }
  const route = {
    routeId: 'route_1',
    configRevision: 'rev_1',
    configFingerprint: 'a'.repeat(64),
    verifiedWindowTokens: 31000,
    boundModelRevision: 'm_rev_1',
    boundProviderRevision: 'p_rev_1',
    tokenizerProfile: 'tok_1',
    estimateRule: 'est_rule_1',
    verifiedAt: '2026-12-01T00:00:00Z',
    evidenceRef: 'ev_1',
  }

  it('v2 展示窗口/预算方式/用量/检索范围/Note 冻结/已验证路由', async () => {
    renderReport({
      report: report({ version: 2, budget, usage, verifiedRoute: route }),
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['s1', 's2'],
        noteIds: ['n1'],
        singleSourceId: null,
      },
    })
    expect(screen.getByTestId('research-context-report')).toHaveAttribute('data-version', '2')
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('ctx-window')).toHaveTextContent('32000')
    expect(screen.getByTestId('ctx-window')).toHaveTextContent('31000')
    expect(screen.getByTestId('ctx-budget-method')).toHaveTextContent(
      'research.capacity.budgetMethod.automatic',
    )
    expect(screen.getByTestId('ctx-usage')).toHaveTextContent('research.capacity.usage.measured')
    expect(screen.getByTestId('ctx-usage')).toHaveTextContent('9000')
    expect(screen.getByTestId('ctx-usage')).toHaveTextContent('700')
    expect(screen.getByTestId('ctx-retrieval-scope')).toHaveTextContent('selected')
    expect(screen.getByTestId('ctx-retrieval-scope')).toHaveTextContent('2')
    expect(screen.getByTestId('ctx-retrieval-scope')).toHaveTextContent('1')
    expect(screen.getByTestId('ctx-note-freeze')).toHaveTextContent('1')
    expect(screen.getByTestId('ctx-verified-route')).toHaveTextContent('route_1')
    expect(screen.getByTestId('ctx-verified-route')).toHaveTextContent('2026-12-01T00:00:00Z')
  })

  it('v2 缺 scopeSnapshot 显示未知；显式 cap 与估计用量如实展示，null 计量不填 0', async () => {
    renderReport({
      report: report({
        version: 2,
        budget: { ...budget, interactiveInputCap: 4096 },
        usage: {
          observedModelCalls: 1,
          measuredInputTokens: null,
          measuredOutputTokens: null,
          estimated: true,
        },
        verifiedRoute: null,
      }),
      scopeSnapshot: null,
    })
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.getByTestId('ctx-budget-method')).toHaveTextContent(
      'research.capacity.budgetMethod.explicit',
    )
    expect(screen.getByTestId('ctx-budget-method')).toHaveTextContent('4096')
    expect(screen.getByTestId('ctx-usage')).toHaveTextContent('research.capacity.usage.estimated')
    expect(screen.getByTestId('ctx-retrieval-scope')).toHaveTextContent('research.capacity.unknownValue')
    expect(screen.getByTestId('ctx-note-freeze')).toHaveTextContent('research.capacity.unknownValue')
    expect(screen.queryByTestId('ctx-verified-route')).toBeNull()
  })

  it('v1 报告不渲染 v2 区块（不伪造）', async () => {
    renderReport()
    await userEvent.click(screen.getByRole('button', { name: /research\.capacity\.heading/ }))
    expect(screen.queryByTestId('ctx-window')).toBeNull()
    expect(screen.queryByTestId('ctx-budget-method')).toBeNull()
    expect(screen.queryByTestId('ctx-usage')).toBeNull()
    expect(screen.queryByTestId('ctx-retrieval-scope')).toBeNull()
    expect(screen.queryByTestId('ctx-note-freeze')).toBeNull()
    expect(screen.queryByTestId('ctx-verified-route')).toBeNull()
  })
})
