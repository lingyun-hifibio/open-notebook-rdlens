/**
 * #1482 PR4：思维导图节点会话的本地绑定与响应解析。
 *
 * 边界：
 * - 纯函数/存储层，不依赖 React，便于单测；
 * - 节点唯一 editor 句柄只信 create 响应（11 键）；绑定行全局 editor
 *   GET/PUT 404，本模块绝不要求全局 editor 端点；
 * - 会话 id 与首轮幂等键按 `project/job/node` 持久化：重开节点复用同一
 *   `sess_*` 与同一首轮 key，跨设备不保证（契约已声明）；
 * - 解析 fail-closed：job/node 不匹配、session_ref 非法、editor 字段缺失
 *   一律拒绝，避免把别的节点/会话的句柄写进本地。
 */

export const MIND_MAP_NODE_SESSION_STORAGE_KEY = 'rdlens' + '.mind-map-node-session.v1'

/** 服务端绑定行首轮状态（`binding_api_fields` 公开值）。 */
export type MindMapFirstTurnState = 'not_started' | 'accepted' | 'rejected' | 'unknown'

export interface MindMapNodeBinding {
  mindMapJobId: string
  mindMapNodeId: string
  mindMapArtifactId: string | null
  firstTurnState: MindMapFirstTurnState
  /** 服务端已持久化的首轮 key；null = 尚未分配。 */
  firstTurnIdempotencyKey: string | null
}

/** create 响应里本面板需要的部分（11 键中的会话句柄 + 5 个绑定键）。 */
export interface MindMapNodeCreateHandle {
  sessionId: string
  editorRevision: number
  editorIntentHash: string | null
  binding: MindMapNodeBinding
}

export interface StoredNodeSession {
  sessionId: string
  /** 客户端已尝试过首轮（无论成败）：用于「失败不重复自动发送」。 */
  firstTurnAttempted?: boolean
  firstTurnKey?: string
  firstTurnQuery?: string
}

export type ParseMindMapCreateResult =
  | { ok: true; value: MindMapNodeCreateHandle }
  | { ok: false; reason: string }

const SESSION_ID_PATTERN = /^sess_[A-Za-z0-9_-]{1,120}$/
const FIRST_TURN_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export function isMindMapSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value)
}

export function isFirstTurnKey(value: unknown): value is string {
  return typeof value === 'string' && FIRST_TURN_KEY_PATTERN.test(value)
}

/** `crypto.randomUUID()`（jsdom/Node 18+；无 crypto 时退化为时间+随机串）。 */
function randomUUID(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/** `sess_<uuid>`：契约要求不能带 `mm_` 前缀。 */
export function newNodeSessionId(): string {
  return `sess_${randomUUID()}`
}

/** 首轮幂等键：后续重试必须复用同一值。 */
export function newFirstTurnKey(): string {
  return randomUUID()
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const readString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

function normalizeFirstTurnState(value: unknown): MindMapFirstTurnState {
  if (
    value === 'not_started' ||
    value === 'accepted' ||
    value === 'rejected' ||
    value === 'unknown'
  ) {
    return value
  }
  return 'unknown'
}

/**
 * 严格解析绑定会话 create 响应。
 *
 * 不复用 `use-research-sessions.ts` 的 `parseCreateResponse`：后者对 6 键做
 * 精确键集合校验，绑定响应多出 5 个绑定键会被判非法。
 */
export function parseMindMapNodeCreateResponse(
  raw: unknown,
  expected: { jobId: string; nodeId: string },
): ParseMindMapCreateResult {
  if (!isRecord(raw)) return { ok: false, reason: 'not_object' }

  const sessionRef = raw.session_ref
  const sessionId = isRecord(sessionRef) ? readString(sessionRef.session_id) : null
  if (!isMindMapSessionId(sessionId)) return { ok: false, reason: 'session_ref' }

  const editorRevision = raw.editor_revision
  if (typeof editorRevision !== 'number' || !Number.isInteger(editorRevision) || editorRevision < 0) {
    return { ok: false, reason: 'editor_revision' }
  }

  const editorIntentHash =
    raw.editor_intent_hash === null ? null : readString(raw.editor_intent_hash)
  if (raw.editor_intent_hash !== null && editorIntentHash === null) {
    return { ok: false, reason: 'editor_intent_hash' }
  }

  const jobId = readString(raw.mind_map_job_id)
  if (jobId !== expected.jobId) return { ok: false, reason: 'job_mismatch' }
  const nodeId = readString(raw.mind_map_node_id)
  if (nodeId !== expected.nodeId) return { ok: false, reason: 'node_mismatch' }

  const artifactId =
    raw.mind_map_artifact_id === null ? null : readString(raw.mind_map_artifact_id)
  if (raw.mind_map_artifact_id !== null && artifactId === null) {
    return { ok: false, reason: 'mind_map_artifact_id' }
  }

  const key = raw.first_turn_idempotency_key
  const firstTurnIdempotencyKey = key === null || key === undefined ? null : readString(key)
  if (key !== null && key !== undefined && !isFirstTurnKey(firstTurnIdempotencyKey)) {
    return { ok: false, reason: 'first_turn_idempotency_key' }
  }

  return {
    ok: true,
    value: {
      sessionId,
      editorRevision,
      editorIntentHash,
      binding: {
        mindMapJobId: jobId,
        mindMapNodeId: nodeId,
        mindMapArtifactId: artifactId,
        firstTurnState: normalizeFirstTurnState(raw.first_turn_state),
        firstTurnIdempotencyKey,
      },
    },
  }
}

/** 节点会话存储键：分片编码，避免 job/node 里的分隔符碰撞。 */
export function nodeSessionStorageKey(
  projectId: string,
  jobId: string,
  nodeId: string,
): string {
  return [projectId, jobId, nodeId].map((part) => encodeURIComponent(part)).join('/')
}

function readAll(): Record<string, StoredNodeSession> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(MIND_MAP_NODE_SESSION_STORAGE_KEY)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const out: Record<string, StoredNodeSession> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!isRecord(value)) continue
      const sessionId = value.sessionId
      if (!isMindMapSessionId(sessionId)) continue
      const entry: StoredNodeSession = { sessionId }
      if (value.firstTurnAttempted === true) entry.firstTurnAttempted = true
      if (isFirstTurnKey(value.firstTurnKey)) entry.firstTurnKey = value.firstTurnKey
      if (typeof value.firstTurnQuery === 'string' && value.firstTurnQuery.length > 0) {
        entry.firstTurnQuery = value.firstTurnQuery
      }
      out[key] = entry
    }
    return out
  } catch {
    return {}
  }
}

function writeAll(next: Record<string, StoredNodeSession>): void {
  if (typeof window === 'undefined') return
  // 审查 Low：localStorage 不能无限增长。节点会话只用于重开时复用
  // `sess_`/首轮 key，超过上限后淘汰最久未写入的条目（Object 插入序）。
  const MAX_NODE_SESSIONS = 100
  const keys = Object.keys(next)
  if (keys.length > MAX_NODE_SESSIONS) {
    for (const key of keys.slice(0, keys.length - MAX_NODE_SESSIONS)) {
      delete next[key]
    }
  }
  try {
    window.localStorage.setItem(MIND_MAP_NODE_SESSION_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用（隐私模式/配额）：降级为本次浏览内内存状态，不阻断会话。
  }
}

export function readNodeSession(
  projectId: string,
  jobId: string,
  nodeId: string,
): StoredNodeSession | null {
  return readAll()[nodeSessionStorageKey(projectId, jobId, nodeId)] ?? null
}

export function saveNodeSession(
  projectId: string,
  jobId: string,
  nodeId: string,
  entry: StoredNodeSession,
): void {
  const all = readAll()
  all[nodeSessionStorageKey(projectId, jobId, nodeId)] = entry
  writeAll(all)
}

/**
 * 绑定失效（404/410、deleted session）时清除该节点的本地会话：
 * 下一次打开/重试会重新 `sess_` + 首轮 key，避免对已删除绑定无限重试。
 */
export function clearNodeSession(projectId: string, jobId: string, nodeId: string): void {
  const all = readAll()
  const key = nodeSessionStorageKey(projectId, jobId, nodeId)
  if (!(key in all)) return
  delete all[key]
  writeAll(all)
}

/** 仅测试/登出场景使用：清空本模块命名空间。 */
export function clearAllNodeSessions(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(MIND_MAP_NODE_SESSION_STORAGE_KEY)
  } catch {
    // ignore
  }
}

/** 从 SSE/HTTP 错误体提取稳定码（`{detail:{code}}` / `{code}`）。 */
export function extractMindMapErrorCode(body: unknown): string | null {
  if (!isRecord(body)) return null
  const direct = readString(body.code)
  if (direct !== null) return direct
  const detail = body.detail
  if (isRecord(detail)) return readString(detail.code)
  return null
}
