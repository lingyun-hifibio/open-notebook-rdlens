import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useResearchJobs, POLL_INTERVAL_MS, PURGE_CONFIRM_DELAY_MS, readStoredJobIds } from './use-research-jobs'
import {
  cancelJob,
  createCompare,
  createMindMap,
  getJob,
  listJobs,
  retryCoverageJob,
} from '@/lib/research/api'
import type { ResearchJob } from '@/lib/research/types'
import type { ResearchPage } from '@/lib/types/research'

/** #243 §6.4：调用方传入的 confirmed 全局模型快照 */
const MODEL = 'm-local'

// UI-03 Red：Job 交互状态机（契约 v0 §10）——浏览器关闭后按 job_id 恢复
// 查看（REQ-JOB-02）、终态一次（轮询不回归）、显式取消（queued/running →
// cancelling → cancelled）、Compare 51 篇不入队（REQ-QUOTA-01）、
// 本地状态不是持久 Job 状态（每轮询以服务端为准）。
// #243 §6.4：createCompare 接受 required modelId（confirmed 全局模型快照），
// 不在执行时读取执行偏好；无模型 fail-closed 不创建。

vi.mock('@/lib/research/api', () => ({
  saveResultFromResult: vi.fn(),
  createCompare: vi.fn(),
  createMindMap: vi.fn(),
  getJob: vi.fn(),
  // Issue #311：必须给默认空页——裸 vi.fn() 返回 undefined 会让
  // refreshList 抛 TypeError 被静默 catch 吞掉，测试假绿
  listJobs: vi.fn(async (): Promise<ResearchPage<ResearchJob>> => ({
    items: [],
    next_cursor: null,
  })),
  cancelJob: vi.fn(),
  retryCoverageJob: vi.fn(),
  newIdempotencyKey: vi.fn(() => 'ik-retry'),
}))

function job(id: string, status: ResearchJob['status'], overrides: Partial<ResearchJob> = {}): ResearchJob {
  return {
    job_id: id,
    project_id: 'proj_1',
    job_type: 'deep_compare',
    status,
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

describe('useResearchJobs', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('挂载后从 localStorage 恢复 job_id 并 GET 回源（浏览器关闭后可恢复查看）', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_9']))
    vi.mocked(getJob).mockResolvedValue(job('job_9', 'completed', { result_ref: 'art_1', progress: 1 }))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_9')
    expect(result.current.jobs).toHaveLength(1)
    expect(result.current.jobs[0]).toMatchObject({ job_id: 'job_9', status: 'completed', result_ref: 'art_1' })
  })

  it('Compare 51 篇：拒绝且不调用创建 API；空选拒绝', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_new', 'queued'))
    vi.mocked(createCompare).mockResolvedValue({ job_id: 'job_new', status: 'queued' })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))

    const over50 = Array.from({ length: 51 }, (_, i) => `doc_${i}`)
    let created: ResearchJob | null = null
    act(() => {
      created = result.current.createCompare(over50, MODEL)
    })
    expect(created).toBeNull()
    expect(createCompare).not.toHaveBeenCalled()
    expect(result.current.error).toMatch(/50/)

    act(() => {
      created = result.current.createCompare([], MODEL)
    })
    expect(created).toBeNull()
    expect(createCompare).not.toHaveBeenCalled()

    act(() => {
      result.current.createCompare(['doc_1', 'doc_2'], MODEL)
    })
    // 创建链（POST → GET 回源）为异步：冲刷后再断言，避免游离更新
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(createCompare).toHaveBeenCalledWith('proj_1', {
      job_type: 'deep_compare', // 契约 §8.3 必填；镜像 RDLens
      // test_compare.py::TestCompareApi::test_fork_ui_serialized_body_creates_deep_compare_job
      document_ids: ['doc_1', 'doc_2'],
      group_size: undefined,
      mode: 'deep_compare',
      model_id: 'm-local',
    })
  })

  it('#243 §6.4：无 confirmed 模型 → 拒绝创建且不调用 API', () => {
    vi.mocked(getJob).mockResolvedValue(job('job_new', 'queued'))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))

    act(() => {
      result.current.createCompare(['doc_1'], '')
    })
    expect(createCompare).not.toHaveBeenCalled()
    expect(result.current.error).toMatch(/select a research model/i)
  })

  it('#1017 C05 声明范围 all：不触发 legacy 空选守卫，发 c05-v1 + 精确三键 source_scope + 顶层 note_ids', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_c05', 'queued'))
    vi.mocked(createCompare).mockResolvedValue({ job_id: 'job_c05', status: 'queued' })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))

    act(() => {
      result.current.createCompareDeclaredScope({ mode: 'all', sourceIds: [] }, MODEL, 6)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(createCompare).toHaveBeenCalledWith(
      'proj_1',
      {
        job_type: 'deep_compare',
        source_scope: { mode: 'all', source_ids: [], single_source_id: null },
        note_ids: [],
        group_size: 6,
        mode: 'deep_compare',
        model_id: MODEL,
      },
      { contract: 'c05-v1' },
    )
    // 不得把声明范围降级成 legacy document_ids 载荷
    const wire = vi.mocked(createCompare).mock.calls[0][1] as unknown as Record<string, unknown>
    expect(wire.document_ids).toBeUndefined()
    expect(result.current.errorCode).toBeNull()
  })

  it('#1017 C05 声明范围 selected：source_ids 原样发送（含分页外 id），不写 document_ids', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_c05', 'queued'))
    vi.mocked(createCompare).mockResolvedValue({ job_id: 'job_c05', status: 'queued' })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))

    act(() => {
      result.current.createCompareDeclaredScope(
        { mode: 'selected', sourceIds: ['src_1', 'src_2', 'src_offpage'] },
        MODEL,
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    const [projectArg, wire, options] = vi.mocked(createCompare).mock.calls[0]
    const selectedWire = wire as unknown as Record<string, unknown>
    expect(projectArg).toBe('proj_1')
    expect(selectedWire.source_scope).toEqual({
      mode: 'selected',
      source_ids: ['src_1', 'src_2', 'src_offpage'],
      single_source_id: null,
    })
    expect(selectedWire.note_ids).toEqual([])
    expect(selectedWire.document_ids).toBeUndefined()
    expect(options).toEqual({ contract: 'c05-v1' })
  })

  it('#1017 C05 声明范围 selected 空/超硬上限：前置拒绝且不发请求（稳定码）', async () => {
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))

    act(() => {
      result.current.createCompareDeclaredScope({ mode: 'selected', sourceIds: [] }, MODEL)
    })
    expect(createCompare).not.toHaveBeenCalled()
    expect(result.current.errorCode).toBe('compare-empty')

    const over50 = Array.from({ length: 51 }, (_, i) => `src_${i}`)
    act(() => {
      result.current.createCompareDeclaredScope({ mode: 'selected', sourceIds: over50 }, MODEL)
    })
    expect(createCompare).not.toHaveBeenCalled()
    expect(result.current.errorCode).toBe('compare-over-hard')
  })

  it('#1017 C05 声明范围无模型：fail-closed 不发请求', async () => {
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    act(() => {
      result.current.createCompareDeclaredScope({ mode: 'all', sourceIds: [] }, '')
    })
    expect(createCompare).not.toHaveBeenCalled()
    expect(result.current.errorCode).toBe('no-model')
  })

  it('创建 Compare 成功后写入 localStorage 并拉取 Job 状态', async () => {
    vi.mocked(createCompare).mockResolvedValue({ job_id: 'job_new', status: 'queued' })
    vi.mocked(getJob).mockResolvedValue(job('job_new', 'queued'))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    act(() => {
      result.current.createCompare(['doc_1'], MODEL)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(JSON.parse(localStorage.getItem('rdlens.research.jobs.proj_1') ?? '[]')).toEqual(['job_new'])
    expect(result.current.jobs.some((j) => j.job_id === 'job_new')).toBe(true)
  })

  it('轮询更新非终态 Job；终态一次——迟到 running 响应不回归已完成状态', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_1']))
    let n = 0
    vi.mocked(getJob).mockImplementation(async (_pid, jid) => {
      n += 1
      // 挂载恢复 → running；第一次轮询 → completed；之后迟到旧响应 → running
      if (n === 1) return job(jid, 'running', { progress: 0.5 })
      if (n === 2) return job(jid, 'completed', { progress: 1, result_ref: 'art_1' })
      return job(jid, 'running', { progress: 0.5 })
    })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(result.current.jobs[0].status).toBe('completed')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(result.current.jobs[0].status).toBe('completed')
    expect(result.current.jobs[0].result_ref).toBe('art_1')
  })

  it('显式取消：running → cancel POST；乐观 cancelling → 轮询到 cancelled 终态', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_1']))
    const log: string[] = []
    let n = 0
    vi.mocked(getJob).mockImplementation(async (_pid, jid) => {
      n += 1
      const statuses: ResearchJob['status'][] = ['running', 'cancelling', 'cancelled']
      const status = statuses[n - 1] ?? 'cancelled'
      log.push(`getJob#${n}->${status}`)
      return job(jid, status)
    })
    vi.mocked(cancelJob).mockResolvedValue(undefined)

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    await act(async () => {
      result.current.cancel('job_1')
      // 刷新 cancel 链（POST → 回源）后推进轮询，一次完成全部状态转换
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(cancelJob).toHaveBeenCalledWith('proj_1', 'job_1')
    expect(log).toEqual(['getJob#1->running', 'getJob#2->cancelling', 'getJob#3->cancelled'])
    expect(result.current.jobs[0].status).toBe('cancelled')
  })

  it('取消尚未进入本地列表的 Job：仍按 jobId 直连取消 API', async () => {
    vi.mocked(cancelJob).mockResolvedValue(undefined)
    vi.mocked(getJob).mockResolvedValue(job('job_missing', 'cancelling'))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => {
      result.current.cancel('job_missing')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(cancelJob).toHaveBeenCalledWith('proj_1', 'job_missing')
    expect(result.current.jobs.find((item) => item.job_id === 'job_missing')?.status).toBe(
      'cancelling',
    )
  })

  it('取消已终态 Job：不调用 API 并报错（契约 §10.3：completed → 409）', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_1']))
    vi.mocked(getJob).mockImplementation(async (_pid, jid) => job(jid, 'completed', { progress: 1 }))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    act(() => {
      result.current.cancel('job_1')
    })
    expect(cancelJob).not.toHaveBeenCalled()
    expect(result.current.error).toMatch(/cancel/i)
  })

  it('取消失败（HTTP 错误）恢复服务端状态并报错', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_1']))
    vi.mocked(getJob).mockResolvedValue(job('job_1', 'running'))
    vi.mocked(cancelJob).mockRejectedValue(new Error('409 Conflict'))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => {
      result.current.cancel('job_1')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.error).toBe('409 Conflict')
    expect(result.current.jobs[0].status).toBe('running')
  })
})

// ── COV-09：Coverage Job 登记与 outcome_unknown 人工重试（§12.2） ──

describe('useResearchJobs coverage（COV-09）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('registerCoverageJob：写 localStorage + 立即回源 + 进入轮询列表（刷新后可恢复）', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_cov', 'queued', { job_type: 'research_coverage' }))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      result.current.registerCoverageJob('job_cov')
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(localStorage.getItem('rdlens.research.jobs.proj_1')).toContain('job_cov')
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_cov')
    expect(result.current.jobs).toHaveLength(1)
    expect(result.current.jobs[0]).toMatchObject({ job_id: 'job_cov', job_type: 'research_coverage' })
  })

  it('retryCoverage 成功：新幂等键 + 确认计费风险 → 回源刷新，返回 true', async () => {
    const queued = job('job_cov', 'queued', { job_type: 'research_coverage' })
    vi.mocked(getJob).mockResolvedValue(queued)
    vi.mocked(retryCoverageJob).mockResolvedValue({
      job_id: 'job_cov', status: 'queued', generation_id: 'gen_new', session_id: 's1',
      retry_of_generation_id: 'gen_old',
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      result.current.registerCoverageJob('job_cov')
      await vi.advanceTimersByTimeAsync(0)
    })
    let ok = false
    await act(async () => {
      ok = await result.current.retryCoverage('job_cov')
    })
    expect(ok).toBe(true)
    expect(retryCoverageJob).toHaveBeenCalledWith('proj_1', 'job_cov', 'ik-retry')
    // 重试后立即回源刷新（Job 回到 queued，轮询继续）
    expect(getJob).toHaveBeenCalledTimes(2)
  })

  it('retryCoverage 失败：返回 false 且 error 可见', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_cov', 'failed', { job_type: 'research_coverage' }))
    vi.mocked(retryCoverageJob).mockRejectedValue(new Error('409: reuse of old idempotency key'))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    let ok: boolean | null = null
    await act(async () => {
      ok = await result.current.retryCoverage('job_cov')
    })
    expect(ok).toBe(false)
    expect(result.current.error).toContain('409')
  })
})

// ── Issue #311：服务端列表恢复（换设备不失联） ──

/** 伪造 axios 404 错误（isAxiosError 按属性判定，plain object 即可） */
function axios404(): Error {
  return Object.assign(new Error('Request failed with status code 404'), {
    isAxiosError: true,
    response: { status: 404 },
  })
}

describe('useResearchJobs 服务端列表恢复（Issue #311）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()
    // clearAllMocks 不清除工厂默认实现，这里显式恢复空页（防用例间泄漏）
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('挂载合并服务端列表与 localStorage 去重（并集无重复；storage-only id 仍回源）', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_1', 'completed', { progress: 1 }), job('job_2', 'running', { progress: 0.5 })],
      next_cursor: null,
    })
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_2', 'job_3']))
    vi.mocked(getJob).mockResolvedValue(job('job_3', 'queued'))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(listJobs).toHaveBeenCalledWith('proj_1', { limit: 100 })
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_3')
    const ids = result.current.jobs.map((j) => j.job_id).sort()
    expect(ids).toEqual(['job_1', 'job_2', 'job_3'])
  })

  it('listJobs 失败 → 静默回退 localStorage 恢复，error 为 null（旧后端兼容）', async () => {
    vi.mocked(listJobs).mockRejectedValue(axios404())
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_9']))
    vi.mocked(getJob).mockResolvedValue(job('job_9', 'completed', { progress: 1 }))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(result.current.jobs).toHaveLength(1)
    expect(result.current.jobs[0]).toMatchObject({ job_id: 'job_9' })
    expect(result.current.error).toBeNull()
  })

  it('window focus 触发列表刷新：新 Job 入列并进入轮询（跨设备可见）', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_focus', 'queued'))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(listJobs).toHaveBeenCalledTimes(1)

    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_focus', 'queued', { progress: 0.2 })],
      next_cursor: null,
    })
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(listJobs).toHaveBeenCalledTimes(2)
    expect(result.current.jobs.some((j) => j.job_id === 'job_focus')).toBe(true)

    // 新 Job 进入轮询集合
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_focus')
  })

  it('终态列表 Job 不参与轮询（terminalLockedRef）', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_done', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    vi.mocked(getJob).mockResolvedValue(job('job_done', 'completed', { progress: 1 }))

    renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    })
    expect(getJob).not.toHaveBeenCalledWith('proj_1', 'job_done')
  })

  it('非终态列表 Job 进入轮询', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_run', 'running', { progress: 0.3 })],
      next_cursor: null,
    })
    vi.mocked(getJob).mockResolvedValue(job('job_run', 'running', { progress: 0.6 }))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_run')
    expect(result.current.jobs[0]).toMatchObject({ job_id: 'job_run', progress: 0.6 })
  })

  it('创建 Compare 成功后刷新服务端列表', async () => {
    vi.mocked(createCompare).mockResolvedValue({ job_id: 'job_new', status: 'queued' })
    vi.mocked(getJob).mockResolvedValue(job('job_new', 'queued'))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(listJobs).toHaveBeenCalledTimes(1)
    act(() => {
      result.current.createCompare(['doc_1'], MODEL)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(listJobs).toHaveBeenCalledTimes(2)
  })

  it('getJob 404（Job 已 purge）→ 延时确认仍 404 后剪 localStorage，不再空轮询', async () => {
    localStorage.setItem(
      'rdlens.research.jobs.proj_1',
      JSON.stringify(['job_dead', 'job_live']),
    )
    vi.mocked(getJob).mockImplementation(async (_pid, jid) => {
      if (jid === 'job_dead') throw axios404()
      return job(jid, 'queued')
    })

    renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      // 越过 1s purge 确认延时 + 多个轮询周期
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3)
    })

    // RWV2-41：首次 404（回源） + 一次确认回源 = 2 次；确认后落定 purge
    const deadCalls = vi
      .mocked(getJob)
      .mock.calls.filter(([, jid]) => jid === 'job_dead').length
    expect(deadCalls).toBe(2)
    const liveCalls = vi
      .mocked(getJob)
      .mock.calls.filter(([, jid]) => jid === 'job_live').length
    expect(liveCalls).toBeGreaterThanOrEqual(3)
    // 死 id 从 localStorage 剪除（后续 mount 不再触发 404 GET）
    expect(readStoredJobIds('proj_1')).toEqual(['job_live'])
  })

  it('getJob 404 后确认回源成功（瞬时 404）→ 中止 purge、恢复轮询', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_flaky']))
    let deadOnce = false
    vi.mocked(getJob).mockImplementation(async (_pid, jid) => {
      if (jid === 'job_flaky' && !deadOnce) {
        deadOnce = true
        throw axios404()
      }
      return job(jid, 'running')
    })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      // 首次 404 → 1s 确认 → 成功：重新登记轮询
      await vi.advanceTimersByTimeAsync(PURGE_CONFIRM_DELAY_MS + POLL_INTERVAL_MS * 2)
    })

    // 瞬时 404 不落定 purge：id 保留在 localStorage，job 保留在视图且继续轮询
    expect(readStoredJobIds('proj_1')).toEqual(['job_flaky'])
    expect(result.current.jobs.some((j) => j.job_id === 'job_flaky')).toBe(true)
    const calls = vi.mocked(getJob).mock.calls.filter(([, jid]) => jid === 'job_flaky')
    expect(calls.length).toBeGreaterThanOrEqual(3)
  })

  it('projectId 切换：jobs 清空 + 旧项目在途列表响应不合并（跨项目污染守卫）', async () => {
    let resolveP1:
      | ((page: ResearchPage<ResearchJob>) => void)
      | null = null
    vi.mocked(getJob).mockResolvedValue(job('job_9', 'running'))
    vi.mocked(listJobs).mockImplementation(async (pid) => {
      if (pid === 'proj_1') {
        return new Promise((resolve) => {
          resolveP1 = resolve
        })
      }
      return { items: [], next_cursor: null }
    })

    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_9']))
    const { result, rerender } = renderHook(
      ({ projectId }) => useResearchJobs({ projectId }),
      { initialProps: { projectId: 'proj_1' } },
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs).toHaveLength(1)

    // 切换项目：视图立即清空
    rerender({ projectId: 'proj_2' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs).toHaveLength(0)

    // proj_1 的在途列表响应迟到返回：不得合并进 proj_2 视图
    await act(async () => {
      resolveP1?.({ items: [job('job_old_proj_1', 'running')], next_cursor: null })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs).toHaveLength(0)
    expect(
      result.current.jobs.some((j) => j.job_id === 'job_old_proj_1'),
    ).toBe(false)
  })
})

// ── RWV2-41（Fork #46）：触发矩阵 / 全量枚举 / 单飞 / 冷却 / 富化 / 对账 ──

function coverageJob(id: string, overrides: Partial<ResearchJob> = {}): ResearchJob {
  return job(id, 'completed', {
    job_type: 'research_coverage',
    result_ref: 'art_cov_1',
    progress: 1,
    coverage: {
      synthesis_scope: 'all_selected',
      contract_version: null,
      execution_plan_version: null,
      prompt_bundle_version: null,
      generation_id: null,
    },
    ...overrides,
  })
}

describe('useResearchJobs RWV2-41 全量枚举与触发矩阵', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('全量枚举跟随 next_cursor：>100 处非终态任务被发现并进入轮询', async () => {
    vi.mocked(listJobs).mockImplementation(async (_pid, params) => {
      if (params?.cursor === 'c2') {
        return { items: [job('job_buried', 'running', { progress: 0.2 })], next_cursor: null }
      }
      return {
        items: [job('job_page1_done', 'completed', { progress: 1 })],
        next_cursor: params?.cursor === 'c1' ? 'c2' : 'c1',
      }
    })
    vi.mocked(getJob).mockResolvedValue(job('job_buried', 'running', { progress: 0.4 }))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(result.current.jobs.map((j) => j.job_id).sort()).toEqual([
      'job_buried',
      'job_page1_done',
    ])
    // 深埋的非终态任务进入轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_buried')
    expect(result.current.jobs.find((j) => j.job_id === 'job_buried')).toMatchObject({
      progress: 0.4,
    })
  })

  it('跨页重复 id 去重；listStatus loading→ready', async () => {
    vi.mocked(listJobs).mockImplementation(async (_pid, params) => {
      if (params?.cursor === 'c1') {
        return { items: [job('job_dup', 'completed', { progress: 1 })], next_cursor: null }
      }
      return {
        items: [job('job_dup', 'running', { progress: 0.1 })],
        next_cursor: 'c1',
      }
    })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    expect(result.current.listStatus).toBe('loading')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.listStatus).toBe('ready')
    expect(result.current.jobs).toHaveLength(1)
    expect(result.current.listError).toBeNull()
  })

  it('重复 cursor 守卫：畸形响应按失败处理，不无限翻页', async () => {
    vi.mocked(listJobs).mockImplementation(async (_pid, params) => ({
      items: [job('job_x', 'running')],
      next_cursor: params?.cursor === 'loop' ? 'loop' : 'loop',
    }))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.listStatus).toBe('error')
    expect(result.current.listError).toMatch(/repeated cursor/)
    // 只发了两页请求（首页 + 重复 cursor 页），未死循环
    expect(vi.mocked(listJobs).mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('refreshActivity 单飞：在途全量枚举时重复触发被忽略', async () => {
    let resolvePage: ((p: ResearchPage<ResearchJob>) => void) | null = null
    vi.mocked(listJobs).mockImplementation(
      () => new Promise<ResearchPage<ResearchJob>>((resolve) => {
        resolvePage = resolve
      }),
    )

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      result.current.refreshActivity()
      result.current.refreshActivity()
    })
    expect(vi.mocked(listJobs).mock.calls.length).toBe(1)
    await act(async () => {
      resolvePage?.({ items: [], next_cursor: null })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.listStatus).toBe('ready')
  })

  it('focus 刷新带 30s 冷却且只拉第一页', async () => {
    vi.mocked(getJob).mockResolvedValue(job('job_focus_new', 'queued'))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const callsAfterMount = vi.mocked(listJobs).mock.calls.length

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.mocked(listJobs).mock.calls.length).toBe(callsAfterMount + 1)

    // 冷却内再次 focus：不发请求
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.mocked(listJobs).mock.calls.length).toBe(callsAfterMount + 1)

    // 越过冷却：再 focus 生效
    await act(async () => {
      vi.mocked(listJobs).mockResolvedValue({
        items: [job('job_focus_new', 'queued')],
        next_cursor: null,
      })
      await vi.advanceTimersByTimeAsync(31_000)
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.mocked(listJobs).mock.calls.length).toBe(callsAfterMount + 2)
    expect(result.current.jobs.some((j) => j.job_id === 'job_focus_new')).toBe(true)
  })

  it('listJobs 失败：listStatus=error + listError；retryList 恢复 ready', async () => {
    vi.mocked(listJobs).mockRejectedValue(axios404())
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.listStatus).toBe('error')
    expect(result.current.listError).not.toBeNull()
    // 兼容：#311 语义 error（动作错误通道）保持 null
    expect(result.current.error).toBeNull()

    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_after_retry', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    await act(async () => {
      result.current.retryList()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.listStatus).toBe('ready')
    expect(result.current.listError).toBeNull()
    expect(result.current.jobs.some((j) => j.job_id === 'job_after_retry')).toBe(true)
  })

  it('页数上限截断：达 MAX_JOB_LIST_PAGES 后停止翻页、状态 ready、不死循环', async () => {
    // 制造 200 页长链；页面数远超上限
    vi.mocked(listJobs).mockImplementation(async (_pid, params) => {
      const idx = params?.cursor === undefined ? 0 : Number(params.cursor.slice(1))
      const next = idx + 1 < 200 ? `c${idx + 1}` : null
      return {
        items: [job(`job_page_${idx}`, 'completed', { progress: 1 })],
        next_cursor: next,
      }
    })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // 上限 100 页：请求数受控（不无限翻页）；截断后不进入 error
    expect(vi.mocked(listJobs).mock.calls.length).toBe(100)
    expect(result.current.listStatus).toBe('ready')
    expect(result.current.listError).toBeNull()
    expect(result.current.jobs.length).toBeGreaterThan(0)
  })

  it('projectId 切换：清空 purge timer/集合，旧项目延时确认不再触发', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_dead_switch']))
    vi.mocked(getJob).mockRejectedValue(axios404())
    const { rerender } = renderHook(
      ({ projectId }) => useResearchJobs({ projectId }),
      { initialProps: { projectId: 'proj_1' } },
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const deadCallsAfterSwitchWait = () =>
      vi.mocked(getJob).mock.calls.filter(([, jid]) => jid === 'job_dead_switch').length

    rerender({ projectId: 'proj_2' })
    await act(async () => {
      // 越过确认延时：timer 应已随项目切换清理
      await vi.advanceTimersByTimeAsync(PURGE_CONFIRM_DELAY_MS * 3)
    })
    // 首次回源 404 一次后不再有任何该 id 的 GET
    expect(deadCallsAfterSwitchWait()).toBeLessThanOrEqual(1)
  })
})

describe('useResearchJobs RWV2-41 coverage 富化与权威对账', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })
    vi.mocked(getJob).mockResolvedValue(coverageJob('job_cov'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('列表行无 coverage 段：ensureCoverageDetails 回源富化，且去重不再重复 GET', async () => {
    // 列表快照：research_coverage 终态（服务端列表行不含 coverage 段）
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_cov', 'completed', { job_type: 'research_coverage', result_ref: 'art_cov_1', progress: 1 })],
      next_cursor: null,
    })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // 终态 coverage 任务不轮询 → 富化前无 coverage、无 GET
    expect(getJob).not.toHaveBeenCalledWith('proj_1', 'job_cov')
    expect(result.current.jobs.find((j) => j.job_id === 'job_cov')?.coverage).toBeUndefined()

    await act(async () => {
      result.current.ensureCoverageDetails(['job_cov'])
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(getJob).toHaveBeenCalledTimes(1)
    expect(
      result.current.jobs.find((j) => j.job_id === 'job_cov')?.coverage,
    ).toMatchObject({ synthesis_scope: 'all_selected' })

    // 去重：再次富化不再回源
    await act(async () => {
      result.current.ensureCoverageDetails(['job_cov'])
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(getJob).toHaveBeenCalledTimes(1)
  })

  it('权威对账：全量成功后剔除不在服务端且不在 localStorage 的终态残留', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_ghost', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.map((j) => j.job_id)).toEqual(['job_ghost'])

    // 第二次全量：服务端已删行、本地无记录 → 残留被剔除（无幽灵卡）
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })
    await act(async () => {
      result.current.refreshActivity()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs).toHaveLength(0)
  })

  it('对账保护 localStorage 中的 job（本会话/跨会话新建不被误删）', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_local']))
    vi.mocked(getJob).mockResolvedValue(job('job_local', 'queued'))
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // localStorage 回源合并后，即使服务端列表为空，对账也不应删除
    expect(result.current.jobs.map((j) => j.job_id)).toEqual(['job_local'])
    await act(async () => {
      result.current.refreshActivity()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.map((j) => j.job_id)).toEqual(['job_local'])
  })

  it('purge 墓碑后服务端列表再次出现（证活）→ 清除墓碑并重新并入', async () => {
    // 先制造一次 purge 落定：本地已知但服务端已删（列表空 + 单查 404）
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_purged']))
    vi.mocked(getJob).mockRejectedValue(axios404())
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(PURGE_CONFIRM_DELAY_MS + POLL_INTERVAL_MS)
    })
    expect(readStoredJobIds('proj_1')).toEqual([])
    expect(result.current.jobs).toHaveLength(0)

    // 服务端重建（列表再次包含该 id）→ 墓碑清除并并入
    vi.mocked(getJob).mockResolvedValue(job('job_purged', 'queued'))
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_purged', 'queued')],
      next_cursor: null,
    })
    await act(async () => {
      result.current.refreshActivity()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.map((j) => j.job_id)).toEqual(['job_purged'])
  })

  it('actionError：cancel 终态/retry 失败写入并可清除；error 兼容通道保留', async () => {
    localStorage.setItem('rdlens.research.jobs.proj_1', JSON.stringify(['job_terminal']))
    vi.mocked(getJob).mockResolvedValue(job('job_terminal', 'completed', { progress: 1 }))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    act(() => {
      result.current.cancel('job_terminal')
    })
    expect(result.current.actionError).not.toBeNull()
    expect(result.current.error).not.toBeNull()
    act(() => {
      result.current.clearActionError()
    })
    expect(result.current.actionError).toBeNull()
    expect(cancelJob).not.toHaveBeenCalled()

    // retry 失败同样写 actionError（并保留 error 兼容断言）
    vi.mocked(retryCoverageJob).mockRejectedValue(new Error('retry failed'))
    let retried = false
    act(() => {
      void result.current.retryCoverage('job_terminal').then((ok) => {
        retried = ok
      })
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(retried).toBe(false)
    expect(result.current.actionError).toBe('retry failed')
  })

  it('F1 回归：coverage 富化后，后续无 coverage 段的列表合并不得抹掉已附着段', async () => {
    // 列表行：research_coverage 终态（无 coverage 段）
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_cov', 'completed', { job_type: 'research_coverage', result_ref: 'art_cov_1', progress: 1 })],
      next_cursor: null,
    })
    vi.mocked(getJob).mockResolvedValue(coverageJob('job_cov'))

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    result.current.ensureCoverageDetails(['job_cov'])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.find((j) => j.job_id === 'job_cov')?.coverage).toBeDefined()

    // 再次全量枚举：服务端列表行仍无 coverage 段 → merge 必须保留既有段
    await act(async () => {
      result.current.refreshActivity()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.find((j) => j.job_id === 'job_cov')?.coverage).toBeDefined()
    expect(result.current.listStatus).toBe('ready')
  })

  it('F2 回归：failed+outcome_unknown 显式重试成功（同 job 重新 queued）→ 解锁并恢复轮询', async () => {
    const failedCov = coverageJob('job_cov', {
      status: 'failed',
      last_error: 'outcome unknown',
      progress: 0.8,
      coverage: {
        synthesis_scope: 'all_selected',
        contract_version: null,
        execution_plan_version: null,
        prompt_bundle_version: null,
        generation_id: 'gen_old',
        generation: { generation_id: 'gen_old', state: 'outcome_unknown', failure_code: null },
      },
    })
    vi.mocked(listJobs).mockResolvedValue({
      items: [failedCov],
      next_cursor: null,
    })
    // 重试回源：同一 job 回到 queued（带 coverage 视图）
    vi.mocked(getJob).mockResolvedValue(
      coverageJob('job_cov', {
        status: 'queued',
        progress: 0,
        coverage: {
          synthesis_scope: 'all_selected',
          contract_version: null,
          execution_plan_version: null,
          prompt_bundle_version: null,
          generation_id: 'gen_new',
        },
      }),
    )
    vi.mocked(retryCoverageJob).mockResolvedValue({
      job_id: 'job_cov',
      status: 'queued',
      generation_id: 'gen_new',
      session_id: 's1',
    })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.find((j) => j.job_id === 'job_cov')?.status).toBe('failed')

    // 服务端已受理重试（同一行回到 queued）：后续列表/单查均反映新状态
    vi.mocked(listJobs).mockResolvedValue({
      items: [
        coverageJob('job_cov', {
          status: 'queued',
          progress: 0,
          coverage: {
            synthesis_scope: 'all_selected',
            contract_version: null,
            execution_plan_version: null,
            prompt_bundle_version: null,
            generation_id: 'gen_new',
          },
        }),
      ],
      next_cursor: null,
    })

    let ok = false
    await act(async () => {
      ok = await result.current.retryCoverage('job_cov')
    })
    expect(ok).toBe(true)
    // 终态锁解除 + 权威回源：卡片回到 queued 并恢复轮询
    expect(result.current.jobs.find((j) => j.job_id === 'job_cov')?.status).toBe('queued')
    const callsBeforePoll = vi.mocked(getJob).mock.calls.filter(([, jid]) => jid === 'job_cov').length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    const callsAfterPoll = vi.mocked(getJob).mock.calls.filter(([, jid]) => jid === 'job_cov').length
    expect(callsAfterPoll).toBeGreaterThan(callsBeforePoll)
  })

  it('重试以新 Job 承接（响应不同 job_id）→ 登记新 id 进入轮询', async () => {
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })
    vi.mocked(getJob).mockResolvedValue(job('job_new', 'queued', { job_type: 'research_coverage' }))
    vi.mocked(retryCoverageJob).mockResolvedValue({
      job_id: 'job_new',
      status: 'queued',
      generation_id: 'gen_new',
      session_id: 's1',
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    let ok = false
    await act(async () => {
      ok = await result.current.retryCoverage('job_old')
    })
    expect(ok).toBe(true)
    expect(localStorage.getItem('rdlens.research.jobs.proj_1')).toContain('job_new')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(result.current.jobs.some((j) => j.job_id === 'job_new')).toBe(true)
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_new')
  })

  it('L3 回归：同一 Job 重试后丢弃旧详情态，展开详情不得停留在旧 attempts', async () => {
    const failedCov = coverageJob('job_cov', {
      status: 'failed',
      retry_count: 1,
      last_error: 'outcome unknown',
      progress: 0.8,
      coverage: {
        synthesis_scope: 'all_selected',
        contract_version: null,
        execution_plan_version: null,
        prompt_bundle_version: null,
        generation_id: 'gen_old',
      },
    })
    vi.mocked(listJobs).mockResolvedValue({ items: [failedCov], next_cursor: null })
    vi.mocked(getJob).mockResolvedValue(failedCov)

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await result.current.ensureJobDetails(['job_cov'])
    })
    expect(result.current.jobDetails.job_cov.job?.retry_count).toBe(1)

    // 重试受理：同一 Job 回到 queued，attempts 递增到 2
    const requeued = coverageJob('job_cov', {
      status: 'queued',
      retry_count: 2,
      progress: 0,
      coverage: {
        synthesis_scope: 'all_selected',
        contract_version: null,
        execution_plan_version: null,
        prompt_bundle_version: null,
        generation_id: 'gen_new',
      },
    })
    vi.mocked(listJobs).mockResolvedValue({ items: [requeued], next_cursor: null })
    vi.mocked(getJob).mockResolvedValue(requeued)
    vi.mocked(retryCoverageJob).mockResolvedValue({
      job_id: 'job_cov',
      status: 'queued',
      generation_id: 'gen_new',
      session_id: 's1',
    })

    let ok = false
    await act(async () => {
      ok = await result.current.retryCoverage('job_cov')
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(ok).toBe(true)
    // 旧的 ready 详情已丢弃：展开会重新回源，而不是继续显示重试前的 attempts
    expect(result.current.jobDetails.job_cov).toBeUndefined()
    await act(async () => {
      await result.current.ensureJobDetails(['job_cov'])
    })
    expect(result.current.jobDetails.job_cov).toMatchObject({ status: 'ready' })
    expect(result.current.jobDetails.job_cov.job?.retry_count).toBe(2)
  })

  it('重试残留回归：同一 Job 重试时剥离列表行旧 context_execution（旧发送事实不残留）', async () => {
    const failedCov = coverageJob('job_cov', {
      status: 'failed',
      last_error: 'outcome unknown',
      progress: 0.8,
    })
    const execution = {
      contract: 'context-execution-v1' as const,
      current: {
        send: 'sent' as const,
        reason: 'provider_rejected' as const,
        modelCalls: 1,
        usage: { inputTokens: 5, outputTokens: 2, estimated: false },
        stageKey: 'final_report',
      },
      task: { send: 'unknown' as const, reason: 'unrecorded' as const, modelCalls: null, usage: null, stageKey: null },
    }
    vi.mocked(listJobs).mockResolvedValue({ items: [failedCov], next_cursor: null })
    vi.mocked(getJob).mockResolvedValue({ ...failedCov, context_execution: execution })

    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // 详情回源把执行事实附着到列表行（后续轮询的部分形状会保留它）
    await act(async () => {
      await result.current.ensureJobDetails(['job_cov'])
    })
    expect(result.current.jobs[0].context_execution).toBeDefined()

    // 重试受理后权威回源失败（网络）：旧执行事实不得继续残留
    vi.mocked(retryCoverageJob).mockResolvedValue({
      job_id: 'job_cov',
      status: 'queued',
      generation_id: 'gen_new',
      session_id: 's1',
    })
    vi.mocked(getJob).mockRejectedValue(new Error('network down'))
    vi.mocked(listJobs).mockResolvedValue({
      items: [{ ...failedCov, status: 'queued', progress: 0 }],
      next_cursor: null,
    })
    let ok = false
    await act(async () => {
      ok = await result.current.retryCoverage('job_cov')
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(ok).toBe(true)
    expect(result.current.jobs[0].context_execution).toBeUndefined()
  })
})

describe('#1482 createMindMap', () => {
  it('空来源/空模型本地拒绝，不发请求', async () => {
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    const empty = await result.current.createMindMap({
      sourceIds: [],
      modelId: MODEL,
      idempotencyKey: 'ik-1',
    })
    expect(empty).toMatchObject({ ok: false, code: 'mind_map_no_eligible_sources' })
    const noModel = await result.current.createMindMap({
      sourceIds: ['src_1'],
      modelId: '',
      idempotencyKey: 'ik-1',
    })
    expect(noModel).toMatchObject({ ok: false, code: 'mind_map_model_unavailable' })
    expect(createMindMap).not.toHaveBeenCalled()
  })

  it('去重来源、透传幂等键/语言/聚焦并登记返回 Job', async () => {
    vi.mocked(createMindMap).mockResolvedValue({
      request_id: 'req',
      generation_id: 'gen',
      job_id: 'job_mind',
      status: 'queued',
    })
    vi.mocked(getJob).mockResolvedValue(job('job_mind', 'queued', { job_type: 'mind_map' }))
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    let created: Awaited<ReturnType<typeof result.current.createMindMap>> | null = null
    await act(async () => {
      created = await result.current.createMindMap({
        sourceIds: ['src_1', 'src_1', ''],
        modelId: MODEL,
        idempotencyKey: 'ik-mind',
        responseLanguage: 'zh',
        focus: '  重点  ',
      })
    })
    expect(created).toEqual({ ok: true, jobId: 'job_mind' })
    expect(createMindMap).toHaveBeenCalledWith(
      'proj_1',
      {
        source_ids: ['src_1'],
        model_id: MODEL,
        response_language: 'zh',
        focus: '重点',
      },
      { idempotencyKey: 'ik-mind' },
    )
    expect(readStoredJobIds('proj_1')).toContain('job_mind')
    await waitFor(() => expect(getJob).toHaveBeenCalledWith('proj_1', 'job_mind'))
  })

  it('服务端失败/缺 job_id 回传错误且不登记', async () => {
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    vi.mocked(createMindMap).mockRejectedValueOnce(
      Object.assign(new Error('budget'), {
        isAxiosError: true,
        response: { status: 422, data: { detail: { code: 'mind_map_budget_invalid' } } },
      }),
    )
    let failed: Awaited<ReturnType<typeof result.current.createMindMap>> | null = null
    await act(async () => {
      failed = await result.current.createMindMap({
        sourceIds: ['src_1'],
        modelId: MODEL,
        idempotencyKey: 'ik-2',
      })
    })
    expect(failed).toMatchObject({ ok: false, code: 'mind_map_budget_invalid' })

    vi.mocked(createMindMap).mockResolvedValueOnce({} as never)
    let malformed: Awaited<ReturnType<typeof result.current.createMindMap>> | null = null
    await act(async () => {
      malformed = await result.current.createMindMap({
        sourceIds: ['src_1'],
        modelId: MODEL,
        idempotencyKey: 'ik-3',
      })
    })
    expect(malformed).toMatchObject({ ok: false, code: 'mind_map_invalid_response' })
    expect(readStoredJobIds('proj_1')).not.toContain(undefined)
  })
})

// ── #1502 P7：Job 详情控制器（按需取详情 / 授权拒绝清详情 / 顺序保护） ──

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('useResearchJobs 详情控制器（#1502 P7）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  // ── #1502 P7：Job 详情控制器（按需取详情 / 授权拒绝清详情 / 顺序保护） ──

  it('冷刷新（无 localStorage）：不预取列表行详情；按需 ensureJobDetails 才回源终态任务', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_cold', 'completed', { result_ref: 'art_cold', progress: 1 })],
      next_cursor: null,
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs.map((j) => j.job_id)).toEqual(['job_cold'])
    // 无本地缓存 + 无按需请求 → 不逐行拉详情（避免 N+1）
    expect(getJob).not.toHaveBeenCalled()

    vi.mocked(getJob).mockResolvedValue(
      job('job_cold', 'completed', {
        result_ref: 'art_cold',
        progress: 1,
        stage: 'final_report',
        context_execution: {
          contract: 'context-execution-v1',
          current: {
            send: 'sent',
            reason: 'provider_rejected',
            modelCalls: 1,
            usage: { inputTokens: 5, outputTokens: 2, estimated: false },
            stageKey: 'final_report',
          },
          task: { send: 'unknown', reason: 'unrecorded', modelCalls: null, usage: null, stageKey: null },
        },
      }),
    )
    await act(async () => {
      await result.current.ensureJobDetails(['job_cold'])
    })
    expect(getJob).toHaveBeenCalledWith('proj_1', 'job_cold')
    expect(result.current.jobs[0].context_execution).toMatchObject({
      contract: 'context-execution-v1',
    })
    expect(result.current.jobDetails.job_cold).toMatchObject({ status: 'ready' })
    expect(result.current.jobDetails.job_cold.job?.stage).toBe('final_report')
  })

  it('终态任务详情：终态一次锁不挡显式详情回源（列表行缺 coverage 也不抹已附着段）', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_t', 'failed', { last_error: 'boom' })],
      next_cursor: null,
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    vi.mocked(getJob).mockResolvedValue(
      job('job_t', 'failed', {
        last_error: 'boom',
        coverage: { requested: 3, analyzed: 1 } as never,
        context_execution: {
          contract: 'context-execution-v1',
          current: {
            send: 'unknown',
            reason: 'provider_rejected',
            modelCalls: null,
            usage: null,
            stageKey: null,
          },
          task: { send: 'unknown', reason: 'unrecorded', modelCalls: null, usage: null, stageKey: null },
        },
      }),
    )
    await act(async () => {
      await result.current.ensureJobDetails(['job_t'])
    })
    expect(result.current.jobs[0].status).toBe('failed')
    expect(result.current.jobs[0].coverage).toBeDefined()
    expect(result.current.jobs[0].context_execution).toMatchObject({
      current: { send: 'unknown' },
    })
  })

  it('L4 回归：迟到的非终态详情快照不得把 completed 列表行打回 running', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_done', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs[0].status).toBe('completed')

    // 详情回源带回早于列表的过期非终态快照
    vi.mocked(getJob).mockResolvedValue(job('job_done', 'running', { progress: 0.4 }))
    await act(async () => {
      await result.current.ensureJobDetails(['job_done'])
    })
    expect(result.current.jobDetails.job_done).toMatchObject({ status: 'ready' })
    // 终态一次：后台详情读取不是显式重试，不得覆盖 completed
    expect(result.current.jobs[0].status).toBe('completed')
  })

  it('授权拒绝（403）：清详情与受限段，落 denied（不显示为可读）', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_auth', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    vi.mocked(getJob).mockRejectedValue(
      Object.assign(new Error('forbidden'), {
        isAxiosError: true,
        response: { status: 403, data: { detail: { code: 'forbidden' } } },
      }),
    )
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await result.current.ensureJobDetails(['job_auth'])
    })
    expect(result.current.jobDetails.job_auth).toEqual({ status: 'denied', job: null })
    // 拒绝后不再重复回源（避免打点风暴）
    await act(async () => {
      await result.current.ensureJobDetails(['job_auth'])
    })
    expect(vi.mocked(getJob).mock.calls.filter(([, id]) => id === 'job_auth')).toHaveLength(1)
  })

  it('授权拒绝（401）：同样落 denied 并清受限段（与 403 同一处置）', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_401', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    vi.mocked(getJob).mockRejectedValue(
      Object.assign(new Error('unauthorized'), {
        isAxiosError: true,
        response: { status: 401, data: { detail: { code: 'unauthorized' } } },
      }),
    )
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await result.current.ensureJobDetails(['job_401'])
    })
    expect(result.current.jobDetails.job_401).toEqual({ status: 'denied', job: null })
  })

  it('403 后迟到成功 200：403 前已发出的在途 200 落地不得复活受限段（await 后守卫）', async () => {
    const restricted = {
      coverage: { requested: 3, analyzed: 1 } as never,
      context_execution: {
        contract: 'context-execution-v1' as const,
        current: {
          send: 'sent' as const,
          reason: 'completed' as const,
          modelCalls: 1,
          usage: { inputTokens: 5, outputTokens: 2, estimated: false },
          stageKey: 'final_report',
        },
        task: { send: 'unknown' as const, reason: 'unrecorded' as const, modelCalls: null, usage: null, stageKey: null },
      },
    }
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_late200', 'completed', { progress: 1, ...restricted })],
      next_cursor: null,
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    // 403 之前已发出的读取（coverage 富化 → getJobSafe）仍在途
    const inFlight = deferred<ResearchJob>()
    vi.mocked(getJob).mockImplementationOnce(() => inFlight.promise)
    act(() => {
      result.current.ensureCoverageDetails(['job_late200'])
    })
    expect(vi.mocked(getJob).mock.calls.filter(([, id]) => id === 'job_late200')).toHaveLength(1)

    // 详情请求先回 403 → 落 denied 并清受限段
    vi.mocked(getJob).mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), {
        isAxiosError: true,
        response: { status: 403, data: { detail: { code: 'forbidden' } } },
      }),
    )
    await act(async () => {
      await result.current.ensureJobDetails(['job_late200'])
    })
    expect(result.current.jobDetails.job_late200).toEqual({ status: 'denied', job: null })
    expect(result.current.jobs[0].coverage).toBeUndefined()
    expect(result.current.jobs[0].context_execution).toBeUndefined()

    // 在途 200 现在才落地（含受限段）——await 后守卫 + mergeJob 收口都必须丢弃
    await act(async () => {
      inFlight.resolve(job('job_late200', 'completed', { progress: 1, ...restricted }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.jobs[0].coverage).toBeUndefined()
    expect(result.current.jobs[0].context_execution).toBeUndefined()
    expect(result.current.jobDetails.job_late200).toEqual({ status: 'denied', job: null })

    // 撤权后服务端迟到返回 200（含受限段）：轮询也不得再回源/合并
    vi.mocked(getJob).mockResolvedValue(
      job('job_late200', 'completed', { progress: 1, ...restricted }),
    )
    const deniedCalls = vi.mocked(getJob).mock.calls.filter(([, id]) => id === 'job_late200')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 10)
    })
    expect(vi.mocked(getJob).mock.calls.filter(([, id]) => id === 'job_late200')).toHaveLength(
      deniedCalls.length,
    )
    expect(result.current.jobs[0].coverage).toBeUndefined()
    expect(result.current.jobs[0].context_execution).toBeUndefined()
  })

  it('403 后迟到成功 200：coverage 富化不得复活受限段（coverage 路径）', async () => {
    const restricted = {
      coverage: { requested: 3, analyzed: 1 } as never,
      context_execution: {
        contract: 'context-execution-v1' as const,
        current: {
          send: 'sent' as const,
          reason: 'completed' as const,
          modelCalls: 1,
          usage: { inputTokens: 5, outputTokens: 2, estimated: false },
          stageKey: 'final_report',
        },
        task: { send: 'unknown' as const, reason: 'unrecorded' as const, modelCalls: null, usage: null, stageKey: null },
      },
    }
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_cov_late', 'completed', { progress: 1, ...restricted })],
      next_cursor: null,
    })
    vi.mocked(getJob).mockRejectedValue(
      Object.assign(new Error('forbidden'), {
        isAxiosError: true,
        response: { status: 403, data: { detail: { code: 'forbidden' } } },
      }),
    )
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await result.current.ensureJobDetails(['job_cov_late'])
    })
    expect(result.current.jobs[0].coverage).toBeUndefined()
    expect(result.current.jobs[0].context_execution).toBeUndefined()

    const deniedCalls = vi.mocked(getJob).mock.calls.filter(([, id]) => id === 'job_cov_late')
    // 撤权后 coverage 富化被调用，即便服务端此刻已能返回 200 也不得回源
    vi.mocked(getJob).mockResolvedValue(
      job('job_cov_late', 'completed', { progress: 1, ...restricted }),
    )
    act(() => {
      result.current.ensureCoverageDetails(['job_cov_late'])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.mocked(getJob).mock.calls.filter(([, id]) => id === 'job_cov_late')).toHaveLength(
      deniedCalls.length,
    )
    expect(result.current.jobs[0].coverage).toBeUndefined()
    expect(result.current.jobs[0].context_execution).toBeUndefined()
  })

  it('denied 后 404 确认定时器回 200：不得复活受限段（mergeJob 收口）', async () => {
    const restricted = {
      coverage: { requested: 3, analyzed: 1 } as never,
      context_execution: {
        contract: 'context-execution-v1' as const,
        current: {
          send: 'sent' as const,
          reason: 'completed' as const,
          modelCalls: 1,
          usage: { inputTokens: 5, outputTokens: 2, estimated: false },
          stageKey: 'final_report',
        },
        task: { send: 'unknown' as const, reason: 'unrecorded' as const, modelCalls: null, usage: null, stageKey: null },
      },
    }
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_denied_purge', 'completed', { progress: 1 })],
      next_cursor: null,
    })
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    // 404 → 起 purge 确认定时器（尚不摘卡）
    vi.mocked(getJob).mockRejectedValueOnce(
      Object.assign(new Error('gone'), { isAxiosError: true, response: { status: 404 } }),
    )
    act(() => {
      result.current.ensureCoverageDetails(['job_denied_purge'])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    // 随后详情回 403 → denied + 清受限段
    vi.mocked(getJob).mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), {
        isAxiosError: true,
        response: { status: 403, data: { detail: { code: 'forbidden' } } },
      }),
    )
    await act(async () => {
      await result.current.ensureJobDetails(['job_denied_purge'])
    })
    expect(result.current.jobDetails.job_denied_purge).toEqual({ status: 'denied', job: null })

    // 确认定时器回源拿到 200（含受限段）：mergeJob 必须拒绝，不得复活
    vi.mocked(getJob).mockResolvedValueOnce(
      job('job_denied_purge', 'completed', { progress: 1, ...restricted }),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PURGE_CONFIRM_DELAY_MS + 10)
    })
    expect(result.current.jobs).toHaveLength(1)
    expect(result.current.jobs[0].coverage).toBeUndefined()
    expect(result.current.jobs[0].context_execution).toBeUndefined()
    expect(result.current.jobDetails.job_denied_purge).toEqual({ status: 'denied', job: null })
  })

  it('详情在途时行被权威摘除：迟到详情不得复活幽灵行或写回详情（顺序保护）', async () => {
    vi.mocked(listJobs).mockResolvedValue({
      items: [job('job_late', 'running')],
      next_cursor: null,
    })
    let resolveLate: ((value: unknown) => void) | null = null
    vi.mocked(getJob).mockImplementation(
      () => new Promise((resolve) => { resolveLate = resolve }) as never,
    )
    const { result } = renderHook(() => useResearchJobs({ projectId: 'proj_1' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    let pending: Promise<void> | null = null
    act(() => {
      pending = result.current.ensureJobDetails(['job_late'])
    })
    // 服务端已无该 Job（首轮 404 → 确认窗口）→ 权威摘除后墓碑生效
    vi.mocked(listJobs).mockResolvedValue({ items: [], next_cursor: null })
    vi.mocked(getJob).mockRejectedValue(
      Object.assign(new Error('gone'), { isAxiosError: true, response: { status: 404 } }),
    )
    await act(async () => {
      await result.current.retryList()
      await vi.advanceTimersByTimeAsync(PURGE_CONFIRM_DELAY_MS + 10)
    })
    expect(result.current.jobs).toHaveLength(0)

    // 迟到详情（在途请求）返回成功 → 不得复活行，也不得写回详情
    vi.mocked(getJob).mockResolvedValue(job('job_late', 'running', { stage: 'per_doc_analysis' }))
    await act(async () => {
      resolveLate?.(job('job_late', 'running', { stage: 'per_doc_analysis' }))
      await pending
    })
    expect(result.current.jobs).toHaveLength(0)
    expect(result.current.jobDetails.job_late).toBeUndefined()
  })
})
