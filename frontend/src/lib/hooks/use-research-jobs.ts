'use client'

/**
 * Research 持久 Job 交互状态机（UI-03，契约 v0 §8.3/§10；REQ-JOB-02；
 * RWV2-41 Fork #46 Activity Center）。
 *
 * - Job 是服务端持久实体；本地只缓存最近一次 GET 快照 + job_id 集合。
 *   `localStorage` 仅存 job_id（浏览器关闭后恢复查看），**状态永远以
 *   服务端 GET 为准**——本地组件状态不是持久 Job 状态（任务卡验收）。
 * - Issue #311：服务端列表恢复——mount 时拉 `GET .../jobs`（cursor
 *   穷尽，limit=100/页）∪ localStorage job_id 并集，逐个回源；列表失败
 *   静默回退 localStorage（旧后端/离线兼容，双端部署顺序无关）。
 * - RWV2-41 触发矩阵（v4）：
 *   - 项目 mount / Activity Dialog open → 全量枚举（cursor 穷尽）；
 *   - window focus → 第一页刷新 + 30s 冷却（跨设备“新”任务必在最新端）；
 *   - 创建/登记成功 → 第一页刷新。
 *   全量枚举逐页流式 merge，每页 await 后重查项目（切换即中止）；单飞。
 * - 轮询非终态 Job（间隔 POLL_INTERVAL_MS）；终态一次：已观察到终态后，
 *   迟到的非终态响应不回归卡片。
 * - purge（404）确认策略（#313 minor2 + 审查 M-A/M-B）：首次 404 摘出
 *   轮询并调度一次延时确认回源；确认仍 404 → 摘卡 + 剪 localStorage +
 *   清理锁集合 + 记 `removedIdsRef` 墓碑；确认非 404（成功或网络错误）
 *   → 中止 purge、重新登记轮询（保守自愈）。墓碑仅由服务端列表再次包含
 *   清除（单次 GET 成功不清除——防迟到 in-flight 响应复活幽灵）。
 * - 权威对账（审查 M-D）：全量枚举成功后，剔除 state 中既不在服务端
 *   id 集、也不在 localStorage 并集的残留（终态 purge 幽灵收口）。
 * - coverage 富化（审查 H1）：coverage Job 的列表行不含 `coverage` 段；
 *   Activity 打开后对可见 coverage 行调用 `ensureCoverageDetails` 回源
 *   详情（报告重开/outcome_unknown 重试依赖该段）。
 * - 取消必须显式（POST /jobs/{id}/cancel；契约 §10.3）：queued/running →
 *   cancelling → cancelled；已终态取消即报错（completed → 409 语义）。
 * - Compare 创建前置校验（REQ-QUOTA-01）：51 篇 → 拒绝且不发请求。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { isAxiosError } from 'axios'
import {
  cancelJob,
  createCompare,
  createMindMap as createMindMapJob,
  getJob,
  listJobs,
  newIdempotencyKey,
  retryCoverageJob,
} from '@/lib/research/api'
import { canCancelJob, isJobTerminal } from '@/lib/research/jobs'
import { checkCompareSelection, COMPARE_HARD_MAX } from '@/lib/research/compare'
import { buildSourceScope } from '@/lib/research/c05-request'
import { extractResearchErrorCode } from '@/lib/research/errors'
import type {
  ResearchCompareCreateRequest,
  ResearchCompareSourceScope,
  ResearchJob,
} from '@/lib/research/types'

export const POLL_INTERVAL_MS = 3000

/** RWV2-41：列表刷新单飞防抖下，focus 触发的第一页刷新的冷却时长。 */
export const FOCUS_LIST_REFRESH_COOLDOWN_MS = 30_000

/** RWV2-41：purge 确认回源延时（首次 404 后等待确认再落定）。 */
export const PURGE_CONFIRM_DELAY_MS = 1000

/** RWV2-41：全量枚举页数上限（防御畸形 cursor/超长历史）。 */
export const MAX_JOB_LIST_PAGES = 100

const STORAGE_PREFIX = 'rdlens.research.jobs.'

/** 列表恢复拉满服务端单页上限（limit 合法域 1..100）。 */
const LIST_FETCH_LIMIT = 100

export type ResearchJobListStatus = 'loading' | 'ready' | 'error'

/**
 * #1502 P7：单 Job 详情投影的状态。
 *
 * - `idle`：未请求（列表行只有部分形状）；
 * - `loading`：详情回源在途（保留上一份快照）；
 * - `ready`：详情已落地（**唯一**可展示受限详情段的状态）；
 * - `denied`：授权被拒（401/403，详情已清空，不再重复回源）；
 * - `error`：瞬时失败（可重试）。
 */
export type ResearchJobDetailStatus = 'idle' | 'loading' | 'ready' | 'denied' | 'error'

export interface ResearchJobDetailView {
  readonly status: ResearchJobDetailStatus
  /** 详情快照；`denied`/`error` 时为 null（不得渲染受限数据） */
  readonly job: ResearchJob | null
}

export type ResearchJobDetails = Readonly<Record<string, ResearchJobDetailView>>

/** #1482：思维导图创建结果（本地校验/网络/后端稳定码都不抛到 UI 外）。 */
export type MindMapCreateResult =
  | { ok: true; jobId: string }
  | { ok: false; code: string | null; message: string }

export function readStoredJobIds(projectId: string): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + projectId)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
  } catch {
    return []
  }
}

function writeStoredJobId(projectId: string, jobId: string): void {
  try {
    const ids = readStoredJobIds(projectId)
    if (!ids.includes(jobId)) {
      ids.push(jobId)
      localStorage.setItem(STORAGE_PREFIX + projectId, JSON.stringify(ids))
    }
  } catch {
    // 存储不可用（隐私模式等）：仅失去跨会话恢复，不影响本次会话
  }
}

function removeStoredJobId(projectId: string, jobId: string): void {
  try {
    const ids = readStoredJobIds(projectId).filter((id) => id !== jobId)
    localStorage.setItem(STORAGE_PREFIX + projectId, JSON.stringify(ids))
  } catch {
    // 存储不可用：跳过剪除（读侧容错）
  }
}

/**
 * #1502 P7：授权被拒后只保留公共任务字段。
 *
 * 详情段（coverage/compare/verification_record/mind_map/context_execution）
 * 只在 `GET /jobs/{id}` 授权成功时才允许展示；拒绝后必须从列表行清理，
 * 避免旧快照继续呈现受限内容。
 */
function restrictJobToPublicFields(job: ResearchJob): ResearchJob {
  const next: ResearchJob = { ...job }
  delete next.coverage
  delete next.compare
  delete next.verification_record
  delete next.mind_map
  delete next.context_execution
  return next
}

export interface UseResearchJobsResult {
  jobs: ResearchJob[]
  isCreating: boolean
  error: string | null
  /**
   * RWV2-42：最近一次创建/取消/重试错误的稳定码（HTTP detail.code 或本地
   * 防御性前置校验码 compare-empty/compare-over-hard/no-model）。raw
   * message 语义不变（`error`），code 仅供 UI 映射层使用；additive。
   */
  errorCode: string | null
  /**
   * RWV2-41：Activity 内 cancel/coverage-retry 的动作错误（可关闭）。
   * 与 `error`（Compare 创建等既有通道）分离，避免相互污染展示面；
   * cancel/retry 失败同时写 `error` 以保持既有消费方/断言兼容。
   */
  actionError: string | null
  clearActionError: () => void
  /**
   * RWV2-41：服务端列表状态。'loading' = 初始/重试加载中；
   * 'ready' = 最近一次全量/第一页刷新成功；'error' = 全量刷新失败
   * （UI 依 localStorage 是否有兜底 id 分级为非破坏提示或错误态）。
   */
  listStatus: ResearchJobListStatus
  listError: string | null
  /** 重试全量列表刷新（从 'error' 恢复）。 */
  retryList: () => void
  /** RWV2-41：Activity Dialog 打开时触发的全量刷新（对账宿主）。 */
  refreshActivity: () => void
  /** RWV2-41：对给定 job_id 批量回源详情（coverage 富化，去重）。 */
  ensureCoverageDetails: (jobIds: readonly string[]) => void
  /**
   * #1502 P7：按需取 Job 详情（目标壳任务历史 / 旧壳任务卡共用）。
   *
   * - 复用同一 Jobs controller，**包括无 localStorage 缓存的已终态任务**
   *   （冷刷新后打开任务历史即可取详情）；
   * - 401/403 → 该 Job 详情落 `denied` 并清除已缓存的受限段，且不再
   *   重复回源（迟到响应也不得恢复）；
   * - 404 → 视同已 purge（摘卡 + 墓碑）；
   * - 同一 Job 的并发请求合并（in-flight 去重）并按请求序号丢弃过期响应。
   */
  ensureJobDetails: (
    jobIds: readonly string[],
    opts?: { retryFailed?: boolean },
  ) => Promise<void>
  /** #1502 P7：详情投影（`denied` 时 `job=null`，不得回退展示旧详情）。 */
  jobDetails: ResearchJobDetails
  /**
   * Issue #243 §6.4：modelId 是 required——调用方必须传入调用时刻捕获的
   * confirmed 全局模型快照。本 hook 不在执行时读取执行偏好，因此后续切换
   * 模型不会影响已创建的 Job（不变量 4）。Compare 固定 workspace 上下文。
   * 返回 null 表示前置校验拒绝（未发请求）。
   */
  createCompare: (
    documentIds: readonly string[],
    modelId: string,
    groupSize?: number,
  ) => ResearchJob | null
  /**
   * #1017（D1-H）：C05 声明范围派发——仅当
   * `capabilities.c05.entries.compare.execution_ready === true` 时由父层
   * 调用；payload 为 `{source_scope:{mode,source_ids,single_source_id},
   * note_ids:[]}` + `c05-v1` 头。
   *
   * 与 legacy `createCompare` 的唯一纪律差别：`all` 没有客户端空选守卫
   * （文档集合由服务端在受理时点解析）；`selected` 的 `sourceIds` 由
   * scope provider 快照（已加载范围内按 `document_id` 去重）提供，仍按
   * 文档硬上限做客户端预检。能力 false 时调用方必须走 `createCompare`，
   * **不得**把 C05 请求降级成 legacy。
   */
  createCompareDeclaredScope: (
    declared: { mode: 'all' | 'selected'; sourceIds: readonly string[] },
    modelId: string,
    groupSize?: number,
  ) => ResearchJob | null
  /**
   * #1482：创建思维导图 Job。与 Compare 错误通道隔离（不写 `error`）；
   * 成功后经 `registerJob` 纳入唯一 Job 列表/轮询。`idempotencyKey` 由调用方
   * 在一次用户发起内冻结（consent 确认后复用同键）。
   */
  createMindMap: (input: {
    sourceIds: readonly string[]
    modelId: string
    idempotencyKey: string
    responseLanguage?: 'zh' | 'en'
    focus?: string
  }) => Promise<MindMapCreateResult>
  cancel: (jobId: string) => void
  /**
   * COV-09：把 all_selected 受理的 research_coverage Job 登记进本 hook 的
   * 已知集合（localStorage + 立即回源）——Chat 创建的任务在 Activity 可见、
   * 刷新后继续轮询同一 Job（§12.2/REQ-COV-09）。
   */
  /**
   * Issue #54 S4：登记任意被服务端受理的 Job（localStorage + 立即回源）——
   * AI Insight 202 等新派发路径复用同一唯一 Jobs Provider（不新增第二套
   * Job 状态）。
   */
  registerJob: (jobId: string) => void
  /** COV-09 兼容 alias：等价于 `registerJob`（保留旧调用方与测试）。 */
  registerCoverageJob: (jobId: string) => void
  /**
   * COV-09：outcome_unknown 显式人工重试（§12.2）。新幂等键 + 确认计费
   * 风险；成功后立即回源（Job 重新 queued）。返回是否已受理。
   */
  retryCoverage: (jobId: string) => Promise<boolean>
}

export function useResearchJobs({ projectId }: { projectId: string }): UseResearchJobsResult {
  const [jobs, setJobs] = useState<ResearchJob[]>([])
  const [isCreating, setIsCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [listStatus, setListStatus] = useState<ResearchJobListStatus>('loading')
  const [listError, setListError] = useState<string | null>(null)
  const [jobDetails, setJobDetails] = useState<Record<string, ResearchJobDetailView>>({})
  const terminalLockedRef = useRef<Set<string>>(new Set())
  const knownIdsRef = useRef<Set<string>>(new Set())
  /** RWV2-41：purge 墓碑——merge 拒绝；仅由列表权威证活清除。 */
  const removedIdsRef = useRef<Set<string>>(new Set())
  /**
   * #1502 P7：详情请求序号（job_id → 最新序号）。响应只有在序号仍等于
   * 当前值时才允许落地——授权拒绝/摘卡会把序号 +1 使在途响应过期。
   */
  const detailSeqRef = useRef<Map<string, number>>(new Map())
  /** #1502 P7：详情 in-flight 去重（同一 Job 的并发请求合并）。 */
  const detailInFlightRef = useRef<Set<string>>(new Set())
  /** #1502 P7：授权拒绝集合——不再重复回源，也不接受迟到详情。 */
  const deniedIdsRef = useRef<Set<string>>(new Set())
  /** #1502 P7：详情投影当前状态镜像（供 ensure 去重读取，避免闭包旧值）。 */
  const detailStatusRef = useRef<Map<string, ResearchJobDetailStatus>>(new Map())
  /** RWV2-41：coverage 富化去重（成功回源后记入；项目切换清空）。 */
  const enrichedIdsRef = useRef<Set<string>>(new Set())
  /** RWV2-41：purge 确认 timer（job_id → handle；单实例可取消）。 */
  const purgeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  /** RWV2-41：全量刷新单飞。 */
  const refreshingRef = useRef(false)
  /** RWV2-41：focus 第一页刷新冷却。 */
  const lastFocusPage1AtRef = useRef(0)
  // Issue #311：项目切换守卫——在途 listJobs/getJob 响应返回时若项目已
  // 切换则丢弃，防止旧项目任务卡污染新项目视图（并在轮询中跨项目 404）。
  const projectIdRef = useRef<string>(projectId)

  /** 合并一次服务端快照；终态一次（非终态响应不得回归已终态卡片）。 */
  /**
   * 合并一次服务端快照；终态一次（非终态响应不得回归已终态卡片）。
   *
   * RWV2-41（审查 F1）：服务端列表行是**部分形状**——research_coverage
   * 行不含 `coverage` 段（仅 GET /jobs/{id} 返回）。若用列表行整体替换
   * 已富化行，会把已附着的 `coverage` 抹掉，导致报告重开/outcome_unknown
   * 重试在后续任意列表刷新后消失；因此合并同一 coverage Job 时保留既有
   * `coverage`（轮询的完整 GET 会携带新值覆盖）。
   *
   * RWV2-41（审查 F2）：`bypassTerminalLock` 仅供显式人工重试成功后的
   * 强制回源使用（用户动作是权威，区别于迟到的轮询响应）。
   */
  const mergeJob = useCallback((
    incoming: ResearchJob,
    opts?: { bypassTerminalLock?: boolean },
  ) => {
    // #1502 P7：授权拒绝后不再接受**任何路径**的快照合并（列表刷新/轮询/
    // purge 确认定时器/详情迟到响应），否则受限段会被迟到的 200 复活。
    if (deniedIdsRef.current.has(incoming.job_id)) return
    setJobs((prev) => {
      if (removedIdsRef.current.has(incoming.job_id)) {
        // purge 墓碑：拒绝迟到/非权威响应复活幽灵
        return prev
      }
      const index = prev.findIndex((j) => j.job_id === incoming.job_id)
      if (index < 0) {
        if (isJobTerminal(incoming.status)) {
          terminalLockedRef.current.add(incoming.job_id)
        }
        return [...prev, incoming]
      }
      const existing = prev[index]
      const existingTerminal = isJobTerminal(existing.status)
      if (existingTerminal && !isJobTerminal(incoming.status) && !opts?.bypassTerminalLock) {
        // 终态一次：忽略迟到的非终态响应（显式重试除外）
        return prev
      }
      if (isJobTerminal(incoming.status)) {
        terminalLockedRef.current.add(incoming.job_id)
      }
      // F1：保留既有 coverage 段（列表行是部分形状）
      let merged = incoming
      if (
        incoming.job_type === 'research_coverage'
        && incoming.coverage === undefined
        && existing.coverage !== undefined
      ) {
        merged = { ...incoming, coverage: existing.coverage }
      }
      // #1502 P7：详情段同理——列表行不带 context_execution，若已被按需
      // 详情附着，则列表刷新/轮询的部分形状不得把它抹掉（否则执行状态
      // 会随轮询闪回「未知（未记录）」）。
      if (incoming.context_execution === undefined && existing.context_execution !== undefined) {
        merged = { ...merged, context_execution: existing.context_execution }
      }
      const next = [...prev]
      next[index] = merged
      return next
    })
  }, [])

  /** purge 落地：移卡 + 剪 localStorage + 清锁集合 + 记墓碑。 */
  const finalizePurge = useCallback((pid: string, jobId: string) => {
    if (projectIdRef.current !== pid) return
    removedIdsRef.current.add(jobId)
    terminalLockedRef.current.delete(jobId)
    knownIdsRef.current.delete(jobId)
    enrichedIdsRef.current.delete(jobId)
    purgeTimersRef.current.delete(jobId)
    // #1502 P7：详情同样清空，并 +1 序号使在途详情响应过期（不复活）
    detailSeqRef.current.set(jobId, (detailSeqRef.current.get(jobId) ?? 0) + 1)
    detailInFlightRef.current.delete(jobId)
    detailStatusRef.current.delete(jobId)
    setJobDetails((prev) => {
      if (!(jobId in prev)) return prev
      const next = { ...prev }
      delete next[jobId]
      return next
    })
    setJobs((prev) => prev.filter((j) => j.job_id !== jobId))
    removeStoredJobId(pid, jobId)
  }, [])

  /**
   * #1502 P7（复审 Low）：显式重试同一 Job 时剥掉列表行旧的
   * `context_execution`。
   *
   * 详情态已清空，但 `mergeJob` 为防轮询抹掉详情会保留既有执行段；不剥
   * 这行就会在回源前继续渲染重试前的旧发送事实（假“已发送/未发送”）。
   * 显式重试是权威动作：旧投影一律失效，等新详情回源后再呈现。
   */
  const clearJobExecution = useCallback((jobId: string) => {
    setJobs((prev) => {
      const index = prev.findIndex((j) => j.job_id === jobId)
      if (index < 0 || prev[index].context_execution === undefined) return prev
      const next = [...prev]
      next[index] = { ...prev[index], context_execution: undefined }
      return next
    })
  }, [])

  /** purge 确认：404#1 后延时回源一次；404#2 落定，非 404 中止恢复。 */
  const schedulePurgeConfirm = useCallback((pid: string, jobId: string) => {
    if (purgeTimersRef.current.has(jobId)) return
    const timer = setTimeout(() => {
      purgeTimersRef.current.delete(jobId)
      if (projectIdRef.current !== pid) return
      getJob(pid, jobId)
        .then((job) => {
          if (projectIdRef.current !== pid) return
          // 证活：中止 purge、恢复登记轮询（不写墓碑）
          knownIdsRef.current.add(jobId)
          mergeJob(job)
        })
        .catch((err: unknown) => {
          if (projectIdRef.current !== pid) return
          if (isAxiosError(err) && err.response?.status === 404) {
            finalizePurge(pid, jobId)
            return
          }
          // M-B：瞬时错误（5xx/网络）不误判 purge——恢复轮询自愈
          knownIdsRef.current.add(jobId)
        })
    }, PURGE_CONFIRM_DELAY_MS)
    purgeTimersRef.current.set(jobId, timer)
  }, [finalizePurge, mergeJob])

  /**
   * 单 Job 安全回源：成功 merge；404（Job 已 purge）→ 摘轮询 + 延时确认；
   * 其他错误保留上轮快照。项目已切换时丢弃响应。墓碑 id 不发请求。
   *
   * `opts.bypassTerminalLock`：仅供显式人工重试成功后的强制回源使用
   * （F2：failed+outcome_unknown → retry 后服务端把同一 Job 重新 queued，
   * 终态一次守卫不得拦住这次权威回源）。
   */
  const getJobSafe = useCallback(async (
    jobId: string,
    opts?: { bypassTerminalLock?: boolean },
  ): Promise<ResearchJob | null> => {
    if (removedIdsRef.current.has(jobId)) return null
    // #1502 P7 复审 M2：授权拒绝后不得再回源，也不得让迟到成功响应复活
    // 受限段（401/403 已由 ensureJobDetails 落 denied；这里同时挡住入口与
    // 在途响应两条旁路）。
    if (deniedIdsRef.current.has(jobId)) return null
    const pid = projectId
    try {
      const job = await getJob(pid, jobId)
      if (projectIdRef.current !== pid) return job
      if (deniedIdsRef.current.has(jobId)) return null
      mergeJob(job, opts?.bypassTerminalLock ? { bypassTerminalLock: true } : undefined)
      return job
    } catch (err) {
      if (
        isAxiosError(err)
        && err.response?.status === 404
        && projectIdRef.current === pid
      ) {
        knownIdsRef.current.delete(jobId)
        schedulePurgeConfirm(pid, jobId)
      }
      return null
    }
  }, [mergeJob, projectId, schedulePurgeConfirm])

  /** 把一批服务端列表行并入（权威证活 → 清墓碑 → merge）。 */
  const mergeServerPage = useCallback((items: readonly ResearchJob[]) => {
    for (const item of items) {
      removedIdsRef.current.delete(item.job_id)
      knownIdsRef.current.add(item.job_id)
      mergeJob(item)
    }
  }, [mergeJob])

  /** 权威对账：全量成功后在 state 中剔除“不在服务端集且不在 localStorage 集”的残留。 */
  const reconcileState = useCallback((pid: string, serverIds: Set<string>) => {
    const stored = new Set(readStoredJobIds(pid))
    setJobs((prev) => {
      const dropped = prev.filter(
        (j) => !serverIds.has(j.job_id) && !stored.has(j.job_id),
      )
      if (dropped.length === 0) return prev
      for (const job of dropped) {
        // 服务端/本地都不存在 → 视同 purge：墓碑防迟到响应复活
        removedIdsRef.current.add(job.job_id)
        terminalLockedRef.current.delete(job.job_id)
        knownIdsRef.current.delete(job.job_id)
        enrichedIdsRef.current.delete(job.job_id)
        detailSeqRef.current.set(
          job.job_id,
          (detailSeqRef.current.get(job.job_id) ?? 0) + 1,
        )
        detailStatusRef.current.delete(job.job_id)
        detailInFlightRef.current.delete(job.job_id)
      }
      if (dropped.length > 0) {
        setJobDetails((prev) => {
          const next = { ...prev }
          for (const job of dropped) delete next[job.job_id]
          return next
        })
      }
      return prev.filter((j) => serverIds.has(j.job_id) || stored.has(j.job_id))
    })
  }, [])

  /**
   * 全量枚举（mount / Activity open / retry）。单飞；逐页流式 merge；
   * 每页 await 后重查项目（切换即中止）；重复 cursor 守卫 + 页数上限。
   */
  const refreshFull = useCallback(async (): Promise<void> => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    const pid = projectId
    const serverIds = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let pages = 0
    let truncated = false
    try {
      do {
        if (projectIdRef.current !== pid) return
        const page = await listJobs(
          pid,
          cursor === undefined ? { limit: LIST_FETCH_LIMIT } : { limit: LIST_FETCH_LIMIT, cursor },
        )
        if (projectIdRef.current !== pid) return
        for (const item of page.items) serverIds.add(item.job_id)
        mergeServerPage(page.items)
        pages += 1
        const next = page.next_cursor ?? undefined
        if (next !== undefined) {
          if (seenCursors.has(next) || next === cursor) {
            // 畸形响应：防死循环，按失败处理
            throw new Error('research jobs list returned a repeated cursor')
          }
          seenCursors.add(next)
        }
        cursor = next
        if (pages >= MAX_JOB_LIST_PAGES) {
          // 截断：只记录不续拉；此时服务端集合不完整，跳过权威对账，
          // 避免把页上限之后的活 job 误判为残留
          truncated = cursor !== undefined
          cursor = undefined
        }
      } while (cursor !== undefined)
      if (!truncated) reconcileState(pid, serverIds)
      setListError(null)
      setListStatus('ready')
    } catch (err) {
      if (projectIdRef.current === pid) {
        setListError(err instanceof Error ? err.message : String(err))
        setListStatus('error')
      }
    } finally {
      // 项目切换时新项目 effect 已复位 refreshingRef；旧飞行不得覆盖
      if (projectIdRef.current === pid) {
        refreshingRef.current = false
      }
    }
  }, [mergeServerPage, projectId, reconcileState])

  /** 第一页刷新（focus / 创建登记后；静默失败，保留现状）。 */
  const refreshPage1 = useCallback(async (): Promise<void> => {
    const pid = projectId
    try {
      const page = await listJobs(pid, { limit: LIST_FETCH_LIMIT })
      if (projectIdRef.current !== pid) return
      mergeServerPage(page.items)
      setListStatus((prev) => (prev === 'error' ? 'ready' : prev))
      setListError(null)
    } catch {
      // 静默回退：列表端点失败（旧后端 404/网络）不影响 localStorage 恢复
    }
  }, [mergeServerPage, projectId])

  const retryList = useCallback(() => {
    setListStatus('loading')
    void refreshFull()
  }, [refreshFull])

  /** Activity Dialog open → 全量刷新（对账 + 富化宿主）。 */
  const refreshActivity = useCallback(() => {
    void refreshFull()
  }, [refreshFull])

  /** coverage 富化：对指定可见 job 回源详情（去重，仅在覆盖段真正附着后记入）。 */
  const ensureCoverageDetails = useCallback((jobIds: readonly string[]) => {
    for (const jobId of jobIds) {
      if (enrichedIdsRef.current.has(jobId)) continue
      if (removedIdsRef.current.has(jobId)) continue
      void getJobSafe(jobId).then((job) => {
        // 只有返回的 coverage 段真实存在才记 enriched（否则下次仍可重试，
        // 不会因一次失败/竞态被永久跳过——审查 F1(b)）
        if (job !== null && job.coverage !== undefined) {
          enrichedIdsRef.current.add(jobId)
        }
      })
    }
  }, [getJobSafe])

  const writeDetail = useCallback((jobId: string, view: ResearchJobDetailView) => {
    detailStatusRef.current.set(jobId, view.status)
    setJobDetails((prev) => ({ ...prev, [jobId]: view }))
  }, [])

  /**
   * #1502 P7：授权拒绝落地——清详情 + 清列表行受限段 + 记录拒绝 + 使
   * 在途详情响应过期（迟到成功响应不得恢复受限数据）。
   */
  const applyDetailDenied = useCallback((jobId: string) => {
    deniedIdsRef.current.add(jobId)
    detailSeqRef.current.set(jobId, (detailSeqRef.current.get(jobId) ?? 0) + 1)
    detailInFlightRef.current.delete(jobId)
    writeDetail(jobId, { status: 'denied', job: null })
    setJobs((prev) => prev.map(
      (j) => (j.job_id === jobId ? restrictJobToPublicFields(j) : j),
    ))
  }, [writeDetail])

  /**
   * #1502 P7：按需详情回源（目标壳任务历史 / 旧壳任务卡）。
   *
   * 与 `getJobSafe`（轮询/恢复路径，保留旧快照、404 走二次确认）不同，
   * 详情是**用户可见的显式读取**：授权拒绝必须清数据并停读，404 直接按
   * purge 落定；响应按 per-job 序号落地，过期/墓碑/拒绝后的响应一律丢弃。
   */
  const ensureJobDetails = useCallback(async (
    jobIds: readonly string[],
    opts?: { retryFailed?: boolean },
  ): Promise<void> => {
    const pid = projectId
    const targets = [...new Set(jobIds)].filter((jobId) => {
      if (jobId.length === 0) return false
      if (removedIdsRef.current.has(jobId)) return false
      if (deniedIdsRef.current.has(jobId)) return false
      if (detailInFlightRef.current.has(jobId)) return false
      // 详情一期一次：ready 后短路，不再因轮询/状态推进重复回源
      if (detailStatusRef.current.get(jobId) === 'ready') return false
      // 失败（5xx/网络）是终态：仅显式重试（用户展开/点重试）才回源，
      // 否则 render 重入会形成「error → setState → render → 再取」循环。
      if (
        detailStatusRef.current.get(jobId) === 'error'
        && opts?.retryFailed !== true
      ) return false
      return true
    })
    if (targets.length === 0) return
    await Promise.all(targets.map(async (jobId) => {
      detailInFlightRef.current.add(jobId)
      const seq = (detailSeqRef.current.get(jobId) ?? 0) + 1
      detailSeqRef.current.set(jobId, seq)
      detailStatusRef.current.set(jobId, 'loading')
      setJobDetails((prev) => ({
        ...prev,
        [jobId]: { status: 'loading', job: prev[jobId]?.job ?? null },
      }))
      try {
        const job = await getJob(pid, jobId)
        if (projectIdRef.current !== pid) return
        if (removedIdsRef.current.has(jobId)) return
        if (deniedIdsRef.current.has(jobId)) return
        if (detailSeqRef.current.get(jobId) !== seq) return
        writeDetail(jobId, { status: 'ready', job })
        // 详情段并入唯一 Job 列表。这里**不**绕过终态一次锁：详情读取是
        // 后台回源，可能带回早于列表的过期快照，非终态响应不得把已
        // completed 的卡片打回 running；绕过只保留给显式人工重试
        // （`retryCoverage` 的权威回源，F2 语义）。
        mergeJob(job)
      } catch (err) {
        if (projectIdRef.current !== pid) return
        if (detailSeqRef.current.get(jobId) !== seq) return
        const status = isAxiosError(err) ? err.response?.status : undefined
        if (status === 401 || status === 403) {
          applyDetailDenied(jobId)
          return
        }
        if (status === 404) {
          knownIdsRef.current.delete(jobId)
          finalizePurge(pid, jobId)
          return
        }
        writeDetail(jobId, { status: 'error', job: null })
      } finally {
        detailInFlightRef.current.delete(jobId)
      }
    }))
  }, [applyDetailDenied, finalizePurge, mergeJob, projectId, writeDetail])

  useEffect(() => {
    if (!projectId) return undefined
    projectIdRef.current = projectId
    // 项目切换：清空视图状态与全部会话内集合（旧项目不得残留）。
    // purge timer Map 对象在本 effect 生命周期内保持同一引用（只 clear
    // 不复引用），局部副本供清理函数安全使用。
    const purgeTimers = purgeTimersRef.current
    for (const timer of purgeTimers.values()) clearTimeout(timer)
    purgeTimers.clear()
    removedIdsRef.current = new Set()
    enrichedIdsRef.current = new Set()
    detailSeqRef.current = new Map()
    detailInFlightRef.current = new Set()
    deniedIdsRef.current = new Set()
    detailStatusRef.current = new Map()
    refreshingRef.current = false
    lastFocusPage1AtRef.current = 0
    terminalLockedRef.current = new Set()
    knownIdsRef.current = new Set(readStoredJobIds(projectId))
    setJobs([])
    setJobDetails({})
    setListError(null)
    setListStatus('loading')
    setActionError(null)

    // 服务端全量列表 ∪ localStorage 并集（Issue #311 / RWV2-41）
    void refreshFull()

    // 恢复查看：localStorage 逐 job_id 回源（REQ-JOB-02；兜底旧后端与
    // 超出列表第一页的 id）
    for (const jobId of [...knownIdsRef.current]) {
      void getJobSafe(jobId)
    }

    const timer = setInterval(() => {
      for (const jobId of knownIdsRef.current) {
        if (terminalLockedRef.current.has(jobId)) continue
        if (removedIdsRef.current.has(jobId)) continue
        void getJobSafe(jobId)
      }
    }, POLL_INTERVAL_MS)

    return () => {
      clearInterval(timer)
      for (const purgeTimer of purgeTimers.values()) clearTimeout(purgeTimer)
      purgeTimers.clear()
    }
  }, [getJobSafe, projectId, refreshFull])

  // Issue #311/#46：窗口重新聚焦 → 第一页刷新（30s 冷却；跨设备新任务
  // 必在最新端，page-1 足够；已知活动任务由轮询集合持续覆盖）
  useEffect(() => {
    if (!projectId) return undefined
    const onFocus = () => {
      const now = Date.now()
      if (now - lastFocusPage1AtRef.current < FOCUS_LIST_REFRESH_COOLDOWN_MS) return
      lastFocusPage1AtRef.current = now
      void refreshPage1()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [projectId, refreshPage1])

  /** #1017：C05 与 legacy 共用的受理后登记/回源/刷新链（调用点决定发送形状）。 */
  const dispatchCompareCreate = useCallback((
    send: () => Promise<{ job_id: string }>,
  ) => {
    setIsCreating(true)
    send()
      .then(({ job_id }) => {
        knownIdsRef.current.add(job_id)
        writeStoredJobId(projectId, job_id)
        void getJobSafe(job_id)
        void refreshPage1()
      })
      .catch((err: Error) => {
        setError(err.message || '')
        setErrorCode(extractResearchErrorCode(err))
      })
      .finally(() => {
        setIsCreating(false)
      })
  }, [getJobSafe, projectId, refreshPage1])

  const createCompareJob = useCallback((
    documentIds: readonly string[],
    modelId: string,
    groupSize?: number,
  ): ResearchJob | null => {
    setError(null)
    setErrorCode(null)
    const check = checkCompareSelection(documentIds)
    if (!check.ok) {
      if (check.reason === 'over_hard') {
        setError(`Cannot compare more than ${COMPARE_HARD_MAX} documents (selected ${check.count})`)
        setErrorCode('compare-over-hard')
      } else {
        setError('Select at least one source document to compare')
        setErrorCode('compare-empty')
      }
      return null
    }
    if (!modelId) {
      // fail-closed：无 confirmed 模型不创建（后端不隐式补值，不变量 2）
      setError('Select a research model before starting a comparison')
      setErrorCode('no-model')
      return null
    }
    dispatchCompareCreate(() => createCompare(projectId, {
      job_type: 'deep_compare', // 契约 §8.3 必填（RDLens JobCreateRequest）
      document_ids: [...documentIds],
      group_size: groupSize,
      mode: 'deep_compare',
      model_id: modelId,
    }))
    return null
  }, [dispatchCompareCreate, projectId])

  /**
   * #1017（D1-H）：C05 声明范围分支。`source_scope` 由唯一构造函数
   * `buildSourceScope` 生成（三键、空集合 `[]`），`note_ids` 置顶层且恒
   * `[]`；服务端在受理时点解析 `all`/`selected` 的精确版本集合。
   */
  const createCompareDeclaredScope = useCallback((
    declared: { mode: 'all' | 'selected'; sourceIds: readonly string[] },
    modelId: string,
    groupSize?: number,
  ): ResearchJob | null => {
    setError(null)
    setErrorCode(null)
    // `all`：没有客户端文档集合 → 跳过 legacy 空选守卫（不是静默放宽：
    // 服务端解析空/超限时以稳定码拒绝）。`selected`：仍做文档上限预检。
    if (declared.mode === 'selected') {
      const check = checkCompareSelection(declared.sourceIds)
      if (!check.ok) {
        if (check.reason === 'over_hard') {
          setError(`Cannot compare more than ${COMPARE_HARD_MAX} documents (selected ${check.count})`)
          setErrorCode('compare-over-hard')
        } else {
          setError('Select at least one source document to compare')
          setErrorCode('compare-empty')
        }
        return null
      }
    }
    if (!modelId) {
      setError('Select a research model before starting a comparison')
      setErrorCode('no-model')
      return null
    }
    // `buildSourceScope` 是冻结形状的唯一构造函数（三键、空集合 `[]`）；
    // `declared.mode` 的类型已排除 `single`，故此处只可能是 all/selected
    // （类型断言仅收窄 mode 联合，不改变 payload 形状）。
    const sourceScope = buildSourceScope({
      mode: declared.mode,
      sourceIds: [...declared.sourceIds],
      noteIds: [],
      singleSourceId: null,
    }) as ResearchCompareSourceScope
    const request: ResearchCompareCreateRequest = {
      job_type: 'deep_compare',
      source_scope: sourceScope,
      note_ids: [],
      group_size: groupSize,
      mode: 'deep_compare',
      model_id: modelId,
    }
    dispatchCompareCreate(() => createCompare(projectId, request, { contract: 'c05-v1' }))
    return null
  }, [dispatchCompareCreate, projectId])

  const cancel = useCallback((jobId: string) => {
    setError(null)
    setErrorCode(null)
    setActionError(null)
    const existing = jobs.find((j) => j.job_id === jobId)
    if (existing && !canCancelJob(existing.status)) {
      // completed → cancel 为 409 语义；本地不静默
      const message = 'This job is already finished and cannot be cancelled'
      setError(message)
      setActionError(message)
      return
    }
    // 乐观展示 cancelling；真实状态以下一轮 GET 为准。若 Job 尚未进入本地
    // 列表（创建被受理但 30s 内未可见），仍按 jobId 直连 POST——不能只在
    // 本地判断存在性，否则“取消生成”实际没有发出请求。
    if (existing) {
      mergeJob({ ...existing, status: 'cancelling' })
    }
    cancelJob(projectId, jobId)
      .then(() => getJobSafe(jobId))
      .catch((err: Error) => {
        const message = err.message || 'job.cancelFailed'
        setError(message)
        setActionError(message)
        // 恢复服务端状态
        getJobSafe(jobId)
      })
  }, [getJobSafe, jobs, mergeJob, projectId])

  // COV-09：登记服务端已受理的 Job（localStorage + 立即回源 + 进入轮询）。
  // Issue #54 S4：由 registerCoverageJob 泛化为 registerJob（AI Insight 202
  // 复用同一唯一 Jobs Provider）。
  const registerJob = useCallback((jobId: string) => {
    knownIdsRef.current.add(jobId)
    writeStoredJobId(projectId, jobId)
    void getJobSafe(jobId)
    void refreshPage1()
  }, [getJobSafe, projectId, refreshPage1])

  // COV-09 兼容 alias：旧调用方（Chat all_selected、retryCoverage）不变
  const registerCoverageJob = registerJob

  /**
   * #1482：创建思维导图 Job（错误只回传给面板，不污染 Compare 通道）。
   * 本地只做空集合防御；来源资格/外部模型/预算由后端在受理时点判定。
   */
  const createMindMap = useCallback(async ({
    sourceIds,
    modelId,
    idempotencyKey,
    responseLanguage,
    focus,
  }: {
    sourceIds: readonly string[]
    modelId: string
    idempotencyKey: string
    responseLanguage?: 'zh' | 'en'
    focus?: string
  }): Promise<MindMapCreateResult> => {
    const ids = [...new Set(sourceIds.filter((id) => id.length > 0))]
    if (ids.length === 0) {
      return {
        ok: false,
        code: 'mind_map_no_eligible_sources',
        message: 'Select at least one source before generating a mind map',
      }
    }
    if (modelId.length === 0) {
      return {
        ok: false,
        code: 'mind_map_model_unavailable',
        message: 'Select a research model before generating a mind map',
      }
    }
    try {
      const created = await createMindMapJob(
        projectId,
        {
          source_ids: ids,
          model_id: modelId,
          ...(responseLanguage !== undefined
            ? { response_language: responseLanguage }
            : {}),
          ...(focus !== undefined && focus.trim().length > 0
            ? { focus: focus.trim() }
            : {}),
        },
        { idempotencyKey },
      )
      if (typeof created.job_id !== 'string' || created.job_id.length === 0) {
        return {
          ok: false,
          code: 'mind_map_invalid_response',
          message: 'The server did not return a mind map job id',
        }
      }
      registerJob(created.job_id)
      return { ok: true, jobId: created.job_id }
    } catch (err) {
      return {
        ok: false,
        code: extractResearchErrorCode(err),
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }, [projectId, registerJob])

  // COV-09：outcome_unknown 显式人工重试（§12.2）——新幂等键 + 确认计费
  // 风险；不得复用旧唯一键静默发送（复用 → 服务端 409）。
  const retryCoverage = useCallback(async (jobId: string): Promise<boolean> => {
    setError(null)
    setErrorCode(null)
    setActionError(null)
    try {
      const created = await retryCoverageJob(projectId, jobId, newIdempotencyKey())
      if (created.job_id !== undefined && created.job_id !== jobId) {
        // 服务端以新 Job 承接重试：登记新 id（旧 failed 行保留为历史）
        registerCoverageJob(created.job_id)
        return true
      }
      // 同一 Job 重新 queued（契约 §10 注释：failed → queued 显式重试）：
      // 清除终态一次锁并以权威回源强制并入（审查 F2），恢复轮询可见性
      terminalLockedRef.current.delete(jobId)
      // 旧执行事实属于重试前那一轮：详情态与列表行投影同时失效，避免
      // 回源失败/未返回期间继续显示旧发送事实。
      clearJobExecution(jobId)
      // L3：释放列表锁不够——详情投影若仍是 ready，`ensureJobDetails` 的
      // ready 短路会让展开继续显示重试前的旧 attempts。重试是显式动作，
      // 先丢弃该 job 的详情态并 +1 序号使在途响应过期，再回源一次。
      detailSeqRef.current.set(jobId, (detailSeqRef.current.get(jobId) ?? 0) + 1)
      detailInFlightRef.current.delete(jobId)
      detailStatusRef.current.delete(jobId)
      setJobDetails((prev) => {
        if (!(jobId in prev)) return prev
        const next = { ...prev }
        delete next[jobId]
        return next
      })
      // 显式重试是权威动作：强制回源并入列表；详情态已删除，展开时会按
      // 常规路径重新读取（不再被旧的 ready 短路）。
      void getJobSafe(jobId, { bypassTerminalLock: true })
      void refreshPage1()
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      setErrorCode(extractResearchErrorCode(err))
      setActionError(message)
      return false
    }
  }, [clearJobExecution, getJobSafe, projectId, refreshPage1, registerCoverageJob])

  return {
    jobs,
    isCreating,
    error,
    errorCode,
    actionError,
    clearActionError: () => setActionError(null),
    listStatus,
    listError,
    retryList,
    refreshActivity,
    ensureCoverageDetails,
    ensureJobDetails,
    jobDetails,
    createCompare: createCompareJob,
    createCompareDeclaredScope,
    createMindMap,
    cancel,
    registerCoverageJob,
    registerJob,
    retryCoverage,
  }
}
