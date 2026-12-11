/**
 * Coverage Job 状态纯函数（COV-09，契约 §6.3/§6.4/§12.2）。
 *
 * - ``target_coverage`` 计数由服务端从 target_results 推导，本模块只做
 *   展示层归并与防御性回退，不参与业务计算；
 * - outcome_unknown 是「可能已产生费用、禁止自动重发」的稳定表达，
 *   UI 必须给出人工提示与显式重试入口（§12.2）。
 */

import type {
  ResearchCoverageJobView,
  ResearchCoverageRelevanceVerdict,
  ResearchCoverageTargetCoverage,
  ResearchCoverageTargetProgress,
  ResearchJob,
} from './types'

/** Job failed 且关联 Generation outcome_unknown → 需要显式人工重试 */
export function isCoverageOutcomeUnknown(job: ResearchJob): boolean {
  const generation = job.coverage?.generation
  return job.status === 'failed' && generation?.state === 'outcome_unknown'
}

/** completed 且 render_report 已产出报告 Artifact → 报告可读 */
export function isCoverageReportAvailable(job: ResearchJob): boolean {
  return job.status === 'completed' && Boolean(job.coverage?.report_ref)
}

export interface CoverageTargetCounts {
  requested: number
  analyzed: number
  failed: number
  status: 'complete' | 'partial' | 'failed'
  /** P5 additive：未处理/处理中计数（旧记录缺省） */
  notProcessed?: number
  running?: number
}

/**
 * 目标覆盖计数：优先 P5 ``target_progress``（含未处理/处理中），其次
 * 服务端权威 ``target_coverage``；缺失时从 target_units/target_results
 * 防御性推导（旧记录只有 target_results）。
 */
export function targetCoverageCounts(
  job: ResearchJob,
): CoverageTargetCounts | null {
  const view = job.coverage
  if (!view) return null
  const fromProgress = targetCoverageCountsFromProgress(view)
  if (fromProgress) return fromProgress
  if (view.target_units && view.target_units.length > 0) {
    return coverageTargetCountsFromUnits(view.target_units)
  }
  if (view.target_coverage) return view.target_coverage
  const results = view.target_results
  if (!results || results.length === 0) return null
  const analyzed = results.filter((result) => result.status === 'analyzed').length
  const failed = results.length - analyzed
  return {
    requested: results.length,
    analyzed,
    failed,
    status:
      analyzed === results.length ? 'complete' : analyzed === 0 ? 'failed' : 'partial',
  }
}

/**
 * P5 ``target_progress`` 优先计数；缺失时回退 ``target_coverage``（不猜测）。
 */
export function targetCoverageCountsFromProgress(
  view: ResearchCoverageJobView | undefined,
): CoverageTargetCounts | null {
  const progress = view?.target_progress
  if (!progress) return (view?.target_coverage as ResearchCoverageTargetCoverage | undefined) ?? null
  return {
    requested: progress.requested,
    analyzed: progress.analyzed,
    failed: progress.failed,
    notProcessed: progress.not_processed,
    running: progress.running,
    status: coverageTargetStatusFromProgress(progress),
  }
}

function coverageTargetStatusFromProgress(
  progress: ResearchCoverageTargetProgress,
): CoverageTargetCounts['status'] {
  if (progress.running > 0 || progress.not_processed > 0) return 'partial'
  if (progress.requested > 0 && progress.analyzed === progress.requested) return 'complete'
  if (progress.analyzed === 0) return 'failed'
  return 'partial'
}

function coverageTargetCountsFromUnits(
  units: NonNullable<ResearchCoverageJobView['target_units']>,
): CoverageTargetCounts {
  const progress: ResearchCoverageTargetProgress = {
    requested: units.length,
    analyzed: 0,
    failed: 0,
    not_processed: 0,
    running: 0,
  }
  for (const unit of units) {
    // P10b：no_relevant_evidence 是 analyzed 的派生展示态，仍计入 analyzed
    if (unit.state === 'analyzed' || unit.state === 'no_relevant_evidence') progress.analyzed += 1
    else if (unit.state === 'failed') progress.failed += 1
    else if (unit.state === 'running') progress.running += 1
    else progress.not_processed += 1
  }
  return {
    requested: progress.requested,
    analyzed: progress.analyzed,
    failed: progress.failed,
    notProcessed: progress.not_processed,
    running: progress.running,
    status: coverageTargetStatusFromProgress(progress),
  }
}

/** verification_status 三态透传；未校验 → null（不猜测） */
export function coverageVerificationStatus(
  view: ResearchCoverageJobView | undefined,
): 'verified' | 'critic_issues' | 'degraded' | null {
  return view?.verification_status ?? null
}

// ── P8：逐篇目标事实行（§7.10 P8） ──

export type CoverageUnitState =
  | 'analyzed'
  | 'failed'
  | 'not_processed'
  | 'running'
  | 'no_relevant_evidence'
  | 'unrecorded'

/** 行来源：target_units（P5）→ target_results（旧记录）→ manifest（兜底） */
export type CoverageUnitSource = 'target_units' | 'target_results' | 'manifest'

/**
 * 逐篇事实行。三档来源严格按优先级回退，**不合并、不去重、不跨阶段
 * 回退**；``stateRecorded=false`` 表示该行状态本身没有后端逐篇事实记录
 * （manifest 兜底），UI 必须显示「未记录」，不得写成未处理/无命中。
 */
export interface CoverageUnitRow {
  key: string
  ordinal: number
  source: CoverageUnitSource
  sourceId: string
  documentId: string
  documentRevision: string
  state: CoverageUnitState
  stateRecorded: boolean
  failureCode: string | null
  failureReason: string | null
  /** reason 是否来自后端记录；旧 target_results 无 reason → false */
  reasonRecorded: boolean
  failureDetail: Record<string, number> | null
  citationCount: number | null
  evidenceState: 'citable' | 'no_citable_evidence' | 'unknown'
  chunkCount: number | null
  tokenEstimate: number | null
  /** P10b：逐篇相关性三态；旧 target_results/manifest 行无此事实 → null */
  relevanceVerdict: ResearchCoverageRelevanceVerdict | null
  relevanceReason: string | null
}

const KNOWN_UNIT_STATES: ReadonlySet<string> = new Set([
  'analyzed',
  'failed',
  'not_processed',
  'running',
  'no_relevant_evidence',
])

function normalizeUnitState(raw: string): CoverageUnitState {
  return KNOWN_UNIT_STATES.has(raw) ? (raw as CoverageUnitState) : 'unrecorded'
}

function coverageUnitRowsFromUnits(
  units: NonNullable<ResearchCoverageJobView['target_units']>,
): CoverageUnitRow[] {
  // ordinal 是提交序权威键；缺失时保持数组序（确定性）。sort 稳定，重复
  // ordinal 不会打乱输入顺序，也不做任何合并。
  const indexed = units.map((unit, index) => ({ unit, index }))
  indexed.sort((a, b) => {
    const left = Number.isFinite(a.unit.ordinal) ? a.unit.ordinal : a.index
    const right = Number.isFinite(b.unit.ordinal) ? b.unit.ordinal : b.index
    return left - right || a.index - b.index
  })
  return indexed.map(({ unit, index }) => ({
    key: `target_units:${unit.ordinal}:${unit.document_id}:${index}`,
    ordinal: Number.isFinite(unit.ordinal) ? unit.ordinal : index,
    source: 'target_units' as const,
    sourceId: unit.source_id,
    documentId: unit.document_id,
    documentRevision: unit.document_revision,
    state: normalizeUnitState(unit.state),
    stateRecorded: !(unit.state === 'not_processed' && unit.failure_reason === 'unrecorded'),
    failureCode: unit.failure_code,
    failureReason: unit.failure_reason,
    reasonRecorded: unit.failure_reason !== null,
    failureDetail: unit.failure_detail,
    citationCount: unit.citation_count,
    evidenceState: unit.evidence_state,
    chunkCount: unit.chunk_count,
    tokenEstimate: unit.token_estimate,
    relevanceVerdict: unit.relevance_verdict ?? null,
    relevanceReason: unit.relevance_reason ?? null,
  }))
}

function coverageUnitRowsFromResults(
  results: NonNullable<ResearchCoverageJobView['target_results']>,
): CoverageUnitRow[] {
  // 旧记录没有逐篇原因：状态是已记录的，原因显式标记未记录。
  const indexed = results.map((result, index) => ({ result, index }))
  indexed.sort((a, b) => {
    const doc = a.result.document_id.localeCompare(b.result.document_id)
    if (doc !== 0) return doc
    const rev = a.result.document_revision.localeCompare(b.result.document_revision)
    return rev !== 0 ? rev : a.index - b.index
  })
  return indexed.map(({ result, index }) => ({
    key: `target_results:${index}:${result.document_id}:${result.document_revision}`,
    ordinal: index,
    source: 'target_results' as const,
    sourceId: result.document_id,
    documentId: result.document_id,
    documentRevision: result.document_revision,
    state: result.status,
    stateRecorded: true,
    failureCode: result.failure_code,
    failureReason: null,
    reasonRecorded: false,
    failureDetail: null,
    citationCount: null,
    evidenceState: 'unknown' as const,
    chunkCount: null,
    tokenEstimate: null,
    // 旧 target_results 没有相关性事实：null = 不适用，不是 not_judged
    relevanceVerdict: null,
    relevanceReason: null,
  }))
}

function coverageUnitRowsFromManifest(
  entries: NonNullable<ResearchCoverageJobView['manifest']>['entries'],
): CoverageUnitRow[] {
  const indexed = entries.map((entry, index) => ({ entry, index }))
  const allOrdinal = entries.every((entry) => Number.isFinite(entry.ordinal))
  if (allOrdinal) {
    indexed.sort((a, b) => (a.entry.ordinal as number) - (b.entry.ordinal as number) || a.index - b.index)
  }
  return indexed.map(({ entry, index }) => ({
    key: `manifest:${entry.ordinal ?? index}:${entry.document_id}:${index}`,
    ordinal: Number.isFinite(entry.ordinal) ? (entry.ordinal as number) : index,
    source: 'manifest' as const,
    sourceId: entry.source_id,
    documentId: entry.document_id,
    documentRevision: entry.document_revision,
    state: 'unrecorded' as const,
    stateRecorded: false,
    failureCode: null,
    failureReason: null,
    reasonRecorded: false,
    failureDetail: null,
    citationCount: null,
    evidenceState: 'unknown' as const,
    chunkCount: null,
    tokenEstimate: null,
    relevanceVerdict: null,
    relevanceReason: null,
  }))
}

/** 逐篇事实行：target_units → target_results → manifest（空数据 → 空数组）。 */
export function coverageUnitRows(
  view: ResearchCoverageJobView | undefined,
): CoverageUnitRow[] {
  if (!view) return []
  if (view.target_units && view.target_units.length > 0) return coverageUnitRowsFromUnits(view.target_units)
  if (view.target_results && view.target_results.length > 0) return coverageUnitRowsFromResults(view.target_results)
  const entries = view.manifest?.entries
  if (entries && entries.length > 0) return coverageUnitRowsFromManifest(entries)
  return []
}

/** 逐篇状态 → target 汇总状态（供无 target_progress/target_coverage 时推导） */
export function coverageTargetStatusFromUnits(units: { state: string }[]): CoverageTargetCounts['status'] {
  // P10b：no_relevant_evidence 仍属于「已分析」（后端 target_progress 同口径）
  const analyzed = units.filter(
    (unit) => unit.state === 'analyzed' || unit.state === 'no_relevant_evidence',
  ).length
  if (units.some((unit) => unit.state === 'running' || unit.state === 'not_processed')) return 'partial'
  if (units.length > 0 && analyzed === units.length) return 'complete'
  if (analyzed === 0) return 'failed'
  return 'partial'
}

/** 状态 → i18n key（未知值 → null，由调用方显示原文+未知标记） */
export function coverageStateKey(state: string): string | null {
  switch (state) {
    case 'analyzed':
    // P10b：派生展示态仍是「已分析」；相关性由 relevance 标签单独表达
    case 'no_relevant_evidence':
      return 'research.coverage.unitState.analyzed'
    case 'failed':
      return 'research.coverage.unitState.failed'
    case 'not_processed':
      return 'research.coverage.unitState.notProcessed'
    case 'running':
      return 'research.coverage.unitState.running'
    case 'unrecorded':
      return 'research.coverage.unitState.unrecorded'
    default:
      return null
  }
}

/**
 * P10b：逐篇相关性三态（互斥）。
 *
 * - 仅 `target_units` 且状态为 analyzed/no_relevant_evidence 的行有相关性语义；
 * - `not_judged` 只表示「未判定/未知」，**不得**被渲染成未处理或无相关证据；
 * - 旧 target_results/manifest 行没有该事实 → null（不渲染相关性标签）。
 */
export function coverageRelevanceVerdict(
  row: CoverageUnitRow,
): ResearchCoverageRelevanceVerdict | null {
  if (row.source !== 'target_units') return null
  if (row.state !== 'analyzed' && row.state !== 'no_relevant_evidence') return null
  const verdict = row.relevanceVerdict
  if (verdict === 'relevant' || verdict === 'no_relevant_evidence' || verdict === 'not_judged') {
    return verdict
  }
  // state 已由后端派生为 no_relevant_evidence 时，即便旧字段缺失也不猜成
  // not_judged（派生状态本身就是通过校验的 no-evidence 结论）。
  if (row.state === 'no_relevant_evidence') return 'no_relevant_evidence'
  return null
}

/**
 * 稳定原因词表 → i18n key（未知 reason → null，由调用方显示原文）。
 *
 * 词表**严格对齐** P5 后端 `coverage/constants.py` 的有界派生值域：
 * `COVERAGE_RETRIEVAL_FAILURE_REASONS`、`COVERAGE_PER_DOC_FAILURE_REASONS`、
 * `COVERAGE_UNRECORDED_FAILURE_REASON`、`COVERAGE_ANALYSIS_NOT_STARTED_REASON`、
 * `COVERAGE_RETRIEVAL_NOT_STARTED_REASON`。P5 不产出 `provider_rejected` /
 * `unauthorized` / `not_observed`（后者是 submission acceptance_state，不是
 * 覆盖失败原因），故不映射——它们落到 default → null，由调用方显示原文。
 */
export function coverageReasonKey(reason: string | null | undefined): string | null {
  switch (reason) {
    case 'unrecorded':
      return 'research.coverage.reason.unrecorded'
    case 'analysis_not_started':
      return 'research.coverage.reason.analysisNotStarted'
    case 'retrieval_not_started':
      return 'research.coverage.reason.retrievalNotStarted'
    case 'no_available_chunks':
      return 'research.coverage.reason.noAvailableChunks'
    case 'chunk_count_exceeded':
      return 'research.coverage.reason.chunkCountExceeded'
    case 'octets_exceeded':
      return 'research.coverage.reason.octetsExceeded'
    case 'preload_budget_exceeded':
      return 'research.coverage.reason.preloadBudgetExceeded'
    case 'retrieval_not_ready':
      return 'research.coverage.reason.retrievalNotReady'
    case 'document_not_ready':
      return 'research.coverage.reason.documentNotReady'
    case 'input_budget_exceeded':
      return 'research.coverage.reason.inputBudgetExceeded'
    case 'output_budget_exhausted':
      return 'research.coverage.reason.outputBudgetExhausted'
    case 'a1_retry_failed':
      return 'research.coverage.reason.a1RetryFailed'
    case 'analysis_invalid':
      return 'research.coverage.reason.analysisInvalid'
    default:
      return null
  }
}
