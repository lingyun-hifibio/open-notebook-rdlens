'use client'

/**
 * #1502 P7：Job 详情的只读事实表（目标壳任务历史 / 旧壳任务卡共用）。
 *
 * 详情只来自 `GET /jobs/{id}`（列表行是部分形状）：
 * - `loading`：保留上一份快照，不把缺失当空值；
 * - `denied`：清空一切受限段后只报「不可用」，**不回退**旧详情；
 * - `error`：可重试，仍只展示公共字段。
 * 阶段/执行事实同样走「未记录 = 未知」规则，绝不反推「未发送」。
 */

import { useTranslation } from '@/lib/hooks/use-translation'
import type { ResearchJobDetailView } from '@/lib/hooks/use-research-jobs'
import { formatResearchTimestamp } from '@/lib/research/format'
import { jobTypeLabelKey, resolveJobStage } from '@/lib/research/jobs'
import type { ResearchJob } from '@/lib/research/types'
import { Button } from '@/components/ui/button'
import { translateOrFallback } from '@/lib/locales/translate-or-fallback'
import { ExecutionFacts } from './ResearchExecutionFacts'

export function ResearchJobDetailFacts({
  job,
  detail,
  locale,
  onRetry,
  showErrorText = true,
}: {
  /** 公共字段取详情快照（未落地时即列表行）；受限段只在 `detail.job` 上。 */
  job: ResearchJob
  detail: ResearchJobDetailView | undefined
  locale: string
  onRetry?: (jobId: string) => void
  /** 卡片已在正文展示 `last_error` 时置 false，避免同一句错误出现两次。 */
  showErrorText?: boolean
}) {
  const { t } = useTranslation()
  const detailed = detail?.job ?? job
  const stage = resolveJobStage(detailed.stage)
  const stageText = stage.recorded
    ? (stage.raw ?? detailed.stage ?? '')
    : t('research.target.rightPane.stageNotRecorded')
  return (
    <dl className="mt-1 space-y-0.5" data-testid="job-details-body">
      <div className="flex gap-1">
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.taskTypeLabel')}:
        </dt>
        <dd className="min-w-0 break-words" data-testid="job-detail-type">
          {translateOrFallback(t, jobTypeLabelKey(detailed.job_type), detailed.job_type)}
        </dd>
      </div>
      <div className="flex gap-1">
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.jobsStage')}:
        </dt>
        <dd className="min-w-0 break-words" data-testid="job-detail-stage">
          {stageText}
        </dd>
      </div>
      <div className="flex gap-1">
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.taskAttemptsLabel')}:
        </dt>
        <dd data-testid="job-detail-attempts">{detailed.retry_count}</dd>
      </div>
      <div className="flex gap-1">
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.taskUpdatedLabel')}:
        </dt>
        <dd data-testid="job-detail-updated">
          {formatResearchTimestamp(detailed.updated_at, { lang: locale }) ?? '—'}
        </dd>
      </div>
      {detail?.status === 'loading' && (
        <p data-testid="job-detail-loading">
          {t('research.target.rightPane.taskDetailsLoading')}
        </p>
      )}
      {detail?.status === 'denied' && (
        <p className="text-destructive" data-testid="job-detail-denied">
          {t('research.target.rightPane.taskDetailsDenied')}
        </p>
      )}
      {detail?.status === 'error' && (
        <p className="space-x-2" data-testid="job-detail-error">
          <span>{t('research.target.rightPane.taskDetailsError')}</span>
          {onRetry !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onRetry(detailed.job_id)}
              data-testid="job-detail-retry"
            >
              {t('research.target.rightPane.taskDetailsRetry')}
            </Button>
          )}
        </p>
      )}
      {showErrorText && detailed.last_error !== null && (
        <div className="flex gap-1">
          <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.target.rightPane.taskErrorLabel')}:
          </dt>
          <dd
            className="min-w-0 break-words text-destructive"
            data-testid="job-detail-error-text"
          >
            {detailed.last_error}
          </dd>
        </div>
      )}
      {detailed.result_ref !== null && (
        <div className="flex gap-1">
          <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.jobsResultRef')}:
          </dt>
          <dd className="min-w-0 break-all" data-testid="job-detail-result">
            <code>{detailed.result_ref}</code>
          </dd>
        </div>
      )}
      {detailed.verification_record !== undefined && (
        <div className="flex gap-1">
          <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.coverage.verificationLabel')}:
          </dt>
          <dd className="min-w-0 break-words" data-testid="job-detail-verification">
            {String(detailed.verification_record.status)}
          </dd>
        </div>
      )}
      {detailed.coverage?.target_coverage !== undefined && (
        <div className="flex gap-1">
          <dt style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.coverage.targetCoverage')}:
          </dt>
          <dd data-testid="job-detail-coverage">
            {detailed.coverage.target_coverage.analyzed}
            {' / '}
            {detailed.coverage.target_coverage.requested}
          </dd>
        </div>
      )}
      {detailed.context_execution !== undefined && (
        <div className="min-w-0">
          <ExecutionFacts
            execution={detailed.context_execution}
            scope="current"
            testId="job-detail-execution"
          />
        </div>
      )}
    </dl>
  )
}
