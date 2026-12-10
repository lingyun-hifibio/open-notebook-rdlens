/**
 * #1482 思维导图读写面纯逻辑（默认研究工作台）。
 *
 * 职责：
 * - `/models` 能力位严格读取（三个键各自 `=== true`，缺失/非法 fail-closed）；
 * - 当前 Scope → 创建请求 `source_ids`（`all` 展开为已加载来源、
 *   `selected` 逐项核对、`single` 取 pin；任何缺口都不静默放宽）；
 * - 导图文档/历史列表的防御性解析（畸形响应不进入渲染）；
 * - 树的有序遍历/可见行/折叠状态（唯一顺序真源是 `children_order`）；
 * - 任务状态、失败码与部分覆盖的展示键（不猜后端语义）。
 */

import type {
  ResearchCapabilities,
  ResearchMindMapCitation,
  ResearchMindMapCoverage,
  ResearchMindMapDocument,
  ResearchMindMapJobView,
  ResearchMindMapNode,
  ResearchMindMapSource,
  ResearchMindMapStatus,
  ResearchMindMapSummary,
} from './types'
import type { ResearchScopeSnapshot } from './scope'
import type { ResearchJob } from './types'
import type { ResearchPage } from '@/lib/types/research'

export interface MindMapCapabilities {
  /** 历史/查看入口：仅 `capabilities.mind_map_read === true` */
  read: boolean
  /** 创建入口：仅 `capabilities.mind_map_create === true` */
  create: boolean
  /** 节点对话（本阶段恒不可用，仅透传后端真值） */
  nodeChat: boolean
}

export function readMindMapCapabilities(
  capabilities: ResearchCapabilities | undefined,
): MindMapCapabilities {
  return {
    read: capabilities?.mind_map_read === true,
    create: capabilities?.mind_map_create === true,
    nodeChat: capabilities?.mind_map_node_chat === true,
  }
}

export type MindMapScopeResolution =
  | { ok: true; sourceIds: string[] }
  | { ok: false; reason: 'empty' | 'unavailable' | 'too_many' }

/** 服务端受理上限（`_MIND_MAP_MAX_SOURCE_IDS = 200`）；超出即 422。 */
export const MIND_MAP_MAX_SOURCES = 200

function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const output: string[] = []
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    output.push(id)
  }
  return output
}

/**
 * 当前 Scope → 创建请求的来源集合。
 *
 * - `all`：使用已加载来源 ID（不凭空声称全库；来源尚未就绪时调用方禁用）；
 * - `selected`：**逐项**核对仍存在；任一缺失即 fail-closed（不静默缩范围）；
 * - `single`：只允许当前生效的 pin（未绑定会话时 snapshot 不是 single）。
 */
export function resolveMindMapScope(
  snapshot: ResearchScopeSnapshot,
  availableSourceIds: readonly string[],
): MindMapScopeResolution {
  const available = new Set(availableSourceIds)
  if (snapshot.mode === 'single') {
    const id = snapshot.singleSourceId
    if (id === null || !available.has(id)) return { ok: false, reason: 'unavailable' }
    return { ok: true, sourceIds: [id] }
  }
  if (snapshot.mode === 'selected') {
    if (snapshot.sourceIds.length === 0) return { ok: false, reason: 'empty' }
    if (snapshot.sourceIds.some((id) => !available.has(id))) {
      return { ok: false, reason: 'unavailable' }
    }
    const ids = uniqueIds(snapshot.sourceIds)
    return ids.length > MIND_MAP_MAX_SOURCES
      ? { ok: false, reason: 'too_many' }
      : { ok: true, sourceIds: ids }
  }
  const ids = uniqueIds(availableSourceIds)
  if (ids.length === 0) return { ok: false, reason: 'empty' }
  return ids.length > MIND_MAP_MAX_SOURCES
    ? { ok: false, reason: 'too_many' }
    : { ok: true, sourceIds: ids }
}

export function isMindMapJob(job: Pick<ResearchJob, 'job_type'>): boolean {
  return job.job_type === 'mind_map'
}

/** 任务仍在生成（禁止把进度/阶段伪造成树）。 */
export function isActiveMindMapJobStatus(status: string | null | undefined): boolean {
  return status === 'queued' || status === 'running' || status === 'cancelling'
}

export function mindMapJobFrom(job: ResearchJob | undefined): ResearchMindMapJobView | null {
  if (job === undefined || !isMindMapJob(job)) return null
  return job.mind_map ?? null
}

/** 历史项与详情文档的统一状态（文档状态更权威）。 */
export function mindMapDisplayStatus(
  document: ResearchMindMapDocument | null,
  summary: ResearchMindMapSummary | null,
): ResearchMindMapStatus | null {
  return document?.status ?? summary?.status ?? null
}

export interface MindMapTreeRow {
  node: ResearchMindMapNode
  depth: number
  hasChildren: boolean
}

/**
 * 树行（DFS 前序）。`children_order` 中缺失/重复的子节点被跳过；
 * 数据环通过 visited 集合截断（渲染防御；文档解析不信任服务端顺序）。
 */
export function buildMindMapTree(
  nodes: readonly ResearchMindMapNode[],
  rootNodeId: string,
  collapsed: ReadonlySet<string>,
): MindMapTreeRow[] {
  const byId = new Map<string, ResearchMindMapNode>()
  for (const node of nodes) {
    if (!byId.has(node.node_id)) byId.set(node.node_id, node)
  }
  const root = byId.get(rootNodeId)
  if (root === undefined) return []
  const rows: MindMapTreeRow[] = []
  const visited = new Set<string>()
  const walk = (node: ResearchMindMapNode, depth: number): void => {
    if (visited.has(node.node_id)) return
    visited.add(node.node_id)
    const children = node.children_order
      .map((id) => byId.get(id))
      .filter((child): child is ResearchMindMapNode => child !== undefined)
    rows.push({ node, depth, hasChildren: children.length > 0 })
    if (collapsed.has(node.node_id)) return
    for (const child of children) walk(child, depth + 1)
  }
  walk(root, 0)
  return rows
}

export function findMindMapNode(
  nodes: readonly ResearchMindMapNode[],
  nodeId: string | null,
): ResearchMindMapNode | null {
  if (nodeId === null) return null
  return nodes.find((node) => node.node_id === nodeId) ?? null
}

/** 节点的直接子节点（`children_order` 顺序）。 */
export function mindMapChildren(
  nodes: readonly ResearchMindMapNode[],
  node: ResearchMindMapNode,
): ResearchMindMapNode[] {
  const byId = new Map(nodes.map((item) => [item.node_id, item]))
  return node.children_order
    .map((id) => byId.get(id))
    .filter((child): child is ResearchMindMapNode => child !== undefined)
}

export function mindMapNodeCitations(
  document: ResearchMindMapDocument,
  node: ResearchMindMapNode,
): ResearchMindMapCitation[] {
  const byId = new Map(document.citations.map((citation) => [citation.citation_id, citation]))
  return node.citation_ids
    .map((id) => byId.get(id))
    .filter((citation): citation is ResearchMindMapCitation => citation !== undefined)
}

export function mindMapSourceTitle(
  document: ResearchMindMapDocument,
  sourceId: string,
): string | null {
  const source = document.sources.find((item) => item.source_id === sourceId)
  const title = source?.title?.trim()
  return title !== undefined && title.length > 0 ? title : null
}

/** 未处理/受影响来源的原因码 → 文案 key（未知码不猜，显示通用原因）。 */
const MIND_MAP_REASON_KEYS: Record<string, string> = {
  not_found: 'research.mindMapWorkspace.read.reasonNotFound',
  not_parsed: 'research.mindMapWorkspace.read.reasonNotParsed',
  over_budget: 'research.mindMapWorkspace.read.reasonOverBudget',
  revoked: 'research.mindMapWorkspace.read.reasonRevoked',
  // 服务端受理/批处理原因码（`_MIND_MAP_SOURCE_REASON_MESSAGES` 与
  // Batch 计划同词表）；未知码仍回落到通用原因，不猜测。
  no_permission: 'research.mindMapWorkspace.read.reasonRevoked',
  version_unlocatable: 'research.mindMapWorkspace.read.reasonNotFound',
  no_eligible_chunks: 'research.mindMapWorkspace.read.reasonNotParsed',
  chunk_too_large: 'research.mindMapWorkspace.read.reasonOverBudget',
  invalid_output: 'research.mindMapWorkspace.read.reasonUnknown',
  outcome_unknown: 'research.mindMapWorkspace.read.reasonUnknown',
}

export function mindMapReasonKey(code: string | null | undefined): string {
  if (typeof code !== 'string') return 'research.mindMapWorkspace.read.reasonUnknown'
  return MIND_MAP_REASON_KEYS[code] ?? 'research.mindMapWorkspace.read.reasonUnknown'
}

// ── 防御性解析（畸形响应 → null，由调用方展示不可用，不猜字段） ──

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function numberField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return null
  return [...value]
}

function parseNumberArray(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.some((item) => numberField(item) === null)) return null
  return value.map((item) => item as number)
}

function parseNode(raw: unknown): ResearchMindMapNode | null {
  if (!isRecord(raw)) return null
  const nodeId = stringField(raw.node_id)
  const title = typeof raw.title === 'string' ? raw.title : null
  const summary = typeof raw.summary === 'string' ? raw.summary : null
  const citationIds = parseNumberArray(raw.citation_ids)
  const childrenOrder = parseStringArray(raw.children_order)
  if (
    nodeId === null ||
    title === null ||
    summary === null ||
    citationIds === null ||
    childrenOrder === null
  ) {
    return null
  }
  const parentId = raw.parent_id === null ? null : stringField(raw.parent_id)
  if (raw.parent_id !== null && parentId === null) return null
  return {
    node_id: nodeId,
    parent_id: parentId,
    kind: typeof raw.kind === 'string' ? raw.kind : 'unknown',
    stance: typeof raw.stance === 'string' ? raw.stance : 'unknown',
    title,
    summary,
    citation_ids: citationIds,
    children_order: childrenOrder,
    evidence_status:
      typeof raw.evidence_status === 'string' ? raw.evidence_status : 'unknown',
    available: raw.available === true,
    ...(Array.isArray(raw.source_deps)
      ? { source_deps: parseStringArray(raw.source_deps) ?? [] }
      : {}),
  }
}

function parseCitation(raw: unknown): ResearchMindMapCitation | null {
  if (!isRecord(raw)) return null
  const citationId = numberField(raw.citation_id)
  const sourceId = stringField(raw.source_id)
  const docId = stringField(raw.doc_id)
  const docVersion = stringField(raw.doc_version)
  const chunkId = stringField(raw.chunk_id)
  if (
    citationId === null ||
    sourceId === null ||
    docId === null ||
    docVersion === null ||
    chunkId === null
  ) {
    return null
  }
  const pageIdx =
    raw.page_idx === null || raw.page_idx === undefined ? null : numberField(raw.page_idx)
  if (raw.page_idx !== null && raw.page_idx !== undefined && pageIdx === null) return null
  return {
    citation_id: citationId,
    source_id: sourceId,
    doc_id: docId,
    doc_version: docVersion,
    chunk_id: chunkId,
    page_idx: pageIdx,
    available: raw.available === true,
    ...(typeof raw.original_text === 'string'
      ? { original_text: raw.original_text }
      : {}),
  }
}

function parseSource(raw: unknown): ResearchMindMapSource | null {
  if (!isRecord(raw)) return null
  const sourceId = stringField(raw.source_id)
  const docId = stringField(raw.doc_id)
  const docVersion = stringField(raw.doc_version)
  const title = typeof raw.title === 'string' ? raw.title : null
  if (
    sourceId === null ||
    docId === null ||
    docVersion === null ||
    title === null
  ) {
    return null
  }
  return {
    source_id: sourceId,
    doc_id: docId,
    doc_version: docVersion,
    title,
    state: typeof raw.state === 'string' ? raw.state : 'unknown',
    reason_code: typeof raw.reason_code === 'string' ? raw.reason_code : null,
    processed_chunks: numberField(raw.processed_chunks) ?? 0,
    total_chunks: numberField(raw.total_chunks) ?? 0,
  }
}

function parseCoverage(raw: unknown): ResearchMindMapCoverage | null {
  if (!isRecord(raw)) return null
  const selected = numberField(raw.selected_sources)
  const processed = numberField(raw.processed_sources)
  const partial = numberField(raw.partial_sources)
  if (selected === null || processed === null || partial === null) return null
  const coverage: ResearchMindMapCoverage = {
    selected_sources: selected,
    processed_sources: processed,
    partial_sources: partial,
  }
  if (Array.isArray(raw.unprocessed)) {
    coverage.unprocessed = raw.unprocessed
      .map((item) => {
        if (!isRecord(item)) return null
        const sourceId = stringField(item.source_id)
        if (sourceId === null) return null
        return {
          source_id: sourceId,
          reason_code:
            typeof item.reason_code === 'string' ? item.reason_code : null,
        }
      })
      .filter((item): item is { source_id: string; reason_code: string | null } => item !== null)
  }
  return coverage
}

/** 完整导图文档解析；结构不满足契约 → null（不渲染半棵树/假正文）。 */
export function parseMindMapDocument(raw: unknown): ResearchMindMapDocument | null {
  if (!isRecord(raw)) return null
  const jobId = stringField(raw.job_id)
  const rootNodeId = stringField(raw.root_node_id)
  const status: ResearchMindMapStatus | null =
    raw.status === 'complete' || raw.status === 'partial' ? raw.status : null
  if (jobId === null || rootNodeId === null || status === null) return null
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.citations) || !Array.isArray(raw.sources)) {
    return null
  }
  const nodes = raw.nodes.map(parseNode)
  const citations = raw.citations.map(parseCitation)
  const sources = raw.sources.map(parseSource)
  if (
    nodes.some((node) => node === null) ||
    citations.some((citation) => citation === null) ||
    sources.some((source) => source === null)
  ) {
    return null
  }
  const parsedNodes = nodes as ResearchMindMapNode[]
  const ids = new Set<string>()
  for (const node of parsedNodes) {
    if (ids.has(node.node_id)) return null
    ids.add(node.node_id)
  }
  if (!ids.has(rootNodeId)) return null
  const coverage = parseCoverage(raw.coverage)
  if (coverage === null) return null
  const model = isRecord(raw.model)
    ? {
        model_id: stringField(raw.model.model_id) ?? null,
        provider_id: stringField(raw.model.provider_id) ?? null,
        execution_revision: numberField(raw.model.execution_revision) ?? null,
      }
    : undefined
  return {
    schema_version: typeof raw.schema_version === 'string' ? raw.schema_version : undefined,
    job_id: jobId,
    generation_id: stringField(raw.generation_id) ?? undefined,
    project_id: stringField(raw.project_id) ?? undefined,
    ...(model !== undefined ? { model } : {}),
    response_language: typeof raw.response_language === 'string' ? raw.response_language : null,
    focus: typeof raw.focus === 'string' ? raw.focus : null,
    status,
    sources: sources as ResearchMindMapSource[],
    coverage,
    root_node_id: rootNodeId,
    nodes: parsedNodes,
    citations: citations as ResearchMindMapCitation[],
  }
}

function parseMindMapSummary(raw: unknown): ResearchMindMapSummary | null {
  if (!isRecord(raw)) return null
  const jobId = stringField(raw.job_id)
  const status: ResearchMindMapStatus | null =
    raw.status === 'complete' || raw.status === 'partial' ? raw.status : null
  if (jobId === null || status === null) return null
  if (!Array.isArray(raw.unprocessed) && raw.unprocessed !== undefined) return null
  const unprocessed = Array.isArray(raw.unprocessed)
    ? raw.unprocessed
        .map((item) => {
          if (!isRecord(item)) return null
          const sourceId = stringField(item.source_id)
          if (sourceId === null) return null
          return {
            source_id: sourceId,
            reason_code:
              typeof item.reason_code === 'string' ? item.reason_code : null,
          }
        })
        .filter(
          (item): item is { source_id: string; reason_code: string | null } =>
            item !== null,
        )
    : []
  return {
    job_id: jobId,
    status,
    focus: typeof raw.focus === 'string' ? raw.focus : null,
    model_id: typeof raw.model_id === 'string' ? raw.model_id : null,
    response_language:
      typeof raw.response_language === 'string' ? raw.response_language : null,
    source_count: numberField(raw.source_count) ?? 0,
    processed_sources: numberField(raw.processed_sources) ?? 0,
    partial_sources: numberField(raw.partial_sources) ?? 0,
    unprocessed_count: numberField(raw.unprocessed_count) ?? 0,
    ...(unprocessed.length > 0 ? { unprocessed } : {}),
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
  }
}

export function parseMindMapSummaryPage(raw: unknown): ResearchPage<ResearchMindMapSummary> | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null
  const items = raw.items.map(parseMindMapSummary)
  if (items.some((item) => item === null)) return null
  const nextCursor = raw.next_cursor
  if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== 'string') {
    return null
  }
  return {
    items: items as ResearchMindMapSummary[],
    next_cursor: typeof nextCursor === 'string' ? nextCursor : null,
  }
}

/** POST 受理响应：缺 job_id 一律视为非法（不进入“已受理”状态）。 */
export function parseMindMapCreateResponse(raw: unknown): { job_id: string } | null {
  if (!isRecord(raw)) return null
  const jobId = stringField(raw.job_id)
  return jobId === null ? null : { job_id: jobId }
}

/** 失败码 → i18n key（未知码回落到通用生成失败，不展示猜测原因）。 */
const MIND_MAP_FAILURE_KEYS: Record<string, string> = {
  mind_map_model_unavailable: 'research.mindMapWorkspace.create.modelUnavailable',
  mind_map_model_not_external: 'research.mindMapWorkspace.create.modelNotExternal',
  mind_map_consent_required: 'research.mindMapWorkspace.create.consentRequired',
  mind_map_no_eligible_sources: 'research.mindMapWorkspace.create.noEligibleSources',
  mind_map_source_invalid: 'research.mindMapWorkspace.create.sourceInvalid',
  mind_map_budget_invalid: 'research.mindMapWorkspace.create.budgetInvalid',
  mind_map_not_enabled: 'research.mindMapWorkspace.create.disabled',
  mind_map_generation_failed: 'research.mindMapWorkspace.create.generationFailed',
}

export function mindMapFailureKey(code: string | null | undefined): string {
  if (typeof code !== 'string') return 'research.mindMapWorkspace.create.generationFailed'
  return MIND_MAP_FAILURE_KEYS[code] ?? 'research.mindMapWorkspace.create.generationFailed'
}

/** 详情读取失败码 → i18n key。 */
export function mindMapReadFailureKey(code: string | null | undefined): string {
  switch (code) {
    case 'mind_map_not_ready':
      return 'research.mindMapWorkspace.read.notReady'
    case 'mind_map_not_found':
    case 'mind_map_not_enabled':
      return 'research.mindMapWorkspace.read.notFound'
    case 'mind_map_version_unavailable':
      return 'research.mindMapWorkspace.reader.versionUnavailable'
    default:
      return 'research.mindMapWorkspace.read.readFailed'
  }
}
