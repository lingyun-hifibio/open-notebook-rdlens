'use client'

/**
 * #1502 P7：执行事实徽标（从 ResearchChatPanel 抽出共用）。
 *
 * 同一套诚实呈现规则服务三处：会话流、目标壳任务历史、旧壳任务卡。
 * 规则（优先级：真实事实 > 乐观状态）：
 * - `send` 只有 sent/not_sent/unknown；响应缺段 → 「未知（未记录）」，
 *   绝不显示成已发送或未发送；
 * - reason 已记录但未知 → 「未知（<原文>）」，与整段未记录的「未记录」区分；
 * - `usage` 缺失显示「未知」，不显示 0；`current.model_calls` 只表示本轮
 *   是否调用过模型（已调用/未调用），`task.model_calls` 才是次数。
 */

import { useTranslation } from '@/lib/hooks/use-translation'
import {
  resolveExecutionTaskView,
  resolveExecutionView,
  type ContextExecution,
  type ExecutionView,
} from '@/lib/research/execution-state'

export function ExecutionFacts({
  execution,
  scope,
  testId,
  className,
}: {
  execution: ContextExecution | null | undefined
  scope: 'current' | 'task'
  testId: string
  className?: string
}) {
  const { t } = useTranslation()
  const view: ExecutionView =
    scope === 'task' ? resolveExecutionTaskView(execution ?? null) : resolveExecutionView(execution ?? null)
  const send = view.recorded
    ? t(view.sendLabelKey)
    : t('research.execution.sendUnknownValue')
  const reason = !view.recorded || view.reason === 'unrecorded'
    ? t('research.execution.reason.unrecorded')
    : scope === 'task' && view.reason === 'completed'
      // #1502 P6（复审修复）：task 是整段会话的汇总，「本轮已完成」会让人
      // 误读成当前轮；会话摘要单给「最近一轮已完成」文案。
      ? t('research.execution.reason.completedTask')
      : view.isKnownReason
        ? t(view.reasonLabelKey)
        : t(view.reasonLabelKey, { reason: view.reason })
  // #1502 P6（复审修复）：current 的 model_calls 是 0/1 存在性，只回答
  // 「本轮是否调用过模型」；次数语义只属于 task 汇总，不能把 1 当次数展示。
  // send=unknown 时 model_calls=0 不能证明「未调用」——只报「模型调用未知」，
  // 只有 send 已确认（sent/not_sent）才允许 0/1 的已调用/未调用文案。
  // task 同理：会话级 send 未确认时 0 也不能断言「0 次模型调用」。
  const modelCalls = view.modelCalls === null
    || view.send === 'unknown'
    ? t('research.execution.modelCallsUnknown')
    : scope === 'current'
      ? t(
          view.modelCalls > 0
            ? 'research.execution.modelCallsCurrentCalled'
            : 'research.execution.modelCallsCurrentNotCalled',
        )
      : t('research.execution.modelCalls', { count: view.modelCalls })
  const usage = view.usage === null
    ? t('research.execution.usageUnknown')
    : (
        <>
          {t('research.execution.usage', {
            input: view.usage.inputTokens,
            output: view.usage.outputTokens,
          })}
          {view.usage.estimated === true && (
            <span className="ml-1" data-testid="chat-execution-usage-estimated">
              ({t('research.usageEstimatedBadge')})
            </span>
          )}
        </>
      )
  return (
    <span
      className={className ?? 'text-xs text-muted-foreground'}
      data-testid={testId}
      data-send={view.send}
      data-reason={view.reason}
    >
      {scope === 'task'
        ? t('research.execution.sessionLabel')
        : t('research.execution.currentLabel')}
      {' · '}
      {send}
      {' · '}
      {reason}
      {' · '}
      {modelCalls}
      {' · '}
      {usage}
    </span>
  )
}
