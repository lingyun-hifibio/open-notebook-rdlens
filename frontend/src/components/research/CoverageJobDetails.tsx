'use client'

import { useState, type ReactNode } from 'react'
import { useTranslation } from '@/lib/hooks/use-translation'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { MarkdownRenderer } from '@/components/ui/markdown-renderer'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { ResearchCitationList } from './ResearchCitationList'
import {
  coverageReasonKey,
  coverageRelevanceVerdict,
  coverageStateKey,
  coverageUnitRows,
  coverageVerificationStatus,
  isCoverageOutcomeUnknown,
  isCoverageReportAvailable,
  targetCoverageCounts,
  type CoverageUnitRow,
} from '@/lib/research/coverage'
import { jobProgressPercent, jobStatusLabelKey } from '@/lib/research/jobs'
import { useCoverageReport } from '@/lib/hooks/use-coverage-report'
import type {
  ResearchCitationDisplayItem,
  ResearchCoverageCitation,
  ResearchJob,
} from '@/lib/research/types'

/**
 * COV-09：Coverage Job 详情（§12.3）——Chat 任务卡与 Jobs 页共用。
 *
 * 展示 stage/progress、requested/analyzed/failed、逐 Source 状态与
 * 固定 revision snapshot、verification_status（verified/critic_issues/
 * degraded）、partial/failed/outcome_unknown 文字状态；outcome_unknown
 * 给人工提示 + 显式重试（确认计费风险，§12.2）；completed 后读取
 * 最终报告与规范化 Citation（§12.1）。
 *
 * 所有状态都有文字表达，不只依赖颜色（验收标准）；固定 snapshot 来自
 * 提交时的 Manifest（当前选择变化不影响历史任务，§12.3）。
 */

const STAGE_STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  completed: 'default',
  running: 'secondary',
  failed: 'destructive',
}

const VERIFICATION_KEYS: Record<string, string> = {
  verified: 'research.coverage.verificationVerified',
  critic_issues: 'research.coverage.verificationCriticIssues',
  degraded: 'research.coverage.verificationDegraded',
}

const COVERAGE_STATUS_KEYS: Record<string, string> = {
  complete: 'research.coverage.status.complete',
  partial: 'research.coverage.status.partial',
  failed: 'research.coverage.status.failed',
}

/** #307：coverage/compare 报告 Citation → 展示条目（复用） */
export function toDisplayItem(citation: ResearchCoverageCitation): ResearchCitationDisplayItem {
  const snapshot = citation.snapshot
  const pageIdx = typeof snapshot.page_idx === 'number' ? snapshot.page_idx : null
  return {
    citation_id: citation.canonical_citation_id,
    claim: typeof snapshot.claim === 'string' ? snapshot.claim : '',
    doc_id: typeof snapshot.doc_id === 'string' ? snapshot.doc_id : '',
    page_idx: pageIdx,
    confidence:
      typeof snapshot.confidence === 'string' || typeof snapshot.confidence === 'number'
        ? snapshot.confidence
        : undefined,
  }
}

export interface CoverageJobDetailsProps {
  /** 服务端 GET 快照；undefined = 已受理但尚未回源（展示同步中占位） */
  job: ResearchJob | undefined
  /**
   * outcome_unknown 显式人工重试（§12.2，确认计费风险）。RWV2-40：改为
   * 可选——Admin 只读会话省略该回调，此时**不渲染 retry 入口**（删除历史
   * 上 `?? (async () => false)` 的假回调）；后端授权仍是最终权威。
   */
  onRetry?: (jobId: string) => Promise<boolean>
  onCitationJump?: (citation: ResearchCitationDisplayItem) => void
  /**
   * P8：执行事实槽（Provider/目标/上下文预算）。由消费层注入既有
   * ``ExecutionFacts``，本卡只占位；缺省（旧调用方）不渲染空段。
   */
  executionFactsSlot?: ReactNode
}

/**
 * P8：逐篇展示状态。后端 ``unrecorded`` 占位（P5 不支持的旧 plan）与
 * manifest 兜底行一样显示「未记录」，不得降级成未处理/未命中。
 */
function unitDisplayState(row: CoverageUnitRow): string {
  if (row.source === 'manifest') return 'unrecorded'
  if (row.state === 'not_processed' && row.failureReason === 'unrecorded') return 'unrecorded'
  return row.state
}

function unitReasonText(t: (key: string, options?: Record<string, unknown>) => string, row: CoverageUnitRow): string {
  if (!row.reasonRecorded || row.failureReason === null) {
    return t('research.coverage.oldRecordReason')
  }
  const key = coverageReasonKey(row.failureReason)
  if (key !== null) return t(key)
  return t('research.coverage.reasonUnknown', { reason: row.failureReason })
}

function unitEvidenceText(t: (key: string, options?: Record<string, unknown>) => string, row: CoverageUnitRow): string {
  if (row.citationCount !== null && row.citationCount > 0) {
    return t('research.coverage.evidence.withCitations', { count: row.citationCount })
  }
  if (row.evidenceState === 'no_citable_evidence' && row.citationCount !== null) {
    return t('research.coverage.evidence.noCitable')
  }
  return t('research.coverage.evidence.unrecorded')
}

export function CoverageJobDetails({
  job,
  onRetry,
  onCitationJump,
  executionFactsSlot,
}: CoverageJobDetailsProps) {
  const { t } = useTranslation()
  const [retryError, setRetryError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  // hooks 必须在任何条件返回前调用（rules of hooks）
  const reportAvailable = job !== undefined && isCoverageReportAvailable(job)
  const { report, error: reportError, loading: reportLoading } = useCoverageReport(
    job?.project_id ?? '',
    reportAvailable ? job.job_id : null,
    reportAvailable,
  )

  if (!job?.coverage) {
    return (
      <div className="rounded-lg border px-3 py-2 text-xs text-muted-foreground" data-testid="coverage-syncing">
        {t('research.coverage.syncing')}
      </div>
    )
  }

  const view = job.coverage
  const counts = targetCoverageCounts(job)
  const verification = coverageVerificationStatus(view)
  const outcomeUnknown = isCoverageOutcomeUnknown(job)

  const confirmRetry = async (): Promise<void> => {
    if (onRetry === undefined) return
    setRetryError(null)
    setRetrying(true)
    const ok = await onRetry(job.job_id)
    setRetrying(false)
    if (!ok) setRetryError(t('research.coverage.retryFailed'))
  }

  const stages = view.stages ?? []
  const manifestEntries = view.manifest?.entries ?? []
  const unitRows = coverageUnitRows(view)

  return (
    <div className="space-y-3 rounded-lg border p-3" data-testid="coverage-job-details">
      {/* 状态/阶段/进度 */}
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={job.status === 'failed' ? 'destructive' : 'secondary'} data-testid="coverage-status">
          {t(jobStatusLabelKey(job.status))}
        </Badge>
        {job.stage && (
          <span className="text-xs text-muted-foreground" data-testid="coverage-stage">
            {t('research.jobsStage')}: {job.stage}
          </span>
        )}
      </div>
      {(job.status === 'queued' || job.status === 'running' || job.status === 'cancelling') && (
        <div className="space-y-1">
          <Progress value={jobProgressPercent(job)} data-testid="coverage-progress" />
          <p className="text-xs text-muted-foreground">{jobProgressPercent(job)}%</p>
        </div>
      )}
      {stages.length > 0 && (
        <div className="flex flex-wrap gap-1" data-testid="coverage-stages">
          {stages.map((stage) => (
            <Badge
              key={stage.name}
              variant={STAGE_STATUS_VARIANT[stage.status] ?? 'outline'}
              className="text-[10px]"
              data-testid={`coverage-stage-${stage.name}`}
            >
              {stage.name}
            </Badge>
          ))}
        </div>
      )}

      {/* 目标覆盖计数（requested = analyzed + failed，§6.3） */}
      {counts && (
        <div className="space-y-1 text-xs" data-testid="coverage-target-coverage">
          <p className="font-medium">{t('research.coverage.targetCoverage')}</p>
          <p className="text-muted-foreground">
            {t('research.coverage.requested')}: {counts.requested} ·{' '}
            {t('research.coverage.analyzed')}: {counts.analyzed} ·{' '}
            {t('research.coverage.failed')}: {counts.failed}
            {counts.notProcessed !== undefined && (
              <> · {t('research.coverage.notProcessedCount', { count: counts.notProcessed })}</>
            )}
            {counts.running !== undefined && (
              <> · {t('research.coverage.runningCount', { count: counts.running })}</>
            )}
          </p>
          <Badge variant={counts.status === 'failed' ? 'destructive' : 'secondary'}>
            {t(COVERAGE_STATUS_KEYS[counts.status] ?? counts.status)}
          </Badge>
        </div>
      )}

      {/* 逐文档状态：target_units（P5）→ 旧 target_results → manifest 兜底。
          三档来源不合并、不去重；manifest 行显式「未记录」。 */}
      {unitRows.length > 0 && (
        <div className="space-y-1" data-testid="coverage-target-units">
          <p className="text-xs font-medium">{t('research.coverage.perDocument')}</p>
          <ul className="space-y-1 text-xs">
            {unitRows.map((row) => {
              const displayState = unitDisplayState(row)
              const stateKey = coverageStateKey(displayState)
              const stateText =
                stateKey !== null
                  ? t(stateKey)
                  : t('research.coverage.stateUnknown', { state: displayState })
              // P10b：相关性三态互斥；not_judged 只表达「未判定/未知」，
              // 不降级为未处理，也不冒充「已查无相关证据」。
              const relevance = coverageRelevanceVerdict(row)
              const relevanceText =
                relevance === 'no_relevant_evidence'
                  ? t('research.coverage.relevance.noRelevantEvidence')
                  : relevance === 'not_judged'
                    ? t('research.coverage.relevance.notJudged')
                    : null
              const relevanceTitle =
                relevance === 'no_relevant_evidence' && row.relevanceReason
                  ? t('research.coverage.relevance.reasonTooltip', {
                      reason: row.relevanceReason,
                    })
                  : undefined
              // 旧记录没有原因：整句显示「无法确认」，不包进「分析未形成：」
              // 造成「无法确认」看起来像后端给出的原因。
              const reasonText = !row.reasonRecorded
                ? displayState === 'failed' || displayState === 'not_processed'
                  ? t('research.coverage.oldRecordReason')
                  : null
                : displayState === 'failed'
                  ? t('research.coverage.analysisFailed', { reason: unitReasonText(t, row) })
                  : displayState === 'not_processed'
                    ? t('research.coverage.notProcessed', { reason: unitReasonText(t, row) })
                    : null
              return (
              <li
                key={row.key}
                className="flex flex-wrap items-center gap-2 text-muted-foreground"
                data-testid={`coverage-target-${row.documentId}`}
              >
                <span className="min-w-0 flex-1 truncate">{row.documentId}</span>
                <span className="shrink-0">{t('research.coverage.revision')}: {row.documentRevision}</span>
                <Badge variant={displayState === 'failed' ? 'destructive' : displayState === 'running' ? 'secondary' : 'outline'}>
                  {stateText}
                </Badge>
                {displayState === 'analyzed' && relevance !== 'no_relevant_evidence' && (
                  <span className="shrink-0" data-testid={`coverage-target-evidence-${row.documentId}`}>
                    {unitEvidenceText(t, row)}
                  </span>
                )}
                {relevanceText !== null && (
                  <span
                    className="shrink-0"
                    data-testid={`coverage-target-relevance-${row.documentId}`}
                    title={relevanceTitle}
                  >
                    {relevanceText}
                  </span>
                )}
                {reasonText !== null && (
                  <span className="shrink-0" data-testid={`coverage-target-reason-${row.documentId}`}>
                    {reasonText}
                  </span>
                )}
                {displayState === 'unrecorded' && (
                  <span className="shrink-0" data-testid={`coverage-target-unrecorded-${row.documentId}`}>
                    {t('research.coverage.unrecordedHint')}
                  </span>
                )}
                {row.failureCode !== null && (
                  <code className="shrink-0 text-[10px]" title={t('research.coverage.failureCode')}>
                    {row.failureCode}
                  </code>
                )}
                {row.failureDetail !== null && (
                  <code className="shrink-0 text-[10px]">
                    {Object.entries(row.failureDetail).map(([key, value]) => `${key}=${value}`).join(' ')}
                  </code>
                )}
              </li>
              )
            })}
          </ul>
        </div>
      )}

      {/* P8：执行事实（Provider/目标/预算）槽——由消费层注入既有 ExecutionFacts */}
      {executionFactsSlot !== undefined && (
        <div className="text-xs" data-testid="coverage-execution-facts">
          {executionFactsSlot}
        </div>
      )}

      {/* 最终校验状态（§6.4） */}
      {verification !== null && (
        <div className="flex items-center gap-2 text-xs" data-testid="coverage-verification">
          <Badge
            variant={verification === 'verified' ? 'default' : verification === 'degraded' ? 'secondary' : 'outline'}
          >
            {t(VERIFICATION_KEYS[verification])}
          </Badge>
          {verification === 'critic_issues' && Array.isArray(view.critic_issues) && (
            <span className="text-muted-foreground">
              {t('research.coverage.criticIssuesCount', { count: view.critic_issues.length })}
            </span>
          )}
        </div>
      )}

      {/* outcome_unknown：人工提示 + 显式重试（§12.2）。RWV2-40：仅当
          上层提供了 onRetry（Owner/Admin 分支在消费层）才渲染重试入口；
          Admin 省略回调 → 只保留提示，不显示可点的"假成功"按钮 */}
      {outcomeUnknown && (
        <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs" data-testid="coverage-outcome-unknown">
          <p className="font-medium text-amber-700">{t('research.coverage.outcomeUnknown')}</p>
          <p className="text-muted-foreground">{t('research.coverage.outcomeUnknownDetail')}</p>
          {onRetry !== undefined && (
            <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button size="sm" variant="outline" data-testid="coverage-retry-trigger">
                {t('research.coverage.retry')}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t('research.coverage.retryTitle')}</AlertDialogTitle>
                <AlertDialogDescription data-testid="coverage-retry-description">
                  {t('research.coverage.retryBillingRisk')}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={retrying}>{t('research.coverage.retryCancel')}</AlertDialogCancel>
                <AlertDialogAction onClick={() => void confirmRetry()} disabled={retrying} data-testid="coverage-retry-confirm">
                  {retrying ? t('research.coverage.retrying') : t('research.coverage.retryConfirm')}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          )}
          {/* #1502 P8：重试失败必须**关闭计费确认框之后**仍可见——原先渲染在
              AlertDialogContent 内，确认即关闭，false 结果无处显示（静默失败）。
              移到卡片内：提示保留，失败如实呈现，不伪造成功。 */}
          {retryError && (
            <p className="text-xs text-destructive" data-testid="coverage-retry-error">
              {retryError}
            </p>
          )}
        </div>
      )}

      {/* 提交时固定的 Source/revision snapshot（§12.3：选择变化不影响历史） */}
      {manifestEntries.length > 0 && (
        <div className="space-y-1" data-testid="coverage-manifest">
          <p className="text-xs font-medium">{t('research.coverage.fixedSnapshot')}</p>
          <ul className="space-y-0.5 text-xs text-muted-foreground">
            {manifestEntries.map((entry) => (
              <li key={entry.source_id} className="flex flex-wrap gap-2" data-testid={`coverage-manifest-${entry.source_id}`}>
                <span className="min-w-0 flex-1 truncate">{entry.source_id}</span>
                <span className="shrink-0">{t('research.coverage.revision')}: {entry.document_revision}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 最终报告 + 规范化 Citation（§12.1：render_report 完成后只读） */}
      {reportAvailable && (
        <div className="space-y-2 border-t pt-2" data-testid="coverage-report">
          <p className="text-xs font-medium">{t('research.coverage.finalReport')}</p>
          {reportLoading && <p className="text-xs text-muted-foreground">{t('research.loading')}</p>}
          {reportError && <p className="text-xs text-destructive">{reportError}</p>}
          {report && (
            <>
              <div className="text-sm">
                <MarkdownRenderer>{report.report.markdown}</MarkdownRenderer>
              </div>
              <ResearchCitationList
                citations={report.citations.map(toDisplayItem)}
                onCitationClick={onCitationJump}
              />
              {report.verification_status && (
                <p className="text-xs text-muted-foreground">
                  {t('research.coverage.verificationLabel')}:{' '}
                  {t(VERIFICATION_KEYS[report.verification_status] ?? report.verification_status)}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
