'use client'

/**
 * #1482 思维导图读面 hook（历史列表 / 单份文档）。
 *
 * 与搜索历史同款查询纪律：
 * - 工作台内使用尾随身份段的判别键（owner 带 viewer、Admin 只读不带 viewer），
 *   项目/身份切换后旧缓存不可见且 in-flight 请求被 cancelQueries 中止；
 * - 只读端点 `retry: false`：重试只由用户显式点击触发，不做重试风暴；
 * - `staleTime: 0`：权限/版本变化后重新读取时拿到现行结论（不消费旧缓存）；
 * - 列表 keyset 游标分页（页大小 20，`load more` 追加）。
 */

import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import {
  QUERY_KEYS,
  adminReadonlyResearchIdentity,
  ownerResearchIdentity,
  researchMindMapIdentityKey,
  researchMindMapsIdentityKey,
  type ResearchQueryIdentity,
} from '@/lib/api/query-client'
import { useResearchWorkspaceOptional } from '@/lib/embedded/workspace-context'
import { getMindMap, listMindMaps } from '@/lib/research/api'
import { parseMindMapDocument, parseMindMapSummaryPage } from '@/lib/research/mind-map'

export const MIND_MAP_PAGE_SIZE = 20

interface MindMapQueryIdentity {
  identity: ResearchQueryIdentity | null
  hasWorkspace: boolean
}

function useMindMapQueryIdentity(): MindMapQueryIdentity {
  const workspace = useResearchWorkspaceOptional()
  if (!workspace) return { identity: null, hasWorkspace: false }
  const generation = workspace.authGeneration ?? 0
  if (workspace.role === 'admin_readonly') {
    return {
      identity: adminReadonlyResearchIdentity(workspace.projectId, generation),
      hasWorkspace: true,
    }
  }
  if (!workspace.userId) return { identity: null, hasWorkspace: true }
  return {
    identity: ownerResearchIdentity(
      workspace.projectId,
      workspace.userId,
      generation,
    ),
    hasWorkspace: true,
  }
}

/**
 * 历史导图列表。`enabled` 允许面板关闭/能力未开时不发起请求；畸形响应
 * 直接进入 error（不渲染半条历史）。
 */
export function useResearchMindMaps(
  projectId: string,
  options: { enabled?: boolean } = {},
) {
  const { identity, hasWorkspace } = useMindMapQueryIdentity()
  return useInfiniteQuery({
    queryKey: identity
      ? researchMindMapsIdentityKey(identity)
      : QUERY_KEYS.researchMindMaps(projectId),
    queryFn: async ({ pageParam, signal }) => {
      const page = await listMindMaps(
        projectId,
        {
          limit: MIND_MAP_PAGE_SIZE,
          ...(pageParam ? { cursor: pageParam as string } : {}),
        },
        signal,
      )
      const parsed = parseMindMapSummaryPage(page)
      if (parsed === null) throw new Error('invalid_mind_map_list')
      return parsed
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: !!projectId && (options.enabled ?? true) && (!hasWorkspace || identity !== null),
    staleTime: 0,
    retry: false,
  })
}

/** 单份导图文档（`jobId=null` 不请求；结构畸形 → error）。 */
export function useResearchMindMap(
  projectId: string,
  jobId: string | null,
  options: { enabled?: boolean } = {},
) {
  const { identity, hasWorkspace } = useMindMapQueryIdentity()
  return useQuery({
    queryKey: identity
      ? researchMindMapIdentityKey(identity, jobId ?? '')
      : QUERY_KEYS.researchMindMap(projectId, jobId ?? ''),
    queryFn: async ({ signal }) => {
      const raw = await getMindMap(projectId, jobId as string, signal)
      const parsed = parseMindMapDocument(raw)
      if (parsed === null) throw new Error('invalid_mind_map_document')
      return parsed
    },
    enabled:
      !!projectId &&
      jobId !== null &&
      (options.enabled ?? true) &&
      (!hasWorkspace || identity !== null),
    // 完成后的文档不可变；但撤权/历史读面语义要求每次打开都按现行权限读取。
    staleTime: 0,
    retry: false,
  })
}
