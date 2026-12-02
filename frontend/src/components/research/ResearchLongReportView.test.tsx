import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// #1442：research_long / research_extra_long 结果回访视图——report 端点的
// 成功（markdown + citations）、`citations_recorded` 语义，以及 410/503/409
// 终态。长研究视图**不得**并读 GET /jobs/{id}（没有 compare 段），这里把
// getJob 也替身化并在用例中断言未被调用。

vi.mock('@/lib/research/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/research/api')>()
  return {
    ...actual,
    getLongReport: vi.fn(),
    getJob: vi.fn(),
  }
})

import { getJob, getLongReport } from '@/lib/research/api'
import { ResearchLongReportView } from './ResearchLongReportView'
import type { ResearchJob, ResearchLongReportResponse } from '@/lib/research/types'

function job(overrides: Partial<ResearchJob> = {}): ResearchJob {
  return {
    job_id: 'job_long',
    project_id: 'proj_1',
    job_type: 'research_long',
    status: 'completed',
    stage: null,
    progress: 1,
    model_id: 'm-local',
    generation_epoch: 1,
    retry_count: 0,
    last_error: null,
    result_ref: 'job_long-report',
    created_at: '2026-12-01T02:00:00Z',
    updated_at: '2026-12-01T02:05:00Z',
    ...overrides,
  }
}

const REPORT: ResearchLongReportResponse = {
  job_id: 'job_long',
  status: 'completed',
  report: { ref: 'job_long-report', markdown: '# 长研究报告\n\n结论正文（synthetic）' },
  citations: [
    {
      canonical_citation_id: 'cid-1',
      snapshot: { doc_id: 'doc_a', claim: '合成引用依据', page_idx: 0 },
    },
  ],
  citations_recorded: true,
}

function axiosError(status: number, code?: string): Error {
  const err = new Error(`Request failed with status code ${status}`) as Error & {
    isAxiosError?: boolean
    response?: { status: number; data: { detail?: { code?: string } } }
  }
  err.isAxiosError = true
  err.response = { status, data: code === undefined ? {} : { detail: { code } } }
  return err
}

function renderView(overrides: Partial<ResearchJob> = {}) {
  const onCitationJump = vi.fn()
  return render(<ResearchLongReportView job={job(overrides)} onCitationJump={onCitationJump} />)
}

async function openView() {
  fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))
  await waitFor(() => expect(screen.getByTestId('long-report-content')).toBeInTheDocument())
}

describe('ResearchLongReportView · #1442 长研究报告回访', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('completed：展开后读取长研究报告，渲染 markdown + citations（不并读 job detail）', async () => {
    vi.mocked(getLongReport).mockResolvedValue(REPORT)
    renderView()

    // 未展开前不发起请求
    expect(getLongReport).not.toHaveBeenCalled()
    await openView()

    expect(getLongReport).toHaveBeenCalledWith('proj_1', 'job_long')
    // 长研究视图不读 compare 专属的 GET /jobs/{id}
    expect(getJob).not.toHaveBeenCalled()
    expect(screen.getByText(/结论正文/)).toBeInTheDocument()
    expect(screen.getByTestId('research-citations')).toBeInTheDocument()
    expect(screen.queryByTestId('long-report-citations-not-recorded')).toBeNull()
    expect(screen.queryByTestId('long-report-restricted')).toBeNull()
  })

  it('citations_recorded=false：渲染未记录提示，引用区为空', async () => {
    vi.mocked(getLongReport).mockResolvedValue({
      ...REPORT,
      citations: [],
      citations_recorded: false,
    })
    renderView()
    await openView()

    expect(screen.getByTestId('long-report-citations-not-recorded')).toHaveTextContent(
      'research.longReportCitationsNotRecorded',
    )
    expect(screen.getByText(/结论正文/)).toBeInTheDocument()
    // 未记录 ≠ 已记录的空引用列表：不得渲染 citations 区
    expect(screen.queryByTestId('research-citations')).toBeNull()
  })

  it('citations_recorded=true 且 citations 为空：只渲染空引用区，不渲染未记录提示', async () => {
    vi.mocked(getLongReport).mockResolvedValue({
      ...REPORT,
      citations: [],
      citations_recorded: true,
    })
    renderView()
    await openView()

    expect(screen.getByText(/结论正文/)).toBeInTheDocument()
    expect(screen.queryByTestId('long-report-citations-not-recorded')).toBeNull()
    expect(screen.queryByTestId('research-citations')).toBeNull()
  })

  it('响应缺 citations_recorded（旧后端）：按已记录容错，正常渲染正文/引用，不显示未记录提示', async () => {
    const legacyReport: Partial<ResearchLongReportResponse> = { ...REPORT }
    delete legacyReport.citations_recorded
    vi.mocked(getLongReport).mockResolvedValue(
      legacyReport as ResearchLongReportResponse,
    )
    renderView()
    await openView()

    expect(screen.getByText(/结论正文/)).toBeInTheDocument()
    expect(screen.getByTestId('research-citations')).toBeInTheDocument()
    expect(screen.queryByTestId('long-report-citations-not-recorded')).toBeNull()
  })

  it('report 410 revoked：受限占位，不渲染正文/引用', async () => {
    vi.mocked(getLongReport).mockRejectedValue(
      axiosError(410, 'research_report_sources_revoked'),
    )
    renderView()
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))

    const restricted = await screen.findByTestId('long-report-restricted')
    expect(restricted).toHaveTextContent('research.compareReportRestrictedRevoked')
    expect(restricted).toHaveAttribute('data-code', 'research_report_sources_revoked')
    expect(screen.queryByTestId('long-report-content')).toBeNull()
    expect(screen.queryByText(/结论正文/)).toBeNull()
    expect(screen.queryByTestId('research-citations')).toBeNull()
  })

  it('report 410 unverifiable：受限占位使用无法核验文案，不含正文', async () => {
    vi.mocked(getLongReport).mockRejectedValue(
      axiosError(410, 'research_report_sources_unverifiable'),
    )
    renderView()
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))

    const restricted = await screen.findByTestId('long-report-restricted')
    expect(restricted).toHaveTextContent('research.compareReportRestrictedUnverifiable')
    expect(restricted).toHaveAttribute('data-code', 'research_report_sources_unverifiable')
    expect(screen.queryByTestId('long-report-content')).toBeNull()
  })

  it('report 410 未知 code：仍按 restricted fail-closed 展示受限占位（无正文/引用）', async () => {
    vi.mocked(getLongReport).mockRejectedValue(
      axiosError(410, 'research_report_sources_other'),
    )
    renderView()
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))

    const restricted = await screen.findByTestId('long-report-restricted')
    expect(restricted).toHaveTextContent('research.compareReportRestrictedTitle')
    expect(restricted).toHaveTextContent('research.compareReportRestrictedGeneric')
    expect(restricted).toHaveAttribute('data-code', 'research_report_sources_other')
    expect(screen.queryByTestId('long-report-content')).toBeNull()
    expect(screen.queryByText(/结论正文/)).toBeNull()
    expect(screen.queryByTestId('research-citations')).toBeNull()
  })

  it('410 之后不得展示缓存/旧正文（先成功、关闭、再打开遇 410）', async () => {
    vi.mocked(getLongReport).mockResolvedValueOnce(REPORT)
    renderView()
    await openView()
    expect(screen.getByText(/结论正文/)).toBeInTheDocument()

    // 关闭报告（enabled=false → hook 清空），再次打开时服务端返回 410
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))
    await waitFor(() => expect(screen.queryByTestId('long-report-content')).toBeNull())
    vi.mocked(getLongReport).mockRejectedValueOnce(
      axiosError(410, 'research_report_sources_revoked'),
    )
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))
    await screen.findByTestId('long-report-restricted')
    expect(screen.queryByText(/结论正文/)).toBeNull()
    expect(screen.queryByTestId('long-report-content')).toBeNull()
  })

  it('report 503：可重试；显式点重试后再发一次请求并渲染正文', async () => {
    vi.mocked(getLongReport)
      .mockRejectedValueOnce(axiosError(503, 'session_store_unavailable'))
      .mockResolvedValueOnce(REPORT)
    renderView()
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))

    const retryable = await screen.findByTestId('long-report-retryable')
    expect(retryable).toHaveTextContent('research.compareReportRetryable')
    expect(screen.queryByTestId('long-report-content')).toBeNull()
    expect(getLongReport).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('long-report-retry'))
    await waitFor(() =>
      expect(screen.getByTestId('long-report-content')).toBeInTheDocument(),
    )
    expect(screen.getByText(/结论正文/)).toBeInTheDocument()
    expect(getLongReport).toHaveBeenCalledTimes(2)
  })

  it('report 409 research_report_unavailable：不可用文案（不可重试）', async () => {
    vi.mocked(getLongReport).mockRejectedValue(
      axiosError(409, 'research_report_unavailable'),
    )
    renderView()
    fireEvent.click(screen.getByTestId('long-report-toggle-job_long'))

    await waitFor(() => {
      expect(screen.getByTestId('long-report-unavailable')).toHaveTextContent(
        'research.compareReportError',
      )
    })
    expect(screen.queryByTestId('long-report-restricted')).toBeNull()
    expect(screen.queryByTestId('long-report-retryable')).toBeNull()
    expect(screen.queryByTestId('long-report-retry')).toBeNull()
    expect(getLongReport).toHaveBeenCalledTimes(1)
  })

  it('research_extra_long completed 同样渲染入口', async () => {
    vi.mocked(getLongReport).mockResolvedValue(REPORT)
    renderView({ job_type: 'research_extra_long' })
    await openView()
    expect(getLongReport).toHaveBeenCalledWith('proj_1', 'job_long')
  })

  it('未完成 / 无 result_ref：不渲染入口（既有语义不变）', () => {
    render(
      <ResearchLongReportView
        job={job({ status: 'running', result_ref: null })}
      />,
    )
    expect(screen.queryByTestId('long-report-toggle-job_long')).toBeNull()
    expect(getLongReport).not.toHaveBeenCalled()
  })
})
