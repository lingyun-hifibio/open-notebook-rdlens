import { describe, expect, it, vi } from 'vitest'

import {
  auditEventKey,
  auditEventJobId,
  newAuditEvents,
  parseAuditCreatedAtMs,
  partitionB5AuditEvents,
  waitForStableAuditEvents,
  type G5dAuditEvent,
} from './g5d-audit'

function event(overrides: Partial<G5dAuditEvent>): G5dAuditEvent {
  return {
    id: 'evt_1',
    event_type: 'job.failed',
    status: 'failed',
    job_id: 'job_base',
    created_at: '2026-12-18T10:00:00.000Z',
    ...overrides,
  }
}

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const T5 = Date.parse('2026-12-18T10:00:05.000Z')
const T10 = Date.parse('2026-12-18T10:00:10.000Z')

describe('g5d-audit identity/timestamp helpers', () => {
  it('优先使用事件 id，缺失时用复合身份', () => {
    expect(auditEventKey(event({ id: 'e1' }))).toBe('id:e1')
    expect(
      auditEventKey(
        event({
          id: null,
          event_type: 'job.failed',
          status: 'failed',
          job_id: 'job_x',
          request_id: 'req_1',
          created_at: '2026-12-18T10:00:00.000Z',
        }),
      ),
    ).toBe('composite|job.failed|failed|job_x|req_1|2026-12-18T10:00:00.000Z')
  })

  it('newAuditEvents 只返回快照之后的新事件', () => {
    const before = [event({ id: 'e1' }), event({ id: 'e2' })]
    const after = [event({ id: 'e1' }), event({ id: 'e3' })]
    expect(newAuditEvents(before, after).map((item) => item.id)).toEqual(['e3'])
  })

  it('auditEventJobId 兼容顶层与 detail 内 job_id/jobId', () => {
    expect(auditEventJobId(event({ job_id: 'job_top' }))).toBe('job_top')
    expect(
      auditEventJobId(event({ job_id: null, detail: { job_id: 'job_detail' } })),
    ).toBe('job_detail')
    expect(
      auditEventJobId(event({ job_id: null, detail: { jobId: 'job_camel' } })),
    ).toBe('job_camel')
    expect(auditEventJobId(event({ job_id: null, detail: {} }))).toBeNull()
  })

  it('parseAuditCreatedAtMs 解析 ISO、秒/毫秒 epoch；缺失/非法返回 null', () => {
    expect(parseAuditCreatedAtMs('2026-12-18T10:00:00.000Z')).toBe(T0)
    expect(parseAuditCreatedAtMs(T0)).toBe(T0)
    expect(parseAuditCreatedAtMs(T0 / 1000)).toBe(T0)
    expect(parseAuditCreatedAtMs(String(T0 / 1000))).toBe(T0)
    expect(parseAuditCreatedAtMs('')).toBeNull()
    expect(parseAuditCreatedAtMs('not-a-date')).toBeNull()
    expect(parseAuditCreatedAtMs(null)).toBeNull()
  })
})

describe('partitionB5AuditEvents (BLK-1 基线事件窄化)', () => {
  const before = [
    event({ id: 'base1', created_at: new Date(T0).toISOString() }),
    event({ id: 'base2', created_at: new Date(T5).toISOString() }),
  ]

  it('只把变更前创建的基线 job 晚到事件划为 lateBaseline', () => {
    const late = event({
      id: 'late',
      job_id: 'job_base',
      created_at: new Date(T5 - 1_000).toISOString(),
    })
    const after = [
      ...before,
      late,
      event({
        id: 'new-other',
        job_id: 'job_other',
        created_at: new Date(T10 + 1_000).toISOString(),
      }),
    ]
    const partition = partitionB5AuditEvents({
      before,
      after,
      baselineJobIds: ['job_base', null],
      mutationRequestedAtMs: T10,
    })
    expect(partition.lateBaseline.map((item) => item.id)).toEqual(['late'])
    expect(partition.added.map((item) => item.id)).toEqual(['new-other'])
    expect(partition.serverSnapshotLatestMs).toBe(T5)
    expect(partition.baselineJobIds).toEqual(['job_base'])
    expect(partition.lateBaselineLatestMs).toBe(T5 - 1_000)
  })

  it('修前 FAIL/修后 PASS：变更后绑定基线 job 的失败事件绝不能被 job_id 隐藏', () => {
    // 旧实现 withoutBaselineJobEvents 按 job_id 全量剔除，会把下面的
    // post-mutation 失败/usage 事件吞掉并假通过。
    const postMutationBaselineEvent = event({
      id: 'post-mutation-baseline',
      job_id: 'job_base',
      status: 'failed',
      created_at: new Date(T10 + 500).toISOString(),
      token_usage: 7,
      detail: { failure_code: 'writing_segment_not_sent' },
    })
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, postMutationBaselineEvent],
      baselineJobIds: ['job_base', 'job_base'],
      mutationRequestedAtMs: T10,
    })
    expect(partition.lateBaseline).toEqual([])
    expect(partition.added.map((item) => item.id)).toEqual([
      'post-mutation-baseline',
    ])
  })

  it('变更时刻判断为边界：created_at 等于变更时刻的基线事件留在 added（fail-closed）', () => {
    const boundaryEvent = event({
      id: 'at-boundary',
      job_id: 'job_base',
      created_at: new Date(T10).toISOString(),
    })
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, boundaryEvent],
      baselineJobIds: ['job_base'],
      mutationRequestedAtMs: T10,
    })
    expect(partition.lateBaseline).toEqual([])
    expect(partition.added).toEqual([boundaryEvent])
  })

  it('缺失/非法 created_at 的基线 job 新事件 fail-closed 进入 added', () => {
    const noTimestamp = event({
      id: 'no-ts',
      job_id: 'job_base',
      created_at: null,
    })
    const invalidTimestamp = event({
      id: 'bad-ts',
      job_id: 'job_base',
      created_at: 'garbage',
    })
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, noTimestamp, invalidTimestamp],
      baselineJobIds: ['job_base'],
      mutationRequestedAtMs: T10,
    })
    expect(partition.lateBaseline).toEqual([])
    expect(partition.added).toEqual([noTimestamp, invalidTimestamp])
  })

  it('基线快照无可用事件时间时，变更前基线晚到事件仍可按变更时刻识别', () => {
    const partition = partitionB5AuditEvents({
      before: [event({ id: 'no-anchor', created_at: null })],
      after: [
        event({ id: 'no-anchor', created_at: null }),
        event({
          id: 'old-baseline',
          job_id: 'job_base',
          created_at: new Date(T0).toISOString(),
        }),
      ],
      baselineJobIds: ['job_base'],
      mutationRequestedAtMs: T10,
    })
    expect(partition.serverSnapshotLatestMs).toBeNull()
    expect(partition.lateBaseline.map((item) => item.id)).toEqual(['old-baseline'])
    expect(partition.added).toEqual([])
  })

  it('快照建立后、变更请求前落库的基线终态事件属于 lateBaseline，不被误算为漂移后新增', () => {
    const afterSnapshot = event({
      id: 'after-snapshot',
      job_id: 'job_base',
      created_at: new Date(T5 + 1_000).toISOString(),
    })
    const partition = partitionB5AuditEvents({
      before,
      after: [...before, afterSnapshot],
      baselineJobIds: [null, 'job_base'],
      mutationRequestedAtMs: T10,
    })
    expect(partition.lateBaseline).toEqual([afterSnapshot])
    expect(partition.added).toEqual([])
  })
})

describe('waitForStableAuditEvents (BLK-2 审计稳定性 fail-closed)', () => {
  it('连续快照身份一致后返回事件', async () => {
    let clock = 0
    const snapshots = [
      [event({ id: 'e1' })],
      [event({ id: 'e1' })],
      [event({ id: 'e1' })],
    ]
    let index = 0
    const capture = vi.fn(async () => snapshots[Math.min(index++, snapshots.length - 1)])
    const result = await waitForStableAuditEvents({
      timeoutMs: 5_000,
      pollIntervalMs: 1_000,
      capture,
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
    })
    expect(result.map((item) => item.id)).toEqual(['e1'])
    expect(capture).toHaveBeenCalledTimes(3)
  })

  it('修前 FAIL/修后 PASS：超时必须抛错而不是静默返回不稳定快照', async () => {
    let clock = 0
    let counter = 0
    const onTimeout = vi.fn()
    const capture = vi.fn(async () => {
      counter += 1
      return [event({ id: `changing-${counter}` })]
    })
    await expect(
      waitForStableAuditEvents({
        timeoutMs: 3_000,
        pollIntervalMs: 1_000,
        capture,
        sleep: async (ms) => {
          clock += ms
        },
        now: () => clock,
        onTimeout,
      }),
    ).rejects.toThrow('未稳定')
    expect(capture).toHaveBeenCalledTimes(3)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(onTimeout.mock.calls[0]?.[0]).toMatchObject({
      samples: 3,
      timeoutMs: 3_000,
    })
  })

  it('自定义 keyOf 与默认身份语义一致，变化中的状态不会提前返回', async () => {
    let clock = 0
    let status = 'running'
    const capture = vi.fn(async () => {
      status = status === 'running' ? 'failed' : 'running'
      return [event({ id: 'e1', status })]
    })
    await expect(
      waitForStableAuditEvents({
        timeoutMs: 2_000,
        pollIntervalMs: 1_000,
        capture,
        sleep: async (ms) => {
          clock += ms
        },
        now: () => clock,
      }),
    ).rejects.toThrow('未稳定')
  })
})
