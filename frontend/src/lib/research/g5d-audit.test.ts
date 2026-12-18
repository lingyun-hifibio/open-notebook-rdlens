import { describe, expect, it, vi } from "vitest";

import {
  auditEventKey,
  auditEventJobId,
  auditUsageScan,
  newAuditEvents,
  parseAuditCreatedAtMs,
  partitionB5AuditEvents,
  waitForStableAuditEvents,
  type G5dAuditEvent,
} from "./g5d-audit";

function event(overrides: Partial<G5dAuditEvent>): G5dAuditEvent {
  return {
    id: "evt_1",
    event_type: "job.failed",
    status: "failed",
    job_id: "job_base",
    created_at: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

const T0 = Date.parse("2026-12-18T10:00:00.000Z");
const T5 = Date.parse("2026-12-18T10:00:05.000Z");
const T6 = Date.parse("2026-12-18T10:00:06.000Z");
const T10 = Date.parse("2026-12-18T10:00:10.000Z");

describe("g5d-audit identity/timestamp helpers", () => {
  it("优先使用事件 id，缺失时用复合身份", () => {
    expect(auditEventKey(event({ id: "e1" }))).toBe("id:e1");
    expect(
      auditEventKey(
        event({
          id: null,
          event_type: "job.failed",
          status: "failed",
          job_id: "job_x",
          request_id: "req_1",
          created_at: "2026-12-18T10:00:00.000Z",
        }),
      ),
    ).toBe("composite|job.failed|failed|job_x|req_1|2026-12-18T10:00:00.000Z");
  });

  it("newAuditEvents 只返回快照之后的新事件", () => {
    const before = [event({ id: "e1" }), event({ id: "e2" })];
    const after = [event({ id: "e1" }), event({ id: "e3" })];
    expect(newAuditEvents(before, after).map((item) => item.id)).toEqual([
      "e3",
    ]);
  });

  it("auditEventJobId 兼容顶层与 detail 内 job_id/jobId", () => {
    expect(auditEventJobId(event({ job_id: "job_top" }))).toBe("job_top");
    expect(
      auditEventJobId(
        event({ job_id: null, detail: { job_id: "job_detail" } }),
      ),
    ).toBe("job_detail");
    expect(
      auditEventJobId(event({ job_id: null, detail: { jobId: "job_camel" } })),
    ).toBe("job_camel");
    expect(auditEventJobId(event({ job_id: null, detail: {} }))).toBeNull();
  });

  it("parseAuditCreatedAtMs 解析 ISO、秒/毫秒 epoch；缺失/非法返回 null", () => {
    expect(parseAuditCreatedAtMs("2026-12-18T10:00:00.000Z")).toBe(T0);
    expect(parseAuditCreatedAtMs(T0)).toBe(T0);
    expect(parseAuditCreatedAtMs(T0 / 1000)).toBe(T0);
    expect(parseAuditCreatedAtMs(String(T0 / 1000))).toBe(T0);
    expect(parseAuditCreatedAtMs("")).toBeNull();
    expect(parseAuditCreatedAtMs("not-a-date")).toBeNull();
    expect(parseAuditCreatedAtMs(null)).toBeNull();
  });
});

describe("partitionB5AuditEvents (BLK-1 基线事件窄化)", () => {
  const before = [
    event({ id: "base1", created_at: new Date(T0).toISOString() }),
    event({ id: "base2", created_at: new Date(T5).toISOString() }),
  ];

  it("只把变更前创建的基线 job 晚到事件划为 lateBaseline", () => {
    const late = event({
      id: "late",
      job_id: "job_base",
      created_at: new Date(T5 - 1_000).toISOString(),
    });
    const after = [
      ...before,
      late,
      event({
        id: "new-other",
        job_id: "job_other",
        created_at: new Date(T10 + 1_000).toISOString(),
      }),
    ];
    const partition = partitionB5AuditEvents({
      before,
      after,
      baselineJobIds: ["job_base", null],
      mutationRequestedAtMs: T10,
    });
    expect(partition.lateBaseline.map((item) => item.id)).toEqual(["late"]);
    expect(partition.added.map((item) => item.id)).toEqual(["new-other"]);
    expect(partition.serverSnapshotLatestMs).toBe(T5);
    expect(partition.serverSnapshotObservedAtMs).toBeNull();
    expect(partition.serverSnapshotAnchorMs).toBe(T5);
    expect(partition.baselineJobIds).toEqual(["job_base"]);
    expect(partition.lateBaselineLatestMs).toBe(T5 - 1_000);
  });

  it("修前 FAIL/修后 PASS：变更后绑定基线 job 的失败事件绝不能被 job_id 隐藏", () => {
    // 旧实现 withoutBaselineJobEvents 按 job_id 全量剔除，会把下面的
    // post-mutation 失败/usage 事件吞掉并假通过。
    const postMutationBaselineEvent = event({
      id: "post-mutation-baseline",
      job_id: "job_base",
      status: "failed",
      created_at: new Date(T10 + 500).toISOString(),
      token_usage: 7,
      detail: { failure_code: "writing_segment_not_sent" },
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, postMutationBaselineEvent],
      baselineJobIds: ["job_base", "job_base"],
      mutationRequestedAtMs: T10,
    });
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added.map((item) => item.id)).toEqual([
      "post-mutation-baseline",
    ]);
  });

  it("变更时刻判断为边界：created_at 等于变更时刻的基线事件留在 added（fail-closed）", () => {
    const boundaryEvent = event({
      id: "at-boundary",
      job_id: "job_base",
      created_at: new Date(T10).toISOString(),
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, boundaryEvent],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10,
    });
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added).toEqual([boundaryEvent]);
  });

  it("缺失/非法 created_at 的基线 job 新事件 fail-closed 进入 added", () => {
    const noTimestamp = event({
      id: "no-ts",
      job_id: "job_base",
      created_at: null,
    });
    const invalidTimestamp = event({
      id: "bad-ts",
      job_id: "job_base",
      created_at: "garbage",
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, noTimestamp, invalidTimestamp],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10,
    });
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added).toEqual([noTimestamp, invalidTimestamp]);
  });

  it("无服务端时间锚点时 fail-closed：基线 job 的新事件全部留在 added", () => {
    const partition = partitionB5AuditEvents({
      before: [event({ id: "no-anchor", created_at: null })],
      after: [
        event({ id: "no-anchor", created_at: null }),
        event({
          id: "old-baseline",
          job_id: "job_base",
          created_at: new Date(T0).toISOString(),
        }),
      ],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10,
    });
    expect(partition.serverSnapshotLatestMs).toBeNull();
    expect(partition.serverSnapshotObservedAtMs).toBeNull();
    expect(partition.serverSnapshotAnchorMs).toBeNull();
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added.map((item) => item.id)).toEqual(["old-baseline"]);
  });

  it("快照 HTTP Date 头可作服务端锚点：空 before 也接受不晚于观察时刻的基线晚到事件", () => {
    const covered = event({
      id: "covered",
      job_id: "job_base",
      created_at: new Date(T5).toISOString(),
    });
    const beyond = event({
      id: "beyond",
      job_id: "job_base",
      created_at: new Date(T5 + 1_000).toISOString(),
    });
    const partition = partitionB5AuditEvents({
      before: [],
      after: [covered, beyond],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10,
      serverSnapshotObservedAtMs: T5,
    });
    expect(partition.serverSnapshotLatestMs).toBeNull();
    expect(partition.serverSnapshotObservedAtMs).toBe(T5);
    expect(partition.serverSnapshotAnchorMs).toBe(T5);
    expect(partition.lateBaseline.map((item) => item.id)).toEqual(["covered"]);
    expect(partition.added.map((item) => item.id)).toEqual(["beyond"]);
  });

  it("快照之后、锚点之前落库的基线事件仍属 lateBaseline；晚于锚点即使早于变更请求也留在 added", () => {
    const afterSnapshot = event({
      id: "after-snapshot",
      job_id: "job_base",
      created_at: new Date(T6 + 500).toISOString(),
    });
    const covered = event({
      id: "covered-by-observed-date",
      job_id: "job_base",
      created_at: new Date(T6 - 500).toISOString(),
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, afterSnapshot, covered],
      baselineJobIds: [null, "job_base"],
      mutationRequestedAtMs: T10,
      serverSnapshotObservedAtMs: T6,
    });
    expect(partition.serverSnapshotLatestMs).toBe(T5);
    expect(partition.serverSnapshotAnchorMs).toBe(T6);
    expect(partition.lateBaseline.map((item) => item.id)).toEqual([
      "covered-by-observed-date",
    ]);
    expect(partition.added.map((item) => item.id)).toEqual(["after-snapshot"]);
  });

  it("锚点不受无 usage 校验绕过：晚于锚点的基线失败事件留在 added，usage 扫描同时拦截正数/非数值", () => {
    const delayedFailure = event({
      id: "delayed-baseline-failure",
      job_id: "job_base",
      status: "failed",
      created_at: new Date(T5 + 500).toISOString(),
      detail: { failure_code: "writing_segment_not_sent", token_usage: 9 },
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, delayedFailure],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10 + 60_000,
      serverSnapshotObservedAtMs: T5,
    });
    expect(partition.serverSnapshotAnchorMs).toBe(T5);
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added.map((item) => item.id)).toEqual([
      "delayed-baseline-failure",
    ]);
    expect(auditUsageScan(partition.added).positive).toHaveLength(1);
  });

  it("无 usage 的新增 job.failed/external_failed 不会被服务端锚点判为晚到基线事件", () => {
    const delayedFailure = event({
      id: "delayed-no-usage-failure",
      event_type: "external_failed",
      status: "failed",
      job_id: "job_base",
      created_at: new Date(T6 + 1).toISOString(),
      detail: { failure_code: "source_access_restricted" },
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, delayedFailure],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10,
      serverSnapshotObservedAtMs: T6,
    });
    expect(partition.serverSnapshotAnchorMs).toBe(T6);
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added.map((item) => item.id)).toEqual([
      "delayed-no-usage-failure",
    ]);
    const usage = auditUsageScan(partition.added);
    expect(usage.positive).toEqual([]);
    expect(usage.nonNumeric).toEqual([]);
  });

  it("非数值 usage 在 lateBaseline 与 added 两侧都可被 auditUsageScan 拦截", () => {
    const lateWithStringUsage = event({
      id: "late-string-usage",
      job_id: "job_base",
      created_at: new Date(T5 + 500).toISOString(),
      detail: { token_usage: { input_tokens: "2" } },
    });
    const addedWithStringUsage = event({
      id: "added-string-usage",
      job_id: "job_other",
      created_at: new Date(T6 + 500).toISOString(),
      detail: { token_usage: { output_tokens: "3" } },
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, lateWithStringUsage, addedWithStringUsage],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T10,
      serverSnapshotObservedAtMs: T6,
    });
    expect(auditUsageScan(partition.lateBaseline).nonNumeric).toHaveLength(1);
    expect(auditUsageScan(partition.added).nonNumeric).toHaveLength(1);
  });

  it("客户端时钟回拨导致 created_at 不早于变更请求时刻时，基线晚到事件也留在 added", () => {
    const oldBaseline = event({
      id: "clock-skew-backward",
      job_id: "job_base",
      created_at: new Date(T5).toISOString(),
    });
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, oldBaseline],
      baselineJobIds: ["job_base"],
      mutationRequestedAtMs: T5 - 1_000,
      serverSnapshotObservedAtMs: T6,
    });
    expect(partition.lateBaseline).toEqual([]);
    expect(partition.added.map((item) => item.id)).toEqual([
      "clock-skew-backward",
    ]);
  });

  it("auditUsageScan 忽略合法结算字段，但拦截真实 usage 正数与非数值字段", () => {
    const clean = auditUsageScan([
      event({
        id: "clean",
        detail: {
          estimated_input_tokens: 50,
          charged_tokens: 20,
          reserved_tokens: 0,
          provider_input_tokens: 12,
        },
      }),
    ]);
    expect(clean.values).toEqual([]);
    expect(clean.positive).toEqual([]);
    expect(clean.nonNumeric).toEqual([]);
    const dirty = auditUsageScan([
      event({ id: "positive", token_usage: { input_tokens: 3 } }),
      event({ id: "string", token_usage: { output_tokens: "2" } }),
    ]);
    expect(dirty.positive.map((item) => item.path)).toEqual([
      "$[0].token_usage.input_tokens",
    ]);
    expect(dirty.nonNumeric.map((item) => item.path)).toEqual([
      "$[1].token_usage.output_tokens",
    ]);
  });
});

describe("waitForStableAuditEvents (BLK-2 审计稳定性 fail-closed)", () => {
  it("连续快照身份一致后返回事件", async () => {
    let clock = 0;
    const snapshots = [
      [event({ id: "e1" })],
      [event({ id: "e1" })],
      [event({ id: "e1" })],
    ];
    let index = 0;
    const capture = vi.fn(
      async () => snapshots[Math.min(index++, snapshots.length - 1)],
    );
    const result = await waitForStableAuditEvents({
      timeoutMs: 5_000,
      pollIntervalMs: 1_000,
      capture,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(result.map((item) => item.id)).toEqual(["e1"]);
    expect(capture).toHaveBeenCalledTimes(3);
  });

  it("修前 FAIL/修后 PASS：超时必须抛错而不是静默返回不稳定快照", async () => {
    let clock = 0;
    let counter = 0;
    const onTimeout = vi.fn();
    const capture = vi.fn(async () => {
      counter += 1;
      return [event({ id: `changing-${counter}` })];
    });
    await expect(
      waitForStableAuditEvents({
        timeoutMs: 3_000,
        pollIntervalMs: 1_000,
        capture,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        onTimeout,
      }),
    ).rejects.toThrow("未稳定");
    expect(capture).toHaveBeenCalledTimes(3);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout.mock.calls[0]?.[0]).toMatchObject({
      samples: 3,
      timeoutMs: 3_000,
    });
  });

  it("自定义 keyOf 被实际使用：只按事件 id 判稳时，status 变化不阻止返回", async () => {
    let clock = 0;
    let status = "running";
    const capture = vi.fn(async () => {
      status = status === "running" ? "failed" : "running";
      return [event({ id: "e1", status })];
    });
    const result = await waitForStableAuditEvents({
      timeoutMs: 5_000,
      pollIntervalMs: 1_000,
      capture,
      keyOf: (events) => events.map((item) => String(item.id)).join(","),
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(result.map((item) => item.id)).toEqual(["e1"]);
    expect(capture).toHaveBeenCalledTimes(3);
  });
});
