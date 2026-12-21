/**
 * #1502 P6：面板执行事实呈现（`context-execution-v1`）。
 *
 * 证据类型：`simulated`（props 注入的 turn 数据；翻译为 key 直出）。
 * 断言重点：真实 send/reason 优先于乐观 status；缺失显示「未知（未记录）」；
 * not_sent 时不显示进行中；session 摘要展示 task 汇总。
 */

import { describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ResearchChatPanel, conversationTurnToTurns } from './ResearchChatPanel'
import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider } from '@/lib/research/scope'
import { messageRowToTurn, type ResearchChatTurn } from '@/lib/hooks/use-research-chat'
import type { ConversationTurn } from '@/lib/research/conversation-machine'
import { createSseState } from '@/lib/research/sse'
import { createTurnIdentity } from '@/lib/research/conversation-machine'
import type { ContextExecution, ContextSendState } from '@/lib/research/execution-state'

afterEach(cleanup)

const USER_ID = 'u1'
const PROJECT_ID = 'p1'

function leg(
  send: ContextSendState,
  reason: string,
  over: Partial<ContextExecution['current']> = {},
): ContextExecution['current'] {
  return {
    send,
    reason,
    modelCalls: 2,
    usage: { inputTokens: 10, outputTokens: 5, estimated: false },
    stageKey: 'stage_1',
    ...over,
  }
}

function execution(
  send: ContextSendState = 'sent',
  reason = 'completed',
  taskReason = 'completed',
  currentOverrides: Partial<ContextExecution['current']> = {},
): ContextExecution {
  return {
    contract: 'context-execution-v1',
    current: leg(send, reason, currentOverrides),
    task: leg('sent', taskReason, {
      modelCalls: 7,
      usage: { inputTokens: 70, outputTokens: 30, estimated: false },
      stageKey: null,
    }),
  }
}

function turn(overrides: Partial<ResearchChatTurn>): ResearchChatTurn {
  return {
    id: 't1',
    role: 'user',
    content: 'q1',
    thinking: '',
    citations: [],
    usage: null,
    resolvedMode: null,
    status: 'done',
    reconnectCount: 0,
    errorCode: null,
    errorMessage: null,
    coverageJobId: null,
    scopeSnapshot: null,
    serverMessageId: null,
    generationId: null,
    ...overrides,
  }
}

function renderPanel(turns: ResearchChatTurn[], isStreaming = false) {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: 0 } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider userId={USER_ID} projectId={PROJECT_ID} role="owner">
        <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
          <ResearchChatPanel
            turns={turns}
            isStreaming={isStreaming}
            onSend={vi.fn()}
            onSendCoverage={vi.fn()}
            coverageEnabled={false}
            sessionRef={null}
          />
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

describe('ResearchChatPanel：每轮执行事实徽标', () => {
  it('3×7 矩阵：徽标按真实 send/reason 渲染（未知值保留原文回退未记录）', () => {
    const sends: ContextSendState[] = ['sent', 'not_sent', 'unknown']
    const reasons = [
      'completed',
      'pre_accept_blocked',
      'pre_send_blocked',
      'provider_rejected',
      'output_budget_exhausted',
      'outcome_unknown',
      'unrecorded',
    ]
    for (const send of sends) {
      for (const reason of reasons) {
        const { unmount } = renderPanel([
          turn({ contextExecution: execution(send, reason) }),
        ])
        const badge = screen.getByTestId('chat-turn-execution')
        expect(badge.getAttribute('data-send')).toBe(send)
        expect(badge.getAttribute('data-reason')).toBe(reason)
        expect(badge.textContent).toContain(`research.execution.send.${send}`)
        expect(badge.textContent).toContain(`research.execution.reason.${reason}`)
        // 真实事实覆盖乐观 status：任何 send/reason 都不能渲染成「进行中」。
        expect(screen.queryByTestId('chat-streaming')).toBeNull()
        unmount()
      }
    }
  })

  it('已记录但未知的 reason 保留原文并显示「未知（原文）」', () => {
    renderPanel([turn({ contextExecution: execution('sent', 'brand_new') })])
    const badge = screen.getByTestId('chat-turn-execution')
    expect(badge.getAttribute('data-reason')).toBe('brand_new')
    expect(badge.textContent).toContain('research.execution.reason.unknownValue')
    expect(badge.textContent).not.toContain('research.execution.reason.unrecorded')
  })

  it('current.model_calls 只表达存在性：0 → 未调用，>0 → 已调用', () => {
    const { unmount } = renderPanel([
      turn({
        contextExecution: execution('not_sent', 'pre_accept_blocked', 'pre_accept_blocked', {
          modelCalls: 0,
        }),
      }),
    ])
    const zero = screen.getByTestId('chat-turn-execution')
    expect(zero.textContent).toContain('research.execution.modelCallsCurrentNotCalled')
    unmount()
    renderPanel([turn({ contextExecution: execution('sent', 'completed') })])
    const called = screen.getByTestId('chat-turn-execution')
    expect(called.textContent).toContain('research.execution.modelCallsCurrentCalled')
  })

  it('缺 context_execution → 「未知（未记录）」，不当成已发送/未发送', () => {
    renderPanel([turn({ contextExecution: undefined })])
    const badge = screen.getByTestId('chat-turn-execution')
    expect(badge.getAttribute('data-send')).toBe('unknown')
    expect(badge.getAttribute('data-reason')).toBe('unrecorded')
    expect(badge.textContent).toContain('research.execution.sendUnknownValue')
    expect(badge.textContent).not.toContain('research.execution.send.sent')
  })

  it('乐观 pending + not_sent：不显示进行中（chat-streaming 隐藏）', () => {
    renderPanel(
      [turn({ status: 'streaming', contextExecution: execution('not_sent', 'pre_send_blocked') })],
      true,
    )
    expect(screen.queryByTestId('chat-streaming')).toBeNull()
    expect(screen.getByTestId('chat-turn-execution').getAttribute('data-send')).toBe('not_sent')
  })

  it('乐观 pending + sent：保留进行中指示', () => {
    renderPanel([turn({ status: 'streaming', contextExecution: execution('sent', 'completed') })], true)
    expect(screen.getByTestId('chat-streaming')).not.toBeNull()
  })

  it('上一轮 not_sent + 新一轮 streaming（尚无事实）→ 进行中仍可见', () => {
    // 回归：会话级「最近一条带事实的 turn」会落到上一轮 not_sent，
    // 把本轮进行中误隐藏；判定必须只认正在流式的那一轮。
    renderPanel(
      [
        turn({ id: 'u1', content: 'q1', contextExecution: execution('not_sent', 'pre_send_blocked') }),
        turn({ id: 'u2', content: 'q2', status: 'streaming', contextExecution: undefined }),
      ],
      true,
    )
    expect(screen.getByTestId('chat-streaming')).not.toBeNull()
  })

  it('send=unknown + model_calls=0 → 「模型调用未知」，不断言未调用', () => {
    renderPanel([
      turn({ contextExecution: execution('unknown', 'completed', 'completed', { modelCalls: 0 }) }),
    ])
    const badge = screen.getByTestId('chat-turn-execution')
    expect(badge.textContent).toContain('research.execution.modelCallsUnknown')
    expect(badge.textContent).not.toContain('research.execution.modelCallsCurrentNotCalled')
    expect(badge.textContent).not.toContain('research.execution.modelCallsCurrentCalled')
  })

  it('usage.estimated=true 显示估算徽标；false 不显示', () => {
    const { unmount } = renderPanel([
      turn({
        contextExecution: execution('sent', 'completed', 'completed', {
          usage: { inputTokens: 10, outputTokens: 5, estimated: true },
        }),
      }),
    ])
    expect(screen.getByTestId('chat-execution-usage-estimated')).not.toBeNull()
    unmount()
    renderPanel([turn({ contextExecution: execution() })])
    expect(screen.queryByTestId('chat-execution-usage-estimated')).toBeNull()
  })

  it('durable 刷新：assistant 行的事实回填给相邻 user 轮', () => {
    renderPanel([
      turn({ id: 'u1', role: 'user', contextExecution: undefined }),
      turn({ id: 'a1', role: 'assistant', content: 'a1', contextExecution: execution() }),
    ])
    const badge = screen.getByTestId('chat-turn-execution')
    expect(badge.getAttribute('data-send')).toBe('sent')
    expect(badge.textContent).toContain('research.execution.send.sent')
    expect(badge.textContent).not.toContain('research.execution.sendUnknownValue')
  })

  it('详情行（wire context_execution）→ 回填 → user 徽标显示后端事实（刷新全链路）', () => {
    // 起点是 GET 详情返回的持久化行（snake_case），而不是已投影的 turn：
    // 覆盖 parseContextExecution → messageRowToTurn → backfillUserTurnExecution
    // → 面板徽标 的完整刷新链路（第四轮审查 High 的验收面）。
    const userRow = messageRowToTurn({
      message_id: 'msg_u1',
      role: 'user',
      content: 'q1',
    } as never)
    const assistantRow = messageRowToTurn({
      message_id: 'msg_a1',
      role: 'assistant',
      content: 'a1',
      context_execution: {
        contract: 'context-execution-v1',
        current: {
          send: 'sent',
          reason: 'output_budget_exhausted',
          model_calls: 1,
          usage: { input_tokens: 10, output_tokens: 4, estimated: true },
          stage_key: 'stage_1',
        },
        task: {
          send: 'sent',
          reason: 'completed',
          model_calls: 3,
          usage: { input_tokens: 30, output_tokens: 12, estimated: false },
        },
      },
    } as never)
    expect(userRow).not.toBeNull()
    expect(assistantRow).not.toBeNull()
    renderPanel([userRow as ResearchChatTurn, assistantRow as ResearchChatTurn])
    const badge = screen.getByTestId('chat-turn-execution')
    expect(badge.getAttribute('data-send')).toBe('sent')
    expect(badge.getAttribute('data-reason')).toBe('output_budget_exhausted')
    expect(badge.textContent).toContain('research.execution.send.sent')
    expect(badge.textContent).toContain('research.execution.reason.output_budget_exhausted')
    expect(badge.textContent).not.toContain('research.execution.sendUnknownValue')
    expect(screen.getByTestId('chat-execution-usage-estimated')).not.toBeNull()
  })
})

describe('ResearchChatPanel：状态区会话级执行摘要', () => {
  it('展示 task 汇总（最近一条带执行事实的 turn）', () => {
    renderPanel([
      turn({ id: 'u1', contextExecution: execution('sent', 'completed', 'completed') }),
      turn({
        id: 'u2',
        role: 'assistant',
        content: 'a1',
        contextExecution: execution('not_sent', 'pre_send_blocked', 'pre_send_blocked'),
      }),
    ])
    const summary = screen.getByTestId('chat-execution-summary')
    expect(summary.getAttribute('data-send')).toBe('sent')
    expect(summary.getAttribute('data-reason')).toBe('pre_send_blocked')
    expect(summary.textContent).toContain('research.execution.sessionLabel')
    expect(summary.textContent).toContain('research.execution.modelCalls')
    expect(summary.textContent).toContain('research.execution.usage')
  })

  it('全部 turn 无执行事实 → 摘要显示「未知（未记录）」而非 0', () => {
    renderPanel([turn({ contextExecution: undefined })])
    const summary = screen.getByTestId('chat-execution-summary')
    expect(summary.getAttribute('data-send')).toBe('unknown')
    expect(summary.textContent).toContain('research.execution.sendUnknownValue')
    expect(summary.textContent).toContain('research.execution.modelCallsUnknown')
    expect(summary.textContent).toContain('research.execution.usageUnknown')
  })

  it('task 域 completed 使用「最近一轮已完成」专文文案', () => {
    renderPanel([turn({ contextExecution: execution('sent', 'completed', 'completed') })])
    const summary = screen.getByTestId('chat-execution-summary')
    expect(summary.textContent).toContain('research.execution.reason.completedTask')
  })

  it('task 域 send=unknown + model_calls=0 → 「模型调用未知」，不显示 0 次调用', () => {
    // 回归：task 汇总曾只在 current 域应用 send=unknown 拦截，导致会话级
    // send 未确认时仍把 model_calls=0 渲染成「0 次模型调用」。
    const base = execution('sent', 'completed', 'completed')
    const unknownTask: ContextExecution = {
      ...base,
      task: leg('unknown', 'unrecorded', { modelCalls: 0 }),
    }
    renderPanel([turn({ contextExecution: unknownTask })])
    const summary = screen.getByTestId('chat-execution-summary')
    expect(summary.getAttribute('data-send')).toBe('unknown')
    expect(summary.textContent).toContain('research.execution.modelCallsUnknown')
    // 不得回落到「{{count}} 次模型调用」文案（t mock 只回 key 本身）
    expect(summary.textContent ?? '').not.toMatch(/research\.execution\.modelCalls(?!Unknown)/)
  })

  it('空会话不渲染摘要', () => {
    renderPanel([])
    expect(screen.queryByTestId('chat-execution-summary')).toBeNull()
  })
})

describe('conversationTurnToTurns：controller 投影保留执行事实', () => {
  function controllerTurn(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
    return {
      identity: createTurnIdentity({
        authGeneration: 1,
        sessionKey: 's',
        turnId: 'turn-1',
        draftToken: 'draft_1',
        idempotencyKey: `s1_${'b'.repeat(64)}`,
        requestedRevision: 0,
        editorIntentHash: 'a'.repeat(64),
      }),
      state: 'streaming',
      sse: createSseState(),
      query: 'q1',
      operationId: null,
      accepted: null,
      errorCode: null,
      errorMessage: null,
      gapDetected: false,
      lookup: null,
      clearPending: false,
      incomplete: false,
      external: false,
      noteContext: null,
      contextExecution: null,
      contextLevel: 'focused',
      scopeSnapshot: null,
      ...overrides,
    }
  }

  it('user/assistant 两行都旁挂同一执行事实（含 not_sent）', () => {
    const ce = execution('not_sent', 'pre_send_blocked')
    const sse = { ...createSseState(), answer: 'a1' }
    const rows = conversationTurnToTurns(controllerTurn({ sse, contextExecution: ce }))
    expect(rows).toHaveLength(2)
    expect(rows[0].contextExecution).toEqual(ce)
    expect(rows[1].contextExecution).toEqual(ce)
  })

  it('无执行事实 → null（未知，不伪造）', () => {
    const rows = conversationTurnToTurns(controllerTurn())
    for (const row of rows) {
      expect(row.contextExecution).toBeNull()
    }
  })

  it('#1731 MEDIUM-2/HIGH-3：投影保留冻结的 scopeSnapshot 与 contextLevel', () => {
    const scopeSnapshot = {
      mode: 'selected' as const,
      sourceIds: ['src_1'],
      noteIds: ['note_1'],
      singleSourceId: null,
    }
    const sse = { ...createSseState(), answer: 'a1' }
    const rows = conversationTurnToTurns(
      controllerTurn({ sse, contextLevel: 'document', scopeSnapshot }),
    )
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.contextLevel).toBe('document')
      expect(row.scopeSnapshot).toEqual({
        mode: 'selected',
        sourceIds: ['src_1'],
        noteIds: ['note_1'],
        singleSourceId: null,
      })
    }
  })
})
