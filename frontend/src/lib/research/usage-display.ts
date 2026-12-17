import { resolveExecutionView, type ContextExecution } from './execution-state'
import type { ResearchTokenUsage } from './types'

export interface UsageUnknownInput {
  readonly usage: ResearchTokenUsage | null | undefined
  readonly contextExecution?: ContextExecution | null
  readonly recordVisibility?: string | null
  readonly degradationReasons?: readonly string[] | null
}

/**
 * 判断一轮 assistant 的 usage 是否属于「受限/不可确认」而不得显示为真实数字
 * （尤其不得显示成 `0 in / 0 out`）。
 *
 * 设计 §3.5 / G5-D B4：
 * - 受限可见性（restricted 或 legacy `content_restricted` 降级）→ 受限期投影；
 * - `context_execution` 已协商但当前 leg 的 usage 被剥离（null）→ 未知；
 * - `{input_tokens:0, output_tokens:0}` 且无正向 thinking 计数 → 受限零哨兵
 *   （真实模型调用不会消耗 0 token；服务端以 0 作为删除值哨兵）；
 * - usage 缺失 → 未知。
 *
 * 正常的正数 usage 才保持原有数字展示格式。
 */
export function isRedactedOrUnknownUsage(input: UsageUnknownInput): boolean {
  if (input.recordVisibility === 'restricted') return true
  if (input.degradationReasons?.includes('content_restricted') === true) return true
  if (
    input.contextExecution != null &&
    resolveExecutionView(input.contextExecution).usage === null
  ) {
    return true
  }
  const usage = input.usage
  if (usage == null) return true
  if (usage.input_tokens === 0 && usage.output_tokens === 0) {
    return !(typeof usage.thinking_tokens === 'number' && usage.thinking_tokens > 0)
  }
  return false
}
