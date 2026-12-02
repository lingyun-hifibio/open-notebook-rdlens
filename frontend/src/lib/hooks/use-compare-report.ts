'use client'

/**
 * #307 / #1442：长期运行 Job 最终报告一次性读取。
 *
 * 与 coverage 报告共用 GET /jobs/{id}/report 端点（后端按 job_type
 * 分支返回）：deep_compare 返回 compare 形态（正文 + citations），
 * `research_long` / `research_extra_long` 在其上追加
 * `citations_recorded`。只在 ``enabled``（Job completed 且 result_ref
 * 已产出）时发起一次请求；失败**不静默重试**，按状态码落成可区分终态：
 *
 * - `restricted`：#1017 / #1442 的 HTTP 410 —— compare 为
 *   `compare_report_sources_revoked` / `compare_report_sources_unverifiable`，
 *   长研究为 `research_report_sources_revoked` /
 *   `research_report_sources_unverifiable`（现行权限判定拒绝）。此时
 *   `report` 必须为 `null`：**不得展示任何缓存/旧正文或引用**，只渲染
 *   受限占位；
 * - `retryable`：HTTP 503（authority/存储临时不可用，fail-closed）——
 *   显示可重试入口，重试发起新请求；
 * - `unavailable`：其余失败（409 `*_report_unavailable`、网络错误等）——
 *   既有错误文案呈现。
 *
 * 每次请求开始即清空 `report`（不保留陈旧正文），因此 410 之后即使同一
 * Job 之前读过成功报告也不会继续展示旧内容；`report` 只由本次成功响应
 * 赋值。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { isAxiosError } from 'axios'
import { getCompareReport, getLongReport } from '@/lib/research/api'
import { extractResearchErrorCode } from '@/lib/research/errors'
import type {
  ResearchCompareReportResponse,
  ResearchLongReportResponse,
} from '@/lib/research/types'

/** 回访失败的可区分终态（计划 §2.9/§2.11）。 */
export type JobReportFailureKind = 'restricted' | 'retryable' | 'unavailable'

/** #307 兼容别名（既有 compare 视图的公开类型不变）。 */
export type CompareReportFailureKind = JobReportFailureKind

export interface UseJobReportState<TReport> {
  report: TReport | null
  error: string | null
  /** HTTP `detail.code`（有则用于受限占位的精确文案映射） */
  errorCode: string | null
  failureKind: JobReportFailureKind | null
  loading: boolean
}

export type UseCompareReportState = UseJobReportState<ResearchCompareReportResponse>
export type UseLongReportState = UseJobReportState<ResearchLongReportResponse>

/** compare report 的受限稳定码（410；不返回正文/引用）。 */
export const COMPARE_REPORT_RESTRICTED_CODES = [
  'compare_report_sources_revoked',
  'compare_report_sources_unverifiable',
] as const

/** #1442 长研究报告的受限稳定码（410；不复用 compare 码）。 */
export const LONG_REPORT_RESTRICTED_CODES = [
  'research_report_sources_revoked',
  'research_report_sources_unverifiable',
] as const

function classifyFailure(
  err: unknown,
  restrictedCodeSet: ReadonlySet<string>,
): {
  kind: JobReportFailureKind
  code: string | null
  message: string
} {
  const code = extractResearchErrorCode(err)
  const status = isAxiosError(err) ? err.response?.status : undefined
  const message = err instanceof Error ? err.message : String(err)
  if (status === 410 || (code !== null && restrictedCodeSet.has(code))) {
    return { kind: 'restricted', code, message }
  }
  if (status === 503) return { kind: 'retryable', code, message }
  return { kind: 'unavailable', code, message }
}

/**
 * 通用 Job 报告读取：失败分类/清空旧正文/显式重试语义的唯一实现。
 *
 * `restrictedCodes` 与 `fetchReport` 通过 ref 读取最新值（render 时同步），
 * 因此调用方可以安全传入内联数组/内联函数——它们的变化不会进入 effect
 * 依赖，不会因为父组件每次渲染而重复发请求。effect 只在
 * `attempt/enabled/jobId/projectId` 变化时重新执行。
 */
export function useJobReport<TReport>(
  projectId: string,
  jobId: string | null,
  enabled: boolean,
  restrictedCodes: readonly string[],
  fetchReport: (projectId: string, jobId: string) => Promise<TReport>,
): UseJobReportState<TReport> & { retry: () => void } {
  const [state, setState] = useState<UseJobReportState<TReport>>({
    report: null,
    error: null,
    errorCode: null,
    failureKind: null,
    loading: false,
  })
  // 503 可重试：显式递增触发一次新请求（不做自动重试，保持 fork 无客户端
  // 自动重试的既有纪律）。
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((value) => value + 1), [])

  // 调用方可能传内联数组/函数：用 ref 只保留「最新值」，effect 依赖收敛为
  // 真正决定请求语义的四个标量，避免渲染即重发。
  const restrictedCodesRef = useRef(restrictedCodes)
  const fetchReportRef = useRef(fetchReport)
  restrictedCodesRef.current = restrictedCodes
  fetchReportRef.current = fetchReport

  useEffect(() => {
    if (!enabled || !jobId || !projectId) {
      setState({
        report: null,
        error: null,
        errorCode: null,
        failureKind: null,
        loading: false,
      })
      return
    }
    let cancelled = false
    setState({
      report: null,
      error: null,
      errorCode: null,
      failureKind: null,
      loading: true,
    })
    const restrictedCodeSet: ReadonlySet<string> = new Set(restrictedCodesRef.current)
    fetchReportRef.current(projectId, jobId)
      .then((report) => {
        if (!cancelled) {
          setState({
            report,
            error: null,
            errorCode: null,
            failureKind: null,
            loading: false,
          })
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        const failure = classifyFailure(err, restrictedCodeSet)
        // 失败即丢弃正文：410/503/409 都不得展示上一次成功拉取的报告。
        setState({
          report: null,
          error: failure.message,
          errorCode: failure.code,
          failureKind: failure.kind,
          loading: false,
        })
      })
    return () => {
      cancelled = true
    }
  }, [attempt, enabled, jobId, projectId])

  return { ...state, retry }
}

export function useCompareReport(
  projectId: string,
  jobId: string | null,
  enabled: boolean,
): UseCompareReportState & { retry: () => void } {
  return useJobReport<ResearchCompareReportResponse>(
    projectId,
    jobId,
    enabled,
    COMPARE_REPORT_RESTRICTED_CODES,
    getCompareReport,
  )
}

/** #1442：`research_long` / `research_extra_long` 报告读取。 */
export function useLongReport(
  projectId: string,
  jobId: string | null,
  enabled: boolean,
): UseLongReportState & { retry: () => void } {
  return useJobReport<ResearchLongReportResponse>(
    projectId,
    jobId,
    enabled,
    LONG_REPORT_RESTRICTED_CODES,
    getLongReport,
  )
}
