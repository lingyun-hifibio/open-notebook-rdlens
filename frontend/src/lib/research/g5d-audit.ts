/**
 * G5-D E2E 审计快照/基线事件分类的纯函数。
 *
 * 背景（质量复审 3 BLK-1/BLK-2；round-5 收紧服务端时间锚点）：
 * - 基线 job 的晚到审计事件不能按 job_id 整体剔除（会隐藏漂移后新增、
 *   仍绑定基线 job 的失败/usage）。这里只把同时满足「绑定基线 job」、
 *   「created_at 不晚于基线快照服务端时间锚点」、「created_at 严格早于
 *   B5 变更请求时刻」的事件归为晚到基线事件；其余一律留在 added。
 *   服务端时间锚点 = max(基线审计快照 HTTP Date 头, 快照事件最新 created_at)。
 *   无可用锚点或事件时间不可解析时 fail-closed，全部留在 added。
 * - 审计稳定等待超时必须抛错（fail-closed），不能静默返回不稳定快照。
 */

import { scanUsageNumbers, type UsageScan } from "./usage-scan";

export interface G5dAuditEvent {
  id?: unknown;
  event_type?: unknown;
  status?: unknown;
  job_id?: unknown;
  request_id?: unknown;
  detail?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

/** 审计事件稳定身份：优先服务端 id，否则组合不可变字段。 */
export function auditEventKey(event: G5dAuditEvent): string {
  if (event.id !== undefined && event.id !== null)
    return `id:${String(event.id)}`;
  return [
    "composite",
    String(event.event_type ?? ""),
    String(event.status ?? ""),
    String(event.job_id ?? ""),
    String(event.request_id ?? ""),
    String(event.created_at ?? ""),
  ].join("|");
}

export function newAuditEvents<T extends G5dAuditEvent>(
  before: readonly G5dAuditEvent[],
  after: readonly T[],
): T[] {
  const known = new Set(before.map(auditEventKey));
  return after.filter((event) => !known.has(auditEventKey(event)));
}

export function auditEventJobId(event: G5dAuditEvent): string | null {
  const top = trimmedString(event.job_id);
  if (top !== null) return top;
  if (isRecord(event.detail)) {
    return (
      trimmedString(event.detail.job_id) ?? trimmedString(event.detail.jobId)
    );
  }
  return null;
}

/**
 * 解析审计事件 `created_at` 为毫秒时间戳；无法解析/缺失返回 null。
 * 支持 ISO 字符串、数值 epoch（秒或毫秒）与纯数字字符串。
 */
export function parseAuditCreatedAtMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value >= 1e11 ? value : value * 1_000;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length === 0) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      return parseAuditCreatedAtMs(Number(text));
    }
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** 扫描审计事件数组中的 usage 字段（正数/非数值一律供调用方拒绝）。 */
export function auditUsageScan(events: readonly G5dAuditEvent[]): UsageScan {
  return scanUsageNumbers(events);
}

function positiveFiniteMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

export interface B5AuditPartition<T extends G5dAuditEvent> {
  /** 不得视为基线晚到事件的新增审计（含漂移后仍绑定基线 job 的事件）。 */
  readonly added: T[];
  /** 基线 job 的晚到事件：仅限变更前创建、且不晚于基线快照服务端时间锚点。 */
  readonly lateBaseline: T[];
  readonly baselineJobIds: string[];
  readonly mutationRequestedAtMs: number;
  /** 基线快照中已有审计事件的最新 created_at（服务端时间锚点），无则 null。 */
  readonly serverSnapshotLatestMs: number | null;
  /** 基线审计快照 HTTP 响应 Date 头对应的服务端时间，无则 null。 */
  readonly serverSnapshotObservedAtMs: number | null;
  /** 实际使用的服务端时间锚点 = max(observedAt, 快照事件最新 created_at)；无则 null。 */
  readonly serverSnapshotAnchorMs: number | null;
  readonly lateBaselineLatestMs: number | null;
}

/**
 * 按快照/双时间锚点窄化基线事件（BLK-1 + round-5）：
 * 1. 先按事件身份求出 `auditBefore` 之后的新事件；
 * 2. 只有同时满足「绑定基线 job」「created_at 不晚于服务端时间锚点」
 *    「created_at 严格早于变更请求时刻」的新事件才是晚到基线事件；
 *    服务端时间锚点 = max(基线快照 HTTP Date 头, 快照事件最新 created_at)；
 * 3. 缺失/不可解析 created_at、无可用服务端锚点、或超出锚点/变更时刻的，
 *    一律保留在 added 中（fail-closed，不会被隐藏）。客户端单调时钟即使
 *    回拨或前跳也不能放宽锚点判定。
 */
export function partitionB5AuditEvents<T extends G5dAuditEvent>(options: {
  before: readonly G5dAuditEvent[];
  after: readonly T[];
  baselineJobIds: ReadonlyArray<string | null | undefined>;
  mutationRequestedAtMs: number;
  serverSnapshotObservedAtMs?: number | null;
}): B5AuditPartition<T> {
  const baselineIds = Array.from(
    new Set(
      options.baselineJobIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  );
  const baselineIdSet = new Set(baselineIds);
  let serverSnapshotLatestMs: number | null = null;
  for (const event of options.before) {
    const createdMs = parseAuditCreatedAtMs(event.created_at);
    if (createdMs === null) continue;
    serverSnapshotLatestMs =
      serverSnapshotLatestMs === null
        ? createdMs
        : Math.max(serverSnapshotLatestMs, createdMs);
  }
  const serverSnapshotObservedAtMs = positiveFiniteMs(
    options.serverSnapshotObservedAtMs,
  );
  const anchorCandidates = [
    serverSnapshotLatestMs,
    serverSnapshotObservedAtMs,
  ].filter((value): value is number => value !== null);
  const serverSnapshotAnchorMs =
    anchorCandidates.length > 0 ? Math.max(...anchorCandidates) : null;
  const added: T[] = [];
  const lateBaseline: T[] = [];
  let lateBaselineLatestMs: number | null = null;
  for (const event of newAuditEvents(options.before, options.after)) {
    const jobId = auditEventJobId(event);
    const createdMs = parseAuditCreatedAtMs(event.created_at);
    const isLateBaseline =
      jobId !== null &&
      baselineIdSet.has(jobId) &&
      createdMs !== null &&
      serverSnapshotAnchorMs !== null &&
      createdMs <= serverSnapshotAnchorMs &&
      createdMs < options.mutationRequestedAtMs;
    if (isLateBaseline) {
      lateBaseline.push(event);
      lateBaselineLatestMs =
        lateBaselineLatestMs === null
          ? createdMs
          : Math.max(lateBaselineLatestMs, createdMs);
    } else {
      added.push(event);
    }
  }
  return {
    added,
    lateBaseline,
    baselineJobIds: baselineIds,
    mutationRequestedAtMs: options.mutationRequestedAtMs,
    serverSnapshotLatestMs,
    serverSnapshotObservedAtMs,
    serverSnapshotAnchorMs,
    lateBaselineLatestMs,
  };
}

export interface StableAuditWaitOptions<T extends G5dAuditEvent> {
  readonly timeoutMs: number;
  readonly pollIntervalMs?: number;
  readonly capture: () => Promise<T[]>;
  readonly keyOf?: (events: readonly T[]) => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly onTimeout?: (info: {
    events: T[];
    elapsedMs: number;
    samples: number;
    timeoutMs: number;
  }) => void;
}

/**
 * 连续采样事件身份集合一致（至少两次连续重复）才返回；超时必须抛错
 * （BLK-2 fail-closed），不允许把仍在变化/读取超时的审计快照当作「零新增」
 * 通过证据。返回后不提供观察窗口：调用方需自行用服务端时间锚点约束晚到事件。
 */
export async function waitForStableAuditEvents<T extends G5dAuditEvent>(
  options: StableAuditWaitOptions<T>,
): Promise<T[]> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const keyOf =
    options.keyOf ??
    ((events: readonly T[]) =>
      events.map(auditEventKey).slice().sort().join("\n"));
  const startedAt = now();
  const deadline = startedAt + options.timeoutMs;
  let previousKey: string | null = null;
  let stableSamples = 0;
  let samples = 0;
  let events: T[] = [];
  while (now() < deadline) {
    events = await options.capture();
    samples += 1;
    const key = keyOf(events);
    if (key === previousKey) {
      stableSamples += 1;
      if (stableSamples >= 2) return events;
    } else {
      stableSamples = 0;
      previousKey = key;
    }
    await sleep(options.pollIntervalMs ?? 1_000);
  }
  const elapsedMs = Math.max(0, now() - startedAt);
  options.onTimeout?.({
    events,
    elapsedMs,
    samples,
    timeoutMs: options.timeoutMs,
  });
  throw new Error(
    `G5-D 审计快照在 ${options.timeoutMs}ms 内未稳定（采样 ${samples} 次，` +
      `事件 ${events.length} 条）：按证据不足失败，不将不稳定快照作为通过证据`,
  );
}
