/**
 * RWV2-42（Fork #45）：Research 稳定错误码 → 用户文案 key 映射。
 *
 * 规则（评审 R4-H1/M14）：
 * - 只收录「可达子集」——能经五动作派发端点 HTTP detail.code、Chat
 *   SSE/流错误或 consent/ack 到达用户面的码；内部/job 终态码（artifact_*、
 *   lease_* 等）一律不建文案，回落 generic 兜底。
 * - 例外：#358 `coverage_not_enabled`——它是 all_selected 提交端点的
 *   HTTP detail.code（能力被后端拒绝时到达用户面），不是 Job 终态码，
 *   属于可达子集，按本表建明确文案（见「Coverage 提交拒绝」段）。
 * - 优先复用现有 key（daily_limit_exceeded/superseded/model_required/
 *   conflict_busy），禁止同义双份文案。
 * - 表中每个 value 均为完整 dotted key，字面量出现在本产品文件内即可
 *   满足 locales unused-key 门禁（排除 *.test.* 与 locales 目录）。
 */

/** 稳定错误码 → i18n key（未收录的码 → userErrorMessageKey 返回 generic）。 */
export const RESEARCH_ERROR_USER_COPY: Record<string, string> = {
  // ── PR5（R2-N3）：接受恢复耗尽 → 待确认（不误报失败） ──
  acceptance_retry_exhausted: 'research.errors.acceptanceRetryExhausted',
  key_retry_exhausted: 'research.errors.acceptanceRetryExhausted',

  // ── 既有 key 复用（同义文案，M14） ──
  daily_limit_exceeded: 'research.chatErrorDailyLimitExceeded',
  superseded: 'research.chatErrorSuperseded',
  model_required: 'research.globalModel.selectModelHint',
  conflict_busy: 'research.sourceChat.conflictBusy',

  // ── 403 consent/policy ──
  consent_required: 'research.errors.consentRequired',
  consent_revoked: 'research.errors.consentRevoked',
  consent_scope_changed: 'research.errors.consentScopeChanged',
  policy_denied: 'research.errors.policyDenied',
  external_disabled: 'research.errors.externalDisabled',
  data_egress_disabled: 'research.errors.egressDisabled',

  // ── provider / model / engine ──
  provider_disabled: 'research.errors.providerUnavailable',
  provider_unavailable: 'research.errors.providerUnavailable',
  provider_unhealthy: 'research.errors.providerUnavailable',
  model_disabled: 'research.errors.modelUnavailable',
  model_unavailable: 'research.errors.modelUnavailable',
  engine_unavailable: 'research.errors.engineUnavailable',
  credential_unreadable: 'research.errors.credentialUnreadable',
  url_blocked: 'research.errors.urlBlocked',

  // ── quota / rate ──
  quota_exceeded: 'research.errors.quotaExceeded',
  quota_unavailable: 'research.errors.quotaUnavailable',
  rate_limiter_unavailable: 'research.errors.rateLimiterUnavailable',

  // ── 409 / 恢复语义 ──
  outcome_unknown: 'research.errors.outcomeUnknown',
  generation_in_progress: 'research.errors.generationInProgress',
  revision_changed: 'research.errors.revisionChanged',
  conflict: 'research.notes.writing.errors.conflict',
  // ── G5-B/C：权限/冻结/consent 漂移 ──
  source_unavailable: 'research.errors.selectionSourceUnavailable',
  note_access_restricted: 'research.errors.noteAccessRestricted',
  note_revision_conflict: 'research.errors.noteRevisionConflict',
  note_snapshot_unavailable: 'research.errors.noteSnapshotUnavailable',
  note_dependency_unavailable: 'research.errors.noteDependencyUnavailable',
  consent_scheme_upgrade_required: 'research.errors.consentSchemeUpgradeRequired',
  writing_segment_not_sent: 'research.notes.writing.errors.writingSegmentNotSent',
  content_restricted: 'research.errors.sourceAccessRestricted',
  scope_denied: 'research.errors.policyDenied',
  forbidden: 'research.errors.policyDenied',
  writing_access_revoked: 'research.notes.writing.errors.accessDenied',
  consent_expired: 'research.errors.consentRequired',
  egress_category_not_authorized: 'research.errors.policyDenied',
  task_scope_not_authorized: 'research.errors.policyDenied',

  // ── Chat SSE / 客户端码 ──
  stream_lost: 'research.errors.streamLost',
  // PR5（D-24）：传输层新增的两个**客户端码**（AC8：稳定码必须有主文案，
  // 否则用户只看到 generic 兜底、拿不到下一步动作）
  stream_idle_timeout: 'research.errors.streamIdleTimeout',
  stream_protocol_error: 'research.errors.streamProtocolError',
  http_error: 'research.errors.httpError',
  admission_unavailable: 'research.errors.admissionUnavailable',
  admission_capacity: 'research.errors.admissionCapacity',
  // Issue #439：必须转持久化 Job（不可重试）——与上面的容量码分文案
  persistent_job_required: 'research.errors.persistentJobRequired',
  internal: 'research.errors.internal',

  // ── Coverage 提交拒绝（#358） ──
  // all_selected 创建端点（POST /chat）被后端 Coverage 能力门禁拒绝时的
  // detail.code——可达用户面（提交路径），非 Job 终态码，见文件头注释。
  coverage_not_enabled: 'research.chatErrorCoverageNotEnabled',

  // ── 搜索历史读面（#1014 D1-F 主单） ──
  // 两个码是记录域稳定 503 detail.code（flag off / 存储不可用），由搜索
  // 历史 Dialog 的可达错误态消费；未启用不重试、存储不可用可重试。
  search_record_not_enabled: 'research.searchHistory.errors.notEnabled',
  search_record_store_unavailable: 'research.searchHistory.errors.storeUnavailable',

  // ── 主题概览（#1016 D1-G 主单；POST/GET .../topic-overview） ──
  // 6 个稳定 detail.code：未启用（四条件任一未满足 503）/ 无概览（404）/
  // 超出有界单次（422，同键重放 409）/ 无证据（422）/ 存储不可用（503）/
  // 输出非法（502）。文案 key 由 WIRE_CONTRACT §4 冻结，locale 内容在 14
  // locale 中维护（本文件只写映射，未收录码沿用 generic）。
  topic_overview_not_enabled: 'research.topicOverview.errors.notEnabled',
  topic_overview_not_found: 'research.topicOverview.errors.notFound',
  topic_overview_scope_exceeds_limit: 'research.topicOverview.errors.scopeExceedsLimit',
  topic_overview_insufficient_evidence: 'research.topicOverview.errors.insufficientEvidence',
  topic_overview_store_unavailable: 'research.topicOverview.errors.storeUnavailable',
  topic_overview_output_invalid: 'research.topicOverview.errors.outputInvalid',

  // ── PR-13（F-1）：not_accepted（明确未受理，idle + 稳定码） ──
  // 这 8 个码来自 conversation-machine 的 DEFINITE_NOT_ACCEPTED_CODES；此前
  // 无文案 → 错误卡即便渲染也只剩 generic 兜底，用户拿不到“下一步做什么”。
  c05_entry_not_ready: 'research.errors.entryNotReady',
  c05_contract_not_enabled: 'research.errors.contractNotEnabled',
  editor_state_invalid: 'research.errors.editorStateInvalid',
  session_contract_unsupported: 'research.errors.sessionContractUnsupported',
  input_snapshot_invalid: 'research.errors.inputSnapshotInvalid',
  context_limit_exceeded: 'research.errors.contextLimitExceeded',
  invalid_request: 'research.errors.invalidRequest',
  session_context_changed: 'research.errors.sessionContextChanged',

  // ── Issue #1013（D1-E-2）§2.5/§2.9：选段/往返/撤权稳定码 ──
  // 四类**不得**共用同一文案键（计划 §2.9「可解释错误映射」）：
  // ① 无权访问（撤权）② 位置失效 ③ 版本变化 ④ 权限校验不可用。
  d1e_contract_not_enabled: 'research.errors.selectionContractNotEnabled',
  d1e_submission_required: 'research.errors.selectionSubmissionRequired',
  selection_invalid: 'research.errors.selectionInvalid',
  selection_position_unavailable: 'research.errors.selectionPositionUnavailable',
  selection_version_unavailable: 'research.errors.selectionVersionUnavailable',
  selection_source_unavailable: 'research.errors.selectionSourceUnavailable',
  selection_source_restricted: 'research.errors.sourceAccessRestricted',
  scope_selected_version_unavailable:
    'research.errors.selectionVersionUnavailable',
  scope_selected_source_unavailable:
    'research.errors.selectionSourceUnavailable',
  mind_map_version_unavailable: 'research.errors.selectionVersionUnavailable',
  source_access_restricted: 'research.errors.sourceAccessRestricted',
  source_ref_mismatch: 'research.errors.sourceRefMismatch',
  session_store_unavailable: 'research.errors.sessionStoreUnavailable',

  // ── Issue #1017（D1-H）：Compare 声明范围/回访稳定码 ──
  // 4 个接受前拒绝码（host §2.2/§2.11；`single`/空/超限/同文档多版本）由
  // 提交路径到达用户面，必须给主文案而不是 generic 兜底（服务端 422 不得
  // 静默合并/丢弃）；2 个 report 410 码由回访视图映射为受限占位。
  compare_scope_mode_unsupported: 'research.errors.compareScopeModeUnsupported',
  compare_scope_empty: 'research.errors.compareScopeEmpty',
  compare_scope_exceeds_limit: 'research.errors.compareScopeExceedsLimit',
  compare_duplicate_document_versions: 'research.errors.compareDuplicateDocumentVersions',
  compare_report_sources_revoked: 'research.errors.compareReportSourcesRevoked',
  compare_report_sources_unverifiable: 'research.errors.compareReportSourcesUnverifiable',
}

/**
 * G5-B/C 权限/冻结/consent 漂移稳定码（共享表，chat 与写作错误归一化共用）。
 *
 * envelope 前提：这些码只来自服务端 HTTP `detail` 为**非数组对象**且
 * `detail.code` 为非空字符串的稳定错误体；FastAPI 422 校验 detail 数组、
 * 纯字符串 detail（如旧 409 会话占用）不是稳定码，调用方不得臆造。
 * c05-v1 走 `classifyC05Error`（未注册对象码也会保留 code 并 stop_and_confirm）；
 * v1 的 409 与其余 HTTP 错误经本表判定是否原样透传。
 */
export const G5_STABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'conflict',
  'note_access_restricted',
  'note_revision_conflict',
  'note_snapshot_unavailable',
  'note_dependency_unavailable',
  'consent_scheme_upgrade_required',
  'revision_changed',
  'writing_segment_not_sent',
  'source_access_restricted',
  'source_unavailable',
  'selection_version_unavailable',
  'selection_source_unavailable',
  'selection_source_restricted',
  'scope_selected_version_unavailable',
  'scope_selected_source_unavailable',
  'mind_map_version_unavailable',
  'consent_required',
  'consent_revoked',
  'consent_scope_changed',
  'policy_denied',
  'session_context_changed',
  'session_store_unavailable',
  'outcome_unknown',
  'content_restricted',
  'scope_denied',
  'forbidden',
  'writing_access_revoked',
  'consent_expired',
  'egress_category_not_authorized',
  'task_scope_not_authorized',
  'data_egress_disabled',
  'model_disabled',
])

export function isG5StableErrorCode(code: unknown): code is string {
  return typeof code === 'string' && G5_STABLE_ERROR_CODES.has(code)
}

/** 未知/内部码统一兜底（raw 只作次级诊断，不作主消息——AC8）。 */
export const RESEARCH_GENERIC_ERROR_KEY = 'research.errors.generic'

/** 码 → 用户文案 key；未收录一律 generic。 */
export function userErrorMessageKey(code: string | null | undefined): string {
  if (!code) return RESEARCH_GENERIC_ERROR_KEY
  return RESEARCH_ERROR_USER_COPY[code] ?? RESEARCH_GENERIC_ERROR_KEY
}

/**
 * 从任意错误对象提取稳定码（HTTP detail.code），带 shape 守卫：
 * FastAPI 校验错误 detail 为数组、网络错误无 response、detail 可能为
 * 字符串——三者一律返回 null（走 generic），不抛错、不误读（评审 R6-4）。
 */
export function extractResearchErrorCode(err: unknown): string | null {
  if (err === null || typeof err !== 'object') return null
  const maybe = err as { response?: { data?: { detail?: unknown } } }
  const detail = maybe.response?.data?.detail
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) {
    return null
  }
  const code = (detail as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : null
}
