import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type FrameLocator,
  type Locator,
  type Page,
  type Response,
  type TestInfo,
} from "@playwright/test";

import {
  G5dLifecycle,
  G5dRecorder,
  apiCall,
  apiUrl,
  assertNoZeroUsageLabel,
  captureDomEvidence,
  closeRightPaneIfOpen,
  expectApiStatus,
  extractErrorCode,
  fetchAudit,
  fillCoverageAndSend,
  loadG5dEnv,
  loadRestrictedSseFixture,
  newTargetConversation,
  openG5dHost,
  openLegacyResearchChat,
  parseSseFrames,
  projectApiPath,
  requireG5dValue,
  scanUsageNumbers,
  selectCoverageScope,
  selectLegacySourceScope,
  selectModelAndConsent,
  selectSourceScope,
  writeG5dEvidenceJson,
  type AuditEvent,
  type HostSession,
  type HttpRecord,
  type UsageScan,
} from "./g5d-harness";
import {
  auditUsageScan,
  auditEventJobId as eventJobId,
  auditEventKey as eventKey,
  newAuditEvents as newEvents,
  parseAuditCreatedAtMs,
  partitionB5AuditEvents,
  waitForStableAuditEvents,
} from "../../src/lib/research/g5d-audit";
import {
  G5_CONSENT_CODES,
  G5_SOURCE_ACCESS_CODES,
  G5_VERSION_CODES,
  G5_WRITING_ASYNC_FAILURE_CODES,
  g5dWritingResumeSyncAllowlist,
  g5dWritingResumeSyncStatusAllowed,
  isG5dB5RetryableEnvironmentFailure,
} from "../../src/lib/research/g5d-resume-allowlist";

/**
 * G5-D B1–B5 真实浏览器 E2E：
 * 真实前端（Next dev，经宿主 iframe 嵌入）+ 真实后端 + 真实 DB/auth + 真实变更控制面。
 *
 * 不 mock 任何 `/v1/research/**`；唯一路由是 harness 的宿主页 `/__e2e_host`。
 * 需要真实运行门禁（代码合并 + owner 口径 + preflight）就绪后显式设置
 * `RD_E2E_G5D_ENABLED=1`；默认整文件 skip。
 *
 * B1 提交前撤权/consent 漂移 → 稳定错误 / 无任务 / 无 usage
 * B2 运行中取消（或第二上下文撤权）→ 任务历史/详情/审计/用量正确
 * B3 已发送失败 → outcome_unknown 确认、确定性 failed 无重试、unknown usage、审计 external_failed/external_outcome_unknown
 * B4 受限 detail/SSE/lookup 无真实 usage；UI 不显示 `0 in / 0 out`
 * B5 撤权/冻结版本/consent 变化后 resume → 拒绝/零发送
 */

const env = loadG5dEnv();
test.skip(
  !env.enabled,
  "G5-D 真实浏览器 E2E 未启用（合并 + owner 口径 + preflight 后设置 RD_E2E_G5D_ENABLED=1 并准备真实 fixture）",
);

const SESSION_HEADERS = {
  "X-Research-Session-Contract": "research-session-v1",
  "X-Research-Context-Execution": "context-execution-v1",
};
const CONTEXT_HEADERS = {
  "X-Research-Context-Execution": "context-execution-v1",
};
const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "expired",
]);
const STABLE_ERROR_CODE_RE = /^[a-z][a-z0-9_]{2,}$/;
const FORBIDDEN_RESTRICTED_KEYS = new Set(["context_assembly"]);
/**
 * G5-C 绑定会话撤权后的受限正文占位（detail.py `BOUND_SESSION_UNAVAILABLE_CONTENT`）。
 * 非绑定受限会话保持 `content=null`；绑定受限会话只在 `available=false` 时返回该占位。
 */
const BOUND_RESTRICTED_UNAVAILABLE_CONTENT = "内容因资料权限变化不可用";
/** RDLens `_restricted_context_report` 投影白名单（10 键，estimator_version=null）。 */
const RESTRICTED_REPORT_KEYS = new Set([
  "version",
  "status",
  "measurement_scope",
  "history",
  "evidence",
  "input_budget",
  "serialized_input_tokens",
  "estimator_version",
  "reason_codes",
  "required_context_missing",
]);
/** `_restricted_usage` 零哨兵只允许这 3 个键，且逐项为整数 0。 */
const RESTRICTED_USAGE_KEYS = new Set([
  "input_tokens",
  "output_tokens",
  "thinking_tokens",
]);
/** B4 受限消息零哨兵字段（与 detail/lookup usage 同投影）。 */
const RESTRICTED_COVERAGE_KEYS = new Set([
  "selected_full",
  "relevant_extra",
  "trimmed",
  "missing",
  "token_estimate",
  "input_budget",
]);
/** `_verification_projection` 仅保留 3 键。 */
const RESTRICTED_VERIFICATION_KEYS = new Set([
  "schema_version",
  "status",
  "executor",
]);
/** G5-B/C 稳定错误码允许集（按漂移模式，避免任意内部错误被误判通过）。 */
const G5_DRIFT_CODES_BY_MODE: Record<string, readonly string[]> = {
  revoke_source: G5_SOURCE_ACCESS_CODES,
  freeze_version: G5_VERSION_CODES,
  invalidate_consent: G5_CONSENT_CODES,
};

type Recorder = G5dRecorder;

interface Ctx {
  readonly recorder: Recorder;
  readonly lifecycle: G5dLifecycle;
  readonly host: HostSession;
  readonly request: APIRequestContext;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function sleep(page: Page, ms: number): Promise<void> {
  return page.waitForTimeout(ms);
}

function extractArray(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];
  for (const key of [
    "jobs",
    "items",
    "results",
    "data",
    "sessions",
    "messages",
    "events",
  ]) {
    if (Array.isArray(payload[key])) return payload[key] as unknown[];
  }
  if (isRecord(payload.page)) return extractArray(payload.page);
  return [];
}

function jobIdOf(job: unknown): string | null {
  if (!isRecord(job)) return null;
  const direct =
    trimmedString(job.job_id) ??
    trimmedString(job.id) ??
    trimmedString(job.jobId);
  if (direct !== null) return direct;
  if (isRecord(job.job)) return jobIdOf(job.job);
  return null;
}

function jobIdentity(job: unknown): string {
  return jobIdOf(job) ?? JSON.stringify(job);
}

function unwrapJob(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  if (isRecord(payload.job)) return payload.job;
  return payload;
}

function deepFindStrings(
  payload: unknown,
  keys: Set<string>,
  out: string[] = [],
): string[] {
  if (Array.isArray(payload)) {
    for (const item of payload) deepFindStrings(item, keys, out);
    return out;
  }
  if (!isRecord(payload)) return out;
  for (const [key, value] of Object.entries(payload)) {
    if (keys.has(key) && typeof value === "string" && value.length > 0)
      out.push(value);
    else deepFindStrings(value, keys, out);
  }
  return out;
}

function deepFindFirst(payload: unknown, keys: Set<string>): string | null {
  return deepFindStrings(payload, keys)[0] ?? null;
}

function collectKeyPaths(
  payload: unknown,
  predicate: (key: string) => boolean,
  path = "$",
  out: string[] = [],
): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, index) =>
      collectKeyPaths(item, predicate, `${path}[${index}]`, out),
    );
    return out;
  }
  if (!isRecord(payload)) return out;
  for (const [key, value] of Object.entries(payload)) {
    const innerPath = `${path}.${key}`;
    if (predicate(key)) out.push(innerPath);
    collectKeyPaths(value, predicate, innerPath, out);
  }
  return out;
}

/**
 * B5 基线审计稳定化：连续快照身份一致后返回；超时抛错（fail-closed），
 * 不允许把不稳定/读取超时的快照当作「零新增」通过证据。返回最后一次
 * 采样的完整快照，包含本轮服务端 HTTP Date 时间锚点（可能为 null）。
 */
interface StableAuditSnapshot {
  readonly events: AuditEvent[];
  readonly serverDateMs: number | null;
}

async function waitForStableAudit(
  ctx: Ctx,
  token: string,
  label: string,
  page: Page,
  timeoutMs = 45_000,
): Promise<StableAuditSnapshot> {
  let latestServerDateMs: number | null = null;
  const events = await waitForStableAuditEvents<AuditEvent>({
    timeoutMs,
    capture: async () => {
      const snapshot = await fetchBaselineAudit(ctx, token, label);
      latestServerDateMs = snapshot.serverDateMs;
      return snapshot.events;
    },
    sleep: (ms) => sleep(page, ms),
    onTimeout: ({ events, samples }) => {
      ctx.recorder.mark("audit-stability-timeout", {
        label,
        eventCount: events.length,
        samples,
        timeoutMs,
      });
    },
  });
  return { events, serverDateMs: latestServerDateMs };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function responseIsJson(response: Response): boolean {
  return (response.headers()["content-type"] ?? "")
    .toLowerCase()
    .includes("json");
}

async function responseJson(response: Response | null): Promise<unknown> {
  if (response === null || !responseIsJson(response)) return null;
  return response.json().catch(() => null);
}

function responseErrorCodeFromJson(body: unknown): string | null {
  return extractErrorCode(body);
}

function briefResponse(response: Response, recorder: Recorder): string {
  const entry = [...recorder.records]
    .reverse()
    .find(
      (record) =>
        record.phase === "response" &&
        record.method === response.request().method() &&
        record.path === new URL(response.url()).pathname,
    );
  return `HTTP ${response.status()} ${entry?.responseBody === undefined ? "" : JSON.stringify(entry.responseBody).slice(0, 600)}`;
}

async function withG5d(
  page: Page,
  request: APIRequestContext,
  testInfo: TestInfo,
  slug: string,
  fn: (ctx: Ctx) => Promise<void>,
  options: { legacy?: boolean } = {},
): Promise<void> {
  const recorder = new G5dRecorder(env, page);
  const lifecycle = new G5dLifecycle(env, recorder, request);
  let snapshot: unknown = null;
  let snapshotTaken = false;
  const failures: unknown[] = [];
  try {
    // 快照必须在宿主 bootstrap / 任何权限或会话变更之前捕获。
    snapshot = await lifecycle.snapshot();
    snapshotTaken = true;
    try {
      const host = await openG5dHost(page, request, env, recorder, {
        legacy: options.legacy === true,
      });
      await fn({ recorder, lifecycle, host, request });
    } catch (error) {
      failures.push(error);
    } finally {
      if (snapshotTaken) {
        try {
          await lifecycle.restore(snapshot);
          recorder.mark("lifecycle-restored");
        } catch (error) {
          recorder.mark("lifecycle-restore-failed", { error: String(error) });
          failures.push(
            new Error(`lifecycle restore failed: ${String(error)}`, {
              cause: error,
            }),
          );
        }
      }
    }
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) {
    // 失败路径同样落盘截图/DOM，避免只有 HTTP/console 而无可见错误证据。
    try {
      await captureDomEvidence(
        page,
        recorder,
        testInfo,
        slug,
        page.frameLocator("#research-frame"),
      );
    } catch (error) {
      recorder.mark("failure-dom-capture-failed", { error: String(error) });
    }
  }
  const combinedFailure = (errors: unknown[]): unknown => {
    if (errors.length === 0) return null;
    if (errors.length === 1) return errors[0];
    const messages = errors.map((error) =>
      error instanceof Error ? error.message : String(error),
    );
    const combined = new Error(
      `G5-D ${slug} 多重失败: ${messages.join(" | ")}`,
    ) as Error & { errors?: unknown[] };
    combined.errors = errors;
    return combined;
  };
  const failureAfterBody = combinedFailure(failures);
  try {
    await recorder.flush(
      testInfo,
      slug,
      failureAfterBody === null
        ? { status: "passed" }
        : { status: "failed", error: failureAfterBody },
    );
  } catch (error) {
    recorder.mark("evidence-flush-failed", { error: String(error) });
    failures.push(
      new Error(`evidence flush failed: ${String(error)}`, { cause: error }),
    );
  }
  const finalFailure = combinedFailure(failures);
  if (finalFailure !== null) throw finalFailure;
}

async function getJobs(ctx: Ctx, token: string): Promise<unknown[]> {
  const result = await apiCall(
    ctx.recorder,
    ctx.request,
    token,
    "/jobs?limit=100",
  );
  expectApiStatus(result, 200, "GET /jobs");
  return extractArray(result.json);
}

// ctx does not carry the APIRequestContext; apiCall needs it. The recorder has no
// reference to it either, so a tiny module-scoped carrier is populated by withG5d.
// (Avoids threading request through every B-step helper.)
async function fetchJob(
  ctx: Ctx,
  token: string,
  jobId: string,
): Promise<{ status: number; job: Record<string, unknown>; raw: unknown }> {
  const result = await apiCall(
    ctx.recorder,
    ctx.request,
    token,
    `/jobs/${encodeURIComponent(jobId)}`,
    {
      extraHeaders: CONTEXT_HEADERS,
    },
  );
  expectApiStatus(result, 200, `GET /jobs/${jobId}`);
  const job = unwrapJob(result.json);
  expect(job, `GET /jobs/${jobId} 响应不是对象`).not.toBeNull();
  return {
    status: result.status,
    job: job as Record<string, unknown>,
    raw: result.json,
  };
}

function walkRecords(
  value: unknown,
  visit: (record: Record<string, unknown>) => void,
): void {
  if (Array.isArray(value)) {
    for (const item of value) walkRecords(item, visit);
    return;
  }
  if (!isRecord(value)) return;
  visit(value);
  for (const child of Object.values(value)) walkRecords(child, visit);
}

function collectValuesByKey(
  payload: unknown,
  target: string,
  out: unknown[] = [],
): unknown[] {
  walkRecords(payload, (record) => {
    if (target in record) out.push(record[target]);
  });
  return out;
}

function collectNonNullKeyPaths(
  payload: unknown,
  predicate: (key: string, value: unknown) => boolean,
  path = "$",
  out: string[] = [],
): string[] {
  if (Array.isArray(payload)) {
    payload.forEach((item, index) =>
      collectNonNullKeyPaths(item, predicate, `${path}[${index}]`, out),
    );
    return out;
  }
  if (!isRecord(payload)) return out;
  for (const [key, value] of Object.entries(payload)) {
    const innerPath = `${path}.${key}`;
    if (predicate(key, value)) out.push(innerPath);
    collectNonNullKeyPaths(value, predicate, innerPath, out);
  }
  return out;
}

function assertRestrictedUsage(usage: unknown, label: string): void {
  expect(isRecord(usage), `${label}: restricted usage 必须为对象`).toBe(true);
  if (!isRecord(usage)) return;
  for (const [key, value] of Object.entries(usage)) {
    expect(
      RESTRICTED_USAGE_KEYS.has(key),
      `${label}: restricted usage 泄露键 ${key}`,
    ).toBe(true);
    expect(
      Number.isInteger(value) && value === 0,
      `${label}: ${key} 必须为整数零哨兵`,
    ).toBe(true);
  }
}

function assertRestrictedCoverage(coverage: unknown, label: string): void {
  expect(
    isRecord(coverage),
    `${label}: restricted context_coverage 必须为对象`,
  ).toBe(true);
  if (!isRecord(coverage)) return;
  for (const [key, value] of Object.entries(coverage)) {
    expect(
      RESTRICTED_COVERAGE_KEYS.has(key),
      `${label}: context_coverage 非白名单键 ${key}`,
    ).toBe(true);
    expect(
      Number.isInteger(value) && (value as number) >= 0,
      `${label}: context_coverage.${key} 必须为非负整数`,
    ).toBe(true);
  }
}

function assertRestrictedContextReport(report: unknown, label: string): void {
  if (report === null || report === undefined) return;
  expect(
    isRecord(report),
    `${label}: restricted context_report 必须为对象或 null`,
  ).toBe(true);
  if (!isRecord(report)) return;
  expect(
    Object.keys(report).sort(),
    `${label}: restricted context_report 必须为完整 10 键白名单`,
  ).toEqual([...RESTRICTED_REPORT_KEYS].sort());
  expect(
    report.estimator_version,
    `${label}: 受限 context_report.estimator_version`,
  ).toBeNull();
  if ("reason_codes" in report) {
    expect(
      Array.isArray(report.reason_codes),
      `${label}: reason_codes 必须为数组`,
    ).toBe(true);
    if (Array.isArray(report.reason_codes)) {
      for (const code of report.reason_codes) {
        expect(
          typeof code === "string" && STABLE_ERROR_CODE_RE.test(code),
          `${label}: reason_codes 非稳定码 ${String(code)}`,
        ).toBe(true);
      }
    }
  }
}

function assertRestrictedVerification(
  verification: unknown,
  label: string,
): void {
  if (verification === null || verification === undefined) return;
  expect(
    isRecord(verification),
    `${label}: restricted verification 必须为对象或 null`,
  ).toBe(true);
  if (!isRecord(verification)) return;
  for (const key of Object.keys(verification)) {
    expect(
      RESTRICTED_VERIFICATION_KEYS.has(key),
      `${label}: restricted verification 泄露键 ${key}`,
    ).toBe(true);
  }
}

function assertRestrictedCitations(citations: unknown, label: string): void {
  expect(Array.isArray(citations), `${label}: citations 必须为数组`).toBe(true);
  if (!Array.isArray(citations)) return;
  for (const [index, citation] of citations.entries()) {
    if (!isRecord(citation)) {
      expect(isRecord(citation), `${label}: citations[${index}] 非对象`).toBe(
        true,
      );
      continue;
    }
    // 受限绑定会话允许逐条掩码项；任何可读原文必须清空且 available=false。
    expect(
      citation.available,
      `${label}: citations[${index}] 必须 available=false`,
    ).toBe(false);
    if ("original_text" in citation) {
      expect(
        citation.original_text,
        `${label}: citations[${index}].original_text 未清空`,
      ).toBe("");
    }
    if (isRecord(citation.snapshot)) {
      expect(
        citation.snapshot.available,
        `${label}: citations[${index}].snapshot.available`,
      ).toBe(false);
      if ("original_text" in citation.snapshot) {
        expect(
          citation.snapshot.original_text,
          `${label}: citations[${index}].snapshot.original_text 未清空`,
        ).toBe("");
      }
    }
  }
}

function assertRestrictedExecution(payload: unknown, label: string): void {
  for (const [index, value] of collectValuesByKey(
    payload,
    "context_execution",
  ).entries()) {
    if (!isRecord(value)) continue;
    for (const section of ["current", "task"] as const) {
      const part = value[section];
      if (isRecord(part) && "usage" in part) {
        expect(
          part.usage,
          `${label}: context_execution[${index}].${section}.usage 必须 stripped 为 null`,
        ).toBeNull();
      }
    }
    if ("usage" in value) {
      expect(
        value.usage,
        `${label}: context_execution[${index}].usage 必须为 null`,
      ).toBeNull();
    }
  }
}

/** B4 受限 detail/lookup/SSE 载荷联合白名单与零哨兵校验（RDLens detail.py 契约）。 */
function assertRestrictedPayload(payload: unknown, label: string): void {
  const scan = scanUsageNumbers(payload);
  expect(
    scan.positive,
    `${label}: 受限载荷泄露正数 usage ${JSON.stringify(scan.positive)}`,
  ).toEqual([]);
  expect(
    scan.nonNumeric,
    `${label}: 受限载荷携带非数值 usage ${JSON.stringify(scan.nonNumeric)}`,
  ).toEqual([]);
  expect(
    collectKeyPaths(payload, (key) => FORBIDDEN_RESTRICTED_KEYS.has(key)),
    `${label}: 受限载荷泄露 context_assembly`,
  ).toEqual([]);
  expect(
    collectNonNullKeyPaths(
      payload,
      (key, value) => key === "thinking" && value !== null,
    ),
    `${label}: 受限载荷 thinking 必须为 null/缺失`,
  ).toEqual([]);
  assertRestrictedExecution(payload, label);
  for (const [index, report] of collectValuesByKey(
    payload,
    "context_report",
  ).entries()) {
    assertRestrictedContextReport(report, `${label}.context_report[${index}]`);
  }
  for (const [index, verification] of collectValuesByKey(
    payload,
    "verification",
  ).entries()) {
    assertRestrictedVerification(
      verification,
      `${label}.verification[${index}]`,
    );
  }
  for (const [index, coverage] of collectValuesByKey(
    payload,
    "context_coverage",
  ).entries()) {
    if (coverage !== null)
      assertRestrictedCoverage(coverage, `${label}.context_coverage[${index}]`);
  }
  let restrictedRows = 0;
  walkRecords(payload, (record) => {
    if (record.record_visibility !== "restricted") return;
    if (record.role === "assistant") {
      restrictedRows += 1;
      if ("content" in record) {
        expect(
          record.content === null ||
            record.content === "" ||
            (record.content === BOUND_RESTRICTED_UNAVAILABLE_CONTENT &&
              record.available === false),
          `${label}: 受限 assistant content 必须为 null/空串（非绑定）或固定掩码占位且 available=false（绑定）`,
        ).toBe(true);
      }
      if ("source_ref" in record) {
        expect(
          record.source_ref,
          `${label}: 受限 assistant source_ref 必须为 null`,
        ).toBeNull();
      }
      if ("citations" in record) {
        assertRestrictedCitations(
          record.citations,
          `${label}.message[${restrictedRows}]`,
        );
      }
      if ("usage" in record && record.usage !== null) {
        assertRestrictedUsage(
          record.usage,
          `${label}.message[${restrictedRows}]`,
        );
      }
    }
  });
}

/**
 * B4 受限 SSE 白名单/usage/帧序校验：
 * - 仅 answer/usage/done；
 * - 受限 payload 投影白名单（不敏感字段）；
 * - event_id 单调递增；重放时非终态帧必须晚于 Last-Event-ID，done 允许 <= cursor。
 */
function assertRestrictedSseFrames(
  frames: Record<string, unknown>[],
  label: string,
  options: { cursor?: number } = {},
): { eventIds: number[]; maxEventId: number } {
  expect(frames.length, `${label}: 受限 SSE 应包含事件帧`).toBeGreaterThan(0);
  const doneFrames = frames.filter((frame) => String(frame.type) === "done");
  expect(
    doneFrames.length,
    `${label}: 受限 SSE 必须恰好包含一个 done 终态帧，实际 ${doneFrames.length}`,
  ).toBe(1);
  expect(
    String(frames[frames.length - 1]?.type),
    `${label}: 受限 SSE done 终态帧必须是最后一帧`,
  ).toBe("done");
  let previousId = 0;
  const eventIds: number[] = [];
  for (const [index, frame] of frames.entries()) {
    const frameLabel = `${label}[${index}]`;
    expect(
      ["answer", "usage", "done"],
      `${frameLabel}: 受限 SSE 只允许 answer/usage/done：${JSON.stringify(frame)}`,
    ).toContain(String(frame.type));
    assertRestrictedPayload(frame, frameLabel);
    const eventId = Number(frame.event_id);
    expect(
      Number.isInteger(eventId) && eventId >= 0,
      `${frameLabel}: 受限 SSE event_id 必须为非负整数，实际 ${String(frame.event_id)}`,
    ).toBe(true);
    expect(
      eventId,
      `${frameLabel}: 受限 SSE event_id 必须单调递增（前序 ${previousId}，当前 ${eventId}）`,
    ).toBeGreaterThan(previousId);
    previousId = eventId;
    eventIds.push(eventId);
    if (options.cursor !== undefined && String(frame.type) !== "done") {
      expect(
        eventId,
        `${frameLabel}: 重放不得重复返回 cursor=${options.cursor} 及之前的非终态帧`,
      ).toBeGreaterThan(options.cursor);
    }
    if (String(frame.type) === "answer") {
      expect(
        String(frame.delta ?? ""),
        `${frameLabel}: 受限 answer.delta 必须为空`,
      ).toBe("");
    }
    if (String(frame.type) === "usage") {
      expect(
        isRecord(frame.usage),
        `${frameLabel}: restricted usage 帧必须带 usage 对象`,
      ).toBe(true);
      if (isRecord(frame.usage)) {
        assertRestrictedUsage(frame.usage, frameLabel);
        expect(
          frame.usage.input_tokens,
          `${frameLabel}: restricted usage.input_tokens=0`,
        ).toBe(0);
        expect(
          frame.usage.output_tokens,
          `${frameLabel}: restricted usage.output_tokens=0`,
        ).toBe(0);
      }
    }
  }
  if (
    options.cursor !== undefined &&
    options.cursor >= Math.max(...eventIds, 0)
  ) {
    expect(
      frames.length,
      `${label}: cursor 已到终态时 restricted SSE 重放应只返回 done`,
    ).toBe(1);
  }
  return { eventIds, maxEventId: Math.max(...eventIds, 0) };
}

async function fetchSessionDetail(
  ctx: Ctx,
  token: string,
  sessionId: string,
  label: string,
  options: { restricted?: boolean; forbidPositiveUsage?: boolean } = {},
): Promise<{ json: unknown; usage: UsageScan; keyPaths: string[] }> {
  const result = await apiCall(
    ctx.recorder,
    ctx.request,
    token,
    `/chat/sessions/${encodeURIComponent(sessionId)}`,
    { extraHeaders: SESSION_HEADERS },
  );
  expectApiStatus(result, 200, `${label}: GET /chat/sessions/${sessionId}`);
  const usage = scanUsageNumbers(result.json);
  const keyPaths = collectKeyPaths(
    result.json,
    (key) => key === "context_assembly",
  );
  if (options.restricted === true) {
    assertRestrictedPayload(result.json, `${label} detail`);
    expect(
      usage.positive,
      `${label}: 受限详情泄露正数 usage ${JSON.stringify(usage.positive)}`,
    ).toEqual([]);
    expect(keyPaths, `${label}: 受限详情泄露 context_assembly`).toEqual([]);
  } else {
    expect(
      usage.nonNumeric,
      `${label}: 会话详情携带非数值 usage ${JSON.stringify(usage.nonNumeric)}`,
    ).toEqual([]);
    for (const entry of usage.values) {
      expect(
        Number.isInteger(entry.value) && entry.value >= 0,
        `${label}: 会话详情 usage 数值必须为非负整数，实际 ${String(entry.value)} @ ${entry.path}`,
      ).toBe(true);
    }
    if (options.forbidPositiveUsage === true) {
      expect(
        usage.positive,
        `${label}: 会话详情不应产生正数 usage ${JSON.stringify(usage.positive)}`,
      ).toEqual([]);
    }
  }
  return { json: result.json, usage, keyPaths };
}

async function waitForFunction<T>(
  page: Page,
  probe: () => Promise<T | null>,
  timeoutMs: number,
  intervalMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(page, intervalMs);
  }
  throw new Error(
    `G5-D 等待超时（${timeoutMs}ms）：${label}${lastError === null ? "" : `；最后错误：${String(lastError)}`}`,
  );
}

async function waitForNewJob(
  ctx: Ctx,
  token: string,
  beforeJobs: unknown[],
  preferredJobId: string | null,
  page: Page,
  timeoutMs = 30_000,
): Promise<{ jobId: string; job: Record<string, unknown> }> {
  if (preferredJobId !== null) {
    const explicit = await fetchJob(ctx, token, preferredJobId).catch(
      () => null,
    );
    if (explicit !== null && jobIdOf(explicit.job) !== null) {
      return { jobId: preferredJobId, job: explicit.job };
    }
  }
  const known = new Set(beforeJobs.map(jobIdentity));
  const found = await waitForFunction(
    page,
    async () => {
      const jobs = await getJobs(ctx, token);
      const fresh = jobs.filter((job) => !known.has(jobIdentity(job)));
      if (fresh.length === 0) return null;
      const job = fresh[0];
      const id = jobIdOf(job);
      if (id === null) return null;
      const detail = await fetchJob(ctx, token, id).catch(() => null);
      return { jobId: id, job: detail?.job ?? (isRecord(job) ? job : {}) };
    },
    timeoutMs,
    1_000,
    "等待真实后端创建新 job",
  );
  return found;
}

async function waitForJobStatus(
  ctx: Ctx,
  token: string,
  jobId: string,
  predicate: (status: string, job: Record<string, unknown>) => boolean,
  page: Page,
  timeoutMs: number,
  label: string,
): Promise<{ job: Record<string, unknown>; status: string }> {
  return waitForFunction(
    page,
    async () => {
      const { job } = await fetchJob(ctx, token, jobId);
      const status = trimmedString(job.status) ?? "";
      return predicate(status, job) ? { job, status } : null;
    },
    timeoutMs,
    1_500,
    label,
  );
}

async function attemptChatSend(
  frame: FrameLocator,
  page: Page,
  recorder: Recorder,
  query: string,
  freshRequestCheck: () => number,
): Promise<{ response: Response | null; dialogOpened: boolean }> {
  const input = frame.getByTestId("chat-input");
  await expect(input).toBeVisible({ timeout: 20_000 });
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.click();
  await input.fill(query);
  const send = frame.getByTestId("chat-send");
  await expect(send).toBeEnabled({ timeout: 30_000 });
  const chatResponsePromise = page
    .waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === projectApiPath(env, "/chat"),
      { timeout: 60_000 },
    )
    .then((response) => ({ kind: "response" as const, response }))
    .catch(() => null);
  const dialogPromise = frame
    .getByTestId("egress-consent-dialog")
    .waitFor({ state: "visible", timeout: 60_000 })
    .then(() => ({ kind: "dialog" as const }))
    .catch(() => null);
  recorder.mark("chat-send-clicked", { queryLength: query.length });
  await send.click();
  const outcome = await Promise.race([chatResponsePromise, dialogPromise]);
  if (outcome === null)
    throw new Error("G5-D: 发送后既无 POST /chat 响应也未出现 consent 对话框");
  if (outcome.kind === "dialog") {
    await sleep(page, 1_200);
    expect(
      freshRequestCheck(),
      "consent 漂移打开对话框时不得已经/仍然发出 POST /chat",
    ).toBe(0);
    const dialog = frame.getByTestId("egress-consent-dialog");
    await dialog.getByTestId("egress-consent-cancel").click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
    recorder.mark("consent-dialog-blocked-send");
    return { response: null, dialogOpened: true };
  }
  recorder.mark("chat-response", {
    status: outcome.response.status(),
    requestId: outcome.response.headers()["x-request-id"] ?? null,
  });
  return { response: outcome.response, dialogOpened: false };
}

async function waitVisibleErrorDom(
  frame: FrameLocator,
  page: Page,
  timeoutMs = 30_000,
): Promise<{ code: string; testId: string | null }> {
  const ids = [
    "rdlens-target-send-error",
    "chat-error",
    "writing-submit-error",
    "writing-compose-error",
  ];
  return waitForFunction(
    page,
    async () => {
      for (const id of ids) {
        const loc = frame.getByTestId(id);
        const count = await loc.count().catch(() => 0);
        for (let index = 0; index < count; index += 1) {
          const item = loc.nth(index);
          if (!(await item.isVisible().catch(() => false))) continue;
          const code = (await item.getAttribute("data-error-code")) ?? "";
          if (code.length > 0) return { code, testId: id };
        }
      }
      return null;
    },
    timeoutMs,
    300,
    "等待带 data-error-code 的稳定错误 DOM",
  );
}

function stableErrorAssertion(
  responseCode: string | null,
  domCode: string,
  label: string,
  allowed?: readonly string[],
): string {
  expect(domCode.length, `${label}: UI 稳定错误码不得为空`).toBeGreaterThan(0);
  expect(
    responseCode,
    `${label}: 后端 HTTP 拒绝必须返回非空稳定错误码（UI=${domCode}）`,
  ).not.toBeNull();
  const code = responseCode as string;
  expect(code, `${label}: 后端错误码 ${code} 不是稳定 snake_case 码`).toMatch(
    STABLE_ERROR_CODE_RE,
  );
  expect(code, `${label}: 不得以内部错误码替代稳定错误`).not.toBe(
    "internal_error",
  );
  expect(
    domCode,
    `${label}: UI 错误码应等于后端返回的稳定码（响应=${code}）`,
  ).toBe(code);
  if (allowed !== undefined) {
    expect(
      allowed,
      `${label}: 错误码 ${code} 不属于 ${label} 模式允许的稳定码集合（响应=${code}）`,
    ).toContain(code);
  }
  return code;
}

async function openConversationHistory(
  frame: FrameLocator,
  page: Page,
): Promise<void> {
  await closeRightPaneIfOpen(frame);
  const trigger = frame.getByTestId("rdlens-target-history-trigger");
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  await expect(trigger).toBeEnabled({ timeout: 30_000 });
  await trigger.click();
  await expect(
    frame.getByTestId("rdlens-target-conversation-history"),
  ).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForTimeout(300);
}

async function openRestrictedConversation(
  frame: FrameLocator,
  page: Page,
  recorder: Recorder,
): Promise<void> {
  await openConversationHistory(frame, page);
  const titlePattern = env.b4SessionTitle
    ? new RegExp(escapeRegExp(env.b4SessionTitle))
    : /受限|Restricted/;
  const history = frame.getByTestId("rdlens-target-conversation-history");
  const candidates = history.getByTestId("rdlens-target-conversation-item");
  const matching = candidates.filter({ hasText: titlePattern });
  const count = await matching.count();
  if (count === 0) {
    const titles = await candidates.allInnerTexts().catch(() => []);
    throw new Error(
      `G5-D B4 fixture：会话历史里找不到受限会话（标题正则 ${String(titlePattern)}；现有：${JSON.stringify(titles)}）。` +
        " 可设 RD_E2E_G5D_RESTRICTED_SESSION_TITLE 指定标题；不得 mock 后端。",
    );
  }
  recorder.mark("restricted-history-candidates", { count });
  await matching.first().click();
  await expect(
    frame.getByTestId("rdlens-target-conversation-title"),
  ).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    frame.locator('[data-testid="chat-restricted-message"]').first(),
  ).toBeVisible({
    timeout: 45_000,
  });
  await page.waitForTimeout(800);
}

async function fetchBaselineAudit(
  ctx: Ctx,
  token: string,
  label: string,
): Promise<{ events: AuditEvent[]; serverDateMs: number | null }> {
  const result = await fetchAudit(
    ctx.recorder,
    ctx.request,
    token,
    { limit: 200 },
    label,
  );
  return {
    events: result.json?.events ?? [],
    serverDateMs: result.serverDateMs,
  };
}

async function baselineAudit(
  ctx: Ctx,
  token: string,
  label: string,
): Promise<AuditEvent[]> {
  return (await fetchBaselineAudit(ctx, token, label)).events;
}

test.describe.configure({ mode: "serial" });

test("B1 提交前撤权/consent 漂移 → 稳定错误、无任务、无 usage", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000);
  await withG5d(page, request, testInfo, "b1", async (ctx) => {
    const { recorder, lifecycle, host } = ctx;
    const { frame, token } = host;
    const query = `G5-D B1 提交前漂移 ${randomUUID().slice(0, 8)}`;
    if (env.b1Mode !== "invalidate_consent")
      await selectSourceScope(frame, env, recorder);
    const sessionId = await newTargetConversation(frame, page, env, recorder);
    const modelId = requireG5dValue(
      env.b1ModelId ?? env.b2ModelId ?? env.b3ModelId,
      "RD_E2E_G5D_B1_MODEL_ID（或 B2/B3 MODEL_ID）",
      "B1 真实模型",
    );
    await selectModelAndConsent(frame, page, env, recorder, modelId);

    const jobsBefore = await getJobs(ctx, token);
    const auditBefore = await baselineAudit(ctx, token, "B1 baseline audit");
    const freshChatCount = (): number =>
      recorder.records.filter(
        (record) =>
          record.phase === "request" &&
          record.source === "browser" &&
          record.method === "POST" &&
          record.path === projectApiPath(env, "/chat") &&
          !hasHeader(record, "last-event-id"),
      ).length;
    const requestsBefore = freshChatCount();
    await expect(frame.getByTestId("chat-input")).toBeEnabled({
      timeout: 20_000,
    });

    await lifecycle.mutate(env.b1Mode, {
      sourceId: env.sourceId,
      freezeKind: env.b1FreezeKind,
      freezeRevision: env.b1FreezeRevision,
      noteId: env.b1NoteId,
      modelId: env.b1ModelId,
    });
    recorder.mark("b1-mutated", { mode: env.b1Mode });

    const attempt = await attemptChatSend(
      frame,
      page,
      recorder,
      query,
      () => freshChatCount() - requestsBefore,
    );
    const response = attempt.response;
    let responseCode: string | null = null;
    let domError: { code: string; testId: string | null } | null = null;
    if (response === null) {
      expect(env.b1Mode, "只有 consent 漂移可由 UI 同意闸门零发送阻断").toBe(
        "invalidate_consent",
      );
      expect(
        attempt.dialogOpened,
        "B1 consent 模式应出现真实同意对话框或 4xx 拒绝",
      ).toBe(true);
    } else {
      const body = await responseJson(response);
      responseCode = responseErrorCodeFromJson(body);
      const summary = briefResponse(response, recorder);
      expect(
        response.status(),
        `B1 漂移后提交应被稳定拒绝（非 2xx）：${summary}`,
      ).toBeGreaterThanOrEqual(400);
      expect(responseCode, "B1 拒绝响应应带稳定错误码").not.toBeNull();
      domError = await waitVisibleErrorDom(frame, page, 30_000);
      stableErrorAssertion(
        responseCode,
        domError.code,
        "B1",
        G5_DRIFT_CODES_BY_MODE[env.b1Mode] ?? G5_SOURCE_ACCESS_CODES,
      );
      recorder.mark("b1-rejected", {
        status: response.status(),
        responseCode,
        domCode: domError.code,
        domTestId: domError.testId,
      });
    }

    const jobsAfter = await getJobs(ctx, token);
    const newJobs = jobsAfter.filter(
      (job) => !new Set(jobsBefore.map(jobIdentity)).has(jobIdentity(job)),
    );
    expect(newJobs, "B1 漂移后拒绝不得创建任务").toEqual([]);

    const recordAfter = await fetchAudit(
      recorder,
      request,
      token,
      { limit: 200 },
      "B1 post audit",
    );
    const afterEvents = recordAfter.json?.events ?? [];
    const added = newEvents(auditBefore, afterEvents);
    const forbiddenAudit = added.filter((event) => {
      const type = String(event.event_type ?? "");
      if (type === "external_failed")
        return String(event.status ?? "") !== "denied";
      return !["external_failed"].includes(type);
    });
    expect(
      forbiddenAudit,
      `B1 拒绝路径不得写入外发/成功类审计事件：${JSON.stringify(forbiddenAudit)}`,
    ).toEqual([]);

    if (sessionId !== null) {
      await fetchSessionDetail(ctx, token, sessionId, "B1", {
        forbidPositiveUsage: true,
      });
    } else {
      recorder.mark("b1-session-detail-skipped", {
        reason: "session id 不在创建响应中",
      });
    }

    const dom = await captureDomEvidence(page, recorder, testInfo, "b1", frame);
    assertNoZeroUsageLabel(dom.domText, "B1");
    expect(
      recorder.records.filter(
        (record) =>
          record.phase === "request" &&
          record.source === "browser" &&
          record.method === "POST" &&
          record.path === projectApiPath(env, "/chat"),
      ).length,
      "B1 不得出现自动重试 POST /chat",
    ).toBe(requestsBefore + (response === null ? 0 : 1));

    recorder.setSummary({
      mode: env.b1Mode,
      responseStatus: response?.status() ?? null,
      responseCode,
      domError,
      dialogOpened: attempt.dialogOpened,
      newJobs: newJobs.length,
      newAuditEvents: added,
      sessionId,
      requestsBefore,
      requestsAfter: freshChatCount(),
    });
  });
});

function hasHeader(record: HttpRecord, name: string): boolean {
  const headers = record.requestHeaders ?? {};
  const target = name.toLowerCase();
  return Object.keys(headers).some(
    (key) => key.toLowerCase() === target && (headers[key] ?? "").length > 0,
  );
}

function jobCoverage(
  job: Record<string, unknown>,
): Record<string, unknown> | null {
  return isRecord(job.coverage) ? job.coverage : null;
}

function jobGeneration(
  job: Record<string, unknown>,
): Record<string, unknown> | null {
  const coverage = jobCoverage(job);
  if (coverage === null || !isRecord(coverage.generation)) return null;
  return coverage.generation;
}

function jobGenerationState(job: Record<string, unknown>): string | null {
  const generation = jobGeneration(job);
  return generation === null ? null : trimmedString(generation.state);
}

function jobFailureCode(job: Record<string, unknown>): string | null {
  // RDLens job detail（_job_view）本身不含 failure_code；覆盖任务把稳定失败码
  // 放在 coverage.generation.failure_code；writing 分段 Job 把终态失败码放在
  // last_error（G5-C writing worker：writing_segment_not_sent），其余才看顶层兼容键。
  const generation = jobGeneration(job);
  const generationCode =
    generation === null ? null : trimmedString(generation.failure_code);
  if (generationCode !== null) return generationCode;
  const lastError = job["last_error"];
  if (typeof lastError === "string" && lastError.trim().length > 0) {
    return lastError.trim();
  }
  if (isRecord(lastError)) {
    const nested =
      trimmedString(lastError.failure_code) ??
      trimmedString(lastError.code) ??
      trimmedString(lastError.error_code);
    if (nested !== null) return nested;
  }
  for (const key of ["failure_code", "error_code", "code"]) {
    const value = trimmedString(job[key]);
    if (value !== null) return value;
  }
  return extractErrorCode(job);
}

function assertJobUsageShape(
  job: Record<string, unknown>,
  label: string,
): UsageScan {
  const usage = scanUsageNumbers(job);
  expect(
    usage.nonNumeric,
    `${label}: job 携带非数值 usage ${JSON.stringify(usage.nonNumeric)}`,
  ).toEqual([]);
  for (const entry of usage.values) {
    expect(
      Number.isInteger(entry.value) && entry.value >= 0,
      `${label}: usage 数值必须为非负整数，实际 ${String(entry.value)} @ ${entry.path}`,
    ).toBe(true);
  }
  for (const usagePath of collectKeyPaths(job, (key) => key === "usage")) {
    const usageValue = usagePath
      .replace(/^\$\./, "")
      .split(".")
      .reduce<unknown>(
        (current, part) => (isRecord(current) ? current[part] : undefined),
        job,
      );
    if (usageValue !== null && usageValue !== undefined) {
      expect(
        isRecord(usageValue),
        `${label}: ${usagePath} 应为对象或 null`,
      ).toBe(true);
    }
  }
  return usage;
}

function assertAuditUsageShape(
  events: readonly AuditEvent[],
  label: string,
): void {
  for (const event of events) {
    const usage = event.token_usage;
    if (usage === undefined || usage === null) continue;
    expect(
      Number.isInteger(usage) && (usage as number) >= 0,
      `${label}: 审计 token_usage 必须为 null 或非负整数，实际 ${String(usage)}`,
    ).toBe(true);
  }
}

async function openLegacyActivity(
  frame: FrameLocator,
  page: Page,
): Promise<void> {
  const trigger = frame.getByTestId("activity-trigger");
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  await expect(trigger).toBeEnabled({ timeout: 20_000 });
  await trigger.click();
  const dialog = frame.getByTestId("activity-dialog");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByTestId("activity-center")).toBeVisible({
    timeout: 20_000,
  });
  await sleep(page, 500);
}

async function waitActivityJobCard(
  frame: FrameLocator,
  page: Page,
  jobId: string,
  timeoutMs: number,
): Promise<Locator> {
  const card = frame.getByTestId(`job-${jobId}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await card.isVisible().catch(() => false)) return card;
    const more = frame
      .getByTestId("activity-center")
      .getByRole("button", { name: /show more|显示更多/i });
    if (await more.isVisible().catch(() => false)) {
      await more.click().catch(() => {});
    }
    await sleep(page, 400);
  }
  throw new Error(
    `G5-D 等待超时（${timeoutMs}ms）：Activity 任务历史中找不到 job ${jobId}（可能超出 History 前 50 条；fixture 应使用近期任务）。`,
  );
}

async function waitCoverageCardDetails(
  card: Locator,
  page: Page,
  label: string,
): Promise<void> {
  await expect(
    card.getByTestId("coverage-job-details"),
    `${label}: 任务卡应回源显示真实 coverage 详情`,
  ).toBeVisible({ timeout: 60_000 });
  await sleep(page, 300);
}

function retryRequestsForJob(recorder: Recorder, jobId: string): HttpRecord[] {
  return recorder.records.filter(
    (record) =>
      record.phase === "request" &&
      record.method === "POST" &&
      record.path ===
        projectApiPath(env, `/jobs/${encodeURIComponent(jobId)}/retry`),
  );
}

test("B2 运行中取消 → 任务历史/详情/审计/用量正确", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000);
  await withG5d(
    page,
    request,
    testInfo,
    "b2",
    async (ctx) => {
      const { recorder, host } = ctx;
      const { frame, token } = host;
      const modelId = requireG5dValue(
        env.b2ModelId ?? env.b3ModelId,
        "RD_E2E_G5D_B2_MODEL_ID（或 B3 MODEL_ID）",
        "B2 慢/取消测试模型",
      );
      await selectLegacySourceScope(frame, env, recorder);
      await openLegacyResearchChat(frame, page, recorder);
      await selectCoverageScope(frame, page, recorder);
      await selectModelAndConsent(frame, page, env, recorder, modelId);

      const jobsBefore = await getJobs(ctx, token);
      const auditBefore = await baselineAudit(ctx, token, "B2 baseline audit");
      const query = `G5-D B2 运行中取消 ${randomUUID().slice(0, 8)}`;
      const sent = await fillCoverageAndSend(frame, page, env, recorder, query);
      const jobId = sent.jobId;
      const sessionId = sent.sessionId;
      const created = await waitForNewJob(
        ctx,
        token,
        jobsBefore,
        jobId,
        page,
        30_000,
      );
      expect(
        jobIdOf(created.job),
        "B2 coverage 202 job_id 必须可回源为真实 job detail",
      ).toBe(jobId);
      recorder.mark("b2-job-created", { jobId, sessionId });

      await openLegacyActivity(frame, page);
      const jobCard = await waitActivityJobCard(frame, page, jobId, 60_000);
      const cancelButton = jobCard.getByTestId(`cancel-${jobId}`);
      await waitForFunction(
        page,
        async () => {
          const detail = await fetchJob(ctx, token, jobId).catch(() => null);
          if (detail === null) return null;
          const status = trimmedString(detail.job.status) ?? "";
          if (TERMINAL_JOB_STATUSES.has(status)) {
            throw new Error(
              `B2 fixture 太快：job ${jobId} 在可取消前已到达终态 ${status}；B2 需要一个阻塞上游的慢 fixture。`,
            );
          }
          return (await cancelButton.isVisible().catch(() => false))
            ? { status }
            : null;
        },
        env.b2SlowTimeoutMs,
        400,
        `等待运行中可取消的真实 coverage job（${env.b2SlowTimeoutMs}ms）`,
      );
      await expect(cancelButton).toBeEnabled({ timeout: 10_000 });

      const auditAtRun = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, limit: 200 },
        "B2 audit before cancel",
      );
      const preCancelEvents = auditAtRun.json?.events ?? [];

      const cancelPath = `/jobs/${encodeURIComponent(jobId)}/cancel`;
      const cancelPromise = page.waitForResponse(
        (resp) =>
          resp.request().method() === "POST" &&
          new URL(resp.url()).pathname === projectApiPath(env, cancelPath),
        { timeout: 30_000 },
      );
      await cancelButton.click();
      const cancelResponse = await cancelPromise;
      recorder.mark("b2-cancel-response", {
        status: cancelResponse.status(),
        requestId: cancelResponse.headers()["x-request-id"] ?? null,
      });
      expect(
        [200, 202, 204],
        `B2 取消接口应接受（若 409 说明任务在点击前已结束，fixture 不够慢）：HTTP ${cancelResponse.status()} ${briefResponse(cancelResponse, recorder)}`,
      ).toContain(cancelResponse.status());

      const statusWait = await waitForJobStatus(
        ctx,
        token,
        jobId,
        (status) => status === "cancelled",
        page,
        60_000,
        "等待 job detail status=cancelled",
      );
      const finalJob = statusWait.job;
      await expect(cancelButton).toBeHidden({ timeout: 30_000 });
      await expect(jobCard.getByTestId("job-status")).toBeVisible({
        timeout: 30_000,
      });
      const jobUsage = assertJobUsageShape(finalJob, "B2 cancelled job");

      const detailsToggle = jobCard.getByTestId("job-details-toggle");
      await detailsToggle.locator("summary").click();
      await sleep(page, 800);
      const itemText = await jobCard.innerText();
      expect(itemText.trim().length, "B2 任务卡应有可见内容").toBeGreaterThan(
        0,
      );
      assertNoZeroUsageLabel(itemText, "B2 task item");

      await fetchSessionDetail(ctx, token, sessionId, "B2");

      const afterCancelAudit = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, limit: 200 },
        "B2 audit after cancel",
      );
      const afterEvents = afterCancelAudit.json?.events ?? [];
      assertAuditUsageShape(afterEvents, "B2 audit after cancel");
      const afterKeys = new Set(afterEvents.map(eventKey));
      for (const event of preCancelEvents) {
        expect(
          afterKeys.has(eventKey(event)),
          "B2 取消后不得丢失已存在的审计事件",
        ).toBe(true);
      }

      const explicitCancel = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, event_types: ["job.cancelled"], limit: 200 },
        "B2 explicit job.cancelled",
      );
      const cancelEvents = explicitCancel.json?.events ?? [];
      for (const event of cancelEvents) {
        expect(
          String(event.event_type),
          "B2 显式 event_types=job.cancelled 应只返回 job.cancelled",
        ).toBe("job.cancelled");
        expect(String(event.job_id), "B2 job.cancelled 必须绑定该 job").toBe(
          jobId,
        );
      }
      expect(
        cancelEvents.length,
        "B2 取消后应存在 job.cancelled 审计事件",
      ).toBeGreaterThan(0);
      const terminalCancelRows = cancelEvents.filter(
        (event) => String(event.status) === "cancelled",
      );
      expect(
        terminalCancelRows.length,
        "B2 job.cancelled 终态行必须唯一（双事件/重试去重）",
      ).toBe(1);
      const terminalKeys = new Set(
        terminalCancelRows.map(
          (event) =>
            `${String(event.job_id)}|${String(event.event_type)}|${String(event.status)}`,
        ),
      );
      expect(terminalKeys.size, "B2 终态取消事件必须唯一").toBe(1);
      expect(
        cancelEvents.some(
          (event) =>
            !["cancelling", "cancelled"].includes(String(event.status)),
        ),
        `B2 job.cancelled 只能有 cancelling/cancelled 状态：${JSON.stringify(cancelEvents)}`,
      ).toBe(false);
      const terminalCancel = terminalCancelRows[0] as AuditEvent;
      expect(
        isRecord(terminalCancel.detail),
        "B2 job.cancelled 应携带 detail",
      ).toBe(true);
      if (isRecord(terminalCancel.detail)) {
        expect(
          trimmedString(terminalCancel.detail.reason),
          "B2 取消审计原因",
        ).toBe("user_cancelled");
        expect(
          typeof terminalCancel.detail.sent,
          "B2 取消审计应给出 sent 布尔事实（未知/未发送不得伪造）",
        ).toBe("boolean");
      }
      expect(
        terminalCancel.token_usage ?? null,
        "B2 取消审计 token_usage 应为 null（取消不伪造用量）",
      ).toBeNull();

      const explicitFailed = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, event_types: ["job.failed"], limit: 200 },
        "B2 explicit job.failed",
      );
      const jobFailedForJob = (explicitFailed.json?.events ?? []).filter(
        (event) =>
          event.job_id === jobId && String(event.event_type) === "job.failed",
      );
      expect(
        jobFailedForJob,
        "B2 成功取消不应留下 job.failed 终态事件",
      ).toEqual([]);

      const dom = await captureDomEvidence(
        page,
        recorder,
        testInfo,
        "b2",
        frame,
        { label: "before-reload" },
      );
      assertNoZeroUsageLabel(dom.domText, "B2");

      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(frame.getByTestId("research-page-mode")).toHaveAttribute(
        "data-mode",
        "legacy",
        { timeout: 90_000 },
      );
      await expect(frame.getByTestId("workbench-group-nav")).toBeVisible({
        timeout: 60_000,
      });
      await openLegacyActivity(frame, page);
      const reloadedCard = await waitActivityJobCard(
        frame,
        page,
        jobId,
        60_000,
      );
      await expect(reloadedCard.getByTestId("job-status")).toBeVisible({
        timeout: 30_000,
      });
      const afterReloadText = await reloadedCard.innerText();
      assertNoZeroUsageLabel(afterReloadText, "B2 after refresh");
      const afterReloadJob = await fetchJob(ctx, token, jobId);
      expect(
        trimmedString(afterReloadJob.job.status),
        "B2 刷新后 job 仍应为 cancelled",
      ).toBe("cancelled");
      const domAfterReload = await captureDomEvidence(
        page,
        recorder,
        testInfo,
        "b2",
        frame,
        { label: "after-reload" },
      );
      assertNoZeroUsageLabel(domAfterReload.domText, "B2 after reload");
      recorder.mark("b2-refreshed", { status: "cancelled", jobId });

      recorder.setSummary({
        jobId,
        sessionId,
        initialJobStatus: trimmedString(created.job.status) ?? null,
        finalJobStatus: trimmedString(finalJob.status) ?? null,
        generationState: jobGenerationState(finalJob),
        jobUsageValues: jobUsage.values,
        cancelEventStatuses: cancelEvents.map((event) => event.status),
        terminalCancelRows: terminalCancelRows.length,
        preCancelAuditCount: preCancelEvents.length,
        afterCancelAuditCount: afterEvents.length,
        baselineAuditCount: auditBefore.length,
        reloadedStatus: trimmedString(afterReloadJob.job.status) ?? null,
        secondContextRevokeCovered: false,
      });
    },
    { legacy: true },
  );
});

test("B3 已发送失败 → outcome_unknown 确认、确定性 failed 无重试、unknown usage、审计 external_*", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000);
  await withG5d(
    page,
    request,
    testInfo,
    "b3",
    async (ctx) => {
      const { recorder, host } = ctx;
      const { frame, token } = host;
      const modelId = requireG5dValue(
        env.b3ModelId ?? env.b2ModelId,
        "RD_E2E_G5D_B3_MODEL_ID（或 B2 MODEL_ID）",
        "B3 确定性失败/已发送未知模型上游",
      );
      const outcomeMode = env.b3Outcome;
      const expectedGenerationState =
        outcomeMode === "deterministic_failed" ? "failed" : "outcome_unknown";
      await selectLegacySourceScope(frame, env, recorder);
      await openLegacyResearchChat(frame, page, recorder);
      await selectCoverageScope(frame, page, recorder);
      await selectModelAndConsent(frame, page, env, recorder, modelId);

      const jobsBefore = await getJobs(ctx, token);
      const auditBefore = await baselineAudit(ctx, token, "B3 baseline audit");
      const query = `G5-D B3 已发送失败 ${randomUUID().slice(0, 8)}`;
      const sent = await fillCoverageAndSend(frame, page, env, recorder, query);
      const jobId = sent.jobId;
      const sessionId = sent.sessionId;
      const created = await waitForNewJob(
        ctx,
        token,
        jobsBefore,
        jobId,
        page,
        30_000,
      );
      expect(
        jobIdOf(created.job),
        "B3 coverage 202 job_id 必须可回源为真实 job detail",
      ).toBe(jobId);

      const terminal = await waitForFunction(
        page,
        async () => {
          const { job } = await fetchJob(ctx, token, jobId);
          const status = trimmedString(job.status) ?? "";
          if (status !== "failed") return null;
          const generationState = jobGenerationState(job);
          if (generationState !== expectedGenerationState) return null;
          return { job, status, generationState };
        },
        120_000,
        1_500,
        `等待 B3 job failed 且 coverage.generation.state=${expectedGenerationState}`,
      );
      const finalJob = terminal.job;
      const failureCode = jobFailureCode(finalJob);
      expect(
        failureCode,
        "B3 失败 job 应暴露稳定 failure_code（coverage.generation.failure_code）",
      ).not.toBeNull();
      expect(
        failureCode as string,
        "B3 failure_code 必须为稳定 snake_case 码",
      ).toMatch(STABLE_ERROR_CODE_RE);
      if (outcomeMode === "deterministic_failed") {
        expect(
          failureCode as string,
          "B3 确定性 failed 的 failure_code 不应伪装为 outcome_unknown",
        ).not.toMatch(/outcome_unknown/);
      } else {
        expect(
          failureCode as string,
          "B3 sent_unknown 的 failure_code 必须体现 outcome_unknown",
        ).toMatch(/outcome_unknown/);
      }
      const retryFields = [
        "retry_count",
        "retryCount",
        "attempts",
        "attempt_count",
      ] as const;
      const retryValues = Object.fromEntries(
        retryFields
          .map((key) => [
            key,
            typeof finalJob[key] === "number"
              ? (finalJob[key] as number)
              : null,
          ])
          .filter(([, value]) => value !== null),
      );
      const jobUsage = assertJobUsageShape(finalJob, "B3 failed job");
      expect(
        jobUsage.positive,
        `B3 已发送失败（usage 未知）不得包含正数 usage：${JSON.stringify(jobUsage.positive)}`,
      ).toEqual([]);
      const generation = jobGeneration(finalJob);
      const generationFailureCode =
        generation === null ? null : trimmedString(generation.failure_code);
      expect(
        generationFailureCode,
        "B3 job 必须暴露 generation.failure_code",
      ).not.toBeNull();

      await openLegacyActivity(frame, page);
      const jobCard = await waitActivityJobCard(frame, page, jobId, 60_000);
      await waitCoverageCardDetails(jobCard, page, "B3");
      let confirmation: {
        kind: "deterministic_failed" | "sent_unknown";
        text: string;
        retryConfirmationOpened: boolean;
      };
      if (outcomeMode === "deterministic_failed") {
        await expect(
          jobCard.getByTestId("coverage-outcome-unknown"),
          "B3 确定性 failed 不得显示 outcome_unknown 确认",
        ).toHaveCount(0);
        await expect(
          jobCard.getByTestId("coverage-retry-trigger"),
          "B3 确定性 failed 不得显示人工重试入口",
        ).toHaveCount(0);
        const cardText = await jobCard.innerText();
        assertNoZeroUsageLabel(cardText, "B3 deterministic failed");
        await expect(jobCard.getByTestId("job-status")).toBeVisible();
        confirmation = {
          kind: "deterministic_failed",
          text: cardText.slice(0, 500),
          retryConfirmationOpened: false,
        };
      } else {
        const unknown = jobCard.getByTestId("coverage-outcome-unknown");
        await expect(
          unknown,
          "B3 sent_unknown 必须在 UI 显示 outcome_unknown 确认",
        ).toBeVisible({ timeout: 60_000 });
        const unknownText = await unknown.innerText();
        expect(
          unknownText.trim().length,
          "B3 outcome_unknown 确认应有可见提示文字",
        ).toBeGreaterThan(0);
        const retryTrigger = jobCard.getByTestId("coverage-retry-trigger");
        await expect(
          retryTrigger,
          "B3 outcome_unknown 应提供显式人工重试入口（需 owner/canExecute）",
        ).toBeVisible({ timeout: 10_000 });
        await retryTrigger.click();
        const description = frame.getByTestId("coverage-retry-description");
        await expect(
          description,
          "B3 outcome_unknown 手动重试必须弹出计费风险确认对话框",
        ).toBeVisible({ timeout: 15_000 });
        expect(
          (await description.innerText()).trim().length,
          "B3 计费风险确认文案不得为空",
        ).toBeGreaterThan(0);
        await page.keyboard.press("Escape");
        await expect(description).toBeHidden({ timeout: 10_000 });
        const cardText = await jobCard.innerText();
        assertNoZeroUsageLabel(cardText, "B3 sent_unknown");
        confirmation = {
          kind: "sent_unknown",
          text: unknownText.slice(0, 500),
          retryConfirmationOpened: true,
        };
      }

      await sleep(page, env.b3SettleMs);
      const chatPosts = recorder.records.filter(
        (record) =>
          record.phase === "request" &&
          record.source === "browser" &&
          record.method === "POST" &&
          record.path === projectApiPath(env, "/chat"),
      );
      const freshChatPosts = chatPosts.filter(
        (record) => !hasHeader(record, "last-event-id"),
      );
      expect(
        freshChatPosts.length,
        "B3 已发送失败不得自动重试 POST /chat（只允许 1 次初始发送）",
      ).toBe(1);
      expect(
        freshChatPosts[0]?.requestHeaders !== undefined &&
          hasHeader(freshChatPosts[0], "idempotency-key"),
        "B3 初始发送必须携带 Idempotency-Key",
      ).toBe(true);
      expect(
        retryRequestsForJob(recorder, jobId),
        "B3 失败后不得自动/隐式 POST 覆盖重试（只允许用户显式确认后重试）",
      ).toEqual([]);

      const jobsAfterSettle = await getJobs(ctx, token);
      const expectedJobIds = new Set(
        [...jobsBefore.map(jobIdentity), jobId].map((value) => value),
      );
      const unexpectedJobs = jobsAfterSettle.filter(
        (job) => !expectedJobIds.has(jobIdentity(job)),
      );
      expect(unexpectedJobs, "B3 失败后不得自动创建新 job/重试任务").toEqual(
        [],
      );

      const stable = await fetchJob(ctx, token, jobId);
      expect(
        trimmedString(stable.job.status),
        "B3 settle 后 job 应保持 failed",
      ).toBe("failed");
      expect(
        jobGenerationState(stable.job),
        "B3 settle 后 generation.state 应保持确定性",
      ).toBe(expectedGenerationState);
      const stableFailureCode = jobFailureCode(stable.job);
      expect(
        stableFailureCode,
        "B3 settle 后 failure_code 必须保持确定性",
      ).toBe(failureCode);
      expect(
        stableFailureCode as string,
        "B3 settle 后 failure_code 必须为稳定码",
      ).toMatch(STABLE_ERROR_CODE_RE);
      const stableRetryValues = Object.fromEntries(
        retryFields
          .map((key) => [
            key,
            typeof stable.job[key] === "number"
              ? (stable.job[key] as number)
              : null,
          ])
          .filter(([, value]) => value !== null),
      );
      expect(stableRetryValues, "B3 settle 后重试计数不得增长").toEqual(
        retryValues,
      );
      const stableUsage = assertJobUsageShape(stable.job, "B3 stable job");
      expect(stableUsage.positive, "B3 settle 后仍不得出现正数 usage").toEqual(
        [],
      );

      await fetchSessionDetail(ctx, token, sessionId, "B3", {
        forbidPositiveUsage: true,
      });

      const dom = await captureDomEvidence(
        page,
        recorder,
        testInfo,
        "b3",
        frame,
      );
      assertNoZeroUsageLabel(dom.domText, "B3");

      const afterAudit = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, limit: 200 },
        "B3 default audit by job",
      );
      const defaultEvents = afterAudit.json?.events ?? [];
      assertAuditUsageShape(defaultEvents, "B3 audit");
      const defaultTypes = new Set(
        defaultEvents.map((event) => String(event.event_type ?? "")),
      );
      expect(
        defaultTypes.has("external_completed"),
        "B3 已发送失败审计不得声称 external_completed",
      ).toBe(false);
      const externalFailedForJob = defaultEvents.filter(
        (event) =>
          String(event.event_type) === "external_failed" &&
          (event.job_id === undefined ||
            event.job_id === null ||
            String(event.job_id) === jobId),
      );
      const externalOutcomeForJob = defaultEvents.filter(
        (event) =>
          String(event.event_type) === "external_outcome_unknown" &&
          String(event.job_id) === jobId,
      );
      if (outcomeMode === "deterministic_failed") {
        const failedEvent = externalFailedForJob.find(
          (event) => String(event.status) === "failed",
        );
        expect(
          failedEvent,
          `B3 确定性失败审计应包含该 job 的 external_failed/status=failed：${JSON.stringify(defaultEvents)}`,
        ).toBeDefined();
        expect(
          defaultTypes.has("external_outcome_unknown"),
          "B3 确定性失败审计不得包含 external_outcome_unknown",
        ).toBe(false);
        if (failedEvent !== undefined) {
          const detailFailure = isRecord(failedEvent.detail)
            ? trimmedString(failedEvent.detail.failure_code)
            : null;
          expect(
            detailFailure,
            "B3 external_failed.detail.failure_code 必须存在",
          ).not.toBeNull();
          expect(
            detailFailure as string,
            "B3 external_failed.detail.failure_code 稳定码",
          ).toMatch(STABLE_ERROR_CODE_RE);
          expect(
            failedEvent.token_usage ?? null,
            "B3 失败外发审计 token_usage 应为未知/空",
          ).toBeNull();
        }
      } else {
        const unknownEvent = externalOutcomeForJob.find(
          (event) => String(event.status) === "outcome_unknown",
        );
        expect(
          unknownEvent,
          `B3 sent_unknown 审计应包含该 job 的 external_outcome_unknown/status=outcome_unknown：${JSON.stringify(defaultEvents)}`,
        ).toBeDefined();
        expect(
          externalFailedForJob.some(
            (event) => String(event.status) === "failed",
          ),
          "B3 sent_unknown 审计不得同时声称 external_failed/failed",
        ).toBe(false);
        if (unknownEvent !== undefined) {
          const detailFailure = isRecord(unknownEvent.detail)
            ? trimmedString(unknownEvent.detail.failure_code)
            : null;
          expect(
            detailFailure,
            "B3 external_outcome_unknown.detail.failure_code 必须存在",
          ).not.toBeNull();
          expect(
            detailFailure as string,
            "B3 external_outcome_unknown.detail.failure_code 应体现未知结果语义",
          ).toMatch(/outcome_unknown|unknown/);
          expect(
            unknownEvent.token_usage ?? null,
            "B3 outcome_unknown 外发审计 token_usage 应为未知/空",
          ).toBeNull();
        }
      }
      expect(
        scanUsageNumbers(afterAudit.json).positive,
        "B3 审计 token_usage 不得伪造正数 usage",
      ).toEqual([]);

      const explicitFailed = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, event_types: ["job.failed"], limit: 200 },
        "B3 explicit job.failed",
      );
      const jobFailedEvents = (explicitFailed.json?.events ?? []).filter(
        (event) =>
          String(event.event_type) === "job.failed" &&
          String(event.job_id) === jobId,
      );
      expect(
        jobFailedEvents,
        "B3 failed 终态应有唯一绑定该 job 的 job.failed 审计",
      ).toHaveLength(1);
      expect(
        String(jobFailedEvents[0]?.status ?? ""),
        `B3 job.failed 终态应为 failed：${JSON.stringify(jobFailedEvents)}`,
      ).toBe("failed");

      const explicitCancel = await fetchAudit(
        recorder,
        request,
        token,
        { job_id: jobId, event_types: ["job.cancelled"], limit: 200 },
        "B3 explicit job.cancelled",
      );
      expect(
        (explicitCancel.json?.events ?? []).filter(
          (event) =>
            event.job_id === jobId &&
            String(event.event_type) === "job.cancelled",
        ),
        "B3 失败路径不得写入 job.cancelled",
      ).toEqual([]);

      const addedAfterBaseline = newEvents(auditBefore, defaultEvents);
      recorder.setSummary({
        jobId,
        sessionId,
        outcomeMode,
        status: "failed",
        generationState: terminal.generationState,
        generationFailureCode,
        failureCode,
        retryValues,
        jobUsageValues: jobUsage.values,
        jobUsagePositive: jobUsage.positive,
        confirmation,
        freshChatPosts: freshChatPosts.length,
        coverageRetryRequests: retryRequestsForJob(recorder, jobId).length,
        chatIdempotencyHeaders: freshChatPosts.map(
          (record) => record.requestHeaders?.["idempotency-key"] ?? null,
        ),
        auditEventTypes: [...defaultTypes],
        defaultAuditEvents: defaultEvents,
        addedAfterBaseline,
      });
    },
    { legacy: true },
  );
});

test("B4 受限 detail/SSE/lookup 无真实 usage，UI 不显示 0 in / 0 out", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(300_000);
  await withG5d(page, request, testInfo, "b4", async (ctx) => {
    const { recorder, host } = ctx;
    const { frame, token } = host;
    const restrictedSessionId = requireG5dValue(
      env.b4SessionId,
      "RD_E2E_G5D_RESTRICTED_SESSION_ID",
      "B4 真实受限会话",
    );
    const lookupToken = requireG5dValue(
      env.b4LookupToken,
      "RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN",
      "B4 受限 submission lookup",
    );
    const sseFixture = loadRestrictedSseFixture(
      env.b4SseFixturePath,
      "RD_E2E_G5D_RESTRICTED_SSE_FIXTURE",
    );

    // 1) 打开真实受限会话 UI。
    await openRestrictedConversation(frame, page, recorder);
    const titleText = await frame
      .getByTestId("rdlens-target-conversation-title")
      .innerText()
      .catch(() => "");
    const restrictedHint = await frame
      .locator('[data-testid="chat-restricted-message"]')
      .allInnerTexts();
    const domBefore = await captureDomEvidence(
      page,
      recorder,
      testInfo,
      "b4",
      frame,
      { label: "before" },
    );
    assertNoZeroUsageLabel(
      domBefore.domText,
      "B4 initial restricted conversation",
    );
    expect(
      restrictedHint.length,
      "B4 受限会话 UI 应显示受限提示",
    ).toBeGreaterThan(0);

    recorder.registerSecret(lookupToken);

    // 2) 受限 detail（带 session contract + context-execution 头）无真实 usage、无 context_assembly，
    //    但保留 model_calls / 受限投影；正值 usage 与敏感键均禁止。
    const detail = await apiCall(
      recorder,
      request,
      token,
      `/chat/sessions/${encodeURIComponent(restrictedSessionId)}`,
      { extraHeaders: SESSION_HEADERS },
    );
    expectApiStatus(detail, 200, "B4 restricted detail");
    const detailUsage = scanUsageNumbers(detail.json);
    expect(
      detailUsage.positive,
      `B4 受限 detail 泄露正数 usage：${JSON.stringify(detailUsage.positive)}`,
    ).toEqual([]);
    assertRestrictedPayload(detail.json, "B4 restricted detail");
    const detailKeyPaths = collectKeyPaths(detail.json, (key) =>
      FORBIDDEN_RESTRICTED_KEYS.has(key),
    );
    expect(detailKeyPaths, "B4 受限 detail 不得带 context_assembly").toEqual(
      [],
    );
    const modelCallsPaths = collectKeyPaths(
      detail.json,
      (key) => key === "model_calls",
    );
    expect(
      modelCallsPaths.length,
      "B4 受限 detail 应保留 model_calls",
    ).toBeGreaterThan(0);
    const restrictedRows: Record<string, unknown>[] = [];
    walkRecords(detail.json, (record) => {
      if (record.record_visibility === "restricted")
        restrictedRows.push(record);
    });
    expect(
      restrictedRows.length,
      "B4 受限会话 detail 应包含受限消息行",
    ).toBeGreaterThan(0);
    expect(
      restrictedRows.some(
        (row) =>
          row.role === "assistant" &&
          (row.content === null ||
            row.content === "" ||
            (row.content === BOUND_RESTRICTED_UNAVAILABLE_CONTENT &&
              row.available === false)),
      ),
      "B4 受限 detail 应包含隐藏原文的受限 assistant 行（non-bound: null/空串；bound: 固定占位且 available=false）",
    ).toBe(true);
    for (const [index, row] of restrictedRows.entries()) {
      if (row.role !== "assistant" || !("content" in row)) continue;
      if (row.content === BOUND_RESTRICTED_UNAVAILABLE_CONTENT) {
        expect(
          row.available,
          `B4 restricted row[${index}]: 绑定会话占位正文必须 available=false`,
        ).toBe(false);
      }
    }
    for (const [index, row] of restrictedRows.entries()) {
      assertRestrictedPayload(row, `B4 restricted row[${index}]`);
      if ("usage" in row && row.usage !== null) {
        assertRestrictedUsage(row.usage, `B4 restricted row[${index}]`);
      }
    }

    // 3) 受限 submission lookup 无真实 usage，保留受限投影且无 context_assembly。
    const lookup = await apiCall(
      recorder,
      request,
      token,
      `/chat/sessions/${encodeURIComponent(restrictedSessionId)}/submissions/${encodeURIComponent(lookupToken)}`,
      { extraHeaders: SESSION_HEADERS },
    );
    expectApiStatus(lookup, 200, "B4 restricted submission lookup");
    const lookupUsage = scanUsageNumbers(lookup.json);
    expect(
      lookupUsage.positive,
      `B4 受限 lookup 泄露正数 usage：${JSON.stringify(lookupUsage.positive)}`,
    ).toEqual([]);
    assertRestrictedPayload(lookup.json, "B4 restricted lookup");
    const lookupKeyPaths = collectKeyPaths(lookup.json, (key) =>
      FORBIDDEN_RESTRICTED_KEYS.has(key),
    );
    expect(lookupKeyPaths, "B4 受限 lookup 不得带 context_assembly").toEqual(
      [],
    );

    // 4) 受限 SSE（初始 + Last-Event-ID replay：cursor=0 与 cursor=last/max）。
    const ssePath = sseFixture.path ?? "/chat";
    const baseSseHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Research-Contract": env.b4ContractMode,
      ...SESSION_HEADERS,
      "Idempotency-Key": sseFixture.idempotency_key ?? `g5d-b4-${randomUUID()}`,
      ...(sseFixture.headers ?? {}),
    };
    const initialSse = await recorder.call(request, apiUrl(env, ssePath), {
      method: "POST",
      headers: baseSseHeaders,
      data: sseFixture.body,
      timeoutMs: 60_000,
    });
    expect(
      initialSse.status,
      `B4 restricted SSE 应 200：${initialSse.text.slice(0, 400)}`,
    ).toBe(200);
    expect(
      (initialSse.headers["content-type"] ?? "").toLowerCase(),
      "B4 restricted SSE content-type 应为 text/event-stream",
    ).toContain("text/event-stream");
    const initialFrames = parseSseFrames(initialSse.text);
    const initialSseCheck = assertRestrictedSseFrames(
      initialFrames,
      "B4 restricted SSE initial",
    );
    const maxEventId = initialSseCheck.maxEventId;
    expect(maxEventId, "B4 restricted SSE 帧应带 event_id").toBeGreaterThan(0);
    expect(
      initialFrames.filter((frame) => String(frame.type) === "usage").length,
      "B4 restricted SSE 应包含 usage 帧（0/0 哨兵）",
    ).toBeGreaterThan(0);

    const configuredCursor =
      sseFixture.last_event_id !== undefined &&
      Number.isFinite(Number(sseFixture.last_event_id))
        ? Number(sseFixture.last_event_id)
        : maxEventId;
    expect(
      Number.isFinite(configuredCursor) && configuredCursor >= 0,
      "B4 restricted SSE 重连 cursor 必须是非负数字",
    ).toBe(true);
    const replayCursors = Array.from(
      new Set([0, configuredCursor, maxEventId]),
    );
    const replays: Array<{
      cursor: number;
      status: number;
      frames: Record<string, unknown>[];
      eventIds: number[];
      evidenceFile: string;
    }> = [];
    for (const replayCursor of replayCursors) {
      const replaySse = await recorder.call(request, apiUrl(env, ssePath), {
        method: "POST",
        headers: { ...baseSseHeaders, "Last-Event-ID": String(replayCursor) },
        data: sseFixture.body,
        timeoutMs: 60_000,
      });
      expect(
        replaySse.status,
        `B4 restricted SSE replay(cursor=${replayCursor}) 应 200：${replaySse.text.slice(0, 400)}`,
      ).toBe(200);
      expect(
        (replaySse.headers["content-type"] ?? "").toLowerCase(),
        `B4 restricted SSE replay(cursor=${replayCursor}) content-type 应为 text/event-stream`,
      ).toContain("text/event-stream");
      const replayFrames = parseSseFrames(replaySse.text);
      const replayCheck = assertRestrictedSseFrames(
        replayFrames,
        `B4 restricted SSE replay(cursor=${replayCursor})`,
        { cursor: replayCursor },
      );
      const evidenceFile = `restricted-sse-replay-${replayCursor}.json`;
      await writeG5dEvidenceJson(
        testInfo,
        "b4",
        evidenceFile,
        {
          cursor: replayCursor,
          status: replaySse.status,
          frames: replayFrames,
        },
        recorder,
      );
      replays.push({
        cursor: replayCursor,
        status: replaySse.status,
        frames: replayFrames,
        eventIds: replayCheck.eventIds,
        evidenceFile,
      });
    }
    expect(
      replays.length,
      "B4 至少一次 Last-Event-ID 重放（含 cursor=0）",
    ).toBeGreaterThan(0);

    // 5) 刷新 / 重连后 UI 仍不显示 `0 in / 0 out`，仍为受限展示。
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(frame.getByTestId("rdlens-target-shell")).toBeVisible({
      timeout: 90_000,
    });
    await expect(frame.getByTestId("rdlens-target-main")).toBeVisible({
      timeout: 30_000,
    });
    await openRestrictedConversation(frame, page, recorder);
    const domAfterReload = await captureDomEvidence(
      page,
      recorder,
      testInfo,
      "b4",
      frame,
      { label: "after-reload" },
    );
    assertNoZeroUsageLabel(domAfterReload.domText, "B4 after reload");
    expect(
      await frame.locator('[data-testid="chat-restricted-message"]').count(),
      "B4 刷新重连后受限提示仍应存在",
    ).toBeGreaterThan(0);

    const sseInitialEvidence = await writeG5dEvidenceJson(
      testInfo,
      "b4",
      "restricted-sse-initial.json",
      { status: initialSse.status, frames: initialFrames },
      recorder,
    );
    const detailEvidence = await writeG5dEvidenceJson(
      testInfo,
      "b4",
      "restricted-detail.json",
      detail.json,
      recorder,
    );
    const lookupEvidence = await writeG5dEvidenceJson(
      testInfo,
      "b4",
      "restricted-lookup.json",
      lookup.json,
      recorder,
    );

    recorder.setSummary({
      restrictedSessionId,
      titleText,
      restrictedHintCount: restrictedHint.length,
      detailStatus: detail.status,
      detailUsageValues: detailUsage.values,
      detailModelCallsPaths: modelCallsPaths,
      detailRestrictedRows: restrictedRows.length,
      lookupStatus: lookup.status,
      lookupUsageValues: lookupUsage.values,
      sseStatus: initialSse.status,
      sseFrameTypes: initialFrames.map((frame) => frame.type),
      sseEventIds: initialSseCheck.eventIds,
      initialMaxEventId: maxEventId,
      replays: replays.map((replay) => ({
        cursor: replay.cursor,
        status: replay.status,
        frameTypes: replay.frames.map((frame) => frame.type),
        eventIds: replay.eventIds,
        evidenceFile: replay.evidenceFile,
      })),
      evidenceFiles: [
        sseInitialEvidence,
        ...replays.map((replay) => replay.evidenceFile),
        detailEvidence,
        lookupEvidence,
      ],
      reloadedDomZeroLabel: !/0\s*in\s*\/\s*0\s*out/i.test(
        domAfterReload.domText,
      ),
    });
  });
});

test("B5 撤权/冻结版本/consent 变化后 resume → 拒绝/零发送", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(480_000);
  await withG5d(page, request, testInfo, "b5", async (ctx) => {
    const { recorder, lifecycle, host } = ctx;
    const { frame, token } = host;
    const noteId = requireG5dValue(
      env.b5NoteId,
      "RD_E2E_G5D_B5_NOTE_ID",
      "B5 真实笔记（备注/Writing 草稿）",
    );
    const modelId = requireG5dValue(
      env.b5ModelId,
      "RD_E2E_G5D_B5_MODEL_ID",
      "B5 真实模型（必须选定后才能验证 resume）",
    );
    // G5-C 契约：model_execution_revision 漂移在 resume 入口不拦截，而是用冻结
    // plan 旧 revision 创建新 Generation/Job；dispatcher 发送前才失败（HTTP 202）。
    // Note/Source/consent 漂移在 resume 入口同步稳定拒绝（非 2xx、零新 job）。
    const isModelRevisionAsync =
      env.b5Mode === "freeze_version" &&
      env.b5FreezeKind === "model_execution_revision";
    // G5-D B5：source 撤权/冻结 source_version 必须由真实左栏范围控件把同一
    // source 绑定进 composer base_scope（writing-client 不发送独立 source_scope
    // 字段；全局写作 scope 由冻结 composer 的 base_scope.source_ids 决定）。
    const b5NeedsSourceScope =
      env.b5Mode === "revoke_source" ||
      (env.b5Mode === "freeze_version" &&
        env.b5FreezeKind === "source_version");
    const b5ScopedSourceId = b5NeedsSourceScope
      ? requireG5dValue(
          env.b5SourceId ?? env.sourceId,
          "RD_E2E_G5D_B5_SOURCE_ID（或 RD_E2E_G5D_SOURCE_ID）",
          "B5 撤权/冻结版本源范围声明",
        )
      : null;
    const b5SourceScopeSelected = b5ScopedSourceId !== null;
    const b5SourceId = b5ScopedSourceId ?? env.b5SourceId ?? env.sourceId;
    if (b5ScopedSourceId !== null) {
      await selectSourceScope(frame, env, recorder, b5ScopedSourceId);
    }
    await selectModelAndConsent(frame, page, env, recorder, modelId);

    // 打开真实 writing 入口并进入 compose 对话框。
    await closeRightPaneIfOpen(frame);
    await frame.getByTestId("rdlens-target-outcomes-trigger").click();
    await expect(frame.getByTestId("rdlens-target-outcomes-panel")).toBeVisible(
      {
        timeout: 20_000,
      },
    );
    await expect(frame.getByTestId(`note-catalog-row-${noteId}`)).toBeVisible({
      timeout: 30_000,
    });
    await frame.getByTestId(`note-open-${noteId}`).click();
    await expect(frame.getByTestId("note-editor")).toBeVisible({
      timeout: 20_000,
    });
    const writeFull = frame.getByTestId("note-editor-write-full");
    await expect(writeFull).toBeVisible({ timeout: 20_000 });
    await expect(writeFull).toBeEnabled({ timeout: 30_000 });
    await writeFull.click();
    await expect(frame.getByTestId("writing-compose-dialog")).toBeVisible({
      timeout: 20_000,
    });

    const resumeButton = frame.getByTestId("writing-resume-job");
    const isWritingPost = (resp: Response): boolean => {
      if (resp.request().method() !== "POST") return false;
      try {
        return new URL(resp.url()).pathname.endsWith("/writing");
      } catch {
        return false;
      }
    };

    // 可续跑入口只在 compose 的 stage=error/cancelled 且 resumeJobId 非空时出现；
    // fresh 挂载的 compose 不会恢复 resumeJobId（use-writing-compose 只恢复
    // recovery notice，不恢复 submission），因此本轮统一在未变更权限前用同一
    // 真实 UI 自建基线失败任务；绝不把“撤权后的 resume 点击”回退成 writing-send。
    const baselinePreparation = "fresh-self-built-failed-job";
    let baselineJobId: string | null = null;
    let baselineJobStatus: string | null = null;
    await expect(
      resumeButton,
      "B5 前置：fresh compose 不应预置 writing-resume-job（本轮不依赖预置 resume fixture）",
    ).toBeHidden({ timeout: 5_000 });
    const query = frame.getByTestId("writing-query");
    await expect(query).toBeVisible({ timeout: 20_000 });
    await query.fill(`G5-D B5 预置失败分段任务 ${randomUUID().slice(0, 8)}`);
    const baselineSend = frame.getByTestId("writing-send");
    await expect(baselineSend).toBeVisible({ timeout: 20_000 });
    await expect(baselineSend).toBeEnabled({ timeout: 45_000 });
    const baselineJobsBefore = await getJobs(ctx, token);
    const baselineResponsePromise = page
      .waitForResponse(isWritingPost, { timeout: 120_000 })
      .catch(() => null);
    recorder.mark("b5-baseline-send-clicked");
    await baselineSend.click();
    const baselineResponse = await baselineResponsePromise;
    if (baselineResponse === null) {
      throw new Error(
        "B5 前置失败：点击基线写作发送后未出现 POST .../writing 响应（需真实后端与 B5 模型/fixture）",
      );
    }
    const baselineStatus = baselineResponse.status();
    const baselineBody = await responseJson(baselineResponse);
    const responseBaselineJobId = deepFindFirst(
      baselineBody,
      new Set(["job_id", "jobId"]),
    );
    recorder.mark("b5-baseline-submitted", {
      status: baselineStatus,
      baselineJobId: responseBaselineJobId,
    });
    expect(
      baselineStatus,
      "B5 前置基线写作必须被真实后端接受并创建分段任务",
    ).toBeGreaterThanOrEqual(200);
    expect(baselineStatus).toBeLessThan(300);
    const baselineJob = await waitForNewJob(
      ctx,
      token,
      baselineJobsBefore,
      responseBaselineJobId,
      page,
      30_000,
    );
    baselineJobId = baselineJob.jobId;
    recorder.mark("b5-baseline-job-resolved", {
      baselineJobId,
      fromResponseBody: responseBaselineJobId !== null,
    });

    const prep = await waitForFunction(
      page,
      async () => {
        const resume = frame.getByTestId("writing-resume-job");
        if (
          (await resume.isVisible().catch(() => false)) &&
          (await resume.isEnabled().catch(() => false))
        ) {
          return { kind: "resume" as const };
        }
        const answer = frame.getByTestId("writing-result-answer");
        if (await answer.isVisible().catch(() => false)) {
          return { kind: "completed" as const, text: "" };
        }
        for (const id of [
          "writing-submit-error",
          "writing-compose-error",
        ] as const) {
          const errorNode = frame.getByTestId(id);
          if (await errorNode.isVisible().catch(() => false)) {
            return {
              kind: "error" as const,
              text: await errorNode.innerText().catch(() => ""),
            };
          }
        }
        return null;
      },
      180_000,
      1_000,
      "B5 等待基线分段写作任务失败并出现 writing-resume-job",
    );
    if (prep.kind !== "resume") {
      throw new Error(
        `B5 真实前置未满足：基线写作任务未进入可续跑失败态（${prep.kind}${prep.text ? `: ${prep.text}` : ""}）。` +
          "B5 模型/fixture 必须让基线分段任务确定性 failed/cancelled；不得回退点击 writing-send 执行撤权后的 resume。",
      );
    }
    const terminal = await waitForJobStatus(
      ctx,
      token,
      baselineJobId,
      (status) => status === "failed" || status === "cancelled",
      page,
      90_000,
      "B5 等待基线 Job 终态 failed/cancelled",
    );
    baselineJobStatus = terminal.status;
    // 基线 job 在漂移前完成：usage 应为真实非负整数或缺失/未知，
    // 不得出现负数/非整数/伪造值；不能把未知当零。
    const baselineUsage = scanUsageNumbers(terminal.job);
    expect(
      baselineUsage.nonNumeric,
      `B5 基线 job usage 不得携带非数值：${JSON.stringify(baselineUsage.nonNumeric)}`,
    ).toEqual([]);
    for (const entry of baselineUsage.values) {
      expect(
        Number.isInteger(entry.value) && entry.value >= 0,
        `B5 基线 job usage 必须为非负整数或未知：${entry.path}=${String(entry.value)}`,
      ).toBe(true);
    }
    recorder.mark("b5-baseline-terminal", {
      baselineJobId,
      status: baselineJobStatus,
    });

    await expect(
      resumeButton,
      "B5 前置：compose 必须显示真实可续跑失败任务入口 writing-resume-job（不得回退 writing-send）",
    ).toBeVisible({ timeout: 20_000 });
    await expect(resumeButton).toBeEnabled({ timeout: 45_000 });
    expect(baselineJobId, "B5 真实自建基线必须解析到 job_id").not.toBeNull();
    expect(
      baselineJobStatus,
      "B5 真实自建基线必须进入 failed/cancelled 终态",
    ).toMatch(/^(failed|cancelled)$/);
    const domBeforeMutation = await captureDomEvidence(
      page,
      recorder,
      testInfo,
      "b5",
      frame,
      { label: "before-mutation" },
    );
    assertNoZeroUsageLabel(domBeforeMutation.domText, "B5 before mutation");
    recorder.mark("b5-resume-ready", {
      baselinePreparation,
      baselineJobId,
      baselineJobStatus,
    });

    // 基线之后建立 jobs/audit 快照，再触发漂移；后续只允许 resume 请求/拒绝，不允许新任务或自动重试。
    const jobsBefore = await getJobs(ctx, token);
    const auditBeforeSnapshot = await waitForStableAudit(
      ctx,
      token,
      "B5 baseline audit",
      page,
      45_000,
    );
    const auditBefore = auditBeforeSnapshot.events;
    expect(
      auditBeforeSnapshot.serverDateMs,
      "B5 基线审计响应必须提供 HTTP Date 服务端时间锚点（不得缺失/非法）",
    ).not.toBeNull();

    const mutationRequestedAtMs = Date.now();
    recorder.mark("b5-mutate-requested", { mutationRequestedAtMs });
    await lifecycle.mutate(env.b5Mode, {
      sourceId: b5SourceId,
      freezeKind: env.b5FreezeKind,
      freezeRevision: env.b5FreezeRevision,
      noteId: env.b5NoteId,
      modelId: env.b5ModelId,
    });
    recorder.mark("b5-mutated", { mode: env.b5Mode });

    const browserWritingFilter = (record: HttpRecord): boolean =>
      record.phase === "request" &&
      record.source === "browser" &&
      record.method === "POST" &&
      record.path.endsWith("/writing");
    const beforeBrowserWriting =
      recorder.records.filter(browserWritingFilter).length;
    const writingResponsePromise = page
      .waitForResponse(isWritingPost, { timeout: 60_000 })
      .then((response) => ({ kind: "response" as const, response }))
      .catch(() => null);
    const consentDialogPromise = frame
      .getByTestId("egress-consent-dialog")
      .waitFor({ state: "visible", timeout: 60_000 })
      .then(() => ({ kind: "dialog" as const }))
      .catch(() => null);
    recorder.mark("b5-resume-clicked");
    await resumeButton.click();
    const outcome = await Promise.race([
      writingResponsePromise,
      consentDialogPromise,
    ]);
    if (outcome === null) {
      throw new Error(
        "B5: 点击 writing-resume-job 后既无 POST .../writing 响应也无 consent 对话框",
      );
    }
    let responseStatus: number | null = null;
    let responseCode: string | null = null;
    let domError: { code: string; testId: string | null } | null = null;
    let dialogBlocked = false;
    let asyncResume = false;
    let asyncJobId: string | null = null;
    let asyncJobStatus: string | null = null;
    let asyncJobFailureCode: string | null = null;
    if (outcome.kind === "dialog") {
      expect(
        env.b5Mode,
        "B5: 只有 consent 漂移允许由 UI 同意闸门零发送阻断 resume",
      ).toBe("invalidate_consent");
      await sleep(page, 1_200);
      expect(
        recorder.records.filter(browserWritingFilter).length,
        "B5 consent 对话框阻断时不得已发送 resume POST .../writing",
      ).toBe(beforeBrowserWriting);
      const dialog = frame.getByTestId("egress-consent-dialog");
      await dialog.getByTestId("egress-consent-cancel").click();
      await expect(dialog).toBeHidden({ timeout: 10_000 });
      dialogBlocked = true;
      recorder.mark("b5-consent-dialog-blocked-resume");
    } else {
      const response = outcome.response;
      responseStatus = response.status();
      const body = await responseJson(response);
      responseCode = responseErrorCodeFromJson(body);
      if (isG5dB5RetryableEnvironmentFailure(responseStatus, responseCode)) {
        throw new Error(
          `B5 resume 返回可重试环境/依赖故障（HTTP ${responseStatus}, code ${String(responseCode)}），` +
            "不得计为漂移稳定拒绝；需恢复依赖后重跑：" +
            briefResponse(response, recorder),
        );
      }
      if (responseStatus >= 400) {
        if (isModelRevisionAsync) {
          throw new Error(
            "B5 model_execution_revision 按 G5-C 契约应返回 202 新 job 后发送前失败，" +
              `实际 HTTP ${responseStatus}：${briefResponse(response, recorder)}`,
          );
        }
        expect(
          g5dWritingResumeSyncStatusAllowed(
            responseStatus,
            env.b5Mode,
            env.b5FreezeKind,
          ),
          `B5 漂移拒绝状态不符合 G5-C 契约（note_version 必须 409）；` +
            `实际 HTTP ${responseStatus}, code ${String(responseCode)}：${briefResponse(response, recorder)}`,
        ).toBe(true);
        domError = await waitVisibleErrorDom(frame, page, 30_000);
        stableErrorAssertion(
          responseCode,
          domError.code,
          "B5",
          g5dWritingResumeSyncAllowlist(env.b5Mode, env.b5FreezeKind),
        );
        recorder.mark("b5-rejected", {
          status: responseStatus,
          responseCode,
          domCode: domError.code,
          domTestId: domError.testId,
        });
      } else if (responseStatus >= 200 && responseStatus < 300) {
        expect(
          isModelRevisionAsync,
          "B5: 按 G5-C 契约只有 model_execution_revision 漂移允许 resume 返回 2xx 异步创建新 Job",
        ).toBe(true);
        expect(
          responseStatus,
          "B5 model_execution_revision resume 按 G5-C 契约应返回 HTTP 202",
        ).toBe(202);
        expect(responseCode, "B5 异步 202 响应不得携带稳定拒绝码").toBeNull();
        asyncResume = true;
        const responseJobId = deepFindFirst(body, new Set(["job_id", "jobId"]));
        expect(
          responseJobId,
          "B5 异步 202 resume 响应必须返回新 job_id",
        ).not.toBeNull();
        const created = await waitForNewJob(
          ctx,
          token,
          jobsBefore,
          responseJobId,
          page,
          30_000,
        );
        asyncJobId = created.jobId;
        expect(asyncJobId, "B5 异步续跑必须创建与基线不同的新 job").not.toBe(
          baselineJobId,
        );
        expect(
          jobsBefore.some((job) => jobIdOf(job) === asyncJobId),
          "B5 异步续跑返回的 job 必须是基线快照之后的新 job",
        ).toBe(false);
        const terminal = await waitForJobStatus(
          ctx,
          token,
          asyncJobId,
          (status) => TERMINAL_JOB_STATUSES.has(status),
          page,
          120_000,
          "B5 等待 model_execution_revision 新 Job 终态",
        );
        asyncJobStatus = terminal.status;
        expect(
          asyncJobStatus,
          "B5 model_execution_revision 新 Job 必须为 failed（发送前失败、零外发）",
        ).toBe("failed");
        asyncJobFailureCode = jobFailureCode(terminal.job);
        expect(
          asyncJobFailureCode,
          "B5 model_execution_revision 新 Job 必须有稳定失败码",
        ).not.toBeNull();
        expect(
          G5_WRITING_ASYNC_FAILURE_CODES,
          `B5 model_execution_revision 新 Job 失败码 ${String(asyncJobFailureCode)} 不在 G5-C 允许集合`,
        ).toContain(asyncJobFailureCode);
        recorder.mark("b5-async-job-failed", {
          asyncJobId,
          asyncJobStatus,
          asyncJobFailureCode,
        });
        // 等终态审计（external_failed denied）落库后再建立 after 快照。
        await sleep(page, 1_500);
      } else {
        throw new Error(
          `B5 resume 返回非预期 HTTP 状态 ${responseStatus}：${briefResponse(response, recorder)}`,
        );
      }
    }

    await sleep(page, 2_000);
    const newWritingRequests = recorder.records
      .filter(browserWritingFilter)
      .slice(beforeBrowserWriting);
    expect(
      newWritingRequests.length,
      "B5 拒绝/零发送路径不得自动重试 resume POST .../writing",
    ).toBe(dialogBlocked ? 0 : 1);

    let resumeHeader: string | null = null;
    let resumeContextMode: string | null = null;
    if (!dialogBlocked) {
      const resumeRequest = newWritingRequests[0];
      expect(resumeRequest, "B5 必须捕获真实 resume POST 请求").toBeDefined();
      const headers = resumeRequest?.requestHeaders ?? {};
      resumeHeader = headers["x-research-writing-resume"] ?? null;
      resumeContextMode = headers["x-research-writing-context"] ?? null;
      expect(
        resumeHeader,
        "B5 resume 请求必须携带 X-Research-Writing-Resume: <failed_job_id>",
      ).not.toBeNull();
      expect(
        resumeHeader ?? "",
        "B5 X-Research-Writing-Resume 必须为 job_<id>",
      ).toMatch(/^job_[A-Za-z0-9_-]+$/);
      expect(
        resumeContextMode,
        "B5 resume 必须声明 X-Research-Writing-Context: v1（禁止 auto 降级）",
      ).toBe("v1");
      if (baselineJobId !== null) {
        expect(resumeHeader, "B5 resume 头应指向基线失败 job").toBe(
          baselineJobId,
        );
      }
    }

    const jobsAfter = await getJobs(ctx, token);
    const newJobs = jobsAfter.filter(
      (job) => !new Set(jobsBefore.map(jobIdentity)).has(jobIdentity(job)),
    );
    if (asyncResume) {
      expect(
        newJobs.map(jobIdOf).filter((id): id is string => id !== null),
        "B5 model_execution_revision 异步 resume 只允许创建 1 个新 Job（该 job）",
      ).toEqual([asyncJobId]);
    } else {
      expect(newJobs, "B5 漂移后 resume 零发送/拒绝不得创建任务").toEqual([]);
    }

    await sleep(page, 500);
    const auditAfterSnapshot = await waitForStableAudit(
      ctx,
      token,
      "B5 post audit",
      page,
      45_000,
    );
    const afterEvents = auditAfterSnapshot.events;
    // 基线 job 的晚到事件只允许限定在变更前且不晚于基线快照时间锚点内，
    // 且必须显式校验不含正 usage；不得按 job_id 整体剔除，否则变更后绑定
    // 基线 job 的失败/usage 事件会被隐藏。
    const partition = partitionB5AuditEvents({
      before: auditBefore,
      after: afterEvents,
      baselineJobIds: [baselineJobId, resumeHeader],
      mutationRequestedAtMs,
      serverSnapshotObservedAtMs: auditBeforeSnapshot.serverDateMs,
    });
    expect(
      partition.serverSnapshotAnchorMs,
      "B5 基线审计服务端时间锚点必须可用（HTTP Date 或基线事件 created_at）",
    ).not.toBeNull();
    const added = partition.added;
    const lateBaselineAuditEvents = partition.lateBaseline;
    const lateBaselineUsage = auditUsageScan(lateBaselineAuditEvents);
    expect(
      lateBaselineUsage.positive,
      `B5 晚到基线审计事件不得含正 usage：${JSON.stringify(lateBaselineAuditEvents)}`,
    ).toEqual([]);
    expect(
      lateBaselineUsage.nonNumeric,
      `B5 晚到基线审计事件不得含非数值 usage：${JSON.stringify(lateBaselineUsage.nonNumeric)}`,
    ).toEqual([]);
    for (const lateEvent of lateBaselineAuditEvents) {
      const lateCreatedAtMs = parseAuditCreatedAtMs(lateEvent.created_at);
      expect(
        lateCreatedAtMs,
        `B5 晚到基线审计事件必须有可解析 created_at：${JSON.stringify(lateEvent)}`,
      ).not.toBeNull();
      expect(
        lateCreatedAtMs as number,
        "B5 晚到基线审计事件必须早于变更请求时刻",
      ).toBeLessThan(mutationRequestedAtMs);
      expect(
        lateCreatedAtMs as number,
        "B5 晚到基线审计事件必须不晚于服务端时间锚点",
      ).toBeLessThanOrEqual(partition.serverSnapshotAnchorMs as number);
    }
    let asyncDeniedEvents: AuditEvent[] = [];
    let jobAuditEvents: AuditEvent[] = [];
    if (asyncResume) {
      const asyncJobIdValue = asyncJobId as string;
      const forbiddenAsyncAudit = added.filter((event) => {
        const type = String(event.event_type ?? "");
        if (type !== "external_failed") return true;
        if (String(event.status ?? "") !== "denied") return true;
        if (eventJobId(event) !== asyncJobIdValue) return true;
        const code = isRecord(event.detail)
          ? trimmedString(event.detail.failure_code)
          : null;
        return (
          code === null ||
          !(G5_WRITING_ASYNC_FAILURE_CODES as readonly string[]).includes(code)
        );
      });
      expect(
        forbiddenAsyncAudit,
        `B5 model_execution_revision 异步失败只允许绑定新 job 的 external_failed denied：${JSON.stringify(forbiddenAsyncAudit)}`,
      ).toEqual([]);
      asyncDeniedEvents = added.filter(
        (event) =>
          event.event_type === "external_failed" &&
          event.status === "denied" &&
          eventJobId(event) === asyncJobIdValue,
      );
      expect(
        asyncDeniedEvents.length,
        "B5 model_execution_revision 异步失败应有绑定新 job 的 external_failed denied 审计",
      ).toBeGreaterThan(0);
      const jobAudit = await fetchAudit(
        recorder,
        request,
        token,
        { event_types: ["job.failed"], job_id: asyncJobIdValue, limit: 200 },
        "B5 async job.failed audit",
      );
      jobAuditEvents = (jobAudit.json?.events ?? []).filter(
        (event) =>
          event.event_type === "job.failed" &&
          eventJobId(event) === asyncJobIdValue,
      );
      expect(
        jobAuditEvents.length,
        "B5 model_execution_revision 异步失败应有唯一绑定新 job 的 job.failed 审计",
      ).toBe(1);
      expect(
        String(jobAuditEvents[0]?.status ?? ""),
        "B5 新 job 的 job.failed 审计 status 必须为 failed",
      ).toBe("failed");
      const jobAuditCode = isRecord(jobAuditEvents[0]?.detail)
        ? trimmedString(jobAuditEvents[0]?.detail?.failure_code)
        : null;
      expect(
        G5_WRITING_ASYNC_FAILURE_CODES,
        `B5 新 job 的 job.failed detail.failure_code 必须为发送前稳定码，实际 ${String(jobAuditCode)}`,
      ).toContain(jobAuditCode);
    } else {
      const forbiddenAudit = added.filter((event) => {
        const type = String(event.event_type ?? "");
        if (type === "external_failed")
          return String(event.status ?? "") !== "denied";
        return !["external_failed"].includes(type);
      });
      expect(
        forbiddenAudit,
        `B5 漂移拒绝后不得出现外发/成功审计：${JSON.stringify(forbiddenAudit)}`,
      ).toEqual([]);
    }
    const addedUsage = auditUsageScan(added);
    expect(
      addedUsage.positive,
      "B5 新增审计事件 token_usage 不得为正数（已排除基线 job 晚到事件）",
    ).toEqual([]);
    expect(
      addedUsage.nonNumeric,
      `B5 新增审计事件 token_usage 不得为非数值：${JSON.stringify(addedUsage.nonNumeric)}`,
    ).toEqual([]);

    const dom = await captureDomEvidence(
      page,
      recorder,
      testInfo,
      "b5",
      frame,
      { label: "after-resume" },
    );
    assertNoZeroUsageLabel(dom.domText, "B5");

    recorder.setSummary({
      mode: env.b5Mode,
      noteId,
      modelId,
      b5SourceId,
      b5SourceScopeSelected,
      baselinePreparation,
      baselineJobId,
      baselineJobStatus,
      resumeHeader,
      resumeContextMode,
      dialogBlocked,
      responseStatus,
      responseCode,
      domError,
      asyncResume,
      asyncJobId,
      asyncJobStatus,
      asyncJobFailureCode,
      asyncDeniedEvents,
      jobAuditEvents,
      lateBaselineAuditEvents,
      mutationRequestedAtMs,
      serverSnapshotLatestMs: partition.serverSnapshotLatestMs,
      serverSnapshotObservedAtMs: partition.serverSnapshotObservedAtMs,
      serverSnapshotAnchorMs: partition.serverSnapshotAnchorMs,
      lateBaselineLatestMs: partition.lateBaselineLatestMs,
      lateBaselineUsage,
      addedUsage,
      writingRequestsDelta: newWritingRequests.length,
      newJobs: newJobs.length,
      addedAuditEvents: added,
    });
  });
});
