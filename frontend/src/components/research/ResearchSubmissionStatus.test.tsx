/**
 * PR-5b（DESIGN §6.7 / §10.2 F10/F15 / §9.2 组件契约）：提交状态与恢复动作。
 *
 * 只做「可证明」动作，绝不自动清稿/换键/重发/覆盖非空稿（mock 证据，simulated）：
 * - accepted（执行中/排队）、terminal completed/failed、outcome_unknown、lookup_failed、not_observed；
 * - 查回失败保留草稿与未知标记、提示可再次查回；
 * - `submitted_draft_text` 仅显式查看/复制；当前稿为空才提供「恢复上一份已提交草稿」；
 * - 非空稿禁止自动覆盖；组件挂载时不自动 lookup/restore/copy。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ResearchSubmissionStatus,
  type ResearchSubmissionStatusView,
} from './ResearchSubmissionStatus'
import { enUS } from '@/lib/locales/en-US'

function view(overrides: Partial<ResearchSubmissionStatusView> = {}): ResearchSubmissionStatusView {
  return {
    kind: 'accepted',
    generationId: 'gen_1',
    generationState: 'running',
    submittedDraftText: 'submitted question',
    ...overrides,
  } as ResearchSubmissionStatusView
}

const V2_REPORT = {
  version: 2,
  status: 'complete',
  history: { availableTurns: 1, includedTurns: 1, omittedTurns: 0 },
  evidence: { includedChunks: 1, omittedChunks: 0 },
  inputBudget: 1000,
  serializedInputTokens: 500,
  estimatorVersion: 'v1',
  reasonCodes: [],
  requiredContextMissing: false,
  measurementScope: 'final_reasoning_call',
  budget: null,
  usage: null,
  verifiedRoute: null,
} as const

function renderStatus(
  submissionView: ResearchSubmissionStatusView | null,
  props: Partial<Parameters<typeof ResearchSubmissionStatus>[0]> = {},
) {
  const handlers = {
    onLookup: vi.fn(),
    onRestore: vi.fn(),
    onCopy: vi.fn(),
    onRetryManually: vi.fn(),
  }
  const result = render(
    <ResearchSubmissionStatus
      submissionView={submissionView}
      currentDraft={null}
      {...handlers}
      {...props}
    />,
  )
  return { ...result, handlers }
}

afterEach(() => {
  cleanup()
})

describe('ResearchSubmissionStatus（§6.7 提交状态与恢复）', () => {
  it('挂载时不自动查回/恢复/复制（不自动重发）', () => {
    const { handlers } = renderStatus(view())
    expect(handlers.onLookup).not.toHaveBeenCalled()
    expect(handlers.onRestore).not.toHaveBeenCalled()
    expect(handlers.onCopy).not.toHaveBeenCalled()
    expect(handlers.onRetryManually).not.toHaveBeenCalled()
  })

  it('accepted：显示已提交/执行中，可查回，不出现自动重发', async () => {
    const { handlers } = renderStatus(view(), { currentDraft: 'new draft T2' })
    expect(screen.getByTestId('research-submission-status')).toHaveAttribute('data-kind', 'accepted')
    expect(screen.getByText('research.submission.accepted')).toBeInTheDocument()
    expect(screen.getByText(/research\.submission\.generationState\.running/)).toBeInTheDocument()
    // 非空稿：不提供恢复入口（禁止自动覆盖）。
    expect(screen.queryByRole('button', { name: 'research.submission.restoreSubmitted' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'research.submission.lookup' }))
    expect(handlers.onLookup).toHaveBeenCalledTimes(1)
    expect(handlers.onRestore).not.toHaveBeenCalled()
  })

  it('terminal completed：可找回/查看/复制已提交稿；不自动清稿', async () => {
    const { handlers } = renderStatus(
      view({ kind: 'terminal', outcome: 'completed' } as Partial<ResearchSubmissionStatusView>),
      { currentDraft: '' },
    )
    expect(screen.getByText('research.submission.terminalCompleted')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'research.submission.viewSubmitted' }))
    expect(screen.getByTestId('submitted-draft-text')).toHaveTextContent('submitted question')
    await userEvent.click(screen.getByRole('button', { name: 'research.submission.copySubmitted' }))
    expect(handlers.onCopy).toHaveBeenCalledWith('submitted question')
    await userEvent.click(screen.getByRole('button', { name: 'research.submission.restoreSubmitted' }))
    expect(handlers.onRestore).toHaveBeenCalledWith('submitted question')
  })

  it('terminal failed：显示失败码；空稿才提供恢复', () => {
    renderStatus(view({ kind: 'terminal', outcome: 'failed', failureCode: 'generation_failed' } as Partial<ResearchSubmissionStatusView>), {
      currentDraft: null,
    })
    expect(screen.getByText('research.submission.terminalFailed')).toBeInTheDocument()
    expect(screen.getByText('generation_failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'research.submission.restoreSubmitted' })).toBeInTheDocument()
  })

  it('outcome_unknown：结果未知/可能计费，需显式人工重试，无自动重发', async () => {
    const { handlers } = renderStatus(view({ kind: 'outcome_unknown' } as Partial<ResearchSubmissionStatusView>), {
      currentDraft: 'kept draft',
    })
    expect(screen.getByText('research.submission.outcomeUnknown')).toBeInTheDocument()
    expect(screen.getByText('research.submission.outcomeUnknownHint')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'research.submission.manualRetry' }))
    expect(handlers.onRetryManually).toHaveBeenCalledTimes(1)
    expect(handlers.onRestore).not.toHaveBeenCalled()
  })

  it('lookup_failed：提示无法确认状态、保留草稿与可查回，不清稿/不换键', () => {
    renderStatus(view({ kind: 'lookup_failed' } as Partial<ResearchSubmissionStatusView>), {
      currentDraft: 'kept draft',
    })
    expect(screen.getByText('research.submission.lookupFailed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'research.submission.lookup' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'research.submission.restoreSubmitted' })).toBeNull()
  })

  it('not_observed：不证明未受理，保留标记与可查回', () => {
    renderStatus({ kind: 'not_observed' }, { currentDraft: 'kept draft' })
    expect(screen.getByText('research.submission.notObserved')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'research.submission.lookup' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'research.submission.restoreSubmitted' })).toBeNull()
  })

  it('submission 查回来源携带 context_report 时用同一投影渲染（失败轮同义）', () => {
    renderStatus(view(), {
      contextReport: {
        version: 1,
        status: 'blocked',
        history: { availableTurns: null, includedTurns: null, omittedTurns: null },
        evidence: { includedChunks: null, omittedChunks: null },
        inputBudget: null,
        serializedInputTokens: null,
        estimatorVersion: null,
        reasonCodes: ['context_limit_exceeded'],
        requiredContextMissing: true,
        measurementScope: 'unknown',
        budget: null,
        usage: null,
        verifiedRoute: null,
      },
    })
    expect(screen.getByTestId('research-context-report')).toBeInTheDocument()
    expect(screen.getByText('research.capacity.status.blocked')).toBeInTheDocument()
  })

  it('#1731：提交冻结的档位与范围透传到报告（Context level / Retrieval scope / Frozen notes 不为 Unknown）', () => {
    renderStatus(
      view({ kind: 'terminal', outcome: 'failed', failureCode: 'context_limit_exceeded' } as never),
      {
      contextReport: V2_REPORT,
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['doc_a', 'doc_b'],
        noteIds: ['note_1', 'note_2'],
        singleSourceId: null,
      },
      contextLevel: 'document',
      },
    )
    expect(screen.getByTestId('ctx-context-level')).toHaveTextContent(
      'research.target.composer.contextLevel.document',
    )
    expect(screen.getByTestId('ctx-context-level')).not.toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-retrieval-scope')).toHaveTextContent(
      'research.capacity.retrievalScopeValue',
    )
    expect(screen.getByTestId('ctx-retrieval-scope')).not.toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-note-freeze')).toHaveTextContent(
      'research.capacity.noteFreezeValue',
    )
    expect(screen.getByTestId('ctx-note-freeze')).not.toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  it('#1731：旧调用缺省 scopeSnapshot/contextLevel 时三项保持 Unknown（兼容）', () => {
    renderStatus(
      view({ kind: 'terminal', outcome: 'failed', failureCode: 'context_limit_exceeded' } as never),
      { contextReport: V2_REPORT },
    )
    expect(screen.getByTestId('ctx-context-level')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-retrieval-scope')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-note-freeze')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  it('#1731：仅有 scopeSnapshot 而 contextLevel 缺失时档位仍 Unknown（不由 mode 推导）', () => {
    renderStatus(
      view({ kind: 'terminal', outcome: 'failed', failureCode: 'context_limit_exceeded' } as never),
      {
      contextReport: V2_REPORT,
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['doc_a'],
        noteIds: [],
        singleSourceId: null,
      },
      contextLevel: null,
      },
    )
    expect(screen.getByTestId('ctx-context-level')).toHaveTextContent(
      'research.capacity.unknownValue',
    )
    expect(screen.getByTestId('ctx-retrieval-scope')).not.toHaveTextContent(
      'research.capacity.unknownValue',
    )
  })

  it('#1731 F1：失败码显示可读文案，且 contextReport 为 null 时不渲染全 Unknown 报告', () => {
    renderStatus(
      view({ kind: 'terminal', outcome: 'failed', failureCode: 'context_limit_exceeded' } as never),
      { contextReport: null },
    )
    const failure = screen.getByTestId('submission-failure')
    expect(failure).toHaveTextContent('research.errors.contextLimitExceeded')
    expect(within(failure).getByTestId('submission-failure-code')).toHaveTextContent(
      'context_limit_exceeded',
    )
    expect(screen.queryByTestId('research-context-report')).toBeNull()
  })

  it('#1731 F3：409 submission_intent_conflict 显示可读冲突文案、恢复 CTA，且不提供手动重试', async () => {
    const onAdjustScope = vi.fn()
    const onNewSession = vi.fn()
    const { handlers } = renderStatus(
      view({
        kind: 'terminal',
        outcome: 'failed',
        failureCode: 'submission_intent_conflict',
      } as never),
      { onAdjustScope, onNewSession, currentDraft: '保留的草稿' },
    )
    expect(screen.getByTestId('submission-failure')).toHaveTextContent(
      'research.errors.submissionIntentConflict',
    )
    expect(
      screen.queryByRole('button', { name: 'research.submission.manualRetry' }),
    ).toBeNull()
    expect(handlers.onRetryManually).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId('submission-adjust-scope'))
    await userEvent.click(screen.getByTestId('submission-new-session'))
    expect(onAdjustScope).toHaveBeenCalledTimes(1)
    expect(onNewSession).toHaveBeenCalledTimes(1)
  })

  it('#1731 F3 残余：恢复 CTA 使用已定义且有翻译的 i18n key，不显示 raw i18n key', async () => {
    const onAdjustScope = vi.fn()
    const onNewSession = vi.fn()
    const { handlers } = renderStatus(
      view({
        kind: 'terminal',
        outcome: 'failed',
        failureCode: 'submission_intent_conflict',
      } as never),
      { onAdjustScope, onNewSession },
    )
    // 真实 locale 中这两个 key 必须有可读翻译，避免运行时直接显示 key 字面
    expect(enUS.research.capacity.action.adjustScope.trim().length).toBeGreaterThan(0)
    expect(enUS.research.capacity.action.newSession.trim().length).toBeGreaterThan(0)
    expect(enUS.research.capacity.action.adjustScope).not.toBe('research.capacity.action.adjustScope')
    expect(enUS.research.capacity.action.newSession).not.toBe('research.capacity.action.newSession')

    const adjust = screen.getByTestId('submission-adjust-scope')
    const newSession = screen.getByTestId('submission-new-session')
    expect(adjust).toHaveTextContent('research.capacity.action.adjustScope')
    expect(newSession).toHaveTextContent('research.capacity.action.newSession')
    expect(adjust).not.toHaveTextContent('research.submission.adjustScope')
    expect(newSession).not.toHaveTextContent('research.submission.newSession')
    expect(screen.queryByText('research.submission.adjustScope')).toBeNull()
    expect(screen.queryByText('research.submission.newSession')).toBeNull()

    await userEvent.click(adjust)
    await userEvent.click(newSession)
    expect(onAdjustScope).toHaveBeenCalledTimes(1)
    expect(onNewSession).toHaveBeenCalledTimes(1)
    expect(handlers.onRetryManually).not.toHaveBeenCalled()
  })

  it('#1731 F1/F3：context_limit_exceeded 失败提供恢复 CTA（不自动重发）', () => {
    const onAdjustScope = vi.fn()
    const onNewSession = vi.fn()
    renderStatus(
      view({
        kind: 'terminal',
        outcome: 'failed',
        failureCode: 'context_limit_exceeded',
      } as never),
      { onAdjustScope, onNewSession },
    )
    expect(screen.getByTestId('submission-recovery')).toBeInTheDocument()
    expect(onAdjustScope).not.toHaveBeenCalled()
    expect(onNewSession).not.toHaveBeenCalled()
  })

  it('null 视图不渲染任何状态卡（无从证明）', () => {
    renderStatus(null)
    expect(screen.queryByTestId('research-submission-status')).toBeNull()
  })
})
