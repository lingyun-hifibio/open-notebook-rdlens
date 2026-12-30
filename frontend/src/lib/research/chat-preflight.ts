/**
 * #1768 PR6：自动阅读（auto-reading）客户端契约面。
 *
 * 核心职责（契约 A/B）：
 * - A1：预检诊断、澄清状态、unresolved 状态、lookup `detail` 的容错解析器；
 * - A2：自动阅读提交登记表（按 `Idempotency-Key` / lookup 三元组查找）；
 * - A3：结果记录订阅（200 状态体、422/503 诊断、lookup 服务拒长归并到同一
 *   提交幂等键；hook 在异步 lookup 之后仍能收到结果）；
 * - A4：资料成本视图 store（`useSourceCostView`）。
 *
 * 解析器永不抛异常：缺失/畸形可选字段按 null/空数组处理；`status` 等枚举
 * 非法时整体解析返回 null（调用方按「响应不合法」处理，不猜测）。
 *
 * 数据层保留 `without_history` 与 `fitting_models` 投影（PR7 模型切换/新
 * 对话消费），PR6 UI 不读取它们。
 */

import { useSyncExternalStore } from 'react'

// ── A1：常量与类型 ──

/** 自动阅读协商头（预检与正式提交/查回均协商）。 */
export const AUTO_READING_HEADER = 'X-Research-Auto-Reading' as const
export const AUTO_READING_VERSION = 'v1' as const

export type PreflightStatus =
  | 'fit'
  | 'over_limit'
  | 'unknown'
  | 'missing_required'
  | 'unavailable'

export type PreflightReason =
  | 'single_document'
  | 'documents_total'
  | 'history_only'
  | 'service_rejected'
  | 'capacity_unknown'
  | 'missing_required'
  | 'capability_unavailable'
  | 'intent_unavailable'

export type PreflightAction =
  | 'adjust_sources'
  | 'switch_model'
  | 'edit_question'
  | 'new_conversation'

const PREFLIGHT_STATUSES: readonly PreflightStatus[] = [
  'fit',
  'over_limit',
  'unknown',
  'missing_required',
  'unavailable',
]

const PREFLIGHT_REASONS: readonly PreflightReason[] = [
  'single_document',
  'documents_total',
  'history_only',
  'service_rejected',
  'capacity_unknown',
  'missing_required',
  'capability_unavailable',
  'intent_unavailable',
]

const PREFLIGHT_ACTIONS: readonly PreflightAction[] = [
  'adjust_sources',
  'switch_model',
  'edit_question',
  'new_conversation',
]

/** 读法缺失项（`reading_plan.missing` 的投影；沿用 wire 字段名）。 */
export interface ReadingPlanMissing {
  readonly source_id: string | null
  readonly label: string | null
  readonly reason: string | null
}

/** 读法计划投影（wire `reading_plan`；#1767 A 对象的同一形状）。 */
export interface ReadingPlanProjection {
  readonly version: number
  readonly kind: string
  readonly preferred: string
  readonly mustReadFull: boolean
  readonly missing: readonly ReadingPlanMissing[]
  readonly certainty: string | null
}

/** 去历史试算投影（wire `without_history`；PR7 消费）。 */
export interface PreflightWithoutHistory {
  readonly status: string | null
  readonly requiredInput: number | null
  readonly inputBudget: number | null
  readonly reduceBy: number | null
}

/** 可用目标模型投影（wire `fitting_models`；PR7 消费）。 */
export interface PreflightFittingModel {
  readonly modelId: string
  readonly inputBudget: number | null
}

/** 预检诊断（预检 200 响应体、422/503 `detail.preflight`、lookup `detail.preflight`）。 */
export interface PreflightDiagnostic {
  readonly status: PreflightStatus
  readonly reason: PreflightReason | null
  readonly checkSeq: number | null
  readonly decisionId: string | null
  readonly unit: string | null
  readonly requiredInput: number | null
  readonly inputBudget: number | null
  readonly bySource: readonly { readonly sourceId: string; readonly tokens: number | null }[]
  readonly reduceBy: number | null
  readonly withoutHistory: PreflightWithoutHistory | null
  readonly fittingModels: readonly PreflightFittingModel[]
  readonly actions: readonly PreflightAction[]
  readonly readingPlan: ReadingPlanProjection | null
  readonly retryable: boolean | null
  readonly cause: string | null
  readonly requestId: string | null
}

/** 正式提交 200 状态体：需要澄清（PR 2.2 形状）。 */
export interface ClarificationRequiredStatus {
  readonly status: 'clarification_required'
  readonly clarificationId: string
  readonly question: string
  readonly fields: readonly string[]
  readonly candidates: readonly unknown[]
  readonly axes: readonly string[]
  readonly requestId: string | null
  readonly retryable: false
}

/** 正式提交 200 状态体：无法判定（PR 2.2 形状）。 */
export interface UnresolvedStatus {
  readonly status: 'unresolved'
  readonly reason: string
  readonly requestId: string | null
  readonly retryable: false
  readonly message: string | null
  readonly pending: unknown
}

/** submission lookup 成功体内的可选 `detail`（仅自动阅读协商 + 服务拒长终态）。 */
export interface LookupAutoReadingDetail {
  readonly code: string
  readonly reason: string | null
  readonly preflight: PreflightDiagnostic | null
}

// ── 解析工具 ──

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 非空字符串，否则 null。 */
const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

/** 非负整数（token 数等），非法（非整数/负数/非有限）→ null。 */
const asNonNegativeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

/** 非负整数（check_seq）；非法 → null。 */
const asCheckSeq = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

const asNullableBoolean = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null

const asStatus = (value: unknown): PreflightStatus | null =>
  typeof value === 'string' && (PREFLIGHT_STATUSES as readonly string[]).includes(value)
    ? (value as PreflightStatus)
    : null

const asReason = (value: unknown): PreflightReason | null =>
  typeof value === 'string' && (PREFLIGHT_REASONS as readonly string[]).includes(value)
    ? (value as PreflightReason)
    : null

const asActions = (value: unknown): readonly PreflightAction[] => {
  if (!Array.isArray(value)) return []
  const seen = new Set<PreflightAction>()
  for (const entry of value) {
    if (
      typeof entry === 'string'
      && (PREFLIGHT_ACTIONS as readonly string[]).includes(entry)
    ) {
      seen.add(entry as PreflightAction)
    }
  }
  return [...seen]
}

/** 解析 `reading_plan.missing` 数组；畸形项丢弃。 */
export function parseReadingPlanMissing(value: unknown): readonly ReadingPlanMissing[] {
  if (!Array.isArray(value)) return []
  const parsed: ReadingPlanMissing[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const sourceId = asString(entry.source_id)
    const label = asString(entry.label)
    const reason = asString(entry.reason)
    if (sourceId === null && label === null && reason === null) continue
    parsed.push({ source_id: sourceId, label, reason })
  }
  return parsed
}

/** 解析 `reading_plan` 对象；不是合法对象 → null（保留外层 status）。 */
function parseReadingPlan(value: unknown): ReadingPlanProjection | null {
  if (!isRecord(value)) return null
  const version = asNonNegativeInt(value.version)
  const kind = asString(value.kind)
  const preferred = asString(value.preferred)
  if (version === null || kind === null || preferred === null) return null
  return {
    version,
    kind,
    preferred,
    mustReadFull: value.must_read_full === true,
    missing: parseReadingPlanMissing(value.missing),
    certainty: asString(value.certainty),
  }
}

/** 解析 `without_history` 对象；不是对象 → null。 */
function parseWithoutHistory(value: unknown): PreflightWithoutHistory | null {
  if (!isRecord(value)) return null
  return {
    status: asString(value.status),
    requiredInput: asNonNegativeInt(value.required_input),
    inputBudget: asNonNegativeInt(value.input_budget),
    reduceBy: asNonNegativeInt(value.reduce_by),
  }
}

/** 解析 `fitting_models` 数组；畸形项丢弃。 */
function parseFittingModels(value: unknown): readonly PreflightFittingModel[] {
  if (!Array.isArray(value)) return []
  const models: PreflightFittingModel[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const modelId = asString(entry.model_id)
    if (modelId === null) continue
    models.push({
      modelId,
      inputBudget: asNonNegativeInt(entry.input_budget),
    })
  }
  return models
}

/** 解析 `by_source` 数组；畸形项丢弃，非法 token 数按 null。 */
function parseBySource(
  value: unknown,
): readonly { readonly sourceId: string; readonly tokens: number | null }[] {
  if (!Array.isArray(value)) return []
  const parsed: { readonly sourceId: string; readonly tokens: number | null }[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const sourceId = asString(entry.source_id)
    if (sourceId === null) continue
    parsed.push({ sourceId, tokens: asNonNegativeInt(entry.tokens) })
  }
  return parsed
}

/**
 * 解析预检诊断（预检 200 体 / `detail.preflight` / lookup `detail.preflight`）。
 *
 * 不是对象或 `status` 不在枚举内 → null；其他字段畸形按 null/空数组处理。
 */
export function parsePreflightDiagnostic(value: unknown): PreflightDiagnostic | null {
  if (!isRecord(value)) return null
  const status = asStatus(value.status)
  if (status === null) return null
  return {
    status,
    reason: asReason(value.reason),
    checkSeq: asCheckSeq(value.check_seq),
    decisionId: asString(value.decision_id),
    unit: asString(value.unit),
    requiredInput: asNonNegativeInt(value.required_input),
    inputBudget: asNonNegativeInt(value.input_budget),
    bySource: parseBySource(value.by_source),
    reduceBy: asNonNegativeInt(value.reduce_by),
    withoutHistory: parseWithoutHistory(value.without_history),
    fittingModels: parseFittingModels(value.fitting_models),
    actions: asActions(value.actions),
    readingPlan: parseReadingPlan(value.reading_plan),
    retryable: asNullableBoolean(value.retryable),
    cause: asString(value.cause),
    requestId: asString(value.request_id),
  }
}

/**
 * 解析正式提交 200 状态体 `clarification_required`。
 *
 * 只有 `status === 'clarification_required'` 且 `clarification_id`/`question`
 * 为非空字符串、`fields` 为非空字符串数组时才成立；`candidates`/`axes`
 * 缺失或畸形按空数组。
 */
export function parseClarificationStatus(value: unknown): ClarificationRequiredStatus | null {
  if (!isRecord(value)) return null
  if (value.status !== 'clarification_required') return null
  const clarificationId = asString(value.clarification_id)
  const question = asString(value.question)
  if (clarificationId === null || question === null) return null
  if (!Array.isArray(value.fields)) return null
  if (!value.fields.every((entry): entry is string => typeof entry === 'string' && entry.length > 0)) {
    return null
  }
  return {
    status: 'clarification_required',
    clarificationId,
    question,
    fields: [...value.fields],
    candidates: Array.isArray(value.candidates) ? value.candidates : [],
    axes: Array.isArray(value.axes) ? value.axes.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [],
    requestId: asString(value.request_id),
    retryable: false,
  }
}

/**
 * 解析正式提交 200 状态体 `unresolved`。
 *
 * 只有 `status === 'unresolved'` 且 `reason` 为非空字符串时才成立。
 */
export function parseUnresolvedStatus(value: unknown): UnresolvedStatus | null {
  if (!isRecord(value)) return null
  if (value.status !== 'unresolved') return null
  const reason = asString(value.reason)
  if (reason === null) return null
  return {
    status: 'unresolved',
    reason,
    requestId: asString(value.request_id),
    retryable: false,
    message: asString(value.message),
    pending: value.pending,
  }
}

/**
 * 解析 submission lookup 成功体的可选 `detail` 对象（不是整份 body）。
 *
 * 不是对象或缺少非空 `code` → null；`preflight` 畸形按 null（保留 code/reason）。
 */
export function parseLookupAutoReadingDetail(value: unknown): LookupAutoReadingDetail | null {
  if (!isRecord(value)) return null
  const code = asString(value.code)
  if (code === null) return null
  const preflightRaw = value.preflight
  const preflight =
    preflightRaw === undefined || preflightRaw === null
      ? null
      : parsePreflightDiagnostic(preflightRaw)
  return {
    code,
    reason: asString(value.reason),
    preflight,
  }
}

// ── A2：自动阅读提交登记表 ──

/** 会话目标（global / 来源绑定）。 */
export type AutoReadingTarget =
  | { readonly kind: 'global' }
  | { readonly kind: 'source'; readonly sourceId: string }

/** 一次自动阅读提交的身份（发送前登记；提交事务结束/切会话时注销）。 */
export interface AutoReadingMeta {
  readonly projectId: string
  readonly sessionId: string
  readonly target: AutoReadingTarget
  readonly draftToken: string
  readonly idempotencyKey: string
  /** 已验证的判定标识（随提交复用）；clarification 存在时不得发送。 */
  readonly decisionId?: string | null
  /** 澄清回答（与 `decision_id` 互斥）。 */
  readonly clarification?: { readonly id: string; readonly answer: string } | null
  readonly operationId?: string | null
}

/** lookup 定位输入（查回 GET 拿到响应后按同三元组归并结果）。 */
export interface AutoReadingLookupInput {
  readonly projectId: string
  readonly target: AutoReadingTarget
  readonly sessionId: string
  readonly draftToken: string
}

const SEP = '\u0000'

const metaRegistryKey = (projectId: string, idempotencyKey: string): string =>
  `${projectId}${SEP}${idempotencyKey}`

const lookupRegistryKey = (input: AutoReadingLookupInput): string =>
  [
    input.projectId,
    input.target.kind,
    input.target.kind === 'source' && typeof input.target.sourceId === 'string'
      ? input.target.sourceId
      : '',
    input.sessionId,
    input.draftToken,
  ].join(SEP)

const metaByIdempotencyKey = new Map<string, AutoReadingMeta>()
const metaByLookupKey = new Map<string, AutoReadingMeta>()
// 受理清稿后提交登记被清理，但清稿后仍可能因断线/未知终态发起查回
// （lookup_service_rejected 归并要求命中 meta）；这段查回窗口内保留 lookup 映射。
const lookupRetainedMeta = new Map<string, AutoReadingMeta>()

/**
 * 登记一次自动阅读提交（发送前调用）。
 *
 * 相同幂等键重复登记时覆盖旧条目（同一逻辑操作重试复用同 key）；
 * 返回注销函数，只移除本次登记（不误删后来覆盖的新条目）。
 */
export function registerAutoReadingSubmission(meta: AutoReadingMeta): () => void {
  const key = metaRegistryKey(meta.projectId, meta.idempotencyKey)
  const lookupKey = lookupRegistryKey(meta)
  for (const [retainedKey, retained] of lookupRetainedMeta) {
    if (retained.projectId === meta.projectId && retained.idempotencyKey === meta.idempotencyKey) {
      lookupRetainedMeta.delete(retainedKey)
    }
  }
  const previous = metaByIdempotencyKey.get(key) ?? null
  if (previous !== null) {
    const previousLookupKey = lookupRegistryKey(previous)
    if (metaByLookupKey.get(previousLookupKey) === previous) {
      metaByLookupKey.delete(previousLookupKey)
    }
  }
  metaByIdempotencyKey.set(key, meta)
  metaByLookupKey.set(lookupKey, meta)
  return () => {
    if (metaByIdempotencyKey.get(key) === meta) {
      metaByIdempotencyKey.delete(key)
    }
    if (metaByLookupKey.get(lookupKey) === meta) {
      metaByLookupKey.delete(lookupKey)
    }
  }
}

/** 按 `(projectId, idempotencyKey)` 查登记（提交发送时用）。 */
export function getAutoReadingMetaByIdempotencyKey(
  projectId: string,
  idempotencyKey: string,
): AutoReadingMeta | null {
  return metaByIdempotencyKey.get(metaRegistryKey(projectId, idempotencyKey)) ?? null
}

/** 按查回三元组查登记（lookup 结果归并到原提交幂等键）。 */
export function getAutoReadingMetaForLookup(
  input: AutoReadingLookupInput,
): AutoReadingMeta | null {
  const lookupKey = lookupRegistryKey(input)
  return metaByLookupKey.get(lookupKey) ?? lookupRetainedMeta.get(lookupKey) ?? null
}

/**
 * 保留一次已受理提交的 lookup 登记（受理清稿清理提交登记后调用）。
 *
 * 查回窗口内 getChatSubmission 仍能凭草稿 token 命中 meta 并把
 * `lookup_service_rejected` 归并回原幂等键；返回释放函数（查回归并/会话
 * 切换/unmount/新逻辑操作时调用）。
 */
export function retainAutoReadingLookup(meta: AutoReadingMeta): () => void {
  const lookupKey = lookupRegistryKey(meta)
  lookupRetainedMeta.set(lookupKey, meta)
  return () => {
    if (lookupRetainedMeta.get(lookupKey) === meta) {
      lookupRetainedMeta.delete(lookupKey)
    }
  }
}

// ── A3：结果记录与订阅 ──

export type AutoReadingOutcomeKind =
  | 'clarification_required'
  | 'unresolved'
  | 'preflight_rejected'
  | 'lookup_service_rejected'

/** 一次自动阅读提交的结果（状态体/诊断/lookup 服务拒长归并）。 */
export interface AutoReadingOutcome {
  readonly kind: AutoReadingOutcomeKind
  readonly httpStatus: number | null
  readonly code: string | null
  readonly reason: string | null
  readonly preflight: PreflightDiagnostic | null
  readonly missing: readonly ReadingPlanMissing[]
  readonly clarification: ClarificationRequiredStatus | null
  readonly unresolved: UnresolvedStatus | null
  readonly retryable: boolean | null
  readonly requestId: string | null
  readonly draftToken: string | null
  readonly idempotencyKey: string | null
}

/** 记录主题：提交幂等键，或查回三元组（meta 已清理时仍可记录）。 */
export type AutoReadingOutcomeSubject =
  | { readonly idempotencyKey: string }
  | { readonly lookup: AutoReadingLookupInput }

const outcomes = new Map<string, AutoReadingOutcome>()
const outcomeListeners = new Set<() => void>()
let outcomeVersion = 0

const notifyOutcomes = (): void => {
  outcomeVersion += 1
  for (const listener of [...outcomeListeners]) {
    try {
      listener()
    } catch {
      // 单个订阅者异常不影响其它订阅者
    }
  }
}

/** 归并：后到的非空字段覆盖；`missing` 为空时保留旧值；`kind` 取最新。 */
function mergeOutcome(
  previous: AutoReadingOutcome | undefined,
  next: AutoReadingOutcome,
): AutoReadingOutcome {
  if (previous === undefined) return next
  return {
    kind: next.kind,
    httpStatus: next.httpStatus ?? previous.httpStatus,
    code: next.code ?? previous.code,
    reason: next.reason ?? previous.reason,
    preflight: next.preflight ?? previous.preflight,
    missing: next.missing.length > 0 ? next.missing : previous.missing,
    clarification: next.clarification ?? previous.clarification,
    unresolved: next.unresolved ?? previous.unresolved,
    retryable: next.retryable ?? previous.retryable,
    requestId: next.requestId ?? previous.requestId,
    draftToken: next.draftToken ?? previous.draftToken,
    idempotencyKey: next.idempotencyKey ?? previous.idempotencyKey,
  }
}

const resolveOutcomeKey = (
  subject: AutoReadingOutcomeSubject,
): { readonly key: string; readonly idempotencyKey: string | null } => {
  if ('idempotencyKey' in subject) {
    return { key: subject.idempotencyKey, idempotencyKey: subject.idempotencyKey }
  }
  const meta = getAutoReadingMetaForLookup(subject.lookup)
  if (meta !== null) {
    return { key: meta.idempotencyKey, idempotencyKey: meta.idempotencyKey }
  }
  // meta 已清理：仍记录并触发版本变化（调用方按幂等键读不到，不会误用）。
  return {
    key: `lookup:${lookupRegistryKey(subject.lookup)}`,
    idempotencyKey: null,
  }
}

/**
 * 记录一次结果（200 状态体 / 422·503 诊断 / lookup 服务拒长）。
 *
 * 同一提交多次记录按非空字段归并；每次记录都推进版本并通知订阅者。
 */
export function recordAutoReadingOutcome(
  subject: AutoReadingOutcomeSubject,
  outcome: AutoReadingOutcome,
): void {
  const { key, idempotencyKey } = resolveOutcomeKey(subject)
  const normalized: AutoReadingOutcome = {
    ...outcome,
    idempotencyKey: outcome.idempotencyKey ?? idempotencyKey,
  }
  outcomes.set(key, mergeOutcome(outcomes.get(key), normalized))
  notifyOutcomes()
}

/** 读取指定提交的最新结果（无则 null）。 */
export function readAutoReadingOutcome(idempotencyKey: string): AutoReadingOutcome | null {
  return outcomes.get(idempotencyKey) ?? null
}

/** 清除指定提交的结果；存在时推进版本并通知订阅者。 */
export function clearAutoReadingOutcome(idempotencyKey: string): void {
  if (!outcomes.delete(idempotencyKey)) return
  notifyOutcomes()
}

/** 订阅结果变化（返回取消函数）。 */
export function subscribeAutoReadingOutcomes(listener: () => void): () => void {
  outcomeListeners.add(listener)
  return () => {
    outcomeListeners.delete(listener)
  }
}

/** 当前结果版本（每次记录/清除递增；供 hook 依赖/强制重读）。 */
export function getAutoReadingOutcomeVersion(): number {
  return outcomeVersion
}

// ── A4：资料成本视图 store ──

/** 预检得到的资料成本视图（按会话隔离；切会话/关闭弹窗时清空）。 */
export interface SourceCostView {
  readonly sessionId: string
  readonly status: PreflightStatus | null
  readonly unit: string | null
  readonly bySource: Readonly<Record<string, number | null>>
  readonly missing: readonly ReadingPlanMissing[]
  readonly reduceBy: number | null
}

let sourceCostView: SourceCostView | null = null
const sourceCostListeners = new Set<() => void>()

const notifySourceCost = (): void => {
  for (const listener of [...sourceCostListeners]) {
    try {
      listener()
    } catch {
      // 单个订阅者异常不影响其它订阅者
    }
  }
}

/** 设置资料成本视图（传 null 清空）。 */
export function setSourceCostView(view: SourceCostView | null): void {
  sourceCostView = view
  notifySourceCost()
}

/** 读取当前资料成本视图（无则 null）。 */
export function getSourceCostView(): SourceCostView | null {
  return sourceCostView
}

/** React hook：订阅资料成本视图变化。 */
export function useSourceCostView(): SourceCostView | null {
  return useSyncExternalStore(
    (listener) => {
      sourceCostListeners.add(listener)
      return () => {
        sourceCostListeners.delete(listener)
      }
    },
    getSourceCostView,
    getSourceCostView,
  )
}
