import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ResearchJobList } from './ResearchJobList'
import type { ResearchJob } from '@/lib/research/types'

// UI-03 Red：Job 列表（契约 §10）——运行中显示进度并可显式取消；
// 终态（completed/cancelled/failed）无取消按钮；result_ref 只展示引用
// （正文不经 Job API 返回）。

function job(overrides: Partial<ResearchJob>): ResearchJob {
  return {
    job_id: 'job_1',
    project_id: 'p1',
    job_type: 'deep_compare',
    status: 'running',
    stage: 'group_evidence',
    progress: 0.4,
    model_id: 'qwen3.6-35b-a3b-fp8',
    generation_epoch: 7,
    retry_count: 0,
    last_error: null,
    result_ref: null,
    created_at: '2026-08-06T02:00:00Z',
    updated_at: '2026-08-06T02:00:00Z',
    ...overrides,
  }
}

describe('ResearchJobList', () => {
  afterEach(cleanup)

  it('运行中 Job 显示 stage/进度并可取消', () => {
    const onCancel = vi.fn()
    render(<ResearchJobList jobs={[job({})]} isCreating={false} onCancel={onCancel} />)
    expect(screen.getByText(/group_evidence/)).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(onCancel).toHaveBeenCalledWith('job_1')
  })

  it('completed Job 展示 result_ref 引用且无取消按钮', () => {
    render(
      <ResearchJobList
        // #307：deep_compare completed 走 CompareReportView 入口，
        // result_ref 文本展示仅适用于其它 Job 类型
        jobs={[job({ job_type: 'research', status: 'completed', progress: 1, result_ref: 'art_compare_1' })]}
        isCreating={false}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByText('art_compare_1')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /cancel/i })).toBeNull()
  })

  it('completed research_long 渲染长报告入口，不展示裸 result_ref', () => {
    render(
      <ResearchJobList
        jobs={[
          job({
            job_id: 'job_long',
            job_type: 'research_long',
            status: 'completed',
            progress: 1,
            result_ref: 'art_long_1',
          }),
        ]}
        isCreating={false}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByTestId('long-report-toggle-job_long')).toBeInTheDocument()
    expect(screen.queryByText(/art_long_1/)).toBeNull()
    expect(screen.queryByRole('button', { name: /cancel/i })).toBeNull()
  })

  it('completed research_extra_long 渲染长报告入口，不展示裸 result_ref', () => {
    render(
      <ResearchJobList
        jobs={[
          job({
            job_id: 'job_extra_long',
            job_type: 'research_extra_long',
            status: 'completed',
            progress: 1,
            result_ref: 'art_extra_long_1',
          }),
        ]}
        isCreating={false}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByTestId('long-report-toggle-job_extra_long')).toBeInTheDocument()
    expect(screen.queryByText(/art_extra_long_1/)).toBeNull()
    expect(screen.queryByRole('button', { name: /cancel/i })).toBeNull()
  })

  it('cancelling/cancelled 均不可再取消（终态一次）', () => {
    const onCancel = vi.fn()
    render(
      <ResearchJobList
        jobs={[job({ status: 'cancelling' }), job({ job_id: 'job_2', status: 'cancelled' })]}
        isCreating={false}
        onCancel={onCancel}
      />,
    )
    expect(screen.queryAllByRole('button', { name: /cancel/i })).toHaveLength(0)
  })

  it('failed Job 显示 last_error 与重试次数，无取消按钮', () => {
    render(
      <ResearchJobList
        jobs={[job({ status: 'failed', last_error: 'admission timeout', retry_count: 3 })]}
        isCreating={false}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByText('admission timeout')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /cancel/i })).toBeNull()
  })

  it('空列表显示空态', () => {
    render(<ResearchJobList jobs={[]} isCreating={false} onCancel={vi.fn()} />)
    expect(screen.getByText('research.jobsEmpty')).toBeInTheDocument()
  })

  it('#1501 P12：writing_context completed 且提供查看回调时展示候选入口', () => {
    const onView = vi.fn()
    render(
      <ResearchJobList
        jobs={[
          job({
            job_id: 'job_w',
            job_type: 'writing_context',
            status: 'completed',
            progress: 1,
          }),
        ]}
        isCreating={false}
        onCancel={vi.fn()}
        onViewWritingCandidate={onView}
      />,
    )
    fireEvent.click(screen.getByTestId('view-candidate-job_w'))
    expect(onView).toHaveBeenCalledWith('job_w')
  })

  it('#1501 P12：未提供回调或非 writing_context 时不展示候选入口', () => {
    render(
      <ResearchJobList
        jobs={[
          job({ job_id: 'job_w', job_type: 'writing_context', status: 'completed' }),
          job({ job_id: 'job_d', job_type: 'deep_compare', status: 'completed' }),
        ]}
        isCreating={false}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('view-candidate-job_w')).toBeNull()
    expect(screen.queryByTestId('view-candidate-job_d')).toBeNull()
  })
})

// #1502 P7：Job 卡的阶段/执行事实/按需详情（与目标壳任务历史同一套诚实规则）。

import { ResearchJobCard } from './ResearchJobList'

describe('#1502 P7 ResearchJobCard 阶段与执行事实', () => {
  afterEach(cleanup)

  it('stage 未记录 → 未知（未记录），不猜测阶段', () => {
    render(<ResearchJobCard job={job({ status: 'completed', stage: null })} />)
    const el = screen.getByTestId('job-stage-text')
    expect(el.textContent).toContain('research.target.rightPane.stageNotRecorded')
    expect(el.textContent).not.toContain('research.target.rightPane.stageUnrecognized')
    expect(el).toHaveAttribute('data-stage-known', 'false')
  })

  it('已记录但词表外 → 保留原文并标注「已记录但无法识别」，不说成未记录', () => {
    render(<ResearchJobCard job={job({ status: 'running', stage: 'mystery_stage' })} />)
    const el = screen.getByTestId('job-stage-text')
    expect(el.textContent).toContain('mystery_stage')
    expect(el.textContent).toContain('research.target.rightPane.stageUnrecognized')
    expect(el.textContent).not.toContain('research.target.rightPane.stageNotRecorded')
    expect(el).toHaveAttribute('data-stage-known', 'false')
  })

  it('执行事实缺段 → unknown (unrecorded)，绝不显示未发送', () => {
    render(<ResearchJobCard job={job({ status: 'completed' })} />)
    const facts = screen.getByTestId('job-execution-facts')
    expect(facts.textContent).toContain('research.execution.sendUnknownValue')
    expect(facts.textContent).not.toContain('research.execution.send.not_sent')
  })

  it('执行事实已记录 → 呈现 sent', () => {
    render(
      <ResearchJobCard
        job={{
          ...job({ status: 'completed' }),
          context_execution: {
            contract: 'context-execution-v1',
            current: {
              send: 'sent',
              reason: 'completed',
              modelCalls: 1,
              usage: { inputTokens: 3, outputTokens: 2, estimated: false },
              stageKey: 'final_report',
            },
            task: { send: 'unknown', reason: 'unrecorded', modelCalls: null, usage: null, stageKey: null },
          },
        }}
      />,
    )
    expect(screen.getByTestId('job-execution-facts').textContent).toContain(
      'research.execution.send.sent',
    )
  })

  it('外来契约投影 → 按未记录呈现（不解释别家执行事实）', () => {
    render(
      <ResearchJobCard
        job={{
          ...job({ status: 'completed' }),
          // 运行时可能是任何契约：ExecutionFacts 必须走 resolveJobExecution
          // 的严格 context-execution-v1 过滤，不能直读 current 段。
          context_execution: {
            contract: 'some-other-contract',
            current: {
              send: 'sent',
              reason: 'completed',
              modelCalls: 1,
              usage: { inputTokens: 3, outputTokens: 2, estimated: false },
              stageKey: 'final_report',
            },
            task: { send: 'sent', reason: 'completed', modelCalls: 1, usage: null, stageKey: null },
          },
        } as never}
      />,
    )
    const facts = screen.getByTestId('job-execution-facts')
    expect(facts.textContent).toContain('research.execution.sendUnknownValue')
    expect(facts.textContent).not.toContain('research.execution.send.sent')
  })

  it('展开详情 → 回源该 Job；denied 只报不可用', () => {
    const onRequest = vi.fn()
    render(
      <ResearchJobCard
        job={job({ status: 'completed', last_error: null, result_ref: 'r1' })}
        onRequestDetails={onRequest}
        detail={{ status: 'denied', job: null }}
      />,
    )
    expect(screen.getByTestId('job-detail-denied')).toBeInTheDocument()
    // 受限段（coverage/verification/执行事实）不得出现
    expect(screen.queryByTestId('job-detail-coverage')).toBeNull()
    expect(screen.queryByTestId('job-detail-verification')).toBeNull()
    expect(screen.getByTestId('job-details-toggle')).toBeInTheDocument()
  })

  it('无 onRequestDetails 时卡片不渲染详情入口（未接线不伪造）', () => {
    render(<ResearchJobCard job={job({ status: 'completed' })} />)
    expect(screen.queryByTestId('job-details-toggle')).toBeNull()
  })
})
