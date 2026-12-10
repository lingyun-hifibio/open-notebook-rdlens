import { describe, expect, it } from 'vitest'
import {
  coverageVerificationStatus,
  isCoverageOutcomeUnknown,
  isCoverageReportAvailable,
  targetCoverageCounts,
} from './coverage'
import type { ResearchCoverageJobView, ResearchJob } from './types'

// COV-09：Coverage 状态纯函数（契约 §6.3/§6.4/§12.2）——outcome_unknown
// 的稳定表达、报告可读门禁、target_coverage 计数与 verification_status。

function job(overrides: Partial<ResearchJob> = {}): ResearchJob {
  return {
    job_id: 'job_1',
    project_id: 'proj_1',
    job_type: 'research_coverage',
    status: 'queued',
    stage: null,
    progress: 0,
    model_id: null,
    generation_epoch: 1,
    retry_count: 0,
    last_error: null,
    result_ref: null,
    created_at: '2026-08-06T02:00:00Z',
    updated_at: '2026-08-06T02:00:00Z',
    ...overrides,
  }
}

function coverage(overrides: Partial<ResearchCoverageJobView> = {}): ResearchCoverageJobView {
  return {
    synthesis_scope: 'all_selected',
    contract_version: 'v1',
    execution_plan_version: 'v2',
    prompt_bundle_version: 'v1',
    generation_id: 'gen_1',
    ...overrides,
  }
}

describe('isCoverageOutcomeUnknown', () => {
  it('Job failed + Generation outcome_unknown → true（需人工重试）', () => {
    const j = job({
      status: 'failed',
      coverage: coverage({ generation: { generation_id: 'gen_1', state: 'outcome_unknown', failure_code: null } }),
    })
    expect(isCoverageOutcomeUnknown(j)).toBe(true)
  })

  it('确定性 failed（非 outcome_unknown）→ false', () => {
    const j = job({
      status: 'failed',
      coverage: coverage({ generation: { generation_id: 'gen_1', state: 'failed', failure_code: 'quota_exceeded' } }),
    })
    expect(isCoverageOutcomeUnknown(j)).toBe(false)
  })

  it('queued/running → false', () => {
    const j = job({ status: 'running', coverage: coverage() })
    expect(isCoverageOutcomeUnknown(j)).toBe(false)
  })

  it('无 coverage 段 → false（非 Coverage Job 防御）', () => {
    expect(isCoverageOutcomeUnknown(job({ status: 'failed' }))).toBe(false)
  })
})

describe('isCoverageReportAvailable', () => {
  it('completed + report_ref → true', () => {
    const j = job({ status: 'completed', coverage: coverage({ report_ref: 'job_1-covreport' }) })
    expect(isCoverageReportAvailable(j)).toBe(true)
  })

  it('completed 但无 report_ref → false（render 未完成）', () => {
    expect(isCoverageReportAvailable(job({ status: 'completed', coverage: coverage() }))).toBe(false)
  })

  it('running 有 report_ref → false', () => {
    const j = job({ status: 'running', coverage: coverage({ report_ref: 'job_1-covreport' }) })
    expect(isCoverageReportAvailable(j)).toBe(false)
  })
})

describe('targetCoverageCounts', () => {
  it('优先使用服务端 target_coverage（完整/partial/failed 映射）', () => {
    const j = job({
      coverage: coverage({
        target_coverage: { requested: 5, analyzed: 4, failed: 1, status: 'partial' },
      }),
    })
    expect(targetCoverageCounts(j)).toEqual({ requested: 5, analyzed: 4, failed: 1, status: 'partial' })
  })

  it('无 target_coverage 时从 target_results 推导（analyzed+failed=requested）', () => {
    const j = job({
      coverage: coverage({
        target_results: [
          { target_kind: 'source', document_id: 'doc-1', document_revision: 'v1', status: 'analyzed', failure_code: null },
          { target_kind: 'source', document_id: 'doc-2', document_revision: 'v1', status: 'failed', failure_code: 'document_unit_terminal' },
        ],
      }),
    })
    expect(targetCoverageCounts(j)).toEqual({ requested: 2, analyzed: 1, failed: 1, status: 'partial' })
  })

  it('全部 analyzed → complete；全部 failed → failed', () => {
    const all = job({
      coverage: coverage({
        target_results: [
          { target_kind: 'source', document_id: 'doc-1', document_revision: 'v1', status: 'analyzed', failure_code: null },
        ],
      }),
    })
    expect(targetCoverageCounts(all)!.status).toBe('complete')
    const none = job({
      coverage: coverage({
        target_results: [
          { target_kind: 'source', document_id: 'doc-1', document_revision: 'v1', status: 'failed', failure_code: 'document_unit_terminal' },
        ],
      }),
    })
    expect(targetCoverageCounts(none)!.status).toBe('failed')
  })

  it('无任何数据 → null（不猜测）', () => {
    expect(targetCoverageCounts(job({ coverage: coverage() }))).toBeNull()
  })
})

describe('coverageVerificationStatus', () => {
  it('三态透传', () => {
    expect(coverageVerificationStatus(coverage({ verification_status: 'verified' }))).toBe('verified')
    expect(coverageVerificationStatus(coverage({ verification_status: 'critic_issues' }))).toBe('critic_issues')
    expect(coverageVerificationStatus(coverage({ verification_status: 'degraded' }))).toBe('degraded')
  })

  it('未校验 → null', () => {
    expect(coverageVerificationStatus(coverage())).toBeNull()
  })
})

// ── P8：逐篇目标事实行（target_units → target_results → manifest） ──

import {
  coverageReasonKey,
  coverageRelevanceVerdict,
  coverageStateKey,
  coverageTargetStatusFromUnits,
  coverageUnitRows,
  targetCoverageCountsFromProgress,
} from './coverage'
import type { ResearchCoverageTargetUnit } from './types'

function unit(overrides: Partial<ResearchCoverageTargetUnit> = {}): ResearchCoverageTargetUnit {
  return {
    ordinal: 0,
    source_id: 'src-1',
    document_id: 'doc-1',
    document_revision: 'v1',
    state: 'analyzed',
    failure_code: null,
    failure_reason: null,
    failure_detail: null,
    citation_count: 2,
    evidence_state: 'citable',
    chunk_count: 3,
    token_estimate: 1200,
    relevance_verdict: 'relevant',
    relevance_reason: null,
    ...overrides,
  }
}

describe('coverageUnitRows', () => {
  it('target_units 优先于 target_results 与 manifest，且按 ordinal 稳定排序', () => {
    const view = coverage({
      target_units: [
        unit({ ordinal: 2, document_id: 'doc-c', state: 'not_processed', failure_reason: 'document_not_ready', failure_code: 'document_not_ready', citation_count: null, evidence_state: 'unknown' }),
        unit({ ordinal: 1, document_id: 'doc-b', state: 'failed', failure_reason: 'output_budget_exhausted', failure_code: 'target_failed', citation_count: 0, evidence_state: 'no_citable_evidence' }),
      ],
      target_results: [
        { target_kind: 'source', document_id: 'doc-legacy', document_revision: 'v1', status: 'analyzed', failure_code: null },
      ],
      manifest: { entries: [{ source_id: 'src-m', document_id: 'doc-manifest', document_revision: 'v1' }] },
    })
    const rows = coverageUnitRows(view)
    expect(rows.map(r => r.documentId)).toEqual(['doc-b', 'doc-c'])
    expect(rows.every(r => r.source === 'target_units')).toBe(true)
  })

  it('不合并、不去重：同一 document 多条 unit 各占一行', () => {
    const view = coverage({
      target_units: [
        unit({ ordinal: 0, source_id: 'src-1', document_id: 'doc-dup' }),
        unit({ ordinal: 1, source_id: 'src-2', document_id: 'doc-dup', citation_count: 1 }),
      ],
    })
    const rows = coverageUnitRows(view)
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r.sourceId)).toEqual(['src-1', 'src-2'])
  })

  it('全态透传：analyzed/failed/not_processed/running 与后端 unrecorded 占位', () => {
    const view = coverage({
      target_units: [
        unit({ ordinal: 0, state: 'analyzed', citation_count: 0, evidence_state: 'no_citable_evidence' }),
        unit({ ordinal: 1, state: 'failed', failure_reason: 'analysis_invalid', failure_code: 'invalid_output', citation_count: null, evidence_state: 'unknown' }),
        unit({ ordinal: 2, state: 'not_processed', failure_reason: 'retrieval_not_ready', failure_code: 'retrieval_not_ready', citation_count: null, evidence_state: 'unknown' }),
        unit({ ordinal: 3, state: 'running', citation_count: null, evidence_state: 'unknown' }),
        unit({ ordinal: 4, state: 'not_processed', failure_reason: 'unrecorded', failure_code: 'unrecorded', citation_count: null, evidence_state: 'unknown' }),
      ],
    })
    const rows = coverageUnitRows(view)
    expect(rows.map(r => r.state)).toEqual(['analyzed', 'failed', 'not_processed', 'running', 'not_processed'])
    expect(rows[0].evidenceState).toBe('no_citable_evidence')
    expect(rows[0].citationCount).toBe(0)
    expect(rows[1].failureReason).toBe('analysis_invalid')
    expect(rows[4].failureReason).toBe('unrecorded')
  })

  it('P10b 派生态 no_relevant_evidence 透传（仍属于已分析）', () => {
    const view = coverage({
      target_units: [
        unit({
          ordinal: 0,
          document_id: 'doc-none',
          state: 'no_relevant_evidence',
          citation_count: 0,
          evidence_state: 'no_citable_evidence',
          relevance_verdict: 'no_relevant_evidence',
          relevance_reason: '问题与该文档主题无关',
        }),
      ],
    })
    const rows = coverageUnitRows(view)
    expect(rows[0].state).toBe('no_relevant_evidence')
    expect(rows[0].relevanceVerdict).toBe('no_relevant_evidence')
    expect(rows[0].relevanceReason).toBe('问题与该文档主题无关')
  })

  it('旧 target_results 回退：state 已记录但 reason 未记录（不伪造原因）', () => {
    const view = coverage({
      target_results: [
        { target_kind: 'source', document_id: 'doc-2', document_revision: 'v1', status: 'failed', failure_code: 'document_unit_terminal' },
        { target_kind: 'source', document_id: 'doc-1', document_revision: 'v1', status: 'analyzed', failure_code: null },
      ],
    })
    const rows = coverageUnitRows(view)
    expect(rows.map(r => r.documentId)).toEqual(['doc-1', 'doc-2'])
    expect(rows.map(r => r.state)).toEqual(['analyzed', 'failed'])
    expect(rows.every(r => r.source === 'target_results')).toBe(true)
    expect(rows.every(r => r.reasonRecorded === false)).toBe(true)
    expect(rows[1].failureCode).toBe('document_unit_terminal')
    expect(rows[1].evidenceState).toBe('unknown')
    // P10b：旧记录没有相关性事实 → null（不适用），不伪造 not_judged
    expect(rows.every(r => r.relevanceVerdict === null)).toBe(true)
  })

  it('manifest 兜底：显式 unrecorded（不是未处理/未命中）', () => {
    const view = coverage({
      manifest: { entries: [{ source_id: 'src-1', document_id: 'doc-1', document_revision: 'v1' }] },
    })
    const rows = coverageUnitRows(view)
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe('unrecorded')
    expect(rows[0].reasonRecorded).toBe(false)
    expect(rows[0].failureReason).toBeNull()
    expect(rows[0].source).toBe('manifest')
    expect(rows[0].relevanceVerdict).toBeNull()
  })

  it('无任何数据 → 空行（不生成 0 篇占位）', () => {
    expect(coverageUnitRows(coverage())).toEqual([])
    expect(coverageUnitRows(undefined)).toEqual([])
  })
})

describe('coverageTargetStatusFromUnits', () => {
  it('有 running/not_processed → partial；全 analyzed → complete；全 failed → failed', () => {
    expect(coverageTargetStatusFromUnits([unit({ state: 'running', citation_count: null, evidence_state: 'unknown' })])).toBe('partial')
    expect(coverageTargetStatusFromUnits([unit(), unit({ ordinal: 1 })])).toBe('complete')
    expect(coverageTargetStatusFromUnits([unit({ state: 'failed' }), unit({ ordinal: 1, state: 'failed' })])).toBe('failed')
  })

  it('P10b：no_relevant_evidence 计入 analyzed（全派生态 → complete）', () => {
    expect(coverageTargetStatusFromUnits([
      unit({ state: 'no_relevant_evidence', relevance_verdict: 'no_relevant_evidence', citation_count: 0, evidence_state: 'no_citable_evidence' }),
      unit({ ordinal: 1 }),
    ])).toBe('complete')
  })
})

describe('P10b 逐篇相关性三态', () => {
  it('target_units 三态 verdict/reason 原样透传，且互斥映射', () => {
    const view = coverage({
      target_units: [
        unit({ ordinal: 0, document_id: 'doc-rel', relevance_verdict: 'relevant' }),
        unit({
          ordinal: 1,
          document_id: 'doc-none',
          state: 'no_relevant_evidence',
          citation_count: 0,
          evidence_state: 'no_citable_evidence',
          relevance_verdict: 'no_relevant_evidence',
          relevance_reason: 'no match',
        }),
        unit({ ordinal: 2, document_id: 'doc-old', relevance_verdict: 'not_judged', relevance_reason: null }),
      ],
    })
    const rows = coverageUnitRows(view)
    expect(rows.map(r => r.relevanceVerdict)).toEqual(['relevant', 'no_relevant_evidence', 'not_judged'])
    expect(rows[1].relevanceReason).toBe('no match')
    expect(rows.map(r => coverageRelevanceVerdict(r))).toEqual([
      'relevant',
      'no_relevant_evidence',
      'not_judged',
    ])
  })

  it('not_judged 与 no_relevant_evidence 互斥：不得互相冒充', () => {
    const view = coverage({
      target_units: [
        unit({ ordinal: 0, document_id: 'doc-old', relevance_verdict: 'not_judged' }),
        unit({
          ordinal: 1,
          document_id: 'doc-none',
          state: 'no_relevant_evidence',
          citation_count: 0,
          evidence_state: 'no_citable_evidence',
          relevance_verdict: 'no_relevant_evidence',
        }),
      ],
    })
    const [judged, none] = coverageUnitRows(view)
    expect(coverageRelevanceVerdict(judged)).toBe('not_judged')
    expect(coverageRelevanceVerdict(none)).toBe('no_relevant_evidence')
  })

  it('非 analyzed 行/旧来源不渲染相关性（null）', () => {
    const failedView = coverage({
      target_units: [
        unit({ state: 'failed', relevance_verdict: 'not_judged' }),
      ],
    })
    expect(coverageRelevanceVerdict(coverageUnitRows(failedView)[0])).toBeNull()
    const legacy = coverage({
      target_results: [
        { target_kind: 'source', document_id: 'doc-2', document_revision: 'v1', status: 'analyzed', failure_code: null },
      ],
    })
    expect(coverageRelevanceVerdict(coverageUnitRows(legacy)[0])).toBeNull()
  })
})

describe('targetCoverageCountsFromProgress', () => {
  it('target_progress 优先于 target_coverage，并带上 not_processed/running', () => {
    const view = coverage({
      target_progress: { requested: 4, analyzed: 1, failed: 1, not_processed: 1, running: 1 },
      target_coverage: { requested: 4, analyzed: 3, failed: 1, status: 'partial' },
    })
    expect(targetCoverageCountsFromProgress(view)).toEqual({
      requested: 4,
      analyzed: 1,
      failed: 1,
      notProcessed: 1,
      running: 1,
      status: 'partial',
    })
  })

  it('无 target_progress 时回退 target_coverage 基线', () => {
    const view = coverage({ target_coverage: { requested: 2, analyzed: 2, failed: 0, status: 'complete' } })
    expect(targetCoverageCountsFromProgress(view)).toEqual({
      requested: 2,
      analyzed: 2,
      failed: 0,
      status: 'complete',
    })
  })
})

describe('coverageStateKey / coverageReasonKey', () => {
  it('四态与 unrecorded 映射 i18n key', () => {
    expect(coverageStateKey('analyzed')).toBe('research.coverage.unitState.analyzed')
    expect(coverageStateKey('failed')).toBe('research.coverage.unitState.failed')
    expect(coverageStateKey('not_processed')).toBe('research.coverage.unitState.notProcessed')
    expect(coverageStateKey('running')).toBe('research.coverage.unitState.running')
    expect(coverageStateKey('unrecorded')).toBe('research.coverage.unitState.unrecorded')
    // P10b：派生态 no_relevant_evidence 的徽标仍为「已分析」，由相关性标签补充语义
    expect(coverageStateKey('no_relevant_evidence')).toBe('research.coverage.unitState.analyzed')
  })

  it('已知 reason 映射本地化 key；未知 reason → null（原文兜底）', () => {
    expect(coverageReasonKey('output_budget_exhausted')).toBe('research.coverage.reason.outputBudgetExhausted')
    expect(coverageReasonKey('document_not_ready')).toBe('research.coverage.reason.documentNotReady')
    expect(coverageReasonKey('unrecorded')).toBe('research.coverage.reason.unrecorded')
    expect(coverageReasonKey('some_new_reason')).toBeNull()
    expect(coverageReasonKey(null)).toBeNull()
  })

  // #1502 P8 修复：[Low] 词表严格对齐 P5 有界值域——这些值 P5 从不产出
  // （not_observed 是 submission acceptance_state），必须落原文兜底而非伪映射。
  it('P5 不产出的 reason → null（显示原文，不伪造本地化）', () => {
    expect(coverageReasonKey('provider_rejected')).toBeNull()
    expect(coverageReasonKey('unauthorized')).toBeNull()
    expect(coverageReasonKey('not_observed')).toBeNull()
  })
})
