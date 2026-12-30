/**
 * Research Gateway API（UI-02 + UI-03 合并，契约 v0 §6/§7/§8/§9/§10；
 * REQ-API-01/02、REQ-DIS-01/02/03、REQ-SRC-04）。
 *
 * 全部请求经 UI-01 `apiClient`——嵌入式模式下 baseURL 只指向 RDLens
 * Research Gateway（REQ-DEP-02），路径精确匹配白名单 §3.7，绝不带
 * `/api` 上游前缀，绝不触达 Open Notebook 原生 API。
 *
 * 契约要点（与后端 `research/router.py` 一致）：
 * - Source 只读（GET 列表/详情）；同步重试仅 Admin（UI-04），Owner 无入口；
 * - Note 保存永不触发 Embedding（REQ-DIS-01）：载荷仅 title/content；
 * - Transformation 仅 prompt-only（REQ-DIS-03）：载荷仅 name/
 *   prompt_template/model_id/scope，无 code/tool/url 字段；
 * - Transformation 运行只走 Gateway run 端点（REQ-DIS-02）；
 * - Search/Chat/Compare/Job 端点（UI-03，契约 §8.1–§8.3/§10）：Chat 为
 *   fetch SSE 流（Bearer=内存 Token、`Last-Event-ID` 重连、409/网络错误
 *   分类）；Compare/Job 为持久任务端点；
 * - 嵌入式模式必配 Gateway，未配置 fail-closed 抛错（REQ-DEP-02）。
 */

import { apiClient } from '@/lib/api/client'
import { getAuthToken } from '@/lib/auth-token'
import { isEmbeddedMode, getEmbeddedGatewayUrl } from '@/lib/embedded/config'
import { getResearchToken } from '@/lib/embedded/token-store'
import { parseSseFrame } from './sse'
import { parseSearchRecordDetail, parseSearchRecordListPage } from './search-records'
import {
  parseTopicOverviewResponse,
  type TopicOverviewCreateBody,
  type TopicOverviewWire,
} from './topic-overview'
import {
  STREAM_IDLE_TIMEOUT_MS,
  createAttemptSettlement,
  hasRetrySemanticsStatus,
  isHeartbeatComment,
  isSseContentType,
  type ResearchStreamEndReason,
} from './c05-stream-guard'
import type { C05Budget } from './c05-preview-gate'
import type { C05ResolvedScope } from './c05-scope-projection'
import type {
  EditorSaveRequestWire,
  ResearchChatRequest,
  ResearchCompareCreateRequest,
  ResearchCompareCreateResponse,
  ResearchCompareReportResponse,
  ResearchContextLevel,
  ResearchContextPreview,
  ResearchCoverageReportResponse,
  ResearchEgressConsentResponse,
  ResearchExecutionPreferences,
  ResearchJob,
  ResearchLongReportResponse,
  ResearchMindMapCreateRequest,
  ResearchMindMapCreateResponse,
  ResearchMindMapDocument,
  ResearchMindMapSummary,
  ResearchModelsResponse,
  ResearchPreviewContextLevel,
  ResearchSearchOutcome,
  ResearchSearchRecordDetail,
  ResearchSearchRecordPage,
  ResearchSearchRequest,
  ResearchSearchResponse,
  ResearchSourceRef,
  ResearchSseEvent,
  ResearchTokenUsage,
} from './types'
import type {
  ResearchCitation as ResearchCitationSnapshot,
} from '@/lib/types/research'
import type {
  ResearchExport,
  ResearchInsight,
  ResearchNote,
  ResearchNoteCapabilitiesProjection,
  ResearchPage,
  ResearchSaveFromResultRequest,
  ResearchSaveResultResponse,
  ResearchSource,
  ResearchSourceDetail,
  ResearchTransformation,
  TransformationResultRecord,
  TransformationRunResult,
} from '@/lib/types/research'
import { saveIdempotencyKey } from './save-idempotency'
import {
  CONTEXT_EXECUTION_HEADER,
  NOTE_CONTEXT_CONTRACT_VERSION,
  NOTE_CONTEXT_HEADER,
  SESSION_CONTRACT_HEADER,
  SESSION_CONTRACT_VERSION,
  parseSessionRef,
  type NoteContextSynthesisScope,
  type ResearchSessionRef,
} from './session-contract'
import {
  AUTO_READING_HEADER,
  AUTO_READING_VERSION,
  getAutoReadingMetaByIdempotencyKey,
  getAutoReadingMetaForLookup,
  parseClarificationStatus,
  parseLookupAutoReadingDetail,
  parsePreflightDiagnostic,
  parseReadingPlanMissing,
  parseUnresolvedStatus,
  recordAutoReadingOutcome,
  type AutoReadingMeta,
  type PreflightDiagnostic,
} from './chat-preflight'
import { CONTEXT_EXECUTION_CONTRACT } from './execution-state'
import type { WritingSubmissionRequest } from './notes/writing-types'
import { isNoteContextHandoffEnabled } from './note-context-handoff'

const researchPath = (projectId: string, ...segments: string[]): string =>
  `/v1/research/projects/${projectId}${segments.length > 0 ? `/${segments.join('/')}` : ''}`

/**
 * #1500 P10：长笔记上下文协商总开关（构建期默认开）。
 * P11 负责部署门控与 UI 入口；关闭时提交/查回/兑换都不携带协商头，
 * 服务端行为退回 P4 之前的「不感知」状态。
 */
let noteContextNegotiationEnabled = isNoteContextHandoffEnabled()

/** 仅测试用：切换协商头开关（生产构建经 P11 的部署门控决定）。 */
export function __setNoteContextNegotiationEnabledForTest(next: boolean): void {
  noteContextNegotiationEnabled = next
}

// ── Sources（契约 §6；只读；status: pending/ready/stale/failed） ──

export async function listSources(
  projectId: string,
  params: { cursor?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<ResearchPage<ResearchSource>> {
  const response = await apiClient.get<ResearchPage<ResearchSource>>(
    researchPath(projectId, 'sources'),
    { params, ...(signal ? { signal } : {}) },
  )
  return response.data
}

/**
 * 来源详情（Issue #1077 W2：宽屏阅读器精确版本读取）。
 *
 * `ref` 缺省 = 既有「按最新版读取」行为（既有调用零变化，不带 query 参数）；
 * 传 `ref` = 成对发送 `document_id`/`document_version`（服务端不成对/不一致
 * 返回 422 `source_ref_mismatch`，由 `useSourceMedia` 的版本护栏消费）。
 */
export async function getSource(
  projectId: string,
  sourceId: string,
  ref?: SourceDocumentRef,
): Promise<ResearchSourceDetail> {
  const response = await apiClient.get<ResearchSourceDetail>(
    researchPath(projectId, 'sources', sourceId),
    ref === undefined
      ? {}
      : {
          params: {
            document_id: ref.documentId,
            document_version: ref.documentVersion,
          },
        },
  )
  return response.data
}

// ── 来源媒体读路径（Issue #1011 D1-E 主单 §2.8；NORMATIVE 16） ──
//
// 页图/原文件都经既有 `apiClient`（自动 Bearer = 内存 Research Token）以
// `responseType: 'blob'` 获取：
// - URL 只用 `researchPath` + `encodeURIComponent`，**token 不得进入
//   URL/查询串**（评审 P-07/R01）；不使用第二套 axios 实例；
// - `document_id`/`document_version` 必须**成对**作为 query 参数（精确版本；
//   服务端不成对/不一致 → 422 source_ref_mismatch）；
// - 错误归一化为 `ResearchMediaError`（blob 响应体无法被通用 interceptor
//   解析，故在此读回 detail/code），供 §2.10 重试矩阵分类；
// - 所有格式均通过 blob + `<a download>` 打开（含 PDF；不 inline/不新标签页）。

/** 来源精确版本引用（两媒体端点的成对 query 参数，§2.3）。 */
export interface SourceDocumentRef {
  documentId: string
  documentVersion: string
}

/** 原文件 blob + 服务端 Content-Disposition 给出的文件名（可能缺失）。 */
export interface SourceFileBlob {
  blob: Blob
  filename: string | null
}

/**
 * 媒体读取错误（页图/原文件）：只暴露分类所需字段，原始响应体不外泄。
 *
 * `status === null` 表示网络错误/无响应；`code` 只来自服务端 error envelope
 * 的 `detail.code`（纯 detail 响应为 null）——**只有 410 + code
 * `source_access_restricted` 才表示撤权**（计划 §2.10/§2.12）。
 */
export class ResearchMediaError extends Error {
  readonly status: number | null
  readonly code: string | null
  readonly detail: string | null

  constructor(status: number | null, code: string | null, detail: string | null) {
    super(`research media request failed (status=${status ?? 'none'})`)
    this.name = 'ResearchMediaError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

/** 类型守卫：区分媒体读错误与其它异常（调用方按 §2.10 分类）。 */
export function isResearchMediaError(value: unknown): value is ResearchMediaError {
  return value instanceof ResearchMediaError
}

/** 读取 blob 响应体文本（jsdom 的 Blob 无 `.text()`：回退 FileReader）。 */
async function readBlobText(blob: Blob): Promise<string> {
  const withText = blob as Blob & { text?: () => Promise<string> }
  if (typeof withText.text === 'function') {
    return withText.text()
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
      reader.onerror = () => reject(reader.error ?? new Error('blob read failed'))
      reader.readAsText(blob)
    })
  }
  return ''
}

function parseEnvelopeDetail(detail: unknown): { code: string | null; detail: string | null } {
  if (detail === null || detail === undefined) return { code: null, detail: null }
  if (typeof detail === 'string') return { code: null, detail }
  if (typeof detail === 'object' && !Array.isArray(detail)) {
    const record = detail as { code?: unknown; message?: unknown }
    const code = typeof record.code === 'string' && record.code.length > 0 ? record.code : null
    // envelope 的 message 是人类可读文案，不是分类依据：只有纯 detail
    // 响应才把文案交给 §2.10 分类（避免 envelope 文案被当成位置/格式判定）。
    const text = code === null && typeof record.message === 'string' && record.message.length > 0
      ? record.message
      : null
    return { code, detail: text }
  }
  return { code: null, detail: null }
}

/** 从（可能是 blob 的）错误响应体解析 `detail.code` / 纯字符串 `detail`。 */
async function readMediaErrorPayload(
  data: unknown,
): Promise<{ code: string | null; detail: string | null }> {
  let payload: unknown = data
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    try {
      const text = await readBlobText(data)
      payload = text.length > 0 ? JSON.parse(text) : null
    } catch {
      return { code: null, detail: null }
    }
  } else if (typeof data === 'string') {
    try {
      payload = JSON.parse(data)
    } catch {
      return { code: null, detail: null }
    }
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { code: null, detail: null }
  }
  return parseEnvelopeDetail((payload as { detail?: unknown }).detail)
}

/** axios 错误（含 blob 响应体）→ ResearchMediaError（不吞掉 code/detail）。 */
async function toResearchMediaError(error: unknown): Promise<ResearchMediaError> {
  if (error instanceof ResearchMediaError) return error
  const response = (error as { response?: { status?: unknown; data?: unknown } } | null)
    ?.response
  if (response === undefined || response === null) {
    return new ResearchMediaError(null, null, null)
  }
  const status = typeof response.status === 'number' ? response.status : null
  const { code, detail } = await readMediaErrorPayload(response.data)
  return new ResearchMediaError(status, code, detail)
}

/** Content-Disposition → 文件名（优先 RFC 5987 `filename*`，回落 ASCII `filename`）。 */
export function parseContentDispositionFilename(
  header: string | null | undefined,
): string | null {
  if (typeof header !== 'string' || header.length === 0) return null
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)
  if (extended !== null) {
    try {
      return decodeURIComponent(extended[1].trim())
    } catch {
      // 非法百分号编码：回落到 ASCII filename（不猜测文件名）
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(header) ?? /filename\s*=\s*([^;]+)/i.exec(header)
  if (plain === null) return null
  const value = plain[1].trim()
  return value.length > 0 ? value : null
}

/**
 * 来源页图（仅 pdf/ppt；§2.6）。返回 blob（`image/jpeg`）；调用方创建对象
 * URL 用于 `<img>` 并在替换/卸载时 `URL.revokeObjectURL`。
 */
export async function getSourcePageImage(
  projectId: string,
  sourceId: string,
  pageIdx: number,
  ref: SourceDocumentRef,
): Promise<Blob> {
  try {
    const response = await apiClient.get<Blob>(
      researchPath(
        projectId,
        'sources',
        encodeURIComponent(sourceId),
        'pages',
        String(pageIdx),
        'image',
      ),
      {
        params: {
          document_id: ref.documentId,
          document_version: ref.documentVersion,
        },
        responseType: 'blob',
      },
    )
    return response.data
  } catch (error) {
    throw await toResearchMediaError(error)
  }
}

/**
 * 来源原文件（§2.6：全部格式均 attachment/下载，含 PDF）。
 *
 * 文件名来自服务端 Content-Disposition（RFC 5987 优先）；缺失时由调用方用
 * `source_type` 推导扩展名回退（不伪造路径）。
 */
export async function getSourceFile(
  projectId: string,
  sourceId: string,
  ref: SourceDocumentRef,
): Promise<SourceFileBlob> {
  try {
    const response = await apiClient.get<Blob>(
      researchPath(projectId, 'sources', encodeURIComponent(sourceId), 'file'),
      {
        params: {
          document_id: ref.documentId,
          document_version: ref.documentVersion,
        },
        responseType: 'blob',
      },
    )
    const headers = response.headers as Record<string, unknown> | undefined
    const disposition = headers?.['content-disposition']
    return {
      blob: response.data,
      filename: parseContentDispositionFilename(
        typeof disposition === 'string' ? disposition : null,
      ),
    }
  } catch (error) {
    throw await toResearchMediaError(error)
  }
}


// ── Notes（契约 §7.1；Owner 写 / Admin 403 服务端强制） ──

export interface CreateNoteInput {
  title: string
  content: string
}

export interface UpdateNoteInput {
  title?: string
  content?: string
}

export async function listNotes(
  projectId: string,
  params: { q?: string; cursor?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<ResearchPage<ResearchNote>> {
  const response = await apiClient.get<ResearchPage<ResearchNote>>(
    researchPath(projectId, 'notes'),
    { params, ...(signal ? { signal } : {}) },
  )
  return response.data
}

export async function createNote(
  projectId: string,
  input: CreateNoteInput,
): Promise<ResearchNote> {
  const response = await apiClient.post<ResearchNote>(
    researchPath(projectId, 'notes'),
    input,
  )
  return response.data
}

export async function updateNote(
  projectId: string,
  noteId: string,
  input: UpdateNoteInput,
): Promise<ResearchNote> {
  const response = await apiClient.patch<ResearchNote>(
    researchPath(projectId, 'notes', noteId),
    input,
  )
  return response.data
}

export async function deleteNote(projectId: string, noteId: string): Promise<void> {
  await apiClient.delete(researchPath(projectId, 'notes', noteId))
}

// ── Insights（契约 §7.2；manual 用户提供 / ai 携带已批准 model_id） ──

export interface CreateInsightInput {
  title: string
  content: string
  insight_type: 'ai' | 'manual'
  model_id?: string | null
}

export async function listInsights(
  projectId: string,
  params: { insight_type?: string; cursor?: string; limit?: number } = {},
): Promise<ResearchPage<ResearchInsight>> {
  const response = await apiClient.get<ResearchPage<ResearchInsight>>(
    researchPath(projectId, 'insights'),
    { params },
  )
  return response.data
}

export async function createInsight(
  projectId: string,
  input: CreateInsightInput,
): Promise<ResearchInsight> {
  const response = await apiClient.post<ResearchInsight>(
    researchPath(projectId, 'insights'),
    input,
  )
  return response.data
}

// ── Transformations（契约 §7.3；prompt-only，REQ-DIS-03） ──

export interface CreateTransformationInput {
  name: string
  prompt_template: string
  model_id: string
  scope: 'admin_template' | 'project_private'
}

export async function listTransformations(
  projectId: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<ResearchPage<ResearchTransformation>> {
  const response = await apiClient.get<ResearchPage<ResearchTransformation>>(
    researchPath(projectId, 'transformations'),
    { params },
  )
  return response.data
}

export async function createTransformation(
  projectId: string,
  input: CreateTransformationInput,
): Promise<ResearchTransformation> {
  const response = await apiClient.post<ResearchTransformation>(
    researchPath(projectId, 'transformations'),
    input,
  )
  return response.data
}

export async function runTransformation(
  projectId: string,
  transformationId: string,
  input: {
    source_ids: string[]
    note_ids: string[]
    model_id: string
    /** RWV2-35（RDLens 迁移 v9）：admin 双语模板显式选中的变体语言；
     *  仅当 UI 语言选择器选中时发送；单 prompt（project/legacy）不发——
     *  服务端按 content 检测。缺省 = 服务端默认（admin 双语无指令 → en）。 */
    response_language?: 'zh' | 'en'
  },
  options: { idempotencyKey?: string } = {},
): Promise<TransformationRunResult> {
  // v1 契约（Phase 6，`contract_v1_enabled`）：无 X-Research-Contract/
  // Idempotency-Key → 426/422。Rerun 为新建派发，每次必须生成新幂等键
  //（复用旧 key 会被后端幂等重放/409，不会新建结果）。
  const idempotencyKey = options.idempotencyKey ?? newIdempotencyKey()
  const response = await apiClient.post<TransformationRunResult>(
    researchPath(projectId, 'transformations', transformationId, 'run'),
    input,
    {
      headers: {
        'X-Research-Contract': 'v1',
        'Idempotency-Key': idempotencyKey,
      },
    },
  )
  return response.data
}

// ── Transformation Result 历史（RWV2-20 / Issue #330；只读，Owner/Admin） ──

/** 分页列出 Transformation Result 历史（服务端 keyset cursor；list 项含完整输出）。 */
export async function listTransformationResults(
  projectId: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<ResearchPage<TransformationResultRecord>> {
  const response = await apiClient.get<ResearchPage<TransformationResultRecord>>(
    researchPath(projectId, 'transformation-results'),
    { params },
  )
  return response.data
}

/** 读取单条 Transformation Result 详情（非法/不存在/跨项目 → 后端 404 非泄露）。 */
export async function getTransformationResult(
  projectId: string,
  resultId: string,
): Promise<TransformationResultRecord> {
  const response = await apiClient.get<TransformationResultRecord>(
    researchPath(projectId, 'transformation-results', resultId),
  )
  return response.data
}

// ── Save-as-Insight/Note（RWV2-22 / Issue #331；RWV2-23 / Issue #43 消费） ──

/**
 * 把已持久化的 Search/Chat/Transformation 结果显式保存为 Insight 或 Note。
 *
 * - 只发送 origin_kind/origin_id/destination_kind/可选 title（extra=forbid
 *   域：正文/Citation/provenance 由服务端从项目内持久源解析，不信任客户端）；
 * - 幂等键默认取确定性键（saveIdempotencyKey，D3）：同一逻辑保存恒同 key，
 *   服务端重放返回原 artifact（200）；调用方仅在测试/特殊重放场景显式覆盖；
 * - 返回 note/insight detail 视图（含 citations + provenance），按
 *   `note_id`/`insight_id` 判别目标类型。
 */
export async function saveResultFromResult(
  projectId: string,
  request: ResearchSaveFromResultRequest,
  options: { idempotencyKey?: string } = {},
): Promise<ResearchSaveResultResponse> {
  const title = request.title?.trim()
  // 空白 title 视为未提供（与后端 L5 语义一致）；>128 截断防御（后端上限）。
  const body = title
    ? { ...request, title: title.slice(0, 128) }
    : {
        origin_kind: request.origin_kind,
        origin_id: request.origin_id,
        destination_kind: request.destination_kind,
      }
  const idempotencyKey =
    options.idempotencyKey ??
    saveIdempotencyKey(
      projectId,
      request.origin_kind,
      request.origin_id,
      request.destination_kind,
    )
  const response = await apiClient.post<ResearchSaveResultResponse>(
    researchPath(projectId, 'save-result'),
    body,
    {
      headers: {
        'X-Research-Contract': 'v1',
        'Idempotency-Key': idempotencyKey,
      },
    },
  )
  return response.data
}

// ── 导出（契约 §7.4；Owner/Admin 均可，均审计） ──

export const EXPORT_ARTIFACTS = 'note,insight,transformation_result,report'

export async function createExport(projectId: string): Promise<ResearchExport> {
  const response = await apiClient.get<ResearchExport>(researchPath(projectId, 'export'), {
    params: { artifacts: EXPORT_ARTIFACTS },
  })
  return response.data
}

/** 下载导出文件（经 Gateway 鉴权；下载路径来自 export.download_url）。 */
export async function downloadExport(projectId: string, downloadUrl: string): Promise<Blob> {
  const response = await apiClient.get<Blob>(downloadUrl, { responseType: 'blob' })
  return response.data
}

// ── Search / Chat / Compare / Jobs（UI-03，契约 §8.1–§8.3/§10） ──

export const RESEARCH_API_PREFIX = '/v1/research/projects'

/** 嵌入式模式必配 Gateway；未配置或非嵌入式 → fail-closed 抛错 */
export function requireResearchGateway(): string {
  if (!isEmbeddedMode()) {
    throw new Error('research workspace requires embedded mode')
  }
  const url = getEmbeddedGatewayUrl()
  if (!url) {
    throw new Error('NEXT_PUBLIC_RD_GATEWAY_URL is not configured for embedded mode')
  }
  return url
}

export function buildResearchUrl(projectId: string, path: string): string {
  return `${RESEARCH_API_PREFIX}/${encodeURIComponent(projectId)}${path}`
}

/** 当前请求使用的 Bearer Token（嵌入式取内存 Research Token） */
export function researchBearerToken(): string | null {
  return isEmbeddedMode() ? getResearchToken() : getAuthToken()
}

export async function search(
  projectId: string,
  request: ResearchSearchRequest,
): Promise<ResearchSearchResponse> {
  const response = await apiClient.post<ResearchSearchResponse>(
    researchPath(projectId, 'search'),
    request,
  )
  return response.data
}

// ── Contract v1（Issue #200 Phase 2b，§14.2/§14.3） ──

/** v1 幂等键：每次用户发起的新执行一个键；重试同一请求复用同键。 */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `ui-${crypto.randomUUID()}`
  }
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * #358：从 axios/网络错误中解析后端结构化 `detail.code` / `detail.message`
 * （FastAPI HTTPException 的 detail 对象形态）。解析失败返回双 null，调用方
 * 兜底用原始 error.message——用户不再看到无解释的通用 Axios 503。
 *
 * 兼容形态：
 * - `{ detail: { code, message } }`——#358 后端结构化错误；
 * - `{ detail: 'string' }`——纯字符串 detail；
 * - `{ detail: { message } }`——对象但无 code。
 */
export interface ResearchApiErrorDetail {
  code: string | null
  message: string | null
}

export function researchApiErrorDetail(error: unknown): ResearchApiErrorDetail {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data
  const detail = (data as { detail?: unknown } | null)?.detail
  if (typeof detail === 'string' && detail) {
    return { code: null, message: detail }
  }
  if (typeof detail === 'object' && detail !== null) {
    const code = (detail as { code?: unknown }).code
    const message = (detail as { message?: unknown }).message
    return {
      code: typeof code === 'string' && code ? code : null,
      message: typeof message === 'string' && message ? message : null,
    }
  }
  return { code: null, message: null }
}

/**
 * Issue #1046 PR4（D4）：`GET /models` 的 Note 编辑能力加性键（原始
 * snake_case）。既有调用方仍按 `ResearchModelsResponse` 消费，行为不变；
 * 只有 Note 能力读取方（`use-note-capabilities.ts`）需要这些键。
 *
 * 归一/校验不在本层：原始值保持 `unknown`，由消费方 fail-closed 解析，
 * 避免把畸形能力值当成可用。
 */
export type ResearchModelsWithNoteCapabilities = ResearchModelsResponse & {
  capabilities?: NonNullable<ResearchModelsResponse['capabilities']> &
    ResearchNoteCapabilitiesProjection
}

export async function listModels(
  projectId: string,
): Promise<ResearchModelsWithNoteCapabilities> {
  const response = await apiClient.get<ResearchModelsWithNoteCapabilities>(
    researchPath(projectId, 'models'),
  )
  return response.data
}

export async function getExecutionPreferences(
  projectId: string,
): Promise<ResearchExecutionPreferences> {
  const response = await apiClient.get<ResearchExecutionPreferences>(
    researchPath(projectId, 'execution-preferences'),
  )
  return response.data
}

/**
 * #243 GMOD：PATCH 部分更新输入——只携带请求实际出现的字段。保存模型
 * 只 PATCH preferred_model_id；保存 Search 上下文只 PATCH
 * default_context_level（互不覆盖，计划 §6.1）。显式 `null` 表示清除
 * 模型选择（后端区分字段缺失与显式 null）。
 */
export interface PatchExecutionPreferencesInput {
  preferred_model_id?: string | null
  default_context_level?: ResearchExecutionPreferences['default_context_level']
}

export async function patchExecutionPreferences(
  projectId: string,
  input: PatchExecutionPreferencesInput,
): Promise<ResearchExecutionPreferences> {
  const response = await apiClient.patch<ResearchExecutionPreferences>(
    researchPath(projectId, 'execution-preferences'),
    input,
  )
  return response.data
}

export type ResearchContextPreviewRequest = {
  context_level: ResearchPreviewContextLevel
  source_ids: string[]
  note_ids: string[]
  question: string
  /** #243 GMOD §6.7：新正式前端 required——始终发送 confirmed global model */
  model_id: string
}

/**
 * PR5（R2-M10/D-12）：只读 C-05 Preview（#748 实际响应形状，主仓
 * `50c6e415` 的 `c05_preview_response` schema）。
 * 服务端 preview_supported=false 时以 503 c05_entry_not_ready 拒绝——
 * 调用方 catch 后 budget=null（D-12：缺失不阻断、显示"未经预览校验"）。
 * 只读约束：无 Generation/Job/配额预留/模型调用/检索。
 */
export interface C05PreviewAvailability {
  source_versions: number | null
  chunks: number | null
  requested_notes: number | null
  nonempty_notes: number | null
}

export interface C05PreviewResponse {
  scope_contract_version: 'c05-v1'
  resolved_scope: C05ResolvedScope
  availability: C05PreviewAvailability
  budget: C05Budget
  execution_hint: 'interactive' | 'background_job' | null
  needs_consent: boolean
  /** 上下文 warnings（非范围投影 warnings；#748 实际为稳定码字符串数组）。 */
  warnings: string[]
}

export async function fetchC05Preview(
  projectId: string,
  request: {
    entry: 'search'
    question: string
    model_id: string
    context_level: string
    source_scope: { mode: 'all' | 'selected' | 'single'; source_ids: string[]; single_source_id: string | null }
    note_ids: string[]
  },
): Promise<C05PreviewResponse> {
  const response = await apiClient.post<C05PreviewResponse>(
    researchPath(projectId, 'context-preview'),
    request,
    { headers: { 'X-Research-Contract': 'c05-v1' } },
  )
  return response.data
}

export async function fetchContextPreview(
  projectId: string,
  request: ResearchContextPreviewRequest,
): Promise<ResearchContextPreview> {
  const response = await apiClient.post<ResearchContextPreview>(
    researchPath(projectId, 'context-preview'),
    request,
  )
  return response.data
}

/** Issue #202 Phase 3b：Workspace 外发确认（§6.3/§14.2 用户侧端点）。 */

export async function getExternalEgressConsent(
  projectId: string,
): Promise<ResearchEgressConsentResponse> {
  const response = await apiClient.get<ResearchEgressConsentResponse>(
    researchPath(projectId, 'external-egress-consent'),
  )
  return response.data
}

export async function acknowledgeExternalEgressConsent(
  projectId: string,
): Promise<ResearchEgressConsentResponse> {
  const response = await apiClient.post<ResearchEgressConsentResponse>(
    researchPath(projectId, 'external-egress-consent'),
    {},
  )
  return response.data
}

export async function revokeExternalEgressConsent(
  projectId: string,
): Promise<ResearchEgressConsentResponse> {
  const response = await apiClient.delete<ResearchEgressConsentResponse>(
    researchPath(projectId, 'external-egress-consent'),
  )
  return response.data
}

/**
 * v1 Search：发送契约头并按 HTTP status + Content-Type 判别分支。
 *
 * §14.3：status 与 Content-Type 双条件——200 application/json =
 * direct 结果；202 application/json = 后台 Job 受理（generation_id/
 * job_id）。非 JSON 的 2xx（反代错误页等）fail-closed 抛错，不猜测。
 */
export async function searchV1(
  projectId: string,
  request: ResearchSearchRequest,
  options: { idempotencyKey?: string; contract?: 'v1' | 'c05-v1' } = {},
): Promise<ResearchSearchOutcome> {
  // 幂等键由调用方决定复用策略；未提供时本次请求生成新键
  const idempotencyKey = options.idempotencyKey ?? newIdempotencyKey()
  // PR5（B3）：契约头显式分支——C-05 请求必须携带 c05-v1 头；旧分支 v1 不变
  const contract = options.contract ?? 'v1'
  const response = await apiClient.post<ResearchSearchResponse>(
    researchPath(projectId, 'search'),
    request,
    {
      headers: {
        'X-Research-Contract': contract,
        'Idempotency-Key': idempotencyKey,
      },
    },
  )
  const contentType = String(
    (response.headers?.['content-type'] as string | undefined) ?? '',
  )
  if (!contentType.includes('application/json')) {
    throw new Error(
      `unexpected search response content-type: ${contentType || 'none'}`,
    )
  }
  if (response.status === 200) {
    return { kind: 'direct', result: response.data }
  }
  if (response.status === 202) {
    const body = response.data as Partial<ResearchSearchResponse> & {
      generation_id?: string
      job_id?: string | null
      status?: string
    }
    return {
      kind: 'background',
      generation_id: String(body.generation_id ?? ''),
      job_id: body.job_id ?? null,
      status: String(body.status ?? 'queued'),
      // §3.3：202 与 200 同一投影——**不得**在这里裁掉（评审 MEDIUM-7）
      scope_contract_version: (body as Record<string, unknown>).scope_contract_version,
      resolved_scope: (body as Record<string, unknown>).resolved_scope,
    }
  }
  throw new Error(`unexpected search response status: ${response.status}`)
}

// ── 搜索记录回访（Issue #1014 / D1-F 主单；只读，Owner 专属） ──

/**
 * 搜索记录列表（`GET .../search-records`，服务端 keyset cursor）。
 *
 * 列表保持 `d1f-search-record-list-v1`：不含来源身份/片段/conclusion；
 * 容错解析由 `./search-records` 承担（未知枚举/缺失键不崩溃、不伪造）。
 */
export async function listSearchRecords(
  projectId: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<ResearchSearchRecordPage> {
  const response = await apiClient.get<unknown>(
    researchPath(projectId, 'search-records'),
    { params },
  )
  return parseSearchRecordListPage(response.data)
}

/**
 * 搜索记录详情（`GET .../search-records/{record_id}`）。
 *
 * completed = `d1f-search-record-v2`（v1 键 + result_available/hits/citations），
 * no_hit = v1 + 可选 model，no_generation/failed = v1 原样；解析器归一化
 * 可选键（缺失 → null，UI 不渲染 v2 分区）并做受限 fail-closed。
 */
export async function getSearchRecord(
  projectId: string,
  recordId: string,
): Promise<ResearchSearchRecordDetail> {
  const response = await apiClient.get<unknown>(
    researchPath(projectId, 'search-records', recordId),
  )
  return parseSearchRecordDetail(response.data)
}

// ── 主题概览（Issue #1016 / D1-G 主单；POST 生成/更新，GET 回访） ──
//
// 两个端点同路径 `/v1/research/projects/{project_id}/topic-overview`：
// - POST 是**有界单次**执行（无 202/Job 分支），成功只有 200 JSON；
// - GET 是 Owner 专属回访，无概览时 404 `topic_overview_not_found` 属空态；
// - 错误 envelope 沿用既有 `{detail:{code,message}}`，由 `researchApiErrorDetail`
//   与既有错误对象消费（未启用/存储不可用等照常抛出，不降级为空态）。

/**
 * 回访主题概览（`GET .../topic-overview`）。
 *
 * - 404 + `topic_overview_not_found` → `null`（**空态，不算 error**）；
 * - 其它 404（项目不可见/非 Owner）、503（未启用/存储不可用）、403 等照常
 *   抛出——不把故障伪装成「未生成」；
 * - 200 畸形体（缺核心身份键）→ 抛错（fail-closed）：解析器返回 `null`
 *   只用于「非响应形状」，`getTopicOverview` 的 `null` 只表示服务端明确说
 *   「没有概览」。
 */
export async function getTopicOverview(
  projectId: string,
  options: { signal?: AbortSignal } = {},
): Promise<TopicOverviewWire | null> {
  try {
    const response = await apiClient.get<unknown>(
      researchPath(projectId, 'topic-overview'),
      options.signal ? { signal: options.signal } : {},
    )
    const overview = parseTopicOverviewResponse(response.data)
    if (overview === null) throw new Error('invalid_topic_overview_response')
    return overview
  } catch (error) {
    const status = (error as { response?: { status?: unknown } } | null)
      ?.response?.status
    if (status === 404 && researchApiErrorDetail(error).code === 'topic_overview_not_found') {
      return null
    }
    throw error
  }
}

/**
 * 生成/更新主题概览（`POST .../topic-overview`）。
 *
 * - 必须携带 `X-Research-Contract: c05-v1` 与 `Idempotency-Key`（键由调用方
 *   每次新生成；409 `topic_overview_scope_exceeds_limit` 后用户手动重试时
 *   必须换新键——不自动重试）；
 * - 无 202/Job 分支：成功即 200 JSON wire；畸形/非法体 fail-closed 抛错；
 * - 请求体由 `topic-overview.buildTopicOverviewRequest` 构造（含 `focus`、
 *   不含 `query`，`source_scope` 唯一真源来自 `useResearchScope()`）。
 */
export async function createTopicOverview(
  projectId: string,
  body: TopicOverviewCreateBody,
  options: { idempotencyKey: string; signal?: AbortSignal },
): Promise<TopicOverviewWire> {
  const response = await apiClient.post<unknown>(
    researchPath(projectId, 'topic-overview'),
    body,
    {
      headers: {
        'X-Research-Contract': 'c05-v1',
        'Idempotency-Key': options.idempotencyKey,
      },
      ...(options.signal ? { signal: options.signal } : {}),
    },
  )
  const overview = parseTopicOverviewResponse(response.data)
  if (overview === null) throw new Error('invalid_topic_overview_response')
  return overview
}

export async function createCompare(
  projectId: string,
  request: ResearchCompareCreateRequest,
  options: { idempotencyKey?: string; contract?: 'v1' | 'c05-v1' } = {},
): Promise<ResearchCompareCreateResponse> {
  // #238：v1 契约（Phase 6 锁死：无头/无幂等键 → 426/422）。
  // #1017：C05 声明范围分支显式带 `X-Research-Contract: c05-v1`，**不混用**
  // legacy `v1`（头/载荷不匹配会被服务端 422 `scope_header_payload_mismatch`；
  // 也禁止把 C05 请求静默降级成 legacy）。默认值保持既有 `v1` 逐字节不变。
  const idempotencyKey = options.idempotencyKey ?? newIdempotencyKey()
  const response = await apiClient.post<ResearchCompareCreateResponse>(
    researchPath(projectId, 'compare', 'jobs'),
    request,
    {
      headers: {
        'X-Research-Contract': options.contract ?? 'v1',
        'Idempotency-Key': idempotencyKey,
      },
    },
  )
  return response.data
}

export async function getJob(projectId: string, jobId: string): Promise<ResearchJob> {
  const response = await apiClient.get<ResearchJob>(
    researchPath(projectId, 'jobs', jobId),
    // #1502 P7（复审 Med）：Job 详情是执行事实的第二读面——不挂协商头时
    // 后端按「未记录」返回，Job 卡会恒显示「未知（未记录）」。只挂执行
    // 事实头，不借用 session 头（Job 不是会话读面）。
    { headers: executionFactsHeaders },
  )
  return response.data
}

// ── #1482 思维导图（后端 PR1 只读/生成 API） ──

/**
 * 创建思维导图 Job（202）。
 *
 * - 幂等键由调用方在**一次用户发起**内保持稳定（重试/consent 确认复用同键），
 *   新的生成必须换新键；
 * - 请求体只含已解析的 `source_ids`、模型与可选 focus/语言；服务端在受理
 *   时点解析版本/资格，前端不自行补来源；
 * - 响应缺 `job_id` 按非法处理（不进入“已受理”状态）。
 */
export async function createMindMap(
  projectId: string,
  body: ResearchMindMapCreateRequest,
  options: { idempotencyKey: string; signal?: AbortSignal },
): Promise<ResearchMindMapCreateResponse> {
  const response = await apiClient.post<ResearchMindMapCreateResponse>(
    researchPath(projectId, 'mind-maps', 'jobs'),
    body,
    {
      headers: {
        'X-Research-Contract': 'v1',
        'Idempotency-Key': options.idempotencyKey,
      },
      ...(options.signal ? { signal: options.signal } : {}),
    },
  )
  return response.data
}

/** 历史导图列表（只含已完成/部分完成 Artifact；keyset 游标）。 */
export async function listMindMaps(
  projectId: string,
  params: { cursor?: string; limit?: number } = {},
  signal?: AbortSignal,
): Promise<ResearchPage<ResearchMindMapSummary>> {
  const response = await apiClient.get<ResearchPage<ResearchMindMapSummary>>(
    researchPath(projectId, 'mind-maps'),
    { params, ...(signal ? { signal } : {}) },
  )
  return response.data
}

/** 单份导图文档（只读；完成后不可变）。 */
export async function getMindMap(
  projectId: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<ResearchMindMapDocument> {
  const response = await apiClient.get<ResearchMindMapDocument>(
    researchPath(projectId, 'mind-maps', jobId),
    signal ? { signal } : {},
  )
  return response.data
}

/**
 * 精确版本的导图来源详情（页面用）。
 *
 * 必须成对携带 `doc_id`/`doc_version`；服务端按**当时引用的版本**读取，
 * 版本退役/不一致 → 410 `mind_map_version_unavailable`，**不回退最新版**。
 */
export async function getMindMapSourceDocument(
  projectId: string,
  jobId: string,
  sourceId: string,
  ref: SourceDocumentRef,
  signal?: AbortSignal,
): Promise<ResearchSourceDetail> {
  const response = await apiClient.get<ResearchSourceDetail>(
    researchPath(
      projectId,
      'mind-maps',
      jobId,
      'sources',
      encodeURIComponent(sourceId),
      'document',
    ),
    {
      params: {
        doc_id: ref.documentId,
        doc_version: ref.documentVersion,
      },
      ...(signal ? { signal } : {}),
    },
  )
  return response.data
}

/** 精确版本的导图来源页图（blob；错误归一化为 `ResearchMediaError`）。 */
export async function getMindMapSourcePageImage(
  projectId: string,
  jobId: string,
  sourceId: string,
  pageIdx: number,
  ref: SourceDocumentRef,
): Promise<Blob> {
  try {
    const response = await apiClient.get<Blob>(
      researchPath(
        projectId,
        'mind-maps',
        jobId,
        'sources',
        encodeURIComponent(sourceId),
        'pages',
        String(pageIdx),
      ),
      {
        params: {
          doc_id: ref.documentId,
          doc_version: ref.documentVersion,
        },
        responseType: 'blob',
      },
    )
    return response.data
  } catch (error) {
    throw await toResearchMediaError(error)
  }
}

/**
 * 项目内 Job 列表（Issue #311：跨设备恢复查看；RDLens 后端 keyset
 * 分页 created_at DESC）。读端点：与 getJob/listNotes 同款，不发
 * X-Research-Contract v1 头。恢复/刷新路径调用方传 limit=100 拉满
 * 服务端单页上限（老的非终态任务不掉出第一页）。
 */
export async function listJobs(
  projectId: string,
  params: { cursor?: string; limit?: number } = {},
): Promise<ResearchPage<ResearchJob>> {
  const response = await apiClient.get<ResearchPage<ResearchJob>>(
    researchPath(projectId, 'jobs'),
    { params },
  )
  return response.data
}

export async function cancelJob(projectId: string, jobId: string): Promise<void> {
  await apiClient.post(researchPath(projectId, 'jobs', jobId, 'cancel'))
}

// ── Coverage（COV-08 §12.1/§12.2；COV-09 UI 消费） ──

/** all_selected 提交响应：202 JSON（Generation/Job 标识，不走 SSE） */
export interface CoverageChatResponse {
  generation_id: string
  job_id: string
  status: string
  session_id: string
}

/**
 * #602 第三批 PR-5b（DESIGN §9.6）：Coverage 受理必须是真实的 **202 +
 * generation/job 标识**。非 202（含通用 200 兜底）都不得进入“已受理”状态，
 * 否则调用方会错误清空本地 Coverage 输入。
 */
export class CoverageAcceptanceError extends Error {
  readonly code = 'coverage_acceptance_invalid' as const

  constructor(message: string) {
    super(message)
    this.name = 'CoverageAcceptanceError'
  }
}

const isValidGenerationId = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:gen|s)_[A-Za-z0-9._:-]+$/.test(value)

const isValidJobId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

/**
 * all_selected 提交：POST /chat 携带 synthesis_scope，202 返回持久
 * research_coverage Job 标识。幂等键每次用户发起新覆盖任务一个键
 * （同键同参数可重入，同键改参 409）。
 */
export async function createCoverageChat(
  projectId: string,
  request: {
    query: string
    /** 旧 v1：显式集合；C-05 分支禁用（改走 source_scope，且恒空 note_ids） */
    source_ids?: string[]
    note_ids?: string[]
    model_id: string
    session_id?: string
    synthesis_scope: 'all_selected'
    /** PR5/R1-H7：C-05 分支载荷（仅 c05-v1 契约头携带） */
    source_scope?: {
      mode: 'all' | 'selected' | 'single'
      source_ids: string[]
      single_source_id: string | null
    }
  },
  idempotencyKey: string,
  options: { contract?: 'v1' | 'c05-v1' } = {},
): Promise<CoverageChatResponse> {
  const response = await apiClient.post<CoverageChatResponse>(
    researchPath(projectId, 'chat'),
    request,
    {
      headers: {
        // R1-H7：契约头显式分支（能力就绪 → c05-v1；缺省 v1 不变）
        'X-Research-Contract': options.contract ?? 'v1',
        'Idempotency-Key': idempotencyKey,
      },
    },
  )
  if (response.status !== 202) {
    throw new CoverageAcceptanceError(
      `coverage submission was not accepted (status ${response.status})`,
    )
  }
  const accepted = response.data
  if (!isValidGenerationId(accepted?.generation_id) || !isValidJobId(accepted?.job_id)) {
    throw new CoverageAcceptanceError(
      'coverage acceptance is missing a valid generation or job identifier',
    )
  }
  return accepted
}

/** 最终报告 + Citation snapshot + 固定 snapshot（仅 render_report 完成后可读） */
export async function getCoverageReport(
  projectId: string,
  jobId: string,
): Promise<ResearchCoverageReportResponse> {
  const response = await apiClient.get<ResearchCoverageReportResponse>(
    researchPath(projectId, 'jobs', jobId, 'report'),
  )
  return response.data
}

/**
 * #307：deep_compare Job 最终报告读取（与 coverage 共用
 * GET /jobs/{id}/report 端点，后端按 job_type 分支返回）。
 * 仅 completed 且 result_ref 指向报告 Artifact 可读；
 * 未完成/Artifact 不可读 → 409 report_unavailable。
 */
export async function getCompareReport(
  projectId: string,
  jobId: string,
): Promise<ResearchCompareReportResponse> {
  const response = await apiClient.get<ResearchCompareReportResponse>(
    researchPath(projectId, 'jobs', jobId, 'report'),
  )
  return response.data
}

/**
 * #1442：`research_long` / `research_extra_long` Job 最终报告读取
 * （与 compare/coverage 共用 GET /jobs/{id}/report 端点，后端按 job_type
 * 分支返回；长研究分支在 #307 形状上追加 `citations_recorded`）。
 * 仅 completed 且 result_ref 指向报告 Artifact 可读；未完成/Artifact
 * 不可读 → 409 `research_report_unavailable`，撤权/无法核验 → 410。
 */
export async function getLongReport(
  projectId: string,
  jobId: string,
): Promise<ResearchLongReportResponse> {
  const response = await apiClient.get<ResearchLongReportResponse>(
    researchPath(projectId, 'jobs', jobId, 'report'),
  )
  return response.data
}

/**
 * outcome_unknown 显式人工重试（§12.2）：确认计费风险后创建新 run。
 * 必须使用新幂等键（复用旧键 → 409）。
 */
export async function retryCoverageJob(
  projectId: string,
  jobId: string,
  idempotencyKey: string,
): Promise<CoverageChatResponse & { retry_of_generation_id?: string }> {
  const response = await apiClient.post<
    CoverageChatResponse & { retry_of_generation_id?: string }
  >(
    researchPath(projectId, 'jobs', jobId, 'retry'),
    { confirm_billing_risk: true },
    {
      headers: {
        'X-Research-Contract': 'v1',
        'Idempotency-Key': idempotencyKey,
      },
    },
  )
  return response.data
}

// ── Source Chat 会话（Issue #182；owner-only，Gateway 化专属端点） ──

/** Source-scoped Chat 会话摘要（契约：GET sessions items 元素） */
export interface ResearchSourceChatSessionSummary {
  session_id: string
  title: string | null
  source_id: string
  created_at: string
  updated_at: string
}

/**
 * 持久化消息（GET session detail，字段与 T2 响应模型对齐）。
 * Citation 为 17 字段快照（契约 §13.2）；resolved_mode/degradation_reasons/
 * usage 挂在 assistant 消息上，source_ref 仅 assistant 消息携带（可选，
 * 容错缺省）。
 */
export interface ResearchSourceChatMessage {
  message_id: string
  role: 'user' | 'assistant'
  content: string
  thinking?: string | null
  created_at?: string | null
  resolved_mode?: string | null
  degradation_reasons?: string[] | null
  source_ref?: ResearchSourceRef | null
  citations?: ResearchCitationSnapshot[] | null
  usage?: ResearchTokenUsage | null
  /**
   * Issue #1013（D1-E-2）§2.7：headed 详情消息的选段读投影
   * （`d1e-message-v4` 起出现；user 消息对象或 null，assistant 恒 null）。
   */
  selection_context?: unknown
}

/** GET session detail 响应（消息按 created_at ASC, message_id ASC 返回） */
export interface ResearchSourceChatSessionDetail {
  session: ResearchSourceChatSessionSummary
  messages: ResearchSourceChatMessage[]
  next_cursor: string | null
}

export async function listSourceChatSessions(
  projectId: string,
  sourceId: string,
  params: { limit?: number } = {},
): Promise<ResearchPage<ResearchSourceChatSessionSummary>> {
  const response = await apiClient.get<ResearchPage<ResearchSourceChatSessionSummary>>(
    researchPath(projectId, 'sources', sourceId, 'chat', 'sessions'),
    { params },
  )
  return response.data
}

/**
 * 拉取源会话详情（RDLens #892：与全局详情同构，支持 `order`/`limit`/`cursor`
 * 的尾部窗口与「更早一页」读取；不传参数时请求保持不变）。
 */
export async function getSourceChatSession(
  projectId: string,
  sourceId: string,
  sessionId: string,
  options: {
    cursor?: string
    limit?: number
    order?: ResearchChatMessageOrder
    sessionContract?: boolean
    /** Issue #1013 §2.3/§2.11：消息投影版本头观察（不改变请求/返回形状）。 */
    onResponseMeta?: (headers: { get(name: string): string | null }) => void
  } = {},
): Promise<ResearchSourceChatSessionDetail> {
  const { cursor, limit, order, sessionContract, onResponseMeta } = options
  const query: Record<string, string | number> = {}
  if (cursor !== undefined) query.cursor = cursor
  if (limit !== undefined) query.limit = limit
  if (order !== undefined) query.order = order
  const response = await apiClient.get<ResearchSourceChatSessionDetail>(
    researchPath(projectId, 'sources', sourceId, 'chat', 'sessions', sessionId),
    {
      ...(Object.keys(query).length === 0 ? {} : { params: query }),
      // 第四轮审查（#1502 P6）：详情读面同时协商执行事实——只挂 session 头
      // 时服务端不下发 `context_execution`，刷新回填恒为「未记录」。
      ...(sessionContract === true ? { headers: sessionExecutionHeaders } : {}),
    },
  )
  if (onResponseMeta !== undefined) {
    try {
      onResponseMeta({
        get: (name: string) => {
          const value = response.headers?.[name.toLowerCase()]
          return typeof value === 'string' ? value : null
        },
      })
    } catch {
      // 观测失败不得影响详情读取。
    }
  }
  return response.data
}

// ── 全局 Chat 会话详情（Issue #302：刷新恢复读路径） ──

/**
 * 持久化消息行（GET .../chat/sessions/{session_id} 的 messages 元素；
 * 字段与后端 router 载荷对齐）。Citation 为 17 字段快照（§13.2），
 * 前端统一经展示最小结构归一后渲染。
 */
export interface ResearchGlobalChatMessage {
  message_id: string
  role: 'user' | 'assistant'
  content: string
  thinking?: string | null
  citations?: Array<Record<string, unknown>> | null
  usage?: ResearchTokenUsage | null
  resolved_mode?: string | null
  degradation_reasons?: string[] | null
  created_at?: string | null
  /**
   * Issue #1013（D1-E-2）§2.7：headed 详情消息的选段读投影
   * （`d1e-message-v4` 起出现；user 消息对象或 null，assistant 恒 null）。
   * 形状严格校验在 `session-contract.parseSelectionProjection`。
   */
  selection_context?: unknown
  /**
   * #1106（W1 PR-B）：D1-C 版本化消息投影的持久化工作目的两键
   * （`d1c-message-v3`/`d1e-message-v4` 的 17/19/18/20 键投影出现；15 键
   * legacy 投影不出现）。旧行/未记录 → `null` + `not_recorded`，读取见
   * `work-purpose.readMessageWorkPurpose`（按投影版本/键数 fail-closed，
   * 不回填、不推断）。
   */
  work_purpose?: unknown
  work_purpose_source?: unknown
}

/** 后台 Generation 卡（未交付/未完成才出卡；completed 且已 delivered 不出） */
export interface ResearchGlobalChatCard {
  generation_id: string
  job_id: string | null
  status: string
  failure_code: string | null
  created_at?: string | null
  /**
   * PR-5b（§7.3）：失败卡自身携带的容量报告（后端加性字段；缺失 =
   * unknown，不得回退到其它 Generation 的报告）。
   */
  context_report?: unknown
  /** Issue #1731 F2：失败卡冻结的档位/模型（服务端可选下发）。 */
  context_level?: string | null
  model_id?: string | null
}

/** GET 全局会话详情响应（消息按阅读顺序返回；next_cursor 分页游标） */
export interface ResearchGlobalChatSessionDetail {
  session: {
    session_id: string
    title: string | null
    owner_user_id?: number | null
    created_at?: string | null
    updated_at?: string | null
    /** PR-5b（§4.6）：列表/详情同语义的会话可见性（第三批加性字段）。 */
    record_visibility?: string | null
  }
  messages: ResearchGlobalChatMessage[]
  cards: ResearchGlobalChatCard[]
  next_cursor: string | null
  /**
   * #1731：assistant 消息级冻结范围/档位投影（`Record<message_id, {
   * scope_contract_version, resolved_scope, context_level? }>`）。加性可选，
   * 由 `c05-scope-projection.parseMessageScopes` 严格解析；旧后端缺省。
   */
  message_scopes?: Record<string, unknown>
  /**
   * #1482 PR4：绑定节点会话（`X-Research-Mind-Map: v1`）的加性字段。
   * 非绑定会话缺省；绑定会话的 5 个绑定键与 create 响应同源。
   */
  session_ref?: Record<string, unknown>
  editor_revision?: number
  editor_state?: unknown
  state_warnings?: unknown
  created?: boolean
  editor_intent_hash?: string | null
  mind_map_job_id?: string
  mind_map_node_id?: string
  mind_map_artifact_id?: string | null
  first_turn_state?: string
  first_turn_idempotency_key?: string | null
}

/**
 * RDLens #892：会话消息读取方向。
 * - `asc`（默认，与既有行为一致）：从最旧往后读，`next_cursor` 是**前向**游标。
 * - `desc`：尾部窗口——返回最新 `limit` 条但按**阅读顺序**呈现，`next_cursor`
 *   是**后向**游标（锚点＝窗口内最旧那条；继续带上它可取更早的一页）。
 */
export type ResearchChatMessageOrder = 'asc' | 'desc'

/**
 * 拉取全局 Chat 会话详情（消息 + 在途/失败后台卡）。owner-only
 * （后端 404 不泄露其他 Owner 会话存在性）。
 *
 * RDLens #892：`order`/`limit` 支持尾部窗口读取（恢复/收敛固定
 * `order=desc` + `limit=50`）；不传参数时请求与响应形状保持不变。
 */
export async function getResearchChatSession(
  projectId: string,
  sessionId: string,
  params: {
    cursor?: string
    limit?: number
    order?: ResearchChatMessageOrder
    sessionContract?: boolean
    /**
     * #1482 PR4：绑定节点会话读面。为 true 时同时携带
     * `X-Research-Session-Contract` + `X-Research-Mind-Map: v1`，响应多出
     * 绑定键与节点 editor 句柄。绑定行的全局 editor GET/PUT 404，节点
     * 句柄只从 create/本读面获取。
     */
    mindMap?: boolean
    /**
     * Issue #1013（D1-E-2）§2.3/§2.11：响应头观察（`X-Research-Message-
     * Projection` 投影版本）。只在调用方确实需要版本失败关闭时传；不改变
     * 请求形状/返回体。
     */
    onResponseMeta?: (headers: { get(name: string): string | null }) => void
  } = {},
): Promise<ResearchGlobalChatSessionDetail> {
  const { cursor, limit, order, sessionContract, mindMap, onResponseMeta } = params
  const query: Record<string, string | number> = {}
  if (cursor !== undefined) query.cursor = cursor
  if (limit !== undefined) query.limit = limit
  if (order !== undefined) query.order = order
  const readHeaders =
    mindMap === true
      ? mindMapSessionHeaders
      : sessionContract === true
        ? sessionExecutionHeaders
        : null
  const response = await apiClient.get<ResearchGlobalChatSessionDetail>(
    researchPath(projectId, 'chat', 'sessions', sessionId),
    {
      ...(Object.keys(query).length === 0 ? {} : { params: query }),
      // PR-5b（§6.7/§9.5）：只有新会话协议路径显式请求 session DTO 扩展；
      // legacy 调用不携带该头，返回形状/行为保持不变（Lead 裁决 D2）。
      // 第四轮审查（#1502 P6）：同一次详情读同时协商执行事实，否则刷新回填
      // 的 user 徽标拿不到 `context_execution`（恒「未知（未记录）」）。
      ...(readHeaders === null ? {} : { headers: readHeaders }),
    },
  )
  if (onResponseMeta !== undefined) {
    try {
      onResponseMeta({
        get: (name: string) => {
          const value = response.headers?.[name.toLowerCase()]
          return typeof value === 'string' ? value : null
        },
      })
    } catch {
      // 观测失败不得影响详情读取。
    }
  }
  return response.data
}

/** `application/json`（允许 `; charset=utf-8` 参数）。 */
const isJsonContentType = (value: string | null | undefined): boolean => {
  if (typeof value !== 'string') return false
  return value.split(';')[0].trim().toLowerCase() === 'application/json'
}

/** SSE 流 HTTP 错误分类（含 409 resume_after） */
export class ResearchStreamHttpError extends Error {
  status: number
  body: unknown

  constructor(status: number, body: unknown) {
    super(`Research stream HTTP ${status}`)
    this.name = 'ResearchStreamHttpError'
    this.status = status
    this.body = body
  }
}

/** SSE 流的公共回调（legacy 与新会话协议共用）。 */
interface ResearchChatStreamCallbacks {
  /** 响应到达时读取一次响应头（Issue #182：X-Chat-Session-Id 回显） */
  onResponseMeta?: (headers: Headers) => void
  /** 流正常读尽（EOF）；是否重连由调用方按终态判定（Issue #182 恢复边界） */
  onEnd?: () => void
  /** 服务端事件（已按 event_id 校验） */
  onEvent: (event: ResearchSseEvent) => void
  /** 非 2xx（409 时 body.detail.resume_after 为服务端缓冲最早事件游标或 null） */
  onHttpError?: (status: number, body: unknown) => void
  /** 传输层错误（断线/网络不可达） */
  onNetworkError?: (error: Error) => void
  /**
   * PR5（D-24/§5.3 第 2 行）：状态码通过但 `Content-Type` 不是
   * `text/event-stream` —— 协议违反，**在消费流之前** fail-closed。
   * 不进入有界重连（重试只会拿到同样的非流响应）。
   */
  onProtocolError?: (reason: string) => void
  /**
   * PR5（D-24/§5.3 第 1、2 行）：传输超时。`phase` 区分两个计时制度——
   * `'response'` = 等待响应头（§5.3 第 1 行的"等待响应"，预算 API_TIMEOUT_MS）；
   * `'idle'` = 已进入事件流后的空闲计时（收到字节/heartbeat 重置）。
   * **这是唯一可进入有界重试的 abort 原因**。
   */
  onIdleTimeout?: (phase: 'response' | 'idle') => void
  /**
   * Issue #1048 PR7：写作两步传输的首步 202 受理回执（已通过 §6.3 身份匹配）。
   * 只记录/关联 generation_id；不参与判定，也不改变既有调用方的行为。
   */
  onAcceptReceipt?: (receipt: ResearchSessionAcceptReceipt) => void
}

/**
 * legacy SSE 变体（#602 第三批 PR-5a D1 裁决）：
 * `protocol` 可省略，保持旧调用方/旧测试的既有签名与原行为（v1 或 c05-v1）；
 * `sessionRef`/editor 字段在类型级禁止出现（禁止静默携带会话身份走旧协议）。
 */
export interface ResearchChatStreamLegacyOptions extends ResearchChatStreamCallbacks {
  /** 显式 legacy 标记；省略视为 legacy（仅用于向后兼容） */
  protocol?: 'legacy'
  sessionRef?: never
  kind?: never
  editorRevision?: never
  draftToken?: never
  editorIntentHash?: never
  projectId: string
  request: ResearchChatRequest
  /**
   * SSE 端点路径（默认 `/chat` 全局多篇语义不变；Issue #182 source chat
   * 传 `/sources/{source_id}/chat`）。仅路径参数化，鉴权/帧解析共用。
   */
  path?: string
  /** #238：v1 契约幂等键；调用方复用策略决定，缺省新键 */
  idempotencyKey?: string
  /** PR5（B3）：契约头显式分支——C-05 Chat 携带 c05-v1；缺省 v1 不变 */
  contract?: 'v1' | 'c05-v1'
  /** 断线重连的 Last-Event-ID（0 = 从头开始） */
  lastEventId?: number
}

/**
 * 新会话协议 SSE 变体（#602 第三批 PR-5a；DESIGN §6.2/§9.4）：
 * 必填 `sessionRef + editorRevision + draftToken + editorIntentHash + idempotencyKey`；
 * `kind=global` 携带 `X-Research-Contract: c05-v1`，`kind=source` 携带 `v1`；
 * 两分支都携带 `X-Research-Session-Contract: research-session-v1`。
 * 缺失字段由类型系统拒绝，**不存在静默降级到 legacy 的路径**。
 */
export interface ResearchChatSessionStreamOptions extends ResearchChatStreamCallbacks {
  protocol: 'research-session-v1'
  projectId: string
  kind: 'global' | 'source'
  sessionRef: ResearchSessionRef
  request: ResearchChatRequest
  editorRevision: number
  draftToken: string
  editorIntentHash: string
  /**
   * #1731 R12：Chat 上下文档位只承认 focused/document（workspace 属预览/
   * 旧偏好枚举，见 ResearchPreviewContextLevel）；缺省即 focused（旧客户端
   * 语义）。服务端按能力协商决定是否接受非 focused。
   */
  contextLevel?: ResearchContextLevel
  /**
   * #1482 PR4：绑定思维导图节点的会话提交。附加 `X-Research-Mind-Map: v1`，
   * body 可携带 `first_turn_idempotency_key`（首轮）。
   */
  mindMap?: boolean
  /** `s1_` 提交幂等键（重连/重放必须复用同一值） */
  idempotencyKey: string
  /** 断线重连的 Last-Event-ID（0 = 从头开始） */
  lastEventId?: number
  /**
   * PR-7 内部选项（可省略）：202 受理回执后 attach 阶段仍收到 202
   * （服务端缓冲未就绪/无活租约，走 resume 分派）时的**有界退避**毫秒序列。
   * 数组长度即最大重试次数；缺省 `DEFAULT_ATTACH_RETRY_DELAYS_MS`。
   * 仅供测试注入更短预算，不改变任何事件契约。
   */
  attachRetryDelaysMs?: readonly number[]
  /**
   * #1768 PR6 内部选项（可省略）：自动阅读 503（retryable）退避毫秒序列。
   * 缺省 `DEFAULT_AUTO_READING_RETRY_DELAYS_MS`；仅供测试注入更短预算。
   */
  autoReadingRetryDelaysMs?: readonly number[]
}

/**
 * 写作传输变体（Issue #1048 PR7；DESIGN §6.1/§6.2）：
 * `POST .../chat/sessions/{session_id}/writing`（source 变体同构）。
 *
 * - 请求体是冻结的写作 request **11 键**（不再是聊天 request + 会话字段）；
 * - 两步传输与 #602 会话提交一致：首步 202 受理回执 → 同 body/头 +
 *   `Last-Event-ID: 0` attach 得 SSE；
 * - `idempotencyKey` 由调用方生成一次并在重试/attach 中复用（不得换键）；
 * - `onAcceptReceipt` 只用于关联 generation_id（结果回看），不改变判定。
 */
export interface ResearchWritingStreamOptions extends ResearchChatStreamCallbacks {
  protocol: 'research-writing-v1'
  projectId: string
  /** 写作目标的会话身份（kind/source/project 由它固定，避免跨路径切权限）。 */
  sessionRef: ResearchSessionRef
  /** 冻结的写作请求体（11 键闭合；调用方已等到 composer ACK 后才构造）。 */
  request: WritingSubmissionRequest
  /** 提交幂等键（同一次写作尝试的重试必须复用同一值）。 */
  idempotencyKey: string
  /** 断线重连的 Last-Event-ID（0 = 从头开始）。 */
  lastEventId?: number
  /** attach 阶段 202 的有界退避毫秒序列（缺省 DEFAULT_ATTACH_RETRY_DELAYS_MS）。 */
  attachRetryDelaysMs?: readonly number[]
}

/** 判别联合：legacy 与 `research-session-v1` 变体（既有调用方签名不变）。 */
export type ResearchChatStreamOptions =
  | ResearchChatStreamLegacyOptions
  | ResearchChatSessionStreamOptions

/** attach 阶段 202 的有界退避缺省值（毫秒）：最多 3 次重试、共 4 次 attach POST。 */
export const DEFAULT_ATTACH_RETRY_DELAYS_MS: readonly number[] = [300, 600, 1000]

/**
 * #1768 PR6：自动阅读 503（`detail.retryable === true`）的有界指数退避缺省值
 * （毫秒）：单次 ≤2000ms、最多 3 次重试（共 4 次 POST）。仅内部选项可注入
 * 更短预算（测试用），不改变任何事件契约。
 */
export const DEFAULT_AUTO_READING_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000]

/**
 * 写作 202 受理回执的闭合 10 键（host `writing_submission.WRITING_RECEIPT_KEYS`）。
 *
 * 会话变体保持 #602 既有宽松形状（不新增严格性）；写作变体要求恰好这 10 键，
 * 形状漂移直接协议失败，不猜测/不 attach（review LOW-1）。
 */
export const WRITING_ACCEPT_RECEIPT_KEYS: readonly string[] = [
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
]

/** 202 受理回执的传输层投影（只用于「同一提交」校验与记录）。 */
export interface ResearchSessionAcceptReceipt {
  readonly generationId: string
  /**
   * 服务端回执的提交键：**只记录**。DESIGN §6.3 明确 `idempotency_key`
   * 由活动 turn 的流上下文绑定，不参与受理等值匹配；attach 复用请求头里
   * 的同一个 `s1_` 键，不据回执改写。
   */
  readonly idempotencyKey: string | null
  /**
   * 回执里的 `accepted_editor_revision`：**只记录**（DESIGN §6.3 R7：revision
   * 只记录不参与等值匹配，清稿用当前 revision 而非该值）。
   */
  readonly editorRevision: number | null
  readonly sessionRef: ResearchSessionRef
}

/** `parseSessionAcceptReceipt` 结果：失败时 `reason` 直接作为协议错误理由。 */
export type ResearchSessionAcceptReceiptResult =
  | { readonly ok: true; readonly receipt: ResearchSessionAcceptReceipt }
  | { readonly ok: false; readonly reason: string }

const invalidAcceptReceipt = (field: string): ResearchSessionAcceptReceiptResult => ({
  ok: false,
  reason: `invalid_accept_receipt:${field}`,
})

/**
 * 校验 202 受理回执（DESIGN §6.3/§6.7；wire 形状与 `submission_response` 同形）。
 *
 * 只有能证明「与本次提交同一身份」的回执才允许进入 attach：
 * - `acceptance_state === "accepted"`；
 * - `session_ref` 与请求全等（kind/project/session/source）；
 * - `draft_token`／`editor_intent_hash` 与请求相等；
 * - `generation_id` 非空（没有 generation 的回执无法 attach，也无法查回）。
 *
 * `idempotency_key` 与 `accepted_editor_revision` **只记录不参与等值匹配**
 * （§6.3 R7：revision 会因位置自动保存变化；服务端回执键由冻结身份重算）。
 */
export function parseSessionAcceptReceipt(
  value: unknown,
  expected: {
    readonly sessionRef: ResearchSessionRef
    readonly draftToken: string
    readonly editorIntentHash: string
  },
  options: { readonly strictKeys?: readonly string[] } = {},
): ResearchSessionAcceptReceiptResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return invalidAcceptReceipt('body')
  }
  const record = value as Record<string, unknown>
  if (options.strictKeys !== undefined) {
    const actual = Object.keys(record)
    const expectedKeys = options.strictKeys
    if (
      actual.length !== expectedKeys.length ||
      !expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(record, key))
    ) {
      return invalidAcceptReceipt('body_keys')
    }
  }
  if (record.acceptance_state !== 'accepted') return invalidAcceptReceipt('acceptance_state')
  const refResult = parseSessionRef(record.session_ref)
  if (!refResult.ok) return invalidAcceptReceipt('session_ref')
  const ref = refResult.value
  const expectedRef = expected.sessionRef
  if (
    ref.kind !== expectedRef.kind
    || ref.projectId !== expectedRef.projectId
    || ref.sessionId !== expectedRef.sessionId
    || ref.sourceId !== expectedRef.sourceId
  ) {
    return invalidAcceptReceipt('session_ref')
  }
  if (record.draft_token !== expected.draftToken) return invalidAcceptReceipt('draft_token')
  if (record.editor_intent_hash !== expected.editorIntentHash) {
    return invalidAcceptReceipt('editor_intent_hash')
  }
  const generationId = record.generation_id
  if (
    typeof generationId !== 'string'
    || generationId.trim().length === 0
    || generationId.length > 256
  ) {
    return invalidAcceptReceipt('generation_id')
  }
  const rawKey = record.idempotency_key
  const rawRevision = record.accepted_editor_revision
  return {
    ok: true,
    receipt: {
      generationId,
      idempotencyKey: typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : null,
      editorRevision:
        typeof rawRevision === 'number'
        && Number.isInteger(rawRevision)
        && rawRevision >= 0
        && rawRevision <= 2_147_483_647
          ? rawRevision
          : null,
      sessionRef: ref,
    },
  }
}

/**
 * 调用方中止流的原因（D-24/§5.3 第 3 行）；缺省视为用户取消。
 * `terminal_reached`：SSE 已给出 done/error 终态——本地收尾不应再重试，
 * 但必须**释放**读取器与看门狗（评审 MEDIUM-6：仅把 disposer 置 null
 * 会让已完成轮继续持有计时器与 reader）。
 */
export type ResearchStreamAbortReason = 'user_cancel' | 'identity' | 'page_change' | 'terminal_reached'

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * #1768 PR6：自动阅读提交体改写。
 *
 * 登记了自动阅读 meta 的提交：移除 `context_level`（服务端按自动阅读契约
 * 判定，旧客户端字段不得覆盖）；有澄清回答时注入 `clarification_id` +
 * `clarification_answer` 且**绝不**附带 `decision_id`（互斥）；否则附带已
 * 验证的 `decision_id`。未登记的提交原样返回（零行为变化）。
 */
function applyAutoReadingSubmissionBody(body: unknown, meta: AutoReadingMeta): unknown {
  if (!isPlainRecord(body)) return body
  const next: Record<string, unknown> = { ...body }
  delete next.context_level
  if (meta.clarification != null) {
    next.clarification_id = meta.clarification.id
    next.clarification_answer = meta.clarification.answer
    delete next.decision_id
  } else if (typeof meta.decisionId === 'string' && meta.decisionId.length > 0) {
    next.decision_id = meta.decisionId
  }
  return next
}

/**
 * 打开 Research Chat SSE 流；返回中止函数（仅关闭本地读取，
 * 浏览器断开 ≠ 取消——服务端继续执行，契约 §9.6）。
 *
 * PR5（D-24/§5.3）：
 * - 校验状态与 `Content-Type` **之后**才切换为流空闲计时；收到字节重置空闲
 *   （heartbeat 同样是字节，但它**不是**模型进度）；
 * - abort 原因区分（timeout／用户取消／身份／页面变化／正常结束），仅
 *   `timeout` 可进入调用方的有界重试；
 * - 每次尝试**只结算一次**：所有终止路径（HTTP 错误/协议错误/空闲超时/
 *   网络错误/EOF）共用同一个 settlement 守卫，避免一次尝试上报两次；
 * - `Last-Event-ID`、事件去重、终态一次保持；不新增 SSE 事件类型。
 */
function openResearchStreamImpl(
  options: ResearchChatStreamOptions | ResearchWritingStreamOptions,
): (reason?: ResearchStreamAbortReason) => void {
  const isSessionProtocol = options.protocol === 'research-session-v1'
  const isWritingProtocol = options.protocol === 'research-writing-v1'
  if (!isSessionProtocol && !isWritingProtocol) {
    // 运行时防御（D1 裁决）：未声明新协议却携带会话字段 → 协议错误，
    // 绝不静默降级为 legacy v1。
    const raw = options as unknown as Record<string, unknown>
    if (
      raw.sessionRef != null
      || raw.draftToken != null
      || raw.editorIntentHash != null
      || raw.editorRevision != null
      || raw.kind != null
    ) {
      options.onProtocolError?.('session_fields_require_research_session_v1')
      return () => {}
    }
  }
  const legacyOptions =
    !isSessionProtocol && !isWritingProtocol
      ? (options as ResearchChatStreamLegacyOptions)
      : null
  const sessionOptions = isSessionProtocol ? (options as ResearchChatSessionStreamOptions) : null
  const writingOptions = isWritingProtocol ? (options as ResearchWritingStreamOptions) : null
  if (writingOptions !== null) {
    const ref = writingOptions.sessionRef
    if (
      (ref.kind === 'source' && (ref.sourceId ?? '').length === 0)
      || ref.projectId !== writingOptions.projectId
    ) {
      options.onProtocolError?.('invalid_session_ref')
      return () => {}
    }
  }
  if (sessionOptions !== null) {
    const refSourceMissing =
      sessionOptions.kind === 'source'
      && (sessionOptions.sessionRef.sourceId ?? '').length === 0
    if (
      sessionOptions.sessionRef.kind !== sessionOptions.kind
      || refSourceMissing
      || sessionOptions.sessionRef.projectId !== sessionOptions.projectId
    ) {
      options.onProtocolError?.('invalid_session_ref')
      return () => {}
    }
  }
  let streamPath = '/chat'
  let idempotencyKey = newIdempotencyKey()
  // legacy 请求体沿用调用方原样 wire；新协议补齐 §6.2 必填字段（session_id/
  // editor_revision/draft_token/editor_intent_hash/context_level）。
  let requestBody: unknown = null
  let contractHeader: 'v1' | 'c05-v1' = 'v1'
  if (legacyOptions !== null) {
    streamPath = legacyOptions.path ?? '/chat'
    idempotencyKey = legacyOptions.idempotencyKey ?? newIdempotencyKey()
    requestBody = legacyOptions.request
    contractHeader = legacyOptions.contract ?? 'v1'
  } else if (sessionOptions !== null) {
    const session = sessionOptions
    streamPath = session.kind === 'source'
      ? `/sources/${session.sessionRef.sourceId ?? ''}/chat`
      : '/chat'
    idempotencyKey = session.idempotencyKey
    requestBody = {
      ...session.request,
      session_id: session.sessionRef.sessionId,
      editor_revision: session.editorRevision,
      draft_token: session.draftToken,
      editor_intent_hash: session.editorIntentHash,
      context_level: session.contextLevel ?? 'focused',
    }
    contractHeader = session.kind === 'global' ? 'c05-v1' : 'v1'
  } else {
    // 写作变体（PR7）：会话身份在路径中，body 是冻结的 11 键写作请求。
    const writing = options as ResearchWritingStreamOptions
    const ref = writing.sessionRef
    const encodedSession = encodeURIComponent(ref.sessionId)
    streamPath = ref.kind === 'source'
      ? `/sources/${ref.sourceId ?? ''}/chat/sessions/${encodedSession}/writing`
      : `/chat/sessions/${encodedSession}/writing`
    idempotencyKey = writing.idempotencyKey
    requestBody = writing.request
    contractHeader = ref.kind === 'global' ? 'c05-v1' : 'v1'
  }
  // #1768 PR6：自动阅读协商（登记表命中才生效；未登记提交零变化）。
  const autoReadingMeta = getAutoReadingMetaByIdempotencyKey(
    options.projectId,
    idempotencyKey,
  )
  if (autoReadingMeta !== null) {
    requestBody = applyAutoReadingSubmissionBody(requestBody, autoReadingMeta)
  }
  // PR-7：session 两步传输的两次 POST 必须是**逐字节相同**的提交体
  // （同一幂等键、同一冻结意图；attach 只改变 `Last-Event-ID`）。
  const requestBodyJson = JSON.stringify(requestBody)
  const controller = new AbortController()
  const url = `${requireResearchGateway()}${buildResearchUrl(options.projectId, streamPath)}`
  const token = researchBearerToken()
  const settlement = createAttemptSettlement()
  /** 调用方中止的原因（用于区分 timeout / 取消 / 身份 / 页面变化） */
  let abortReason: ResearchStreamEndReason | null = null
  /**
   * 传输看门狗（两相位共用一个计时器）：
   * - `'response'`：fetch 发出后即武装（§5.3 第 1 行的"等待响应"）；
   * - `'idle'`：响应头 + Content-Type 校验通过后武装，每收到一批字节重置
   *   （§5.3 第 2 行）。
   * `STREAM_IDLE_TIMEOUT_MS <= 0` 时**明确禁用**（与 axios `timeout: 0` 一致）。
   */
  let watchdog: ReturnType<typeof setTimeout> | null = null
  let watchdogPhase: 'response' | 'idle' = 'response'
  /**
   * 审查轮 2 B2：非 2xx 已给出状态码、但响应体读取卡住时，必须**如实按 HTTP
   * 错误上报**——否则看门狗抢先结算成 `timeout`，调用方会把它当成可重试的
   * 传输超时（对 401/403/422 重试是徒劳的），真实状态码也丢了。
   */
  let httpStatusAwaitingBody: number | null = null
  /**
   * PR-7：attach 阶段 202 的有界退避定时器。abort 必须清掉它，否则会悬挂
   * 一次"定时器到期后的第三次 POST"（用户已离开却继续发请求）。
   */
  let attachRetryTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * PR-7（审查 HIGH-1 / DESIGN §6.4 首次绑定）：202 受理回执已给出本次执行的
   * `generation_id`，attach 后 SSE `usage.accepted` 首次绑定的 generation 必须
   * 与之严格相等。不相等说明服务端把这次提交接到了另一次执行——在传输层
   * fail-closed（不把错误 generation 的 accepted 交给状态机去"首次绑定"）。
   */
  let receiptGenerationId: string | null = null

  const clearWatchdog = (): void => {
    if (watchdog !== null) {
      clearTimeout(watchdog)
      watchdog = null
    }
  }

  const clearAttachRetry = (): void => {
    if (attachRetryTimer !== null) {
      clearTimeout(attachRetryTimer)
      attachRetryTimer = null
    }
  }

  /**
   * #1768 PR6：自动阅读 503（retryable）退避定时器。abort 必须清掉它，
   * 否则会在用户离开后悬挂一次重发。
   */
  let autoReadingRetryTimer: ReturnType<typeof setTimeout> | null = null
  const clearAutoReadingRetry = (): void => {
    if (autoReadingRetryTimer !== null) {
      clearTimeout(autoReadingRetryTimer)
      autoReadingRetryTimer = null
    }
  }
  const waitBeforeAutoReadingRetry = (delayMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (abortReason !== null || controller.signal.aborted) {
        resolve(false)
        return
      }
      const onAbort = (): void => {
        clearAutoReadingRetry()
        resolve(false)
      }
      autoReadingRetryTimer = setTimeout(() => {
        autoReadingRetryTimer = null
        controller.signal.removeEventListener('abort', onAbort)
        resolve(true)
      }, Math.min(2000, Math.max(0, delayMs)))
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })

  const armWatchdog = (phase: 'response' | 'idle'): void => {
    clearWatchdog()
    watchdogPhase = phase
    if (STREAM_IDLE_TIMEOUT_MS <= 0) return
    watchdog = setTimeout(() => {
      watchdog = null
      if (abortReason !== null) return // 调用方已中止：不重复上报
      abortReason = 'timeout'
      clearAttachRetry()
      clearAutoReadingRetry()
      controller.abort()
      if (!settlement.settle()) return
      if (httpStatusAwaitingBody !== null) {
        // 已知状态码但体读不完。审查轮 3 L1：**带重试语义的状态**（409/429/5xx）
        // 不得在这里被升级成终态错误——那会让 409 的同键自愈（completed-replay）
        // 与 5xx/429 的有界重试变得不可达。只有"确定无重试语义"的状态才按
        // HTTP 错误如实上报（保住状态码，不做无意义重试）。
        if (hasRetrySemanticsStatus(httpStatusAwaitingBody)) {
          options.onIdleTimeout?.(phase)
          return
        }
        options.onHttpError?.(httpStatusAwaitingBody, null)
        return
      }
      options.onIdleTimeout?.(phase)
    }, STREAM_IDLE_TIMEOUT_MS)
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    // #238：契约头显式分支（PR5：C-05 → c05-v1；缺省 v1 不变）；
    // PR-5a：新会话协议按 kind 固定 c05-v1/v1，不读取 legacy contract。
    'X-Research-Contract': contractHeader,
    'Idempotency-Key': idempotencyKey,
  }
  if (sessionOptions !== null || writingOptions !== null) {
    // 02 §2 / #1048 PR7：所有新协议请求必带会话契约头。写作变体与 #602 会话
    // 提交走同一传输保障（host 在读取 body 之前先校验该头，缺失即 422
    // `session_contract_unsupported`）。
    headers[SESSION_CONTRACT_HEADER] = SESSION_CONTRACT_VERSION
  }
  if (sessionOptions !== null && sessionOptions.mindMap === true) {
    // #1482 PR4：节点绑定会话提交；服务端据此接受首轮幂等键并覆盖
    // 模型/语言/范围（客户端仍显式传 frozen 值以便 contract 校验）。
    headers[MIND_MAP_SESSION_HEADER] = MIND_MAP_SESSION_CONTRACT
  }
  if (sessionOptions !== null && noteContextNegotiationEnabled) {
    // #1500 P10（D1=A）：协商头只挂在会话提交 POST；legacy/写作变体不挂。
    headers[NOTE_CONTEXT_HEADER] = NOTE_CONTEXT_CONTRACT_VERSION
  }
  if (sessionOptions !== null) {
    // #1502 P6：会话提交（含 PR-7 attach 重连）协商执行事实投影；
    // legacy 与写作变体不挂（它们不消费 `context_execution`）。
    headers[CONTEXT_EXECUTION_HEADER] = CONTEXT_EXECUTION_CONTRACT
  }
  if (autoReadingMeta !== null) {
    // #1768 PR6：自动阅读协商头（与预检一致）。
    headers[AUTO_READING_HEADER] = AUTO_READING_VERSION
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  /**
   * 单次 POST 的请求头：`lastEventId === null` 表示**不携带**该头。
   * - legacy 分支与 session 第一步：只有正水位才携带（逐字节保持旧行为）；
   * - session attach：恒携带（首值 `0` = 从头回放缓冲；重连用
   *   `options.lastEventId`）——0 也是合法游标，不能按 falsy 丢掉。
   */
  const headersFor = (lastEventId: number | null): Record<string, string> => {
    const attemptHeaders: Record<string, string> = { ...headers }
    if (lastEventId !== null) {
      // §5.3 第 4 行：Last-Event-ID 语义保持（重连从服务端缓冲游标续读）
      attemptHeaders['Last-Event-ID'] = String(lastEventId)
    }
    return attemptHeaders
  }

  // §5.3 第 1 行：等待响应头也必须在预算内（此前只有流内空闲计时，
  // 代理吞掉响应头会让请求永久悬挂）
  const postOnce = (lastEventId: number | null): Promise<Response> => {
    armWatchdog('response')
    return fetch(url, {
      method: 'POST',
      headers: headersFor(lastEventId),
      body: requestBodyJson,
      signal: controller.signal,
      cache: 'no-store',
    })
  }

  const contentTypeOf = (response: Response): string | null =>
    response.headers?.get?.('content-type') ?? null

  /** 结算一次 HTTP 错误（状态码 + 已读 body）；只上报一次。 */
  const settleHttpError = (status: number, body: unknown): void => {
    clearWatchdog()
    httpStatusAwaitingBody = null
    if (settlement.settle()) options.onHttpError?.(status, body)
  }

  /** 非 2xx：读错误体后按既有 `onHttpError` 语义上报（B2：保状态码）。 */
  const reportHttpError = async (response: Response): Promise<void> => {
    // 先记录状态码：体读取期间若看门狗到期，按该状态码上报（B2）
    httpStatusAwaitingBody = response.status
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // 非 JSON 错误体：保留 null
    }
    settleHttpError(response.status, body)
  }

  /**
   * #1768 PR6：自动阅读非 2xx 响应体 → 诊断结果记录。
   *
   * - `detail.preflight` 可解析：记录 `preflight_rejected`（含 missing/code/reason）；
   * - `detail.reading_plan.missing` 或 `code === research_auto_reading_missing_required`：
   *   记录 `preflight_rejected`（missing、code）；
   * - 其它非 2xx JSON 只要带非空 `detail.code`（或 `detail.reason`，如
   *   `clarification_stale` / `reading_decision_store_unavailable`）也记录
   *   `preflight_rejected`（无 preflight/missing），供 hook 按 code 提示并清旧标识。
   */
  const recordAutoReadingHttpDiagnostic = (
    meta: AutoReadingMeta,
    httpStatus: number,
    body: unknown,
  ): void => {
    if (!isPlainRecord(body)) return
    const detail = isPlainRecord(body.detail) ? body.detail : body
    const code = typeof detail.code === 'string' && detail.code.length > 0 ? detail.code : null
    const reason =
      typeof detail.reason === 'string' && detail.reason.length > 0 ? detail.reason : null
    const retryable = typeof detail.retryable === 'boolean' ? detail.retryable : null
    const requestId =
      typeof detail.request_id === 'string' && detail.request_id.length > 0
        ? detail.request_id
        : null
    const detailReadingPlan = isPlainRecord(detail.reading_plan) ? detail.reading_plan : null
    const detailMissing =
      detailReadingPlan !== null ? parseReadingPlanMissing(detailReadingPlan.missing) : null
    const rawPreflight = detail.preflight
    const preflight =
      rawPreflight === undefined || rawPreflight === null
        ? null
        : parsePreflightDiagnostic(rawPreflight)
    if (preflight !== null) {
      const preflightMissing = preflight.readingPlan?.missing ?? []
      const missing = preflightMissing.length > 0 ? preflightMissing : (detailMissing ?? [])
      recordAutoReadingOutcome(
        { idempotencyKey: meta.idempotencyKey },
        {
          kind: 'preflight_rejected',
          httpStatus,
          code,
          reason: preflight.reason ?? reason,
          preflight,
          missing,
          clarification: null,
          unresolved: null,
          retryable: preflight.retryable ?? retryable,
          requestId: preflight.requestId ?? requestId,
          draftToken: meta.draftToken,
          idempotencyKey: meta.idempotencyKey,
        },
      )
      return
    }
    if (
      detailMissing !== null
      || code === 'research_auto_reading_missing_required'
      || code !== null
      || reason !== null
    ) {
      recordAutoReadingOutcome(
        { idempotencyKey: meta.idempotencyKey },
        {
          kind: 'preflight_rejected',
          httpStatus,
          code,
          reason,
          preflight: null,
          missing: detailMissing ?? [],
          clarification: null,
          unresolved: null,
          retryable,
          requestId,
          draftToken: meta.draftToken,
          idempotencyKey: meta.idempotencyKey,
        },
      )
    }
  }

  /**
   * 2xx + `text/event-stream`：按既有规则消费（去重/终态一次/EOF）。
   *
   * `expectedGenerationId` 非 null 时（PR-7 两步传输：已有 202 受理回执），
   * 任一携带 `accepted` 扩展的事件其 `generation_id` 必须严格等于回执值
   * （DESIGN §6.4 首次绑定），否则停止应用并按协议错误结算一次。
   */
  const consumeEventStream = async (
    response: Response,
    expectedGenerationId: string | null = null,
  ): Promise<void> => {
    if (!response.body) {
      clearWatchdog()
      if (settlement.settle()) options.onNetworkError?.(new Error('no response body'))
      return
    }
    // Issue #182：响应头只读一次透传（X-Chat-Session-Id 回显），不作行为依赖
    options.onResponseMeta?.(response.headers)
    // 校验通过 → 切换为流空闲计时（每收到一批字节即重置）
    armWatchdog('idle')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let protocolViolation: string | null = null
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        // 收到字节（含 heartbeat 注释帧）→ 重置传输空闲；**不**当作模型进度
        armWatchdog('idle')
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          // §5.3 第 2 行：heartbeat/注释帧只是传输活跃信号，**不是**模型进度
          // ——不解析、不产生事件（它已在上面重置过空闲计时）
          if (isHeartbeatComment(frame)) continue
          const event = parseSseFrame(frame)
          if (!event) continue
          if (
            expectedGenerationId !== null
            && event.accepted !== undefined
            && event.accepted.generation_id !== expectedGenerationId
          ) {
            // §6.4：回执已绑定 generation 后必须严格相等；不等 = 本次提交被
            // 接到了另一次执行，绝不把错误 generation 交给状态机首次绑定。
            protocolViolation =
              `accept_generation_mismatch:receipt=${expectedGenerationId}:event=${event.accepted.generation_id}`
            break
          }
          options.onEvent(event)
        }
        if (protocolViolation !== null) break
      }
      if (protocolViolation !== null) {
        // 审查轮 2 MEDIUM-2：**先同步结算再清理**——`reader.cancel()` 可能永远
        // pending，协议错误的上报不得依赖它完成。
        const violation = protocolViolation
        clearWatchdog()
        // 审查轮 2 MEDIUM-1：清理前后都要重新检查中止状态（abort 后不得迟报）。
        if (
          abortReason === null
          && !controller.signal.aborted
          && settlement.settle()
        ) {
          options.onProtocolError?.(violation)
        }
        // 释放读取器（不留下悬挂的 read()）；不等待、失败不影响判定。
        void reader.cancel().catch(() => {})
        return
      }
      // 正常读尽（EOF）：终态与否由调用方依 sse 状态判定；
      // 调用方 abort 的收尾不算 EOF（不触发 onEnd）
      clearWatchdog()
      if (abortReason === null && !controller.signal.aborted && settlement.settle()) {
        abortReason = 'normal_end'
        options.onEnd?.()
      }
    } catch (error) {
      clearWatchdog()
      if ((error as Error).name !== 'AbortError' && settlement.settle()) {
        options.onNetworkError?.(error as Error)
      }
    }
  }

  /**
   * PR-7：attach 阶段的有界退避等待。
   *
   * 返回 `true` 表示可以发起下一次 attach；`false` 表示调用方已 abort
   * （定时器已清理，调用方不得再发请求、不得回调）。
   */
  const waitBeforeAttachRetry = (delayMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (abortReason !== null || controller.signal.aborted) {
        resolve(false)
        return
      }
      const onAbort = (): void => {
        clearAttachRetry()
        resolve(false)
      }
      attachRetryTimer = setTimeout(() => {
        attachRetryTimer = null
        controller.signal.removeEventListener('abort', onAbort)
        resolve(true)
      }, Math.max(0, delayMs))
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })

  /**
   * 释放一个**不参与判定**的响应体（attach 202 / attach 2xx 非流）。
   * 未读 body 会占住连接；释放失败不影响协议判定。
   */
  const releaseBody = async (response: Response): Promise<void> => {
    try {
      await response.body?.cancel()
    } catch {
      // 忽略：释放失败不影响判定
    }
  }

  /**
   * PR-7：读 202 受理回执并按 §6.3 身份匹配集校验（非法不得 attach）。
   *
   * 会话协议与写作变体共用同一回执形状与身份匹配集；写作的
   * `draft_token`/`editor_intent_hash` 来自冻结请求体。
   */
  const readAcceptReceipt = async (
    expected: {
      readonly sessionRef: ResearchSessionRef
      readonly draftToken: string
      readonly editorIntentHash: string
    },
    response: Response,
    strictKeys?: readonly string[],
  ): Promise<ResearchSessionAcceptReceiptResult> => {
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      return { ok: false, reason: 'invalid_accept_receipt:body' }
    }
    return parseSessionAcceptReceipt(
      body,
      expected,
      strictKeys === undefined ? {} : { strictKeys },
    )
  }

  /**
   * PR-7 第二步：同一 body/头 + `Last-Event-ID` attach 订阅。
   *
   * - 首值恒 `0`（服务端会重放缓冲，含带 `accepted` 的 `usage` 事件）；
   * - 重连沿用 `options.lastEventId`（热恢复水位，DESIGN §6.5）；
   * - 仍收到 202 = 服务端 resume 分派（缓冲未就绪/无活租约）→ 有界退避重试；
   * - 重试耗尽仍 202 → 交回既有**可重试传输超时**语义（`onIdleTimeout('response')`），
   *   由调用方转提交查回/unknown：既不伪成功，也不判"未受理"，更不换键重发。
   */
  const attachEventStream = async (
    expected: {
      readonly sessionRef: ResearchSessionRef
      readonly draftToken: string
      readonly editorIntentHash: string
    },
    attachRetryDelaysMs: readonly number[] | undefined,
    expectedGenerationId: string | null,
  ): Promise<void> => {
    const delays = attachRetryDelaysMs ?? DEFAULT_ATTACH_RETRY_DELAYS_MS
    const attachLastEventId =
      options.lastEventId !== undefined && options.lastEventId > 0 ? options.lastEventId : 0
    for (let attempt = 0; ; attempt += 1) {
      if (abortReason !== null || controller.signal.aborted) return
      const response = await postOnce(attachLastEventId)
      if (!response.ok) {
        await reportHttpError(response)
        return
      }
      const contentType = contentTypeOf(response)
      if (isSseContentType(contentType)) {
        await consumeEventStream(response, expectedGenerationId)
        return
      }
      // 202（resume 分派）或其它 2xx 非流：body 不参与判定。
      clearWatchdog()
      if (response.status !== 202) {
        // 2xx 非流、且不是受理回执：协议违反，fail-closed（重试只会拿到同样响应）。
        // 审查轮 2 MEDIUM-1/2：**同步结算**（不等待 body 释放）；abort 后不迟报。
        if (
          abortReason === null
          && !controller.signal.aborted
          && settlement.settle()
        ) {
          options.onProtocolError?.(`unexpected_content_type:${contentType ?? 'none'}`)
        }
        void releaseBody(response)
        controller.abort()
        return
      }
      if (attempt >= delays.length) {
        // 重试耗尽仍在 202：按既有可重试传输超时语义结算一次（调用方转查回），
        // 并终止本地请求，避免继续持有连接。
        if (
          abortReason === null
          && !controller.signal.aborted
          && settlement.settle()
        ) {
          options.onIdleTimeout?.('response')
        }
        void releaseBody(response)
        controller.abort()
        return
      }
      // 重试前释放该响应体；同样不等待（releaseBody 内部已吞掉失败）。
      void releaseBody(response)
      const elapsed = await waitBeforeAttachRetry(delays[attempt])
      if (!elapsed) return
    }
  }

  void (async () => {
    try {
      // 第一步：session 提交（不带 `Last-Event-ID`，新建时）／legacy 单次 POST。
      // 服务端对 session 提交先回 202 受理回执；若直接回 200 SSE 仍按原路径消费
      // （向后兼容，legacy 也只有这条路径）。
      const firstEventId =
        options.lastEventId !== undefined && options.lastEventId > 0 ? options.lastEventId : null
      let first = await postOnce(firstEventId)
      // #1768 PR6：自动阅读提交遇到 503 且 `detail.retryable === true` 时，
      // 在同一提交内（同 body/头/幂等键）有界指数退避重试；其它非 2xx 不重试。
      let autoReadingAttempt = 0
      while (!first.ok && autoReadingMeta !== null) {
        // 先记录状态码：体读取期间看门狗到期仍按该状态码/重试语义结算。
        httpStatusAwaitingBody = first.status
        let body: unknown = null
        try {
          body = await first.json()
        } catch {
          body = null
        }
        if (abortReason !== null || controller.signal.aborted) return
        httpStatusAwaitingBody = null
        const retryable503 =
          first.status === 503
          && isPlainRecord(body)
          && isPlainRecord(body.detail)
          && body.detail.retryable === true
        const retryDelays =
          sessionOptions?.autoReadingRetryDelaysMs ?? DEFAULT_AUTO_READING_RETRY_DELAYS_MS
        if (retryable503 && autoReadingAttempt < retryDelays.length) {
          clearWatchdog()
          const proceed = await waitBeforeAutoReadingRetry(retryDelays[autoReadingAttempt])
          if (!proceed) return
          autoReadingAttempt += 1
          first = await postOnce(firstEventId)
          continue
        }
        recordAutoReadingHttpDiagnostic(autoReadingMeta, first.status, body)
        settleHttpError(first.status, body)
        return
      }
      if (!first.ok) {
        await reportHttpError(first)
        return
      }
      const firstContentType = contentTypeOf(first)
      if (isSseContentType(firstContentType)) {
        await consumeEventStream(first)
        return
      }
      // #1768 PR6：自动阅读 200 状态体（clarification_required / unresolved）
      // 是常规 HTTP JSON 响应（仅 200，非 SSE）：识别后按未受理上报并按
      // http_failure 路径结束，不得进入 202 回执/协议错误分支。
      if (
        autoReadingMeta !== null
        && first.status === 200
        && isJsonContentType(firstContentType)
      ) {
        let statusBody: unknown = null
        try {
          statusBody = await first.json()
        } catch {
          statusBody = null
        }
        if (abortReason !== null || controller.signal.aborted) return
        const clarification = parseClarificationStatus(statusBody)
        const unresolved = clarification === null ? parseUnresolvedStatus(statusBody) : null
        if (clarification !== null || unresolved !== null) {
          const status = clarification !== null ? 'clarification_required' : 'unresolved'
          const requestId = clarification?.requestId ?? unresolved?.requestId ?? null
          recordAutoReadingOutcome(
            { idempotencyKey: autoReadingMeta.idempotencyKey },
            {
              kind: clarification !== null ? 'clarification_required' : 'unresolved',
              httpStatus: first.status,
              code: status,
              reason: clarification !== null ? null : (unresolved?.reason ?? null),
              preflight: null,
              missing: [],
              clarification,
              unresolved,
              retryable: false,
              requestId,
              draftToken: autoReadingMeta.draftToken,
              idempotencyKey: autoReadingMeta.idempotencyKey,
            },
          )
          clearWatchdog()
          if (settlement.settle()) {
            options.onHttpError?.(first.status, {
              detail: {
                code: status,
                acceptance: 'not_accepted',
                message: '',
                request_id: requestId,
                retryable: false,
              },
            })
          }
          void releaseBody(first)
          return
        }
      }
      const expectedSubmission =
        sessionOptions !== null
          ? {
              sessionRef: sessionOptions.sessionRef,
              draftToken: sessionOptions.draftToken,
              editorIntentHash: sessionOptions.editorIntentHash,
              attachRetryDelaysMs: sessionOptions.attachRetryDelaysMs,
            }
          : writingOptions !== null
            ? {
                sessionRef: writingOptions.sessionRef,
                draftToken: writingOptions.request.draft_token,
                editorIntentHash: writingOptions.request.editor_intent_hash,
                attachRetryDelaysMs: writingOptions.attachRetryDelaysMs,
              }
            : null
      if (expectedSubmission !== null && first.status === 202) {
        // PR-7（DESIGN §6.2/§6.3）：受理回执必须与本次提交同一身份，
        // 否则视为协议违反、**不**attach（不猜、不重发、不换键）。
        if (!isJsonContentType(firstContentType)) {
          clearWatchdog()
          if (settlement.settle()) {
            options.onProtocolError?.(`unexpected_content_type:${firstContentType ?? 'none'}`)
          }
          return
        }
        const receipt = await readAcceptReceipt(
          {
            sessionRef: expectedSubmission.sessionRef,
            draftToken: expectedSubmission.draftToken,
            editorIntentHash: expectedSubmission.editorIntentHash,
          },
          first,
          writingOptions !== null ? WRITING_ACCEPT_RECEIPT_KEYS : undefined,
        )
        if (!receipt.ok) {
          clearWatchdog()
          // 审查 MEDIUM-2：回执体读取期间调用方可能已 abort——不得把 abort
          // 导致的读失败升级成迟到的协议错误回调。
          if (abortReason !== null || controller.signal.aborted) return
          if (settlement.settle()) options.onProtocolError?.(receipt.reason)
          return
        }
        clearWatchdog()
        // §6.4 首次绑定：把回执 generation 交给 attach 的 accepted 守卫。
        receiptGenerationId = receipt.receipt.generationId
        // 写作变体：把已校验回执交给调用方关联结果回看；既有调用方不传则无行为。
        options.onAcceptReceipt?.(receipt.receipt)
        await attachEventStream(
          {
            sessionRef: expectedSubmission.sessionRef,
            draftToken: expectedSubmission.draftToken,
            editorIntentHash: expectedSubmission.editorIntentHash,
          },
          expectedSubmission.attachRetryDelaysMs,
          receiptGenerationId,
        )
        return
      }
      // D-24（§5.3 第 2 行）：状态通过但 Content-Type 不是 SSE 就在消费流之前
      // fail-closed（不武装空闲计时、不读 body）；legacy 收到 202 也走这里。
      clearWatchdog()
      if (settlement.settle()) {
        options.onProtocolError?.(`unexpected_content_type:${firstContentType ?? 'none'}`)
      }
    } catch (error) {
      clearWatchdog()
      if ((error as Error).name !== 'AbortError' && settlement.settle()) {
        options.onNetworkError?.(error as Error)
      }
    }
  })()

  return (reason: ResearchStreamAbortReason = 'user_cancel') => {
    // 调用方主动中止：区分原因（仅 timeout 可重试——此处必非 timeout），
    // 并让终止路径保持"只结算一次"。timeout 由空闲看门狗自行 abort。
    // PR-7：同时中止两阶段与 attach 退避定时器（不再发下一次 POST）。
    if (abortReason === null) abortReason = reason
    clearWatchdog()
    clearAttachRetry()
    clearAutoReadingRetry()
    controller.abort()
  }
}

/**
 * 既有聊天 SSE 入口（签名与原判别联合保持不变；写作变体见
 * `openResearchWritingStream`，二者共用同一传输实现）。
 */
export function openResearchChatStream(
  options: ResearchChatStreamOptions,
): (reason?: ResearchStreamAbortReason) => void {
  return openResearchStreamImpl(options)
}

/**
 * Issue #1048 PR7：打开写作提交 SSE 流（两步传输与会话提交同构）。
 *
 * 独立导出以免把写作变体混入既有 `ResearchChatStreamOptions` 判别联合
 * （既有调用方的类型收窄与行为保持不变）。
 */
export function openResearchWritingStream(
  options: ResearchWritingStreamOptions,
): (reason?: ResearchStreamAbortReason) => void {
  return openResearchStreamImpl(options)
}

// ── 会话列表 / 创建（#602 第三批 PR-2；契约 research-session-v1） ──

/**
 * `GET /chat/sessions` 查询参数（02 §3 `list_query`）：
 * 只允许 cursor/limit/kind，**没有 source_id**（已知契约缺口，见 DESIGN §4.1）。
 */
export interface ListChatSessionsParams {
  kind: 'global' | 'source' | 'all'
  cursor?: string | null
  limit?: number
}

/** 新协议请求头（所有会话列表/创建请求必带，02 §2）。 */
const sessionContractHeaders = {
  [SESSION_CONTRACT_HEADER]: SESSION_CONTRACT_VERSION,
} as const

/**
 * 执行事实协商头（#1502 P6）：只声明 `context-execution-v1`，不携带
 * session 契约。
 *
 * Job 详情不是会话读面，不能复用 `sessionExecutionHeaders`（会多挂
 * `X-Research-Session-Contract`，把 Job GET 误标成会话请求）。
 */
const executionFactsHeaders = {
  [CONTEXT_EXECUTION_HEADER]: CONTEXT_EXECUTION_CONTRACT,
} as const

/**
 * 会话读面协商头（详情 GET / 查回 GET / 兑换 POST）：session 契约 +
 * `#1502 P6` 执行事实投影。
 *
 * 只挂其中一个头会让服务端不返回 `context_execution`：详情读面缺执行头时
 * 刷新回填的 user 徽标恒为「未知（未记录）」——与本 PR 的诚实呈现目标相悖。
 */
const sessionExecutionHeaders = {
  ...sessionContractHeaders,
  ...executionFactsHeaders,
} as const

/** #1482 PR4：思维导图节点绑定会话协议头。 */
export const MIND_MAP_SESSION_HEADER = 'X-Research-Mind-Map' as const
export const MIND_MAP_SESSION_CONTRACT = 'v1' as const

/**
 * 绑定节点会话请求头：节点 create/读面必须同时带 session 契约 + 导图契约；
 * 读面再带执行事实投影（与全局详情一致）。
 */
const mindMapSessionHeaders = {
  ...sessionExecutionHeaders,
  [MIND_MAP_SESSION_HEADER]: MIND_MAP_SESSION_CONTRACT,
} as const

/**
 * `GET /v1/research/projects/{project_id}/chat/sessions`（list_query → list_response）。
 *
 * 返回**原始 JSON**：`list_response` 的严格校验由调用方经
 * `session-contract.parseListResponse` 完成（本函数只负责传输与协议头）。
 */
export async function listChatSessions(
  projectId: string,
  params: ListChatSessionsParams,
): Promise<unknown> {
  const query: Record<string, string | number> = { kind: params.kind }
  if (params.cursor !== undefined && params.cursor !== null) query.cursor = params.cursor
  if (params.limit !== undefined) query.limit = params.limit
  const response = await apiClient.get<unknown>(
    researchPath(projectId, 'chat', 'sessions'),
    { params: query, headers: sessionContractHeaders },
  )
  return response.data
}

/** `create_request`（02 §3）：body 只有 `{session_id}`。 */
export interface CreateChatSessionInput {
  kind: 'global' | 'source'
  /** kind=source 时必填（绑定当前来源，不可变）。 */
  sourceId?: string | null
  /** 客户端生成，`^[A-Za-z0-9_-]{1,128}$`；网络重试必须复用同一值（§4.3）。 */
  sessionId: string
  /**
   * #1482 PR4：绑定思维导图节点。与 `sessionId` 一起提交；服务端要求成对，
   * 绑定行的全局 editor GET/PUT 404，节点 editor 句柄只从 create 响应获取。
   */
  mindMap?: { jobId: string; nodeId: string } | null
}

/**
 * `POST /v1/research/projects/{project_id}/chat/sessions`
 * 或 `POST .../sources/{source_id}/chat/sessions`（create_request → create_response）。
 *
 * 返回**原始 JSON**：`create_response` 6 键严格校验由调用方完成
 * （PR-2 决定 R5：解析放 `use-research-sessions.ts`，本函数只做传输）。
 */
export async function createChatSession(
  projectId: string,
  input: CreateChatSessionInput,
): Promise<unknown> {
  const path =
    input.kind === 'source'
      ? researchPath(projectId, 'sources', input.sourceId ?? '', 'chat', 'sessions')
      : researchPath(projectId, 'chat', 'sessions')
  const response = await apiClient.post<unknown>(
    path,
    {
      session_id: input.sessionId,
      ...(input.mindMap === null || input.mindMap === undefined
        ? {}
        : {
            mind_map_job_id: input.mindMap.jobId,
            mind_map_node_id: input.mindMap.nodeId,
          }),
    },
    {
      headers:
        input.mindMap === null || input.mindMap === undefined
          ? sessionContractHeaders
          : mindMapSessionHeaders,
    },
  )
  return response.data
}

// ── 编辑器状态（#602 第三批 PR-3；DESIGN §5，02 §4） ──

/** `GET/PUT .../editor-state` 的目标会话（全局或来源绑定）。 */
export interface EditorStateTarget {
  kind: 'global' | 'source'
  sessionId: string
  /** kind=source 时必填（绑定来源，不可变）。 */
  sourceId?: string | null
}

const editorStatePath = (projectId: string, target: EditorStateTarget): string =>
  target.kind === 'source'
    ? researchPath(projectId, 'sources', target.sourceId ?? '', 'chat', 'sessions', target.sessionId, 'editor-state')
    : researchPath(projectId, 'chat', 'sessions', target.sessionId, 'editor-state')

/**
 * `GET .../editor-state`（editor_response）。
 *
 * 返回**原始 JSON**：严格校验由调用方经 `session-contract.parseEditorResponse`
 * 完成（PR-3 决定 R4：本函数只负责传输与协议头）。
 */
export async function getEditorState(
  projectId: string,
  target: EditorStateTarget,
): Promise<unknown> {
  const response = await apiClient.get<unknown>(editorStatePath(projectId, target), {
    headers: sessionContractHeaders,
  })
  return response.data
}

/**
 * `PUT .../editor-state`（editor_save_request → save_response）。
 *
 * 返回**原始 JSON**：严格校验由调用方经 `session-contract.parseSaveResponse`
 * 完成；`mutation_id` 由调用方生成并在重试/跨代际接管时原样复用。
 */
export async function putEditorState(
  projectId: string,
  target: EditorStateTarget,
  body: EditorSaveRequestWire,
): Promise<unknown> {
  const response = await apiClient.put<unknown>(editorStatePath(projectId, target), body, {
    headers: sessionContractHeaders,
  })
  return response.data
}

// ── 自动阅读预检（#1768 PR6；契约 A/C1） ──

/** 预检请求体（wire）：`source_scope` 由调用方按会话 kind 转换/省略。 */
export interface ChatPreflightRequestBody {
  readonly query: string
  readonly model_id: string
  readonly source_scope?: unknown
  readonly note_ids?: readonly string[]
  readonly editor_revision?: number | null
  readonly check_seq: number
  readonly decision_id?: string
}

/** 预检结果：成功带诊断；失败带 HTTP 状态（网络错误为 null）与错误码。 */
export type ChatPreflightResult =
  | {
      readonly ok: true
      readonly diagnostic: PreflightDiagnostic
      readonly httpStatus: number
    }
  | {
      readonly ok: false
      readonly httpStatus: number | null
      readonly code: string | null
      readonly retryable: boolean
      readonly message: string | null
    }

/** 预检内部选项（可省略）：测试注入退避延迟/睡眠实现/取消信号。 */
export interface ChatPreflightOptions {
  readonly signal?: AbortSignal
  readonly retryDelaysMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
}

/** 预检网络错误/503 的指数退避缺省延迟（单次 ≤2000ms、最多 3 次重试）。 */
export const DEFAULT_CHAT_PREFLIGHT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000]

const isAbortError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { name?: unknown; code?: unknown }
  return (
    record.name === 'AbortError'
    || record.name === 'CanceledError'
    || record.code === 'ERR_CANCELED'
  )
}

const abortedPreflightResult = (): ChatPreflightResult => ({
  ok: false,
  httpStatus: null,
  code: 'aborted',
  retryable: false,
  message: null,
})

/**
 * 自动阅读预检（`POST .../chat/sessions/{session_id}/preflight`）。
 *
 * - 200 JSON → `parsePreflightDiagnostic`；解析失败 → `invalid_preflight_response`；
 * - 网络错误/无响应 → 指数退避重试（单次 ≤2000ms、最多 3 次重试，共 4 次尝试；
 *   默认 `[250, 500, 1000]`），仍失败 → `network_error`（retryable）；
 * - 503 且 `detail.retryable === true` → 同一退避重试；否则失败（不重试）；
 * - 409/404/403/422/401 及其它 5xx → 不自动重试，返回失败（code 取 detail.code）；
 * - Abort 不重试；成功不写 store（由 hook 应用结果）。
 */
export async function getChatPreflight(
  input: {
    readonly projectId: string
    readonly sessionId: string
    readonly body: ChatPreflightRequestBody
  },
  options: ChatPreflightOptions = {},
): Promise<ChatPreflightResult> {
  const path = researchPath(
    input.projectId,
    'chat',
    'sessions',
    encodeURIComponent(input.sessionId),
    'preflight',
  )
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_CHAT_PREFLIGHT_RETRY_DELAYS_MS
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const signal = options.signal
  const waitBeforeRetry = async (index: number): Promise<boolean> => {
    if (signal?.aborted) return false
    await sleep(Math.min(2000, Math.max(0, retryDelaysMs[index] ?? 0)))
    return signal?.aborted !== true
  }
  let attempt = 0
  for (;;) {
    if (signal?.aborted) return abortedPreflightResult()
    let response
    try {
      response = await apiClient.post<unknown>(path, input.body, {
        headers: {
          ...sessionExecutionHeaders,
          // 计划 §3 A/L39：headed 请求沿用既有 C-05 契约头；预检与正式提交
          // 同按会话 kind 定值（global 带 source_scope → c05-v1，source → v1）。
          'X-Research-Contract':
            input.body.source_scope !== undefined ? 'c05-v1' : 'v1',
          'Content-Type': 'application/json',
          [AUTO_READING_HEADER]: AUTO_READING_VERSION,
        },
        signal,
        validateStatus: () => true,
      })
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return abortedPreflightResult()
      if (attempt < retryDelaysMs.length) {
        const proceed = await waitBeforeRetry(attempt)
        if (!proceed) return abortedPreflightResult()
        attempt += 1
        continue
      }
      const message =
        error instanceof Error && error.message.length > 0 ? error.message : null
      return {
        ok: false,
        httpStatus: null,
        code: 'network_error',
        retryable: true,
        message,
      }
    }
    const status = response.status
    const data: unknown = response.data
    if (status === 200) {
      const diagnostic = parsePreflightDiagnostic(data)
      if (diagnostic === null) {
        return {
          ok: false,
          httpStatus: 200,
          code: 'invalid_preflight_response',
          retryable: false,
          message: null,
        }
      }
      return { ok: true, diagnostic, httpStatus: 200 }
    }
    const detail = isPlainRecord(data) && isPlainRecord(data.detail) ? data.detail : null
    const code =
      detail !== null && typeof detail.code === 'string' && detail.code.length > 0
        ? detail.code
        : null
    const detailRetryable =
      detail !== null && typeof detail.retryable === 'boolean' ? detail.retryable : null
    const message =
      detail !== null && typeof detail.message === 'string' ? detail.message : null
    if (status === 503 && detailRetryable === true) {
      if (attempt < retryDelaysMs.length) {
        const proceed = await waitBeforeRetry(attempt)
        if (!proceed) return abortedPreflightResult()
        attempt += 1
        continue
      }
      return { ok: false, httpStatus: 503, code, retryable: true, message }
    }
    return {
      ok: false,
      httpStatus: status,
      code,
      retryable: detailRetryable ?? false,
      message,
    }
  }
}

// ── 提交查回（#602 第三批 PR-5a；DESIGN §3.5/§6.7，02 §3） ──

/** 提交查回目标；`kind=source` 时 `sourceId` 必填（绑定当前来源）。 */
export interface ChatSubmissionTarget {
  kind: 'global' | 'source'
  sourceId?: string | null
}

const chatSubmissionPath = (
  projectId: string,
  target: ChatSubmissionTarget,
  sessionId: string,
  draftToken: string,
): string => {
  const encodedSession = encodeURIComponent(sessionId)
  const encodedToken = encodeURIComponent(draftToken)
  return target.kind === 'source'
    ? researchPath(
        projectId,
        'sources',
        target.sourceId ?? '',
        'chat',
        'sessions',
        encodedSession,
        'submissions',
        encodedToken,
      )
    : researchPath(
        projectId,
        'chat',
        'sessions',
        encodedSession,
        'submissions',
        encodedToken,
      )
}

/**
 * `GET .../chat/sessions/{session_id}/submissions/{draft_token}`（submission_response）。
 *
 * 返回**原始 JSON**：严格校验由调用方经
 * `session-contract.parseSubmissionResponse` 完成（PR-5a 决定与 PR-2/PR-3 一致：
 * 本函数只负责传输与协议头）。查回可重复执行，服务端不得产生新 Generation。
 */
export async function getChatSubmission(
  projectId: string,
  target: ChatSubmissionTarget,
  sessionId: string,
  draftToken: string,
): Promise<unknown> {
  // #1768 PR6：查回若命中登记过的自动阅读提交，挂协商头并把成功体的可选
  // `detail`（服务拒长终态）归并到同一提交幂等键。返回值保持原始 JSON。
  const lookupTarget =
    target.kind === 'source'
      ? { kind: 'source' as const, sourceId: target.sourceId ?? '' }
      : { kind: 'global' as const }
  const autoReadingMeta = getAutoReadingMetaForLookup({
    projectId,
    target: lookupTarget,
    sessionId,
    draftToken,
  })
  const response = await apiClient.get<unknown>(
    chatSubmissionPath(projectId, target, sessionId, draftToken),
    {
      headers: {
        ...sessionExecutionHeaders,
        ...(autoReadingMeta !== null
          ? { [AUTO_READING_HEADER]: AUTO_READING_VERSION }
          : {}),
        ...(noteContextNegotiationEnabled
          ? { [NOTE_CONTEXT_HEADER]: NOTE_CONTEXT_CONTRACT_VERSION }
          : {}),
      },
    },
  )
  if (autoReadingMeta !== null) {
    const body = isPlainRecord(response.data) ? response.data : null
    const detail =
      body !== null && isPlainRecord(body.detail) ? body.detail : undefined
    if (detail !== undefined) {
      const parsed = parseLookupAutoReadingDetail(detail)
      if (
        parsed !== null
        && (parsed.preflight !== null
          || parsed.reason !== null
          || parsed.code === 'context_limit_exceeded')
      ) {
        recordAutoReadingOutcome(
          { lookup: { projectId, target: lookupTarget, sessionId, draftToken } },
          {
            kind: 'lookup_service_rejected',
            httpStatus: null,
            code: parsed.code,
            reason: parsed.reason,
            preflight: parsed.preflight,
            missing: parsed.preflight?.readingPlan?.missing ?? [],
            clarification: null,
            unresolved: null,
            retryable: parsed.preflight?.retryable ?? null,
            requestId: parsed.preflight?.requestId ?? null,
            draftToken,
            idempotencyKey: autoReadingMeta.idempotencyKey,
          },
        )
      }
    }
  }
  return response.data
}

/** #1500 P10：长笔记上下文兑换请求（camel 入参，wire 为 snake_case）。 */
export interface NoteContextExchangeInput {
  readonly noteContextRef: string
  readonly synthesisScope: NoteContextSynthesisScope
  readonly sessionId: string
  readonly draftToken: string
  readonly executionEpoch: number
  /**
   * 服务端冻结的执行模型（来自交接投影的 `model.model_id`）。
   * 不得用编辑器当前选择的模型覆盖（P10 D2：冻结语义）。
   */
  readonly modelId: string
  readonly kind: 'global' | 'source'
  readonly sourceId?: string | null
}

/**
 * `POST .../note-context/exchange`（C4 兑换）。
 *
 * 返回**原始 JSON**：严格校验由调用方经
 * `session-contract.parseNoteContextExchangeResponse` 完成。
 * global 会话不发送 `source_id`（后端 schema 拒绝多余键）。
 */
export async function exchangeNoteContext(
  projectId: string,
  input: NoteContextExchangeInput,
): Promise<unknown> {
  const body: Record<string, unknown> = {
    note_context_ref: input.noteContextRef,
    synthesis_scope: input.synthesisScope,
    session_id: input.sessionId,
    draft_token: input.draftToken,
    execution_epoch: input.executionEpoch,
    model_id: input.modelId,
    kind: input.kind,
  }
  if (input.kind === 'source' && input.sourceId !== undefined && input.sourceId !== null) {
    body.source_id = input.sourceId
  }
  const response = await apiClient.post<unknown>(
    researchPath(projectId, 'note-context', 'exchange'),
    body,
    {
      headers: {
        ...sessionExecutionHeaders,
        ...(noteContextNegotiationEnabled
          ? { [NOTE_CONTEXT_HEADER]: NOTE_CONTEXT_CONTRACT_VERSION }
          : {}),
      },
    },
  )
  return response.data
}
