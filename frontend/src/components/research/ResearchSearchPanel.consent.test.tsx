/**
 * Research workspace 不设数据外发同意/范围阻塞：真实 GlobalModel Provider 下，
 * 外部模型即使没有已确认 consent，也必须直接派发，不得弹确认框或等待 acknowledge。
 *
 * 本文件锁死无同意路径的三件事：
 * 1. v1 直发：同一次请求直接带幂等键，不要求确认；
 * 2. C-05 就绪时按 c05-v1 + source_scope 直发；
 * 3. 确定性完成后的同题重提换新幂等键。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ResearchSearchPanel } from './ResearchSearchPanel'
import { ResearchEgressConsentDialog } from './ResearchEgressConsentDialog'
import { ResearchJobsProvider } from './ResearchJobsProvider'
import { ResearchGlobalModelProvider } from '@/lib/hooks/use-research-global-model'
import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchScopeProvider, scopeStorageKey } from '@/lib/research/scope'
import * as researchApi from '@/lib/research/api'
import { QUERY_KEYS } from '@/lib/api/query-client'

vi.mock('@/lib/research/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/research/api')>()),
  searchV1: vi.fn(),
  fetchContextPreview: vi.fn(),
  fetchC05Preview: vi.fn(),
  // 真实 GlobalModel Provider 的查询面
  listModels: vi.fn(),
  getExecutionPreferences: vi.fn(),
  getExternalEgressConsent: vi.fn(),
  acknowledgeExternalEgressConsent: vi.fn(),
  saveExecutionPreferences: vi.fn(),
}))

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const PROJECT = 'proj_1'
const EXTERNAL_MODEL = 'm-ext'

function makeTree() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return { queryClient, ui: (
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider userId="u1" projectId={PROJECT} role="owner">
        <ResearchGlobalModelProvider>
          <ResearchJobsProvider>
            <ResearchScopeProvider userId="u1" projectId={PROJECT}>
              <ResearchSearchPanel projectId={PROJECT} />
              <ResearchEgressConsentDialog />
            </ResearchScopeProvider>
          </ResearchJobsProvider>
        </ResearchGlobalModelProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>
  ) }
}

/** 外部模型 + 尚未确认（consent.valid=false）：旧策略要求确认，新策略应直接派发 */
function stubExternalModelPendingConsent(c05SearchReady = false) {
  vi.mocked(researchApi.listModels).mockResolvedValue({
    models: [{
      model_id: EXTERNAL_MODEL, display_name: 'Ext M', data_egress: true,
      interactive_context_levels: ['focused', 'document', 'workspace'],
    }],
    capabilities: {
      c05: {
        contract: 'c05-v1',
        enabled: c05SearchReady,
        preview_supported: false,
        entries: {
          search: {
            scope_modes: c05SearchReady ? ['all', 'selected', 'single'] : [],
            execution_modes: c05SearchReady ? ['auto'] : [],
            context_levels: c05SearchReady ? ['focused', 'document', 'workspace'] : [],
            preview_supported: false,
            execution_ready: c05SearchReady,
            unavailable_reason: c05SearchReady ? null : 'c05_contract_disabled',
          },
        },
      },
    },
  } as never)
  vi.mocked(researchApi.getExecutionPreferences).mockResolvedValue({
    preferred_model_id: EXTERNAL_MODEL, default_context_level: 'focused',
  } as never)
  vi.mocked(researchApi.getExternalEgressConsent).mockResolvedValue({
    consent: null,
    required_scope: {
      policy_version: '1',
      provider_destinations: [{ provider_id: 'ext-1', api_base_url: 'https://ext.example.com/v1' }],
      data_categories: ['focused_context'],
      scope_hash: 'h',
    },
  } as never)
  vi.mocked(researchApi.acknowledgeExternalEgressConsent).mockResolvedValue({
    consent: {
      policy_version: '1', scope_hash: 'h', acknowledged_at: '2026-09-01T00:00:00Z',
      acknowledged_by_user_id: 1, destination_ids: ['ext-1'], data_categories: ['focused_context'],
      valid: true,
    },
    required_scope: {
      policy_version: '1',
      provider_destinations: [{ provider_id: 'ext-1', api_base_url: 'https://ext.example.com/v1' }],
      data_categories: ['focused_context'],
      scope_hash: 'h',
    },
  } as never)
}

async function submitSearch(query: string) {
  const input = await screen.findByTestId('search-input')
  fireEvent.change(input, { target: { value: query } })
  fireEvent.click(screen.getByTestId('search-run'))
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  localStorage.setItem(
    scopeStorageKey('u1', PROJECT),
    JSON.stringify({ version: 1, mode: 'selected', sourceIds: ['src_1'], noteIds: [] }),
  )
  // Context/Scope Preview 的 debounce（400ms）会在较长的用例里真正触发：
  // mock 必须返回 Promise，否则 `.then` 打到 undefined（unhandled error）
  vi.mocked(researchApi.fetchContextPreview).mockResolvedValue(null as never)
  vi.mocked(researchApi.fetchC05Preview).mockResolvedValue({ budget: null } as never)
  vi.mocked(researchApi.searchV1).mockResolvedValue({
    kind: 'direct',
    result: {
      request_id: 'r1', resolved_mode: 'direct_context', evidence: [], citations: [],
      usage: null, degradation_reason: null, conclusion: 'ok',
    },
  } as never)
})

describe('ResearchSearchPanel：外部模型无同意阻塞直发', () => {
  it('consent 未确认时直接派发 v1 请求，不弹确认框、不调用 acknowledge', async () => {
    stubExternalModelPendingConsent(false)
    render(makeTree().ui)

    await submitSearch('q-open-v1')

    await waitFor(() => expect(researchApi.searchV1).toHaveBeenCalledTimes(1))
    const [, body, options] = vi.mocked(researchApi.searchV1).mock.calls[0]
    expect(options?.idempotencyKey).toBeTruthy()
    expect(body).toMatchObject({
      query: 'q-open-v1',
      source_ids: ['src_1'],
      model_id: EXTERNAL_MODEL,
    })
    // v1 契约：无 source_scope
    expect((body as unknown as Record<string, unknown>).source_scope).toBeUndefined()
    expect(screen.queryByTestId('egress-consent-dialog')).toBeNull()
    expect(researchApi.acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('C-05 就绪时直接使用 c05-v1 契约与 source_scope 形状派发', async () => {
    stubExternalModelPendingConsent(true)
    render(makeTree().ui)

    await submitSearch('q-open-c05')

    await waitFor(() => expect(researchApi.searchV1).toHaveBeenCalledTimes(1))
    const [, body, options] = vi.mocked(researchApi.searchV1).mock.calls[0]
    expect(options?.contract).toBe('c05-v1')
    expect(body).toMatchObject({
      query: 'q-open-c05',
      source_scope: { mode: 'selected', source_ids: ['src_1'], single_source_id: null },
    })
    expect(screen.queryByTestId('egress-consent-dialog')).toBeNull()
    expect(researchApi.acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('确定性完成后的同题重提 = 新执行 → 新幂等键', async () => {
    stubExternalModelPendingConsent(false)
    render(makeTree().ui)

    await submitSearch('q-repeat')
    await waitFor(() => expect(researchApi.searchV1).toHaveBeenCalledTimes(1))
    const firstKey = vi.mocked(researchApi.searchV1).mock.calls[0][2]?.idempotencyKey
    expect(firstKey).toBeTruthy()

    await submitSearch('q-repeat')
    await waitFor(() => expect(researchApi.searchV1).toHaveBeenCalledTimes(2))
    const secondKey = vi.mocked(researchApi.searchV1).mock.calls[1][2]?.idempotencyKey
    expect(secondKey).toBeTruthy()
    expect(secondKey).not.toBe(firstKey)
  })

  it('目录能力查询完成后仍可直接重提，不因无 consent 被阻塞', async () => {
    stubExternalModelPendingConsent(false)
    const { queryClient, ui } = makeTree()
    render(ui)

    await submitSearch('q-capability')
    await waitFor(() => expect(researchApi.searchV1).toHaveBeenCalledTimes(1))

    vi.mocked(researchApi.listModels).mockResolvedValue({
      models: [{
        model_id: EXTERNAL_MODEL, display_name: 'Ext M', data_egress: true,
        interactive_context_levels: ['focused'],
      }],
      capabilities: { c05: { contract: 'c05-v1', enabled: true, preview_supported: false, entries: {
        search: { scope_modes: ['all', 'selected', 'single'], execution_modes: ['auto'],
          context_levels: ['focused'], preview_supported: false, execution_ready: true,
          unavailable_reason: null },
      } } },
    } as never)
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.researchModelCatalog(PROJECT) })
    })
    await waitFor(() => {
      const cached = queryClient.getQueryData(QUERY_KEYS.researchModelCatalog(PROJECT)) as
        | { capabilities?: { c05?: { enabled?: boolean } } } | undefined
      expect(cached?.capabilities?.c05?.enabled).toBe(true)
    })

    await submitSearch('q-capability')
    await waitFor(() => expect(researchApi.searchV1).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId('egress-consent-dialog')).toBeNull()
  })
})

afterEach(() => {
  cleanup()
})
