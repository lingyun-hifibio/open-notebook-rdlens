'use client'

/**
 * Research 全局模型 provider（Issue #243 GMOD-FE-01，计划 §6.1/§6.8）。
 *
 * 在已认证的 Research 根节点挂载，集中加载模型目录、执行偏好与 Workspace
 * 外发 consent，并把状态分离为：
 *
 * - `draftModelId`：顶层下拉框当前候选（草稿不能执行，不变量 2）；
 * - `confirmedModelId`：服务端保存成功的权威值；所有生成入口只读它；
 * - `isSavingModel`：保存中冻结所有新生成入口（不变量 3，已有运行不取消）；
 * - `confirmedModelAvailability`：available/unavailable/none——已保存模型
 *   消失或禁用时保留展示并阻止生成，不自动改选（不变量 7）；
 * - `runGuarded`（§6.8）：Research 根级统一执行闸门，见下。
 *
 * 模型保存只 PATCH preferred_model_id；Search 上下文保存只 PATCH
 * default_context_level——两字段互不覆盖（不变量 8）。后端仍是安全权威
 * （不变量 5）；Admin readonly 时 blockedReason='admin-readonly'、不发
 * PATCH、不执行（§6.1）。
 *
 * ## 为什么执行必须经过 `runGuarded`
 *
 * §6.8 不变量 9 要求取消外发确认后不残留 turn/job/loading/idempotency
 * 状态。唯一稳妥的做法是：**确认完成前根本不调用执行函数**。因此
 * `runGuarded` 在需要确认时只登记待执行操作并打开弹窗，确认成功后才用
 * 调用当时捕获的模型快照执行；取消则直接丢弃登记，不产生任何状态。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  QUERY_KEYS,
  RESEARCH_MUTATION_OPTIONS,
  adminReadonlyResearchIdentity,
  ownerResearchIdentity,
  researchExecutionPreferencesIdentityKey,
  researchIdentityEquals,
  researchModelCatalogIdentityKey,
  type ResearchQueryIdentity,
} from '@/lib/api/query-client'
import {
  getExecutionPreferences,
  getExternalEgressConsent,
  listModels,
  patchExecutionPreferences,
} from '@/lib/research/api'
import type {
  ResearchPreviewContextLevel,
  ResearchEgressConsentResponse,
  ResearchModelOption,
} from '@/lib/research/types'
import {
  coverageAllSelectedFrom,
  localModelCapabilityFrom,
} from '@/lib/research/types'
import { readMindMapCapabilities } from '@/lib/research/mind-map'
import { allWithNoteAllowed, modelProviderIsExternal } from '@/lib/research/context-capabilities'
import {
  acquireResearchScopeCapabilities,
  setResearchScopeCapabilities,
} from '@/lib/research/scope-capabilities'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'

export type ResearchModelAvailability = 'available' | 'unavailable' | 'none'

/**
 * 生成入口被禁用的原因。'none' 表示可用；其余值同时用于 UI 引导文案，
 * 不能笼统禁用——外部模型需要确认时入口仍可点击（点击后弹确认），因此
 * 「待确认」不是禁用原因。
 */
export type ResearchModelBlockedReason =
  | 'none'
  | 'loading'
  | 'saving'
  | 'no-model'
  | 'unavailable'
  | 'admin-readonly'
  /** #813：shared 模式下已确认的本地模型不可执行（后端能力声明） */
  | 'local-unavailable-shared-gpu'

/** §6.8 受保护的执行体：接收调用时刻捕获的 confirmed model 快照。 */
export type GuardedOperation<T> = (modelId: string) => T | Promise<T>

/**
 * 显式「未派发/已派发」通知（DESIGN L200/L1120）：身份变化、consent 取消、
 * 被禁用时**不能只关弹窗/返回 undefined**，调用方据此释放 submit hold。
 */
export interface GuardedOperationCompletion {
  readonly dispatched: boolean
  readonly reason?: 'cancelled' | 'identity-changed' | 'blocked'
  readonly modelId: string | null
}

export interface UseResearchGlobalModelResult {
  /** 服务端保存成功并确认的权威模型；null = 未选择（不自动改选） */
  confirmedModelId: string | null
  /** 顶层下拉框当前候选；保存成功后与 confirmed 同步 */
  draftModelId: string | null
  setDraftModelId: (modelId: string | null) => void
  /** 服务端 default_context_level（Search 初始档位） */
  searchContextDefault: ResearchPreviewContextLevel
  /** Search 局部档位的已保存默认值持久化（只 PATCH context） */
  saveSearchContext: (level: ResearchPreviewContextLevel) => Promise<void>
  /**
   * 保存模型偏好。无参 = 既有行为（保存 draft）；显式传 `modelId` 时只保存
   * 该目标（不读 draft），校验 admin 只读/加载中/目标在目录中，成功同步
   * confirmed 与 draft，失败置错、draft 回滚到当前 confirmed 并 rethrow。
   */
  saveModel: (modelId?: string | null) => Promise<void>
  /**
   * PR7：把 confirmed 回写为指定旧模型（新模型显式发送被拒后的返还）。
   * 与当前 confirmed 相同直接返回 true（不发 PATCH）；成功返回 true 并同步
   * confirmed 与模型草稿（对话草稿不变）；失败置错、不自动重试、返回 false
   * （不抛错）、confirmed/draft 不变；admin 只读/目录加载中/目录缺失等不可
   * 回写路径同样返回 false 并设置 saveModelError。
   * 可选：只读 stub（src/test/global-model-stub.tsx）未实现该字段。
   */
  restoreConfirmedModel?: (modelId: string | null) => Promise<boolean>
  /** PR7：纯读判定目标模型是否可执行（复用既有可用性判定，含 shared-GPU 规则） */
  canExecuteModel?: (modelId: string | null) => boolean
  clearModel: () => Promise<void>
  isSavingModel: boolean
  isLoadingModel: boolean
  saveModelError: string | null
  dismissSaveModelError: () => void
  models: ResearchModelOption[]
  /**
   * #358：后端 `coverage_all_selected` 能力（来自 GET models 顶层
   * capabilities）。缺失/非法/请求失败/加载中一律 false（fail-closed）；
   * 仅 true 才允许提交 all_selected。与模型目录同一次响应返回，避免
   * 两次请求间的能力竞态。
   */
  coverageAllSelected: boolean
  /**
   * #1482：思维导图能力位（与模型目录同一次 GET models 返回，不新增请求）。
   * 均严格 `=== true`；缺失/非法/旧后端一律 false（fail-closed）。
   */
  mindMapRead: boolean
  mindMapCreate: boolean
  mindMapNodeChat: boolean
  /** confirmed 模型条目；unavailable（目录中消失）时为 null */
  confirmedModel: ResearchModelOption | null
  /**
   * R17/HIGH-5：外部模型三态事实——true 外部 / false 本地 / null 未知
   * （旧 payload 缺 `provider_is_external`）。未知不得误拦也不得标为 Local。
   */
  confirmedModelIsExternal: boolean | null
  confirmedModelAvailability: ResearchModelAvailability
  /** 所有新生成入口的统一闸门：有可用模型、非保存中、非 Admin 只读 */
  canExecute: boolean
  /** 禁用原因（'none' 表示可用）；用于引导文案，不做隐式回退 */
  blockedReason: ResearchModelBlockedReason
  /**
   * #813：`capabilities.local_model.message`（仅 `available=false` 时非空）。
   * 由 `researchModelBlockedHint` 原样渲染；后端未下发文案时为 null——
   * 前端不硬编码、不伪造提示。
   */
  localModelUnavailableMessage: string | null
  /**
   * §6.8 统一执行闸门。本地模型直接执行；外部模型且 consent 未生效时
   * 只登记操作并打开确认弹窗，确认完成后用捕获的快照执行。返回
   * `undefined` 表示本次未执行（被禁用、或等待/放弃确认）。
   *
   * RWV2-11（K10/K11）：`options.scopeLabel` 为派发时登记的 Scope 摘要
   * （如 "2 sources · 1 note"），随登记单记录存续，弹窗只在有值且本次
   * 派发已登记时展示（K5）——禁止回读 provider 推导（弹窗摘要必须与
   * 最终请求同一快照）。
   */
  runGuarded: <T>(
    operation: GuardedOperation<T>,
    options?: {
      scopeLabel?: string
      /** PR5（D-22）：契约选择随登记冻结（确认后不再判定能力） */
      contract?: 'v1' | 'c05-v1'
      /** PR5（D-22）：请求信封随登记冻结（确认后原样派发） */
      envelope?: Readonly<Record<string, unknown>>
      /** PR5（D-22）：幂等键随登记冻结（确认后原样复用） */
      idempotencyKey?: string
      /**
       * PR7：显式目标模型——只按目标判闸门并原样传给 operation；缺省时用
       * 最新 confirmed（ref），显式 null 不得回退到 confirmed。
       */
      modelId?: string | null
      /** PR-1：未派发/已派发完成通知（consent 取消、身份失效、被禁用） */
      onCompletion?: (completion: GuardedOperationCompletion) => void
    },
  ) => Promise<T | undefined>
  /**
   * RWV2-11（K10）：本次待确认派发登记的 Scope 摘要；弹窗仅在其非空时
   * 显示 Scope 行。取消/确认/未登记派发 → null（不显示，防陈标泄漏）。
   */
  pendingScopeLabel: string | null
  /**
   * RWV2-42：本次待确认派发登记的**模型快照**（弹窗 Model 行数据源）。
   * 与执行使用同一快照（登记时捕获），绝不读 live confirmed——当前模型
   * 在登记后被改（跨标签/focus refetch）时，本值仍指向将实际执行的模型。
   * 取消/确认/未登记 → null。
   */
  pendingModelId: string | null
  /**
   * PR5（D-22）：本次登记的**冻结派发意图**（契约 / 请求信封 / 幂等键）。
   * 确认后只用这里的信封与键派发；取消/确认/未登记 → null。
   * 暴露出来的目的是让"同意流程与直发同键同信封"可被断言（T40）。
   */
  pendingConsentRegistration: {
    contract: 'v1' | 'c05-v1' | null
    envelope: Readonly<Record<string, unknown>> | null
    idempotencyKey: string | null
  } | null
  /** consent 状态（§6.8） */
  needsConsent: boolean
  isConsentPromptOpen: boolean
  isConsentInFlight: boolean
  consentResponse: ResearchEgressConsentResponse | null
  /**
   * 让服务端 consent 重新生效判定（后端在 dispatch 侧拒绝时调用）。
   * 后端仍是最终权威：前端只据此决定下一次执行是否重新弹确认。
   */
  invalidateConsent: () => void
  cancelConsent: () => void
  confirmConsent: () => Promise<void>
  /** 最近一次确认失败的信息（弹窗内展示；登记保留可重试） */
  consentError: string | null
  /** Admin 只读：显示禁用控件，不发 PATCH，不执行 */
  isAdminReadonly: boolean
}

const ResearchGlobalModelContext = createContext<UseResearchGlobalModelResult | null>(null)

export function ResearchGlobalModelProvider({ children }: { children: ReactNode }) {
  const { projectId, isAdminReadonly, userId, role, authGeneration } = useResearchWorkspace()
  const queryClient = useQueryClient()

  // 判别身份（DESIGN §3.2）：owner 带 viewer，Admin 只读不带 viewer；查询键
  // 尾部追加身份段，认证代际/viewer 变化后旧缓存不可见。
  const researchIdentity = useMemo<ResearchQueryIdentity | null>(() => {
    const generation = authGeneration ?? 0
    if (role === 'admin_readonly') {
      return adminReadonlyResearchIdentity(projectId, generation)
    }
    if (!userId) return null
    return ownerResearchIdentity(projectId, userId, generation)
  }, [authGeneration, projectId, role, userId])
  const identityRef = useRef<ResearchQueryIdentity | null>(researchIdentity)
  identityRef.current = researchIdentity
  // runGuarded 必须绑定“调用时闭包携带的身份”，而不是执行时再读 ref：
  // 旧闭包在身份变化后不得用新身份重新通过校验（review F4）。
  const identityAtRender = researchIdentity

  const modelCatalogKey = researchIdentity
    ? researchModelCatalogIdentityKey(researchIdentity)
    : QUERY_KEYS.researchModelCatalog(projectId)
  const preferencesKey = researchIdentity
    ? researchExecutionPreferencesIdentityKey(researchIdentity)
    : QUERY_KEYS.researchExecutionPreferences(projectId)

  const [draftModelId, setDraftModelId] = useState<string | null>(null)
  const [saveModelError, setSaveModelError] = useState<string | null>(null)
  // PR7：保存/回写进行中的同步计数（ref 供同一事件循环内 runGuarded /
  // canExecuteModel 读取，不依赖尚未 flush 的 isPending 重渲染）。
  const savingRef = useRef(0)
  const [savingCount, setSavingCount] = useState(0)

  // Provider 卸载（登出/会话结束）后，迟到的异步结果不得再触发执行体。
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isIdentityCurrent = useCallback(
    (identity: ResearchQueryIdentity | null): boolean =>
      mountedRef.current && researchIdentityEquals(identity, identityRef.current),
    [],
  )

  const modelsQuery = useQuery({
    queryKey: modelCatalogKey,
    queryFn: () => listModels(projectId),
    enabled: !!projectId,
    refetchOnWindowFocus: true,
  })
  const models = useMemo(() => modelsQuery.data?.models ?? [], [modelsQuery.data])
  // #358：能力协商——缺失/非法/未加载一律 false（fail-closed）。
  // 与模型目录同一次 GET models 返回，随 refetchOnWindowFocus 刷新，
  // 因此后端开关翻转后下一次窗口聚焦即生效（请求时刻真值）。
  const coverageAllSelected = useMemo(
    () => coverageAllSelectedFrom(modelsQuery.data?.capabilities),
    [modelsQuery.data],
  )
  // #813：本地模型能力协商——与模型目录同一次 GET models 返回（不新增
  // 请求），随 refetchOnWindowFocus 刷新（请求时刻真值）。判据只在后端
  // 一处（mode == shared），前端不复制；缺失/畸形 → null（旧后端零回归）。
  const localModelCapability = useMemo(
    () => localModelCapabilityFrom(modelsQuery.data?.capabilities),
    [modelsQuery.data],
  )
  const mindMapCapabilities = useMemo(
    () => readMindMapCapabilities(modelsQuery.data?.capabilities),
    [modelsQuery.data],
  )
  const localModelUnavailable = localModelCapability?.available === false
  const localModelUnavailableMessage =
    localModelUnavailable &&
    localModelCapability.message !== null &&
    localModelCapability.message.trim() !== ''
      ? localModelCapability.message
      : null

  const preferencesQuery = useQuery({
    queryKey: preferencesKey,
    queryFn: () => getExecutionPreferences(projectId),
    enabled: !!projectId,
    refetchOnWindowFocus: true,
  })

  // R17：scope_capabilities 随模型目录同一次 GET models 下发；同步到模块级
  // 快照供 Scope 组件读取（Scope 不在 Provider React 子树内或独立渲染时
  // 也能拿到同一份能力；缺失/非法 fail-closed false）。
  const scopeAllWithNote = useMemo(
    () => allWithNoteAllowed(modelsQuery.data?.capabilities),
    [modelsQuery.data],
  )
  // HIGH-2：多实例安全——任一 model hook 卸载不得清空其它实例提供的能力；
  // 只有最后一个发布者释放才回到未知态。能力未成功返回前保持未知（不归一
  // 已持久化的 all+Note）。
  const capabilityOwnerId = useId()
  useEffect(() => acquireResearchScopeCapabilities(capabilityOwnerId), [capabilityOwnerId])
  useEffect(() => {
    if (!modelsQuery.isSuccess) return
    setResearchScopeCapabilities({ allWithNote: scopeAllWithNote, known: true })
  }, [modelsQuery.isSuccess, scopeAllWithNote])

  const confirmedModelId = preferencesQuery.data?.preferred_model_id ?? null
  // PR7：最新 confirmed 的 ref。渲染时同步 + 保存/回写成功时同 tick 直接写入，
  // 保证 `await saveModel(target)` 后本事件循环内 runGuarded 读到 target。
  const confirmedModelIdRef = useRef<string | null>(confirmedModelId)
  confirmedModelIdRef.current = confirmedModelId
  // LOW-3：服务端旧偏好可能仍带 workspace；Chat 入口只承认 focused/document。
  const searchContextDefault: ResearchPreviewContextLevel =
    preferencesQuery.data?.default_context_level === 'document' ||
    preferencesQuery.data?.default_context_level === 'workspace'
      ? preferencesQuery.data.default_context_level
      : 'focused'

  // draft 初始为 null；首次拿到服务端偏好后镜像 confirmed（用户尚未操作）。
  // 之后 draft 完全由用户驱动；保存失败回滚到 confirmed（§6.1）。
  const [draftTouched, setDraftTouched] = useState(false)
  useEffect(() => {
    if (!preferencesQuery.isSuccess || draftTouched) return
    setDraftModelId(preferencesQuery.data?.preferred_model_id ?? null)
  }, [draftTouched, preferencesQuery.data, preferencesQuery.isSuccess])

  const setDraft = useCallback(
    (modelId: string | null) => {
      setDraftTouched(true)
      setDraftModelId(modelId)
    },
    [],
  )

  // 模型保存与 Search 上下文保存是两个独立 mutation：isSavingModel 只反映
  // 模型保存（不变量 3 的冻结范围），上下文保存不冻结生成入口；分离实例
  // 也避免并发保存共用 isPending 导致提前解冻。
  const patchPreferences = (input: Parameters<typeof patchExecutionPreferences>[1]) =>
    patchExecutionPreferences(projectId, input)

  /** 每次 PATCH 携带派发时捕获的身份：共享 ref 无法区分并发 mutation。 */
  interface PatchMutationVariables {
    readonly input: Parameters<typeof patchExecutionPreferences>[1]
    readonly identity: ResearchQueryIdentity | null
  }

  const onPatchSuccess = (
    saved: Awaited<ReturnType<typeof patchExecutionPreferences>>,
    variables: PatchMutationVariables,
  ) => {
    // 服务端响应即权威值：直接写入缓存（比 invalidate 更快且避免
    // 多标签页并发 PATCH 期间读到陈旧快照），仍保留 invalidate 语义。
    // PR-1：回填前校验**本次派发**的身份（旧代 PATCH 成功不得覆盖新代缓存）。
    if (!isIdentityCurrent(variables.identity)) return
    const currentIdentity = identityRef.current
    queryClient.setQueryData(
      currentIdentity
        ? researchExecutionPreferencesIdentityKey(currentIdentity)
        : QUERY_KEYS.researchExecutionPreferences(projectId),
      saved,
    )
  }

  const patchMutationOptions = {
    ...RESEARCH_MUTATION_OPTIONS,
    mutationFn: async ({ input, identity }: PatchMutationVariables) => {
      // 派发前校验（DESIGN L197）：身份已变化则不再发出旧身份请求。
      if (!isIdentityCurrent(identity)) {
        throw new Error('research patch superseded by new auth generation')
      }
      return patchPreferences(input)
    },
    onSuccess: onPatchSuccess,
  } as const

  const modelPatch = useMutation(patchMutationOptions)
  const contextPatch = useMutation(patchMutationOptions)

  // R18：等待态只看模型目录与执行偏好；不再等待/请求 consent（已解除外发
  // 确认阻断，Research workspace 不限制外发范围）。
  const isLoadingModel = modelsQuery.isLoading || preferencesQuery.isLoading
  const isSavingModel = modelPatch.isPending || savingCount > 0

  const saveModel = useCallback(
    async (modelId?: string | null): Promise<void> => {
      // R4 M1：绑定渲染期身份；旧闭包在身份切换后不得沿用新身份发 PATCH /
      // 写状态 / 置错（同 runGuarded 构造）。
      const dispatchIdentity = identityAtRender
      if (!isIdentityCurrent(dispatchIdentity)) return
      const hasExplicitTarget = modelId !== undefined
      const targetModelId = hasExplicitTarget ? (modelId ?? null) : draftModelId
      if (hasExplicitTarget) {
        // PR7：显式目标只保存该目标，校验 admin 只读/加载中/目录存在；
        // 校验失败不发 PATCH，置错并 rethrow（不吞错）。
        const validationError = isAdminReadonly
          ? 'research model cannot be saved in admin read-only mode'
          : isLoadingModel
            ? 'research model catalog is still loading'
            : targetModelId === null || !models.some((model) => model.model_id === targetModelId)
              ? 'research target model is not available'
              : null
        if (validationError !== null) {
          setSaveModelError(validationError)
          throw new Error(validationError)
        }
      } else if (isAdminReadonly || targetModelId === null) {
        return
      }
      setSaveModelError(null)
      savingRef.current += 1
      setSavingCount(savingRef.current)
      try {
        // 只 PATCH preferred_model_id；成功后服务端权威值成为 confirmed
        await modelPatch.mutateAsync({
          input: { preferred_model_id: targetModelId },
          identity: dispatchIdentity,
        })
        if (!isIdentityCurrent(dispatchIdentity)) return
        // PR7：同 tick 可见——先写 ref；显式目标成功同步 draft 到目标
        confirmedModelIdRef.current = targetModelId
        if (hasExplicitTarget) {
          setDraftModelId(targetModelId)
          setDraftTouched(true)
        }
      } catch (err) {
        // 身份已变化的失败结果不得写本地错误/回滚新代 draft。
        if (!isIdentityCurrent(dispatchIdentity)) return
        setSaveModelError(err instanceof Error ? err.message : String(err))
        // 失败丢弃 draft，回滚到当前 confirmed（§6.1：refetch authority）；
        // 保存期间服务端值可能已变（如多标签页 refetch），invalidate 让权威值自愈
        setDraftModelId(confirmedModelIdRef.current)
        setDraftTouched(false)
        void queryClient.invalidateQueries({
          queryKey: preferencesKey,
        })
        throw err
      } finally {
        savingRef.current = Math.max(0, savingRef.current - 1)
        setSavingCount(savingRef.current)
      }
    },
    [
      draftModelId,
      identityAtRender,
      isAdminReadonly,
      isIdentityCurrent,
      isLoadingModel,
      modelPatch,
      models,
      preferencesKey,
      queryClient,
    ],
  )

  /**
   * PR7：恢复旧 confirmed（返还路径）。仅当目标与当前 confirmed 不同才 PATCH；
   * 失败置错、不重试、返回 false（不抛错）、confirmed 不变。
   * 模型草稿随恢复同步回旧 confirmed 值（lead 修订冻结契约：模型草稿同步；
   * 对话草稿由调用方保留，不在本 hook 范围）。admin 只读/模型目录加载中/
   * 目标不在目录（目录缺失）属不可回写路径：不发 PATCH、返回 false，且必须
   * 设置可见 saveModelError（冻结契约：不得静默失败/不得宣称一致）。
   */
  const restoreConfirmedModel = useCallback(
    async (modelId: string | null): Promise<boolean> => {
      // R4 M1：绑定渲染期身份；旧闭包在身份切换后不得沿用新身份 PATCH /
      // 写状态。必须在同值提前返回、validation、任何 setState/PATCH 之前校验。
      const dispatchIdentity = identityAtRender
      if (!isIdentityCurrent(dispatchIdentity)) return false
      if (modelId === confirmedModelIdRef.current) {
        setSaveModelError(null)
        return true
      }
      const validationError = isAdminReadonly
        ? 'research model cannot be restored in admin read-only mode'
        : isLoadingModel
          ? 'research model catalog is still loading'
          : modelId !== null && !models.some((model) => model.model_id === modelId)
            ? 'research target model is not available'
            : null
      if (validationError !== null) {
        setSaveModelError(validationError)
        return false
      }
      setSaveModelError(null)
      savingRef.current += 1
      setSavingCount(savingRef.current)
      try {
        await modelPatch.mutateAsync({
          input: { preferred_model_id: modelId },
          identity: dispatchIdentity,
        })
        // 旧代 PATCH 成功不得写新代本地状态；此处不置错（与 saveModel 失败
        // 分支一致：身份已变化的迟到结果不污染新一代状态）。
        if (!isIdentityCurrent(dispatchIdentity)) return false
        confirmedModelIdRef.current = modelId
        // 成功同步模型草稿到恢复后的 confirmed（lead 修订：模型草稿同步；
        // 对话草稿保持用户输入不变）。
        setDraftModelId(modelId)
        setDraftTouched(true)
        return true
      } catch (err) {
        if (isIdentityCurrent(dispatchIdentity)) {
          setSaveModelError(err instanceof Error ? err.message : String(err))
        }
        // 不自动重试；不抛错；confirmed/draft 保持原值
        return false
      } finally {
        savingRef.current = Math.max(0, savingRef.current - 1)
        setSavingCount(savingRef.current)
      }
    },
    [identityAtRender, isAdminReadonly, isIdentityCurrent, isLoadingModel, modelPatch, models],
  )

  const clearModel = useCallback(async (): Promise<void> => {
    // R4 M1：绑定渲染期身份；旧闭包在身份切换后不得沿用新身份 PATCH / 写状态。
    const dispatchIdentity = identityAtRender
    if (!isIdentityCurrent(dispatchIdentity)) return
    if (isAdminReadonly) return
    setSaveModelError(null)
    savingRef.current += 1
    setSavingCount(savingRef.current)
    try {
      await modelPatch.mutateAsync({ input: { preferred_model_id: null }, identity: dispatchIdentity })
      // 旧代 clear 的迟到成功不得覆盖新代本地选择（review F3）。
      if (!isIdentityCurrent(dispatchIdentity)) return
      confirmedModelIdRef.current = null
      setDraftModelId(null)
      setDraftTouched(false)
    } catch (err) {
      if (!isIdentityCurrent(dispatchIdentity)) return
      setSaveModelError(err instanceof Error ? err.message : String(err))
      throw err
    } finally {
      savingRef.current = Math.max(0, savingRef.current - 1)
      setSavingCount(savingRef.current)
    }
  }, [identityAtRender, isAdminReadonly, isIdentityCurrent, modelPatch])

  const saveSearchContext = useCallback(
    async (level: ResearchPreviewContextLevel): Promise<void> => {
      if (isAdminReadonly) return
      // 只 PATCH default_context_level，不触碰模型（不变量 8）
      await contextPatch.mutateAsync({
        input: { default_context_level: level },
        identity: identityRef.current,
      })
    },
    [isAdminReadonly, contextPatch],
  )

  const confirmedModel =
    models.find((model) => model.model_id === confirmedModelId) ?? null
  // R17：外发判定只看 provider_is_external（data_egress 只表达模型数据属性，
  // 不再用于 UI 的「外部 Provider」语义）。
  const confirmedModelIsExternal = modelProviderIsExternal(confirmedModel)

  const confirmedModelAvailability: ResearchModelAvailability =
    confirmedModelId === null
      ? 'none'
      : confirmedModel === null
        ? 'unavailable'
        : 'available'

  const blockedReason: ResearchModelBlockedReason = isAdminReadonly
    ? 'admin-readonly'
    : isSavingModel
      ? 'saving'
      : isLoadingModel
        ? 'loading'
        : confirmedModelAvailability === 'none'
          ? 'no-model'
          : confirmedModelAvailability === 'unavailable'
            ? 'unavailable'
            // #813：shared 下已确认本地模型 → 禁用且展示后端文案；外部模型
            // 在 shared 下仍可用（产品目标），不得误拦。HIGH-5：身份未知
            // （旧 payload 无 provider_is_external）不得据此误拦。
            : localModelUnavailable && confirmedModelIsExternal === false
              ? 'local-unavailable-shared-gpu'
              : 'none'
  const canExecute = blockedReason === 'none'
  // PR7：目标模型纯读可用性判定（不改变状态、不发请求）；闸门规则与
  // blockedReason 一致：admin 只读/保存中/加载中 + 目录存在 + shared-GPU 本地限制。
  const canExecuteModel = useCallback(
    (modelId: string | null): boolean => {
      if (isAdminReadonly || savingRef.current > 0 || isLoadingModel) return false
      if (modelId === null) return false
      const model = models.find((candidate) => candidate.model_id === modelId)
      if (!model) return false
      if (localModelUnavailable && modelProviderIsExternal(model) === false) return false
      return true
    },
    [isAdminReadonly, isLoadingModel, localModelUnavailable, models],
  )

  // R18：Research workspace 不限制数据外发范围，不再要求外发确认；以下
  // consent 字段仅为消费方兼容保留（恒 false / null / no-op）。
  const needsConsent = false

  const cancelConsent = useCallback(() => {}, [])
  const confirmConsent = useCallback(async (): Promise<void> => {}, [])
  // R18：UI 不再弹 consent；但后端仍是权威（旧契约可能返回 consent_required），
  // 消费方触发重判时向后端重查一次 consent 状态（不阻塞、不改变执行门禁）。
  const invalidateConsent = useCallback(() => {
    if (!projectId) return
    void getExternalEgressConsent(projectId).catch(() => {})
  }, [projectId])

  const runGuarded = useCallback(
    async <T,>(
      operation: GuardedOperation<T>,
      options?: {
        scopeLabel?: string
        contract?: 'v1' | 'c05-v1'
        envelope?: Readonly<Record<string, unknown>>
        idempotencyKey?: string
        onCompletion?: (completion: GuardedOperationCompletion) => void
        modelId?: string | null
      },
    ): Promise<T | undefined> => {
      // PR7：显式目标（含 null，不回退 confirmed）只按目标判闸门；缺省选项或
      // 裸调用读取最新 confirmed ref，避免同一事件循环 save 后旧闭包误用旧值。
      const explicitModelId = options?.modelId
      const snapshot =
        explicitModelId !== undefined ? explicitModelId : confirmedModelIdRef.current
      const targetModel =
        snapshot === null ? null : models.find((model) => model.model_id === snapshot) ?? null
      const targetBlocked =
        isAdminReadonly ||
        savingRef.current > 0 ||
        isLoadingModel ||
        targetModel === null ||
        (localModelUnavailable && modelProviderIsExternal(targetModel) === false)
      // 绑定本次渲染时的身份：旧闭包调用时既有权限/consent 判断与身份一致，
      // 身份变化后 isIdentityCurrent 必然判旧（review F4）。
      const dispatchIdentity = identityAtRender
      if (!mountedRef.current) {
        options?.onCompletion?.({
          dispatched: false,
          reason: 'identity-changed',
          modelId: snapshot,
        })
        return undefined
      }
      if (targetBlocked || snapshot === null) {
        options?.onCompletion?.({
          dispatched: false,
          reason: 'blocked',
          modelId: snapshot,
        })
        return undefined
      }
      // 直发路径同样先校验调用时刻的身份（DESIGN L197）。
      if (!isIdentityCurrent(dispatchIdentity)) {
        options?.onCompletion?.({
          dispatched: false,
          reason: 'identity-changed',
          modelId: snapshot,
        })
        return undefined
      }
      // 直发也必须显式 completion（释放 hold 不依赖 Promise finally）；
      // 执行体抛错时同样结算一次。completion 放在 try 之外，避免回调自身
      // 抛错导致二次结算或遮蔽执行体异常（review N2）。
      let result: T
      try {
        result = await operation(snapshot)
      } catch (error) {
        // completion 回调自身异常不得遮蔽执行体原异常（review N2）。
        try {
          options?.onCompletion?.({ dispatched: true, modelId: snapshot })
        } catch {
          // 释放 hold 的通知失败不改变执行结果语义
        }
        throw error
      }
      options?.onCompletion?.({ dispatched: true, modelId: snapshot })
      return result
    },
    [identityAtRender, isIdentityCurrent, isAdminReadonly, isLoadingModel, localModelUnavailable, models],
  )

  // R18：consent 登记态恒为空（兼容消费方读取）。
  const pendingScopeLabel: string | null = null
  const pendingModelId: string | null = null
  const pendingConsentRegistration: UseResearchGlobalModelResult['pendingConsentRegistration'] = null

  const value = useMemo<UseResearchGlobalModelResult>(() => ({
    confirmedModelId,
    draftModelId,
    setDraftModelId: setDraft,
    searchContextDefault,
    saveSearchContext,
    saveModel,
    restoreConfirmedModel,
    canExecuteModel,
    clearModel,
    isSavingModel,
    isLoadingModel,
    saveModelError,
    dismissSaveModelError: () => setSaveModelError(null),
    models,
    coverageAllSelected,
    mindMapRead: mindMapCapabilities.read,
    mindMapCreate: mindMapCapabilities.create,
    mindMapNodeChat: mindMapCapabilities.nodeChat,
    confirmedModel,
    confirmedModelIsExternal,
    confirmedModelAvailability,
    canExecute,
    blockedReason,
    localModelUnavailableMessage,
    runGuarded,
    pendingScopeLabel,
    pendingModelId,
    pendingConsentRegistration,
    needsConsent,
    isConsentPromptOpen: false,
    isConsentInFlight: false,
    consentResponse: null,
    invalidateConsent,
    cancelConsent,
    confirmConsent,
    consentError: null,
    isAdminReadonly,
  }), [
    invalidateConsent,
    blockedReason,
    canExecute,
    cancelConsent,
    confirmConsent,
    confirmedModel,
    confirmedModelAvailability,
    confirmedModelId,
    confirmedModelIsExternal,
    coverageAllSelected,
    draftModelId,
    isLoadingModel,
    isSavingModel,
    isAdminReadonly,
    localModelUnavailableMessage,
    mindMapCapabilities,
    models,
    needsConsent,
    pendingScopeLabel,
    pendingModelId,
    pendingConsentRegistration,
    runGuarded,
    saveModel,
    restoreConfirmedModel,
    canExecuteModel,
    saveModelError,
    saveSearchContext,
    searchContextDefault,
    setDraft,
    clearModel,
  ])

  return (
    <ResearchGlobalModelContext.Provider value={value}>
      {children}
    </ResearchGlobalModelContext.Provider>
  )
}

export function useResearchGlobalModel(): UseResearchGlobalModelResult {
  const value = useContext(ResearchGlobalModelContext)
  if (value === null) {
    throw new Error('research global model provider is not available')
  }
  return value
}

/**
 * blockedReason → 引导文案（各生成入口共用同一映射，避免文案漂移）。
 * 'none' / 'loading' 返回空串——可用或尚在加载（loading 由骨架/禁用表达，
 * 不需要额外提示行）。
 *
 * #813：`local-unavailable-shared-gpu` 原样渲染后端下发的
 * `capabilities.local_model.message`（`localModelUnavailableMessage`）——
 * 不在 fork 硬编码文案、不逐字对齐两端；未下发文案时返回空串（不伪造提示）。
 */
export function researchModelBlockedHint(
  reason: ResearchModelBlockedReason,
  t: (key: string) => string,
  localModelUnavailableMessage?: string | null,
): string {
  switch (reason) {
    case 'no-model':
      return t('research.globalModel.selectModelHint')
    case 'unavailable':
      return t('research.globalModel.unavailable')
    case 'saving':
      return t('research.globalModel.saving')
    case 'admin-readonly':
      return t('research.globalModel.adminReadonly')
    case 'local-unavailable-shared-gpu':
      return localModelUnavailableMessage ?? ''
    default:
      return ''
  }
}
