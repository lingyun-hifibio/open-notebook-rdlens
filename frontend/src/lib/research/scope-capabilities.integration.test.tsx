/**
 * #1731 MEDIUM-1：HIGH-2 能力异步竞态的真实集成测试。
 *
 * 使用真实 `ResearchScopeProvider` + 真实 `useResearchGlobalModel`（Provider）
 * + 延迟/失败的 `/models` 响应，验证：
 * - 能力未知（/models 未返回）时不丢持久化 all+Note；
 * - `/models` 返回 `capabilities.scope_capabilities.all_with_note: true` 时保持；
 * - 返回 `false` 时归一/清空 Note；
 * - `/models` 失败时保持未知且不误清。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import {
  ResearchScopeProvider,
  scopeStorageKey,
  useResearchScope,
} from '@/lib/research/scope'
import { resetResearchScopeCapabilities } from '@/lib/research/scope-capabilities'
import {
  ResearchGlobalModelProvider,
  useResearchGlobalModel,
} from '@/lib/hooks/use-research-global-model'
import { listModels, getExecutionPreferences, getExternalEgressConsent } from '@/lib/research/api'
import type { ResearchModelOption } from '@/lib/research/types'

vi.mock('@/lib/research/api', () => ({
  saveResultFromResult: vi.fn(),
  listModels: vi.fn(),
  getExecutionPreferences: vi.fn(),
  patchExecutionPreferences: vi.fn(),
  getExternalEgressConsent: vi.fn(),
  acknowledgeExternalEgressConsent: vi.fn(),
}))

vi.mock('@/lib/embedded/workspace-context', () => ({
  useResearchWorkspace: vi.fn(),
}))

const USER_ID = 'user_1'
const PROJECT_ID = 'proj_1'

const MODELS: ResearchModelOption[] = [
  {
    model_id: 'm-local',
    display_name: 'Local M',
    provider_is_external: false,
    supports_document_context: true,
    entry_context_levels: { chat: ['focused', 'document'] },
    interactive_context_levels: ['focused', 'document'],
  },
]

const PREFS = {
  project_id: PROJECT_ID,
  default_context_level: 'focused' as const,
  preferred_model_id: 'm-local',
  updated_by: 1,
  updated_at: '2026-08-28T00:00:00+00:00',
}

const CONSENT_MISSING = {
  consent: null,
  required_scope: {
    policy_version: '1',
    provider_destinations: [],
    data_categories: [],
    scope_hash: 'hash',
  },
}

function Probe() {
  const scope = useResearchScope()
  const model = useResearchGlobalModel()
  const snapshot = scope.getSnapshot()
  return (
    <output data-testid="probe">
      {`${snapshot.mode}:${snapshot.noteIds.join(',')}:${String(model.confirmedModelId)}`}
    </output>
  )
}

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <ResearchScopeProvider userId={USER_ID} projectId={PROJECT_ID}>
          <ResearchGlobalModelProvider>{children}</ResearchGlobalModelProvider>
        </ResearchScopeProvider>
      </QueryClientProvider>
    )
  }
}

function seedAllWithNote(): void {
  localStorage.setItem(
    scopeStorageKey(USER_ID, PROJECT_ID),
    JSON.stringify({ version: 1, mode: 'all', sourceIds: [], noteIds: ['note_1'] }),
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  resetResearchScopeCapabilities()
  vi.mocked(useResearchWorkspace).mockReturnValue({
    projectId: PROJECT_ID,
    role: 'owner',
    isOwner: true,
    isAdminReadonly: false,
    userId: USER_ID,
    authGeneration: 1,
  } as unknown as ReturnType<typeof useResearchWorkspace>)
  vi.mocked(getExecutionPreferences).mockResolvedValue(PREFS)
  vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  resetResearchScopeCapabilities()
})

describe('#1731 MEDIUM-1：all+Note 能力异步到达集成', () => {
  it('预置 all+Note：/models 未返回时保留，返回 all_with_note=true 后保持且 localStorage 不丢', async () => {
    seedAllWithNote()
    const models = deferred<{ models: ResearchModelOption[]; capabilities: Record<string, unknown> }>()
    vi.mocked(listModels).mockReturnValue(models.promise)
    render(<Probe />, { wrapper: makeWrapper() })

    expect(screen.getByTestId('probe').textContent).toContain('all:note_1:')
    expect(localStorage.getItem(scopeStorageKey(USER_ID, PROJECT_ID))).toContain('note_1')

    await act(async () => {
      models.resolve({
        models: MODELS,
        capabilities: { scope_capabilities: { all_with_note: true } },
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('probe').textContent).toContain('all:note_1:m-local'),
    )
    expect(localStorage.getItem(scopeStorageKey(USER_ID, PROJECT_ID))).toContain('note_1')
  })

  it('预置 all+Note：/models 返回 all_with_note=false 时归一清空 Note', async () => {
    seedAllWithNote()
    const models = deferred<{ models: ResearchModelOption[]; capabilities: Record<string, unknown> }>()
    vi.mocked(listModels).mockReturnValue(models.promise)
    render(<Probe />, { wrapper: makeWrapper() })

    expect(screen.getByTestId('probe').textContent).toContain('all:note_1:')
    await act(async () => {
      models.resolve({
        models: MODELS,
        capabilities: { scope_capabilities: { all_with_note: false } },
      })
    })
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toContain('all::m-local'))
    const persisted = localStorage.getItem(scopeStorageKey(USER_ID, PROJECT_ID))
    expect(persisted).not.toBeNull()
    expect(persisted).not.toContain('note_1')
  })

  it('/models 失败时保持未知且不误清持久化 all+Note', async () => {
    seedAllWithNote()
    vi.mocked(listModels).mockRejectedValue(new Error('network'))
    render(<Probe />, { wrapper: makeWrapper() })

    expect(screen.getByTestId('probe').textContent).toContain('all:note_1:')
    await waitFor(() => expect(listModels).toHaveBeenCalled())
    // 等一轮微任务，确认失败不会触发归一
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.getByTestId('probe').textContent).toContain('all:note_1:')
    expect(localStorage.getItem(scopeStorageKey(USER_ID, PROJECT_ID))).toContain('note_1')
  })
})
