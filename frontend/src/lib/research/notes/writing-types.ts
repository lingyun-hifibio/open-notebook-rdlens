/**
 * Issue #1048 PR7（D2-B4）：本地写作（writing）前端契约类型。
 *
 * 权威依据：
 * - 方案 v4 §6.1（请求与调用路径、当前/新对话、composer 身份桥接）、
 *   §6.3（v4 冻结输入读投影）、§6.4（引用校验与 writing_checks）、
 *   §6.5（依赖传播）、§8.2（能力与回退）；
 * - 主仓机器契约 `deploy/research/issue585_d2_contract_v1.yaml`
 *   `writing_input_v4` / `capabilities` / `errors` 节；
 * - 主仓实现 `src/rdlens/research/notes/writing_contract.py`（意图编码、
 *   请求闭合 11 键、读投影形状）。
 *
 * 本文件只放 wire / 前端内部类型，不含 React 与网络副作用；传输适配在
 * `writing-client.ts`，缓存字段在 `writing-cache.ts`。
 */

import type { ResearchSessionKind, ResearchSessionRef } from '@/lib/research/session-contract'

// ── 版本与命名空间（契约冻结值，不得按语言习惯改名） ──

/** 写作请求 schema_version（请求 11 键之二；与 input v4 区分）。 */
export const WRITING_REQUEST_SCHEMA_VERSION = 1 as const

/** 写作意图摘要命名空间（owner 2026-11-05 批准的 v4 命名空间）。 */
export const WRITING_INTENT_NAMESPACE = 'research-writing-v4/intent' as const

/** 工作性质：写作入口恒为显式 `writing`（不接受 default_legacy/推断）。 */
export const WRITING_WORK_PURPOSE = 'writing' as const

/** history_mode 枚举；默认 none（未采用会话历史）。 */
export type WritingHistoryMode = 'none' | 'current'

/** 选区：全文或 UTF-16 半开区间 `[start, end)`。 */
export type WritingSelection =
  | { readonly kind: 'full' }
  | { readonly kind: 'range'; readonly start_utf16: number; readonly end_utf16: number }

/** 请求级 document_context（`{note_id, revision, snapshot_hash, selection}`）。 */
export interface WritingDocumentContext {
  readonly note_id: string
  readonly revision: number
  readonly snapshot_hash: string
  readonly selection: WritingSelection
}

/**
 * `POST .../chat/sessions/{session_id}/writing`（及 source 变体）请求体：
 * 闭合 11 键（契约 `writing_input_v4.request.keys`）。
 */
export interface WritingSubmissionRequest {
  readonly schema_version: typeof WRITING_REQUEST_SCHEMA_VERSION
  readonly editor_revision: number
  readonly draft_token: string
  readonly editor_intent_hash: string
  readonly writing_intent_hash: string
  readonly query: string
  readonly model: string
  readonly response_language: string | null
  readonly work_purpose: typeof WRITING_WORK_PURPOSE
  readonly document_context: WritingDocumentContext
  readonly history_mode: WritingHistoryMode
}

/** 写作意图 15 键（服务端重算并核对；命名空间固定）。 */
export interface WritingIntentFields {
  readonly schema_version: 1
  readonly project_id: string
  readonly owner_user_id: number
  readonly session_kind: ResearchSessionKind
  readonly source_id: string | null
  readonly session_id: string
  readonly editor_revision: number
  readonly editor_intent_hash: string
  readonly draft_token: string
  readonly query: string
  readonly model_id: string
  readonly response_language: string | null
  readonly work_purpose: typeof WRITING_WORK_PURPOSE
  readonly document_context: WritingDocumentContext
  readonly history_mode: WritingHistoryMode
}

// ── GET /writing-contexts/{generation_id} 读投影（契约 read_projection） ──

/** 实际输入回看的访问状态；受限时正文为 null（只显示受限状态）。 */
export type WritingAccessState = 'visible' | 'restricted'

/** 历史未采用原因（契约 §6.5 稳定码）。 */
export type WritingHistoryExcludedReason =
  | 'history_scope_excluded'
  | 'history_budget_excluded'
  | 'history_authority_excluded'

export interface WritingContextAdoptedTurn {
  readonly message_id: string
  readonly role: 'user' | 'assistant'
  /** 受限时为 null（不返回冻结正文）。 */
  readonly text: string | null
  readonly text_hash: string
}

export interface WritingContextExcludedTurn {
  readonly message_id: string
  readonly reason: WritingHistoryExcludedReason
}

export interface WritingContextDocumentContext {
  readonly note_id: string
  readonly revision: number
  readonly snapshot_hash: string
  readonly selection_kind: 'full' | 'range'
  readonly start_utf16: number | null
  readonly end_utf16: number | null
  /** 受限时为 null。 */
  readonly selected_text: string | null
  readonly selected_text_hash: string
}

export interface WritingContextIntegrity {
  readonly document_context_hash: string
  readonly history_hash: string
  readonly envelope_hash: string
}

export interface WritingContextCapacity {
  readonly input_utf8_bytes: number
  readonly envelope_utf8_bytes: number
  readonly limit_utf8_bytes: number
}

/**
 * 独立派生的缺失引用提示槽位（§6.4）。
 *
 * **不**是新的校验事实源、建议状态或旧 message DTO 扩展：只用于「部分输入
 * 引用未在建议中沿用」的可见提示，不可冒充完整执行或语义通过。
 */
export interface WritingChecks {
  readonly version: 1
  readonly missing_binding_ids: readonly string[]
  readonly unavailable_reason: string | null
}

/** 实际输入回看读投影（契约 read_projection 10 键，闭合校验见 writing-client）。 */
export interface WritingContextProjection {
  readonly generation_id: string
  readonly input_id: string
  readonly input_schema_version: number
  readonly input_hash: string
  readonly document_context: WritingContextDocumentContext
  readonly history: {
    readonly mode: WritingHistoryMode
    readonly adopted: readonly WritingContextAdoptedTurn[]
    readonly excluded: readonly WritingContextExcludedTurn[]
  }
  readonly integrity: WritingContextIntegrity
  readonly capacity: WritingContextCapacity
  readonly writing_checks: WritingChecks | null
  readonly access_state: WritingAccessState
}

// ── 错误码（契约 §8 稳定码 + 传输层兜底码） ──

export type WritingErrorCode =
  | 'writing_not_available'
  | 'writing_context_changed'
  | 'writing_input_unavailable'
  | 'context_limit_exceeded'
  | 'submission_intent_conflict'
  | 'session_contract_unsupported'
  | 'session_busy'
  | 'invalid_request'
  | 'conflict'
  | 'access_denied'
  | 'session_not_found'
  | 'chat_owner_required'
  | 'generation_failed'
  // #1501 P12：分段写作新增 HTTP 稳定码（§2.9 前七个；后八个只进 Job 内段失败码）。
  | 'writing_segmented_unavailable'
  | 'writing_submission_conflict'
  | 'writing_resume_job_not_failed'
  | 'writing_candidate_not_ready'
  | 'writing_candidate_unavailable'
  | 'writing_candidate_target_mismatch'
  | 'writing_candidate_too_large'
  // G5-D：撤权/冻结/consent 漂移在 resume 前置校验的稳定拒绝码。
  | 'consent_required'
  | 'consent_revoked'
  | 'consent_scope_changed'
  | 'policy_denied'
  | 'source_access_restricted'
  | 'note_access_restricted'
  | 'note_revision_conflict'
  | 'note_snapshot_unavailable'
  | 'note_dependency_unavailable'
  | 'consent_scheme_upgrade_required'
  | 'revision_changed'
  | 'writing_segment_not_sent'
  | 'content_restricted'
  | 'scope_denied'
  | 'forbidden'
  | 'writing_access_revoked'
  | 'consent_expired'
  | 'selection_version_unavailable'
  | 'selection_source_unavailable'
  | 'scope_selected_version_unavailable'
  | 'scope_selected_source_unavailable'
  | 'mind_map_version_unavailable'
  | 'selection_source_restricted'
  | 'data_egress_disabled'
  | 'model_disabled'
  | 'egress_category_not_authorized'
  | 'task_scope_not_authorized'
  | 'invalid_response'
  | 'network_error'
  | 'unknown_error'

/** 归一化的写作 API 错误（不含正文/堆栈；detail.message 不直接展示）。 */
export interface WritingApiError {
  readonly code: WritingErrorCode
  readonly message: string
  readonly retryable: boolean
  readonly status: number
  readonly requestId?: string
}

// ── 会话选择（方案 §6.1.1） ──

/** 当前会话选择：显式绑定一个已存在的会话身份。 */
export interface WritingCurrentSessionChoice {
  readonly kind: 'current'
  readonly ref: ResearchSessionRef
}

/** 新会话选择：默认全局；来源会话入口新建保持 source 绑定。 */
export interface WritingNewSessionChoice {
  readonly kind: 'new'
  readonly sessionKind: ResearchSessionKind
  readonly sourceId: string | null
}

export type WritingSessionChoice = WritingCurrentSessionChoice | WritingNewSessionChoice

/** 会话创建结果（客户端预生成 session_id；同 id 重试，禁止重复创建）。 */
export type WritingSessionCreateResult =
  | { readonly ok: true; readonly ref: ResearchSessionRef; readonly created: boolean }
  | { readonly ok: false; readonly error: WritingApiError }

/**
 * 恢复未发送选择前的 Note 权限/版本重查结果（方案 §6.1.2）。
 *
 * `restricted`：当前权限受限（清理缓存、只显示受限说明）；`not_found`：
 * 文档已不存在；`unavailable`：服务端暂时无法判定权限/版本（不恢复正文/
 * 选择，保留缓存并允许稍后重试）；`ok` 时返回服务端当前 revision/hash。
 */
export type WritingNoteVerification =
  | {
      readonly ok: true
      readonly revision: number
      readonly snapshotHash: string
    }
  | {
      readonly ok: false
      readonly reason: 'restricted' | 'not_found' | 'unavailable'
    }

// ── 提交/结果状态（UI 显式状态；不伪造成功） ──

export type WritingSubmitStage =
  | 'idle'
  | 'preparing_session'
  | 'preparing_composer'
  | 'submitting'
  /** #1501 P12：202 窄回执 → 分段 Job 已受理，客户端轮询 Job。 */
  | 'job_queued'
  | 'streaming'
  | 'fetching_context'
  /** #1501 P12：Job 完成，正在读回候选稿。 */
  | 'fetching_candidate'
  | 'done'
  | 'cancelled'
  | 'error'

export interface WritingSubmissionView {
  readonly stage: WritingSubmitStage
  /** 已获得的 generation_id（202 回执或 accepted 事件；之后严格等值）。 */
  readonly generationId: string | null
  /** 已发布的候选正文（校验完成后的内容事件累积；校验前不发布）。 */
  readonly answer: string
  /** SSE thinking 累积（可空；服务端在校验前不会发送候选正文）。 */
  readonly thinking: string
  readonly terminal: 'done' | 'error' | null
  readonly terminalErrorCode: string | null
  readonly context: WritingContextProjection | null
  readonly contextError: WritingApiError | null
  readonly error: WritingApiError | null
  /** 本地已断开读取（服务端可能仍在执行；不冒充取消）。 */
  readonly detached: boolean
  /**
   * #1501 P12：分段 Job 的只读快照（轮询结果；不含段正文）。
   * 单次路径恒为 null（状态机形状保持不变）。
   */
  readonly job: WritingJobView | null
  /** #1501 P12：合并后的候选稿（仅 Job completed 且覆盖完整时非空）。 */
  readonly candidate: WritingCandidate | null
  /** #1501 P12：候选读回失败原因（不展示服务端正文）。 */
  readonly candidateError: WritingApiError | null
  /**
   * #1501 P12：可显式续跑的旧 Job id（仅 failed/cancelled）。
   * 非空时 UI 只渲染「续跑」入口（不带 Resume 头不得新建 Job）。
   */
  readonly resumeJobId: string | null
}

/** 静止态（对话框打开时展示既有缓存/上一次结果）。 */
export const IDLE_WRITING_SUBMISSION: WritingSubmissionView = {
  stage: 'idle',
  generationId: null,
  answer: '',
  thinking: '',
  terminal: null,
  terminalErrorCode: null,
  context: null,
  contextError: null,
  error: null,
  detached: false,
  job: null,
  candidate: null,
  candidateError: null,
  resumeJobId: null,
}

// ── #1501 P12：分段写作（Job/候选）传输类型 ──

/**
 * `X-Research-Writing-Context` 的显式协商值。
 *
 * 旧客户端**不发送**该头（缺省=单次协议）；新 Fork 默认 `auto`，
 * 只有用户显式强制分段时才发送 `v1`。
 */
export type WritingContextMode = 'auto' | 'v1'

/** 分段 Job 状态（与 `ResearchJobStatus` 同构，避免跨模块耦合）。 */
export type WritingJobStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'failed'

/**
 * 窄 202 分段受理回执（§1.4）；与既有 10 键单次回执**不共用**键集。
 */
export interface WritingSegmentedReceipt {
  readonly schema_version: number
  readonly request_id: string
  readonly generation_id: string
  readonly job_id: string
  readonly plan_ref: string
  readonly segment_count: number
  /**
   * 首次受理是 `queued`；同一幂等键重放既有计划时，服务端回
   * `_entry_from_plan_row` 的**当前** Job 状态（running/completed/failed…），
   * 因此这里放行全部 Job 状态，由调用方转入轮询/续跑。
   */
  readonly status: WritingJobStatus
  readonly accepted_editor_revision: number
}

/** 候选稿落点的原 Note 身份（应用时锁定，不允许改选目标）。 */
export interface WritingCandidateNote {
  readonly note_id: string
  readonly note_revision: number
  readonly note_snapshot_hash: string
}

/** 候选稿覆盖的原 Note 选区（Note 坐标；应用目标必须逐字相等）。 */
export interface WritingCandidateSelection {
  readonly start_utf16: number
  readonly end_utf16: number
}

/** 覆盖缺口（服务端 DTO：段下标 + 稳定原因；`reason` 不含段正文）。 */
export interface WritingCandidateMissingSegment {
  readonly index: number
  readonly reason: string
}

/** 覆盖度（`complete=false` 时候选不可应用）。 */
export interface WritingCandidateCoverage {
  readonly complete: boolean
  readonly expected: number
  readonly completed: number
  /** 缺段（服务端给出 `{index, reason}`；completed 候选为空）。 */
  readonly missing: readonly WritingCandidateMissingSegment[]
}

/** 单段状态（只含失败码，不含段正文）。 */
export interface WritingCandidateSegment {
  readonly index: number
  readonly state: string
  /** completed 候选读回无此键，解析时归一为 null。 */
  readonly failure_code: string | null
  /** completed 候选才有段坐标；未完成 Job 的读回不含。 */
  readonly start_utf16?: number
  readonly end_utf16?: number
  readonly output_ref?: string | null
  readonly output_sha256?: string | null
}

/**
 * 合并后的候选稿快照。
 *
 * `note_revision`/`note_snapshot_hash` 由服务端候选 artifact 权威给出：
 * 应用时客户端只回传同一身份，服务端仍会重读候选做门禁（§2.8）。
 */
export interface WritingCandidate {
  readonly job_id: string
  readonly ref: string
  readonly markdown: string
  readonly sha256: string
  readonly note: WritingCandidateNote
  readonly selection: WritingCandidateSelection
  readonly coverage: WritingCandidateCoverage
  readonly segments: readonly WritingCandidateSegment[]
}

/** `GET /jobs/{job_id}/writing-candidate` 的原始读回形状。 */
export interface WritingCandidateReadback {
  readonly job_id: string
  readonly status: WritingJobStatus
  readonly candidate: {
    readonly ref: string
    readonly markdown: string
    readonly sha256: string
  } | null
  readonly note: WritingCandidateNote | null
  readonly selection: WritingCandidateSelection | null
  readonly coverage: WritingCandidateCoverage
  readonly segments: readonly WritingCandidateSegment[]
  /** 与 `coverage.missing` 同源；服务端 §2.7 DTO 的顶层缺口。 */
  readonly missing?: readonly WritingCandidateMissingSegment[]
}

/** Job 轮询用的只读投影（不把段正文/服务端 detail 带进 UI）。 */
export interface WritingJobView {
  readonly jobId: string
  readonly jobType: string
  readonly status: WritingJobStatus
  readonly stage: string | null
  readonly progress: number
  readonly lastError: string | null
}

/** 候选读回结果；`notReady` 表示 Job 尚未完成（200 + candidate:null）。 */
export type WritingCandidateResult =
  | { readonly ok: true; readonly candidate: WritingCandidate }
  | { readonly ok: false; readonly error: WritingApiError; readonly notReady: boolean }

/** 分段提交的探测结果：单次（继续既有 SSE 路径）或分段 Job 受理。 */
export type SegmentedWritingSubmitResult =
  | { readonly kind: 'single' }
  | { readonly kind: 'segmented'; readonly receipt: WritingSegmentedReceipt }

// ── 容量说明（§6.3；超限 422 不静默截断/改选全文） ──

/** 完整信封 UTF-8 上限（1 MiB）。 */
export const WRITING_ENVELOPE_MAX_UTF8_BYTES = 1024 * 1024

/** query UTF-8 上限（128 KiB）。 */
export const WRITING_QUERY_MAX_UTF8_BYTES = 128 * 1024

/** 单条历史文字上限（128 KiB，沿用 #602）。 */
export const WRITING_HISTORY_TURN_MAX_UTF8_BYTES = 128 * 1024

/** 冻结历史轮次上限（沿用 #602）。 */
export const WRITING_HISTORY_MAX_TURNS = 64

/** 字符/字节容量摘要（对话框的输入选择确认与容量说明）。 */
export interface WritingCapacitySummary {
  readonly selectedTextChars: number
  readonly selectedTextBytes: number
  readonly queryChars: number
  readonly queryBytes: number
  readonly envelopeLimitBytes: number
  readonly queryLimitBytes: number
  /** 任一份实测值已超上限（发送前即提示；服务端仍权威）。 */
  readonly overLimit: boolean
  readonly overLimitParts: readonly ('document_context' | 'query')[]
}
