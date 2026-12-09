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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  resolveMindMapScope,
} from '@/lib/research/mind-map'
import { newIdempotencyKey } from '@/lib/research/api'
import { extractResearchErrorCode } from '@/lib/research/errors'
import { formatScopeLabel, useResearchScope } from '@/lib/research/scope'
import { MindMapTree } from './MindMapTree'
import { MindMapNodePane } from './MindMapNodePane'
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

interface FrozenRequest {
  sourceIds: string[]
  key: string
  focus: string
  language: 'zh' | 'en'
  modelId: string
}

const MIN_SCALE = 0.6
const MAX_SCALE = 2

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
    runGuarded,
  } = useResearchGlobalModel()

  const [selectedJobId, setSelectedJobId] = useState<string | null>(initialJobId)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null)
  const [focusText, setFocusText] = useState('')
  const [createState, setCreateState] = useState<CreateState>({ status: 'idle' })
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const isNarrow = useMediaQuery('(max-width: 767px)')
  const isSheet = useMediaQuery('(max-width: 1023px)')
  const responseLanguage: 'zh' | 'en' = language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const [watchdogAttempt, setWatchdogAttempt] = useState(0)
  const [createdWatchdogExpired, setCreatedWatchdogExpired] = useState(false)

  const pendingRequestRef = useRef<FrozenRequest | null>(null)
  const inFlightRef = useRef<Promise<boolean> | null>(null)
  const nodeRefs = useRef(new Map<string, HTMLButtonElement>())

  // 入口变化（任务卡/历史）→ 切换选中；用户已选历史项时不重置。
  // 切到另一份任务即新的生成意图：上一轮失败的冻结键不得复用。
  useEffect(() => {
    pendingRequestRef.current = null
    setSelectedJobId(initialJobId)
  }, [initialJobId])

  // 执行模型/语言变化 = 新请求体：旧冻结键不得与新载荷混用（否则旧 key+新
  // body 可能被服务端判冲突并锁死）。语言由当前 UI 语言派生。
  useEffect(() => {
    pendingRequestRef.current = null
  }, [confirmedModelId, confirmedModelIsExternal, responseLanguage])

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
  const scopeResolution = resolveMindMapScope(scopeSnapshot, availableSourceIds)
  const scopeLabel = formatScopeLabel(
    scopeSnapshot,
    t,
    scopeSnapshot.singleSourceId !== null
      ? sources.find((source) => source.source_id === scopeSnapshot.singleSourceId)
          ?.source_id ?? null
      : null,
  )
  const scopeKey = scopeResolution.ok ? scopeResolution.sourceIds.join('\u0000') : 'blocked'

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

  // 选中新任务时重置节点选择/折叠/视图。
  useEffect(() => {
    setSelectedNodeId(null)
    setCollapsed(new Set())
    setView({ scale: 1, x: 0, y: 0 })
  }, [selectedJobId])

  // 范围/关注点变化 = 新的用户意图：清掉上一轮冻结的幂等请求（成功后除外）。
  useEffect(() => {
    if (createState.status === 'creating' || createState.status === 'created') return
    pendingRequestRef.current = null
    setCreateState((current) => (current.status === 'idle' ? current : { status: 'idle' }))
  }, [scopeKey, focusText]) // eslint-disable-line react-hooks/exhaustive-deps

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
    if (!scopeResolution.ok) {
      if (scopeResolution.reason === 'empty') {
        return t('research.mindMapWorkspace.create.noEligibleSources')
      }
      if (scopeResolution.reason === 'too_many') {
        return t('research.mindMapWorkspace.create.sourceLimit')
      }
      return t('research.mindMapWorkspace.create.sourceInvalid')
    }
    return modelReason.length > 0 ? modelReason : null
  }, [
    isAdminReadonly,
    mindMapCreate,
    mindMapRead,
    modelReason,
    scopeResolution,
    sourcesQuery.isSuccess,
    t,
  ])

  const submit = useCallback((): Promise<boolean> => {
    if (inFlightRef.current !== null) return inFlightRef.current
    if (createBlockedReason !== null || !scopeResolution.ok) return Promise.resolve(false)
    if (createState.status === 'creating') return Promise.resolve(false)

    const proposed: FrozenRequest = {
      sourceIds: scopeResolution.sourceIds,
      key: newIdempotencyKey(),
      focus: focusText,
      language: responseLanguage,
      modelId: confirmedModelId ?? '',
    }
    const frozen = pendingRequestRef.current
    const reusable =
      frozen !== null &&
      frozen.modelId === proposed.modelId &&
      frozen.language === proposed.language &&
      frozen.focus === proposed.focus &&
      frozen.sourceIds.length === proposed.sourceIds.length &&
      frozen.sourceIds.every((id, index) => id === proposed.sourceIds[index])
    // 只有请求体完全一致时才复用冻结键；模型/范围/关注点/语言任一变化都换键。
    const base: FrozenRequest = reusable && frozen !== null ? frozen : proposed
    setCreateState({ status: 'creating' })

    const promise = (async () => {
      let sent = false
      const result = await runGuarded(
        async (modelId) => {
          // 首次真正派发时冻结模型与请求体；同键重试不再改载荷。
          // 若 guard 实际提供的模型与冻结体不一致，换新键，避免旧 key+新 body。
          const payload: FrozenRequest =
            base.modelId === modelId
              ? base
              : { ...base, modelId, key: newIdempotencyKey() }
          pendingRequestRef.current = payload
          sent = true
          const created = await jobsController.createMindMap({
            sourceIds: payload.sourceIds,
            modelId: payload.modelId,
            idempotencyKey: payload.key,
            responseLanguage: payload.language,
            focus: payload.focus,
          })
          if (!created.ok) {
            setCreateState({ status: 'error', code: created.code })
            return false
          }
          setSelectedJobId(created.jobId)
          setCreateState({ status: 'created', jobId: created.jobId })
          pendingRequestRef.current = null
          return true
        },
        { scopeLabel },
      )
      if (result !== true) {
        // 未真正派发（取消 consent/被门控）→ 允许下次点击换新键；
        // 已派发失败 → 保留冻结请求，重试复用同键。
        if (!sent) {
          pendingRequestRef.current = null
          setCreateState((current) =>
            current.status === 'creating' ? { status: 'idle' } : current,
          )
        }
        return false
      }
      return true
    })()
    inFlightRef.current = promise
    void promise.finally(() => {
      if (inFlightRef.current === promise) inFlightRef.current = null
    })
    return promise
  }, [
    confirmedModelId,
    createBlockedReason,
    createState.status,
    focusText,
    jobsController,
    responseLanguage,
    runGuarded,
    scopeLabel,
    scopeResolution,
  ])

  const selectHistory = useCallback((jobId: string) => {
    setSelectedJobId(jobId)
    setCreateState({ status: 'idle' })
    pendingRequestRef.current = null
  }, [])

  const rows = useMemo(
    () => (document === null ? [] : buildMindMapTree(document.nodes, document.root_node_id, collapsed)),
    [collapsed, document],
  )
  const selectedNode = document === null ? null : findMindMapNode(document.nodes, selectedNodeId)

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
        if (row.hasChildren && collapsed.has(nodeId)) {
          setCollapsed((current) => {
            const next = new Set(current)
            next.delete(nodeId)
            return next
          })
        } else if (row.hasChildren && index + 1 < rows.length) {
          focusNode(rows[index + 1].node.node_id)
        }
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (row.hasChildren && !collapsed.has(nodeId)) {
          setCollapsed((current) => {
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
    [collapsed, focusNode, rows],
  )

  const toggleCollapsed = useCallback((nodeId: string) => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }, [])

  const zoom = useCallback((delta: number) => {
    setView((current) => ({
      ...current,
      scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale + delta)),
    }))
  }, [])

  // Cmd/Ctrl + 滚轮缩放（非 passive，避免页面滚动）；普通滚轮保持滚动。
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
        scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, current.scale + delta)),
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
            <label className="space-y-1 text-xs" htmlFor="rdlens-mind-map-focus">
              <span style={{ color: 'var(--rdlens-ink-muted)' }}>
                {t('research.mindMapWorkspace.create.focusLabel')}
              </span>
              <input
                id="rdlens-mind-map-focus"
                data-testid="rdlens-mind-map-focus"
                className="block w-56 rounded border bg-transparent px-2 py-1 text-sm"
                style={{ borderColor: 'var(--rdlens-line)' }}
                value={focusText}
                placeholder={t('research.mindMapWorkspace.create.focusPlaceholder')}
                disabled={createState.status === 'creating'}
                onChange={(event) => setFocusText(event.target.value)}
              />
            </label>
            {mindMapCreate && !isAdminReadonly ? (
              <Button
                type="button"
                size="sm"
                data-testid="rdlens-mind-map-create"
                disabled={
                  createBlockedReason !== null || createState.status === 'creating'
                }
                title={createBlockedReason ?? undefined}
                onClick={() => void submit()}
              >
                {createState.status === 'creating'
                  ? t('research.mindMapWorkspace.create.generating')
                  : t('research.mindMapWorkspace.create.label')}
              </Button>
            ) : null}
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
                  // 明确的“重新生成”不是同一请求重试：丢弃冻结键/载荷。
                  pendingRequestRef.current = null
                  setSelectedJobId(null)
                  setCreateState({ status: 'idle' })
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
              collapsed={collapsed}
              selectedNodeId={selectedNodeId}
              focusedNodeId={focusedNodeId}
              isNarrow={isNarrow}
              isSheet={isSheet}
              view={view}
              t={t}
              canvasRef={canvasRef}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onEndDrag={endDrag}
              onZoom={zoom}
              onResetView={() => setView({ scale: 1, x: 0, y: 0 })}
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
              nodePane={
                mindMapNodeChat === true &&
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
