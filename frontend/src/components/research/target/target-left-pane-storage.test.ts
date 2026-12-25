import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TARGET_LEFT_PANE_WIDTH_STORAGE_KEY,
  readStoredTargetLeftPaneWidth,
  writeStoredTargetLeftPaneWidth,
} from './target-left-pane-storage'

// 左栏可调宽度（2026-12-25 增补）：localStorage 持久化的读写与容错。
// 组件挂载时读一次、操作结束时写一次；存储层只做数值合法性校验，
// 范围夹紧（240–640 与中央列 ≥640）由 target-layout.ts 负责。

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('target-left-pane-storage', () => {
  it('key 固定为 rdlens.research.target.left-pane-width', () => {
    expect(TARGET_LEFT_PANE_WIDTH_STORAGE_KEY).toBe('rdlens.research.target.left-pane-width')
  })

  it('写入后读回相同数值（取整）', () => {
    writeStoredTargetLeftPaneWidth(342)
    expect(window.localStorage.getItem(TARGET_LEFT_PANE_WIDTH_STORAGE_KEY)).toBe('342')
    expect(readStoredTargetLeftPaneWidth()).toBe(342)

    writeStoredTargetLeftPaneWidth(341.6)
    expect(readStoredTargetLeftPaneWidth()).toBe(342)
  })

  it('缺失 / 非法值读回 undefined（由布局层回落默认 282）', () => {
    expect(readStoredTargetLeftPaneWidth()).toBeUndefined()
    for (const raw of ['', '   ', 'abc', '0', '-10', 'NaN', 'Infinity']) {
      window.localStorage.setItem(TARGET_LEFT_PANE_WIDTH_STORAGE_KEY, raw)
      expect(readStoredTargetLeftPaneWidth()).toBeUndefined()
    }
  })

  it('越界值原样读回，不在存储层夹紧（夹紧交给布局层）', () => {
    window.localStorage.setItem(TARGET_LEFT_PANE_WIDTH_STORAGE_KEY, '9999')
    expect(readStoredTargetLeftPaneWidth()).toBe(9999)
  })

  it('非有限 / 非正数写入被忽略', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 0, -12]) {
      writeStoredTargetLeftPaneWidth(value)
      expect(readStoredTargetLeftPaneWidth()).toBeUndefined()
    }
  })

  it('存储抛错时静默降级（读 undefined、写不抛）', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(readStoredTargetLeftPaneWidth()).toBeUndefined()
    expect(() => writeStoredTargetLeftPaneWidth(300)).not.toThrow()
  })

  it('SSR（window 未定义）时读回 undefined、写入静默忽略', () => {
    vi.stubGlobal('window', undefined)
    try {
      expect(readStoredTargetLeftPaneWidth()).toBeUndefined()
      expect(() => writeStoredTargetLeftPaneWidth(300)).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
