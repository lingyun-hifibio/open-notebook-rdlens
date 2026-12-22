/**
 * RDLens #1731 PR3b：范围能力（`capabilities.scope_capabilities`）的模块级桥。
 *
 * 背景：`scope.tsx` 的 provider 位于 shell 层，无法从 target 壳的
 * `use-research-global-model` 直接传 props（写入范围不含 shell）。这里用
 * 一个 fail-closed 的模块级快照承载后端协商事实：
 * - 默认 `{ allWithNote: false, known: false }`（未知态；旧契约保持阻断）；
 * - `use-research-global-model` 在 `/models` 成功返回后写入真值（known=true），
 *   只有最后一个发布者卸载/切换项目时才 reset；
 * - `scope.tsx` / composer / scope bar 通过 `useSyncExternalStore` 读取；
 * - 能力未知（known=false）时保留已持久化的 all+Note，不做破坏性归一——
 *   能力到达后再按真值归一（HIGH-2）。
 */
import { useSyncExternalStore } from 'react'

export interface ResearchScopeCapabilitiesSnapshot {
  readonly allWithNote: boolean
  /** `/models` 能力是否已落地（false = 未知/待定）。 */
  readonly known: boolean
}

const FAIL_CLOSED: ResearchScopeCapabilitiesSnapshot = { allWithNote: false, known: false }

let snapshot: ResearchScopeCapabilitiesSnapshot = FAIL_CLOSED
const listeners = new Set<() => void>()
const owners = new Set<string>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function getResearchScopeCapabilities(): ResearchScopeCapabilitiesSnapshot {
  return snapshot
}

export function setResearchScopeCapabilities(
  next: { allWithNote?: boolean; known?: boolean },
): void {
  const allWithNote = next.allWithNote === true
  const known = next.known !== false
  if (snapshot.allWithNote === allWithNote && snapshot.known === known) return
  snapshot = { allWithNote, known }
  emit()
}

export function resetResearchScopeCapabilities(): void {
  if (snapshot === FAIL_CLOSED) return
  snapshot = FAIL_CLOSED
  emit()
}

/**
 * 能力发布者生命周期（HIGH-2）：多个 `use-research-global-model` 实例共享
 * 同一份能力，任一实例卸载不得清空其它实例正在提供的能力；只有最后一个
 * 发布者释放时才回到未知态。
 */
export function acquireResearchScopeCapabilities(owner: string): () => void {
  owners.add(owner)
  return () => {
    owners.delete(owner)
    if (owners.size === 0) resetResearchScopeCapabilities()
  }
}

export function subscribeResearchScopeCapabilities(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** React 绑定：组件订阅能力快照（SSR/测试默认未知 + fail-closed）。 */
export function useResearchScopeCapabilities(): ResearchScopeCapabilitiesSnapshot {
  return useSyncExternalStore(
    subscribeResearchScopeCapabilities,
    getResearchScopeCapabilities,
    getResearchScopeCapabilities,
  )
}

/**
 * 能力未知时不把已持久化的 all+Note 判为非法（待定态按可保留处理）；
 * 已知时严格按 `allWithNote`。
 */
export function allWithNotePendingOrAllowed(
  capabilities: ResearchScopeCapabilitiesSnapshot = getResearchScopeCapabilities(),
): boolean {
  return !capabilities.known || capabilities.allWithNote
}
