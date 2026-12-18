/**
 * G5-D 漂移稳定错误码 allowlist（纯函数，供真实浏览器 E2E 与单测共用）。
 *
 * 规格复审 3 I-1：B5 同步拒绝不允许把所有模式的稳定码合并成一个并集，也不允许
 * 可重试 503（`note_snapshot_unavailable` / `note_dependency_unavailable`）或
 * worker 异步发送前失败码（`revision_changed` / `writing_segment_not_sent`）
 * 冒充「冻结版本失效」的同步拒绝。这里按模式/冻结对象拆开，并由 call site
 * 对 5xx/可重试故障显式失败。
 */

export type G5dResumeMode =
  "revoke_source" | "freeze_version" | "invalidate_consent";

export type G5dFreezeKind =
  "source_version" | "note_version" | "model_execution_revision";

export const G5_SOURCE_ACCESS_CODES = [
  "source_access_restricted",
  "source_unavailable",
  "selection_source_restricted",
  "scope_selected_source_unavailable",
  "content_restricted",
  "scope_denied",
  "forbidden",
  "note_access_restricted",
  "writing_access_revoked",
] as const;

export const G5_VERSION_CODES = [
  "selection_version_unavailable",
  "scope_selected_version_unavailable",
  "mind_map_version_unavailable",
  "source_access_restricted",
  "source_unavailable",
  "content_restricted",
] as const;

export const G5_CONSENT_CODES = [
  "consent_required",
  "consent_revoked",
  "consent_scope_changed",
  "consent_expired",
  "consent_scheme_upgrade_required",
  "policy_denied",
  "data_egress_disabled",
  "egress_category_not_authorized",
  "task_scope_not_authorized",
  "model_disabled",
] as const;

/** B5 异步（202 新 job 后发送前失败）允许的 worker 稳定失败码。 */
export const G5_WRITING_ASYNC_FAILURE_CODES = [
  "writing_segment_not_sent",
  "revision_changed",
] as const;

/**
 * G5-C fix7（b8537fc3）：503 是可重试的存储/依赖故障，不收敛既有 Generation/Job。
 * 这些码只允许作为环境故障显式失败，不能计为漂移稳定拒绝。
 */
export const G5_WRITING_RETRYABLE_FAILURE_CODES = [
  "note_snapshot_unavailable",
  "note_dependency_unavailable",
] as const;

const NOTE_VERSION_SYNC_CODES = ["note_revision_conflict"] as const;

/**
 * B5 同步拒绝（HTTP 4xx）允许的稳定码，按漂移模式/冻结对象拆分：
 * - revoke_source → source access 码集合；
 * - freeze_version + source_version → version 码集合；
 * - freeze_version + note_version → 仅 409 `note_revision_conflict`；
 * - invalidate_consent → consent 码集合；
 * - freeze_version + model_execution_revision 走异步 202 分支，同步 4xx 不允许
 *   （返回空集合，任何同步拒绝都会失败）；
 * - 未知模式/冻结对象返回空集合（fail-closed）。
 */
export function g5dWritingResumeSyncAllowlist(
  mode: string,
  freezeKind: string,
): readonly string[] {
  if (mode === "revoke_source") return G5_SOURCE_ACCESS_CODES;
  if (mode === "invalidate_consent") return G5_CONSENT_CODES;
  if (mode === "freeze_version") {
    if (freezeKind === "source_version") return G5_VERSION_CODES;
    if (freezeKind === "note_version") return NOTE_VERSION_SYNC_CODES;
    return [];
  }
  return [];
}

/**
 * B5 同步拒绝分支的 5xx/可重试故障判定；命中时 E2E 必须显式失败（环境故障），
 * 不得记作漂移稳定拒绝通过。
 */
export function isG5dB5RetryableEnvironmentFailure(
  status: number,
  code: string | null | undefined,
): boolean {
  if (status >= 500) return true;
  return (
    typeof code === "string" &&
    (G5_WRITING_RETRYABLE_FAILURE_CODES as readonly string[]).includes(code)
  );
}

/**
 * B5 同步拒绝分支的 HTTP 状态判定（round-5）：
 * - `freeze_version` + `note_version` 的契约状态是 409（`note_revision_conflict`）；
 *   403/400/404/422 等同样必须失败，不能只判断 `< 500`。
 * - 其余模式按公共码映射只接受 403（forbidden）或 409（conflict）；
 * - 无同步 allowlist 的组合（如 model_execution_revision）一律 false。
 */
export function g5dWritingResumeSyncStatusAllowed(
  status: number,
  mode: string,
  freezeKind: string,
): boolean {
  if (!Number.isInteger(status)) return false;
  if (mode === "freeze_version" && freezeKind === "note_version")
    return status === 409;
  if (g5dWritingResumeSyncAllowlist(mode, freezeKind).length === 0)
    return false;
  return status === 403 || status === 409;
}
