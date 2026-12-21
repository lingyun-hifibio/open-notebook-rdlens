/**
 * RDLens #1731 PR3b：范围能力（`capabilities.scope_capabilities`）的模块级桥。
 *
 * 背景：`scope.tsx` 的 provider 位于 shell 层，无法从 target 壳的
 * `use-research-global-model` 直接传 props（写入范围不含 shell）。这里用
 * 一个 fail-closed 的模块级快照承载后端协商事实：
 * - 默认 `{ allWithNote: false }`（旧契约保持阻断）；
 * - `use-research-global-model` 在 `/models` 返回后写入真值，卸载/切换项目时 reset；
 * - `scope.tsx` / composer / scope bar 通过 `useSyncExternalStore` 读取。
 */
import { useSyncExternalStore } from 'react'

export interface ResearchScopeCapabilitiesSnapshot {
  readonly allWithNote: boolean
}

const FAIL_CLOSED: ResearchScopeCapabilitiesSnapshot = { allWithNote: false }

let snapshot: ResearchScopeCapabilitiesSnapshot = FAIL_CLOSED
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function getResearchScopeCapabilities(): ResearchScopeCapabilitiesSnapshot {
  return snapshot
}

export function setResearchScopeCapabilities(next: Partial<ResearchScopeCapabilitiesSnapshot>): void {
  const allWithNote = next.allWithNote === true
  if (snapshot.allWithNote === allWithNote) return
  snapshot = { allWithNote }
  emit()
}

export function resetResearchScopeCapabilities(): void {
  if (snapshot.allWithNote === false) return
  snapshot = FAIL_CLOSED
  emit()
}

export function subscribeResearchScopeCapabilities(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** React 绑定：组件订阅能力快照（SSR/测试默认 fail-closed）。 */
export function useResearchScopeCapabilities(): ResearchScopeCapabilitiesSnapshot {
  return useSyncExternalStore(
    subscribeResearchScopeCapabilities,
    getResearchScopeCapabilities,
    getResearchScopeCapabilities,
  )
}
