/**
 * 研究会话 wire 契约解析与投影（RDLens #602 第三批 PR-1）。
 *
 * 规范来源：
 * - `dev_docs/设计方案/Research/issue602_batch3/01_DESIGN.md` §3.1、§4.2、§4.6、§9.1
 * - `02_INTERFACE_FREEZE.md` §2–§4、§8
 * - 第一批冻结契约 `Issue602_第一批_契约与测试场景_v1_20261020.json` revision=6
 *
 * 本模块只做**纯函数**校验/规整/投影，不发请求、不读存储、不持有状态。
 * wire 类型原则上放在本文件（PR-1 决策 R1）；#1106 PR-B 的 purpose 读投影
 * 类型/配对解析放在 `types.ts`，由本文件复用。
 *
 * 解析失败一律返回稳定客户端码 `invalid_response`（02 §7），调用方只能
 * 显示“响应无法识别/暂时不可用”，不得猜测缺失字段或回退旧 `/chat`。
 */

import {
  isResearchContextLevel,
  parseWorkPurposePair,
  type WorkPurposeReadProjection,
} from './types'
import type { ResearchNoteContextRefWire } from './types'
import type { ResearchContextLevel } from './types'
import type { ResearchScopeSnapshot } from './scope'
import { parseContextExecution, type ContextExecution } from './execution-state'
import { parseLookupAutoReadingDetail, type LookupAutoReadingDetail } from './chat-preflight'

/** 新协议请求头（02 §2）。 */
export const SESSION_CONTRACT_HEADER = 'X-Research-Session-Contract' as const

/** 新协议版本常量（02 §2；`capabilities.sessions.contract` 必须等于该值）。 */
export const SESSION_CONTRACT_VERSION = 'research-session-v1' as const

// RDLens #1500 P10：长笔记上下文交接（协商头 + 投影契约）。
/** 协商头名（服务端 `note_context.py` NOTE_CONTEXT_HEADER 逐字冻结）。 */
export const NOTE_CONTEXT_HEADER = 'X-Research-Note-Context' as const

/** 协商头值 / 投影内契约标识（同一字面量 `note-context-v1`）。 */
export const NOTE_CONTEXT_CONTRACT_VERSION = 'note-context-v1' as const

// RDLens #1502 P6：对话执行事实协商（可选 `context_execution` 投影）。
/**
 * 协商头名。服务端读到该头且值匹配时才在响应里附加 `context_execution`；
 * 值复用 `execution-state.CONTEXT_EXECUTION_CONTRACT`，本文件不重复字面量。
 */
export const CONTEXT_EXECUTION_HEADER = 'X-Research-Context-Execution' as const

/** handoff ref 形状：`nch_` + 64 位小写十六进制。 */
export const NOTE_CONTEXT_REF_PATTERN = /^nch_[0-9a-f]{64}$/

/** 会话身份域（第一批 `session_ref.domain`）。 */
export const SESSION_DOMAIN = 'research' as const

/** 详情消息分页半径（DESIGN §4.6）；投影只覆盖当前页内消息。 */
export const DETAIL_MESSAGE_MAX = 100 as const

/** 列表单页上限（第一批 `list_response.items.maxItems`）。 */
export const SESSION_LIST_MAX_ITEMS = 100 as const

export type ResearchSessionKind = 'global' | 'source'

/** 会话四元身份（+ 项目）；不得以 `sessionId` 单独作缓存/Map 键。 */
export interface ResearchSessionRef {
  readonly domain: typeof SESSION_DOMAIN
  readonly kind: ResearchSessionKind
  readonly projectId: string
  readonly sessionId: string
  readonly sourceId: string | null
}

/**
 * 会话级可见性（DESIGN §4.6 / 02 §4）。
 * `restricted` 只允许固定占位，不得展示派生标题与正文。
 */
export type ResearchSessionVisibility = 'visible' | 'restricted' | 'legacy_context_unverifiable'

export type ResearchAcceptanceState = 'not_observed' | 'accepted' | 'terminal' | 'outcome_unknown'

export type ResearchGenerationState =
  | 'accepted'
  | 'running'
  | 'job_queued'
  | 'completed'
  | 'failed'
  | 'outcome_unknown'

/** 能力协商结果；`degraded=true` 表示字段缺失/契约不符/形状非法（§3.3 只读）。 */
export interface ResearchSessionCapabilities {
  readonly contract: string | null
  readonly editorReady: boolean
  readonly submissionReady: {
    readonly global: boolean
    readonly source: boolean
  }
  readonly degraded: boolean
  readonly reason: 'missing' | 'contract_unsupported' | 'invalid_shape' | null
}

// ---------------------------------------------------------------------------
// RDLens #1500 P10：note context 投影（wire → camelCase，纯只读）
// ---------------------------------------------------------------------------

/** 用户可选的综合范围（服务端只接受这两个值）。 */
export type NoteContextSynthesisScope = 'relevant' | 'all_selected'

/** #144：估算调用次数所用窗口来源（wire 可选字段，缺省视为未提供）。 */
export type NoteContextCallsWindow = 'engine_measured' | 'model_declared'

/** 交接兑换状态（服务端唯一真源）。 */
export type NoteContextRedemptionState = 'offered' | 'redeemed' | 'expired' | 'unavailable'

/** 冻结模型身份（兑换时 `model_id` 必须逐字复用该值）。 */
export interface NoteContextModelProjection {
  readonly modelId: string
  readonly providerId: string | null
  readonly executionRevision: number | null
  readonly providerExecutionRevision: number | null
  readonly contextLevel: string | null
  readonly workPurpose: { readonly level: string | null; readonly source: string | null } | null
}

/** 冻结输入统计（服务端在交接时点冻结）。 */
export interface NoteContextFrozenProjection {
  readonly notes: number
  readonly documents: number
  readonly noteChars: number
  readonly documentChars: number
  readonly frozenInputTokens: number
  readonly modelInputCap: number
  readonly zeroSend: boolean
}

/** 兑换状态投影。 */
export interface NoteContextRedemptionProjection {
  readonly state: NoteContextRedemptionState
  readonly synthesisScope: NoteContextSynthesisScope | null
  readonly generationId: string | null
  readonly jobId: string | null
  readonly retryable: boolean
}

/** 完整交接投影（C1–C4 收敛后的唯一形状）。 */
export interface ResearchNoteContextProjection {
  readonly contract: typeof NOTE_CONTEXT_CONTRACT_VERSION
  readonly ref: string
  readonly expiresAt: string
  /** 派生：Date.parse 成功则毫秒时间戳，否则 null（仅用于倒计时，不参与校验）。 */
  readonly expiresAtMs: number | null
  readonly executionEpoch: number
  readonly synthesisScopes: readonly NoteContextSynthesisScope[]
  readonly model: NoteContextModelProjection
  readonly frozen: NoteContextFrozenProjection
  readonly redemption: NoteContextRedemptionProjection
  /**
   * #144：可选量级估算。旧宿主/202/lookup 投影不带 → null/false，
   * 卡片据此保持零变化。
   */
  readonly estimatedNoteTokens: number | null
  readonly estimatedCalls: number | null
  readonly estimatedCallsWindow: NoteContextCallsWindow | null
  /** soft 档：选择全部所选提交前需本地二次确认。 */
  readonly requiresConfirmation: boolean
}

/** 客户端稳定错误码（02 §7 中属于客户端侧的两个）。 */
export const CLIENT_ERROR_CODES = {
  invalidResponse: 'invalid_response',
  positionUnavailable: 'position_unavailable',
} as const

/** 解析失败的稳定形状。 */
export interface ResearchSessionParseError {
  readonly code: typeof CLIENT_ERROR_CODES.invalidResponse
  readonly message: string
  readonly field: string | null
}

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ResearchSessionParseError }

export type JsonObject = Record<string, unknown>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ok<T>(value: T): ParseResult<T> {
  return { ok: true, value }
}

function invalid<T = never>(field: string, message: string): ParseResult<T> {
  return { ok: false, error: { code: CLIENT_ERROR_CODES.invalidResponse, message, field } }
}

/**
 * 拒绝 schema `additionalProperties:false` 对象上的未知键。
 * 返回 false 表示通过（便于把错误带 field 统一抛给调用方）。
 */
function hasOnlyKeys(value: JsonObject, allowed: readonly string[]): boolean {
  const allow = new Set(allowed)
  return Object.keys(value).every((key) => allow.has(key))
}

/** 字符串长度上限校验（第一批 schema 大量使用 1..256）。 */
function isNonEmptyString(value: unknown, maxLength = 256): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const HASH_PATTERN = /^[a-f0-9]{64}$/
const CURSOR_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/
const SUBMISSION_KEY_PATTERN = /^s1_[a-f0-9]{64}$/
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function isToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value)
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value)
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
}

function isViewerUserId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 9_007_199_254_740_991
}

function isDateTime(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function isCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2048 && CURSOR_PATTERN.test(value)
}

function isStringArrayUnique(value: unknown, maxItems: number): value is string[] {
  if (!Array.isArray(value) || value.length > maxItems) return false
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isNonEmptyString(entry, 256)) return false
    if (seen.has(entry)) return false
    seen.add(entry)
  }
  return true
}

/**
 * 构造 `sessionKey`（DESIGN §3.1 / 02 §4）：
 * `research.v1|<project>|<kind>|<source-or-empty>|<session>`，各段 `encodeURIComponent`，
 * 空 source 保留显式空段（不能省略分隔符）。
 */
export function sessionKey(ref: ResearchSessionRef): string {
  return [
    'research.v1',
    encodeURIComponent(ref.projectId),
    ref.kind,
    ref.sourceId === null ? '' : encodeURIComponent(ref.sourceId),
    encodeURIComponent(ref.sessionId),
  ].join('|')
}

/** 身份相等比较（四元 + domain）。 */
export function sessionRefEquals(
  left: ResearchSessionRef | null | undefined,
  right: ResearchSessionRef | null | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.domain === right.domain &&
    left.kind === right.kind &&
    left.projectId === right.projectId &&
    left.sessionId === right.sessionId &&
    left.sourceId === right.sourceId
  )
}

/** 解析 `session_ref`；kind=global 要求 sourceId=null，kind=source 要求非空。 */
export function parseSessionRef(value: unknown, field = 'session_ref'): ParseResult<ResearchSessionRef> {
  if (!isRecord(value)) return invalid(field, 'session_ref must be an object')
  if (!hasOnlyKeys(value, ['domain', 'kind', 'project_id', 'session_id', 'source_id'])) {
    return invalid(field, 'session_ref has unexpected fields')
  }
  if (value.domain !== SESSION_DOMAIN) return invalid(`${field}.domain`, 'domain must be research')
  if (value.kind !== 'global' && value.kind !== 'source') {
    return invalid(`${field}.kind`, 'kind must be global or source')
  }
  const projectId = value.project_id
  if (!isNonEmptyString(projectId, 256)) return invalid(`${field}.project_id`, 'project_id must be 1..256 characters')
  const sessionId = value.session_id
  if (typeof sessionId !== 'string' || !RESOURCE_ID_PATTERN.test(sessionId)) {
    return invalid(`${field}.session_id`, 'session_id must match ^[A-Za-z0-9_-]{1,128}$')
  }
  const rawSource = value.source_id
  if (rawSource !== null && !isNonEmptyString(rawSource, 256)) {
    return invalid(`${field}.source_id`, 'source_id must be null or 1..256 characters')
  }
  if (value.kind === 'global' && rawSource !== null) {
    return invalid(`${field}.source_id`, 'global sessions require source_id=null')
  }
  if (value.kind === 'source' && (rawSource === null || rawSource.length === 0)) {
    return invalid(`${field}.source_id`, 'source sessions require a non-empty source_id')
  }
  return ok({
    domain: SESSION_DOMAIN,
    kind: value.kind,
    projectId,
    sessionId,
    sourceId: value.kind === 'source' ? (rawSource as string) : null,
  })
}

/** 失败闭合的能力投影（字段缺失/形状非法时只读，绝不猜能力）。 */
export function degradedCapabilities(
  reason: 'missing' | 'contract_unsupported' | 'invalid_shape',
  contract: string | null = null,
): ResearchSessionCapabilities {
  return {
    contract,
    editorReady: false,
    submissionReady: { global: false, source: false },
    degraded: true,
    reason,
  }
}

/**
 * 解析 `capabilities`（DESIGN §3.3）：
 * - contract 不符 → 保留阅读，编辑/发送禁用；
 * - 形状缺失/非法 → 同上（fail-closed），不抛错；
 * - 合法 → editorReady / submissionReady 逐 kind 透传。
 */
export function parseCapabilities(value: unknown, field = 'capabilities'): ResearchSessionCapabilities {
  if (value === undefined || value === null) return degradedCapabilities('missing')
  if (!isRecord(value)) return degradedCapabilities('invalid_shape')
  const sessions = value.sessions
  if (!isRecord(sessions)) return degradedCapabilities('missing')
  const contract = typeof sessions.contract === 'string' ? sessions.contract : null
  const contractSupported = contract === SESSION_CONTRACT_VERSION
  const rawEditorReady = sessions.editor_ready
  const rawSubmission = sessions.submission_ready
  const submissionShapeValid =
    isRecord(rawSubmission) &&
    typeof rawSubmission.global === 'boolean' &&
    typeof rawSubmission.source === 'boolean'
  if (typeof rawEditorReady !== 'boolean' || !submissionShapeValid) {
    return degradedCapabilities(contract === null ? 'missing' : 'invalid_shape', contract)
  }
  if (!contractSupported) {
    return degradedCapabilities('contract_unsupported', contract)
  }
  return {
    contract,
    editorReady: rawEditorReady,
    submissionReady: {
      global: (rawSubmission as JsonObject).global as boolean,
      source: (rawSubmission as JsonObject).source as boolean,
    },
    degraded: false,
    reason: null,
  }
}

/** 编辑状态 `base_scope` 投影（wire 规整为 camelCase 内部形状）。 */
export interface WireEditorBaseScope {
  readonly mode: 'all' | 'selected'
  readonly sourceIds: readonly string[]
  readonly singleSourceId: null
}

export interface WireChatAnchor {
  readonly messageId: string
  readonly offsetPx: number
  readonly followTail: boolean
}

export interface WireReaderAnchor {
  readonly sourceId: string
  readonly documentId: string
  readonly documentVersion: string
  readonly format: 'normalized_markdown'
  readonly chunkId: string | null
  readonly chunkOrdinal: number
  readonly contentHash: string
  readonly pageIdx: number | null
  readonly offsetPx: number
}

/** 编辑状态投影；`kind` 冗余保存以便调用方复查来源约束。 */
export interface WireEditorState {
  readonly kind: ResearchSessionKind
  readonly schemaVersion: 1
  readonly baseScope: WireEditorBaseScope | null
  readonly singleSourceId: string | null
  readonly noteIds: readonly string[]
  readonly draft: {
    readonly text: string
    readonly token: string
  }
  readonly chatAnchor: WireChatAnchor | null
  readonly readerAnchor: WireReaderAnchor | null
}

function parseInt32(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  if (value < -2_147_483_647 || value > 2_147_483_647) return null
  return value
}

function parseBaseScope(value: unknown, field: string): ParseResult<WireEditorBaseScope> {
  if (!isRecord(value)) return invalid(field, 'base_scope must be an object')
  if (!hasOnlyKeys(value, ['mode', 'source_ids', 'single_source_id'])) {
    return invalid(field, 'base_scope has unexpected fields')
  }
  if (value.mode !== 'all' && value.mode !== 'selected') {
    return invalid(`${field}.mode`, 'mode must be all or selected')
  }
  if (value.single_source_id !== null) {
    return invalid(`${field}.single_source_id`, 'base_scope.single_source_id must be null')
  }
  const sourceIds = value.source_ids
  if (!Array.isArray(sourceIds) || sourceIds.length > 1000) {
    return invalid(`${field}.source_ids`, 'source_ids must be an array of at most 1000 entries')
  }
  const seen = new Set<string>()
  for (const entry of sourceIds) {
    if (!isNonEmptyString(entry, 256)) return invalid(`${field}.source_ids`, 'source_ids entries must be 1..256 characters')
    if (seen.has(entry)) return invalid(`${field}.source_ids`, 'source_ids must be unique')
    seen.add(entry)
  }
  if (value.mode === 'all' && sourceIds.length > 0) {
    return invalid(`${field}.source_ids`, 'mode=all requires an empty source_ids')
  }
  return ok({ mode: value.mode, sourceIds, singleSourceId: null })
}

function parseChatAnchor(value: unknown, field: string): ParseResult<WireChatAnchor | null> {
  if (value === null) return ok(null)
  if (!isRecord(value)) return invalid(field, 'chat_anchor must be an object or null')
  if (!hasOnlyKeys(value, ['message_id', 'offset_px', 'follow_tail'])) {
    return invalid(field, 'chat_anchor has unexpected fields')
  }
  if (!isNonEmptyString(value.message_id, 256)) return invalid(`${field}.message_id`, 'message_id must be 1..256 characters')
  const offset = parseInt32(value.offset_px)
  if (offset === null) return invalid(`${field}.offset_px`, 'offset_px must be a 32-bit integer')
  if (typeof value.follow_tail !== 'boolean') return invalid(`${field}.follow_tail`, 'follow_tail must be a boolean')
  return ok({ messageId: value.message_id, offsetPx: offset, followTail: value.follow_tail })
}

function parseReaderAnchor(value: unknown, field: string): ParseResult<WireReaderAnchor | null> {
  if (value === null) return ok(null)
  if (!isRecord(value)) return invalid(field, 'reader_anchor must be an object or null')
  const keys = [
    'source_id',
    'document_id',
    'document_version',
    'format',
    'chunk_id',
    'chunk_ordinal',
    'content_hash',
    'page_idx',
    'offset_px',
  ] as const
  if (!hasOnlyKeys(value, keys)) return invalid(field, 'reader_anchor has unexpected fields')
  const sourceId = value.source_id
  const documentId = value.document_id
  const documentVersion = value.document_version
  const contentHash = value.content_hash
  if (!isNonEmptyString(sourceId, 256)) {
    return invalid(`${field}.source_id`, 'source_id must be 1..256 characters')
  }
  if (!isNonEmptyString(documentId, 256)) {
    return invalid(`${field}.document_id`, 'document_id must be 1..256 characters')
  }
  if (!isNonEmptyString(documentVersion, 256)) {
    return invalid(`${field}.document_version`, 'document_version must be 1..256 characters')
  }
  if (!isNonEmptyString(contentHash, 256)) {
    return invalid(`${field}.content_hash`, 'content_hash must be 1..256 characters')
  }
  if (value.format !== 'normalized_markdown') {
    return invalid(`${field}.format`, 'format must be normalized_markdown')
  }
  const rawChunkId = value.chunk_id
  if (rawChunkId !== null && !isNonEmptyString(rawChunkId, 256)) {
    return invalid(`${field}.chunk_id`, 'chunk_id must be null or 1..256 characters')
  }
  const chunkId: string | null = isNonEmptyString(rawChunkId, 256) ? rawChunkId : null
  const chunkOrdinal = value.chunk_ordinal
  if (typeof chunkOrdinal !== 'number' || !Number.isInteger(chunkOrdinal) || chunkOrdinal < 0 || chunkOrdinal > 2_147_483_647) {
    return invalid(`${field}.chunk_ordinal`, 'chunk_ordinal must be a non-negative 32-bit integer')
  }
  const rawPageIdx = value.page_idx
  const pageIdx: number | null =
    typeof rawPageIdx === 'number' && Number.isInteger(rawPageIdx) && rawPageIdx >= 0 ? rawPageIdx : null
  if (rawPageIdx !== null && pageIdx === null) {
    return invalid(`${field}.page_idx`, 'page_idx must be null or a non-negative integer')
  }
  const offsetPx = parseInt32(value.offset_px)
  if (offsetPx === null) return invalid(`${field}.offset_px`, 'offset_px must be a 32-bit integer')
  return ok({
    sourceId,
    documentId,
    documentVersion,
    format: 'normalized_markdown',
    chunkId,
    chunkOrdinal,
    contentHash,
    pageIdx,
    offsetPx,
  })
}

/**
 * 解析 `editor_state`（第一批 `$defs`）；按 kind 施加 global/source 约束：
 * - global：`base_scope` 必须是对象；
 * - source：`base_scope`、`single_source_id` 必须为 null 且 `note_ids` 为空。
 */
export function parseEditorState(
  value: unknown,
  kind: ResearchSessionKind,
  field = 'editor_state',
): ParseResult<WireEditorState> {
  if (!isRecord(value)) return invalid(field, 'editor_state must be an object')
  const keys = [
    'schema_version',
    'base_scope',
    'single_source_id',
    'note_ids',
    'draft',
    'chat_anchor',
    'reader_anchor',
  ] as const
  if (!hasOnlyKeys(value, keys)) return invalid(field, 'editor_state has unexpected fields')
  if (value.schema_version !== 1) return invalid(`${field}.schema_version`, 'schema_version must be 1')
  const baseScope: ParseResult<WireEditorBaseScope | null> =
    value.base_scope === null ? ok(null) : parseBaseScope(value.base_scope, `${field}.base_scope`)
  if (!baseScope.ok) return baseScope
  if (value.single_source_id !== null && !isNonEmptyString(value.single_source_id, 256)) {
    return invalid(`${field}.single_source_id`, 'single_source_id must be null or 1..256 characters')
  }
  if (!Array.isArray(value.note_ids) || value.note_ids.length > 1000) {
    return invalid(`${field}.note_ids`, 'note_ids must be an array of at most 1000 entries')
  }
  const noteIds = value.note_ids
  const seenNotes = new Set<string>()
  for (const entry of noteIds) {
    if (!isNonEmptyString(entry, 256)) return invalid(`${field}.note_ids`, 'note_ids entries must be 1..256 characters')
    if (seenNotes.has(entry)) return invalid(`${field}.note_ids`, 'note_ids must be unique')
    seenNotes.add(entry)
  }
  const draft = value.draft
  if (!isRecord(draft)) return invalid(`${field}.draft`, 'draft must be an object')
  if (!hasOnlyKeys(draft, ['text', 'token'])) return invalid(`${field}.draft`, 'draft has unexpected fields')
  if (typeof draft.text !== 'string') return invalid(`${field}.draft.text`, 'draft.text must be a string')
  if (!isToken(draft.token)) return invalid(`${field}.draft.token`, 'draft.token must match ^[A-Za-z0-9_-]{1,128}$')
  const chatAnchor = parseChatAnchor(value.chat_anchor, `${field}.chat_anchor`)
  if (!chatAnchor.ok) return chatAnchor
  const readerAnchor = parseReaderAnchor(value.reader_anchor, `${field}.reader_anchor`)
  if (!readerAnchor.ok) return readerAnchor
  if (kind === 'global') {
    if (baseScope.value === null) return invalid(`${field}.base_scope`, 'global editor_state requires base_scope')
  } else {
    if (baseScope.value !== null) return invalid(`${field}.base_scope`, 'source editor_state requires base_scope=null')
    if (value.single_source_id !== null) {
      return invalid(`${field}.single_source_id`, 'source editor_state requires single_source_id=null')
    }
    if (noteIds.length > 0) return invalid(`${field}.note_ids`, 'source editor_state requires empty note_ids')
  }
  return ok({
    kind,
    schemaVersion: 1,
    baseScope: baseScope.value,
    singleSourceId: value.single_source_id as string | null,
    noteIds,
    draft: { text: draft.text, token: draft.token },
    chatAnchor: chatAnchor.value,
    readerAnchor: readerAnchor.value,
  })
}

/** 列表条目投影（`session_summary` 或降级 `legacy_session`）。 */
export interface ResearchSessionSummaryProjection {
  readonly ref: ResearchSessionRef
  readonly title: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly visibility: ResearchSessionVisibility | null
  readonly hasDraft: boolean | null
  /** true 表示来自无 `session_ref` 的旧 DTO（第三批实际不可达的降级路径）。 */
  readonly legacy: boolean
  readonly visibilityDegraded: boolean
}

function parseVisibility(value: unknown): ResearchSessionVisibility | null {
  if (value === 'visible' || value === 'restricted' || value === 'legacy_context_unverifiable') return value
  return null
}

function parseSummaryItem(
  value: unknown,
  field: string,
): ParseResult<ResearchSessionSummaryProjection> {
  if (!isRecord(value)) return invalid(field, 'session summary must be an object')
  const hasRef = value.session_ref !== undefined
  if (!hasRef) {
    // 降级路径：旧列表 DTO（`legacy_session`，additionalProperties:true）。
    // 第三批恒带契约头，实际不可达；只在字段确实缺失时投影为“未知”。
    if (!isToken(value.session_id)) return invalid(`${field}.session_id`, 'legacy session_id must match ^[A-Za-z0-9_-]{1,128}$')
    if (value.title !== null && typeof value.title !== 'string') {
      return invalid(`${field}.title`, 'legacy title must be a string or null')
    }
    if (typeof value.title === 'string' && value.title.length > 80) {
      return invalid(`${field}.title`, 'legacy title must be at most 80 characters')
    }
    if (!isDateTime(value.created_at)) return invalid(`${field}.created_at`, 'created_at must be a date-time string')
    if (!isDateTime(value.updated_at)) return invalid(`${field}.updated_at`, 'updated_at must be a date-time string')
    const visibility = parseVisibility(value.record_visibility)
    return ok({
      ref: {
        domain: SESSION_DOMAIN,
        kind: 'global',
        projectId: '',
        sessionId: value.session_id as string,
        sourceId: null,
      },
      title: (value.title as string | null) ?? null,
      createdAt: value.created_at,
      updatedAt: value.updated_at,
      visibility,
      hasDraft: null,
      legacy: true,
      visibilityDegraded: visibility === null,
    })
  }
  const summaryKeys = [
    'session_ref',
    'title',
    'created_at',
    'updated_at',
    'record_visibility',
    'has_draft',
  ] as const
  if (!hasOnlyKeys(value, summaryKeys)) return invalid(field, 'session summary has unexpected fields')
  const ref = parseSessionRef(value.session_ref, `${field}.session_ref`)
  if (!ref.ok) return ref
  if (value.title !== null && typeof value.title !== 'string') {
    return invalid(`${field}.title`, 'title must be a string or null')
  }
  if (typeof value.title === 'string' && value.title.length > 80) {
    return invalid(`${field}.title`, 'title must be at most 80 characters')
  }
  if (!isDateTime(value.created_at)) return invalid(`${field}.created_at`, 'created_at must be a date-time string')
  if (!isDateTime(value.updated_at)) return invalid(`${field}.updated_at`, 'updated_at must be a date-time string')
  const visibility = parseVisibility(value.record_visibility)
  // `record_visibility` 在 session_summary 中是必填；**缺失**视为降级（未知，仅
  // 覆盖无契约头旧 DTO），但出现无法识别的值属于形状非法，必须拒绝——
  // 不得把非法值静默当成“未知/占位”（DESIGN §4.2/§4.6）。
  if (value.record_visibility !== undefined && visibility === null) {
    return invalid(`${field}.record_visibility`, 'record_visibility is not a known value')
  }
  const visibilityDegraded = value.record_visibility === undefined
  if (value.has_draft !== null && typeof value.has_draft !== 'boolean') {
    return invalid(`${field}.has_draft`, 'has_draft must be a boolean or null')
  }
  return ok({
    ref: ref.value,
    title: (value.title as string | null) ?? null,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
    visibility,
    hasDraft: (value.has_draft as boolean | null) ?? null,
    legacy: false,
    visibilityDegraded,
  })
}

/** `list_response` 投影。 */
export interface ResearchSessionListProjection {
  readonly items: readonly ResearchSessionSummaryProjection[]
  readonly nextCursor: string | null
  readonly viewerUserId: number
  readonly capabilities: ResearchSessionCapabilities
}

/** 解析 `GET /chat/sessions` 响应（02 §3：list_query → list_response）。 */
export function parseListResponse(value: unknown): ParseResult<ResearchSessionListProjection> {
  if (!isRecord(value)) return invalid('', 'list response must be an object')
  const keys = ['items', 'next_cursor', 'viewer_user_id', 'capabilities'] as const
  if (!hasOnlyKeys(value, keys)) return invalid('', 'list response has unexpected fields')
  const items = value.items
  if (!Array.isArray(items) || items.length > SESSION_LIST_MAX_ITEMS) {
    return invalid('items', 'items must be an array of at most 100 entries')
  }
  if (value.next_cursor !== null && !isCursor(value.next_cursor)) {
    return invalid('next_cursor', 'next_cursor must be null or a valid cursor')
  }
  if (!isViewerUserId(value.viewer_user_id)) {
    return invalid('viewer_user_id', 'viewer_user_id must be a positive safe integer')
  }
  const parsedItems: ResearchSessionSummaryProjection[] = []
  for (const [index, item] of items.entries()) {
    const parsed = parseSummaryItem(item, `items[${index}]`)
    if (!parsed.ok) return parsed
    parsedItems.push(parsed.value)
  }
  return ok({
    items: parsedItems,
    nextCursor: value.next_cursor as string | null,
    viewerUserId: value.viewer_user_id,
    capabilities: parseCapabilities(value.capabilities),
  })
}

/** `editor_response` 投影（详情与编辑状态同一响应形状）。 */
export interface ResearchEditorResponseProjection {
  readonly ref: ResearchSessionRef
  readonly editorRevision: number
  readonly editorState: WireEditorState | null
  readonly stateWarnings: readonly string[]
  readonly editorIntentHash: string | null
  readonly viewerUserId: number
  readonly capabilities: ResearchSessionCapabilities
}

const EDITOR_RESPONSE_KEYS = [
  'session_ref',
  'editor_revision',
  'editor_state',
  'state_warnings',
  'editor_intent_hash',
  'viewer_user_id',
  'capabilities',
] as const

function parseStateWarnings(value: unknown): ParseResult<readonly string[]> {
  if (!Array.isArray(value)) return invalid('state_warnings', 'state_warnings must be an array')
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isNonEmptyString(entry, 256)) return invalid('state_warnings', 'state_warnings entries must be 1..256 characters')
    if (seen.has(entry)) return invalid('state_warnings', 'state_warnings must be unique')
    seen.add(entry)
  }
  return ok(value)
}

/**
 * 解析 `editor_response`（GET/PUT editor-state）。
 *
 * 硬约束（第一批 allOf）：
 * - `editor_state=null` ⇔ `editor_intent_hash=null` 且 warnings 含 `editor_state_unreadable`；
 * - 非 null ⇔ hash 为 64 位小写十六进制且 warnings 不含该值。
 */
export function parseEditorResponse(value: unknown): ParseResult<ResearchEditorResponseProjection> {
  if (!isRecord(value)) return invalid('', 'editor response must be an object')
  if (!hasOnlyKeys(value, EDITOR_RESPONSE_KEYS)) {
    return invalid('', 'editor response has unexpected fields')
  }
  const ref = parseSessionRef(value.session_ref)
  if (!ref.ok) return ref
  if (!isRevision(value.editor_revision)) {
    return invalid('editor_revision', 'editor_revision must be an integer in 0..2147483647')
  }
  const warnings = parseStateWarnings(value.state_warnings)
  if (!warnings.ok) return warnings
  const rawState = value.editor_state
  let editorState: WireEditorState | null = null
  if (rawState !== null) {
    const parsed = parseEditorState(rawState, ref.value.kind)
    if (!parsed.ok) return parsed
    editorState = parsed.value
  }
  const hashValue = value.editor_intent_hash
  const warningsList = warnings.value
  const hasUnreadableWarning = warningsList.includes('editor_state_unreadable')
  if (editorState === null) {
    if (hashValue !== null) return invalid('editor_intent_hash', 'editor_intent_hash must be null when editor_state is null')
    if (!hasUnreadableWarning) {
      return invalid('state_warnings', 'editor_state_unreadable warning is required when editor_state is null')
    }
  } else {
    if (!isHash(hashValue)) return invalid('editor_intent_hash', 'editor_intent_hash must be 64 lowercase hex characters')
    if (hasUnreadableWarning) {
      return invalid('state_warnings', 'editor_state_unreadable cannot accompany a readable editor_state')
    }
  }
  if (!isViewerUserId(value.viewer_user_id)) {
    return invalid('viewer_user_id', 'viewer_user_id must be a positive safe integer')
  }
  return ok({
    ref: ref.value,
    editorRevision: value.editor_revision,
    editorState,
    stateWarnings: warningsList,
    editorIntentHash: editorState === null ? null : (hashValue as string),
    viewerUserId: value.viewer_user_id,
    capabilities: parseCapabilities(value.capabilities),
  })
}

/** `save_response` 投影。 */
export interface ResearchSaveResponseProjection {
  readonly ref: ResearchSessionRef
  readonly editorRevision: number
  readonly editorState: WireEditorState | null
  readonly mutationId: string
  readonly savedAt: string
  readonly editorIntentHash: string
}

/** 解析 `PUT .../editor-state` 响应（save_request → save_response）。 */
export function parseSaveResponse(value: unknown): ParseResult<ResearchSaveResponseProjection> {
  if (!isRecord(value)) return invalid('', 'save response must be an object')
  const keys = ['session_ref', 'editor_revision', 'editor_state', 'mutation_id', 'saved_at', 'editor_intent_hash'] as const
  if (!hasOnlyKeys(value, keys)) return invalid('', 'save response has unexpected fields')
  const ref = parseSessionRef(value.session_ref)
  if (!ref.ok) return ref
  if (!isRevision(value.editor_revision)) {
    return invalid('editor_revision', 'editor_revision must be an integer in 0..2147483647')
  }
  let editorState: WireEditorState | null = null
  if (value.editor_state !== null) {
    const parsed = parseEditorState(value.editor_state, ref.value.kind)
    if (!parsed.ok) return parsed
    editorState = parsed.value
  }
  if (!isToken(value.mutation_id)) {
    return invalid('mutation_id', 'mutation_id must match ^[A-Za-z0-9_-]{1,128}$')
  }
  if (!isDateTime(value.saved_at)) return invalid('saved_at', 'saved_at must be a date-time string')
  if (!isHash(value.editor_intent_hash)) {
    return invalid('editor_intent_hash', 'editor_intent_hash must be 64 lowercase hex characters')
  }
  return ok({
    ref: ref.value,
    editorRevision: value.editor_revision,
    editorState,
    mutationId: value.mutation_id,
    savedAt: value.saved_at,
    editorIntentHash: value.editor_intent_hash,
  })
}

/** `context_report` v2 的 `budget` 投影（#1731 R14；v1 报告为 null）。 */
export interface ResearchContextBudgetProjection {
  readonly budgetVersion: string
  readonly effectiveWindowTokens: number
  readonly declaredMaxCompletionTokens: number
  readonly interactiveInputCap: number
  readonly outputTargetTokens: number
  readonly effectiveOutputTokens: number
  readonly requiredInputEstimate: number
  readonly frozenHistoryTokens: number
  readonly evidenceBudget: number
  readonly effectiveInputCapStaticReference: number | null
}

/** `context_report` v2 的 `usage` 投影（#1731 R14；v1 报告为 null）。 */
export interface ResearchContextUsageProjection {
  readonly observedModelCalls: number
  readonly measuredInputTokens: number | null
  readonly measuredOutputTokens: number | null
  readonly estimated: boolean
}

/** `context_report` v2 的 `verified_route` 投影（#1731 R14；v1 报告为 null）。 */
export interface ResearchVerifiedRouteProjection {
  readonly routeId: string
  readonly configRevision: string
  readonly configFingerprint: string
  readonly verifiedWindowTokens: number
  readonly boundModelRevision: string
  readonly boundProviderRevision: string
  readonly tokenizerProfile: string
  readonly estimateRule: string
  readonly verifiedAt: string
  readonly evidenceRef: string
}

/** `context_report` 投影（PR-1 只校验/透传，渲染归 PR-5b；#1731 R14 扩 v2）。 */
export interface ResearchContextReportProjection {
  readonly version: 1 | 2
  readonly status: 'complete' | 'trimmed' | 'blocked' | 'unknown'
  readonly history: {
    readonly availableTurns: number | null
    readonly includedTurns: number | null
    readonly omittedTurns: number | null
  }
  readonly evidence: {
    readonly includedChunks: number | null
    readonly omittedChunks: number | null
  }
  readonly inputBudget: number | null
  readonly serializedInputTokens: number | null
  readonly estimatorVersion: string | null
  readonly reasonCodes: readonly string[]
  readonly requiredContextMissing: boolean
  readonly measurementScope: 'final_reasoning_call' | 'unknown'
  /** v2 键；v1 报告恒为 null（绝不伪造）。 */
  readonly budget: ResearchContextBudgetProjection | null
  readonly usage: ResearchContextUsageProjection | null
  readonly verifiedRoute: ResearchVerifiedRouteProjection | null
}

function parseCount(value: unknown, field: string): ParseResult<number | null> {
  if (value === null) return ok(null)
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    return invalid(field, 'count must be null or a non-negative 32-bit integer')
  }
  return ok(value)
}

function parseRequiredInt(
  value: unknown,
  field: string,
  min = 0,
): ParseResult<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 2_147_483_647) {
    return invalid(field, `must be an integer in [${min}, 2147483647]`)
  }
  return ok(value)
}

function parseContextBudget(value: unknown): ParseResult<ResearchContextBudgetProjection> {
  if (!isRecord(value)) return invalid('context_report.budget', 'budget must be an object')
  if (
    !hasOnlyKeys(value, [
      'budget_version',
      'effective_window_tokens',
      'declared_max_completion_tokens',
      'interactive_input_cap',
      'output_target_tokens',
      'effective_output_tokens',
      'required_input_estimate',
      'frozen_history_tokens',
      'evidence_budget',
      'effective_input_cap_static_reference',
    ])
  ) {
    return invalid('context_report.budget', 'budget has unexpected fields')
  }
  if (!isNonEmptyString(value.budget_version, 256)) {
    return invalid('context_report.budget.budget_version', 'budget_version must be 1..256 characters')
  }
  const effectiveWindowTokens = parseRequiredInt(
    value.effective_window_tokens,
    'context_report.budget.effective_window_tokens',
    1,
  )
  if (!effectiveWindowTokens.ok) return effectiveWindowTokens
  const declaredMaxCompletionTokens = parseRequiredInt(
    value.declared_max_completion_tokens,
    'context_report.budget.declared_max_completion_tokens',
  )
  if (!declaredMaxCompletionTokens.ok) return declaredMaxCompletionTokens
  const interactiveInputCap = parseRequiredInt(
    value.interactive_input_cap,
    'context_report.budget.interactive_input_cap',
  )
  if (!interactiveInputCap.ok) return interactiveInputCap
  const outputTargetTokens = parseRequiredInt(
    value.output_target_tokens,
    'context_report.budget.output_target_tokens',
  )
  if (!outputTargetTokens.ok) return outputTargetTokens
  const effectiveOutputTokens = parseRequiredInt(
    value.effective_output_tokens,
    'context_report.budget.effective_output_tokens',
  )
  if (!effectiveOutputTokens.ok) return effectiveOutputTokens
  const requiredInputEstimate = parseRequiredInt(
    value.required_input_estimate,
    'context_report.budget.required_input_estimate',
  )
  if (!requiredInputEstimate.ok) return requiredInputEstimate
  const frozenHistoryTokens = parseRequiredInt(
    value.frozen_history_tokens,
    'context_report.budget.frozen_history_tokens',
  )
  if (!frozenHistoryTokens.ok) return frozenHistoryTokens
  const evidenceBudget = parseRequiredInt(value.evidence_budget, 'context_report.budget.evidence_budget')
  if (!evidenceBudget.ok) return evidenceBudget
  const staticReference = parseCount(
    value.effective_input_cap_static_reference,
    'context_report.budget.effective_input_cap_static_reference',
  )
  if (!staticReference.ok) return staticReference
  return ok({
    budgetVersion: value.budget_version,
    effectiveWindowTokens: effectiveWindowTokens.value,
    declaredMaxCompletionTokens: declaredMaxCompletionTokens.value,
    interactiveInputCap: interactiveInputCap.value,
    outputTargetTokens: outputTargetTokens.value,
    effectiveOutputTokens: effectiveOutputTokens.value,
    requiredInputEstimate: requiredInputEstimate.value,
    frozenHistoryTokens: frozenHistoryTokens.value,
    evidenceBudget: evidenceBudget.value,
    effectiveInputCapStaticReference: staticReference.value,
  })
}

function parseContextUsage(value: unknown): ParseResult<ResearchContextUsageProjection> {
  if (!isRecord(value)) return invalid('context_report.usage', 'usage must be an object')
  if (
    !hasOnlyKeys(value, [
      'observed_model_calls',
      'measured_input_tokens',
      'measured_output_tokens',
      'estimated',
    ])
  ) {
    return invalid('context_report.usage', 'usage has unexpected fields')
  }
  const observedModelCalls = parseRequiredInt(
    value.observed_model_calls,
    'context_report.usage.observed_model_calls',
  )
  if (!observedModelCalls.ok) return observedModelCalls
  const measuredInput = parseCount(
    value.measured_input_tokens,
    'context_report.usage.measured_input_tokens',
  )
  if (!measuredInput.ok) return measuredInput
  const measuredOutput = parseCount(
    value.measured_output_tokens,
    'context_report.usage.measured_output_tokens',
  )
  if (!measuredOutput.ok) return measuredOutput
  if (typeof value.estimated !== 'boolean') {
    return invalid('context_report.usage.estimated', 'estimated must be a boolean')
  }
  return ok({
    observedModelCalls: observedModelCalls.value,
    measuredInputTokens: measuredInput.value,
    measuredOutputTokens: measuredOutput.value,
    estimated: value.estimated,
  })
}

function parseVerifiedRoute(value: unknown): ParseResult<ResearchVerifiedRouteProjection | null> {
  if (value === null) return ok(null)
  if (!isRecord(value)) {
    return invalid('context_report.verified_route', 'verified_route must be null or an object')
  }
  if (
    !hasOnlyKeys(value, [
      'route_id',
      'config_revision',
      'config_fingerprint',
      'verified_window_tokens',
      'bound_model_revision',
      'bound_provider_revision',
      'tokenizer_profile',
      'estimate_rule',
      'verified_at',
      'evidence_ref',
    ])
  ) {
    return invalid('context_report.verified_route', 'verified_route has unexpected fields')
  }
  if (!isNonEmptyString(value.route_id, 256)) {
    return invalid('context_report.verified_route.route_id', 'route_id must be 1..256 characters')
  }
  if (!isNonEmptyString(value.config_revision, 256)) {
    return invalid(
      'context_report.verified_route.config_revision',
      'config_revision must be 1..256 characters',
    )
  }
  if (!isNonEmptyString(value.bound_model_revision, 256)) {
    return invalid(
      'context_report.verified_route.bound_model_revision',
      'bound_model_revision must be 1..256 characters',
    )
  }
  if (!isNonEmptyString(value.bound_provider_revision, 256)) {
    return invalid(
      'context_report.verified_route.bound_provider_revision',
      'bound_provider_revision must be 1..256 characters',
    )
  }
  if (!isNonEmptyString(value.tokenizer_profile, 256)) {
    return invalid(
      'context_report.verified_route.tokenizer_profile',
      'tokenizer_profile must be 1..256 characters',
    )
  }
  if (!isNonEmptyString(value.estimate_rule, 256)) {
    return invalid(
      'context_report.verified_route.estimate_rule',
      'estimate_rule must be 1..256 characters',
    )
  }
  if (!isNonEmptyString(value.evidence_ref, 256)) {
    return invalid(
      'context_report.verified_route.evidence_ref',
      'evidence_ref must be 1..256 characters',
    )
  }
  if (!isHash(value.config_fingerprint)) {
    return invalid(
      'context_report.verified_route.config_fingerprint',
      'config_fingerprint must be 64 lowercase hex characters',
    )
  }
  if (!isDateTime(value.verified_at)) {
    return invalid('context_report.verified_route.verified_at', 'verified_at must be a date-time string')
  }
  const verifiedWindowTokens = parseRequiredInt(
    value.verified_window_tokens,
    'context_report.verified_route.verified_window_tokens',
    1,
  )
  if (!verifiedWindowTokens.ok) return verifiedWindowTokens
  return ok({
    routeId: value.route_id,
    configRevision: value.config_revision,
    configFingerprint: value.config_fingerprint,
    verifiedWindowTokens: verifiedWindowTokens.value,
    boundModelRevision: value.bound_model_revision,
    boundProviderRevision: value.bound_provider_revision,
    tokenizerProfile: value.tokenizer_profile,
    estimateRule: value.estimate_rule,
    verifiedAt: value.verified_at,
    evidenceRef: value.evidence_ref,
  })
}

function parseContextReport(value: unknown): ParseResult<ResearchContextReportProjection> {
  if (!isRecord(value)) return invalid('context_report', 'context_report must be an object')
  const keysV1 = [
    'version',
    'status',
    'history',
    'evidence',
    'input_budget',
    'serialized_input_tokens',
    'estimator_version',
    'reason_codes',
    'required_context_missing',
    'measurement_scope',
  ] as const
  const keysV2 = [...keysV1, 'budget', 'usage', 'verified_route'] as const
  if (value.version === 1) {
    if (!hasOnlyKeys(value, keysV1)) {
      return invalid('context_report', 'context_report has unexpected fields')
    }
  } else if (value.version === 2) {
    if (!hasOnlyKeys(value, keysV2)) {
      return invalid('context_report', 'context_report has unexpected fields')
    }
  } else {
    return invalid('context_report.version', 'version must be 1 or 2')
  }
  if (!['complete', 'trimmed', 'blocked', 'unknown'].includes(value.status as string)) {
    return invalid('context_report.status', 'status must be complete|trimmed|blocked|unknown')
  }
  const history = value.history
  if (!isRecord(history) || !hasOnlyKeys(history, ['available_turns', 'included_turns', 'omitted_turns'])) {
    return invalid('context_report.history', 'history must be an object with three counters')
  }
  const availableTurns = parseCount(history.available_turns, 'context_report.history.available_turns')
  if (!availableTurns.ok) return availableTurns
  const includedTurns = parseCount(history.included_turns, 'context_report.history.included_turns')
  if (!includedTurns.ok) return includedTurns
  const omittedTurns = parseCount(history.omitted_turns, 'context_report.history.omitted_turns')
  if (!omittedTurns.ok) return omittedTurns
  const evidence = value.evidence
  if (!isRecord(evidence) || !hasOnlyKeys(evidence, ['included_chunks', 'omitted_chunks'])) {
    return invalid('context_report.evidence', 'evidence must be an object with two counters')
  }
  const includedChunks = parseCount(evidence.included_chunks, 'context_report.evidence.included_chunks')
  if (!includedChunks.ok) return includedChunks
  const omittedChunks = parseCount(evidence.omitted_chunks, 'context_report.evidence.omitted_chunks')
  if (!omittedChunks.ok) return omittedChunks
  const inputBudget = parseCount(value.input_budget, 'context_report.input_budget')
  if (!inputBudget.ok) return inputBudget
  const serializedInputTokens = parseCount(
    value.serialized_input_tokens,
    'context_report.serialized_input_tokens',
  )
  if (!serializedInputTokens.ok) return serializedInputTokens
  if (value.estimator_version !== null && !isNonEmptyString(value.estimator_version, 256)) {
    return invalid('context_report.estimator_version', 'estimator_version must be null or 1..256 characters')
  }
  if (!isStringArrayUnique(value.reason_codes, 1000)) {
    return invalid('context_report.reason_codes', 'reason_codes must be unique codes')
  }
  if (typeof value.required_context_missing !== 'boolean') {
    return invalid('context_report.required_context_missing', 'required_context_missing must be a boolean')
  }
  if (value.measurement_scope !== 'final_reasoning_call' && value.measurement_scope !== 'unknown') {
    return invalid('context_report.measurement_scope', 'measurement_scope must be final_reasoning_call|unknown')
  }
  let budget: ResearchContextBudgetProjection | null = null
  let usage: ResearchContextUsageProjection | null = null
  let verifiedRoute: ResearchVerifiedRouteProjection | null = null
  if (value.version === 2) {
    const parsedBudget = parseContextBudget(value.budget)
    if (!parsedBudget.ok) return parsedBudget
    budget = parsedBudget.value
    const parsedUsage = parseContextUsage(value.usage)
    if (!parsedUsage.ok) return parsedUsage
    usage = parsedUsage.value
    const parsedRoute = parseVerifiedRoute(value.verified_route)
    if (!parsedRoute.ok) return parsedRoute
    verifiedRoute = parsedRoute.value
  }
  return ok({
    version: value.version,
    status: value.status as ResearchContextReportProjection['status'],
    history: {
      availableTurns: availableTurns.value,
      includedTurns: includedTurns.value,
      omittedTurns: omittedTurns.value,
    },
    evidence: {
      includedChunks: includedChunks.value,
      omittedChunks: omittedChunks.value,
    },
    inputBudget: inputBudget.value,
    serializedInputTokens: serializedInputTokens.value,
    estimatorVersion: (value.estimator_version as string | null) ?? null,
    reasonCodes: value.reason_codes,
    requiredContextMissing: value.required_context_missing,
    measurementScope: value.measurement_scope,
    budget,
    usage,
    verifiedRoute,
  })
}

/** `submission_response` 投影（含状态矩阵校验）。 */
export interface ResearchSubmissionResponseProjection {
  readonly ref: ResearchSessionRef
  readonly draftToken: string
  readonly idempotencyKey: string
  readonly acceptanceState: ResearchAcceptanceState
  readonly generationId: string | null
  readonly generationState: ResearchGenerationState | null
  readonly acceptedEditorRevision: number | null
  readonly editorIntentHash: string | null
  readonly submittedDraftText: string | null
  readonly contextReport: ResearchContextReportProjection | null
  /** 仅当 `note_context_ref` 合法时存在；缺省 = 不出现，不是 null。 */
  readonly noteContext?: ResearchNoteContextProjection
  /**
   * #1502 P6：执行事实（`context-execution-v1`）。缺失/畸形为 null（渲染层
   * 显示「未知（未记录）」）；出现但非对象时整份响应 invalid（四个
   * acceptance_state 同一判定），对象内部畸形仍按 leg 全 unknown 宽松解析。
   */
  readonly contextExecution: ContextExecution | null
  /**
   * #1731 HIGH-1：服务端持久化的提交冻结事实（加性可选）。缺失/畸形 →
   * null（沿用本地 marker 冻结值）；有效时以服务端为准。
   */
  readonly contextLevel: ResearchContextLevel | null
  readonly scopeSnapshot: ResearchScopeSnapshot | null
}

/**
 * #1731 HIGH-1：查回响应中的冻结档位/范围（加性可选；缺失/畸形按 null，
 * 不反噬旧响应语义）。范围形状与 wire `source_scope` + `note_ids` 对齐。
 */
function parseSubmissionContextLevel(value: unknown): ResearchContextLevel | null {
  return isResearchContextLevel(value) ? value : null
}

function parseSubmissionScopeSnapshot(value: unknown): ResearchScopeSnapshot | null {
  if (!isRecord(value)) return null
  const mode = value.mode
  if (mode !== 'all' && mode !== 'selected' && mode !== 'single') return null
  const rawSourceIds = value.source_ids
  if (!Array.isArray(rawSourceIds)) return null
  if (rawSourceIds.some((id) => !isNonEmptyString(id, 256))) return null
  const sourceIds = rawSourceIds as string[]
  const rawNoteIds = value.note_ids
  let noteIds: string[] = []
  if (rawNoteIds !== undefined && rawNoteIds !== null) {
    if (!Array.isArray(rawNoteIds)) return null
    if (rawNoteIds.some((id) => !isNonEmptyString(id, 256))) return null
    noteIds = rawNoteIds as string[]
  }
  const rawSingle = value.single_source_id
  const singleSourceId =
    rawSingle === undefined || rawSingle === null
      ? null
      : isNonEmptyString(rawSingle, 256)
        ? rawSingle
        : null
  if (rawSingle !== undefined && rawSingle !== null && singleSourceId === null) return null
  if (mode === 'all' && (sourceIds.length !== 0 || singleSourceId !== null)) return null
  if (mode === 'single' && (sourceIds.length !== 0 || singleSourceId === null)) return null
  if (mode === 'selected' && singleSourceId !== null) return null
  return {
    mode,
    sourceIds,
    noteIds,
    singleSourceId: mode === 'single' ? singleSourceId : null,
  }
}

/**
 * #1502 P6：`context_execution` 槽位的统一判定（四个 acceptance_state 共用）。
 *
 * - 缺失（undefined/null）→ `null`：未记录，不是协议冲突；
 * - 出现且能解析成对象 → 投影；
 * - 出现但不是对象（字符串/数组/布尔…）→ **整体 invalid**：不把畸形协商
 *   投影静默降级成「未记录」（第四轮审查把该判定从 not_observed 推广到
 *   accepted/terminal/outcome_unknown，避免同一响应形状按状态给出不同结论）。
 */
function parseContextExecutionSlot(
  value: unknown,
): ParseResult<ContextExecution | null> {
  const execution = parseContextExecution(value)
  if (value !== null && value !== undefined && execution === null) {
    return invalid('context_execution', 'context_execution must be an object when present')
  }
  return ok(execution)
}

/**
 * #1768 PR6：查回响应可选 `detail` 的解析入口（供 api.ts 复用）。
 * 纯转发 `parseLookupAutoReadingDetail` 的行为：`detail` 必须是对象且 `code` 非空，
 * 否则返回 null（fail-closed，不伪造容量诊断）；`detail.preflight` 字段畸形时降级为
 * null，但仍保留 code/reason。
 */
export function parseSubmissionAutoReadingDetail(
  value: unknown,
): LookupAutoReadingDetail | null {
  return parseLookupAutoReadingDetail(value)
}

/** 解析 `GET .../submissions/{draft_token}`（submission_response）。 */
export function parseSubmissionResponse(value: unknown): ParseResult<ResearchSubmissionResponseProjection> {
  if (!isRecord(value)) return invalid('', 'submission response must be an object')
  const keys = [
    'session_ref',
    'draft_token',
    'idempotency_key',
    'acceptance_state',
    'generation_id',
    'generation_state',
    'accepted_editor_revision',
    'editor_intent_hash',
    'submitted_draft_text',
    'context_report',
    'note_context_ref',
    'context_execution',
    // 后端查回响应可带 context-execution 加性投影的装配/分块披露；
    // 查回解析只消费既有 10 键，不得因这些可选扩展键拒收。
    'chunk_assembly',
    'context_assembly',
    // #1731 HIGH-1：服务端可恢复的冻结提交事实（加性可选）。
    'context_level',
    'scope_snapshot',
    // #1768 PR6：自动阅读拒绝/失败诊断（加性可选；detail 对象/code 严格校验，
    // preflight 字段非法则丢弃为 null，保留 code/reason，不伪造容量判定）。
    'detail',
  ] as const
  if (!hasOnlyKeys(value, keys)) return invalid('', 'submission response has unexpected fields')
  if (value.detail !== undefined && value.detail !== null) {
    if (parseLookupAutoReadingDetail(value.detail) === null) {
      return invalid('detail', 'detail must be an object with a non-empty code when present')
    }
  }
  const ref = parseSessionRef(value.session_ref)
  if (!ref.ok) return ref
  if (!isToken(value.draft_token)) {
    return invalid('draft_token', 'draft_token must match ^[A-Za-z0-9_-]{1,128}$')
  }
  if (typeof value.idempotency_key !== 'string' || !SUBMISSION_KEY_PATTERN.test(value.idempotency_key)) {
    return invalid('idempotency_key', 'idempotency_key must match ^s1_[a-f0-9]{64}$')
  }
  const acceptance = value.acceptance_state
  if (acceptance !== 'not_observed' && acceptance !== 'accepted' && acceptance !== 'terminal' && acceptance !== 'outcome_unknown') {
    return invalid('acceptance_state', 'acceptance_state is not a known value')
  }
  const rawGenerationState = value.generation_state
  const allowedStates: Record<ResearchAcceptanceState, readonly (string | null)[]> = {
    not_observed: [null],
    accepted: ['accepted', 'running', 'job_queued'],
    terminal: ['completed', 'failed'],
    outcome_unknown: ['outcome_unknown'],
  }
  if (!allowedStates[acceptance].includes(rawGenerationState as string | null)) {
    return invalid('generation_state', `generation_state is not consistent with acceptance_state=${acceptance}`)
  }
  if (acceptance === 'not_observed') {
    // #1502 P6：`context_execution` 不是 not_observed 的派生字段——受理前被
    // 阻止/replay 的响应同样可能携带执行事实。它与 context_report 的严格
    // 派生矩阵不同：缺失视为未记录（null），出现时必须是对象（统一判定见
    // `parseContextExecutionSlot`）。
    const contextExecution = parseContextExecutionSlot(value.context_execution)
    if (!contextExecution.ok) return contextExecution
    const contextLevel = parseSubmissionContextLevel(value.context_level)
    const scopeSnapshot = parseSubmissionScopeSnapshot(value.scope_snapshot)
    const nullish = [
      value.generation_id,
      value.generation_state,
      value.accepted_editor_revision,
      value.editor_intent_hash,
      value.submitted_draft_text,
      value.context_report,
    ]
    if (nullish.some((entry) => entry !== null)) {
      return invalid('acceptance_state', 'not_observed requires all derived fields to be null')
    }
    return ok({
      ref: ref.value,
      draftToken: value.draft_token,
      idempotencyKey: value.idempotency_key,
      acceptanceState: 'not_observed',
      generationId: null,
      generationState: null,
      acceptedEditorRevision: null,
      editorIntentHash: null,
      submittedDraftText: null,
      contextReport: null,
      contextExecution: contextExecution.value,
      contextLevel,
      scopeSnapshot,
    })
  }
  if (!isNonEmptyString(value.generation_id, 256)) {
    return invalid('generation_id', 'generation_id must be 1..256 characters')
  }
  if (!isRevision(value.accepted_editor_revision)) {
    return invalid('accepted_editor_revision', 'accepted_editor_revision must be an integer in 0..2147483647')
  }
  if (!isHash(value.editor_intent_hash)) {
    return invalid('editor_intent_hash', 'editor_intent_hash must be 64 lowercase hex characters')
  }
  if (typeof value.submitted_draft_text !== 'string') {
    return invalid('submitted_draft_text', 'submitted_draft_text must be a string')
  }
  let contextReport: ResearchContextReportProjection | null = null
  if (value.context_report !== null) {
    const parsed = parseContextReport(value.context_report)
    if (!parsed.ok) return parsed
    contextReport = parsed.value
  }
  // C3：仅在主 DTO 通过全部既有校验后宽松附加投影；畸形 ref 整组丢弃，
  // 绝不让新扩展字段反噬旧响应语义（R10）。
  const noteContext = parseNoteContextRef(value.note_context_ref)
  // #1502 P6：执行事实槽位；缺失 = 未记录，非对象 = 整体 invalid（与
  // not_observed 同一判定；此前这里静默降级成 null，同一响应形状按状态
  // 给出不同结论）。
  const contextExecution = parseContextExecutionSlot(value.context_execution)
  if (!contextExecution.ok) return contextExecution
  const contextLevel = parseSubmissionContextLevel(value.context_level)
  const scopeSnapshot = parseSubmissionScopeSnapshot(value.scope_snapshot)
  return ok({
    ref: ref.value,
    draftToken: value.draft_token,
    idempotencyKey: value.idempotency_key,
    acceptanceState: acceptance,
    generationId: value.generation_id,
    generationState: rawGenerationState as ResearchGenerationState,
    acceptedEditorRevision: value.accepted_editor_revision,
    editorIntentHash: value.editor_intent_hash,
    submittedDraftText: value.submitted_draft_text,
    contextReport,
    contextExecution: contextExecution.value,
    contextLevel,
    scopeSnapshot,
    ...(noteContext !== null ? { noteContext } : {}),
  })
}

/** 服务端稳定错误码集合（02 §7）。 */
export const SESSION_SERVER_ERROR_CODES = [
  'chat_owner_required',
  'history_egress_not_authorized',
  'session_not_found',
  'editor_revision_conflict',
  'editor_mutation_conflict',
  'editor_revision_exhausted',
  'editor_state_unreadable',
  'session_context_changed',
  'session_busy',
  'submission_intent_conflict',
  'stream_identity_mismatch',
  'acceptance_outcome_unknown',
  'editor_state_too_large',
  'editor_state_invalid',
  'session_contract_unsupported',
  'context_limit_exceeded',
  'scope_header_payload_mismatch',
  'scope_requires_specific_source',
  'c05_contract_not_enabled',
  'session_store_unavailable',
  'input_snapshot_unavailable',
  'c05_entry_not_ready',
  // Issue #1013（D1-E-2）：选段载荷 / 往返位置 / 撤权读面稳定码（计划 §2.5）。
  'd1e_contract_not_enabled',
  'd1e_submission_required',
  'selection_invalid',
  'selection_position_unavailable',
  'selection_version_unavailable',
  'selection_source_unavailable',
  'selection_source_restricted',
  'source_access_restricted',
  'source_ref_mismatch',
  'admission_unavailable',
  'admission_capacity',
  'internal',
  'project_deleted',
  'epoch_mismatch',
  'job_cancelled',
  // RDLens #1500 P10：长笔记上下文交接（服务端 note_context.py 稳定码）。
  'note_context_contract_unsupported',
  'note_context_unavailable',
  'note_context_expired',
  'note_context_model_mismatch',
  'note_context_scope_conflict',
  'note_context_note_changed',
  'note_context_request_invalid',
] as const

export type SessionServerErrorCode = (typeof SESSION_SERVER_ERROR_CODES)[number]

const SERVER_ERROR_CODE_SET = new Set<string>(SESSION_SERVER_ERROR_CODES)

/** 客户端可处理的认证/权限类错误码；`401` 没有专用 code（按状态判定）。 */
export const SESSION_AUTH_ERROR_CODES = {
  ownerRequired: 'chat_owner_required',
  historyEgressNotAuthorized: 'history_egress_not_authorized',
} as const

/** 会话错误投影。 */
export interface ResearchSessionErrorProjection {
  readonly status: number
  /** 服务端稳定码；未知/缺失时回退 `unknown_error`（401 回退 `unauthenticated`）。 */
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly requestId: string | null
  readonly currentRevision: number | null
  readonly ref: ResearchSessionRef | null
  readonly recognized: boolean
  /** 仅当 `detail.note_context_ref` 合法时存在；缺省 = 不出现，不是 null。 */
  readonly noteContext?: ResearchNoteContextProjection
}

/** 解析错误响应体（02 §8 `parseSessionError`），只做稳定码投影，不渲染文案。 */
export function parseSessionError(status: number, body: unknown): ResearchSessionErrorProjection {
  const fallbackCode = status === 401 ? 'unauthenticated' : 'unknown_error'
  const retryableFallback = status >= 500
  if (!isRecord(body) || !isRecord(body.detail)) {
    return {
      status,
      code: fallbackCode,
      message: '',
      retryable: retryableFallback,
      requestId: null,
      currentRevision: null,
      ref: null,
      recognized: false,
    }
  }
  const detail = body.detail
  const code = typeof detail.code === 'string' && detail.code.length > 0 && detail.code.length <= 256
    ? detail.code
    : fallbackCode
  const message = typeof detail.message === 'string' ? detail.message : ''
  const retryable = typeof detail.retryable === 'boolean' ? detail.retryable : retryableFallback
  const requestId =
    typeof detail.request_id === 'string' && detail.request_id.length > 0 && detail.request_id.length <= 256
      ? detail.request_id
      : null
  const currentRevision = typeof detail.current_revision === 'number' && Number.isInteger(detail.current_revision)
    ? detail.current_revision
    : null
  let ref: ResearchSessionRef | null = null
  if (detail.session_ref !== undefined) {
    const parsed = parseSessionRef(detail.session_ref, 'detail.session_ref')
    if (parsed.ok) ref = parsed.value
  }
  const noteContext = parseNoteContextRef(detail.note_context_ref)
  return {
    status,
    code,
    message,
    retryable,
    requestId,
    currentRevision,
    ref,
    recognized: SERVER_ERROR_CODE_SET.has(code),
    ...(noteContext !== null ? { noteContext } : {}),
  }
}

// ---------------------------------------------------------------------------
// RDLens #1500 P10：note context 交接解析
// 宽松（C1/C2/C3：宿主响应已合法，扩展字段畸形只丢整组）+ 严格（C4）。
// ---------------------------------------------------------------------------

function isNoteContextScope(value: unknown): value is NoteContextSynthesisScope {
  return value === 'relevant' || value === 'all_selected'
}

function isNoteContextCallsWindow(value: unknown): value is NoteContextCallsWindow {
  return value === 'engine_measured' || value === 'model_declared'
}

function isNoteContextRedemptionState(value: unknown): value is NoteContextRedemptionState {
  return value === 'offered' || value === 'redeemed' || value === 'expired' || value === 'unavailable'
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** 键是否存在（JS 对象上的显式 undefined 也算“存在但非法”）。 */
function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value)
}

/**
 * 校验 note context wire 形状（含 redeemed 三元组一致性）。
 * 返回 null 表示整组不可用；调用方一律丢弃，不让扩展字段反噬主 DTO。
 * #144 的四个估算字段仅用于展示：非法时只降级删除对应键，不影响主 DTO。
 */
export function parseNoteContextRefWire(value: unknown): ResearchNoteContextRefWire | null {
  if (!isRecord(value)) return null
  if (value.contract !== NOTE_CONTEXT_CONTRACT_VERSION) return null
  if (typeof value.ref !== 'string' || !NOTE_CONTEXT_REF_PATTERN.test(value.ref)) return null
  if (typeof value.expires_at !== 'string') return null
  const executionEpoch = value.execution_epoch
  if (
    typeof executionEpoch !== 'number' ||
    !Number.isInteger(executionEpoch) ||
    executionEpoch < 0 ||
    executionEpoch > 2147483647
  ) {
    return null
  }
  if (!Array.isArray(value.synthesis_scopes) || value.synthesis_scopes.length === 0) return null
  const scopes: NoteContextSynthesisScope[] = []
  for (const entry of value.synthesis_scopes) {
    if (!isNoteContextScope(entry)) return null
    scopes.push(entry)
  }
  if (new Set(scopes).size !== scopes.length) return null
  if (!isRecord(value.model)) return null
  const model = value.model
  if (!isNonEmptyString(model.model_id)) return null
  if (!isNullableString(model.provider_id)) return null
  if (model.execution_revision !== null && !isNonNegativeInteger(model.execution_revision)) return null
  if (
    model.provider_execution_revision !== null &&
    !isNonNegativeInteger(model.provider_execution_revision)
  ) {
    return null
  }
  if (!isNullableString(model.context_level)) return null
  if (model.work_purpose !== null) {
    if (!isRecord(model.work_purpose)) return null
    if (!isNullableString(model.work_purpose.level)) return null
    if (!isNullableString(model.work_purpose.source)) return null
  }
  if (!isRecord(value.frozen)) return null
  const frozen = value.frozen
  for (const key of [
    'notes',
    'documents',
    'note_chars',
    'document_chars',
    'frozen_input_tokens',
    'model_input_cap',
  ] as const) {
    if (!isNonNegativeInteger(frozen[key])) return null
  }
  if (typeof frozen.zero_send !== 'boolean') return null
  if (!isRecord(value.redemption)) return null
  const redemption = value.redemption
  if (!isNoteContextRedemptionState(redemption.state)) return null
  if (redemption.synthesis_scope !== null && !isNoteContextScope(redemption.synthesis_scope)) return null
  if (!isNullableNonEmptyString(redemption.generation_id)) return null
  if (!isNullableNonEmptyString(redemption.job_id)) return null
  if (typeof redemption.retryable !== 'boolean') return null
  if (redemption.state === 'redeemed') {
    if (
      redemption.synthesis_scope === null ||
      redemption.generation_id === null ||
      redemption.job_id === null ||
      !scopes.includes(redemption.synthesis_scope)
    ) {
      return null
    }
  } else if (
    redemption.synthesis_scope !== null ||
    redemption.generation_id !== null ||
    redemption.job_id !== null
  ) {
    return null
  }
  // #144：四个可选估算字段仅用于展示，缺失即合法（映射为 null/false）；
  // 存在但类型/范围非法时只降级删除对应键，绝不让展示字段反噬主 DTO。
  // - estimated_calls 非法 → 同时删除 estimated_calls 与 estimated_calls_window；
  // - estimated_calls_window 非法或缺少合法 estimated_calls → 只删除 window；
  // - estimated_note_tokens / requires_confirmation 非法 → 各自删除。
  const hasValidCalls =
    hasOwn(value, 'estimated_calls') && isPositiveInteger(value.estimated_calls)
  const dropKeys: Array<keyof ResearchNoteContextRefWire> = []
  if (hasOwn(value, 'estimated_note_tokens') && !isNonNegativeInteger(value.estimated_note_tokens)) {
    dropKeys.push('estimated_note_tokens')
  }
  if (hasOwn(value, 'estimated_calls') && !hasValidCalls) {
    dropKeys.push('estimated_calls', 'estimated_calls_window')
  } else if (
    hasOwn(value, 'estimated_calls_window') &&
    (!hasValidCalls || !isNoteContextCallsWindow(value.estimated_calls_window))
  ) {
    dropKeys.push('estimated_calls_window')
  }
  if (hasOwn(value, 'requires_confirmation') && typeof value.requires_confirmation !== 'boolean') {
    dropKeys.push('requires_confirmation')
  }
  if (dropKeys.length === 0) return value as unknown as ResearchNoteContextRefWire
  const degraded: Record<string, unknown> = { ...value }
  for (const key of dropKeys) delete degraded[key]
  return degraded as unknown as ResearchNoteContextRefWire
}

/** wire → camelCase（纯映射；输入必须先通过 `parseNoteContextRefWire`）。 */
export function projectNoteContextRef(wire: ResearchNoteContextRefWire): ResearchNoteContextProjection {
  const expiresAtMs = Date.parse(wire.expires_at)
  const workPurpose =
    wire.model.work_purpose === null
      ? null
      : { level: wire.model.work_purpose.level, source: wire.model.work_purpose.source }
  return {
    contract: NOTE_CONTEXT_CONTRACT_VERSION,
    ref: wire.ref,
    expiresAt: wire.expires_at,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
    executionEpoch: wire.execution_epoch,
    // 已由 parseNoteContextRefWire 收窄；wire 类型保持宽 string 以隔离外部数据。
    synthesisScopes: wire.synthesis_scopes as readonly NoteContextSynthesisScope[],
    model: {
      modelId: wire.model.model_id,
      providerId: wire.model.provider_id,
      executionRevision: wire.model.execution_revision,
      providerExecutionRevision: wire.model.provider_execution_revision,
      contextLevel: wire.model.context_level,
      workPurpose,
    },
    frozen: {
      notes: wire.frozen.notes,
      documents: wire.frozen.documents,
      noteChars: wire.frozen.note_chars,
      documentChars: wire.frozen.document_chars,
      frozenInputTokens: wire.frozen.frozen_input_tokens,
      modelInputCap: wire.frozen.model_input_cap,
      zeroSend: wire.frozen.zero_send,
    },
    redemption: {
      state: wire.redemption.state as NoteContextRedemptionState,
      synthesisScope: wire.redemption.synthesis_scope as NoteContextSynthesisScope | null,
      generationId: wire.redemption.generation_id,
      jobId: wire.redemption.job_id,
      retryable: wire.redemption.retryable,
    },
    estimatedNoteTokens: wire.estimated_note_tokens ?? null,
    estimatedCalls: wire.estimated_calls ?? null,
    estimatedCallsWindow: wire.estimated_calls_window ?? null,
    requiresConfirmation: wire.requires_confirmation ?? false,
  }
}

/** 宽松入口：畸形 → null（整组丢弃），绝不抛错。 */
export function parseNoteContextRef(value: unknown): ResearchNoteContextProjection | null {
  const wire = parseNoteContextRefWire(value)
  return wire === null ? null : projectNoteContextRef(wire)
}

/** C4 兑换结果（严格）。 */
export interface NoteContextExchangeResult {
  readonly requestId: string | null
  readonly projection: ResearchNoteContextProjection
  readonly generationId: string
  readonly jobId: string
  readonly status: 'queued'
}

/** 严格解析 `POST .../note-context/exchange`（C4）。 */
export function parseNoteContextExchangeResponse(
  value: unknown,
): ParseResult<NoteContextExchangeResult> {
  if (!isRecord(value)) return invalid('', 'note context exchange response must be an object')
  const keys = ['request_id', 'note_context_ref', 'session_ref', 'generation_id', 'job_id', 'status'] as const
  if (!hasOnlyKeys(value, keys)) {
    return invalid('', 'note context exchange response has unexpected fields')
  }
  const sessionRef = parseSessionRef(value.session_ref, 'session_ref')
  if (!sessionRef.ok) return sessionRef
  if (!isNonEmptyString(value.generation_id)) {
    return invalid('generation_id', 'generation_id must be 1..256 characters')
  }
  if (!isNonEmptyString(value.job_id)) {
    return invalid('job_id', 'job_id must be 1..256 characters')
  }
  if (value.status !== 'queued') return invalid('status', "status must be 'queued'")
  const requestId = value.request_id === null || value.request_id === undefined ? null : value.request_id
  if (requestId !== null && !isNonEmptyString(requestId)) {
    return invalid('request_id', 'request_id must be 1..256 characters')
  }
  const projection = parseNoteContextRef(value.note_context_ref)
  if (projection === null) {
    return invalid('note_context_ref', 'note_context_ref is invalid')
  }
  return ok({
    requestId,
    projection,
    generationId: value.generation_id,
    jobId: value.job_id,
    status: 'queued',
  })
}

// ---------------------------------------------------------------------------
// 可见性投影（DESIGN §4.2、§4.6；PR-1 验收点 B6 / 评审 M5 补充用例）
// ---------------------------------------------------------------------------

const VISIBILITY_RANK: Record<ResearchSessionVisibility, number> = {
  visible: 0,
  legacy_context_unverifiable: 1,
  restricted: 2,
}

/**
 * 会话可见性投影：列表投影与详情投影**取更严一档**。
 *
 * 规则（DESIGN §4.6）：
 * - 任一侧 `restricted` → `restricted`（详情单页 `visible` 不得推翻列表 restricted）；
 * - 否则任一侧 `legacy_context_unverifiable` → 保留该值；
 * - 两侧都 `visible` → `visible`；
 * - 只有字段确实缺失（对应解析结果为 `null`）才降级为“未知”，
 *   `degraded=true` 表示存在缺失侧；**不得**把缺失无条件当成占位而不标记。
 */
export interface ProjectedSessionVisibility {
  readonly visibility: ResearchSessionVisibility | null
  /** true 表示至少一侧未提供可见性（未知），调用方按占位处理并标注。 */
  readonly degraded: boolean
  readonly source: 'list' | 'detail' | 'both' | 'unknown'
  /** 若最终为 restricted，记录是列表侧还是详情侧使其受限（用于审计/测试）。 */
  readonly restrictedBy: 'list' | 'detail' | null
}

export function projectSessionVisibility(
  listVisibility: ResearchSessionVisibility | null | undefined,
  detailVisibility: ResearchSessionVisibility | null | undefined,
): ProjectedSessionVisibility {
  const list = listVisibility ?? null
  const detail = detailVisibility ?? null
  if (list === null && detail === null) {
    return { visibility: null, degraded: true, source: 'unknown', restrictedBy: null }
  }
  if (list === null) {
    return { visibility: detail, degraded: true, source: 'detail', restrictedBy: detail === 'restricted' ? 'detail' : null }
  }
  if (detail === null) {
    return { visibility: list, degraded: true, source: 'list', restrictedBy: list === 'restricted' ? 'list' : null }
  }
  const listRank = VISIBILITY_RANK[list]
  const detailRank = VISIBILITY_RANK[detail]
  const visibility = detailRank > listRank ? detail : list
  const restrictedBy =
    visibility === 'restricted' ? (list === 'restricted' ? 'list' : 'detail') : null
  return {
    visibility,
    degraded: false,
    source: listRank === detailRank ? 'both' : detailRank > listRank ? 'detail' : 'list',
    restrictedBy: restrictedBy === null ? null : (restrictedBy as 'list' | 'detail'),
  }
}

/**
 * 由详情**当前页内消息**保守派生会话可见性（DESIGN §4.6）：
 * 页内任一 assistant 消息 `restricted` 即 `restricted`；否则若存在
 * `legacy_context_unverifiable` 则保留；全部 `visible` 才是 `visible`；
 * 任一条缺失/非法可见性 → `null`（未知，调用方不得据此放宽）。
 */
export function deriveDetailSessionVisibility(
  messages: readonly unknown[],
): ProjectedSessionVisibility {
  let restricted = false
  let legacy = false
  let unknown = false
  let assistantSeen = false
  for (const message of messages) {
    if (!isRecord(message)) {
      unknown = true
      continue
    }
    const role = message.role
    if (typeof role !== 'string') {
      unknown = true
      continue
    }
    if (role !== 'assistant') continue
    assistantSeen = true
    const visibility = parseVisibility(message.record_visibility)
    if (visibility === 'restricted') restricted = true
    else if (visibility === 'legacy_context_unverifiable') legacy = true
    else if (visibility !== 'visible') unknown = true
  }
  if (restricted) {
    return { visibility: 'restricted', degraded: unknown, source: 'detail', restrictedBy: 'detail' }
  }
  if (!assistantSeen) {
    return { visibility: null, degraded: true, source: 'unknown', restrictedBy: null }
  }
  if (unknown) {
    return { visibility: null, degraded: true, source: 'detail', restrictedBy: null }
  }
  return {
    visibility: legacy ? 'legacy_context_unverifiable' : 'visible',
    degraded: false,
    source: 'detail',
    restrictedBy: null,
  }
}

/** 单条消息投影：restricted 时不得携带正文（正文置 null，`displayable=false`）。 */
export interface ProjectedMessage {
  readonly messageId: string
  readonly role: 'user' | 'assistant' | 'system' | 'unknown'
  readonly visibility: ResearchSessionVisibility | null
  readonly content: string | null
  readonly displayable: boolean
  readonly degraded: boolean
}

export function projectMessage(record: unknown): ProjectedMessage {
  if (!isRecord(record)) {
    return {
      messageId: '',
      role: 'unknown',
      visibility: null,
      content: null,
      displayable: false,
      degraded: true,
    }
  }
  const messageId =
    typeof record.message_id === 'string' && record.message_id.length <= 256 ? record.message_id : ''
  const rawRole = record.role
  const role = rawRole === 'user' || rawRole === 'assistant' || rawRole === 'system' ? rawRole : 'unknown'
  const visibility = parseVisibility(record.record_visibility)
  const degraded = visibility === null
  const content = typeof record.content === 'string' ? record.content : null
  const restricted = visibility === 'restricted'
  return {
    messageId,
    role,
    visibility,
    content: restricted ? null : content,
    displayable: !restricted && messageId.length > 0,
    degraded,
  }
}

/**
 * 可见性对应的渲染描述符（PR-1 决策 R5：**无 locale 文案**的稳定纯函数，
 * 具体文案由后续 PR 的 locale 层渲染）。
 */
export interface ProjectedVisibilityCopy {
  readonly code: 'visible' | 'restricted' | 'legacy_context_unverifiable' | 'unknown'
  readonly showsTitle: boolean
  readonly canOpen: boolean
  /** 只显示安全 ID/时间/状态/非正文计量（restricted）。 */
  readonly onlyNonBodyMetrics: boolean
  readonly badge: 'none' | 'legacy_unverifiable'
  readonly placeholderKey: string | null
  readonly degraded: boolean
}

export function projectRestrictedMessage(
  projection: ProjectedSessionVisibility,
): ProjectedVisibilityCopy {
  switch (projection.visibility) {
    case 'visible':
      return {
        code: 'visible',
        showsTitle: true,
        canOpen: true,
        onlyNonBodyMetrics: false,
        badge: 'none',
        placeholderKey: null,
        degraded: projection.degraded,
      }
    case 'legacy_context_unverifiable':
      return {
        code: 'legacy_context_unverifiable',
        showsTitle: true,
        canOpen: true,
        onlyNonBodyMetrics: false,
        badge: 'legacy_unverifiable',
        placeholderKey: null,
        degraded: projection.degraded,
      }
    case 'restricted':
      return {
        code: 'restricted',
        showsTitle: false,
        canOpen: true,
        onlyNonBodyMetrics: true,
        badge: 'none',
        placeholderKey: 'research.session.visibility.restricted',
        degraded: projection.degraded,
      }
    default:
      return {
        code: 'unknown',
        showsTitle: false,
        canOpen: false,
        onlyNonBodyMetrics: false,
        badge: 'none',
        placeholderKey: 'research.session.visibility.unknown',
        degraded: true,
      }
  }
}

// ---------------------------------------------------------------------------
// Issue #1013（D1-E-2）：选段上下文（wire v1）、消息投影版本、撤权读投影
//
// 规范来源：计划 §2.4（选段对象）、§2.5（错误码）、§2.7（消息投影/可见性）、
// §2.11（fork 交互契约）。解析纪律（session-contract 头注同款）：
// 形状不符一律 `invalid_response`，**不猜测键集、不做字段级降级**。
// ---------------------------------------------------------------------------

/** `/models` 能力键（flag on 才出现；加性键，缺失/畸形按不可用处理）。 */
export const D1E_CAPABILITY_KEY = 'd1e_roundtrip'

/** 能力块契约值（严格相等才算可用）。 */
export const D1E_CAPABILITY_CONTRACT = 'd1e-roundtrip-v1'

/** 消息投影版本头（headed 详情响应；flag on = `d1e-message-v4`）。 */
export const MESSAGE_PROJECTION_HEADER = 'X-Research-Message-Projection'

/** flag on（D1-C）消息投影版本：15/17/19 键（无 selection_context）。 */
export const MESSAGE_PROJECTION_D1C = 'd1c-message-v3'

/** Issue #1013 flag on 消息投影版本：16/18/20 键（含 selection_context）。 */
export const MESSAGE_PROJECTION_D1E = 'd1e-message-v4'

/**
 * 消息投影版本。
 * - `legacy`：头缺失（flag off 的 15 键消息，或旧后端）；
 * - `d1c`：D1-C 17/19 键；
 * - `d1e`：D1-E 16/18/20 键（user 消息新增 selection_context）。
 */
export type MessageProjectionVersion = 'legacy' | 'd1c' | 'd1e'

/** 各版本允许的消息键数（与 host `MESSAGE_PROJECTION_VERSION` 锁步）。 */
export const MESSAGE_PROJECTION_KEY_COUNTS: Readonly<
  Record<MessageProjectionVersion, readonly number[]>
> = {
  legacy: [15],
  d1c: [17, 19],
  d1e: [16, 18, 20],
}

/**
 * 解析 `X-Research-Message-Projection` 头。
 *
 * 缺失 → `legacy`（旧后端/flag off 的既有行为）。出现但未知值 → fail-closed
 * `invalid_response`：不得猜键集、不得按旧键集容忍新投影。
 */
export function resolveMessageProjectionVersion(
  value: string | null | undefined,
): ParseResult<MessageProjectionVersion> {
  if (value === null || value === undefined || value === '') return ok('legacy')
  if (value === MESSAGE_PROJECTION_D1C) return ok('d1c')
  if (value === MESSAGE_PROJECTION_D1E) return ok('d1e')
  return invalid('message_projection', `unsupported message projection: ${String(value)}`)
}

/**
 * 详情响应头观察 → 消息投影版本（**头缺失/不可读 = 未知 `null`**）。
 *
 * 与 :func:`resolveMessageProjectionVersion` 的差异：后者按后端契约把「头
 * 缺失」映射为 `legacy`（flag off 的 15 键冻结投影）。但在嵌入式跨域
 * iframe 中，响应头若未列入 `Access-Control-Expose-Headers`，浏览器对 JS
 * **恒为 null**——与「旧后端/flag off 不下发头」不可区分（RDLens #1151
 * 生产实测：CORS 只暴露 `X-Research-Contract`/`X-Chat-Session-Id`，投影头
 * 不可读）。若此时按 `legacy` 处理，20 键 d1e 行会被键数校验整行判形状
 * 不符，purpose 读投影全部降级为 `not_recorded`。
 *
 * 未知态沿用既有「头不可得」读法：键出现才严格解析，不猜键集（见
 * :func:`readMessageWorkPurpose` 与 `parseRowSelection` 的 null 分支）。
 */
export function observeMessageProjectionVersion(
  headers: { readonly get: (name: string) => string | null } | null | undefined,
): MessageProjectionVersion | null {
  const raw = headers?.get(MESSAGE_PROJECTION_HEADER) ?? null
  if (raw === null || raw === '') return null
  const parsed = resolveMessageProjectionVersion(raw)
  return parsed.ok ? parsed.value : null
}

/** 消息键数是否落在该版本的允许集合内（fail-closed）。 */
export function messageKeyCountMatches(
  record: unknown,
  version: MessageProjectionVersion,
): boolean {
  if (!isRecord(record)) return false
  return MESSAGE_PROJECTION_KEY_COUNTS[version].includes(Object.keys(record).length)
}

/**
 * W1 #1106 PR-B：headed 消息行 → 工作目的读投影（历史/重开与首答同一来源，
 * 不各自推断）。复用本文件的投影版本/key-count fail-closed 设施：
 * - 版本未知（响应头缺失/旧传输）→ 键出现才严格解析，缺失 = 未记录；
 * - 版本已知（legacy/d1c/d1e）但键数不属于该版本键集 → fail-closed
 *   按未记录（不按旧键集容忍新投影，也不猜键集）；`legacy` 投影不允许
 *   出现 purpose 两键；
 * - 键缺失（15 键旧行/flag off 投影）→ 未记录（不回填 `document_qa`）。
 */
export function readMessageWorkPurpose(
  row: Record<string, unknown>,
  projectionVersion: MessageProjectionVersion | null,
): WorkPurposeReadProjection {
  const hasKeys =
    Object.prototype.hasOwnProperty.call(row, 'work_purpose') &&
    Object.prototype.hasOwnProperty.call(row, 'work_purpose_source')
  const notRecorded: WorkPurposeReadProjection = {
    workPurpose: null,
    workPurposeSource: 'not_recorded',
  }
  if (projectionVersion !== null) {
    const allowed = MESSAGE_PROJECTION_KEY_COUNTS[projectionVersion]
    if (!allowed.includes(Object.keys(row).length)) {
      return notRecorded
    }
    if (projectionVersion === 'legacy') {
      // legacy = 15 键冻结投影：purpose 两键不应出现，出现即形状不符。
      return notRecorded
    }
    if (!hasKeys) return notRecorded
  } else if (!hasKeys) {
    return notRecorded
  }
  return parseWorkPurposePair(row) ?? notRecorded
}

/** 读投影可见性（计划 §2.7 表；与 host 枚举逐字一致）。 */
export type SelectionVisibility = 'visible' | 'restricted' | 'position_unavailable'

/** 读投影原因码（null = 正常/无原因）。 */
export type SelectionReasonCode = 'content_restricted' | 'position_unavailable' | null

/** 选段对象严格键集（wire v1；请求/input/消息列同一对象）。 */
export const SELECTION_CONTEXT_KEYS = [
  'source_id',
  'document_id',
  'document_version',
  'chunk_id',
  'chunk_ordinal',
  'page_idx',
  'start_offset',
  'end_offset',
  'quote',
  'quote_hash',
  'content_hash',
] as const

/** 读投影键集（11 键 + visibility/reason_code）。 */
export const SELECTION_PROJECTION_KEYS = [
  ...SELECTION_CONTEXT_KEYS,
  'visibility',
  'reason_code',
] as const

/** 限额（与 host `selection_context.py` 同值）。 */
export const SELECTION_QUOTE_MAX_UTF16_UNITS = 2000
export const SELECTION_QUOTE_MAX_UTF8_BYTES = 8192
export const SELECTION_DOCUMENT_VERSION_MAX_CHARS = 64
const SELECTION_ID_MAX_CHARS = 256
const SELECTION_OFFSET_MAX = 2_147_483_647

/** 选段对象（camelCase 投影；wire 由 `selectionContextToWire` 构造）。 */
export interface WireSelectionContext {
  readonly sourceId: string
  readonly documentId: string
  readonly documentVersion: string
  readonly chunkId: string
  readonly chunkOrdinal: number
  readonly pageIdx: number | null
  readonly startOffset: number
  readonly endOffset: number
  readonly quote: string
  readonly quoteHash: string
  readonly contentHash: string
}

/** 选段读投影（消息详情；restricted 时 quote/quote_hash 均为 null）。 */
export interface WireSelectionProjection {
  readonly sourceId: string
  readonly documentId: string
  readonly documentVersion: string
  readonly chunkId: string
  readonly chunkOrdinal: number
  readonly pageIdx: number | null
  readonly startOffset: number
  readonly endOffset: number
  readonly quote: string | null
  readonly quoteHash: string | null
  readonly contentHash: string
  readonly visibility: SelectionVisibility
  readonly reasonCode: SelectionReasonCode
}

const selectionTextEncoder =
  typeof TextEncoder === 'undefined' ? null : new TextEncoder()

function utf8ByteLength(value: string): number {
  if (selectionTextEncoder !== null) return selectionTextEncoder.encode(value).length
  // 环境无 TextEncoder 时按 UTF-8 规则计数（与 encoded length 一致）。
  let bytes = 0
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      bytes += 4
      index += 1
    } else bytes += 3
  }
  return bytes
}

/** 未配对 surrogate（服务端一律 `selection_invalid`，不静默替换）。 */
function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function isSelectionId(value: unknown, maxLength = SELECTION_ID_MAX_CHARS): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength
}

function isSelectionOffset(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= SELECTION_OFFSET_MAX
  )
}

function isSelectionOrdinal(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= SELECTION_OFFSET_MAX
  )
}

function isSelectionPageIdx(value: unknown): value is number | null {
  return value === null || isSelectionOrdinal(value)
}

/** 选段身份/定位/摘录的公共校验（11 键主体）。 */
function parseSelectionCore(
  record: JsonObject,
  options: { readonly quoteNullable: boolean },
): ParseResult<{
  sourceId: string
  documentId: string
  documentVersion: string
  chunkId: string
  chunkOrdinal: number
  pageIdx: number | null
  startOffset: number
  endOffset: number
  quote: string | null
  quoteHash: string | null
  contentHash: string
  visible: boolean
}> {
  const {
    source_id: sourceId,
    document_id: documentId,
    document_version: documentVersion,
    chunk_id: chunkId,
    chunk_ordinal: chunkOrdinal,
    page_idx: pageIdx,
    start_offset: startOffset,
    end_offset: endOffset,
    quote,
    quote_hash: quoteHash,
    content_hash: contentHash,
  } = record
  if (!isSelectionId(sourceId)) return invalid('source_id', 'source_id must be 1..256 characters')
  if (!isSelectionId(documentId)) return invalid('document_id', 'document_id must be 1..256 characters')
  if (!isSelectionId(documentVersion, SELECTION_DOCUMENT_VERSION_MAX_CHARS)) {
    return invalid('document_version', 'document_version must be 1..64 characters')
  }
  if (!isSelectionId(chunkId)) return invalid('chunk_id', 'chunk_id must be 1..256 characters')
  if (!isSelectionOrdinal(chunkOrdinal)) {
    return invalid('chunk_ordinal', 'chunk_ordinal must be an integer in 0..2147483647')
  }
  if (!isSelectionPageIdx(pageIdx)) {
    return invalid('page_idx', 'page_idx must be null or an integer in 0..2147483647')
  }
  if (!isSelectionOffset(startOffset) || !isSelectionOffset(endOffset)) {
    return invalid('offsets', 'start_offset/end_offset must be integers in 0..2147483647')
  }
  if (endOffset <= startOffset) {
    return invalid('offsets', 'end_offset must be greater than start_offset')
  }
  if (!isHash(contentHash)) return invalid('content_hash', 'content_hash must be 64 lowercase hex characters')

  const quoteNull = quote === null
  const hashNull = quoteHash === null
  if (options.quoteNullable) {
    // 读投影：restricted 时两者都为 null；visible/position_unavailable 时都必须是全量。
    if (quoteNull !== hashNull) {
      return invalid('quote', 'quote and quote_hash must both be null or both be present')
    }
  } else if (quoteNull || hashNull) {
    return invalid('quote', 'quote and quote_hash are required')
  }
  if (quoteNull) {
    // restricted：偏移仍表达原位置，但摘录不可展示。
    return ok({
      sourceId,
      documentId,
      documentVersion,
      chunkId,
      chunkOrdinal,
      pageIdx,
      startOffset,
      endOffset,
      quote: null,
      quoteHash: null,
      contentHash,
      visible: false,
    })
  }
  if (typeof quote !== 'string') return invalid('quote', 'quote must be a string')
  if (typeof quoteHash !== 'string' || !isHash(quoteHash)) {
    return invalid('quote_hash', 'quote_hash must be 64 lowercase hex characters')
  }
  const quoteUtf16 = quote.length
  if (quoteUtf16 < 1 || quoteUtf16 > SELECTION_QUOTE_MAX_UTF16_UNITS) {
    return invalid('quote', 'quote must be 1..2000 UTF-16 code units')
  }
  if (endOffset - startOffset !== quoteUtf16) {
    return invalid('quote', 'end_offset - start_offset must equal the quote UTF-16 length')
  }
  if (hasLoneSurrogate(quote)) {
    return invalid('quote', 'quote must not contain lone surrogates')
  }
  if (utf8ByteLength(quote) > SELECTION_QUOTE_MAX_UTF8_BYTES) {
    return invalid('quote', 'quote must be at most 8192 UTF-8 bytes')
  }
  return ok({
    sourceId,
    documentId,
    documentVersion,
    chunkId,
    chunkOrdinal,
    pageIdx,
    startOffset,
    endOffset,
    quote,
    quoteHash,
    contentHash,
    visible: true,
  })
}

/** 解析请求/input/消息列使用的选段对象（11 键严格键集）。 */
export function parseSelectionContext(value: unknown): ParseResult<WireSelectionContext> {
  if (!isRecord(value)) return invalid('selection_context', 'selection_context must be an object')
  if (!hasOnlyKeys(value, SELECTION_CONTEXT_KEYS)) {
    return invalid('selection_context', 'selection_context has unexpected or missing fields')
  }
  if (Object.keys(value).length !== SELECTION_CONTEXT_KEYS.length) {
    return invalid('selection_context', 'selection_context is missing required fields')
  }
  const core = parseSelectionCore(value, { quoteNullable: false })
  if (!core.ok) return core
  const parsed = core.value
  if (parsed.quote === null || parsed.quoteHash === null) {
    return invalid('quote', 'quote and quote_hash are required')
  }
  return ok({
    sourceId: parsed.sourceId,
    documentId: parsed.documentId,
    documentVersion: parsed.documentVersion,
    chunkId: parsed.chunkId,
    chunkOrdinal: parsed.chunkOrdinal,
    pageIdx: parsed.pageIdx,
    startOffset: parsed.startOffset,
    endOffset: parsed.endOffset,
    quote: parsed.quote,
    quoteHash: parsed.quoteHash,
    contentHash: parsed.contentHash,
  })
}

/**
 * 解析消息读投影的 selection_context（13 键）。
 *
 * 可见性/原因码必须自洽：`visible` ↔ reason null；`restricted` ↔
 * `content_restricted` 且 quote/quote_hash 为 null；`position_unavailable` ↔
 * `position_unavailable` 且保留 quote。
 */
export function parseSelectionProjection(value: unknown): ParseResult<WireSelectionProjection> {
  if (!isRecord(value)) return invalid('selection_context', 'selection_context must be an object')
  if (!hasOnlyKeys(value, SELECTION_PROJECTION_KEYS)) {
    return invalid('selection_context', 'selection_context has unexpected or missing fields')
  }
  if (Object.keys(value).length !== SELECTION_PROJECTION_KEYS.length) {
    return invalid('selection_context', 'selection_context is missing required fields')
  }
  const visibility = value.visibility
  const reasonCode = value.reason_code
  if (visibility !== 'visible' && visibility !== 'restricted' && visibility !== 'position_unavailable') {
    return invalid('visibility', 'visibility must be visible|restricted|position_unavailable')
  }
  if (
    reasonCode !== null &&
    reasonCode !== 'content_restricted' &&
    reasonCode !== 'position_unavailable'
  ) {
    return invalid('reason_code', 'reason_code must be null|content_restricted|position_unavailable')
  }
  const core = parseSelectionCore(value, { quoteNullable: true })
  if (!core.ok) return core
  const parsed = core.value
  if (visibility === 'restricted') {
    if (reasonCode !== 'content_restricted') {
      return invalid('reason_code', 'restricted selection requires reason_code=content_restricted')
    }
    if (parsed.quote !== null || parsed.quoteHash !== null) {
      return invalid('quote', 'restricted selection must not expose quote or quote_hash')
    }
  } else if (visibility === 'position_unavailable') {
    if (reasonCode !== 'position_unavailable') {
      return invalid('reason_code', 'position_unavailable requires reason_code=position_unavailable')
    }
    if (parsed.quote === null || parsed.quoteHash === null) {
      return invalid('quote', 'position_unavailable must preserve quote and quote_hash')
    }
  } else {
    if (reasonCode !== null) {
      return invalid('reason_code', 'visible selection must not carry reason_code')
    }
    if (parsed.quote === null || parsed.quoteHash === null) {
      return invalid('quote', 'visible selection must include quote and quote_hash')
    }
  }
  return ok({
    sourceId: parsed.sourceId,
    documentId: parsed.documentId,
    documentVersion: parsed.documentVersion,
    chunkId: parsed.chunkId,
    chunkOrdinal: parsed.chunkOrdinal,
    pageIdx: parsed.pageIdx,
    startOffset: parsed.startOffset,
    endOffset: parsed.endOffset,
    quote: parsed.quote,
    quoteHash: parsed.quoteHash,
    contentHash: parsed.contentHash,
    visibility,
    reasonCode: reasonCode as SelectionReasonCode,
  })
}

/**
 * 解析消息对象上的 `selection_context` 键（按投影版本 fail-closed）。
 *
 * - `legacy`/`d1c`：不得出现该键（出现 = 版本头缺失/不匹配，拒绝猜键集）；
 * - `d1e`：键必须存在（缺失 = 不是合法 16/18/20 键投影），值 null 或 13 键对象。
 */
export function parseMessageSelection(
  record: unknown,
  version: MessageProjectionVersion,
): ParseResult<WireSelectionProjection | null> {
  if (!isRecord(record)) return invalid('', 'message must be an object')
  const hasSelection = Object.prototype.hasOwnProperty.call(record, 'selection_context')
  if (version !== 'd1e') {
    if (hasSelection) {
      return invalid(
        'selection_context',
        'selection_context requires projection version d1e-message-v4',
      )
    }
    return ok(null)
  }
  if (!hasSelection) {
    return invalid('selection_context', 'd1e projection requires the selection_context key')
  }
  const raw = record.selection_context
  if (raw === null) return ok(null)
  return parseSelectionProjection(raw)
}

/** 请求 wire 形状（snake_case，11 键；服务端 `additionalProperties:false`）。 */
export interface WireSelectionContextBody {
  readonly source_id: string
  readonly document_id: string
  readonly document_version: string
  readonly chunk_id: string
  readonly chunk_ordinal: number
  readonly page_idx: number | null
  readonly start_offset: number
  readonly end_offset: number
  readonly quote: string
  readonly quote_hash: string
  readonly content_hash: string
}

/** camelCase 选段 → 请求 wire 形状（snake_case，11 键）。 */
export function selectionContextToWire(
  selection: WireSelectionContext,
): WireSelectionContextBody {
  return {
    source_id: selection.sourceId,
    document_id: selection.documentId,
    document_version: selection.documentVersion,
    chunk_id: selection.chunkId,
    chunk_ordinal: selection.chunkOrdinal,
    page_idx: selection.pageIdx,
    start_offset: selection.startOffset,
    end_offset: selection.endOffset,
    quote: selection.quote,
    quote_hash: selection.quoteHash,
    content_hash: selection.contentHash,
  }
}

/** 请求选段 → 本地即时展示的可见投影（发送成功后 user turn 直接渲染）。 */
export function selectionAsVisibleProjection(
  selection: WireSelectionContext,
): WireSelectionProjection {
  return { ...selection, visibility: 'visible', reasonCode: null }
}
