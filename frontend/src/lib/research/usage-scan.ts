/**
 * G5-D E2E 证据扫描器：只把真正的 token 用量字段当作 usage，
 * 不把估算/序列化/结算类 `*_tokens` 字段误判为真实用量泄漏。
 *
 * 背景：受限 detail 的 `context_report.serialized_input_tokens`（合法正数）与
 * 审计的 `estimated_input_tokens` / `charged_tokens` / `reserved_tokens` /
 * `provider_*_tokens`（合法结算字段）都以 `_tokens` 结尾；若按后缀泛扫，
 * 会在正确后端响应上误报为「泄露真实 usage」。
 */

const USAGE_NUMBER_KEYS = new Set([
  'input_tokens',
  'output_tokens',
  'thinking_tokens',
  'prompt_tokens',
  'completion_tokens',
  'total_prompt_tokens',
  'total_completion_tokens',
  'cached_tokens',
  'cached_input_tokens',
  'cache_read_input_tokens',
  'cache_write_input_tokens',
  'total_tokens',
  'reasoning_tokens',
])

/** 明确不是真实 usage 的估算/序列化/结算字段（即使位于 usage 子树内也排除）。 */
const NON_USAGE_TOKEN_KEYS = new Set([
  'serialized_input_tokens',
  'estimated_input_tokens',
  'charged_tokens',
  'reserved_tokens',
  'provider_input_tokens',
  'provider_total_tokens',
])

const USAGE_CONTAINER_KEYS = new Set(['usage', 'token_usage'])

function isUsageField(key: string, insideUsageContainer: boolean): boolean {
  if (NON_USAGE_TOKEN_KEYS.has(key)) return false
  if (USAGE_CONTAINER_KEYS.has(key)) return true
  if (USAGE_NUMBER_KEYS.has(key)) return true
  return insideUsageContainer && key.endsWith('_tokens')
}

export interface UsageScan {
  readonly values: Array<{ path: string; value: number }>
  readonly positive: Array<{ path: string; value: number }>
  /** 非数值 usage 字段（如字符串化数字）——调用方 shape 断言应拒绝。 */
  readonly nonNumeric: Array<{ path: string; value: unknown }>
}

/** 递归扫描 JSON 中真正的 token 用量数字，用于「不得泄露真实 usage」断言。 */
export function scanUsageNumbers(value: unknown, path = '$'): UsageScan {
  const values: Array<{ path: string; value: number }> = []
  const positive: Array<{ path: string; value: number }> = []
  const nonNumeric: Array<{ path: string; value: unknown }> = []
  const walk = (node: unknown, nodePath: string, insideUsage: boolean): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) =>
        walk(item, `${nodePath}[${index}]`, insideUsage),
      )
      return
    }
    if (node === null || typeof node !== 'object') return
    for (const [key, inner] of Object.entries(
      node as Record<string, unknown>,
    )) {
      const innerPath = `${nodePath}.${key}`
      const childInsideUsage = insideUsage || USAGE_CONTAINER_KEYS.has(key)
      if (typeof inner === 'number') {
        if (isUsageField(key, insideUsage)) {
          values.push({ path: innerPath, value: inner })
          if (inner > 0) positive.push({ path: innerPath, value: inner })
        }
        continue
      }
      if (
        inner !== null &&
        typeof inner !== 'object' &&
        isUsageField(key, insideUsage)
      ) {
        nonNumeric.push({ path: innerPath, value: inner })
        continue
      }
      if (inner !== null && typeof inner === 'object') {
        walk(inner, innerPath, childInsideUsage)
      }
    }
  }
  walk(value, path, false)
  return { values, positive, nonNumeric }
}
