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
 *
 * 部署前提（review-3b-v6fix-r1 MEDIUM）：后端该位为
 * `c05_enabled && session_contract_enabled`（RDLens
 * `src/rdlens/research/router.py:817-822`）；source 会话 v6 本身不依赖
 * C-05（`_session_capabilities` 只对 global 要求 C-05，`router.py:3941-3946`），
 * 但 `/models` 未暴露独立的 v6/session 版本能力位，纯前端没有其他无歧义
 * 信号。故保留 `all_with_note=true` 为唯一代理门控：部署必须同时启用
 * C-05 与 session contract，否则来源会话也保守走 legacy（功能安全、
 * 非回归），不伪造能力位、不改后端。
 *
 * 选段互斥（review-3b-v6fix-r1 HIGH）：后端 v6 payload 禁止
 * `selection_context`（RDLens `session/submission.py:1091-1122`，仅 V3
 * 允许选段），因此请求携带选段时必须抑制两个版本字段、回退 V3 legacy。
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

export interface RequestVersionNegotiationOptions {
  /**
   * 当前请求是否携带非空 `selection_context`。后端 v6 payload 禁止选段
   * （仅 v3 可携带；`submission.py` 对 v6 + selection_context 直接拒绝），
   * 因此只要请求带选段就必须省略两个版本字段、回退 V3 legacy。
   */
  readonly hasSelectionContext?: boolean
}

function v6Versions(): NegotiatedRequestVersions {
  return {
    request_budget_policy_version: RESEARCH_BUDGET_POLICY_VERSION_V6,
    scope_policy_version: RESEARCH_SCOPE_POLICY_VERSION_V6,
  }
}

/**
 * `/models` 能力 → 出站版本字段（仅明确 all_with_note=true 且无选段时
 * 成对返回；旧/未知能力或携带 selection_context 一律 `{}`）。
 */
export function negotiatedRequestVersions(
  capabilities: ResearchCapabilities | null | undefined,
  options: RequestVersionNegotiationOptions = {},
): Partial<NegotiatedRequestVersions> {
  if (options.hasSelectionContext === true) return {}
  return allWithNoteAllowed(capabilities) ? v6Versions() : {}
}

/**
 * 模块级范围能力快照 → 出站版本字段。`known=false`（能力未落地/未知）即使
 * allWithNote 为真也保守走 legacy；hooks 在 transport 构造时读取一次并按
 * idempotencyKey 冻结。
 */
export function negotiatedRequestVersionsFromSnapshot(
  snapshot: ResearchScopeCapabilitiesSnapshot = getResearchScopeCapabilities(),
  options: RequestVersionNegotiationOptions = {},
): Partial<NegotiatedRequestVersions> {
  if (options.hasSelectionContext === true) return {}
  return snapshot.known && snapshot.allWithNote ? v6Versions() : {}
}

export type NegotiatedRequestVersionsCache = Map<
  string,
  Partial<NegotiatedRequestVersions>
>

export interface FrozenNegotiatedRequestVersionsOptions
  extends RequestVersionNegotiationOptions {
  readonly snapshot?: ResearchScopeCapabilitiesSnapshot
}

/**
 * 按 idempotencyKey 冻结 v6 协商结果：首次决定（含“因携带选段/能力未知
 * 而回退 legacy”）后，同一提交的重试/重放复用该结果，不随能力或选段
 * 状态变化翻转。
 *
 * 安全兜底：任何实际携带非空 selection_context 的请求都绝不返回 v6
 * 字段（即使该键首次无选段时已冻结 v6），避免触发后端 422/409。
 */
export function frozenNegotiatedRequestVersions(
  cache: NegotiatedRequestVersionsCache,
  idempotencyKey: string,
  options: FrozenNegotiatedRequestVersionsOptions = {},
): Partial<NegotiatedRequestVersions> {
  const frozen = cache.get(idempotencyKey)
  if (frozen !== undefined) {
    return options.hasSelectionContext === true ? {} : frozen
  }
  const negotiated = negotiatedRequestVersionsFromSnapshot(
    options.snapshot,
    options,
  )
  cache.set(idempotencyKey, negotiated)
  return options.hasSelectionContext === true ? {} : negotiated
}

/**
 * 成对校验 marker 中的版本字段：都缺失合法（legacy），都存在必须是正确
 * 字面值；只出现一个、值不符，或与非空 `selection_context` 同时出现
 * （后端 v6 禁止选段）→ false（拒绝复用坏快照）。
 */
export function hasValidRequestVersionFields(
  body: Readonly<Record<string, unknown>>,
): boolean {
  const hasBudget = 'request_budget_policy_version' in body
  const hasScope = 'scope_policy_version' in body
  if (!hasBudget && !hasScope) return true
  const paired =
    hasBudget &&
    hasScope &&
    body.request_budget_policy_version === RESEARCH_BUDGET_POLICY_VERSION_V6 &&
    body.scope_policy_version === RESEARCH_SCOPE_POLICY_VERSION_V6
  if (!paired) return false
  const selectionContext = body.selection_context
  return selectionContext === undefined || selectionContext === null
}
