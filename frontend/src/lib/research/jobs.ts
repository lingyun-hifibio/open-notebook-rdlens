/**
 * Job 状态机纯函数（UI-03，契约 v0 §10）。
 *
 * 状态机：queued → running → completed；queued/running → cancelling →
 * cancelled；failed → queued（管理员/策略显式重试，非自动回退）。
 * 终态不可逆；取消仅 queued/running 允许（completed → cancel 为 409）。
 */

import {
  CONTEXT_EXECUTION_CONTRACT,
  parseContextExecution,
  resolveExecutionView,
  type ExecutionView,
} from './execution-state'
import type { ResearchJob, ResearchJobStatus } from './types'

export const JOB_TERMINAL_STATUSES: readonly ResearchJobStatus[] = ['cancelled', 'completed', 'failed']

export function isJobTerminal(status: ResearchJobStatus): boolean {
  return (JOB_TERMINAL_STATUSES as readonly string[]).includes(status)
}

/** 协作取消：仅 queued/running 可取消（契约 §10.3） */
export function canCancelJob(status: ResearchJobStatus): boolean {
  return status === 'queued' || status === 'running'
}

/** progress（0..1）→ 0..100，夹取边界 */
export function jobProgressPercent(job: ResearchJob): number {
  const value = Math.round(job.progress * 100)
  return Math.min(100, Math.max(0, value))
}

/**
 * RWV2-41（Fork #46）：Activity Center 非终态计数。
 *
 * 徽标只计非终态（queued/running/cancelling）——cancelling 是向终态收敛
 * 的过渡但仍属“进行中”，计入徽标；它不可再点取消（canCancelJob 仍只
 * 允许 queued/running）。cancelled/completed/failed 不计。
 */
export function countActiveJobs(jobs: readonly ResearchJob[]): number {
  return jobs.reduce((count, job) => (isJobTerminal(job.status) ? count : count + 1), 0)
}

/**
 * RWV2-41（Fork #46）：按展示语义排序并分组。
 *
 * 服务端 keyset 为 created_at DESC, job_id DESC；本地合并（localStorage
 * 回源/轮询）可能乱序，展示前统一排序。分组：Active = 非终态，
 * History = 终态（可达但不计徽标）。
 */
export function partitionAndSortJobs(
  jobs: readonly ResearchJob[],
): { active: ResearchJob[]; history: ResearchJob[] } {
  const byNewestFirst = (a: ResearchJob, b: ResearchJob): number => {
    const timeCompare = b.created_at.localeCompare(a.created_at)
    if (timeCompare !== 0) return timeCompare
    return b.job_id.localeCompare(a.job_id)
  }
  const active: ResearchJob[] = []
  const history: ResearchJob[] = []
  for (const job of jobs) {
    (isJobTerminal(job.status) ? history : active).push(job)
  }
  active.sort(byNewestFirst)
  history.sort(byNewestFirst)
  return { active, history }
}

/** Job 状态 → i18n key（任务导向英文文案；RWV2-41 AC3）。 */
export function jobStatusLabelKey(status: ResearchJobStatus): string {
  const keys: Record<ResearchJobStatus, string> = {
    queued: 'research.activity.state.queued',
    running: 'research.activity.state.running',
    cancelling: 'research.activity.state.cancelling',
    cancelled: 'research.activity.state.cancelled',
    completed: 'research.activity.state.completed',
    failed: 'research.activity.state.failed',
  }
  return keys[status]
}

/** Job 类型 → i18n key；未知类型回退 raw job_type（不做硬编码枚举猜测）。 */
export function jobTypeLabelKey(jobType: string): string {
  const keys: Record<string, string> = {
    deep_compare: 'research.activity.type.deepCompare',
    research_coverage: 'research.activity.type.coverage',
    research_long: 'research.activity.type.longResearch',
    research_extra_long: 'research.activity.type.extraLongResearch',
  }
  return keys[jobType] ?? jobType
}

/**
 * #1502 P7：后端 Job 阶段词表（只读展示词表，不参与任何控制流）。
 *
 * 唯一来源（RDLens main）：coverage `COVERAGE_STAGES`
 * （`src/rdlens/research/coverage/constants.py:53`）、compare
 * `COMPARE_STAGES`（`src/rdlens/research/compare/planner.py:40`）、
 * 长报告 `STAGE_NAMES`（`src/rdlens/research/hierarchy/planning.py:45`）、
 * mind_map `STAGE_EXTRACT/STAGE_MERGE/STAGE_PUBLISH`
 * （`src/rdlens/research/jobs/mind_map.py:85-87`）。
 * 词表只决定「已知/未知」标记——**未知阶段原样展示，绝不映射成已知
 * 阶段**（阶段事实缺失时显示「未知（未记录）」而非猜测）。
 */
export const JOB_STAGE_NAMES: readonly string[] = [
  // research_coverage（v1 前五 + v2 完整七阶段）
  'validate_manifest',
  'retrieval',
  'per_doc_analysis',
  'group_synthesis',
  'final_draft',
  'verify_and_critic',
  'render_report',
  // deep_compare
  'per_doc_evidence',
  'group_compare',
  'cross_group_merge',
  // 长报告（与 coverage 共用的三阶段沿用上面的同名项）
  'final_report',
  // mind_map（#1482：抽取 → 合并 → 发布）
  'extract',
  'merge',
  'publish',
]

const JOB_STAGE_NAME_SET = new Set(JOB_STAGE_NAMES)

/** 阶段展示视图：`recorded=false` 必须渲染成「未知（未记录）」。 */
export interface JobStageView {
  /** 服务端原样 stage（未记录为 null） */
  readonly raw: string | null
  /** 服务端是否记录了阶段 */
  readonly recorded: boolean
  /** 是否落在已知阶段词表内（未知不猜测） */
  readonly known: boolean
}

export function resolveJobStage(stage: string | null | undefined): JobStageView {
  if (typeof stage !== 'string' || stage.trim().length === 0) {
    return { raw: null, recorded: false, known: false }
  }
  return { raw: stage, recorded: true, known: JOB_STAGE_NAME_SET.has(stage) }
}

/**
 * #1502 P7：Job 的执行状态摘要（复用 P6 `execution-state.ts` 的唯一解析器）。
 *
 * `context_execution` 是 #1502 P1 冻结的可选加性投影（`context-execution-v1`），
 * Job 详情带 `current` 段；列表行通常不带。缺失/畸形/外来契约一律按
 * 「未记录」呈现（send=unknown），**绝不下「未发送」结论**（目标 2 / A4）；
 * 阶段键在投影缺失时回退 `job.stage`（阶段与发送事实独立展示）。
 */
export interface JobExecutionFacts {
  readonly stage: string | null
  /** 原始 wire 值（**故意** unknown：畸形/外来契约必须能被安全解析） */
  readonly context_execution?: unknown
}

export function resolveJobExecution(job: JobExecutionFacts): ExecutionView {
  const parsed = parseContextExecution(job.context_execution)
  // 外来契约不消费：只认 #1502 P1 冻结的 context-execution-v1（未知契约
  // 按未记录呈现，避免把别家投影解释成发送事实）。
  const view = resolveExecutionView(
    parsed !== null && parsed.contract === CONTEXT_EXECUTION_CONTRACT ? parsed : null,
  )
  // 阶段键回退仅保留给后续 P8 API 消费；P7 UI 的阶段文案统一走
  // `resolveJobStage`（`ResearchJobList.tsx:jobStageText`），避免同一事实
  // 出现两套渲染口径。当前无 UI 读取本函数的 `stageKey`。
  const fallbackStage = resolveJobStage(job.stage)
  if (view.stageKey !== null || !fallbackStage.recorded) return view
  return { ...view, stageKey: fallbackStage.raw }
}
