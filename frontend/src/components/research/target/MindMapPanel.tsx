'use client'

/**
 * #1482 默认研究工作台思维导图（中央次级视图）。
 *
 * 数据/状态边界：
 * - 创建走唯一 Jobs Provider（`registerJob`），状态只信服务端 GET；本面板
 *   不伪造树/进度，终态前不绘制节点；
 * - 历史列表与单份文档来自只读 API（身份判别查询键），畸形响应 fail-closed；
 * - 引用打开请求携带 `mindMap:{jobId}` + 成对 `doc_id/doc_version`，由阅读器
 *   走精确版本端点（缺失/退役不回落最新版）；
 * - 幂等键在一次“用户发起”内冻结：consent 确认/同一错误重试复用同键，
 *   成功后或范围/关注点变化才换新键，重复点击只发一次；
 * - 树顺序唯一真源 `children_order`；节点不可读时标题/摘要由服务端遮蔽，
 *   本组件不渲染 `original_text`。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import { useMediaQuery } from '@/lib/hooks/use-media-query'
import { useResearchGlobalModel, researchModelBlockedHint } from '@/lib/hooks/use-research-global-model'
import { useResearchJobsController } from '../ResearchJobsProvider'
import { useResearchSources } from '@/lib/hooks/use-research'
import {
  useResearchMindMap,
  useResearchMindMaps,
} from '@/lib/hooks/use-research-mind-maps'
import { useTranslation } from '@/lib/hooks/use-translation'
import { formatResearchTimestamp } from '@/lib/research/format'
import {
  buildMindMapTree,
  findMindMapNode,
  isActiveMindMapJobStatus,
  mindMapFailureKey,
  mindMapJobFrom,
  mindMapReadFailureKey,
  mindMapReasonKey,
} from '@/lib/research/mind-map'
import {
  fitMindMapView,
  layoutMindMap,
  type MindMapViewport,
} from '@/lib/research/mind-map-layout'
import { extractResearchErrorCode } from '@/lib/research/errors'
import { formatScopeLabel, useResearchScope } from '@/lib/research/scope'
import { MindMapTree } from './MindMapTree'
import { MindMapNodePane } from './MindMapNodePane'
import { MindMapCreateDialog } from './MindMapCreateDialog'
import { useMindMapNodeChatHostOptional } from './MindMapNodeChatHost'
import type { TargetReaderOpenRequest } from './target-reader-state'

interface MindMapPanelProps {
  /** 任务卡/历史进入时预选的 job_id；null = 空态/历史列表。 */
  initialJobId: string | null
  onOpenExactVersion: (request: TargetReaderOpenRequest) => void
}

type CreateState =
  | { status: 'idle' }
  | { status: 'creating' }
  | { status: 'created'; jobId: string }
  | { status: 'error'; code: string | null }

const MIN_SCALE = 0.6
const MAX_SCALE = 2

/**
 * 手动缩放步进：fit 可低于手动下限（fitMinScale=0.35），手动缩放不得反向
 * 跳变——已到边界时该方向无效，向另一方向则进入 [MIN_SCALE, MAX_SCALE]。
 */
export function stepManualScale(scale: number, delta: number): number {
  const bounded = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale + delta))
  return delta < 0 ? Math.min(scale, bounded) : Math.max(scale, bounded)
}

export function MindMapPanel({ initialJobId, onOpenExactVersion }: MindMapPanelProps) {
  const { t, language } = useTranslation()
  const { projectId, isAdminReadonly } = useResearchWorkspace()
  const scopeApi = useResearchScope()
  const sourcesQuery = useResearchSources(projectId)
  const jobsController = useResearchJobsController()
  const {
    mindMapRead,
    mindMapCreate,
    mindMapNodeChat,
    canExecute,
    confirmedModelId,
    confirmedModelIsExternal,
    blockedReason,
    localModelUnavailableMessage,
  } = useResearchGlobalModel()

  const [selectedJobId, setSelectedJobId] = useState<string | null>(initialJobId)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  /** 已把「首屏只展开根」应用到哪个文档 key（`job_id:generation_id`）。 */
  const [collapsedDocKey, setCollapsedDocKey] = useState<string | null>(null)
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null)
  const [createState, setCreateState] = useState<CreateState>({ status: 'idle' })
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [dialogSeed, setDialogSeed] = useState<{
    sourceIds: string[]
    focus: string
    language: 'zh' | 'en'
  } | null>(null)
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const [viewportSize, setViewportSize] = useState<MindMapViewport>({
    width: 0,
    height: 0,
  })
  // 子组件在 layout effect 里先于父组件上报真实尺寸；fit 必须读这份同步值，
  // 否则同一 commit 里读到的仍是上一次渲染的 state（切 job/窗口 resize）。
  const viewportSizeRef = useRef<MindMapViewport>({ width: 0, height: 0 })
  const handleViewportResize = useCallback((size: MindMapViewport) => {
    viewportSizeRef.current = size
    setViewportSize(size)
  }, [])
  const isNarrow = useMediaQuery('(max-width: 767px)')
  const isSheet = useMediaQuery('(max-width: 1023px)')
  const responseLanguage: 'zh' | 'en' = language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const [watchdogAttempt, setWatchdogAttempt] = useState(0)
  const [createdWatchdogExpired, setCreatedWatchdogExpired] = useState(false)

  const nodeRefs = useRef(new Map<string, HTMLButtonElement>())

  // 入口变化（任务卡/历史）→ 切换选中；用户已选历史项时不重置。
  useEffect(() => {
    setSelectedJobId(initialJobId)
  }, [initialJobId])

  const sources = useMemo(() => sourcesQuery.data?.items ?? [], [sourcesQuery.data])
  // 后端契约 `source_states: [ready, stale]`：stale 仍可读、可生成；默认
  // all/恢复选材都不得把 pending/failed 送进创建请求（否则 422
  // `mind_map_source_invalid`）。
  const availableSourceIds = useMemo(
    () =>
      sources
        .filter((source) => source.status === 'ready' || source.status === 'stale')
        .map((source) => source.source_id)
        .filter((id): id is string => id !== null),
    [sources],
  )
  const scopeSnapshot = scopeApi.getSnapshot()
  const scopeLabel = formatScopeLabel(
    scopeSnapshot,
    t,
    scopeSnapshot.singleSourceId !== null
      ? sources.find((source) => source.source_id === scopeSnapshot.singleSourceId)
          ?.source_id ?? null
      : null,
  )

  const historyQuery = useResearchMindMaps(projectId, { enabled: mindMapRead })
  const historyItems = useMemo(
    () => historyQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [historyQuery.data],
  )
  const selectedSummary =
    historyItems.find((item) => item.job_id === selectedJobId) ?? null
  const selectedJob = jobsController.jobs.find((job) => job.job_id === selectedJobId)
  const selectedJobView = mindMapJobFrom(selectedJob)
  const createdPending =
    createState.status === 'created' &&
    selectedJobId !== null &&
    createState.jobId === selectedJobId &&
    selectedJob === undefined
  const jobStatus = selectedJob?.status ?? null
  const documentEnabled =
    mindMapRead &&
    selectedJobId !== null &&
    (jobStatus === 'completed' ||
      selectedSummary?.status === 'complete' ||
      selectedSummary?.status === 'partial')
  const detailQuery = useResearchMindMap(projectId, selectedJobId, {
    enabled: documentEnabled,
  })
  const document = detailQuery.data ?? null
  // 文档身份：`job_id:generation_id`。自动 fit 与首屏折叠都以它为边界——
  // 同一文档的 refetch（key 不变）既不得重置用户缩放/位置，也不得重新折叠；
  // 换 job 或重新生成（generation 变化）才算新文档。
  const fitKey =
    document === null ? null : `${document.job_id}:${document.generation_id}`
  // 首屏只展开根：有子节点且非根的节点一次性折叠（窄屏与桌面同一套规则）。
  const initialCollapsed = useMemo<ReadonlySet<string>>(() => {
    if (document === null) return new Set<string>()
    return new Set(
      document.nodes
        .filter(
          (node) =>
            node.children_order.length > 0 && node.node_id !== document.root_node_id,
        )
        .map((node) => node.node_id),
    )
  }, [document])
  // 渲染期派生：新文档第一次渲染（key 尚未落到 state）就直接用初始折叠集合，
  // 于是同一 commit 的 `layout`/首次 fit 拿到的就是「只展开根」后的边界。
  // 若改成 effect 里 setCollapsed，首次 fit 会先按全展开的边界算，缩放被压得过小。
  const collapsedForDocument =
    document !== null && collapsedDocKey === fitKey ? collapsed : initialCollapsed
  const updateCollapsed = useCallback(
    (updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
      setCollapsedDocKey(fitKey)
      setCollapsed((current) =>
        updater(collapsedDocKey === fitKey ? current : initialCollapsed),
      )
    },
    [collapsedDocKey, fitKey, initialCollapsed],
  )
  // 已受理但 Job 列表尚未回填时先显示进度；一旦历史/详情确认完成，
  // 不再让「createdPending」永久压住文档。
  const active =
    createState.status === 'creating' ||
    isActiveMindMapJobStatus(jobStatus) ||
    (createdPending && document === null)

  // PR2 回访：受阻/失败时允许把当时仍可读的原选材恢复到工作台范围。
  const eligibleItems = useMemo(
    () => selectedJobView?.selection.eligible ?? [],
    [selectedJobView],
  )
  const restorableSourceIds = useMemo(() => {
    const available = new Set(availableSourceIds)
    return eligibleItems
      .map((item) => item.source_id)
      .filter((sourceId) => available.has(sourceId))
  }, [availableSourceIds, eligibleItems])

  // 原选材中当前已不可读的来源：恢复时显式丢弃并给出原因，不静默缩水。
  const droppedSourceIds = useMemo(() => {
    const available = new Set(availableSourceIds)
    return eligibleItems
      .map((item) => item.source_id)
      .filter((sourceId) => !available.has(sourceId))
  }, [availableSourceIds, eligibleItems])

  const restoreOriginalSelection = () => {
    const target = new Set(restorableSourceIds)
    const current = new Set(scopeSnapshot.sourceIds)
    if (scopeSnapshot.mode === 'single') scopeApi.clearSingle()
    scopeApi.setMode('selected')
    for (const sourceId of current) {
      if (!target.has(sourceId)) scopeApi.removeSource(sourceId)
    }
    for (const sourceId of target) {
      if (!current.has(sourceId)) scopeApi.toggleSource(sourceId)
    }
  }

  // 任务完成后刷新历史（列表独立于 Jobs Provider）。
  const historyRefetch = historyQuery.refetch
  useEffect(() => {
    if (jobStatus === 'completed' && selectedJobId !== null) {
      void historyRefetch()
    }
  }, [historyRefetch, jobStatus, selectedJobId])

  // M4：创建已受理但 Job 列表长时间仍无该任务（例如永久 404/丢事件）时，
  // 不能无限「生成中」；超时给出重试与取消出口。
  useEffect(() => {
    if (!createdPending) {
      setCreatedWatchdogExpired(false)
      return undefined
    }
    setCreatedWatchdogExpired(false)
    const timer = setTimeout(() => setCreatedWatchdogExpired(true), 30_000)
    return () => clearTimeout(timer)
  }, [createdPending, watchdogAttempt])

  // 选中新任务时只清节点选择/焦点：折叠与视图由文档身份（fitKey）驱动。
  // 切 job 期间 document 为空，不能在这里折叠；也不能在这里重置视图，
  // 否则会覆盖缓存命中的新文档到达时那一次自动 fit。
  useEffect(() => {
    setSelectedNodeId(null)
    setFocusedNodeId(null)
  }, [selectedJobId])

  const modelReason = useMemo(() => {
    if (!canExecute || confirmedModelId === null) {
      return researchModelBlockedHint(blockedReason, t, localModelUnavailableMessage)
    }
    if (confirmedModelIsExternal !== true) {
      return t('research.mindMapWorkspace.create.modelNotExternal')
    }
    return ''
  }, [
    blockedReason,
    canExecute,
    confirmedModelId,
    confirmedModelIsExternal,
    localModelUnavailableMessage,
    t,
  ])

  const createBlockedReason = useMemo<string | null>(() => {
    if (!mindMapRead) return t('research.mindMapWorkspace.read.notFound')
    if (!mindMapCreate) return t('research.mindMapWorkspace.create.disabled')
    if (isAdminReadonly) return t('research.mindMapWorkspace.create.adminReadonly')
    if (!sourcesQuery.isSuccess) return t('research.mindMapWorkspace.read.readFailed')
    return modelReason.length > 0 ? modelReason : null
  }, [
    isAdminReadonly,
    mindMapCreate,
    mindMapRead,
    modelReason,
    sourcesQuery.isSuccess,
    t,
  ])

  // 对话框创建成功：切到该 Job（面板本身即在 mind-map center view）。
  const handleCreated = useCallback((jobId: string) => {
    setSelectedJobId(jobId)
    setCreateState({ status: 'created', jobId })
    setCreateDialogOpen(false)
  }, [])

  const selectHistory = useCallback((jobId: string) => {
    setSelectedJobId(jobId)
    setCreateState({ status: 'idle' })
  }, [])

  const rows = useMemo(
    () =>
      document === null
        ? []
        : buildMindMapTree(
            document.nodes,
            document.root_node_id,
            collapsedForDocument,
          ),
    [collapsedForDocument, document],
  )
  const layout = useMemo(() => layoutMindMap(rows), [rows])
  // fit 只读最新布局：依赖刻意不含 `layout`，折叠/展开不得触发重新 fit。
  const layoutRef = useRef(layout)
  useLayoutEffect(() => {
    layoutRef.current = layout
  }, [layout])
  const fittedKeyRef = useRef<string | null>(null)

  // 自动 fit：每个新文档（fitKey）在首次拿到有效画布尺寸时执行一次。
  // 容器 resize 不重新 fit（避免抢走用户的手动缩放/拖拽）；document 切空时
  // 清 ref，使再次打开同一文档仍能重新 fit。
  useLayoutEffect(() => {
    if (fitKey === null) {
      viewportSizeRef.current = { width: 0, height: 0 }
      fittedKeyRef.current = null
      // 清掉过期画布尺寸，避免它成为下一张图的 fit 初值。
      if (viewportSize.width !== 0 || viewportSize.height !== 0) {
        setViewportSize({ width: 0, height: 0 })
      }
      return
    }
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    if (fittedKeyRef.current === fitKey) return
    fittedKeyRef.current = fitKey
    setView(fitMindMapView(layoutRef.current.bounds, { width, height }))
  }, [fitKey, viewportSize.width, viewportSize.height])
  const selectedNode = document === null ? null : findMindMapNode(document.nodes, selectedNodeId)
  const nodeChatHost = useMindMapNodeChatHostOptional()

  // 切换 job / 重新生成成功：旧 job 的隐藏槽也要 abort，不能只靠节点 effect。
  useEffect(() => {
    nodeChatHost?.closeAll()
  }, [nodeChatHost, selectedJobId])

  // PR6 follow-up：节点切换只切换 Host 内的稳定面板；关闭/切换 job 才解绑。
  useEffect(() => {
    if (nodeChatHost === null) return
    if (mindMapNodeChat !== true) {
      nodeChatHost.closeAll()
      return
    }
    if (document === null || selectedNode === null) {
      // 用户关闭当前节点只关这个槽，隐藏槽的流继续跑。
      nodeChatHost.closeNode()
      return
    }
    nodeChatHost.openNode({
      jobId: document.job_id,
      nodeId: selectedNode.node_id,
      document,
      node: selectedNode,
    })
  }, [document, mindMapNodeChat, nodeChatHost, selectedNode])

  // 节点键盘导航：roving tabindex + 方向键（树语义）。
  const focusNode = useCallback((nodeId: string) => {
    setFocusedNodeId(nodeId)
    const target = nodeRefs.current.get(nodeId)
    target?.focus()
  }, [])

  const onTreeKeyDown = useCallback(
    (event: React.KeyboardEvent, nodeId: string) => {
      const index = rows.findIndex((row) => row.node.node_id === nodeId)
      if (index < 0) return
      const row = rows[index]
      if (event.key === 'ArrowDown' && index + 1 < rows.length) {
        event.preventDefault()
        focusNode(rows[index + 1].node.node_id)
      } else if (event.key === 'ArrowUp' && index > 0) {
        event.preventDefault()
        focusNode(rows[index - 1].node.node_id)
      } else if (event.key === 'Home') {
        event.preventDefault()
        if (rows.length > 0) focusNode(rows[0].node.node_id)
      } else if (event.key === 'End') {
        event.preventDefault()
        if (rows.length > 0) focusNode(rows[rows.length - 1].node.node_id)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        if (row.hasChildren && collapsedForDocument.has(nodeId)) {
          updateCollapsed((current) => {
            const next = new Set(current)
            next.delete(nodeId)
            return next
          })
        } else if (row.hasChildren && index + 1 < rows.length) {
          focusNode(rows[index + 1].node.node_id)
        }
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (row.hasChildren && !collapsedForDocument.has(nodeId)) {
          updateCollapsed((current) => {
            const next = new Set(current)
            next.add(nodeId)
            return next
          })
        } else {
          const parentId = row.node.parent_id
          if (parentId !== null) focusNode(parentId)
        }
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        setSelectedNodeId(nodeId)
      }
    },
    [collapsedForDocument, focusNode, rows, updateCollapsed],
  )

  const toggleCollapsed = useCallback(
    (nodeId: string) => {
      updateCollapsed((current) => {
        const next = new Set(current)
        if (next.has(nodeId)) next.delete(nodeId)
        else next.add(nodeId)
        return next
      })
    },
    [updateCollapsed],
  )

  const zoom = useCallback((delta: number) => {
    setView((current) => ({
      ...current,
      scale: stepManualScale(current.scale, delta),
    }))
  }, [])

  // Cmd/Ctrl + 滚轮缩放（非 passive，避免页面滚动）；普通滚轮不缩放。
  const canvasRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const element = canvasRef.current
    if (element === null || isNarrow || document === null) return undefined
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const delta = event.deltaY > 0 ? -0.1 : 0.1
      setView((current) => ({
        ...current,
        scale: stepManualScale(current.scale, delta),
      }))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
    // `document` 到达后 canvas 才挂载；数据变化必须重新绑定监听器。
  }, [document, isNarrow])

  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (isNarrow) return
      const target = event.target as HTMLElement
      if (target.closest('button, input, a, [role="treeitem"]') !== null) return
      dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
      event.currentTarget.setPointerCapture(event.pointerId)
    },
    [isNarrow],
  )
  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    drag.x = event.clientX
    drag.y = event.clientY
    setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }))
  }, [])
  const endDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current === null) return
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }, [])

  const jobSourceReason = (sourceId: string): string | null => {
    if (selectedJobView === null) return null
    const item = [...selectedJobView.selection.excluded, ...selectedJobView.selection.eligible]
      .find((candidate) => candidate.source_id === sourceId)
    return item?.reason_code ?? null
  }

  if (!mindMapRead) {
    return (
      <div className="p-6" data-testid="rdlens-mind-map-disabled">
        <p className="text-sm" role="status">
          {t('research.mindMapWorkspace.read.notFound')}
        </p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="rdlens-mind-map-panel">
      <div className="shrink-0 space-y-3 border-b px-7 py-4 max-xl:px-[18px]">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <p
              className="text-[11px] font-medium uppercase tracking-[0.14em]"
              style={{ color: 'var(--rdlens-ink-muted)' }}
            >
              {t('research.mindMapWorkspace.title')}
            </p>
            <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
              {t('research.mindMapWorkspace.description')}
            </p>
            <p className="text-xs" data-testid="rdlens-mind-map-scope">
              {scopeLabel}
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="rdlens-mind-map-create"
              disabled={createBlockedReason !== null}
              title={createBlockedReason ?? undefined}
              onClick={() => {
                setDialogSeed(null)
                setCreateDialogOpen(true)
              }}
            >
              {t('research.mindMapWorkspace.create.label')}
            </Button>
          </div>
        </div>
        {createBlockedReason !== null ? (
          <p
            className="text-xs"
            role="status"
            data-testid="rdlens-mind-map-create-blocked"
            style={{ color: 'var(--rdlens-ink-muted)' }}
          >
            {createBlockedReason}
          </p>
        ) : null}
        {createState.status === 'error' ? (
          <p
            className="text-xs"
            role="alert"
            data-testid="rdlens-mind-map-create-error"
            style={{ color: 'var(--rdlens-warning)' }}
          >
            {t(mindMapFailureKey(createState.code))}
          </p>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside
          className="max-h-40 w-full shrink-0 overflow-y-auto border-b px-3 py-3 md:max-h-none md:w-56 md:border-b-0 md:border-r"
          style={{ borderColor: 'var(--rdlens-line)' }}
          aria-label={t('research.mindMapWorkspace.history')}
          data-testid="rdlens-mind-map-history"
        >
          <p className="mb-2 text-xs font-medium">{t('research.mindMapWorkspace.history')}</p>
          {historyQuery.isLoading ? (
            <p className="text-xs" role="status" data-testid="rdlens-mind-map-history-loading">
              {t('research.mindMapWorkspace.historyLoading')}
            </p>
          ) : historyQuery.isError ? (
            <div className="space-y-2">
              <p className="text-xs" role="alert" style={{ color: 'var(--rdlens-warning)' }}>
                {t('research.mindMapWorkspace.historyLoadFailed')}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void historyQuery.refetch()}
              >
                {t('research.retry')}
              </Button>
            </div>
          ) : historyItems.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
              {t('research.mindMapWorkspace.historyEmpty')}
            </p>
          ) : (
            <ul className="space-y-1">
              {historyItems.map((item) => {
                const created = formatResearchTimestamp(item.created_at, { lang: language })
                const selected = item.job_id === selectedJobId
                return (
                  <li key={item.job_id}>
                    <button
                      type="button"
                      className="w-full min-w-0 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--rdlens-hover)]"
                      style={{
                        background: selected ? 'var(--rdlens-hover)' : undefined,
                        color: 'var(--rdlens-ink)',
                      }}
                      aria-current={selected ? 'true' : undefined}
                      data-testid="rdlens-mind-map-history-item"
                      data-job-id={item.job_id}
                      onClick={() => selectHistory(item.job_id)}
                    >
                      <span className="block truncate font-medium">
                        {(item.focus ?? '').trim().length > 0
                          ? item.focus
                          : item.job_id}
                      </span>
                      <span
                        className="block truncate"
                        style={{ color: 'var(--rdlens-ink-muted)' }}
                      >
                        {item.status === 'partial'
                          ? t('research.mindMapWorkspace.read.partial')
                          : t('research.mindMapWorkspace.read.complete')}
                        {created !== null && ` · ${created}`}
                        {` · ${t('research.mindMapWorkspace.read.sourceCount', { count: item.source_count })}`}
                      </span>
                      {item.status === 'partial' && (item.unprocessed?.length ?? 0) > 0 ? (
                        <span
                          className="block truncate"
                          data-testid="rdlens-mind-map-history-unprocessed"
                          style={{ color: 'var(--rdlens-warning)' }}
                        >
                          {`${t('research.mindMapWorkspace.read.unprocessedSources')}: `}
                          {item.unprocessed
                            ?.map(
                              (reason) =>
                                `${reason.source_id} (${t(mindMapReasonKey(reason.reason_code))})`,
                            )
                            .join(', ')}
                        </span>
                      ) : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {historyQuery.hasNextPage ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="mt-2 w-full"
              disabled={historyQuery.isFetchingNextPage}
              onClick={() => void historyQuery.fetchNextPage()}
            >
              {historyQuery.isFetchingNextPage
                ? t('research.pagination.loadingMore')
                : t('research.pagination.loadMore')}
            </Button>
          ) : null}
        </aside>

        <section className="min-h-0 min-w-0 flex-1 overflow-hidden" aria-live="polite">
          {selectedJobId === null ? (
            <EmptyMindMap t={t} />
          ) : createdPending && createdWatchdogExpired ? (
            <div className="space-y-2 p-6" data-testid="rdlens-mind-map-created-missing">
              <p className="text-sm" role="alert" style={{ color: 'var(--rdlens-warning)' }}>
                {t('research.mindMapWorkspace.create.jobUnavailable')}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setWatchdogAttempt((current) => current + 1)
                    jobsController.refreshActivity()
                  }}
                >
                  {t('research.retry')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="rdlens-mind-map-created-missing-cancel"
                  onClick={() => jobsController.cancel(selectedJobId)}
                >
                  {t('research.mindMapWorkspace.create.cancelGeneration')}
                </Button>
              </div>
              {jobsController.actionError !== null ? (
                <p
                  className="text-xs"
                  role="alert"
                  data-testid="rdlens-mind-map-cancel-error"
                  style={{ color: 'var(--rdlens-warning)' }}
                >
                  {t('research.mindMapWorkspace.create.cancelFailed', {
                    message: jobsController.actionError,
                  })}
                </p>
              ) : null}
            </div>
          ) : active ? (
            <div className="space-y-3 p-6" data-testid="rdlens-mind-map-generating">
              <p className="flex items-center gap-2 text-sm" role="status">
                <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                {t(`research.activity.state.${jobStatus ?? 'queued'}`)}
              </p>
              {selectedJobView !== null ? (
                <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                  {t('research.mindMapWorkspace.read.coverageSummary', {
                    processed: selectedJobView.coverage.processed,
                    selected: selectedJobView.coverage.selected,
                    partial: selectedJobView.coverage.partial,
                    unprocessed: selectedJobView.coverage.unprocessed_count,
                  })}
                </p>
              ) : null}
              {selectedJobView !== null &&
              selectedJobView.coverage.unprocessed_count > 0 &&
              selectedJobView.selection.excluded.length > 0 ? (
                <div data-testid="rdlens-mind-map-unprocessed">
                  <p className="text-xs font-medium" style={{ color: 'var(--rdlens-warning)' }}>
                    {t('research.mindMapWorkspace.read.unprocessedSources')}
                  </p>
                  <ul className="space-y-0.5 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                    {selectedJobView.selection.excluded.map((item) => (
                      <li key={item.source_id}>
                        {item.source_id} · {t(mindMapReasonKey(item.reason_code))}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {jobStatus === 'queued' || jobStatus === 'running' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => jobsController.cancel(selectedJobId)}
                >
                  {t('research.mindMapWorkspace.create.cancelGeneration')}
                </Button>
              ) : null}
              {jobsController.actionError !== null ? (
                <p
                  className="text-xs"
                  role="alert"
                  data-testid="rdlens-mind-map-cancel-error"
                  style={{ color: 'var(--rdlens-warning)' }}
                >
                  {t('research.mindMapWorkspace.create.cancelFailed', {
                    message: jobsController.actionError,
                  })}
                </p>
              ) : null}
            </div>
          ) : jobStatus === 'failed' || jobStatus === 'cancelled' ? (
            <div className="space-y-2 p-6" data-testid="rdlens-mind-map-failed">
              <p className="text-sm" role="alert" style={{ color: 'var(--rdlens-warning)' }}>
                {jobStatus === 'cancelled'
                  ? t('research.activity.state.cancelled')
                  : t(mindMapFailureKey(selectedJobView?.failure?.code))}
              </p>
              {selectedJobView?.failure?.message ? (
                <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                  {selectedJobView.failure.message}
                </p>
              ) : null}
              {(selectedJobView?.failure?.affected_sources.length ?? 0) > 0 ? (
                <div data-testid="rdlens-mind-map-failed-sources">
                  <p className="text-xs font-medium" style={{ color: 'var(--rdlens-warning)' }}>
                    {t('research.mindMapWorkspace.read.unprocessedSources')}
                  </p>
                  <ul className="space-y-0.5 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                    {selectedJobView?.failure?.affected_sources.map((sourceId) => (
                      <li key={sourceId}>
                        {sourceId} · {t(mindMapReasonKey(jobSourceReason(sourceId)))}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {eligibleItems.length > 0 ? (
                <div className="space-y-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="rdlens-mind-map-restore-selection"
                    disabled={restorableSourceIds.length === 0}
                    onClick={restoreOriginalSelection}
                  >
                    {t('research.mindMapWorkspace.create.restoreSelection')}
                  </Button>
                  {droppedSourceIds.length > 0 ? (
                    <div data-testid="rdlens-mind-map-restore-dropped">
                      <p className="text-xs" style={{ color: 'var(--rdlens-warning)' }}>
                        {t('research.mindMapWorkspace.create.restoreDropped')}
                      </p>
                      <ul className="space-y-0.5 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                        {droppedSourceIds.map((sourceId) => (
                          <li key={sourceId}>
                            {sourceId} · {t(mindMapReasonKey(jobSourceReason(sourceId)))}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setDialogSeed({
                    sourceIds: restorableSourceIds,
                    focus: '',
                    language:
                      selectedJobView?.response_language === 'en' ? 'en' : responseLanguage,
                  })
                  setCreateDialogOpen(true)
                }}
              >
                {t('research.mindMapWorkspace.create.label')}
              </Button>
            </div>
          ) : detailQuery.isLoading || (jobStatus === 'completed' && document === null && detailQuery.isFetching) ? (
            <p className="p-6 text-sm" role="status">
              {t('research.mindMapWorkspace.create.generating')}
            </p>
          ) : detailQuery.isError ? (
            <MindMapReadError
              error={detailQuery.error}
              onRetry={() => void detailQuery.refetch()}
              t={t}
            />
          ) : document === null ? (
            <EmptyMindMap t={t} />
          ) : (
            <MindMapTree
              document={document}
              rows={rows}
              layout={layout}
              collapsed={collapsedForDocument}
              selectedNodeId={selectedNodeId}
              focusedNodeId={focusedNodeId}
              isNarrow={isNarrow}
              isSheet={isSheet}
              view={view}
              t={t}
              canvasRef={canvasRef}
              onViewportResize={handleViewportResize}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onEndDrag={endDrag}
              onZoom={zoom}
              onResetView={() =>
                setView(fitMindMapView(layout.bounds, viewportSize))
              }
              onSelectNode={setSelectedNodeId}
              onNodeFocus={setFocusedNodeId}
              onToggleCollapsed={toggleCollapsed}
              onTreeKeyDown={onTreeKeyDown}
              registerNode={(nodeId, element) => {
                if (element === null) nodeRefs.current.delete(nodeId)
                else nodeRefs.current.set(nodeId, element)
              }}
              selectedNode={selectedNode}
              onOpenExactVersion={onOpenExactVersion}
              onCloseNode={() => setSelectedNodeId(null)}
              nodeChatHost={nodeChatHost}
              nodeChatEnabled={mindMapNodeChat === true}
              nodePane={
                mindMapNodeChat === true &&
                nodeChatHost === null &&
                document !== null &&
                selectedNode !== null ? (
                  <MindMapNodePane
                    projectId={projectId}
                    jobId={document.job_id}
                    node={selectedNode}
                    document={document}
                    modelId={document.model?.model_id ?? null}
                    enabled={!isAdminReadonly}
                    onOpenExactVersion={onOpenExactVersion}
                  />
                ) : undefined
              }
            />
          )}
        </section>
      </div>
      <MindMapCreateDialog
        open={createDialogOpen}
        onOpenChange={(open) => {
          setCreateDialogOpen(open)
          if (!open) setDialogSeed(null)
        }}
        projectId={projectId}
        blockedReason={
          !mindMapRead
            ? t('research.mindMapWorkspace.read.notFound')
            : !mindMapCreate
              ? t('research.mindMapWorkspace.create.disabled')
              : isAdminReadonly
                ? t('research.mindMapWorkspace.create.adminReadonly')
                : null
        }
        initialSourceIds={dialogSeed?.sourceIds}
        initialFocus={dialogSeed?.focus}
        initialLanguage={dialogSeed?.language}
        onCreated={handleCreated}
      />
    </div>
  )
}

function EmptyMindMap({ t }: { t: (key: string, options?: Record<string, unknown>) => string }) {
  return (
    <div className="space-y-1 p-6" data-testid="rdlens-mind-map-empty">
      <p className="text-sm font-medium">{t('research.mindMapWorkspace.historyEmpty')}</p>
      <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
        {t('research.mindMapWorkspace.description')}
      </p>
    </div>
  )
}

function MindMapReadError({
  error,
  onRetry,
  t,
}: {
  error: unknown
  onRetry: () => void
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  const code = extractResearchErrorCode(error)
  return (
    <div className="space-y-2 p-6" data-testid="rdlens-mind-map-read-error">
      <p className="text-sm" role="alert" style={{ color: 'var(--rdlens-warning)' }}>
        {t(mindMapReadFailureKey(code))}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        {t('research.retry')}
      </Button>
    </div>
  )
}
