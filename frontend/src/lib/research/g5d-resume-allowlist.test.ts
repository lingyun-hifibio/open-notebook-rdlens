import { describe, expect, it } from "vitest";

import {
  G5_CONSENT_CODES,
  G5_SOURCE_ACCESS_CODES,
  G5_VERSION_CODES,
  G5_WRITING_ASYNC_FAILURE_CODES,
  g5dWritingResumeSyncAllowlist,
  g5dWritingResumeSyncStatusAllowed,
  isG5dB5RetryableEnvironmentFailure,
} from "./g5d-resume-allowlist";

describe("g5dWritingResumeSyncAllowlist (I-1 按模式/冻结对象拆分)", () => {
  it("note_version 仅允许 note_revision_conflict 稳定码（HTTP 409 另测）", () => {
    const allowed = g5dWritingResumeSyncAllowlist(
      "freeze_version",
      "note_version",
    );
    expect(allowed).toEqual(["note_revision_conflict"]);
    expect(allowed).toContain("note_revision_conflict");
  });

  it("note_version 负例：拒绝 503 可重试码、异步失败码、泛化 conflict 与其他模式码", () => {
    const allowed = g5dWritingResumeSyncAllowlist(
      "freeze_version",
      "note_version",
    );
    for (const code of [
      "note_snapshot_unavailable",
      "note_dependency_unavailable",
      "revision_changed",
      "writing_segment_not_sent",
      "conflict",
      "source_access_restricted",
      "consent_required",
      "note_access_restricted",
      "writing_access_revoked",
    ]) {
      expect(allowed, `${code} 不得被 note_version 同步拒绝接受`).not.toContain(
        code,
      );
    }
  });

  it("source_version 保留版本码集合，拒绝 note/consent 码", () => {
    const allowed = g5dWritingResumeSyncAllowlist(
      "freeze_version",
      "source_version",
    );
    expect(allowed).toEqual(G5_VERSION_CODES);
    for (const code of [
      "selection_version_unavailable",
      "scope_selected_version_unavailable",
      "session_context_changed",
      "writing_context_changed",
    ]) {
      expect(allowed).toContain(code);
    }
    expect(allowed).not.toContain("note_revision_conflict");
    expect(allowed).not.toContain("consent_required");
    expect(allowed).not.toContain("source_access_restricted");
    expect(allowed).not.toContain("selection_source_restricted");
    expect(allowed).not.toContain("selection_source_unavailable");
    expect(allowed).not.toContain("content_restricted");
    expect(allowed).not.toContain("source_unavailable");
  });

  it("revoke_source 只接受 source access 码；invalidate_consent 只接受 consent 码", () => {
    const sourceAllowed = g5dWritingResumeSyncAllowlist(
      "revoke_source",
      "note_version",
    );
    expect(sourceAllowed).toEqual(G5_SOURCE_ACCESS_CODES);
    for (const code of [
      "source_access_restricted",
      "selection_source_restricted",
      "note_access_restricted",
      "writing_access_revoked",
    ]) {
      expect(sourceAllowed).toContain(code);
    }
    expect(sourceAllowed).not.toContain("consent_required");
    expect(sourceAllowed).not.toContain("note_revision_conflict");
    expect(sourceAllowed).not.toContain("scope_denied");
    expect(sourceAllowed).not.toContain("forbidden");
    expect(sourceAllowed).not.toContain("source_unavailable");
    expect(sourceAllowed).not.toContain("scope_selected_source_unavailable");
    expect(sourceAllowed).not.toContain("content_restricted");

    const consentAllowed = g5dWritingResumeSyncAllowlist(
      "invalidate_consent",
      "note_version",
    );
    expect(consentAllowed).toEqual(G5_CONSENT_CODES);
    for (const code of [
      "consent_required",
      "consent_revoked",
      "consent_scope_changed",
      "consent_expired",
      "consent_scheme_upgrade_required",
    ]) {
      expect(consentAllowed).toContain(code);
    }
    expect(consentAllowed).not.toContain("source_access_restricted");
    expect(consentAllowed).not.toContain("note_revision_conflict");
    for (const code of [
      "policy_denied",
      "data_egress_disabled",
      "egress_category_not_authorized",
      "task_scope_not_authorized",
      "model_disabled",
    ]) {
      expect(consentAllowed).not.toContain(code);
    }
  });

  it("model_execution_revision 同步 allowlist 为空（必须走异步 202 分支）", () => {
    expect(
      g5dWritingResumeSyncAllowlist(
        "freeze_version",
        "model_execution_revision",
      ),
    ).toEqual([]);
  });

  it("未知模式/冻结对象 fail-closed 为空集合", () => {
    expect(g5dWritingResumeSyncAllowlist("unknown", "note_version")).toEqual(
      [],
    );
    expect(g5dWritingResumeSyncAllowlist("freeze_version", "unknown")).toEqual(
      [],
    );
  });

  it("异步失败码只包含 worker 发送前稳定码", () => {
    expect(G5_WRITING_ASYNC_FAILURE_CODES).toEqual([
      "writing_segment_not_sent",
      "revision_changed",
    ]);
    expect(G5_WRITING_ASYNC_FAILURE_CODES).not.toContain(
      "note_revision_conflict",
    );
    expect(G5_WRITING_ASYNC_FAILURE_CODES).not.toContain("conflict");
  });
});

describe("isG5dB5RetryableEnvironmentFailure (503 不计为漂移拒绝)", () => {
  it("5xx 或可重试 note 存储/依赖码视为环境故障", () => {
    expect(
      isG5dB5RetryableEnvironmentFailure(503, "note_snapshot_unavailable"),
    ).toBe(true);
    expect(
      isG5dB5RetryableEnvironmentFailure(503, "note_dependency_unavailable"),
    ).toBe(true);
    expect(isG5dB5RetryableEnvironmentFailure(500, null)).toBe(true);
    expect(
      isG5dB5RetryableEnvironmentFailure(409, "note_snapshot_unavailable"),
    ).toBe(true);
    expect(
      isG5dB5RetryableEnvironmentFailure(502, "note_revision_conflict"),
    ).toBe(true);
  });

  it("4xx 永久拒绝码不视为可重试环境故障", () => {
    expect(
      isG5dB5RetryableEnvironmentFailure(409, "note_revision_conflict"),
    ).toBe(false);
    expect(
      isG5dB5RetryableEnvironmentFailure(403, "note_access_restricted"),
    ).toBe(false);
    expect(
      isG5dB5RetryableEnvironmentFailure(
        403,
        "consent_scheme_upgrade_required",
      ),
    ).toBe(false);
    expect(isG5dB5RetryableEnvironmentFailure(400, null)).toBe(false);
  });
});

describe("g5dWritingResumeSyncStatusAllowed (round-5 状态语义)", () => {
  it("note_version 同步拒绝必须精确为 409；400/403/404/422 及 5xx 全部失败", () => {
    expect(
      g5dWritingResumeSyncStatusAllowed(409, "freeze_version", "note_version"),
    ).toBe(true);
    for (const status of [400, 401, 403, 404, 422, 500, 503]) {
      expect(
        g5dWritingResumeSyncStatusAllowed(
          status,
          "freeze_version",
          "note_version",
        ),
        `note_version 状态 ${status} 不得通过`,
      ).toBe(false);
    }
  });

  it("其他模式只接受 403/409；404/400 等客户端错误失败，model_execution_revision 一律失败", () => {
    expect(
      g5dWritingResumeSyncStatusAllowed(403, "revoke_source", "source_version"),
    ).toBe(true);
    expect(
      g5dWritingResumeSyncStatusAllowed(409, "revoke_source", "source_version"),
    ).toBe(true);
    expect(
      g5dWritingResumeSyncStatusAllowed(
        403,
        "invalidate_consent",
        "source_version",
      ),
    ).toBe(true);
    expect(
      g5dWritingResumeSyncStatusAllowed(
        409,
        "invalidate_consent",
        "source_version",
      ),
    ).toBe(true);
    expect(
      g5dWritingResumeSyncStatusAllowed(
        409,
        "freeze_version",
        "source_version",
      ),
    ).toBe(true);
    expect(
      g5dWritingResumeSyncStatusAllowed(
        403,
        "freeze_version",
        "source_version",
      ),
    ).toBe(true);
    for (const status of [400, 404, 422, 500, 503]) {
      expect(
        g5dWritingResumeSyncStatusAllowed(
          status,
          "revoke_source",
          "source_version",
        ),
        `revoke_source 状态 ${status} 不得通过`,
      ).toBe(false);
    }
    expect(
      g5dWritingResumeSyncStatusAllowed(
        409,
        "freeze_version",
        "model_execution_revision",
      ),
    ).toBe(false);
    expect(
      g5dWritingResumeSyncStatusAllowed(409, "unknown", "note_version"),
    ).toBe(false);
  });
});
