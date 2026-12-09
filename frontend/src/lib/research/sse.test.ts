import { describe, expect, it } from 'vitest'
import {
  applySseEvent,
  createSseState,
  parseResearchEvent,
  parseSseFrame,
  RETRYABLE_SSE_ERROR_CODES,
  SSE_ERROR_CODES,
  type ResearchSseState,
} from './sse'
import type { ResearchSseEvent } from './types'

// UI-03 Red：SSE 契约 reducer（契约 v0 §9）——乱序/重复事件容忍（按 event_id
// 去重与排序）、终态恰好一次、终态后不再接受事件、断线重连 Last-Event-ID
// 依据 lastEventId、retryable 错误码集合。

function ev(event_id: number, type: ResearchSseEvent['type'], extra: Partial<ResearchSseEvent> = {}): ResearchSseEvent {
  return { event_id, type, ...extra }
}

function stateAfter(events: ResearchSseEvent[]): ResearchSseState {
  return events.reduce((acc, e) => applySseEvent(acc, e), createSseState())
}

describe('sse reducer', () => {
  it('顺序事件累积 thinking/answer delta 并推进 lastEventId', () => {
    const s = stateAfter([
      ev(1, 'thinking', { delta: '思考中' }),
      ev(2, 'thinking', { delta: '继续' }),
      ev(3, 'answer', { delta: '答案' }),
      ev(4, 'answer', { delta: '补充' }),
    ])
    expect(s.thinking).toBe('思考中继续')
    expect(s.answer).toBe('答案补充')
    expect(s.lastEventId).toBe(4)
    expect(s.terminal).toBeNull()
  })

  it('重复事件（同 event_id 重放）被去重，delta 不重复追加', () => {
    const s = stateAfter([
      ev(1, 'thinking', { delta: 'A' }),
      ev(1, 'thinking', { delta: 'A' }),
      ev(2, 'answer', { delta: 'B' }),
      ev(2, 'answer', { delta: 'B' }),
    ])
    expect(s.thinking).toBe('A')
    expect(s.answer).toBe('B')
    expect(s.lastEventId).toBe(2)
  })

  it('乱序事件按 event_id 排序后应用（1,3,2 → 仍按 1、2、3 顺序合并）', () => {
    const s = stateAfter([
      ev(1, 'answer', { delta: '一' }),
      ev(3, 'answer', { delta: '三' }),
      ev(2, 'answer', { delta: '二' }),
    ])
    expect(s.answer).toBe('一二三')
    expect(s.lastEventId).toBe(3)
  })

  it('乱序中夹带重复事件仍去重且不丢顺序', () => {
    const s = stateAfter([
      ev(1, 'answer', { delta: '一' }),
      ev(4, 'answer', { delta: '四' }),
      ev(2, 'answer', { delta: '二' }),
      ev(3, 'answer', { delta: '三' }),
      ev(2, 'answer', { delta: '二' }),
    ])
    expect(s.answer).toBe('一二三四')
    expect(s.lastEventId).toBe(4)
  })

  it('缺号流（event 1 缺失）只缓冲不应用，顺序不被破坏（丢失靠重连恢复）', () => {
    const s = stateAfter([
      ev(3, 'answer', { delta: '三' }),
      ev(2, 'answer', { delta: '二' }),
    ])
    expect(s.answer).toBe('')
    expect(s.lastEventId).toBe(0)
    expect(s.pending.map((e) => e.event_id)).toEqual([2, 3])
  })

  it('citation 事件按 citation_id 合并去重', () => {
    const c1 = { citation_id: 1, claim: 'c1', doc_id: 'd', doc_version: 'v3', chunk_id: 'ch', page_idx: 3, original_text: 't', citation_type: 'direct', confidence: 'high' }
    const c2 = { ...c1, citation_id: 2, claim: 'c2' }
    const s = stateAfter([
      ev(1, 'citation', { citations: [c1] }),
      ev(2, 'citation', { citations: [c1, c2] }),
      ev(2, 'citation', { citations: [c1, c2] }),
    ])
    expect(s.citations).toHaveLength(2)
    expect(s.citations[0]).toEqual(c1)
    expect(s.citations[1]).toEqual(c2)
  })

  it('usage 事件记录用量与 resolved_mode（REQ-ENG-04）', () => {
    const s = stateAfter([
      ev(1, 'usage', { usage: { input_tokens: 1200, thinking_tokens: 400, output_tokens: 300 }, resolved_mode: 'hybrid_rag' }),
    ])
    expect(s.usage).toEqual({ input_tokens: 1200, thinking_tokens: 400, output_tokens: 300 })
    expect(s.resolvedMode).toBe('hybrid_rag')
  })

  it('done 终态记录 session/request/job 与 completion_status，且恰好一次', () => {
    const s = stateAfter([
      ev(1, 'answer', { delta: 'X' }),
      ev(2, 'done', { session_id: 's1', request_id: 'r1', job_id: 'job_1', completion_status: 'success' }),
    ])
    expect(s.terminal).toBe('done')
    expect(s.sessionId).toBe('s1')
    expect(s.requestId).toBe('r1')
    expect(s.jobId).toBe('job_1')
    expect(s.completionStatus).toBe('success')

    // 终态后的事件一律忽略（终态一次，契约 §9.3）
    const after = applySseEvent(s, ev(3, 'answer', { delta: '迟到' }))
    expect(after.answer).toBe('X')
    expect(after.lastEventId).toBe(2)
    expect(after.terminal).toBe('done')
  })

  it('error 终态记录 code/message；error 后再来的 done 被忽略', () => {
    const s = stateAfter([
      ev(1, 'error', { code: 'project_deleted', message: '项目已删除' }),
    ])
    expect(s.terminal).toBe('error')
    expect(s.errorCode).toBe('project_deleted')
    expect(s.errorMessage).toBe('项目已删除')
    const after = applySseEvent(s, ev(2, 'done', { session_id: 's' }))
    expect(after.terminal).toBe('error')
    expect(after.sessionId).toBeNull()
  })

  it('重连重放：lastEventId 之后的增量才被应用（Last-Event-ID 语义）', () => {
    const first = stateAfter([
      ev(1, 'thinking', { delta: 'A' }),
      ev(2, 'thinking', { delta: 'B' }),
    ])
    const resumed = stateAfter([
      ev(1, 'thinking', { delta: 'A' }), // 重放旧事件
      ev(2, 'thinking', { delta: 'B' }),
      ev(3, 'answer', { delta: 'C' }),
    ])
    expect(resumed.lastEventId).toBe(3)
    expect(resumed.thinking).toBe('AB')
    expect(resumed.answer).toBe('C')
    expect(resumed.thinking).toBe(first.thinking)
  })

  it('非法载荷（无 event_id / 非整数 id / 未知 type）被丢弃', () => {
    expect(parseResearchEvent({ type: 'answer', delta: 'x' })).toBeNull()
    expect(parseResearchEvent({ event_id: 1.5, type: 'answer', delta: 'x' })).toBeNull()
    expect(parseResearchEvent({ event_id: 1, type: 'mystery' })).toBeNull()
    expect(parseResearchEvent(null)).toBeNull()
    expect(parseResearchEvent('nope')).toBeNull()
  })

  it('retryable 错误码集合与契约 §9.4 一致', () => {
    expect(RETRYABLE_SSE_ERROR_CODES).toEqual(['admission_unavailable', 'admission_capacity', 'internal'])
    expect(RETRYABLE_SSE_ERROR_CODES).not.toContain('project_deleted')
    expect(RETRYABLE_SSE_ERROR_CODES).not.toContain('epoch_mismatch')
    expect(RETRYABLE_SSE_ERROR_CODES).not.toContain('job_cancelled')
  })

  it('#439：persistent_job_required 在枚举内但不可重试（改走后台任务）', () => {
    expect(SSE_ERROR_CODES).toContain('persistent_job_required')
    expect(RETRYABLE_SSE_ERROR_CODES).not.toContain('persistent_job_required')
    // 真实容量不足仍可重试——两码语义必须分开
    expect(RETRYABLE_SSE_ERROR_CODES).toContain('admission_capacity')
  })
})

describe('sse reducer：source chat 扩展字段（Issue #182，additive）', () => {
  it('usage 事件记录 degradation_reasons 与 source_ref（映射到 State 层 camelCase）', () => {
    const s = stateAfter([
      ev(1, 'usage', {
        usage: { input_tokens: 100, output_tokens: 20 },
        resolved_mode: 'hybrid_rag',
        degradation_reasons: ['source_over_direct_cap'],
        source_ref: { source_id: 'src_1', document_id: 'doc_1', document_version: 'v2' },
      }),
    ])
    expect(s.degradationReasons).toEqual(['source_over_direct_cap'])
    expect(s.sourceRef).toEqual({ source_id: 'src_1', document_id: 'doc_1', document_version: 'v2' })
    expect(s.resolvedMode).toBe('hybrid_rag')
  })

  it('无降级/无 source_ref 的 usage 事件保持默认空值（全局 chat 不受影响）', () => {
    const s = stateAfter([
      ev(1, 'usage', { usage: { input_tokens: 1, output_tokens: 1 }, resolved_mode: 'auto' }),
    ])
    expect(s.degradationReasons).toEqual([])
    expect(s.sourceRef).toBeNull()
  })

  it('parseResearchEvent 丢弃非法 degradation_reasons/source_ref（非数组元素/缺关键字段）', () => {
    const droppedReasons = parseResearchEvent({
      event_id: 1,
      type: 'usage',
      degradation_reasons: ['ok', 42],
      source_ref: { source_id: 'src_1' },
    })
    expect(droppedReasons?.degradation_reasons).toBeUndefined()
    expect(droppedReasons?.source_ref).toBeUndefined()

    const keptReasons = parseResearchEvent({
      event_id: 2,
      type: 'usage',
      degradation_reasons: ['source_over_budget'],
      source_ref: { source_id: 'src_1', document_id: 'doc_1', document_version: 'v3' },
    })
    expect(keptReasons?.degradation_reasons).toEqual(['source_over_budget'])
    expect(keptReasons?.source_ref).toEqual({ source_id: 'src_1', document_id: 'doc_1', document_version: 'v3' })
  })

  it('后续携带扩展字段的事件覆盖 State（终态前），终态后忽略', () => {
    const s = stateAfter([
      ev(1, 'usage', { resolved_mode: 'direct_context', source_ref: { source_id: 'src_1', document_id: 'doc_1', document_version: 'v1' } }),
      ev(2, 'done', { session_id: 's1' }),
    ])
    // 终态后事件被忽略：sourceRef 保持 done 前的值
    const after = applySseEvent(s, ev(3, 'usage', {
      resolved_mode: 'hybrid_rag',
      source_ref: { source_id: 'src_1', document_id: 'doc_1', document_version: 'v9' },
    }))
    expect(after).toBe(s)
  })
})

describe('parseSseFrame', () => {
  it('解析 event/data 单帧并返回规范化事件', () => {
    const frame = 'event: answer\ndata: {"event_id": 2, "type": "answer", "delta": "hi"}\n\n'
    expect(parseSseFrame(frame)).toEqual({ event_id: 2, type: 'answer', delta: 'hi' })
  })

  it('event 名与载荷 type 不一致时丢弃', () => {
    const frame = 'event: answer\ndata: {"event_id": 1, "type": "thinking", "delta": "x"}\n\n'
    expect(parseSseFrame(frame)).toBeNull()
  })

  it('多行 data 按 SSE 规范以换行拼接后解析为单个 JSON 载荷', () => {
    const frame = 'event: answer\ndata: {"event_id": 3, "type": "answer",\ndata: "delta": "multi"}\n\n'
    expect(parseSseFrame(frame)).toEqual({ event_id: 3, type: 'answer', delta: 'multi' })
  })

  it('忽略 id:/retry: 行；非法 JSON 返回 null', () => {
    const frame = 'id: 5\nretry: 1000\nevent: answer\ndata: not-json\n\n'
    expect(parseSseFrame(frame)).toBeNull()
    expect(parseSseFrame('')).toBeNull()
    expect(parseSseFrame('event: answer\ndata: 1\n\n')).toBeNull()
  })

  it('CRLF 行尾兼容', () => {
    const frame = 'event: usage\r\ndata: {"event_id": 1, "type": "usage", "usage": {"input_tokens": 1, "output_tokens": 1}, "resolved_mode": "direct_context"}\r\n\r\n'
    const event = parseSseFrame(frame)
    expect(event?.type).toBe('usage')
    expect(event?.resolved_mode).toBe('direct_context')
  })
})

// ---------------------------------------------------------------------------
// RDLens #1500 P10 C2：error 事件顶层 note_context_ref（宽松解析，畸形整组丢弃）
// ---------------------------------------------------------------------------

const NOTE_REF = `nch_${'c'.repeat(64)}`

function noteContextWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract: 'note-context-v1',
    ref: NOTE_REF,
    expires_at: '2026-12-09T03:44:44.000Z',
    execution_epoch: 12,
    synthesis_scopes: ['relevant', 'all_selected'],
    model: {
      model_id: 'model-frozen',
      provider_id: 'prov-1',
      execution_revision: 4,
      provider_execution_revision: 2,
      context_level: 'long',
      work_purpose: { level: 'final', source: 'explicit' },
    },
    frozen: {
      notes: 3,
      documents: 2,
      note_chars: 1200,
      document_chars: 4000,
      frozen_input_tokens: 9000,
      model_input_cap: 32000,
      zero_send: false,
    },
    redemption: {
      state: 'offered',
      synthesis_scope: null,
      generation_id: null,
      job_id: null,
      retryable: true,
    },
    ...overrides,
  }
}

describe('parseResearchEvent note_context_ref（P10 C2）', () => {
  it('error 事件携带合法 note_context_ref → 顶层投影落地，错误码照常', () => {
    const parsed = parseResearchEvent({
      event_id: 7,
      type: 'error',
      code: 'context_limit_exceeded',
      message: 'm',
      note_context_ref: noteContextWire(),
    })
    expect(parsed?.note_context_ref).toMatchObject({
      contract: 'note-context-v1',
      ref: NOTE_REF,
      execution_epoch: 12,
      synthesis_scopes: ['relevant', 'all_selected'],
    })
    expect(parsed?.note_context_ref?.redemption.state).toBe('offered')
    expect(parsed).toMatchObject({
      event_id: 7,
      type: 'error',
      code: 'context_limit_exceeded',
      message: 'm',
    })
  })

  it('畸形 note_context_ref 整组丢弃，同事件其余字段仍生效', () => {
    const parsed = parseResearchEvent({
      event_id: 8,
      type: 'error',
      code: 'context_limit_exceeded',
      message: 'm',
      note_context_ref: { ref: 'nch_short' },
    })
    expect(parsed).toEqual({
      event_id: 8,
      type: 'error',
      code: 'context_limit_exceeded',
      message: 'm',
    })
  })

  it('A7 不含 note_context_ref 的帧：解析结果无新增键（逐字段相等）', () => {
    const frame = 'event: error\ndata: {"event_id": 9, "type": "error", "code": "context_limit_exceeded", "message": "m"}\n\n'
    expect(parseSseFrame(frame)).toEqual({
      event_id: 9,
      type: 'error',
      code: 'context_limit_exceeded',
      message: 'm',
    })
    expect(parseSseFrame(frame)).not.toHaveProperty('note_context_ref')
  })

  it('A8 旧事件序列产出的 ResearchSseState 键集稳定（P6 追加 contextExecution）', () => {
    const keys = [
      'accepted',
      'answer',
      'citations',
      'completionStatus',
      'contextCoverage',
      'contextExecution',
      'contextReport',
      'degradationReasons',
      'errorCode',
      'errorMessage',
      'jobId',
      'lastEventId',
      'pending',
      'requestId',
      'resolvedMode',
      'sessionId',
      'sourceRef',
      'terminal',
      'thinking',
      'usage',
      'workPurpose',
      'workPurposeSource',
    ]
    expect(Object.keys(createSseState()).sort()).toEqual(keys)
    const state = stateAfter([
      ev(1, 'thinking', { delta: 'a' }),
      ev(2, 'answer', { delta: 'b' }),
      ev(3, 'usage', { usage: { input_tokens: 1, output_tokens: 2 } }),
      ev(4, 'done', { completion_status: 'completed' }),
    ])
    expect(Object.keys(state).sort()).toEqual(keys)
    expect(state).not.toHaveProperty('noteContext')
  })
})
