/**
 * 目标壳左资料栏宽度持久化（2026-12-25 左栏可调宽度增补）。
 *
 * 独立于 `target-layout.ts`（纯函数，不读 window）：组件挂载时读取一次
 * 用户期望宽度，拖拽/键盘/双击结束时写入。存储不可用（隐私模式、隔离沙箱、
 * SSR）时静默回落默认宽度，不阻断渲染。
 */

/** localStorage key：目标壳左资料栏期望宽度（px）。 */
export const TARGET_LEFT_PANE_WIDTH_STORAGE_KEY = 'rdlens.research.target.left-pane-width'

function storage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/**
 * 读取保存的期望宽度；缺失/非法值/存储异常返回 `undefined`
 * （由布局层回落默认 282px；越界值交给布局层夹紧，不在此裁剪）。
 */
export function readStoredTargetLeftPaneWidth(): number | undefined {
  try {
    const raw = storage()?.getItem(TARGET_LEFT_PANE_WIDTH_STORAGE_KEY)
    if (raw === null || raw === undefined) return undefined
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  } catch {
    return undefined
  }
}

/** 写入期望宽度（取整）；存储异常静默忽略，本次会话内存值继续生效。 */
export function writeStoredTargetLeftPaneWidth(width: number): void {
  if (!Number.isFinite(width) || width <= 0) return
  try {
    storage()?.setItem(TARGET_LEFT_PANE_WIDTH_STORAGE_KEY, String(Math.round(width)))
  } catch {
    // 存储不可用：本次会话内存值继续生效。
  }
}
