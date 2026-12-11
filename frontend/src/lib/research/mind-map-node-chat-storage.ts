/**
 * #1482 PR6 follow-up：节点对话的本地草稿 / 滚动位置。
 *
 * 每个 `mind_map_chat:${jobId}:${nodeId}` 一条 sessionStorage 记录，切换
 * 节点或关闭面板后重开可恢复；服务端历史与幂等键不在这里，避免把未发送
 * 文本误当成已提交轮次。
 */

export interface MindMapNodeChatLocalState {
  draft: string
  scrollTop: number
}

export function mindMapNodeChatStorageKey(jobId: string, nodeId: string): string {
  return `mind_map_chat:${jobId}:${nodeId}`
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

export function readMindMapNodeChatState(
  jobId: string,
  nodeId: string,
): MindMapNodeChatLocalState | null {
  const store = storage()
  if (store === null) return null
  let raw: string | null
  try {
    raw = store.getItem(mindMapNodeChatStorageKey(jobId, nodeId))
  } catch {
    return null
  }
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return null
    const record = parsed as { draft?: unknown; scrollTop?: unknown }
    return {
      draft: typeof record.draft === 'string' ? record.draft : '',
      scrollTop:
        typeof record.scrollTop === 'number' && Number.isFinite(record.scrollTop)
          ? Math.max(0, record.scrollTop)
          : 0,
    }
  } catch {
    return null
  }
}

function write(jobId: string, nodeId: string, patch: Partial<MindMapNodeChatLocalState>): void {
  const store = storage()
  if (store === null) return
  const current = readMindMapNodeChatState(jobId, nodeId) ?? { draft: '', scrollTop: 0 }
  const next: MindMapNodeChatLocalState = { ...current, ...patch }
  try {
    if (next.draft === '' && next.scrollTop === 0) {
      store.removeItem(mindMapNodeChatStorageKey(jobId, nodeId))
      return
    }
    store.setItem(mindMapNodeChatStorageKey(jobId, nodeId), JSON.stringify(next))
  } catch {
    // 隐私模式/配额满：草稿持久化失败不影响发送。
  }
}

export function saveMindMapNodeChatDraft(jobId: string, nodeId: string, draft: string): void {
  write(jobId, nodeId, { draft })
}

export function saveMindMapNodeChatScroll(
  jobId: string,
  nodeId: string,
  scrollTop: number,
): void {
  write(jobId, nodeId, { scrollTop: Math.max(0, Math.floor(scrollTop)) })
}

export function clearMindMapNodeChatState(jobId: string, nodeId: string): void {
  const store = storage()
  if (store === null) return
  try {
    store.removeItem(mindMapNodeChatStorageKey(jobId, nodeId))
  } catch {
    // ignore
  }
}
