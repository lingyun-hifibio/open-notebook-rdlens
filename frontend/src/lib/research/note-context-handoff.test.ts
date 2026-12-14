import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  NOTE_CONTEXT_MAX_ATTEMPTS,
  isNoteContextHandoffEnabled,
  noteContextExchangeInputFromBody,
  noteContextResubmitQuery,
  noteContextScopeLabelKey,
  noteContextStatusCopyKey,
} from './note-context-handoff'
import type { NoteContextHandoffState } from './conversation-machine'
import {
  NOTE_CONTEXT_CONTRACT_VERSION,
  type ResearchNoteContextProjection,
  type ResearchSessionRef,
} from './session-contract'

const projection: ResearchNoteContextProjection = {
  contract: NOTE_CONTEXT_CONTRACT_VERSION,
  ref: 'nc_ref_1',
  expiresAt: '2026-12-08T08:00:00Z',
  expiresAtMs: Date.parse('2026-12-08T08:00:00Z'),
  executionEpoch: 7,
  synthesisScopes: ['relevant', 'all_selected'],
  model: {
    modelId: 'qwen3.6-local',
    providerId: 'local',
    executionRevision: 3,
    providerExecutionRevision: 3,
    contextLevel: 'long',
    workPurpose: { level: 'deep', source: 'user' },
  },
  frozen: {
    notes: 2,
    documents: 1,
    noteChars: 2000,
    documentChars: 100,
    frozenInputTokens: 2100,
    modelInputCap: 32768,
    zeroSend: false,
  },
  redemption: {
    state: 'offered',
    synthesisScope: null,
    generationId: null,
    jobId: null,
    retryable: false,
  },
  estimatedNoteTokens: null,
  estimatedCalls: null,
  estimatedCallsWindow: null,
  requiresConfirmation: false,
}

function handoff(
  overrides: Partial<NoteContextHandoffState> = {},
): NoteContextHandoffState {
  return {
    phase: 'projected',
    projection,
    chosenScope: 'relevant',
    generationId: null,
    jobId: null,
    lastError: null,
    attempts: 0,
    protocolError: null,
    ...overrides,
  }
}

const ref: ResearchSessionRef = {
  domain: 'research',
  kind: 'global',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isNoteContextHandoffEnabled（env 开关，默认开）', () => {
  it('未设置 / 空串 / 1 / true / yes 视为开启', () => {
    vi.stubEnv('NEXT_PUBLIC_RD_NOTE_CONTEXT_HANDOFF', '')
    expect(isNoteContextHandoffEnabled()).toBe(true)
    for (const value of ['1', 'true', 'yes', 'TRUE', ' Yes ']) {
      vi.stubEnv('NEXT_PUBLIC_RD_NOTE_CONTEXT_HANDOFF', value)
      expect(isNoteContextHandoffEnabled()).toBe(true)
    }
  })

  it('0 / false / no 视为关闭', () => {
    for (const value of ['0', 'false', 'no', 'FALSE']) {
      vi.stubEnv('NEXT_PUBLIC_RD_NOTE_CONTEXT_HANDOFF', value)
      expect(isNoteContextHandoffEnabled()).toBe(false)
    }
  })
})

describe('noteContextExchangeInputFromBody（snake wire → camel 入参）', () => {
  it('映射全部 wire 键，kind 取 ref.kind，global 不带 sourceId', () => {
    const input = noteContextExchangeInputFromBody(ref, {
      note_context_ref: 'nc_ref_1',
      synthesis_scope: 'all_selected',
      session_id: 'sess_wire',
      draft_token: 'tok_1',
      execution_epoch: 7,
      model_id: 'qwen3.6-local',
      kind: 'source',
      source_id: 'src_1',
      ignored_future_key: 'x',
    })
    expect(input).toEqual({
      noteContextRef: 'nc_ref_1',
      synthesisScope: 'all_selected',
      sessionId: 'sess_wire',
      draftToken: 'tok_1',
      executionEpoch: 7,
      modelId: 'qwen3.6-local',
      kind: 'global',
    })
    expect('sourceId' in input).toBe(false)
  })

  it('source ref 透传 sourceId；session_id 缺省回退 ref.sessionId；scope 非法回退 relevant', () => {
    const sourceRef: ResearchSessionRef = { ...ref, kind: 'source', sourceId: 'src_1' }
    const input = noteContextExchangeInputFromBody(sourceRef, {
      note_context_ref: 'nc_ref_2',
      synthesis_scope: 'bogus',
      draft_token: 'tok_2',
      execution_epoch: '9',
      model_id: 'm',
    })
    expect(input).toEqual({
      noteContextRef: 'nc_ref_2',
      synthesisScope: 'relevant',
      sessionId: 'sess_1',
      draftToken: 'tok_2',
      executionEpoch: 9,
      modelId: 'm',
      kind: 'source',
      sourceId: 'src_1',
    })
  })
})

describe('scope 与状态文案 key', () => {
  it('scope label key 与常量', () => {
    expect(noteContextScopeLabelKey('relevant')).toBe('research.noteContext.scopeRelevant')
    expect(noteContextScopeLabelKey('all_selected')).toBe(
      'research.noteContext.scopeAllSelected',
    )
    expect(NOTE_CONTEXT_MAX_ATTEMPTS).toBe(3)
  })

  it('redeemed / expired 按 phase 给标题 key', () => {
    expect(noteContextStatusCopyKey(handoff({ phase: 'redeemed' }))).toBe(
      'research.noteContext.redeemedTitle',
    )
    expect(noteContextStatusCopyKey(handoff({ phase: 'expired' }))).toBe(
      'research.noteContext.expiredTitle',
    )
  })

  it('conflict/unavailable/failed 按 lastError.code 映射', () => {
    const cases: Array<[string, string]> = [
      ['note_context_model_mismatch', 'research.noteContext.conflictModel'],
      ['note_context_scope_conflict', 'research.noteContext.conflictScope'],
      ['note_context_request_invalid', 'research.noteContext.conflictScope'],
      ['note_context_note_changed', 'research.noteContext.conflictNoteChanged'],
      ['epoch_mismatch', 'research.noteContext.conflictEpoch'],
      ['project_deleted', 'research.noteContext.projectDeleted'],
      ['note_context_contract_unsupported', 'research.noteContext.unavailableHint'],
      ['note_context_unavailable', 'research.noteContext.unavailableHint'],
      ['quota_unavailable', 'research.noteContext.serviceUnavailable'],
      ['session_store_unavailable', 'research.noteContext.serviceUnavailable'],
      ['note_context_exchange_invalid_response', 'research.noteContext.protocolError'],
    ]
    for (const [code, key] of cases) {
      expect(
        noteContextStatusCopyKey(
          handoff({
            phase: 'conflict',
            lastError: { status: 409, code, retryable: false },
          }),
        ),
      ).toBe(key)
    }
  })

  it('未知 code → failedGeneric；无 lastError 的终态 → 默认 key', () => {
    expect(
      noteContextStatusCopyKey(
        handoff({
          phase: 'failed',
          lastError: { status: 500, code: 'something_else', retryable: true },
        }),
      ),
    ).toBe('research.noteContext.failedGeneric')
    expect(
      noteContextStatusCopyKey(handoff({ phase: 'failed', lastError: null })),
    ).toBe('research.noteContext.failedGeneric')
    expect(noteContextStatusCopyKey(handoff({ phase: 'projected' }))).toBeNull()
  })
})

describe('noteContextResubmitQuery', () => {
  it('投影行使用 controller 记录的 submittedQuery', () => {
    expect(
      noteContextResubmitQuery({
        submittedQuery: '原始问题',
        content: '助手回答正文',
      }),
    ).toBe('原始问题')
  })

  it('durable 历史行没有 submittedQuery：不把 assistant content 猜成查询', () => {
    expect(
      noteContextResubmitQuery({
        content: '这段是助手回答，不是用户问题',
      }),
    ).toBe('')
    expect(noteContextResubmitQuery({ submittedQuery: null })).toBe('')
  })
})
