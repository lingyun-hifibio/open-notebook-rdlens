'use client'

/**
 * #1482 PR6 follow-up：稳定的节点对话 Host。
 *
 * 目标：节点切换（A→B→A）不 remount 会话面板、不 abort 正在流式的请求。
 * - Provider 挂在 TargetShell 级；右栏只注册一个稳定 viewport；
 * - 面板通过 portal 进入该 viewport，切换节点只改 hidden/inert/active；
 * - 最多 2 个重型 panel，淘汰只选闲置实例；两条流都占用时新节点排队；
 * - 身份切换 / 返回对话 / 切换 job 统一 closeAll（卸载 → abort 全部流）。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'

import { useTranslation } from '@/lib/hooks/use-translation'
import type {
  ResearchMindMapDocument,
  ResearchMindMapNode,
} from '@/lib/research/types'
import type { TargetReaderOpenRequest } from './target-reader-state'
import { MindMapNodePane } from './MindMapNodePane'

export interface MindMapNodeChatTarget {
  jobId: string
  nodeId: string
  document: ResearchMindMapDocument
  node: ResearchMindMapNode
}

interface Surface extends MindMapNodeChatTarget {
  key: string
  projectId: string
  viewerId: string | null
  authGeneration: number
}

export interface MindMapNodeChatHost {
  /** 右栏把唯一稳定容器注册给 Host（只应调用一次/每左右栏挂载）。 */
  setViewport: (element: HTMLDivElement | null) => void
  /** 当前激活节点 key（`jobId:nodeId`），无则 null。 */
  activeKey: string | null
  openNode: (target: MindMapNodeChatTarget) => void
  /** 关闭指定槽；无参时只关当前激活槽（不会 abort 隐藏槽的流）。 */
  closeNode: (target?: Pick<MindMapNodeChatTarget, 'jobId' | 'nodeId'>) => void
  closeAll: () => void
  /** 宿主回调前校验：project/viewer/authGeneration/job/node 仍为当前目标。 */
  isCurrent: (target: Pick<MindMapNodeChatTarget, 'jobId' | 'nodeId'>) => boolean
}

const MindMapNodeChatHostContext = createContext<MindMapNodeChatHost | null>(null)

export function useMindMapNodeChatHostOptional(): MindMapNodeChatHost | null {
  return useContext(MindMapNodeChatHostContext)
}

const MAX_HEAVY_PANELS = 2

export function MindMapNodeChatHostProvider({
  projectId,
  viewerId,
  role,
  authGeneration,
  active,
  jobId,
  onOpenExactVersion,
  children,
}: {
  projectId: string
  viewerId: string | null
  role: string
  authGeneration: number
  /** 当前是否处于思维导图视图；false 时统一解绑。 */
  active: boolean
  /** 当前打开的导图 job；变化时统一解绑（重新生成/切换 job）。 */
  jobId: string | null
  onOpenExactVersion: (request: TargetReaderOpenRequest) => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const [surfaces, setSurfaces] = useState<Surface[]>([])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [waiting, setWaiting] = useState<Surface | null>(null)
  const [streaming, setStreaming] = useState<Record<string, boolean>>({})
  const streamingRef = useRef<Record<string, boolean>>({})
  const surfacesRef = useRef<Surface[]>([])
  surfacesRef.current = surfaces

  const identity = `${projectId}:${viewerId ?? ''}:${role}:${authGeneration}`

  const closeAll = useCallback(() => {
    setSurfaces([])
    setActiveKey(null)
    setWaiting(null)
    setStreaming({})
    streamingRef.current = {}
  }, [])

  // 身份变化 / 返回对话 / 切换 job：统一解绑并 abort 全部（卸载面板）。
  const identityRef = useRef(identity)
  useEffect(() => {
    if (identityRef.current === identity) return
    identityRef.current = identity
    closeAll()
  }, [closeAll, identity])
  useEffect(() => {
    if (!active) closeAll()
  }, [active, closeAll])
  useEffect(() => {
    closeAll()
  }, [closeAll, jobId])

  const setStreamingFor = useCallback((key: string, value: boolean) => {
    streamingRef.current = { ...streamingRef.current, [key]: value }
    setStreaming(streamingRef.current)
  }, [])

  const isIdle = useCallback(
    (surface: Surface) => streamingRef.current[surface.key] !== true && surface.key !== activeKey,
    [activeKey],
  )

  const openNode = useCallback(
    (target: MindMapNodeChatTarget) => {
      const key = `${target.jobId}:${target.nodeId}`
      const next: Surface = {
        ...target,
        key,
        projectId,
        viewerId,
        authGeneration,
      }
      const prev = surfacesRef.current
      const existing = prev.find((surface) => surface.key === key)
      if (existing !== undefined) {
        // 同一节点：只更新详情数据，不换 key、不 remount。
        surfacesRef.current = prev.map((surface) =>
          surface.key === key ? { ...surface, ...next } : surface,
        )
        setSurfaces(surfacesRef.current)
        setActiveKey(key)
        setWaiting(null)
        return
      }
      if (prev.length < MAX_HEAVY_PANELS) {
        surfacesRef.current = [...prev, next]
        setSurfaces(surfacesRef.current)
        setActiveKey(key)
        setWaiting(null)
        return
      }
      // 已满：只淘汰闲置实例；A/B 两条流都占用时不得 abort 任何一条。
      const idle = prev.find((surface) => isIdle(surface))
      if (idle === undefined) {
        // 没有闲置槽：C 只排队。清空 active，避免右栏继续显示 B 却让树选中 C。
        setWaiting(next)
        setActiveKey(null)
        return
      }
      surfacesRef.current = [...prev.filter((surface) => surface.key !== idle.key), next]
      setSurfaces(surfacesRef.current)
      setActiveKey(key)
      setWaiting(null)
    },
    [authGeneration, isIdle, projectId, viewerId],
  )

  // 排队中的 C：一旦出现闲置槽（某条流结束），淘汰闲置实例后进入。
  useEffect(() => {
    if (waiting === null) return
    if (surfaces.length < MAX_HEAVY_PANELS) {
      setSurfaces((prev) => (prev.some((s) => s.key === waiting.key) ? prev : [...prev, waiting]))
      setActiveKey(waiting.key)
      setWaiting(null)
      return
    }
    const idle = surfaces.find((surface) => isIdle(surface))
    if (idle === undefined) return
    setSurfaces((prev) => [
      ...prev.filter((surface) => surface.key !== idle.key),
      waiting,
    ])
    setActiveKey(waiting.key)
    setWaiting(null)
  }, [isIdle, streaming, surfaces, waiting])

  const closeNode = useCallback(
    (target?: Pick<MindMapNodeChatTarget, 'jobId' | 'nodeId'>) => {
      const key = target === undefined ? activeKey : `${target.jobId}:${target.nodeId}`
      if (key === null) {
        setWaiting(null)
        return
      }
      const next = surfacesRef.current.filter((surface) => surface.key !== key)
      surfacesRef.current = next
      setSurfaces(next)
      setStreaming((prev) => {
        const copy = { ...prev }
        delete copy[key]
        return copy
      })
      streamingRef.current = { ...streamingRef.current }
      delete streamingRef.current[key]
      setWaiting((prev) => (prev?.key === key ? null : prev))
      setActiveKey((prev) => (prev === key ? null : prev))
    },
    [activeKey],
  )

  const isCurrent = useCallback(
    (target: Pick<MindMapNodeChatTarget, 'jobId' | 'nodeId'>) => {
      const key = `${target.jobId}:${target.nodeId}`
      return (
        surfacesRef.current.some((surface) => surface.key === key) &&
        surfacesRef.current.some(
          (surface) =>
            surface.key === key &&
            surface.projectId === projectId &&
            surface.viewerId === viewerId &&
            surface.authGeneration === authGeneration,
        )
      )
    },
    [authGeneration, projectId, viewerId],
  )

  const host = useMemo<MindMapNodeChatHost>(
    () => ({
      setViewport,
      activeKey,
      openNode,
      closeNode,
      closeAll,
      isCurrent,
    }),
    [activeKey, closeAll, closeNode, isCurrent, openNode],
  )

  return (
    <MindMapNodeChatHostContext.Provider value={host}>
      {children}
      {viewport !== null && surfaces.length > 0
        ? createPortal(
            <>
              {surfaces.map((surface) => {
                const isActive = surface.key === activeKey
                return (
                  <div
                    key={surface.key}
                    hidden={!isActive}
                    inert={!isActive}
                    aria-hidden={!isActive}
                    data-testid="rdlens-mind-map-node-chat-surface"
                    data-surface-key={surface.key}
                    data-surface-active={isActive ? 'true' : 'false'}
                    className="flex h-full min-h-0 flex-col"
                  >
                    <MindMapNodePane
                      projectId={surface.projectId}
                      jobId={surface.jobId}
                      node={surface.node}
                      document={surface.document}
                      modelId={surface.document.model?.model_id ?? null}
                      enabled={role !== 'admin_readonly'}
                      onOpenExactVersion={onOpenExactVersion}
                      onStreamingChange={(value) => setStreamingFor(surface.key, value)}
                      validate={() => isCurrent(surface)}
                    />
                  </div>
                )
              })}
              {waiting !== null ? (
                <div
                  className="flex h-full min-h-0 flex-col items-center justify-center gap-2 px-4 text-center"
                  role="status"
                  style={{ color: 'var(--rdlens-ink-muted)' }}
                  data-testid="rdlens-mind-map-node-chat-waiting"
                >
                  <p className="text-xs">
                    {t('research.mindMapWorkspace.nodeChat.waitingSlot')}
                  </p>
                </div>
              ) : null}
            </>,
            viewport,
          )
        : null}
    </MindMapNodeChatHostContext.Provider>
  )
}
