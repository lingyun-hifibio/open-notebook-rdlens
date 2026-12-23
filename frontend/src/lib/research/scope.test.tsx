import { act, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ResearchScopeProvider,
  formatScopeLabel,
  scopeStorageKey,
  useResearchScope,
  validateResearchScope,
} from './scope'
import {
  resetResearchScopeCapabilities,
  setResearchScopeCapabilities,
} from './scope-capabilities'

const projectId = 'proj_1'
const userId = 'user_1'

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <ResearchScopeProvider projectId={projectId} userId={userId}>
      {children}
    </ResearchScopeProvider>
  )
}

function ScopeProbe() {
  const { mode, selectedSourceIds } = useResearchScope()
  return <output data-testid="scope-probe">{`${mode}:${selectedSourceIds.join(',')}`}</output>
}

describe('ResearchScopeProvider', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('restores a valid selected scope only from this user and project key', () => {
    localStorage.setItem(
      scopeStorageKey(userId, projectId),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_1'], noteIds: ['note_1'] }),
    )
    localStorage.setItem(
      scopeStorageKey('other_user', projectId),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['other'], noteIds: [] }),
    )

    const { result } = renderHook(() => useResearchScope(), { wrapper })

    expect(result.current.mode).toBe('selected')
    expect(result.current.selectedSourceIds).toEqual(['src_1'])
    expect(result.current.selectedNoteIds).toEqual(['note_1'])
  })

  it('rejects an empty selected scope instead of expanding it to the project', () => {
    expect(
      validateResearchScope({ mode: 'selected', sourceIds: [], noteIds: [] }),
    ).toEqual({ valid: false, reason: 'empty_selected_scope' })

    const { result } = renderHook(() => useResearchScope(), { wrapper })
    act(() => {
      result.current.setMode('selected')
    })

    expect(result.current.mode).toBe('all')
    expect(result.current.validate()).toEqual({ valid: true })
  })

  it('keeps an empty selected scope explicit after invalid selections were reconciled', () => {
    const key = scopeStorageKey(userId, projectId)
    localStorage.setItem(key, JSON.stringify({ version: 1, mode: 'selected', sourceIds: [], noteIds: [] }))

    const { result } = renderHook(() => useResearchScope(), { wrapper })

    expect(result.current.mode).toBe('selected')
    expect(result.current.selectedSourceIds).toEqual([])
    expect(result.current.selectedNoteIds).toEqual([])
    expect(result.current.validate()).toEqual({ valid: false, reason: 'empty_selected_scope' })
    expect(localStorage.getItem(key)).not.toBeNull()
  })

  it('reconciles missing and non-selectable IDs while preserving selected mode', () => {
    localStorage.setItem(
      scopeStorageKey(userId, projectId),
      JSON.stringify({
        version: 1,
        mode: 'selected',
        sourceIds: ['src_ready', 'src_stale', 'src_pending', 'src_missing'],
        noteIds: ['note_live', 'note_missing'],
      }),
    )
    const { result } = renderHook(() => useResearchScope(), { wrapper })

    let removed: { sourceIds: string[]; noteIds: string[] } | undefined
    act(() => {
      removed = result.current.reconcileSelection(
        ['src_ready', 'src_stale'],
        ['note_live'],
      )
    })

    expect(removed).toEqual({
      sourceIds: ['src_pending', 'src_missing'],
      noteIds: ['note_missing'],
    })
    expect(result.current.mode).toBe('selected')
    expect(result.current.selectedSourceIds).toEqual(['src_ready', 'src_stale'])
    expect(result.current.selectedNoteIds).toEqual(['note_live'])
    expect(JSON.parse(localStorage.getItem(scopeStorageKey(userId, projectId)) ?? '{}')).toEqual({
      version: 1,
      mode: 'selected',
      sourceIds: ['src_ready', 'src_stale'],
      noteIds: ['note_live'],
    })
  })

  it('does not silently expand to entire project when every persisted ID is invalid', () => {
    localStorage.setItem(
      scopeStorageKey(userId, projectId),
      JSON.stringify({
        version: 1,
        mode: 'selected',
        sourceIds: ['src_missing'],
        noteIds: ['note_missing'],
      }),
    )
    const { result } = renderHook(() => useResearchScope(), { wrapper })

    act(() => {
      result.current.reconcileSelection([], [])
    })

    expect(result.current.mode).toBe('selected')
    expect(result.current.selectedSourceIds).toEqual([])
    expect(result.current.selectedNoteIds).toEqual([])
    expect(result.current.validate()).toEqual({ valid: false, reason: 'empty_selected_scope' })
  })

  it('returns a frozen dispatch snapshot that cannot drift with later scope edits', () => {
    const { result } = renderHook(() => useResearchScope(), { wrapper })

    act(() => {
      result.current.toggleSource('src_1')
    })
    const snapshot = result.current.getSnapshot()

    expect(snapshot).toEqual({ mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null })
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.sourceIds)).toBe(true)
    expect(Object.isFrozen(snapshot.noteIds)).toBe(true)

    act(() => {
      result.current.toggleNote('note_1')
    })
    expect(snapshot).toEqual({ mode: 'selected', sourceIds: ['src_1'], noteIds: [], singleSourceId: null })
  })

  it('remounts by encoded user and project identity without leaking the previous scope', () => {
    localStorage.setItem(
      scopeStorageKey('user_1', 'project_1'),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['source_for_user_1'], noteIds: [] }),
    )
    localStorage.setItem(
      scopeStorageKey('user_2', 'project_1'),
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['source_for_user_2'], noteIds: [] }),
    )

    const { rerender } = render(
      <ResearchScopeProvider userId="user_1" projectId="project_1"><ScopeProbe /></ResearchScopeProvider>,
    )
    expect(screen.getByTestId('scope-probe')).toHaveTextContent('selected:source_for_user_1')

    rerender(
      <ResearchScopeProvider userId="user_2" projectId="project_1"><ScopeProbe /></ResearchScopeProvider>,
    )
    expect(screen.getByTestId('scope-probe')).toHaveTextContent('selected:source_for_user_2')

    rerender(
      <ResearchScopeProvider userId="user_1" projectId="project_2"><ScopeProbe /></ResearchScopeProvider>,
    )
    expect(screen.getByTestId('scope-probe')).toHaveTextContent('all:')
    expect(localStorage.getItem(scopeStorageKey('user_1', 'project_2'))).toBeNull()
  })

  it('#1731 HIGH-2：能力未知时保留持久化 all+Note，能力明确不支持后才归一并保留键', () => {
    resetResearchScopeCapabilities()
    const key = scopeStorageKey(userId, projectId)
    localStorage.setItem(
      key,
      JSON.stringify({ version: 1, mode: 'all', sourceIds: [], noteIds: ['note_1'] }),
    )
    const { result } = renderHook(() => useResearchScope(), { wrapper })
    // 能力未落地（known=false）→ 不得把 all+Note 当非法丢弃。
    expect(result.current.mode).toBe('all')
    expect(result.current.selectedNoteIds).toEqual(['note_1'])
    expect(localStorage.getItem(key)).not.toBeNull()

    act(() => {
      setResearchScopeCapabilities({ allWithNote: false, known: true })
    })
    expect(result.current.mode).toBe('all')
    expect(result.current.selectedNoteIds).toEqual([])
    // 只写回归一结果，不删除 localStorage 键（不破坏其它实例的恢复）。
    expect(localStorage.getItem(key)).not.toBeNull()
    act(() => {
      resetResearchScopeCapabilities()
    })
  })

  it('#1731 F2：hydrateScope 只更新内存/provider，不写 localStorage、不递增 hydrationVersion', () => {
    const key = scopeStorageKey(userId, projectId)
    const persisted = JSON.stringify({ version: 1, mode: 'all', sourceIds: [], noteIds: [] })
    localStorage.setItem(key, persisted)
    const { result } = renderHook(() => useResearchScope(), { wrapper })
    const versionBefore = result.current.hydrationVersion

    act(() => {
      result.current.hydrateScope(
        { mode: 'selected', sourceIds: ['src_server'], noteIds: ['note_server'], singleSourceId: null },
        'sess_1',
      )
    })
    expect(result.current.mode).toBe('selected')
    expect(result.current.selectedSourceIds).toEqual(['src_server'])
    expect(result.current.selectedNoteIds).toEqual(['note_server'])
    expect(result.current.hydrationVersion).toBe(versionBefore)
    expect(localStorage.getItem(key)).toBe(persisted)
    expect(result.current.getSnapshot()).toEqual({
      mode: 'selected',
      sourceIds: ['src_server'],
      noteIds: ['note_server'],
      singleSourceId: null,
    })

    act(() => {
      result.current.toggleSource('src_user')
    })
    expect(result.current.hydrationVersion).toBe(versionBefore + 1)
    expect(localStorage.getItem(key)).not.toBe(persisted)
  })

  it('#1731 F2：hydrateScope 支持 singleSourceId 并绑定到会话', () => {
    const { result } = renderHook(() => useResearchScope(), { wrapper })
    act(() => {
      result.current.hydrateScope(
        { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: 'src_single' },
        'sess_1',
      )
    })
    expect(result.current.mode).toBe('single')
    expect(result.current.getSnapshot()).toEqual({
      mode: 'single',
      sourceIds: [],
      noteIds: [],
      singleSourceId: 'src_single',
    })
    expect(result.current.singlePin?.boundSessionId).toBe('sess_1')
  })

  it('#1731 F2：restoreLocalPreferences 恢复本机偏好到内存（不写服务端/本地）', () => {
    const key = scopeStorageKey(userId, projectId)
    localStorage.setItem(
      key,
      JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_local'], noteIds: ['note_local'] }),
    )
    const { result } = renderHook(() => useResearchScope(), { wrapper })
    act(() => {
      result.current.hydrateScope(
        { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        'sess_1',
      )
    })
    expect(result.current.mode).toBe('all')
    act(() => {
      result.current.restoreLocalPreferences()
    })
    expect(result.current.mode).toBe('selected')
    expect(result.current.selectedSourceIds).toEqual(['src_local'])
    expect(result.current.selectedNoteIds).toEqual(['note_local'])
    expect(result.current.singlePin).toBeNull()
  })

  it('#1731 HIGH-2：能力明确支持 all+Note 时保持恢复的 Note', () => {
    resetResearchScopeCapabilities()
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    const key = scopeStorageKey(userId, projectId)
    localStorage.setItem(
      key,
      JSON.stringify({ version: 1, mode: 'all', sourceIds: [], noteIds: ['note_1'] }),
    )
    const { result } = renderHook(() => useResearchScope(), { wrapper })
    expect(result.current.mode).toBe('all')
    expect(result.current.selectedNoteIds).toEqual(['note_1'])
    act(() => {
      resetResearchScopeCapabilities()
    })
  })
})

describe('formatScopeLabel（RWV2-11 K11）', () => {
  // 与 ResearchSearchPanel.v1.test 同款 t() mock（key|opts），验证内容映射
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts === undefined ? key : `${key}|${JSON.stringify(opts)}`

  it('all → Entire project 语义 key', () => {
    expect(
      formatScopeLabel({ mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null }, t),
    ).toBe('research.scopeSummary.entireProject')
  })

  it('selected 单 Source → sourceOne', () => {
    const label = formatScopeLabel(
      { mode: 'selected', sourceIds: ['s1'], noteIds: [], singleSourceId: null },
      t,
    )
    expect(label).toBe('research.scopeSummary.sourceOne')
  })

  it('selected 多 Source 单 Note → sourceMany + noteOne（join 有序）', () => {
    const label = formatScopeLabel(
      { mode: 'selected', sourceIds: ['s1', 's2'], noteIds: ['n1'], singleSourceId: null },
      t,
    )
    expect(label).toBe(
      'research.scopeSummary.sourceMany|{"count":2} · research.scopeSummary.noteOne',
    )
  })

  it('selected 空（失效 ID 清理后）→ 显式回退 selected 标签', () => {
    const label = formatScopeLabel({ mode: 'selected', sourceIds: [], noteIds: [], singleSourceId: null }, t)
    expect(label).toBe('research.layout.scope.selected')
  })
})
