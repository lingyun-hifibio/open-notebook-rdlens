/**
 * Issue #243 GMOD-FE-01 §6.1/§6.8：Research 全局模型 provider。
 *
 * - draft/confirmed 分离：draft 从不进入请求；保存成功后 confirmed 才可执行；
 * - 保存只 PATCH preferred_model_id；Search context 只 PATCH
 *   default_context_level（互不覆盖）；
 * - 保存中 isSavingModel=true，所有新生成入口冻结；失败回滚 draft 并 refetch；
 * - unavailable（模型消失/禁用/显式清除）阻止生成，不自动改选；
 * - Admin readonly：禁用控件语义，不发 PATCH；
 * - consent single-flight：取消无副作用（不创建任何状态）。
 */
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  acknowledgeExternalEgressConsent,
  listModels,
  getExecutionPreferences,
  patchExecutionPreferences,
  getExternalEgressConsent,
  saveResultFromResult,
} from '@/lib/research/api'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import type { ResearchModelOption } from '@/lib/research/types'
import {
  ResearchGlobalModelProvider,
  researchModelBlockedHint,
  useResearchGlobalModel,
} from './use-research-global-model'

vi.mock('@/lib/research/api', () => ({
  saveResultFromResult: vi.fn(),
  listModels: vi.fn(),
  getExecutionPreferences: vi.fn(),
  patchExecutionPreferences: vi.fn(),
  getExternalEgressConsent: vi.fn(),
  acknowledgeExternalEgressConsent: vi.fn(),
}))

vi.mock('@/lib/embedded/workspace-context', () => ({
  useResearchWorkspace: vi.fn(() => ({
    projectId: 'proj_1',
    role: 'owner',
    isOwner: true,
    isAdminReadonly: false,
  })),
}))

const MODELS: ResearchModelOption[] = [
  { model_id: 'm-local', display_name: 'Local M', data_egress: false, provider_is_external: false, interactive_context_levels: ['focused', 'document', 'workspace'] },
  { model_id: 'm-ext', display_name: 'Ext M', data_egress: true, provider_is_external: true, interactive_context_levels: ['focused'] },
]

const PREFS_M_LOCAL = {
  project_id: 'proj_1',
  default_context_level: 'focused' as const,
  preferred_model_id: 'm-local',
  updated_by: 1,
  updated_at: '2026-08-28T00:00:00+00:00',
}

const PREFS_NULL = {
  project_id: 'proj_1',
  default_context_level: 'focused' as const,
  preferred_model_id: null,
  updated_by: null,
  updated_at: null,
}

const CONSENT_VALID = {
  consent: {
    project_id: 'proj_1',
    acknowledged_by: 1,
    acknowledged_at: '2026-08-28T00:00:00+00:00',
    policy_version: '1',
    scope_hash: 'hash',
    revoked_at: null,
    revoked_by: null,
    valid: true,
  },
  required_scope: {
    policy_version: '1',
    provider_destinations: [{ provider_id: 'ext-1', api_base_url: 'https://ext.example.com/v1' }],
    data_categories: ['focused_context'],
    scope_hash: 'hash',
  },
}

const CONSENT_MISSING = {
  consent: null,
  required_scope: CONSENT_VALID.required_scope,
}

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <ResearchGlobalModelProvider>{children}</ResearchGlobalModelProvider>
      </QueryClientProvider>
    )
  }
}

function renderGlobalModel() {
  return renderHook(() => useResearchGlobalModel(), { wrapper: makeWrapper() })
}

function setWorkspaceIdentity(userId: string, authGeneration: number) {
  vi.mocked(useResearchWorkspace).mockReturnValue({
    projectId: 'proj_1',
    role: 'owner',
    isOwner: true,
    isAdminReadonly: false,
    userId,
    authGeneration,
  })
}

/** 真实 Provider + 可强制重渲染的 wrapper：身份切换后 Provider 走真实身份重算。 */
function renderGlobalModelWithIdentity() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  let bump: (() => void) | null = null
  function Wrapper({ children }: { children: React.ReactNode }) {
    const [, setEpoch] = useState(0)
    bump = () => setEpoch((epoch) => epoch + 1)
    return (
      <QueryClientProvider client={queryClient}>
        <ResearchGlobalModelProvider>{children}</ResearchGlobalModelProvider>
      </QueryClientProvider>
    )
  }
  const utils = renderHook(() => useResearchGlobalModel(), { wrapper: Wrapper })
  const rerenderWorkspace = () => {
    act(() => {
      bump?.()
    })
  }
  return { ...utils, rerenderWorkspace }
}

describe('useResearchGlobalModel（GMOD §6.1 draft/confirmed）', () => {
  beforeEach(() => {
    // reset（而非 clear）：挂起型 mockImplementation 不会泄漏到后续测试
    vi.resetAllMocks()
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'owner',
      isOwner: true,
      isAdminReadonly: false,
    })
    vi.mocked(listModels).mockResolvedValue({ models: MODELS })
    vi.mocked(getExecutionPreferences).mockResolvedValue(PREFS_M_LOCAL)
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_VALID)
    vi.mocked(acknowledgeExternalEgressConsent).mockResolvedValue(CONSENT_VALID)
    vi.mocked(patchExecutionPreferences).mockImplementation(
      async (_projectId, input) => ({
        ...PREFS_M_LOCAL,
        ...(input.preferred_model_id !== undefined
          ? { preferred_model_id: input.preferred_model_id }
          : {}),
        ...(input.default_context_level !== undefined
          ? { default_context_level: input.default_context_level }
          : {}),
      }),
    )
  })

  it('加载后 confirmed 为服务端偏好值；draft 初始等于 confirmed', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
    expect(result.current.confirmedModelAvailability).toBe('available')
  })

  it('无已保存偏好时 confirmed 为 null，不自动选中第一个模型', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue(PREFS_NULL)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBeNull()
    expect(result.current.draftModelId).toBeNull()
    expect(result.current.confirmedModelAvailability).toBe('none')
  })

  it('draft 选择不改变 confirmed；保存成功后 confirmed 才更新（只 PATCH model）', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    act(() => result.current.setDraftModelId('m-ext'))
    expect(result.current.draftModelId).toBe('m-ext')
    expect(result.current.confirmedModelId).toBe('m-local')
    await act(async () => {
      await result.current.saveModel()
    })
    expect(patchExecutionPreferences).toHaveBeenCalledWith(
      'proj_1',
      { preferred_model_id: 'm-ext' },
    )
    // PATCH 载荷不得包含 default_context_level（互不覆盖，不变量 8）
    const payload = vi.mocked(patchExecutionPreferences).mock.calls[0][1]
    expect(Object.keys(payload)).toEqual(['preferred_model_id'])
    expect(result.current.confirmedModelId).toBe('m-ext')
  })

  it('保存 Search 上下文只 PATCH default_context_level，不触碰模型', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await result.current.saveSearchContext('document')
    })
    expect(patchExecutionPreferences).toHaveBeenCalledWith(
      'proj_1',
      { default_context_level: 'document' },
    )
    const payload = vi.mocked(patchExecutionPreferences).mock.calls[0][1]
    expect(Object.keys(payload)).toEqual(['default_context_level'])
    // 模型不被覆盖
    expect(result.current.confirmedModelId).toBe('m-local')
    await waitFor(() => expect(result.current.searchContextDefault).toBe('document'))
  })

  it('保存失败：丢弃 draft、refetch 服务端值、错误置位', async () => {
    vi.mocked(patchExecutionPreferences).mockRejectedValue(new Error('save failed'))
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    act(() => result.current.setDraftModelId('m-ext'))
    await act(async () => {
      // saveModel 不吞错（调用方决定提示），但状态必须回滚
      await result.current.saveModel().catch(() => undefined)
    })
    expect(result.current.saveModelError).not.toBeNull()
    // draft 回滚到服务端 confirmed
    expect(result.current.draftModelId).toBe('m-local')
    expect(result.current.confirmedModelId).toBe('m-local')
  })

  it('保存中 isSavingModel=true 且执行被冻结（canExecute=false）', async () => {
    let resolveSave: ((v: unknown) => void) | null = null
    vi.mocked(patchExecutionPreferences).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve as (v: unknown) => void
        }),
    )
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    act(() => result.current.setDraftModelId('m-ext'))
    let savePromise: Promise<void> | null = null
    act(() => {
      savePromise = result.current.saveModel()
    })
    await waitFor(() => expect(result.current.isSavingModel).toBe(true))
    expect(result.current.canExecute).toBe(false)
    await act(async () => {
      resolveSave?.({
        ...PREFS_M_LOCAL,
        preferred_model_id: 'm-ext',
      })
      await savePromise
    })
    await waitFor(() => expect(result.current.isSavingModel).toBe(false))
    await waitFor(() => expect(result.current.canExecute).toBe(true))
  })

  it('已保存模型消失/禁用时 availability=unavailable 且 canExecute=false', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [MODELS[1]!], // m-local 不在目录中
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.confirmedModelAvailability).toBe('unavailable')
    expect(result.current.canExecute).toBe(false)
  })

  it('显式清除模型（保存 null）后 availability=none 且阻止生成', async () => {
    vi.mocked(patchExecutionPreferences).mockResolvedValue(PREFS_NULL)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await result.current.clearModel()
    })
    expect(patchExecutionPreferences).toHaveBeenCalledWith(
      'proj_1',
      { preferred_model_id: null },
    )
    expect(result.current.confirmedModelId).toBeNull()
    expect(result.current.confirmedModelAvailability).toBe('none')
    expect(result.current.canExecute).toBe(false)
  })

  it('canExecute 在无模型/保存中/unavailable 时为 false；正常时 true', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.canExecute).toBe(true)
  })

  it('本地模型：runGuarded 直接执行，不弹确认', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async (modelId: string) => `ran:${modelId}`)
    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation)
    })
    expect(operation).toHaveBeenCalledTimes(1)
    // 传入的是 confirmed 快照，不是 draft
    expect(operation).toHaveBeenCalledWith('m-local')
    expect(outcome).toBe('ran:m-local')
    expect(result.current.isConsentPromptOpen).toBe(false)
  })

  it('外部模型：runGuarded 直接执行，不弹确认也不阻塞', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelIsExternal).toBe(true)
    // research workspace 不再要求数据外发确认
    expect(result.current.needsConsent).toBe(false)
    expect(result.current.canExecute).toBe(true)

    const operation = vi.fn(async (modelId: string) => `ran:${modelId}`)
    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation)
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledWith('m-ext')
    expect(outcome).toBe('ran:m-ext')
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('外部模型：带 scopeLabel 直接执行，取消动作不残留登记/摘要', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))

    const opWithLabel = vi.fn(async () => 'a')
    let outcomeA: string | undefined
    await act(async () => {
      outcomeA = await result.current.runGuarded(opWithLabel, { scopeLabel: '2 sources' })
    })
    expect(outcomeA).toBe('a')
    expect(opWithLabel).toHaveBeenCalledWith('m-ext')
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(result.current.pendingScopeLabel).toBeNull()

    await act(async () => {
      result.current.cancelConsent()
    })
    expect(result.current.pendingScopeLabel).toBeNull()

    const opNoLabel = vi.fn(async () => 'b')
    let outcomeB: string | undefined
    await act(async () => {
      outcomeB = await result.current.runGuarded(opNoLabel)
    })
    expect(outcomeB).toBe('b')
    expect(opNoLabel).toHaveBeenCalledWith('m-ext')
    expect(result.current.pendingScopeLabel).toBeNull()
  })

  it('外部模型：直发后 pendingModelId/pendingConsentRegistration 保持为空', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))

    const operation = vi.fn(async () => 'ok')
    await act(async () => {
      await result.current.runGuarded(operation, {
        scopeLabel: 'Entire project',
        idempotencyKey: 'k1',
      })
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(result.current.pendingScopeLabel).toBeNull()
    expect(result.current.pendingModelId).toBeNull()
    expect(result.current.pendingConsentRegistration).toBeNull()
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('外部模型：连续两次 runGuarded 均直接执行，confirmConsent 空操作', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async () => 'ok')
    await act(async () => {
      await result.current.runGuarded(operation)
    })
    await act(async () => {
      await result.current.runGuarded(operation)
    })
    expect(operation).toHaveBeenCalledTimes(2)
    expect(operation).toHaveBeenNthCalledWith(1, 'm-ext')
    expect(operation).toHaveBeenNthCalledWith(2, 'm-ext')
    expect(result.current.isConsentPromptOpen).toBe(false)
    await act(async () => {
      await result.current.confirmConsent()
    })
    expect(operation).toHaveBeenCalledTimes(2)
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('外部模型：操作抛错直接透传，不弹确认框、不留登记/摘要', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async () => {
      throw new Error('boom')
    })
    await act(async () => {
      await expect(result.current.runGuarded(operation)).rejects.toThrow('boom')
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(result.current.pendingModelId).toBeNull()
    expect(result.current.pendingScopeLabel).toBeNull()
    expect(result.current.consentError).toBeNull()
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('外部模型：操作结果原样返回，不触发任何 consent acknowledge', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async () => ({ ok: true }))
    let outcome: { ok: boolean } | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation, { scopeLabel: 'Entire project' })
    })
    expect(outcome).toEqual({ ok: true })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledWith('m-ext')
    expect(result.current.consentError).toBeNull()
    expect(result.current.pendingScopeLabel).toBeNull()
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
    await act(async () => {
      await result.current.confirmConsent()
    })
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('保存 Search 上下文不冻结生成入口（isSavingModel 只反映模型保存）', async () => {
    // 先建 deferred，再挂 mock：不依赖 mutateAsync 的调用时机
    let resolveContext!: (value: unknown) => void
    const contextDeferred = new Promise((resolve) => {
      resolveContext = resolve as (value: unknown) => void
    })
    vi.mocked(patchExecutionPreferences).mockImplementation(
      (_projectId, input) => {
        if (input.default_context_level !== undefined) {
          return contextDeferred as never
        }
        return Promise.resolve({
          ...PREFS_M_LOCAL,
          ...input,
        }) as never
      },
    )
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))

    let contextSave: Promise<void> | null = null
    await act(async () => {
      contextSave = result.current.saveSearchContext('document')
    })
    // 上下文保存在途：生成入口不被冻结（冻结范围仅模型保存，不变量 3）
    expect(result.current.isSavingModel).toBe(false)
    expect(result.current.canExecute).toBe(true)

    await act(async () => {
      resolveContext({
        ...PREFS_M_LOCAL,
        default_context_level: 'document',
      })
      await contextSave
    })
    await waitFor(() => expect(result.current.searchContextDefault).toBe('document'))
  })

  it('R18：切换模型（draft 变化）不再请求 consent，也不被 consent 等待阻断', async () => {
    // consent 查询挂起也不影响 isLoadingModel（不再等待 consent）
    vi.mocked(getExternalEgressConsent).mockImplementation(() => new Promise(() => {}))
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const before = vi.mocked(getExternalEgressConsent).mock.calls.length
    act(() => result.current.setDraftModelId('m-ext'))
    expect(vi.mocked(getExternalEgressConsent).mock.calls.length).toBe(before)
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(result.current.needsConsent).toBe(false)
  })

  it('Admin readonly：blockedReason=admin-readonly，不执行也不发 PATCH', async () => {
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'admin_readonly',
      isOwner: false,
      isAdminReadonly: true,
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.isAdminReadonly).toBe(true)
    expect(result.current.canExecute).toBe(false)
    expect(result.current.blockedReason).toBe('admin-readonly')
    const operation = vi.fn(async () => 'ok')
    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation)
      await result.current.saveModel()
    })
    expect(operation).not.toHaveBeenCalled()
    expect(outcome).toBeUndefined()
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
  })

  it('外部模型：runGuarded 后所有 consent 登记态为空，confirmConsent 不产生执行', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))

    const operation = vi.fn(async () => 'ok')
    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation, { scopeLabel: 'Entire project' })
    })
    expect(outcome).toBe('ok')
    expect(operation).toHaveBeenCalledTimes(1)
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(result.current.pendingModelId).toBeNull()
    expect(result.current.pendingScopeLabel).toBeNull()
    expect(result.current.pendingConsentRegistration).toBeNull()

    await act(async () => {
      await result.current.confirmConsent()
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  it('外部模型：切换并保存模型后，下一次 runGuarded 使用最新 confirmed 快照', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_MISSING)
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-ext')

    const operation = vi.fn(async (modelId: string) => modelId)
    await act(async () => {
      await result.current.runGuarded(operation)
    })
    expect(operation).toHaveBeenLastCalledWith('m-ext')

    act(() => result.current.setDraftModelId('m-local'))
    await act(async () => {
      await result.current.saveModel()
    })
    expect(result.current.confirmedModelId).toBe('m-local')

    await act(async () => {
      await result.current.runGuarded(operation)
    })
    expect(operation).toHaveBeenLastCalledWith('m-local')
    expect(operation).toHaveBeenCalledTimes(2)
    expect(result.current.isConsentPromptOpen).toBe(false)
    expect(result.current.pendingModelId).toBeNull()
    expect(result.current.pendingScopeLabel).toBeNull()
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
  })

  // ── #358：Coverage 能力协商（§17.2） ──

  it('#358：capabilities.coverage_all_selected=true → coverageAllSelected=true', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { coverage_all_selected: true },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.coverageAllSelected).toBe(true)
  })

  it('#358：能力 false / 缺失 → coverageAllSelected=false（fail-closed）', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { coverage_all_selected: false },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.coverageAllSelected).toBe(false)
    // 缺失 capabilities（旧后端/接口异常）→ false
    vi.mocked(listModels).mockResolvedValue({ models: MODELS })
    const { result: missing } = renderGlobalModel()
    await waitFor(() => expect(missing.current.isLoadingModel).toBe(false))
    expect(missing.current.coverageAllSelected).toBe(false)
  })

  it('#358：能力值类型非法 → coverageAllSelected=false（不误读）', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { coverage_all_selected: 'true' },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.coverageAllSelected).toBe(false)
  })

  it('#358：接口请求失败（models 查询 error）→ coverageAllSelected=false（fail-closed）', async () => {
    vi.mocked(listModels).mockRejectedValue(new Error('models down'))
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.coverageAllSelected).toBe(false)
  })
})

// ── #813：shared 模式本地模型禁用（后端 capabilities.local_model 单源） ──

/** 后端逐字文案（RDLens #820 冻结常量；测试内写死字面量，不 import 常量）。 */
const SHARED_GPU_MESSAGE =
  '当前 GPU 正与其他任务共用，可用显存不足以支撑 Research 使用本地模型，请改用外部 AI 模型。'

const SHARED_LOCAL_MODEL_CAPABILITY = {
  available: false,
  reason: 'shared_gpu',
  message: SHARED_GPU_MESSAGE,
}

describe('#813 shared 模式本地模型禁用（capabilities.local_model）', () => {
  beforeEach(() => {
    // 与文件顶部 describe 同款基线（并列 describe 不继承外层 beforeEach）：
    // 默认 listModels=MODELS、prefs=m-local（本地）、consent 有效。
    vi.resetAllMocks()
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'owner',
      isOwner: true,
      isAdminReadonly: false,
    })
    vi.mocked(listModels).mockResolvedValue({ models: MODELS })
    vi.mocked(getExecutionPreferences).mockResolvedValue(PREFS_M_LOCAL)
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_VALID)
    vi.mocked(acknowledgeExternalEgressConsent).mockResolvedValue(CONSENT_VALID)
  })

  it('shared + 本地模型 → blockedReason=local-unavailable-shared-gpu、canExecute=false、文案原样下发', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { local_model: SHARED_LOCAL_MODEL_CAPABILITY },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.blockedReason).toBe('local-unavailable-shared-gpu')
    expect(result.current.canExecute).toBe(false)
    expect(result.current.localModelUnavailableMessage).toBe(SHARED_GPU_MESSAGE)

    // 生成入口被闸门挡住：不发请求（避免 409 往返）。
    const operation = vi.fn(async () => 'ok')
    await act(async () => {
      expect(await result.current.runGuarded(operation)).toBeUndefined()
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('shared + 外部模型 → 不误拦（外部模型仍可执行；提示仅对本地模型生效）', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { local_model: SHARED_LOCAL_MODEL_CAPABILITY },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.blockedReason).toBe('none')
    expect(result.current.canExecute).toBe(true)
    expect(
      researchModelBlockedHint(
        result.current.blockedReason,
        (key) => key,
        result.current.localModelUnavailableMessage,
      ),
    ).toBe('')
  })

  it('#1731 HIGH-5：旧 payload 缺 provider_is_external → 未知态，shared 下不误拦也不推断为 Local', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [
        {
          model_id: 'm-local',
          display_name: 'Local M',
          data_egress: false,
          interactive_context_levels: ['focused'],
        } as ResearchModelOption,
      ],
      capabilities: { local_model: SHARED_LOCAL_MODEL_CAPABILITY },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelIsExternal).toBeNull()
    expect(result.current.blockedReason).toBe('none')
    expect(result.current.canExecute).toBe(true)
  })

  it('#1731 HIGH-5：data_egress=true 但缺 provider_is_external 仍按未知（不得推断为 external）', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [
        {
          model_id: 'm-local',
          display_name: 'Ext?',
          data_egress: true,
          interactive_context_levels: ['focused'],
        } as ResearchModelOption,
      ],
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelIsExternal).toBeNull()
  })

  it('exclusive（available=true、reason/message 为 null）→ 零回归：本地模型可执行、无提示', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: {
        local_model: { available: true, reason: null, message: null },
      },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.blockedReason).toBe('none')
    expect(result.current.canExecute).toBe(true)
    expect(result.current.localModelUnavailableMessage).toBeNull()
    expect(
      researchModelBlockedHint(
        result.current.blockedReason,
        (key) => key,
        result.current.localModelUnavailableMessage,
      ),
    ).toBe('')
  })

  it('旧后端缺失 local_model → 零回归（可执行、无文案）', async () => {
    vi.mocked(listModels).mockResolvedValue({ models: MODELS })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.blockedReason).toBe('none')
    expect(result.current.canExecute).toBe(true)
    expect(result.current.localModelUnavailableMessage).toBeNull()
  })

  it('available=false 但后端未下发 message → 仍禁用，但不伪造提示（hint 空串）', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: {
        local_model: { available: false, reason: 'shared_gpu', message: null },
      },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.blockedReason).toBe('local-unavailable-shared-gpu')
    expect(result.current.canExecute).toBe(false)
    expect(result.current.localModelUnavailableMessage).toBeNull()
    expect(
      researchModelBlockedHint('local-unavailable-shared-gpu', (key) => key, null),
    ).toBe('')
  })

  it('available=false + 空白 message → 不渲染空白提示（message 归一 null）', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: {
        local_model: { available: false, reason: 'shared_gpu', message: '   ' },
      },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.blockedReason).toBe('local-unavailable-shared-gpu')
    expect(result.current.canExecute).toBe(false)
    expect(result.current.localModelUnavailableMessage).toBeNull()
  })

  it('能力缺失/畸形 → 不阻断（旧后端零回归；判定不在前端复制）', async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { local_model: { available: 'false' } },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.blockedReason).toBe('none')
    expect(result.current.canExecute).toBe(true)
    expect(result.current.localModelUnavailableMessage).toBeNull()
  })

  it('researchModelBlockedHint：shared 文案原样渲染后端 message；既有 reason 映射不变', () => {
    const t = (key: string) => key
    expect(
      researchModelBlockedHint('local-unavailable-shared-gpu', t, SHARED_GPU_MESSAGE),
    ).toBe(SHARED_GPU_MESSAGE)
    expect(researchModelBlockedHint('saving', t)).toBe('research.globalModel.saving')
    expect(researchModelBlockedHint('none', t)).toBe('')
  })
})

// ── PR7（issue #1768 第 4 项）：显式目标模型保存 / 回写 / 目标闸门 ──

describe('PR7：显式目标模型 saveModel / restoreConfirmedModel / runGuarded / canExecuteModel', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'owner',
      isOwner: true,
      isAdminReadonly: false,
    })
    vi.mocked(listModels).mockResolvedValue({ models: MODELS })
    vi.mocked(getExecutionPreferences).mockResolvedValue(PREFS_M_LOCAL)
    vi.mocked(getExternalEgressConsent).mockResolvedValue(CONSENT_VALID)
    vi.mocked(acknowledgeExternalEgressConsent).mockResolvedValue(CONSENT_VALID)
    vi.mocked(patchExecutionPreferences).mockImplementation(
      async (_projectId, input) => ({
        ...PREFS_M_LOCAL,
        ...(input.preferred_model_id !== undefined
          ? { preferred_model_id: input.preferred_model_id }
          : {}),
        ...(input.default_context_level !== undefined
          ? { default_context_level: input.default_context_level }
          : {}),
      }),
    )
  })

  it('saveModel(modelId) 显式目标：只 PATCH 目标模型并同步 confirmed/draft，不触发 chat 相关请求', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await result.current.saveModel('m-ext')
    })
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(patchExecutionPreferences).toHaveBeenCalledWith('proj_1', {
      preferred_model_id: 'm-ext',
    })
    const payload = vi.mocked(patchExecutionPreferences).mock.calls[0][1]
    expect(Object.keys(payload)).toEqual(['preferred_model_id'])
    expect(result.current.confirmedModelId).toBe('m-ext')
    expect(result.current.draftModelId).toBe('m-ext')
    expect(result.current.confirmedModelAvailability).toBe('available')
    expect(result.current.saveModelError).toBeNull()
    expect(acknowledgeExternalEgressConsent).not.toHaveBeenCalled()
    // 保存模型不得触发任何 chat/result 派发
    expect(saveResultFromResult).not.toHaveBeenCalled()
  })

  it('saveModel(modelId) 失败：置错、draft 回滚到当前 confirmed、rethrow、confirmed 不变', async () => {
    vi.mocked(patchExecutionPreferences).mockRejectedValue(new Error('target save failed'))
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    // 显式目标独立于当前 draft（draft 仍是 m-local）：验证 PATCH 的是传入目标
    expect(result.current.draftModelId).toBe('m-local')
    await act(async () => {
      await expect(result.current.saveModel('m-ext')).rejects.toThrow('target save failed')
    })
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(patchExecutionPreferences).toHaveBeenCalledWith('proj_1', {
      preferred_model_id: 'm-ext',
    })
    expect(result.current.saveModelError).toBe('target save failed')
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
    expect(saveResultFromResult).not.toHaveBeenCalled()
  })

  it('saveModel(modelId) 校验：目标不在目录中时不发 PATCH 且拒绝', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await expect(result.current.saveModel('m-missing')).rejects.toThrow()
    })
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
  })

  it('saveModel(modelId) 校验：模型未加载完成时不发 PATCH 且拒绝', async () => {
    vi.mocked(getExecutionPreferences).mockImplementation(() => new Promise(() => {}))
    const { result } = renderGlobalModel()
    await act(async () => {
      await expect(result.current.saveModel('m-ext')).rejects.toThrow()
    })
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
  })

  it('saveModel(modelId) 校验：Admin 只读时不发 PATCH 且拒绝', async () => {
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'admin_readonly',
      isOwner: false,
      isAdminReadonly: true,
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await expect(result.current.saveModel('m-ext')).rejects.toThrow()
    })
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.confirmedModelId).toBe('m-local')
  })

  it('runGuarded({modelId}) 仅按目标模型判定并把目标传给 operation', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async (modelId: string) => `ran:${modelId}`)
    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation, { modelId: 'm-ext' })
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledWith('m-ext')
    expect(outcome).toBe('ran:m-ext')
    // 判闸门不改变 confirmed
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.canExecuteModel!('m-local')).toBe(true)
    expect(result.current.canExecuteModel!('m-ext')).toBe(true)
  })

  it('runGuarded({modelId})：confirmed 不可用但目标可用时仍执行（仅判目标模型）', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-gone',
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-gone')
    expect(result.current.confirmedModelAvailability).toBe('unavailable')
    expect(result.current.canExecute).toBe(false)

    const operation = vi.fn(async (modelId: string) => modelId)
    let outcome: string | undefined
    await act(async () => {
      outcome = await result.current.runGuarded(operation, { modelId: 'm-ext' })
    })
    expect(operation).toHaveBeenCalledWith('m-ext')
    expect(outcome).toBe('m-ext')
    expect(result.current.canExecuteModel!('m-ext')).toBe(true)
    expect(result.current.canExecuteModel!('m-gone')).toBe(false)
  })

  it('runGuarded({modelId})：目标模型不存在或 modelId=null 时不执行且返回 undefined', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async () => 'ok')
    let missingOutcome: string | undefined = 'sentinel'
    let nullOutcome: string | undefined = 'sentinel'
    await act(async () => {
      missingOutcome = await result.current.runGuarded(operation, { modelId: 'm-missing' })
      nullOutcome = await result.current.runGuarded(operation, { modelId: null })
    })
    expect(operation).not.toHaveBeenCalled()
    expect(missingOutcome).toBeUndefined()
    expect(nullOutcome).toBeUndefined()
    expect(result.current.canExecuteModel!('m-missing')).toBe(false)
    expect(result.current.canExecuteModel!(null)).toBe(false)
  })

  it('runGuarded({modelId})：shared GPU 下本地目标被拦，外部目标不受影响', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { local_model: SHARED_LOCAL_MODEL_CAPABILITY },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const localOp = vi.fn(async () => 'local')
    const extOp = vi.fn(async (modelId: string) => `ran:${modelId}`)
    let blockedOutcome: string | undefined = 'sentinel'
    let allowedOutcome: string | undefined
    await act(async () => {
      blockedOutcome = await result.current.runGuarded(localOp, { modelId: 'm-local' })
      allowedOutcome = await result.current.runGuarded(extOp, { modelId: 'm-ext' })
    })
    expect(localOp).not.toHaveBeenCalled()
    expect(blockedOutcome).toBeUndefined()
    expect(extOp).toHaveBeenCalledWith('m-ext')
    expect(allowedOutcome).toBe('ran:m-ext')
    expect(result.current.canExecuteModel!('m-local')).toBe(false)
    expect(result.current.canExecuteModel!('m-ext')).toBe(true)
  })

  it('runGuarded({modelId})：保留 Admin 只读闸门', async () => {
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'admin_readonly',
      isOwner: false,
      isAdminReadonly: true,
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const operation = vi.fn(async () => 'ok')
    let outcome: string | undefined = 'sentinel'
    await act(async () => {
      outcome = await result.current.runGuarded(operation, { modelId: 'm-ext' })
    })
    expect(operation).not.toHaveBeenCalled()
    expect(outcome).toBeUndefined()
    expect(result.current.canExecuteModel!('m-ext')).toBe(false)
  })

  it('runGuarded({modelId})：保留保存中闸门（保存挂起时显式目标也被拦）', async () => {
    let resolveSave!: (value: unknown) => void
    vi.mocked(patchExecutionPreferences).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve as (value: unknown) => void
        }) as never,
    )
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    let savePromise: Promise<void> | null = null
    act(() => {
      savePromise = result.current.saveModel('m-ext')
    })
    await waitFor(() => expect(result.current.isSavingModel).toBe(true))
    expect(result.current.canExecuteModel!('m-ext')).toBe(false)
    const operation = vi.fn(async () => 'ok')
    let outcome: string | undefined = 'sentinel'
    await act(async () => {
      outcome = await result.current.runGuarded(operation, { modelId: 'm-ext' })
    })
    expect(operation).not.toHaveBeenCalled()
    expect(outcome).toBeUndefined()
    await act(async () => {
      resolveSave({ ...PREFS_M_LOCAL, preferred_model_id: 'm-ext' })
      await savePromise
    })
    await waitFor(() => expect(result.current.isSavingModel).toBe(false))
    expect(result.current.canExecuteModel!('m-ext')).toBe(true)
    expect(result.current.confirmedModelId).toBe('m-ext')
  })

  it('同一事件循环：await saveModel(target) 后立即 runGuarded 使用目标模型（PATCH 先于 operation）', async () => {
    const order: string[] = []
    vi.mocked(patchExecutionPreferences).mockImplementation(async (_projectId, input) => {
      order.push(`patch:${String(input.preferred_model_id)}`)
      return { ...PREFS_M_LOCAL, preferred_model_id: input.preferred_model_id ?? null }
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    // 保存前捕获的闭包：模拟消费方尚未因保存成功重渲染
    const saveModel = result.current.saveModel
    const runGuarded = result.current.runGuarded
    const operation = vi.fn(async (modelId: string) => {
      order.push(`op:${modelId}`)
      return `ran:${modelId}`
    })
    let outcome: string | undefined
    await act(async () => {
      await saveModel('m-ext')
      outcome = await runGuarded(operation)
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledWith('m-ext')
    expect(outcome).toBe('ran:m-ext')
    expect(order).toEqual(['patch:m-ext', 'op:m-ext'])
    expect(result.current.confirmedModelId).toBe('m-ext')
  })

  it('同一事件循环：保存完成后使用保存中渲染的 runGuarded 闭包不再被保存中闸门误拦', async () => {
    let resolveSave!: (value: unknown) => void
    vi.mocked(patchExecutionPreferences).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve as (value: unknown) => void
        }) as never,
    )
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    let savePromise: Promise<void> | null = null
    act(() => {
      savePromise = result.current.saveModel('m-ext')
    })
    await waitFor(() => expect(result.current.isSavingModel).toBe(true))
    const runGuardedDuringSaving = result.current.runGuarded
    const operation = vi.fn(async (modelId: string) => modelId)
    let outcome: string | undefined
    await act(async () => {
      resolveSave({ ...PREFS_M_LOCAL, preferred_model_id: 'm-ext' })
      await savePromise
      outcome = await runGuardedDuringSaving(operation)
    })
    expect(operation).toHaveBeenCalledTimes(1)
    expect(operation).toHaveBeenCalledWith('m-ext')
    expect(outcome).toBe('m-ext')
  })

  it('restoreConfirmedModel 回写旧模型成功：PATCH、confirmed 与模型草稿同步回旧值、返回 true', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-ext')
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-local')
    })
    expect(ok).toBe(true)
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(patchExecutionPreferences).toHaveBeenCalledWith('proj_1', {
      preferred_model_id: 'm-local',
    })
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
    expect(result.current.saveModelError).toBeNull()
  })

  it('restoreConfirmedModel：目标等于当前 confirmed 时直接返回 true 且不发 PATCH', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-local')
    })
    expect(ok).toBe(true)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
  })

  it('restoreConfirmedModel 回写失败：返回 false、置错、不重试、draft/confirmed 不变', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    vi.mocked(patchExecutionPreferences).mockRejectedValue(new Error('restore failed'))
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    act(() => result.current.setDraftModelId('m-ext'))
    let ok: boolean | undefined = true
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-local')
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(result.current.saveModelError).toBe('restore failed')
    expect(result.current.confirmedModelId).toBe('m-ext')
    expect(result.current.draftModelId).toBe('m-ext')
    // 不自动重试
    await act(async () => {
      await Promise.resolve()
    })
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
  })

  it('restoreConfirmedModel：Admin 只读时返回 false、不发 PATCH、设置可 dismiss 的 saveModelError', async () => {
    vi.mocked(useResearchWorkspace).mockReturnValue({
      projectId: 'proj_1',
      role: 'admin_readonly',
      isOwner: false,
      isAdminReadonly: true,
    })
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-ext')
    act(() => result.current.setDraftModelId('m-local'))
    let ok: boolean | undefined = true
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-local')
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.saveModelError).toBe(
      'research model cannot be restored in admin read-only mode',
    )
    expect(result.current.confirmedModelId).toBe('m-ext')
    expect(result.current.draftModelId).toBe('m-local')
    act(() => result.current.dismissSaveModelError())
    expect(result.current.saveModelError).toBeNull()
  })

  it('restoreConfirmedModel：目录缺失（目标不在模型目录）时返回 false、不发 PATCH、设置错误', async () => {
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    act(() => result.current.setDraftModelId('m-missing'))
    let ok: boolean | undefined = true
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-missing')
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.saveModelError).toBe('research target model is not available')
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-missing')
  })

  it('restoreConfirmedModel：模型目录未加载完成时返回 false、不发 PATCH、设置错误', async () => {
    vi.mocked(getExecutionPreferences).mockImplementation(() => new Promise(() => {}))
    const { result } = renderGlobalModel()
    let ok: boolean | undefined = true
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-local')
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.saveModelError).toBe('research model catalog is still loading')
  })

  it('restoreConfirmedModel(null)：目标为无模型时回写 preferred_model_id=null 并同步 confirmed/草稿', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!(null)
    })
    expect(ok).toBe(true)
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(patchExecutionPreferences).toHaveBeenCalledWith('proj_1', {
      preferred_model_id: null,
    })
    expect(result.current.confirmedModelId).toBeNull()
    expect(result.current.draftModelId).toBeNull()
    expect(result.current.saveModelError).toBeNull()
  })

  it('canExecuteModel：纯读复用目录可用性判定（含 null/缺失/shared GPU/confirmed 不可用仍可判目标）', async () => {
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-gone',
    })
    vi.mocked(listModels).mockResolvedValue({
      models: MODELS,
      capabilities: { local_model: SHARED_LOCAL_MODEL_CAPABILITY },
    })
    const { result } = renderGlobalModel()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.canExecute).toBe(false)
    expect(result.current.canExecuteModel!('m-local')).toBe(false)
    expect(result.current.canExecuteModel!('m-ext')).toBe(true)
    expect(result.current.canExecuteModel!('m-missing')).toBe(false)
    expect(result.current.canExecuteModel!(null)).toBe(false)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
  })
  // ---- R4 M1/M2：真实 Provider 身份切换下的全局模型保存/回写身份绑定 ----

  it('R4：身份 A→B 后旧闭包 restoreConfirmedModel 不发 PATCH、不改 confirmed/draft/error、返回 false', async () => {
    setWorkspaceIdentity('user-a', 1)
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    const { result, rerenderWorkspace } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-ext')
    const staleRestore = result.current.restoreConfirmedModel!
    setWorkspaceIdentity('user-b', 2)
    rerenderWorkspace()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-ext')
    let ok: boolean | undefined = true
    await act(async () => {
      ok = await staleRestore('m-local')
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.confirmedModelId).toBe('m-ext')
    expect(result.current.draftModelId).toBe('m-ext')
    expect(result.current.saveModelError).toBeNull()
  })

  it('R4：身份切换后旧闭包 restoreConfirmedModel 同值快路径不绕过身份校验（返回 false、不清错误）', async () => {
    setWorkspaceIdentity('user-a', 1)
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    const { result, rerenderWorkspace } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const staleRestore = result.current.restoreConfirmedModel!
    setWorkspaceIdentity('user-b', 2)
    rerenderWorkspace()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await expect(result.current.saveModel('m-missing')).rejects.toThrow()
    })
    expect(result.current.saveModelError).toBe('research target model is not available')
    let ok: boolean | undefined = true
    await act(async () => {
      ok = await staleRestore('m-ext')
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.saveModelError).toBe('research target model is not available')
  })

  it('R4：身份 A→B 后旧闭包 saveModel（无参/显式目标）不发 PATCH、不改状态、不置错', async () => {
    setWorkspaceIdentity('user-a', 1)
    const { result, rerenderWorkspace } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    act(() => result.current.setDraftModelId('m-ext'))
    const staleSave = result.current.saveModel
    setWorkspaceIdentity('user-b', 2)
    rerenderWorkspace()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    // draft 已由用户触碰（draftTouched=true），身份切换后仍保留 m-ext；旧闭包也携带 m-ext
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-ext')
    await act(async () => {
      await staleSave()
      await staleSave('m-ext')
    })
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-ext')
    expect(result.current.saveModelError).toBeNull()
  })

  it('R4：restoreConfirmedModel 的 PATCH 成功返回前身份已变，不写本地状态且返回 false', async () => {
    setWorkspaceIdentity('user-a', 1)
    vi.mocked(getExecutionPreferences).mockResolvedValue({
      ...PREFS_M_LOCAL,
      preferred_model_id: 'm-ext',
    })
    let resolvePatch!: (value: unknown) => void
    vi.mocked(patchExecutionPreferences).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve as (value: unknown) => void
        }) as never,
    )
    const { result, rerenderWorkspace } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    expect(result.current.confirmedModelId).toBe('m-ext')
    let restorePromise: Promise<boolean> | null = null
    act(() => {
      restorePromise = result.current.restoreConfirmedModel!('m-local')
    })
    await waitFor(() => expect(patchExecutionPreferences).toHaveBeenCalledTimes(1))
    setWorkspaceIdentity('user-b', 2)
    rerenderWorkspace()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    let ok: boolean | undefined = true
    await act(async () => {
      resolvePatch({ ...PREFS_M_LOCAL, preferred_model_id: 'm-local' })
      ok = await restorePromise!
    })
    expect(ok).toBe(false)
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(result.current.confirmedModelId).toBe('m-ext')
    expect(result.current.draftModelId).toBe('m-ext')
    expect(result.current.saveModelError).toBeNull()
  })

  it('R4：saveModel 的 PATCH 成功返回前身份已变，不写本地状态', async () => {
    setWorkspaceIdentity('user-a', 1)
    let resolvePatch!: (value: unknown) => void
    vi.mocked(patchExecutionPreferences).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve as (value: unknown) => void
        }) as never,
    )
    const { result, rerenderWorkspace } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    let savePromise: Promise<void> | null = null
    act(() => {
      savePromise = result.current.saveModel('m-ext')
    })
    await waitFor(() => expect(patchExecutionPreferences).toHaveBeenCalledTimes(1))
    setWorkspaceIdentity('user-b', 2)
    rerenderWorkspace()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      resolvePatch({ ...PREFS_M_LOCAL, preferred_model_id: 'm-ext' })
      await savePromise
    })
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
    expect(result.current.saveModelError).toBeNull()
  })

  it('R4：身份 A→B 后旧闭包 clearModel 不发 PATCH、不改状态', async () => {
    setWorkspaceIdentity('user-a', 1)
    const { result, rerenderWorkspace } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    const staleClear = result.current.clearModel
    setWorkspaceIdentity('user-b', 2)
    rerenderWorkspace()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await staleClear()
    })
    expect(patchExecutionPreferences).not.toHaveBeenCalled()
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
    expect(result.current.saveModelError).toBeNull()
  })

  it('R4：身份 A 当前闭包正常 saveModel/restore 仍成功（渲染期身份绑定不破坏正常路径）', async () => {
    setWorkspaceIdentity('user-a', 1)
    const { result } = renderGlobalModelWithIdentity()
    await waitFor(() => expect(result.current.isLoadingModel).toBe(false))
    await act(async () => {
      await result.current.saveModel('m-ext')
    })
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(1)
    expect(patchExecutionPreferences).toHaveBeenLastCalledWith('proj_1', {
      preferred_model_id: 'm-ext',
    })
    expect(result.current.confirmedModelId).toBe('m-ext')
    expect(result.current.draftModelId).toBe('m-ext')
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.restoreConfirmedModel!('m-local')
    })
    expect(ok).toBe(true)
    expect(patchExecutionPreferences).toHaveBeenCalledTimes(2)
    expect(patchExecutionPreferences).toHaveBeenLastCalledWith('proj_1', {
      preferred_model_id: 'm-local',
    })
    expect(result.current.confirmedModelId).toBe('m-local')
    expect(result.current.draftModelId).toBe('m-local')
    expect(result.current.saveModelError).toBeNull()
  })

})
