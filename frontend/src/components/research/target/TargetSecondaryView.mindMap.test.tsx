import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { TargetSecondaryView } from './TargetSecondaryView'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'zh-CN' }),
}))
vi.mock('@/lib/embedded/workspace-context', () => ({
  useResearchWorkspace: () => ({ projectId: 'proj_1' }),
}))
vi.mock('@/lib/hooks/use-research', () => ({
  useResearchSources: () => ({ data: { items: [] } }),
}))
vi.mock('../ComparePanel', () => ({ ComparePanel: () => <div data-testid="compare-panel" /> }))

afterEach(() => cleanup())

describe('#1482 思维导图次级视图', () => {
  it('renders the mind map panel without inheriting compare scope blocking', () => {
    render(
      <TargetSecondaryView
        view="mindmap"
        onBack={vi.fn()}
        scopeBlockedText="blocked"
        mindMapPanel={<div data-testid="panel" />}
      />,
    )
    expect(screen.getByTestId('rdlens-target-secondary-mindmap')).toBeDefined()
    expect(screen.getByText('research.target.secondary.mindMap')).toBeDefined()
    expect(screen.getByTestId('panel')).toBeDefined()
    expect(screen.queryByTestId('compare-panel')).toBeNull()
  })

  it('keeps compare branch intact and returns from header', () => {
    const onBack = vi.fn()
    render(
      <TargetSecondaryView
        view="compare"
        onBack={onBack}
        scopeBlockedText={null}
        compare={{
          isCreating: false,
          error: null,
          errorCode: null,
          onCreate: async () => true,
          modelBlocked: false,
          blockedHint: null,
          c05Ready: false,
        }}
        mindMapPanel={<div data-testid="panel" />}
      />,
    )
    expect(screen.getByTestId('compare-panel')).toBeDefined()
    fireEvent.click(screen.getByRole('button'))
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})
