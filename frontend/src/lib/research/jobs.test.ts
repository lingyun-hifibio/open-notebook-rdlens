import { describe, expect, it } from 'vitest'
import {
  canCancelJob,
  countActiveJobs,
  isJobTerminal,
  jobProgressPercent,
  jobStatusLabelKey,
  jobTypeLabelKey,
  JOB_STAGE_NAMES,
  JOB_TERMINAL_STATUSES,
  partitionAndSortJobs,
  resolveJobExecution,
  resolveJobStage,
} from './jobs'
import type { ResearchJob, ResearchJobStatus } from './types'

// UI-03 Red：Job 状态机纯函数（契约 v0 §10）——终态不可逆、取消仅
// queued/running 允许（completed → cancel 是 409 语义）、进度边界。

const ALL_STATUSES: ResearchJobStatus[] = ['queued', 'running', 'cancelling', 'cancelled', 'completed', 'failed']

function job(status: ResearchJobStatus, progress = 0): ResearchJob {
  return {
    job_id: 'job_1',
    project_id: 'p1',
    job_type: 'deep_compare',
    status,
    stage: null,
    progress,
    model_id: null,
    generation_epoch: 1,
    retry_count: 0,
    last_error: null,
    result_ref: null,
    created_at: '2026-08-06T02:00:00Z',
    updated_at: '2026-08-06T02:00:00Z',
  }
}

describe('job state helpers', () => {
  it('终态集合为 cancelled/completed/failed', () => {
    expect(JOB_TERMINAL_STATUSES).toEqual(['cancelled', 'completed', 'failed'])
    for (const s of ALL_STATUSES) {
      expect(isJobTerminal(s)).toBe(
        s === 'cancelled' || s === 'completed' || s === 'failed',
      )
    }
  })

  it('只有 queued/running 允许取消（协作取消，契约 §10.3）', () => {
    expect(canCancelJob('queued')).toBe(true)
    expect(canCancelJob('running')).toBe(true)
    for (const s of ['cancelling', 'cancelled', 'completed', 'failed'] as ResearchJobStatus[]) {
      expect(canCancelJob(s)).toBe(false)
    }
  })

  it('进度归一为 0–100 百分比并夹取边界', () => {
    expect(jobProgressPercent(job('running', 0.4))).toBe(40)
    expect(jobProgressPercent(job('queued', 0))).toBe(0)
    expect(jobProgressPercent(job('completed', 1))).toBe(100)
    expect(jobProgressPercent(job('running', -0.5))).toBe(0)
    expect(jobProgressPercent(job('running', 1.5))).toBe(100)
  })

  it('failed 是终态但可重试（服务端 failed → queued 重试语义）', () => {
    expect(isJobTerminal('failed')).toBe(true)
  })
})

describe('RWV2-41 activity helpers', () => {
  function j(overrides: Partial<ResearchJob>): ResearchJob {
    return { ...job('running'), ...overrides }
  }

  it('countActiveJobs 只计非终态（queued/running/cancelling；终态不计）', () => {
    const jobs = [
      j({ job_id: 'a', status: 'queued' }),
      j({ job_id: 'b', status: 'running' }),
      // cancelling 是向终态收敛的过渡但仍属进行中 → 计入徽标
      j({ job_id: 'c', status: 'cancelling' }),
      j({ job_id: 'd', status: 'cancelled' }),
      j({ job_id: 'e', status: 'completed' }),
      j({ job_id: 'f', status: 'failed' }),
    ]
    expect(countActiveJobs(jobs)).toBe(3)
    expect(countActiveJobs([])).toBe(0)
    expect(countActiveJobs(jobs.filter((x) => x.status === 'completed'))).toBe(0)
  })

  it('partitionAndSortJobs 分组稳定：Active=非终态、History=终态，均 created_at DESC/job_id DESC', () => {
    const jobs = [
      j({ job_id: 'old_done', status: 'completed', created_at: '2026-08-01T00:00:00Z' }),
      j({ job_id: 'new_run', status: 'running', created_at: '2026-08-03T00:00:00Z' }),
      j({ job_id: 'mid_queued', status: 'queued', created_at: '2026-08-02T00:00:00Z' }),
      j({ job_id: 'newest_fail', status: 'failed', created_at: '2026-08-04T00:00:00Z' }),
      // created_at 相同 → job_id DESC 决胜
      j({ job_id: 'b_tie', status: 'cancelled', created_at: '2026-08-05T00:00:00Z' }),
      j({ job_id: 'a_tie', status: 'cancelled', created_at: '2026-08-05T00:00:00Z' }),
    ]
    const { active, history } = partitionAndSortJobs(jobs)
    expect(active.map((x) => x.job_id)).toEqual(['new_run', 'mid_queued'])
    expect(history.map((x) => x.job_id)).toEqual(['b_tie', 'a_tie', 'newest_fail', 'old_done'])
  })

  it('jobStatusLabelKey 六态映射到任务导向英文 key', () => {
    expect(jobStatusLabelKey('queued')).toBe('research.activity.state.queued')
    expect(jobStatusLabelKey('running')).toBe('research.activity.state.running')
    expect(jobStatusLabelKey('cancelling')).toBe('research.activity.state.cancelling')
    expect(jobStatusLabelKey('cancelled')).toBe('research.activity.state.cancelled')
    expect(jobStatusLabelKey('completed')).toBe('research.activity.state.completed')
    expect(jobStatusLabelKey('failed')).toBe('research.activity.state.failed')
  })

  it('jobTypeLabelKey 已知类型映射 key；未知类型回退 raw job_type', () => {
    expect(jobTypeLabelKey('deep_compare')).toBe('research.activity.type.deepCompare')
    expect(jobTypeLabelKey('research_coverage')).toBe('research.activity.type.coverage')
    expect(jobTypeLabelKey('research_long')).toBe('research.activity.type.longResearch')
    expect(jobTypeLabelKey('research_extra_long')).toBe('research.activity.type.extraLongResearch')
    expect(jobTypeLabelKey('some_future_type')).toBe('some_future_type')
  })
})

// ── #1502 P7：阶段与执行状态投影（目标壳任务历史 + 旧壳任务卡） ──

function detailJob(overrides: Partial<ResearchJob> = {}): ResearchJob {
  return {
    job_id: 'job_7',
    project_id: 'p1',
    job_type: 'research_long',
    status: 'running',
    stage: null,
    progress: 0,
    model_id: 'm',
    generation_epoch: 1,
    retry_count: 0,
    last_error: null,
    result_ref: null,
    created_at: '2026-12-09T02:00:00Z',
    updated_at: '2026-12-09T02:00:00Z',
    ...overrides,
  }
}

describe('resolveJobStage（#1502 P7：阶段未知不猜）', () => {
  it('已知阶段：原样保留 raw，标记 known + recorded', () => {
    expect(resolveJobStage('per_doc_analysis')).toEqual({
      raw: 'per_doc_analysis',
      recorded: true,
      known: true,
    })
  })

  it('未记录的阶段（null/空串/undefined）：recorded=false，不猜成任何阶段', () => {
    for (const stage of [null, '', undefined] as const) {
      expect(resolveJobStage(stage)).toEqual({
        raw: null,
        recorded: false,
        known: false,
      })
    }
  })

  it('未知阶段词：原样展示（recorded=true, known=false），不改写成已知阶段', () => {
    expect(resolveJobStage('future_stage_v9')).toEqual({
      raw: 'future_stage_v9',
      recorded: true,
      known: false,
    })
  })

  it('词表覆盖四类 Job 的后端阶段（coverage/compare/hierarchy/mind_map）', () => {
    for (const stage of [
      'validate_manifest',
      'retrieval',
      'per_doc_evidence',
      'group_compare',
      'cross_group_merge',
      'per_doc_analysis',
      'group_synthesis',
      'final_draft',
      'verify_and_critic',
      'final_report',
      'render_report',
      'extract',
      'merge',
      'publish',
    ]) {
      expect(JOB_STAGE_NAMES).toContain(stage)
      expect(resolveJobStage(stage).known).toBe(true)
    }
  })

  it('mind_map 三阶段（extract/merge/publish）是已知词，不再被标成未知', () => {
    for (const stage of ['extract', 'merge', 'publish']) {
      expect(resolveJobStage(stage)).toEqual({ raw: stage, recorded: true, known: true })
    }
  })
})

describe('resolveJobExecution（#1502 P7：只呈现可证明的发送事实）', () => {
  it('Job 详情未带执行投影 → send=unknown 且 recorded=false（绝不下未发送结论）', () => {
    const view = resolveJobExecution(detailJob())
    expect(view.send).toBe('unknown')
    expect(view.recorded).toBe(false)
    expect(view.sendLabelKey).toBe('research.execution.send.unknown')
    expect(view.reason).toBe('unrecorded')
    expect(view.reasonLabelKey).toBe('research.execution.reason.unrecorded')
    expect(view.modelCalls).toBeNull()
    expect(view.usage).toBeNull()
  })

  it('投影缺失但 job.stage 有值 → stageKey 回退到 job.stage（阶段仍可展示）', () => {
    expect(resolveJobExecution(detailJob({ stage: 'group_synthesis' })).stageKey).toBe(
      'group_synthesis',
    )
  })

  it('携带 current 投影 → 逐字段呈现 sent/reason/calls/usage', () => {
    const view = resolveJobExecution({
      ...detailJob({ stage: 'per_doc_analysis' }),
      context_execution: {
        contract: 'context-execution-v1',
        current: {
          send: 'sent',
          reason: 'provider_rejected',
          model_calls: 2,
          usage: { input_tokens: 10, output_tokens: 4 },
          stage_key: 'per_doc_analysis',
        },
      },
    } as unknown as ResearchJob)
    expect(view.send).toBe('sent')
    expect(view.recorded).toBe(true)
    expect(view.sendLabelKey).toBe('research.execution.send.sent')
    expect(view.reason).toBe('provider_rejected')
    expect(view.isKnownReason).toBe(true)
    expect(view.modelCalls).toBe(2)
    expect(view.usage).toEqual({ inputTokens: 10, outputTokens: 4, estimated: false })
    expect(view.stageKey).toBe('per_doc_analysis')
  })

  it('畸形投影（字符串/数字/空对象/外来契约）：按未记录处理，不抛出', () => {
    for (const bad of ['nope', 42, {}, { contract: 'other-contract', current: {} }]) {
      const view = resolveJobExecution({
        stage: null,
        context_execution: bad,
      })
      expect(view.send).toBe('unknown')
      expect(view.recorded).toBe(false)
    }
  })
})
