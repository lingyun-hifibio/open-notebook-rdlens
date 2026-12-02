'use client'

import { useState } from 'react'
import { useTranslation } from '@/lib/hooks/use-translation'
import { Button } from '@/components/ui/button'
import { MarkdownRenderer } from '@/components/ui/markdown-renderer'
import { ResearchCitationList } from './ResearchCitationList'
import { toDisplayItem } from './CoverageJobDetails'
import { useLongReport } from '@/lib/hooks/use-compare-report'
import type { ResearchCitationDisplayItem, ResearchJob } from '@/lib/research/types'

/**
 * #1442：`research_long` / `research_extra_long` Job 完成后的报告查看入口。
 *
 * completed + result_ref 才渲染「查看报告」按钮；展开后一次性读取
 * GET /jobs/{id}/report 的长研究分支，渲染 markdown 正文 + 规范化
 * Citation。与 `CompareReportView` 的唯一职责差异是**不**并读
 * `GET /jobs/{id}`：长研究响应没有 compare 段与 `verification_record`。
 *
 * 终态语义：
 * - `citations_recorded === false`：报告生成时未记录引用（legacy v0），
 *   渲染提示并保持引用区为空；**不**把空列表冒充成「已记录且无引用」；
 * - `citations_recorded === true && citations.length === 0`：只渲染空引用
 *   区（确实没有引用），**不**渲染未记录提示；
 * - report 410 `research_report_sources_revoked` / `..._unverifiable` →
 *   受限占位：**不渲染正文/引用**（hook 同时清空旧报告）；
 * - report 503 → 可重试（显式按钮，不自动重试）；
 * - 其余失败（409 `research_report_unavailable` 等）→ 既有不可用文案。
 */
export function ResearchLongReportView({
  job,
  onCitationJump,
}: {
  job: ResearchJob
  onCitationJump?: (citation: ResearchCitationDisplayItem) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const enabled = open && job.status === 'completed' && !!job.result_ref
  const { report, loading, failureKind, errorCode, retry } = useLongReport(
    job.project_id,
    job.job_id,
    enabled,
  )

  if (job.status !== 'completed' || !job.result_ref) {
    return null
  }

  // 只在显式 false 时提示：旧后端/缺键按「已记录」容错，不误报。
  const citationsNotRecorded = report?.citations_recorded === false
  const citations =
    !citationsNotRecorded && report && Array.isArray(report.citations)
      ? report.citations.map(toDisplayItem)
      : []

  return (
    <div className="space-y-2 border-t pt-2" data-testid="long-report">
      <Button
        variant="outline"
        size="sm"
        data-testid={`long-report-toggle-${job.job_id}`}
        onClick={() => setOpen(!open)}
      >
        {open ? t('research.compareReportHide') : t('research.compareReportView')}
      </Button>
      {open && loading && (
        <p className="text-xs text-muted-foreground">{t('research.compareReportLoading')}</p>
      )}
      {open && !loading && failureKind === 'restricted' && (
        <div
          role="alert"
          className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900"
          data-testid="long-report-restricted"
          data-code={errorCode ?? 'unknown'}
        >
          <p className="font-medium">{t('research.compareReportRestrictedTitle')}</p>
          <p>
            {errorCode === 'research_report_sources_revoked'
              ? t('research.compareReportRestrictedRevoked')
              : errorCode === 'research_report_sources_unverifiable'
                ? t('research.compareReportRestrictedUnverifiable')
                : t('research.compareReportRestrictedGeneric')}
          </p>
        </div>
      )}
      {open && !loading && failureKind === 'retryable' && (
        <div className="space-y-1" data-testid="long-report-retryable">
          <p className="text-xs text-destructive">{t('research.compareReportRetryable')}</p>
          <Button variant="outline" size="sm" data-testid="long-report-retry" onClick={retry}>
            {t('research.compareReportRetry')}
          </Button>
        </div>
      )}
      {open && !loading && failureKind === 'unavailable' && (
        <p className="text-xs text-destructive" data-testid="long-report-unavailable">
          {t('research.compareReportError')}
        </p>
      )}
      {open && !loading && report && (
        <div className="space-y-2" data-testid="long-report-content">
          <MarkdownRenderer>
            {typeof report.report?.markdown === 'string' ? report.report.markdown : ''}
          </MarkdownRenderer>
          {citationsNotRecorded ? (
            <div className="space-y-1" data-testid="long-report-citations-empty">
              <p
                className="text-xs text-muted-foreground"
                data-testid="long-report-citations-not-recorded"
              >
                {t('research.longReportCitationsNotRecorded')}
              </p>
            </div>
          ) : (
            <ResearchCitationList
              citations={citations}
              onCitationClick={onCitationJump}
            />
          )}
        </div>
      )}
    </div>
  )
}
