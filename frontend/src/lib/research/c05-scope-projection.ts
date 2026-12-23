/**
 * Issue #601 PR5（D-01/D-14）：`resolved_scope` 投影消费——**存在才消费，
 * 严格校验**；缺失显示"服务端未返回范围详情"，畸形按不可用处理并记录
 * `c05_scope_projection_invalid`；不展示半真数据。
 *
 * 校验对应 fixtures `resolved_scope` schema（v8 §2.1）：
 * - `contains_document_body === false`；
 * - `resolved_source_refs` 为 `{document_id: string, document_version: string}[]`；
 * - `warnings` 成员形状合法（`{code, message, documents?}`）；
 * - `contract_version === 'c05-v1'`。
 */

export interface C05DocumentRef {
  document_id: string
  document_version: string
}

export interface C05ScopeWarning {
  code: string
  message: string
  /** `{document_id, used_version, skipped_version}`；`used_version` 可为空串（不虚构被回退版本） */
  documents?: Array<{ document_id: string; used_version: string; skipped_version: string }>
}

export interface C05ResolvedScope {
  mode: C05ScopeMode
  contract_version: 'c05-v1'
  resolved_source_refs: C05DocumentRef[]
  note_ids: string[]
  single_source_id: string | null
  missing_source_ids: string[]
  includes_exact_versions: boolean
  contains_document_body: false
  warnings: C05ScopeWarning[]
}

export type C05ProjectionResult =
  | { kind: 'present'; scope: C05ResolvedScope }
  /** 响应未携带投影（fresh/202 主路径现状，D-01）——不是错误，不猜测 */
  | { kind: 'absent' }
  /** 携带但校验失败——按不可用处理并记录 */
  | { kind: 'invalid'; reason: string }

import type { C05ScopeMode } from './c05-contract'
import type { ResearchScopeSnapshot } from './scope'
import { isResearchContextLevel, type ResearchContextLevel } from './types'

function isStringRecordArray(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value)
    && value.every(item => typeof item === 'object' && item !== null && !Array.isArray(item))
}

export function parseResolvedScope(value: unknown): C05ProjectionResult {
  if (value === undefined) return { kind: 'absent' }
  if (value === null) return { kind: 'absent' }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  const raw = value as Record<string, unknown>
  if (raw.contract_version !== 'c05-v1') {
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  if (raw.contains_document_body !== false) {
    // 契约硬约束：范围对象不含正文（ADR §3.4）
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  const mode = raw.mode
  if (mode !== 'all' && mode !== 'selected' && mode !== 'single') {
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  if (!isStringRecordArray(raw.resolved_source_refs)) {
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  const refs: C05DocumentRef[] = []
  for (const item of raw.resolved_source_refs as Array<Record<string, unknown>>) {
    if (typeof item.document_id !== 'string' || typeof item.document_version !== 'string') {
      return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
    }
    refs.push({ document_id: item.document_id, document_version: item.document_version })
  }
  if (!isStringRecordArray(raw.warnings ?? [])) {
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  const warnings: C05ScopeWarning[] = []
  for (const item of (raw.warnings ?? []) as Array<Record<string, unknown>>) {
    if (typeof item.code !== 'string' || typeof item.message !== 'string') {
      return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
    }
    let documents: C05ScopeWarning['documents'] = undefined
    if (item.documents !== undefined) {
      if (!isStringRecordArray(item.documents)) {
        return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
      }
      // 评审 MEDIUM-9：成员字段必须**校验**而不是 `String(...)` 强转——
      // `documents:[{}]` 强转后变成 used_version='' 的"被排除文档"，把畸形
      // 投影当成有效数据展示（本模块的契约是"严格校验，畸形按不可用"）。
      const mapped: NonNullable<C05ScopeWarning['documents']> = []
      for (const doc of item.documents as Array<Record<string, unknown>>) {
        if (typeof doc.document_id !== 'string') {
          return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
        }
        // `used_version` 允许空串（= 无可读版本，不虚构被回退版本）；
        // `skipped_version` 缺失时按空串处理（历史载荷），但存在且非字符串即畸形
        if (doc.used_version !== undefined && typeof doc.used_version !== 'string') {
          return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
        }
        if (doc.skipped_version !== undefined && typeof doc.skipped_version !== 'string') {
          return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
        }
        mapped.push({
          document_id: doc.document_id,
          used_version: typeof doc.used_version === 'string' ? doc.used_version : '',
          skipped_version: typeof doc.skipped_version === 'string' ? doc.skipped_version : '',
        })
      }
      documents = mapped
    }
    warnings.push({ code: item.code, message: item.message, documents })
  }
  const noteIds = Array.isArray(raw.note_ids)
    ? (raw.note_ids as unknown[]).filter((v): v is string => typeof v === 'string')
    : []
  const single = typeof raw.single_source_id === 'string' ? raw.single_source_id : null
  const missing = Array.isArray(raw.missing_source_ids)
    ? (raw.missing_source_ids as unknown[]).filter((v): v is string => typeof v === 'string')
    : []
  return {
    kind: 'present',
    scope: {
      mode,
      contract_version: 'c05-v1',
      resolved_source_refs: refs,
      note_ids: noteIds,
      single_source_id: single,
      missing_source_ids: missing,
      includes_exact_versions: raw.includes_exact_versions === true,
      contains_document_body: false,
      warnings,
    },
  }
}

/** 从 200/202 JSON 响应体提取投影（`scope_contract_version` + `resolved_scope`） */
export function extractScopeProjection(body: unknown): C05ProjectionResult {
  if (body === null || typeof body !== 'object') return { kind: 'absent' }
  const raw = body as Record<string, unknown>
  if (raw.scope_contract_version === undefined && raw.resolved_scope === undefined) {
    return { kind: 'absent' }
  }
  if (raw.scope_contract_version !== 'c05-v1') {
    return { kind: 'invalid', reason: 'c05_scope_projection_invalid' }
  }
  return parseResolvedScope(raw.resolved_scope)
}

/**
 * #1731：`message_scopes` 单条投影——同一 assistant 消息冻结的范围快照与
 * Chat 上下文档位。`contextLevel` 只在原值是已知字面量时保留，其余为 null
 * （渲染层显示 Unknown，绝不由 mode 推导）。
 */
export interface ResearchMessageScopeProjection {
  readonly scopeSnapshot: ResearchScopeSnapshot
  readonly contextLevel: ResearchContextLevel | null
}

/**
 * #1731：`resolved_scope`（C05 wire）→ 前端冻结范围快照。
 *
 * 与 RDLens lookup `scope_snapshot` 及 Fork `parseSubmissionScopeSnapshot`/
 * `readRowScopeSnapshot` 的互斥契约同形：
 * - `selected`：`sourceIds` 取 `resolved_source_refs[].document_id`，
 *   `singleSourceId` 恒为 null；
 * - `all`/`single`：`sourceIds` 恒为空（C05 的 refs 是服务端解析结果，
 *   不冒充用户显式选择）；
 * - `singleSourceId` 仅在 `single` 时透传，其余 mode 为 null。
 *
 * `mode` 原样保留：lookup 契约对 `selected`/`single` 分别返回同名 mode，
 * 不把 `single` 合并成 `selected`。
 */
export function resolvedScopeToSnapshot(scope: C05ResolvedScope): ResearchScopeSnapshot {
  return {
    mode: scope.mode,
    sourceIds:
      scope.mode === 'selected'
        ? scope.resolved_source_refs.map((ref) => ref.document_id)
        : [],
    noteIds: [...scope.note_ids],
    singleSourceId: scope.mode === 'single' ? scope.single_source_id : null,
  }
}

/**
 * #1731：解析详情响应顶层的 `message_scopes`（`Record<message_id, entry>`）。
 *
 * - 缺失/非对象 → 空映射（旧后端兼容，不猜测）；
 * - 单条 entry 必须对象、外层 `scope_contract_version === 'c05-v1'`，且
 *   `resolved_scope` 通过 `parseResolvedScope` 为 `present`；任一不满足 →
 *   省略该条（不展示半真数据）；
 * - `context_level` 缺失/null/未知字面量 → null（不推导）。
 */
export function parseMessageScopes(
  value: unknown,
): ReadonlyMap<string, ResearchMessageScopeProjection> {
  const result = new Map<string, ResearchMessageScopeProjection>()
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [messageId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (messageId.length === 0) continue
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    if (record.scope_contract_version !== 'c05-v1') continue
    const parsed = parseResolvedScope(record.resolved_scope)
    if (parsed.kind !== 'present') continue
    const rawLevel = record.context_level
    const contextLevel = isResearchContextLevel(rawLevel) ? rawLevel : null
    result.set(messageId, {
      scopeSnapshot: resolvedScopeToSnapshot(parsed.scope),
      contextLevel,
    })
  }
  return result
}
