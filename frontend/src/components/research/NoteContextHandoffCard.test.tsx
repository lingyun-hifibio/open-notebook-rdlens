import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  NoteContextHandoffCard,
  type NoteContextHandoffCardProps,
} from './NoteContextHandoffCard'
import type { NoteContextHandoffState } from '@/lib/research/conversation-machine'
import {
  NOTE_CONTEXT_CONTRACT_VERSION,
  type ResearchNoteContextProjection,
  type ResearchSessionRef,
} from '@/lib/research/session-contract'
import type { EditorSnapshot } from '@/lib/research/types'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    // conflictModel 用真实 en-US 模板回填：其余 key 继续返回 key 串做断言，
    // 但模型不一致的文案必须能暴露漏传 {{model}} 的渲染缺陷。
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && key === 'research.noteContext.conflictModel') {
        return 'The confirmed model differs from the frozen model {{model}}. Switch back and confirm, then retry.'.replace(
          /\{\{model\}\}/g,
          String(opts.model),
        )
      }
      return opts ? `${key}|${Object.values(opts).join(',')}` : key
    },
    language: 'zh-CN',
  }),
}))

const projection = (
  overrides: Partial<ResearchNoteContextProjection> = {},
): ResearchNoteContextProjection => ({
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
  ...overrides,
})

const handoff = (
  overrides: Partial<NoteContextHandoffState> = {},
): NoteContextHandoffState => ({
  phase: 'projected',
  projection: projection(),
  chosenScope: 'relevant',
  generationId: null,
  jobId: null,
  lastError: null,
  attempts: 0,
  protocolError: null,
  ...overrides,
})

const ref: ResearchSessionRef = {
  domain: 'research',
  kind: 'global',
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
}

const editor = (overrides: Partial<EditorSnapshot> = {}): EditorSnapshot =>
  ({
    ref,
    phase: 'ready',
    loading: false,
    revision: 3,
    intentHash: 'hash',
    draftText: 'draft',
    draftToken: 'tok_1',
    consumedToken: null,
    baseScope: null,
    singleSourceId: null,
    noteIds: [],
    chatAnchor: null,
    readerAnchor: null,
    dirty: false,
    saving: false,
    readOnly: false,
    blocked: false,
    unreadable: false,
    warnings: [],
    conflict: null,
    saveFailure: null,
    unsynced: false,
    localVersion: 1,
    confirmedLocalVersion: 1,
    writerId: 'writer_1',
    lastSavedAt: null,
    pendingMutations: 0,
    restoreCandidates: [],
    holds: [],
    transportAvailable: true,
    positionUnavailable: false,
    invalidated: false,
    oversize: false,
    ...overrides,
  }) as EditorSnapshot

function renderCard(overrides: Partial<NoteContextHandoffCardProps> = {}) {
  const props: NoteContextHandoffCardProps = {
    handoff: handoff(),
    turnStatus: 'done',
    errorCode: null,
    isCurrentTurn: true,
    editor: editor(),
    currentModelId: 'qwen3.6-local',
    modelLabel: (id) => `label:${id}`,
    enabled: true,
    language: 'zh-CN',
    onChooseScope: vi.fn(),
    onOpenJob: vi.fn(),
    onResubmit: vi.fn(),
    ...overrides,
  }
  return { ...render(<NoteContextHandoffCard {...props} />), props }
}

describe('NoteContextHandoffCard：入口与投影', () => {
  it('无交接状态 / 无投影 / phase=idle / 开关关闭 时不渲染 DOM', () => {
    const { container, unmount } = renderCard({ handoff: null })
    expect(container).toBeEmptyDOMElement()
    unmount()

    const idle = renderCard({
      handoff: handoff({
        phase: 'idle',
        projection: undefined as unknown as ResearchNoteContextProjection,
      }),
    })
    expect(idle.container).toBeEmptyDOMElement()
    idle.unmount()

    const disabled = renderCard({ enabled: false })
    expect(disabled.container).toBeEmptyDOMElement()
  })

  it('projected：标题、冻结模型名、过期时间、两个范围与提交按钮', () => {
    renderCard()
    expect(screen.getByTestId('chat-note-context-handoff')).toHaveAttribute(
      'data-phase',
      'projected',
    )
    expect(screen.getByText('research.noteContext.title')).toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-model')).toHaveTextContent(
      'research.noteContext.frozenModelLabel',
    )
    expect(screen.getByTestId('chat-note-context-model-name')).toHaveTextContent(
      'label:qwen3.6-local',
    )
    expect(screen.getByTestId('chat-note-context-expiry')).toHaveAttribute(
      'data-expires-at',
      '2026-12-08T08:00:00Z',
    )
    expect(screen.getByTestId('chat-note-context-expiry')).toHaveTextContent(
      'research.noteContext.expiresAt',
    )
    expect(screen.getByTestId('chat-note-context-scope-relevant')).toBeChecked()
    expect(
      screen.getByTestId('chat-note-context-scope-all-selected'),
    ).not.toBeChecked()
    expect(screen.getByTestId('chat-note-context-submit')).toBeEnabled()
  })

  it('projected：C1 的 context_limit_exceeded 用 notAccepted 文案', () => {
    renderCard({ errorCode: 'context_limit_exceeded' })
    expect(
      screen.getByText('research.noteContext.notAcceptedTitle'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('research.noteContext.notAcceptedHint'),
    ).toBeInTheDocument()
  })

  it('范围选择：默认 relevant，选中 all_selected 后提交传所选范围', () => {
    const onChooseScope = vi.fn()
    renderCard({ onChooseScope })
    fireEvent.click(screen.getByTestId('chat-note-context-scope-all-selected'))
    fireEvent.click(screen.getByTestId('chat-note-context-submit'))
    expect(onChooseScope).toHaveBeenCalledWith('all_selected')
  })

  it('范围不可用：radio 禁用并显示 scopeUnavailable', () => {
    renderCard({
      handoff: handoff({
        projection: projection({ synthesisScopes: ['relevant'] }),
      }),
    })
    expect(
      screen.getByTestId('chat-note-context-scope-all-selected'),
    ).toBeDisabled()
    expect(screen.getByText('research.noteContext.scopeUnavailable')).toBeInTheDocument()
  })

  it('zeroSend=true 才显示零发送行', () => {
    const { unmount } = renderCard()
    expect(screen.queryByText('research.noteContext.zeroSend')).not.toBeInTheDocument()
    unmount()
    renderCard({
      handoff: handoff({
        projection: projection({
          frozen: { ...projection().frozen, zeroSend: true },
        }),
      }),
    })
    expect(screen.getByText('research.noteContext.zeroSend')).toBeInTheDocument()
  })
})

describe('NoteContextHandoffCard：提交门禁', () => {
  it('exchanging：提交按钮禁用并显示 exchanging', () => {
    renderCard({ handoff: handoff({ phase: 'exchanging' }) })
    const button = screen.getByTestId('chat-note-context-submit')
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent('research.noteContext.exchanging')
  })

  it('非当前轮 / streaming / dirty / 模型不一致 / 尝试超限 均禁用', () => {
    const cases: Array<[Partial<NoteContextHandoffCardProps>, string]> = [
      [{ isCurrentTurn: false }, 'research.noteContext.notCurrent'],
      [{ turnStatus: 'streaming' }, 'research.noteContext.streamingHint'],
      [
        { editor: editor({ dirty: true }) },
        'research.noteContext.draftChanged',
      ],
      [
        { editor: editor({ phase: 'saving', saving: true }) },
        'research.noteContext.editorNotReady',
      ],
      [
        { currentModelId: 'qwen3-small' },
        'The confirmed model differs from the frozen model label:qwen3.6-local.',
      ],
      [
        { handoff: handoff({ attempts: 3 }) },
        'research.noteContext.attemptsExhausted',
      ],
    ]
    for (const [overrides, key] of cases) {
      const { unmount } = renderCard(overrides)
      expect(screen.getByTestId('chat-note-context-submit')).toBeDisabled()
      expect(screen.getByTestId('chat-note-context-gate')).toHaveTextContent(key)
      unmount()
    }
  })

  it('模型未知 / editor 缺失 分别给出 modelUnavailable / editorNotReady', () => {
    const { unmount } = renderCard({ currentModelId: null })
    expect(screen.getByTestId('chat-note-context-submit')).toBeDisabled()
    expect(screen.getByTestId('chat-note-context-gate')).toHaveTextContent(
      'research.noteContext.modelUnavailable',
    )
    unmount()
    renderCard({ editor: null })
    expect(screen.getByTestId('chat-note-context-submit')).toBeDisabled()
    expect(screen.getByTestId('chat-note-context-gate')).toHaveTextContent(
      'research.noteContext.editorNotReady',
    )
  })

  it('protocolError：不可提交/重试，只能重新提交', () => {
    renderCard({
      handoff: handoff({
        phase: 'conflict',
        protocolError: 'bad ref',
      }),
    })
    expect(screen.queryByTestId('chat-note-context-submit')).not.toBeInTheDocument()
    expect(screen.queryByTestId('chat-note-context-retry')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-hint')).toHaveTextContent(
      'research.noteContext.protocolError',
    )
    expect(screen.getByTestId('chat-note-context-resubmit')).toBeEnabled()
  })
})

describe('NoteContextHandoffCard：终态', () => {
  it('redeemed：展示 job 并打开任务，不再有范围/提交', () => {
    const onOpenJob = vi.fn()
    renderCard({
      handoff: handoff({
        phase: 'redeemed',
        jobId: 'job_42',
        generationId: 'gen_42',
        projection: projection({
          redemption: {
            state: 'redeemed',
            synthesisScope: 'all_selected',
            generationId: 'gen_42',
            jobId: 'job_42',
            retryable: false,
          },
        }),
      }),
      onOpenJob,
    })
    expect(screen.getByText('research.noteContext.redeemedTitle')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-note-context-submit')).not.toBeInTheDocument()
    expect(screen.queryByTestId('chat-note-context-scope-relevant')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-job')).toHaveTextContent('job_42')
    fireEvent.click(screen.getByTestId('chat-note-context-open-job'))
    expect(onOpenJob).toHaveBeenCalledWith('job_42', expect.anything())
  })

  it('expired：显示过期文案，只允许重新提交', () => {
    const onResubmit = vi.fn()
    renderCard({
      handoff: handoff({ phase: 'expired' }),
      onResubmit,
    })
    expect(screen.getByText('research.noteContext.expiredTitle')).toBeInTheDocument()
    expect(screen.queryByTestId('chat-note-context-retry')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-note-context-resubmit'))
    expect(onResubmit).toHaveBeenCalledTimes(1)
  })

  it('conflict（生产 409 retryable=false）：按 code 显示文案，不提供重试', () => {
    renderCard({
      handoff: handoff({
        phase: 'conflict',
        attempts: 1,
        lastError: {
          status: 409,
          code: 'note_context_note_changed',
          retryable: false,
        },
      }),
    })
    expect(screen.getByText('research.noteContext.conflictTitle')).toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-hint')).toHaveTextContent(
      'research.noteContext.conflictNoteChanged',
    )
    expect(screen.queryByTestId('chat-note-context-retry')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-resubmit')).toBeEnabled()
  })

  it('409 model_mismatch：hint 插值冻结模型名，渲染后无未替换占位符', () => {
    renderCard({
      handoff: handoff({
        phase: 'conflict',
        attempts: 1,
        lastError: {
          status: 409,
          code: 'note_context_model_mismatch',
          retryable: false,
        },
      }),
      currentModelId: 'qwen3.6-max',
    })
    const hint = screen.getByTestId('chat-note-context-hint')
    expect(hint).toHaveTextContent(
      'The confirmed model differs from the frozen model label:qwen3.6-local.',
    )
    expect(hint.textContent ?? '').not.toContain('{{')
  })

  it('failed + quota_unavailable：服务不可用文案与重试', () => {
    const onChooseScope = vi.fn()
    renderCard({
      handoff: handoff({
        phase: 'failed',
        attempts: 1,
        lastError: { status: 503, code: 'quota_unavailable', retryable: true },
      }),
      onChooseScope,
    })
    expect(
      screen.getByText('research.noteContext.serviceUnavailable'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('chat-note-context-retry'))
    expect(onChooseScope).toHaveBeenCalledWith('relevant')
  })

  it('终态 resubmit 在 streaming/reconnecting 时禁用', () => {
    const cases: Array<Partial<NoteContextHandoffCardProps>> = [
      { handoff: handoff({ phase: 'expired' }), turnStatus: 'streaming' },
      {
        handoff: handoff({
          phase: 'failed',
          lastError: {
            status: 503,
            code: 'quota_unavailable',
            retryable: false,
          },
        }),
        turnStatus: 'reconnecting',
      },
      {
        handoff: handoff({
          phase: 'failed',
          attempts: 1,
          lastError: {
            status: 503,
            code: 'quota_unavailable',
            retryable: true,
          },
        }),
        turnStatus: 'reconnecting',
      },
    ]
    for (const overrides of cases) {
      const onResubmit = vi.fn()
      const { unmount } = renderCard({ ...overrides, onResubmit })
      const button = screen.getByTestId('chat-note-context-resubmit')
      expect(button).toBeDisabled()
      fireEvent.click(button)
      expect(onResubmit).not.toHaveBeenCalled()
      unmount()
    }
  })

  it('attempts 达上限时即使 retryable 也不再显示重试', () => {
    renderCard({
      handoff: handoff({
        phase: 'failed',
        attempts: 3,
        lastError: { status: 503, code: 'quota_unavailable', retryable: true },
      }),
    })
    expect(screen.queryByTestId('chat-note-context-retry')).not.toBeInTheDocument()
    expect(screen.getByTestId('chat-note-context-attempts')).toHaveTextContent(
      'research.noteContext.attempts',
    )
  })
})
