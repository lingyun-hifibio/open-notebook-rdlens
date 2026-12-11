import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { CoverageJobDetails } from './CoverageJobDetails'
import { getCoverageReport } from '@/lib/research/api'
import { coverageReasonKey } from '@/lib/research/coverage'
import type { ResearchJob } from '@/lib/research/types'

// COV-09：Coverage Job 详情（§12.3）——stage/progress、requested/
// analyzed/failed、逐文档状态、verification_status、outcome_unknown
// 人工重试（§12.2）、固定 revision snapshot、最终报告与 Citation。

vi.mock('@/lib/research/api', () => ({
  saveResultFromResult: vi.fn(),
  getCoverageReport: vi.fn(),
}))

function job(overrides: Partial<ResearchJob> = {}): ResearchJob {
  return {
    job_id: 'job_cov',
    project_id: 'proj_1',
    job_type: 'research_coverage',
    status: 'queued',
    stage: null,
    progress: 0,
    model_id: 'm-local',
    generation_epoch: 1,
    retry_count: 0,
    last_error: null,
    result_ref: null,
    created_at: '2026-08-06T02:00:00Z',
    updated_at: '2026-08-06T02:00:00Z',
    ...overrides,
  }
}

function coverageJob(overrides: Partial<ResearchJob> = {}): ResearchJob {
  return job({
    status: 'running',
    stage: 'per_doc_analysis',
    progress: 0.5,
    coverage: {
      synthesis_scope: 'all_selected',
      contract_version: 'v1',
      execution_plan_version: 'v2',
      prompt_bundle_version: 'v1',
      generation_id: 'gen_1',
      stages: [
        { name: 'validate_manifest', status: 'completed' },
        { name: 'retrieval', status: 'completed' },
        { name: 'per_doc_analysis', status: 'running' },
      ],
      manifest: {
        entries: [
          { source_id: 'src-1', document_id: 'doc-1', document_revision: 'v1' },
          { source_id: 'src-2', document_id: 'doc-2', document_revision: 'v1' },
        ],
      },
      target_results: [
        { target_kind: 'source', document_id: 'doc-1', document_revision: 'v1', status: 'analyzed', failure_code: null },
        { target_kind: 'source', document_id: 'doc-2', document_revision: 'v1', status: 'failed', failure_code: 'document_unit_terminal' },
      ],
      target_coverage: { requested: 2, analyzed: 1, failed: 1, status: 'partial' },
      verification_status: 'critic_issues',
      critic_issues: [{ code: 'unsupported_claim' }],
    },
    ...overrides,
  })
}

const onRetry = vi.fn(async () => true)

describe('CoverageJobDetails', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('job 未回源（undefined）→ 同步中占位', () => {
    render(<CoverageJobDetails job={undefined} onRetry={onRetry} />)
    expect(screen.getByTestId('coverage-syncing')).toBeInTheDocument()
  })

  it('排队中：状态/stage 展示，无 target_results 时不渲染计数段', () => {
    render(<CoverageJobDetails job={job({ coverage: { synthesis_scope: 'all_selected', contract_version: 'v1', execution_plan_version: 'v2', prompt_bundle_version: 'v1', generation_id: 'gen_1' } })} onRetry={onRetry} />)
    expect(screen.getByTestId('coverage-status')).toHaveTextContent('queued')
    expect(screen.queryByTestId('coverage-target-coverage')).not.toBeInTheDocument()
  })

  it('运行中：stage/progress、requested/analyzed/failed、逐文档状态、verification、固定 snapshot', () => {
    render(<CoverageJobDetails job={coverageJob()} onRetry={onRetry} />)
    expect(screen.getByTestId('coverage-stage')).toHaveTextContent('per_doc_analysis')
    expect(screen.getByTestId('coverage-progress')).toBeInTheDocument()
    // 计数（文字表达，不只颜色）
    expect(screen.getByTestId('coverage-target-coverage')).toHaveTextContent('requested: 2')
    expect(screen.getByTestId('coverage-target-coverage')).toHaveTextContent('analyzed: 1')
    expect(screen.getByTestId('coverage-target-coverage')).toHaveTextContent('failed: 1')
    // 逐文档状态 + 失败原因码
    const doc2 = screen.getByTestId('coverage-target-doc-2')
    expect(doc2).toHaveTextContent('document_unit_terminal')
    // verification_status 文字
    expect(screen.getByTestId('coverage-verification')).toHaveTextContent(/critic_issues|Critic/i)
    // 固定 snapshot：提交时 revision
    const manifest = screen.getByTestId('coverage-manifest')
    expect(manifest).toHaveTextContent('src-1')
    expect(manifest).toHaveTextContent('revision: v1')
  })

  it('outcome_unknown：人工提示 + 确认计费风险后才重试', async () => {
    const unknownJob = coverageJob({
      status: 'failed',
      coverage: {
        ...coverageJob().coverage!,
        generation: { generation_id: 'gen_1', state: 'outcome_unknown', failure_code: null },
      },
    })
    render(<CoverageJobDetails job={unknownJob} onRetry={onRetry} />)
    expect(screen.getByTestId('coverage-outcome-unknown')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('coverage-retry-trigger'))
    expect(await screen.findByTestId('coverage-retry-description')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('coverage-retry-confirm'))
    expect(onRetry).toHaveBeenCalledWith('job_cov')
  })

  it('确定性 failed（非 outcome_unknown）：无重试入口', () => {
    const failedJob = coverageJob({
      status: 'failed',
      coverage: {
        ...coverageJob().coverage!,
        generation: { generation_id: 'gen_1', state: 'failed', failure_code: 'quota_exceeded' },
      },
    })
    render(<CoverageJobDetails job={failedJob} onRetry={onRetry} />)
    expect(screen.queryByTestId('coverage-retry-trigger')).not.toBeInTheDocument()
  })

  it('completed + report_ref：读取最终报告并渲染 markdown 与 Citation', async () => {
    vi.mocked(getCoverageReport).mockResolvedValue({
      job_id: 'job_cov',
      generation_id: 'gen_1',
      status: 'completed',
      verification_status: 'critic_issues',
      report: { ref: 'job_cov-covreport', markdown: '# Coverage Report\n\n结论正文' },
      citations: [
        {
          canonical_citation_id: 'cid-1',
          snapshot: {
            citation_id: 1, claim: '结论引用', doc_id: 'doc-1', doc_version: 'v1',
            page_idx: 0, original_text: '原文', citation_type: 'direct', confidence: 'high',
          },
        },
      ],
      target_coverage: { requested: 2, analyzed: 1, failed: 1, status: 'partial' },
      manifest: { entries: [{ source_id: 'src-1', document_id: 'doc-1', document_revision: 'v1' }] },
    })
    const completed = coverageJob({
      status: 'completed',
      progress: 1,
      coverage: { ...coverageJob().coverage!, report_ref: 'job_cov-covreport' },
    })
    render(<CoverageJobDetails job={completed} onRetry={onRetry} />)
    expect(await screen.findByText('结论正文')).toBeInTheDocument()
    expect(screen.getByText('结论引用')).toBeInTheDocument()
    expect(getCoverageReport).toHaveBeenCalledWith('proj_1', 'job_cov')
  })
})

// ── P8：逐篇目标事实（target_units → target_results → manifest） ──

function unitsCoverage(overrides: Partial<NonNullable<ResearchJob['coverage']>> = {}) {
  return {
    ...coverageJob().coverage!,
    target_units: [
      {
        ordinal: 0, source_id: 'src-1', document_id: 'doc-ok', document_revision: 'v1',
        state: 'analyzed' as const, failure_code: null, failure_reason: null, failure_detail: null,
        citation_count: 2, evidence_state: 'citable' as const, chunk_count: 3, token_estimate: 100,
        relevance_verdict: 'relevant' as const, relevance_reason: null,
      },
      {
        ordinal: 1, source_id: 'src-2', document_id: 'doc-empty', document_revision: 'v1',
        state: 'analyzed' as const, failure_code: null, failure_reason: null, failure_detail: null,
        citation_count: 0, evidence_state: 'no_citable_evidence' as const, chunk_count: 1, token_estimate: 50,
        relevance_verdict: 'relevant' as const, relevance_reason: null,
      },
      {
        ordinal: 2, source_id: 'src-3', document_id: 'doc-failed', document_revision: 'v2',
        state: 'failed' as const, failure_code: 'target_failed', failure_reason: 'output_budget_exhausted',
        failure_detail: { output_tokens: 4096 }, citation_count: null, evidence_state: 'unknown' as const,
        chunk_count: 5, token_estimate: 800,
      },
      {
        ordinal: 3, source_id: 'src-4', document_id: 'doc-not-ready', document_revision: 'v1',
        state: 'not_processed' as const, failure_code: 'document_not_ready', failure_reason: 'document_not_ready',
        failure_detail: null, citation_count: null, evidence_state: 'unknown' as const, chunk_count: null, token_estimate: null,
      },
      {
        ordinal: 4, source_id: 'src-5', document_id: 'doc-running', document_revision: 'v1',
        state: 'running' as const, failure_code: null, failure_reason: null, failure_detail: null,
        citation_count: null, evidence_state: 'unknown' as const, chunk_count: null, token_estimate: null,
      },
    ],
    target_progress: { requested: 5, analyzed: 2, failed: 1, not_processed: 1, running: 1 },
    ...overrides,
  }
}

describe('CoverageJobDetails P8 逐篇事实', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('target_units：已分析（有引用/零引用）与失败原因分开展示', () => {
    render(<CoverageJobDetails job={coverageJob({ coverage: unitsCoverage() })} onRetry={onRetry} />)
    // i18n 在单测里未初始化，t() 返回 key：断言「选对了哪个词条」
    expect(screen.getByTestId('coverage-target-evidence-doc-ok')).toHaveTextContent(
      'research.coverage.evidence.withCitations',
    )
    const empty = screen.getByTestId('coverage-target-doc-empty')
    expect(empty).toHaveTextContent('research.coverage.evidence.noCitable')
    expect(empty.textContent ?? '').not.toMatch(/no match|not found|无命中/i)
    const failed = screen.getByTestId('coverage-target-doc-failed')
    expect(failed).toHaveTextContent('research.coverage.analysisFailed')
    // failure_code 只作码展示，不当作原因文案
    expect(failed).toHaveTextContent('target_failed')
    expect(screen.getByTestId('coverage-target-reason-doc-failed').textContent).not.toContain('research.coverage.reason.unknown')
    expect(screen.getByTestId('coverage-target-reason-doc-not-ready')).toHaveTextContent(
      'research.coverage.notProcessed',
    )
    expect(screen.getByTestId('coverage-target-doc-running')).toHaveTextContent(
      'research.coverage.unitState.running',
    )
  })

  it('target_units 优先：不再渲染 target_results 的旧行', () => {
    const view = unitsCoverage({
      target_results: [{ target_kind: 'source', document_id: 'doc-legacy', document_revision: 'v1', status: 'analyzed', failure_code: null }],
    })
    render(<CoverageJobDetails job={coverageJob({ coverage: view })} onRetry={onRetry} />)
    expect(screen.queryByTestId('coverage-target-doc-legacy')).not.toBeInTheDocument()
    expect(screen.getByTestId('coverage-target-doc-ok')).toBeInTheDocument()
  })

  it('旧 target_results：状态可见，原因显式“无法确认”且不伪造原因', () => {
    render(<CoverageJobDetails job={coverageJob()} onRetry={onRetry} />)
    const doc2 = screen.getByTestId('coverage-target-doc-2')
    expect(doc2).toHaveTextContent('document_unit_terminal')
    expect(screen.getByTestId('coverage-target-reason-doc-2')).toHaveTextContent(
      'research.coverage.oldRecordReason',
    )
    expect(doc2.textContent ?? '').not.toMatch(/budget|not ready/i)
  })

  it('manifest 兜底：显式“未记录”，不得显示为未处理/未命中', () => {
    const view = coverageJob().coverage!
    render(<CoverageJobDetails job={coverageJob({ coverage: { ...view, target_results: [], manifest: view.manifest } })} onRetry={onRetry} />)
    const row = screen.getByTestId('coverage-target-doc-1')
    expect(row).toHaveTextContent('research.coverage.unitState.unrecorded')
    expect(row).toHaveTextContent('research.coverage.unrecordedHint')
    expect(row.textContent ?? '').not.toMatch(/notProcessed|no match|not found/i)
  })

  it('未知 reason / 未知 state：原文 + 未知标记', () => {
    const view = unitsCoverage({
      target_units: [
        {
          ordinal: 0, source_id: 'src-x', document_id: 'doc-x', document_revision: 'v1',
          state: 'failed' as const, failure_code: 'x', failure_reason: 'some_new_reason', failure_detail: null,
          citation_count: null, evidence_state: 'unknown' as const, chunk_count: null, token_estimate: null,
        },
      ],
    })
    render(<CoverageJobDetails job={coverageJob({ coverage: view })} onRetry={onRetry} />)
    const row = screen.getByTestId('coverage-target-doc-x')
    expect(row).toHaveTextContent('research.coverage.analysisFailed')
    // 未知原因不能被静默吃成已知词条（coverageReasonKey 单测保证 null）
    expect(coverageReasonKey('some_new_reason')).toBeNull()
  })

  it('计数段包含未处理/处理中（target_progress 优先）', () => {
    render(<CoverageJobDetails job={coverageJob({ coverage: unitsCoverage() })} onRetry={onRetry} />)
    const counts = screen.getByTestId('coverage-target-coverage')
    expect(counts).toHaveTextContent('requested: 5')
    expect(counts).toHaveTextContent('analyzed: 2')
    expect(counts).toHaveTextContent('research.coverage.notProcessedCount')
    expect(counts).toHaveTextContent('research.coverage.runningCount')
  })

  it('执行事实槽：提供时渲染在卡内，缺失时不渲染空段', () => {
    const { rerender } = render(
      <CoverageJobDetails job={coverageJob({ coverage: unitsCoverage() })} onRetry={onRetry} executionFactsSlot={<span data-testid="exec-facts">facts</span>} />,
    )
    expect(screen.getByTestId('coverage-execution-facts')).toContainElement(screen.getByTestId('exec-facts'))
    rerender(<CoverageJobDetails job={coverageJob({ coverage: unitsCoverage() })} onRetry={onRetry} />)
    expect(screen.queryByTestId('coverage-execution-facts')).not.toBeInTheDocument()
  })
})

describe('CoverageJobDetails P10b 逐篇相关性三态', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  function row(overrides: Record<string, unknown>) {
    return {
      ordinal: 0, source_id: 'src-x', document_id: 'doc-x', document_revision: 'v1',
      state: 'analyzed' as const, failure_code: null, failure_reason: null, failure_detail: null,
      citation_count: null, evidence_state: 'unknown' as const, chunk_count: null, token_estimate: null,
      ...overrides,
    }
  }

  it('no_relevant_evidence：徽标仍为已分析，补充「已查无相关证据」且 tooltip=原因', () => {
    const view = unitsCoverage({
      target_units: [
        row({
          document_id: 'doc-none',
          state: 'no_relevant_evidence' as const,
          citation_count: 0,
          evidence_state: 'no_citable_evidence',
          relevance_verdict: 'no_relevant_evidence',
          relevance_reason: '问题与该文档主题无关',
        }) as never,
      ],
    })
    render(<CoverageJobDetails job={coverageJob({ coverage: view })} onRetry={onRetry} />)
    const line = screen.getByTestId('coverage-target-doc-none')
    expect(line).toHaveTextContent('research.coverage.unitState.analyzed')
    const relevance = screen.getByTestId('coverage-target-relevance-doc-none')
    expect(relevance).toHaveTextContent('research.coverage.relevance.noRelevantEvidence')
    expect(relevance).toHaveAttribute('title', 'research.coverage.relevance.reasonTooltip')
    // 互斥：不得同时出现未判定或未处理，也不重复渲染零引用证据文案
    expect(line.textContent ?? '').not.toContain('research.coverage.relevance.notJudged')
    expect(line.textContent ?? '').not.toContain('research.coverage.unitState.notProcessed')
    expect(line.textContent ?? '').not.toContain('research.coverage.evidence.noCitable')
  })

  it('not_judged：显示「未判定/未知」，不得渲染成未处理或无相关证据', () => {
    const view = unitsCoverage({
      target_units: [
        row({ document_id: 'doc-old', relevance_verdict: 'not_judged', relevance_reason: null }) as never,
      ],
    })
    render(<CoverageJobDetails job={coverageJob({ coverage: view })} onRetry={onRetry} />)
    const line = screen.getByTestId('coverage-target-doc-old')
    const relevance = screen.getByTestId('coverage-target-relevance-doc-old')
    expect(relevance).toHaveTextContent('research.coverage.relevance.notJudged')
    expect(relevance).not.toHaveAttribute('title')
    expect(line.textContent ?? '').not.toContain('research.coverage.relevance.noRelevantEvidence')
    expect(line.textContent ?? '').not.toContain('research.coverage.unitState.notProcessed')
  })

  it('relevant 保持既有语义（零引用沿用 noCitable），不渲染相关性标签', () => {
    render(<CoverageJobDetails job={coverageJob({ coverage: unitsCoverage() })} onRetry={onRetry} />)
    const empty = screen.getByTestId('coverage-target-doc-empty')
    expect(empty).toHaveTextContent('research.coverage.evidence.noCitable')
    expect(screen.queryByTestId('coverage-target-relevance-doc-empty')).not.toBeInTheDocument()
    expect(screen.queryByTestId('coverage-target-relevance-doc-ok')).not.toBeInTheDocument()
  })

  it('旧 target_results 无相关性事实：不渲染相关性标签', () => {
    render(<CoverageJobDetails job={coverageJob()} onRetry={onRetry} />)
    expect(screen.queryByTestId('coverage-target-relevance-doc-2')).not.toBeInTheDocument()
    expect(screen.getByTestId('coverage-target-doc-2')).toHaveTextContent('research.coverage.oldRecordReason')
  })
})
