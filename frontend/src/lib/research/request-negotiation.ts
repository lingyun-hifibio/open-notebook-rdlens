/**
 * RDLens #1731 PR3b/U1：headed Chat 提交的 v6 策略版本协商。
 *
 * 后端（main 8a96f4ec5）只从请求体显式字段门控 v6，无 header/env/config
 * 默认开启路径：
 * - `request_budget_policy_version: "research-budget-v2"`
 * - `scope_policy_version: "research-scope-v2"`
 * 两个字段必须同时发送正确字面值；v6 + research-scope-v2 才允许 all+Note。
 *
 * `/models` 没有单独的 v6 版本字段，唯一可靠的部署能力信号是
 * `capabilities.scope_capabilities.all_with_note === true`（旧后端从不
 * 返回该能力，前端 3b 已用它做 fail-closed 的 all+Note 协商）。旧后端对
 * 未知请求字段 `extra="forbid"` 会 422，因此能力未知/旧能力必须省略这两个
 * 字段（保守走 legacy），不得仅按代码版本或全局开关发送。
 */
import { allWithNoteAllowed } from './context-capabilities'
import {
  getResearchScopeCapabilities,
  type ResearchScopeCapabilitiesSnapshot,
} from './scope-capabilities'
import type { ResearchCapabilities } from './types'

export const RESEARCH_BUDGET_POLICY_VERSION_V6 = 'research-budget-v2'
export const RESEARCH_SCOPE_POLICY_VERSION_V6 = 'research-scope-v2'

export interface NegotiatedRequestVersions {
  request_budget_policy_version: typeof RESEARCH_BUDGET_POLICY_VERSION_V6
  scope_policy_version: typeof RESEARCH_SCOPE_POLICY_VERSION_V6
}

function v6Versions(): NegotiatedRequestVersions {
  return {
    request_budget_policy_version: RESEARCH_BUDGET_POLICY_VERSION_V6,
    scope_policy_version: RESEARCH_SCOPE_POLICY_VERSION_V6,
  }
}

/** `/models` 能力 → 出站版本字段（仅明确 all_with_note=true 时成对返回）。 */
export function negotiatedRequestVersions(
  capabilities: ResearchCapabilities | null | undefined,
): Partial<NegotiatedRequestVersions> {
  return allWithNoteAllowed(capabilities) ? v6Versions() : {}
}

/**
 * 模块级范围能力快照 → 出站版本字段。`known=false`（能力未落地/未知）即使
 * allWithNote 为真也保守走 legacy；hooks 在 transport 构造时读取一次并按
 * idempotencyKey 冻结。
 */
export function negotiatedRequestVersionsFromSnapshot(
  snapshot: ResearchScopeCapabilitiesSnapshot = getResearchScopeCapabilities(),
): Partial<NegotiatedRequestVersions> {
  return snapshot.known && snapshot.allWithNote ? v6Versions() : {}
}

/**
 * 成对校验 marker 中的版本字段：都缺失合法（legacy），都存在必须是正确
 * 字面值；只出现一个或值不符 → false（拒绝复用坏快照）。
 */
export function hasValidRequestVersionFields(
  body: Readonly<Record<string, unknown>>,
): boolean {
  const hasBudget = 'request_budget_policy_version' in body
  const hasScope = 'scope_policy_version' in body
  if (!hasBudget && !hasScope) return true
  return (
    hasBudget &&
    hasScope &&
    body.request_budget_policy_version === RESEARCH_BUDGET_POLICY_VERSION_V6 &&
    body.scope_policy_version === RESEARCH_SCOPE_POLICY_VERSION_V6
  )
}
