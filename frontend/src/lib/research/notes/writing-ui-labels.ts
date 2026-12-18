/**
 * Issue #1048 PR7（D2-B4）：写作 UI 的稳定机器码 → i18n key 映射。
 *
 * 只做「码 → key」的纯映射（不依赖 React）；未知码一律落到通用文案，绝不把
 * 原始错误正文/堆栈/服务端 message 显示给用户，也不臆造“已完整保留”之类
 * 结论。所有 key 必须以**字面量**出现在源码中（仓内 Unused Key Detection）。
 */

import type {
  WritingComposeErrorCode,
  WritingComposeErrorStage,
} from './use-writing-compose'
import type {
  WritingErrorCode,
  WritingHistoryExcludedReason,
  WritingHistoryMode,
} from './writing-types'

/** 编排错误 → 文案 key（阶段前缀只影响标题，不拼动态 key）。 */
const COMPOSE_ERROR_LABEL_KEYS: Record<WritingComposeErrorCode, string> = {
  note_required: 'research.notes.writing.composeErrors.noteRequired',
  selection_invalid: 'research.notes.writing.composeErrors.selectionInvalid',
  owner_unknown: 'research.notes.writing.composeErrors.ownerUnknown',
  model_missing: 'research.notes.writing.composeErrors.modelMissing',
  query_required: 'research.notes.writing.composeErrors.queryRequired',
  query_too_large: 'research.notes.writing.composeErrors.queryTooLarge',
  session_required: 'research.notes.writing.composeErrors.sessionRequired',
  session_create_failed: 'research.notes.writing.composeErrors.sessionCreateFailed',
  session_unauthorized: 'research.notes.writing.composeErrors.sessionUnauthorized',
  composer_not_ready: 'research.notes.writing.composeErrors.composerNotReady',
  composer_conflict: 'research.notes.writing.composeErrors.composerConflict',
  composer_blocked: 'research.notes.writing.composeErrors.composerBlocked',
  composer_failed: 'research.notes.writing.composeErrors.composerFailed',
  invalid_request: 'research.notes.writing.composeErrors.invalidRequest',
  unknown: 'research.notes.writing.composeErrors.unknown',
}

export function composeErrorLabelKey(code: WritingComposeErrorCode | null | undefined): string {
  if (typeof code === 'string' && code in COMPOSE_ERROR_LABEL_KEYS) {
    return COMPOSE_ERROR_LABEL_KEYS[code as WritingComposeErrorCode]
  }
  return 'research.notes.writing.composeErrors.unknown'
}

/** 阶段 → 标题类文案（当前阶段提示，不改变判定）。 */
export function composeStageLabelKey(
  stage: WritingComposeErrorStage | null | undefined,
): string {
  if (stage === 'session') return 'research.notes.writing.stage.session'
  if (stage === 'composer') return 'research.notes.writing.stage.composer'
  if (stage === 'submit') return 'research.notes.writing.stage.submit'
  if (stage === 'validation') return 'research.notes.writing.stage.validation'
  return 'research.notes.writing.stage.submit'
}

/** 契约 §8 写作相关稳定码 → 文案 key。 */
const API_ERROR_LABEL_KEYS: Record<WritingErrorCode, string> = {
  writing_not_available: 'research.notes.writing.errors.writingNotAvailable',
  writing_context_changed: 'research.notes.writing.errors.contextChanged',
  writing_input_unavailable: 'research.notes.writing.errors.inputUnavailable',
  context_limit_exceeded: 'research.notes.writing.errors.contextLimitExceeded',
  submission_intent_conflict: 'research.notes.writing.errors.intentConflict',
  session_contract_unsupported: 'research.notes.writing.errors.sessionContractUnsupported',
  session_busy: 'research.notes.writing.errors.sessionBusy',
  invalid_request: 'research.notes.writing.errors.invalidRequest',
  conflict: 'research.notes.writing.errors.conflict',
  access_denied: 'research.notes.writing.errors.accessDenied',
  session_not_found: 'research.notes.writing.errors.sessionNotFound',
  chat_owner_required: 'research.notes.writing.errors.ownerRequired',
  generation_failed: 'research.notes.writing.errors.generationFailed',
  // #1501 P12：分段写作新增 HTTP 稳定码。
  writing_segmented_unavailable: 'research.notes.writing.errors.segmentedUnavailable',
  writing_submission_conflict: 'research.notes.writing.errors.submissionConflict',
  writing_resume_job_not_failed: 'research.notes.writing.errors.resumeJobNotFailed',
  writing_candidate_not_ready: 'research.notes.writing.errors.candidateNotReady',
  writing_candidate_unavailable: 'research.notes.writing.errors.candidateUnavailable',
  writing_candidate_target_mismatch: 'research.notes.writing.errors.candidateTargetMismatch',
  writing_candidate_too_large: 'research.notes.writing.errors.candidateTooLarge',
  consent_required: 'research.errors.consentRequired',
  consent_revoked: 'research.errors.consentRevoked',
  consent_scope_changed: 'research.errors.consentScopeChanged',
  policy_denied: 'research.errors.policyDenied',
  source_access_restricted: 'research.errors.sourceAccessRestricted',
  note_access_restricted: 'research.errors.noteAccessRestricted',
  note_revision_conflict: 'research.errors.noteRevisionConflict',
  note_snapshot_unavailable: 'research.errors.noteSnapshotUnavailable',
  note_dependency_unavailable: 'research.errors.noteDependencyUnavailable',
  consent_scheme_upgrade_required: 'research.errors.consentSchemeUpgradeRequired',
  revision_changed: 'research.errors.revisionChanged',
  writing_segment_not_sent: 'research.notes.writing.errors.writingSegmentNotSent',
  content_restricted: 'research.errors.sourceAccessRestricted',
  scope_denied: 'research.errors.policyDenied',
  forbidden: 'research.errors.policyDenied',
  writing_access_revoked: 'research.notes.writing.errors.accessDenied',
  consent_expired: 'research.errors.consentRequired',
  selection_version_unavailable: 'research.errors.selectionVersionUnavailable',
  selection_source_unavailable: 'research.errors.selectionSourceUnavailable',
  scope_selected_version_unavailable: 'research.errors.selectionVersionUnavailable',
  scope_selected_source_unavailable: 'research.errors.selectionSourceUnavailable',
  mind_map_version_unavailable: 'research.errors.selectionVersionUnavailable',
  selection_source_restricted: 'research.errors.sourceAccessRestricted',
  data_egress_disabled: 'research.errors.egressDisabled',
  model_disabled: 'research.errors.modelUnavailable',
  egress_category_not_authorized: 'research.errors.policyDenied',
  task_scope_not_authorized: 'research.errors.policyDenied',
  invalid_response: 'research.notes.writing.errors.invalidResponse',
  network_error: 'research.notes.writing.errors.networkError',
  unknown_error: 'research.notes.writing.errors.unknown',
}

export function writingApiErrorLabelKey(
  code: WritingErrorCode | string | null | undefined,
): string {
  if (typeof code === 'string' && code in API_ERROR_LABEL_KEYS) {
    return API_ERROR_LABEL_KEYS[code as WritingErrorCode]
  }
  return 'research.notes.writing.errors.unknown'
}

/** 历史未采用原因 → 文案 key（契约 §6.5 三个稳定码）。 */
const HISTORY_EXCLUDED_LABEL_KEYS: Record<WritingHistoryExcludedReason, string> = {
  history_scope_excluded: 'research.notes.writing.context.history.excludedScope',
  history_budget_excluded: 'research.notes.writing.context.history.excludedBudget',
  history_authority_excluded: 'research.notes.writing.context.history.excludedAuthority',
}

export function historyExcludedLabelKey(
  reason: WritingHistoryExcludedReason | string | null | undefined,
): string {
  if (typeof reason === 'string' && reason in HISTORY_EXCLUDED_LABEL_KEYS) {
    return HISTORY_EXCLUDED_LABEL_KEYS[reason as WritingHistoryExcludedReason]
  }
  return 'research.notes.writing.context.history.excludedScope'
}

/** history_mode → 文案 key。 */
export function historyModeLabelKey(mode: WritingHistoryMode): string {
  return mode === 'current'
    ? 'research.notes.writing.context.history.current'
    : 'research.notes.writing.context.history.none'
}
