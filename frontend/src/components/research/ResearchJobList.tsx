'use client'

import { useTranslation } from '@/lib/hooks/use-translation'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import {
  canCancelJob,
  jobProgressPercent,
  jobStatusLabelKey,
  jobTypeLabelKey,
  resolveJobExecution,
  resolveJobStage,
} from '@/lib/research/jobs'
import type { ResearchJobDetailView } from '@/lib/hooks/use-research-jobs'
import type { ExecutionView } from '@/lib/research/execution-state'
import { translateOrFallback } from '@/lib/locales/translate-or-fallback'
import { formatResearchTimestamp } from '@/lib/research/format'
import { CoverageJobDetails } from './CoverageJobDetails'
import { CompareReportView } from './CompareReportView'
import { ResearchLongReportView } from './ResearchLongReportView'
import type { ResearchCitationDisplayItem, ResearchJob } from '@/lib/research/types'

/**
 * #1502 P7 复审 L1：阶段可见文案的唯一渲染口径。
 *
 * - 未记录（`recorded=false`）→「未知（未记录）」；
 * - 已记录但不属已知词表（`known=false`）→ 保留 raw 原文并追加独立的
 *   「已记录但无法识别」后缀，绝不映射成已知阶段，也不把已记录说成
 *   未记录（两者语义不同，必须用不同文案）。
 */
export function jobStageText(
  stage: { readonly raw: string | null; readonly recorded: boolean; readonly known: boolean },
  t: (key: string) => string,
): string {
  const notRecorded = t('research.target.rightPane.stageNotRecorded')
  if (!stage.recorded) return notRecorded
  const raw = stage.raw ?? ''
  return stage.known
    ? raw
    : `${raw} · ${t('research.target.rightPane.stageUnrecognized')}`
}

/**
 * #1502 P7：执行事实徽标（任务历史/任务卡共用）。
 *
 * 与 `ResearchChatPanel` 的会话流徽标同一套诚实规则（P6 语义）：
 * - `send` 只有 sent/not_sent/unknown；响应缺段 → 「未知（未记录）」，
 *   绝不显示成已发送或未发送；
 * - reason 已记录但未知 → 「未知（<原文>）」，与整段未记录的「未记录」区分；
 * - `usage` 缺失显示「未知」，不显示 0；`current.model_calls` 只表示本轮
 *   是否调用过模型（已调用/未调用），`task.model_calls` 才是次数。
 */
export function ExecutionFacts({
  job,
  testId,
  className,
}: {
  /** Job 快照（`stage` 用于阶段键回退；`context_execution` 为 wire 未知形状）。 */
  job: Pick<ResearchJob, 'stage' | 'context_execution'>
  testId: string
  className?: string
}) {
  const { t } = useTranslation()
  // 严格走 `resolveJobExecution`：只认 `context-execution-v1`，外来契约
  // 按「未记录」呈现——不直接调用 `resolveExecutionView` 绕过契约过滤。
  const view: ExecutionView = resolveJobExecution(job)
  const send = view.recorded
    ? t(view.sendLabelKey)
    : t('research.execution.sendUnknownValue')
  const reason = !view.recorded || view.reason === 'unrecorded'
    ? t('research.execution.reason.unrecorded')
    : view.isKnownReason
      ? t(view.reasonLabelKey)
      : t(view.reasonLabelKey, { reason: view.reason })
  // #1502 P6（复审修复）：current 的 model_calls 是 0/1 存在性，只回答
  // 「本轮是否调用过模型」；次数语义只属于 task 汇总，不能把 1 当次数展示。
  // send=unknown 时 model_calls=0 不能证明「未调用」——只报「模型调用未知」，
  // 只有 send 已确认（sent/not_sent）才允许 0/1 的已调用/未调用文案。
  // task 同理：会话级 send 未确认时 0 也不能断言「0 次模型调用」。
  const modelCalls = view.modelCalls === null
    || view.send === 'unknown'
    ? t('research.execution.modelCallsUnknown')
    // Job 执行事实是「本轮/最近一轮」快照（详情 current 段），只回答
    // 本轮是否调用过模型，次数汇总不属于 Job 读面。
    : t(
        view.modelCalls > 0
          ? 'research.execution.modelCallsCurrentCalled'
          : 'research.execution.modelCallsCurrentNotCalled',
      )
  const usage = view.usage === null
    ? t('research.execution.usageUnknown')
    : (
        <>
          {t('research.execution.usage', {
            input: view.usage.inputTokens,
            output: view.usage.outputTokens,
          })}
          {view.usage.estimated === true && (
            <span className="ml-1" data-testid="chat-execution-usage-estimated">
              ({t('research.usageEstimatedBadge')})
            </span>
          )}
        </>
      )
  return (
    <span
      className={className ?? 'text-xs text-muted-foreground'}
      data-testid={testId}
      data-send={view.send}
      data-reason={view.reason}
    >
      {t('research.execution.currentLabel')}
      {' · '}
      {send}
      {' · '}
      {reason}
      {' · '}
      {modelCalls}
      {' · '}
      {usage}
    </span>
  )
}

/**
 * #1502 P7：Job 详情的只读事实表（目标壳任务历史 / 旧壳任务卡共用）。
 *
 * 详情只来自 `GET /jobs/{id}`（列表行是部分形状）：
 * - `loading`：保留上一份快照，不把缺失当空值；
 * - `denied`：清空一切受限段后只报「不可用」，**不回退**旧详情；
 * - `error`：可重试，仍只展示公共字段。
 * 阶段/执行事实同样走「未记录 = 未知」规则，绝不反推「未发送」。
 */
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
  const stageText = jobStageText(stage, t)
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
            job={detailed}
            testId="job-detail-execution"
          />
        </div>
      )}
    </dl>
  )
}

/**
 * 单张 Job 卡（UI-03 契约 §10；RWV2-41 Activity Center 复用）。
 *
 * 卡片是服务端 GET 快照的展示：任务导向英文状态/类型、创建时间、模型
 * （名称可解析时用名称，否则回退 model_id）、coverage 附着后的 scope、
 * 阶段/进度、失败信息与 result 引用。
 *
 * RWV2-40（Fork #44）：Admin 只读会话不显示任何写入 affordance——
 * `onCancel`/`onCoverageRetry` 可选，**仅当回调存在时渲染**对应按钮；
 * 删除历史上 `?? (async () => false)` 假回调——静默的"假成功"会掩盖
 * 未接线。取消必须显式且仅 queued/running 可取消。
 *
 * COV-09/RWV2-41：research_coverage Job 渲染 CoverageJobDetails
 * （stage/progress、requested/analyzed/failed、逐文档状态、
 * verification_status、outcome_unknown 人工重试、固定 snapshot 与最终
 * 报告，§12.3）；coverage 段未附着（列表行/富化前）时该组件显示同步占位，
 * 富化 merge 后自动升级。
 */
export function ResearchJobCard({
  job,
  modelName,
  onCancel,
  onCoverageRetry,
  onCitationJump,
  onViewWritingCandidate,
  detail,
  onRequestDetails,
}: {
  job: ResearchJob
  /** 已解析的模型展示名（未提供时回退 model_id） */
  modelName?: string
  onCancel?: (jobId: string) => void
  onCoverageRetry?: (jobId: string) => Promise<boolean>
  onCitationJump?: (citation: ResearchCitationDisplayItem) => void
  /** #1501 P12：`writing_context` 完成后查看候选（仅回调存在时渲染）。 */
  onViewWritingCandidate?: (jobId: string) => void
  /**
   * #1502 P7：该 Job 的按需详情投影。未提供 = 该消费面不接详情，
   * 卡片只渲染列表行自足字段（不猜测详情）。
   */
  detail?: ResearchJobDetailView
  /** #1502 P7：展开详情时回源（授权拒绝会清详情并停读）。 */
  onRequestDetails?: (jobId: string) => void
}) {
  const { t, i18n } = useTranslation()
  const typeKey = jobTypeLabelKey(job.job_type)
  const stage = resolveJobStage(job.stage)
  const isCoverage = job.job_type === 'research_coverage'
  const scopeLabel =
    isCoverage && job.coverage?.synthesis_scope === 'all_selected'
      ? t('research.coverage.scopeAllSelected')
      : null

  return (
    <div
      data-testid={`job-${job.job_id}`}
      className="space-y-2 rounded-lg border p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" data-testid="job-type">
            {typeKey.startsWith('research.activity.type.')
              ? t(typeKey)
              : job.job_type}
          </Badge>
          <Badge
            data-testid="job-status"
            variant={job.status === 'failed' ? 'destructive' : job.status === 'completed' ? 'default' : 'secondary'}
          >
            {t(jobStatusLabelKey(job.status))}
          </Badge>
          {job.retry_count > 0 && (
            <span className="text-xs text-muted-foreground">
              {t('research.jobsRetries')}: {job.retry_count}
            </span>
          )}
        </div>
        {onCancel !== undefined && canCancelJob(job.status) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => onCancel(job.job_id)}
            data-testid={`cancel-${job.job_id}`}
          >
            {job.status === 'cancelling' ? t('research.jobsCancelling') : t('research.jobsCancel')}
          </Button>
        )}
      </div>

      {/* RWV2-41：meta 行（time/model/scope-when-supplied，AC3） */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <time dateTime={job.created_at} data-testid="job-created">
          {t('research.activity.createdLabel')}:{' '}
          {formatResearchTimestamp(job.created_at, { lang: i18n?.language })}
        </time>
        {job.model_id !== null && (
          <span data-testid="job-model">
            {t('research.activity.modelLabel')}: {modelName ?? job.model_id}
          </span>
        )}
        {scopeLabel !== null && (
          <span data-testid="job-scope">
            {t('research.activity.scopeLabel')}: {scopeLabel}
          </span>
        )}
      </div>

      <p
        className="text-xs text-muted-foreground"
        data-testid="job-stage-text"
        data-stage-known={stage.known}
      >
        {t('research.jobsStage')}:{' '}
        {jobStageText(stage, t)}
      </p>
      <ExecutionFacts
        job={job}
        testId="job-execution-facts"
      />

      {(job.status === 'running' || job.status === 'queued' || job.status === 'cancelling') && (
        <div className="space-y-1">
          <Progress value={jobProgressPercent(job)} data-testid="job-progress" />
          <p className="text-xs text-muted-foreground">
            {jobProgressPercent(job)}%
          </p>
        </div>
      )}

      {job.status === 'failed' && job.last_error && (
        <p className="text-xs text-destructive">{job.last_error}</p>
      )}

      {job.status === 'completed' && job.result_ref && (
        job.job_type === 'deep_compare' ? (
          // #307：compare 完成后提供报告查看入口（替代裸 result_ref 文本）
          <CompareReportView job={job} onCitationJump={onCitationJump} />
        ) : job.job_type === 'research_long' || job.job_type === 'research_extra_long' ? (
          // #1442：长研究报告完成后提供回访查看入口（不并读 job detail）
          <ResearchLongReportView job={job} onCitationJump={onCitationJump} />
        ) : !isCoverage ? (
          <div className="text-xs text-muted-foreground">
            {t('research.jobsResultRef')}: <code>{job.result_ref}</code>
          </div>
        ) : null
      )}

      {/* #1501 P12：分段写作候选入口（不暴露段正文，只给查看动作）。 */}
      {job.job_type === 'writing_context' && job.status === 'completed' && (
        onViewWritingCandidate !== undefined ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => onViewWritingCandidate(job.job_id)}
            data-testid={`view-candidate-${job.job_id}`}
          >
            {t('research.notes.writing.candidate.view')}
          </Button>
        ) : null
      )}

      {(isCoverage || job.coverage !== undefined) && (
        <CoverageJobDetails
          job={job}
          onRetry={onCoverageRetry}
          onCitationJump={onCitationJump}
        />
      )}

      {onRequestDetails !== undefined && (
        <details
          className="text-xs"
          data-testid="job-details-toggle"
          onToggle={(event) => {
            if (event.currentTarget.open) onRequestDetails(job.job_id)
          }}
        >
          <summary
            className="cursor-pointer text-xs"
            style={{ color: 'var(--rdlens-ink-muted)' }}
          >
            {t('research.target.rightPane.taskDetailsOpen')}
          </summary>
          <ResearchJobDetailFacts
            job={job}
            detail={detail}
            locale={i18n?.language ?? 'en'}
            onRetry={onRequestDetails}
            showErrorText={false}
          />
        </details>
      )}
    </div>
  )
}

/**
 * Job 列表（UI-03，契约 §10；RWV2-40 兼容入口）。每张卡片复用
 * `ResearchJobCard`。Activity Center（RWV2-41）经切片组合该卡片。
 */
export function ResearchJobList({
  jobs,
  isCreating,
  onCancel,
  onCoverageRetry,
  onCitationJump,
  onViewWritingCandidate,
}: {
  jobs: ResearchJob[]
  isCreating: boolean
  onCancel?: (jobId: string) => void
  onCoverageRetry?: (jobId: string) => Promise<boolean>
  onCitationJump?: (citation: ResearchCitationDisplayItem) => void
  onViewWritingCandidate?: (jobId: string) => void
}) {
  const { t } = useTranslation()

  if (jobs.length === 0 && !isCreating) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {t('research.jobsEmpty')}
      </div>
    )
  }

  return (
    <div className="space-y-3 p-4">
      {isCreating && (
        <p className="text-sm text-muted-foreground">{t('research.compareCreating')}</p>
      )}
      {jobs.map((job) => (
        <ResearchJobCard
          key={job.job_id}
          job={job}
          onCancel={onCancel}
          onCoverageRetry={onCoverageRetry}
          onCitationJump={onCitationJump}
          onViewWritingCandidate={onViewWritingCandidate}
        />
      ))}
    </div>
  )
}
