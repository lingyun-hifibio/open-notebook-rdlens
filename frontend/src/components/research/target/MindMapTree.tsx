'use client'

/**
 * #1482 思维导图树（只读文档视图）。
 *
 * 只消费已解析文档与面板状态：顺序唯一真源 `children_order`，节点不可读时
 * 服务端已遮蔽标题/摘要；引用按钮只发精确版本文档请求，不渲染 `original_text`。
 */

import {
  X,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Minus,
  Plus,
  RotateCcw,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'

import { Button } from '@/components/ui/button'
import type { MindMapNodeChatHost } from './MindMapNodeChatHost'
import type {
  MindMapLayout,
  MindMapLayoutNode,
  MindMapViewport,
} from '@/lib/research/mind-map-layout'
import {
  buildMindMapTree,
  findMindMapNode,
  mindMapNodeCitations,
  mindMapReasonKey,
  mindMapSourceTitle,
} from '@/lib/research/mind-map'
import type {
  ResearchMindMapCitation,
  ResearchMindMapDocument,
} from '@/lib/research/types'
import {
  mindMapReaderRequest,
  type TargetReaderOpenRequest,
} from './target-reader-state'

interface MindMapTreeProps {
  document: ResearchMindMapDocument
  rows: ReturnType<typeof buildMindMapTree>
  collapsed: ReadonlySet<string>
  selectedNodeId: string | null
  focusedNodeId: string | null
  isNarrow: boolean
  /** <lg（1024px）：节点 sheet 为 fixed 全屏，需要 dialog 语义与关闭出口。 */
  isSheet?: boolean
  view: { scale: number; x: number; y: number }
  /** 桌面画布布局；由面板统一计算传入（唯一来源）。 */
  layout: MindMapLayout
  /** 画布 content box 尺寸变化（供面板做 fit/缩放；窄屏也会上报）。 */
  onViewportResize: (size: MindMapViewport) => void
  t: (key: string, options?: Record<string, unknown>) => string
  canvasRef: React.RefObject<HTMLDivElement | null>
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void
  onEndDrag: (event: React.PointerEvent<HTMLDivElement>) => void
  onZoom: (delta: number) => void
  onResetView: () => void
  onSelectNode: (nodeId: string) => void
  onNodeFocus: (nodeId: string) => void
  onToggleCollapsed: (nodeId: string) => void
  onTreeKeyDown: (event: React.KeyboardEvent, nodeId: string) => void
  registerNode: (nodeId: string, element: HTMLButtonElement | null) => void
  selectedNode: ReturnType<typeof findMindMapNode>
  onOpenExactVersion: (request: TargetReaderOpenRequest) => void
  /** #1482 PR4：节点会话面板（缺失 = PR2 只读详情行为不变）。 */
  nodePane?: React.ReactNode
  /** PR6 follow-up：稳定 Host（存在时用固定 viewport 承载 portal 面板）。 */
  nodeChatHost?: MindMapNodeChatHost | null
  nodeChatEnabled?: boolean
  /** 窄屏全屏 sheet 的关闭入口；缺失时不渲染关闭按钮。 */
  onCloseNode?: () => void
}

/** 父节点右中点 → 子节点左中点的水平三次贝塞尔。 */
function mindMapEdgePath(from: MindMapLayoutNode, to: MindMapLayoutNode): string {
  const x1 = from.x + from.width
  const y1 = from.y + from.height / 2
  const x2 = to.x
  const y2 = to.y + to.height / 2
  const dx = (x2 - x1) / 2
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}

/**
 * 画布 content box 尺寸：`clientWidth/clientHeight` 含 p-4 内边距，而 transform
 * 原点在 content box 左上角；直接上报整盒会让 fit 居中偏移 16px。
 */
function measureCanvasContentBox(element: HTMLElement): MindMapViewport {
  const style = getComputedStyle(element)
  return {
    width: Math.max(
      0,
      element.clientWidth -
        (Number.parseFloat(style.paddingLeft) || 0) -
        (Number.parseFloat(style.paddingRight) || 0),
    ),
    height: Math.max(
      0,
      element.clientHeight -
        (Number.parseFloat(style.paddingTop) || 0) -
        (Number.parseFloat(style.paddingBottom) || 0),
    ),
  }
}

export function MindMapTree({
  document,
  rows,
  collapsed,
  selectedNodeId,
  focusedNodeId,
  isNarrow,
  isSheet = false,
  view,
  layout,
  onViewportResize,
  t,
  canvasRef,
  onPointerDown,
  onPointerMove,
  onEndDrag,
  onZoom,
  onResetView,
  onSelectNode,
  onNodeFocus,
  onToggleCollapsed,
  onTreeKeyDown,
  registerNode,
  selectedNode,
  onOpenExactVersion,
  nodePane,
  nodeChatHost,
  nodeChatEnabled,
  onCloseNode,
}: MindMapTreeProps) {
  const citations =
    selectedNode === null ? [] : mindMapNodeCitations(document, selectedNode)
  const asideRef = useRef<HTMLElement | null>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onCloseNode)
  onCloseRef.current = onCloseNode
  const hostedPane =
    nodeChatHost !== undefined && nodeChatHost !== null && nodeChatEnabled === true
  const hasNodeChat = nodePane !== undefined || hostedPane
  const sheetOpen = hasNodeChat && selectedNode !== null && isSheet

  const layoutNodeById = useMemo(() => {
    const byId = new Map<string, MindMapLayoutNode>()
    for (const item of layout.nodes) byId.set(item.node_id, item)
    return byId
  }, [layout])

  const onViewportResizeRef = useRef(onViewportResize)
  onViewportResizeRef.current = onViewportResize
  const lastViewportReportRef = useRef<MindMapViewport | null>(null)

  useLayoutEffect(() => {
    const element = canvasRef.current
    if (element === null) return undefined
    const report = (): void => {
      const size = measureCanvasContentBox(element)
      if (size.width <= 0 || size.height <= 0) return
      const last = lastViewportReportRef.current
      if (last !== null && last.width === size.width && last.height === size.height) return
      lastViewportReportRef.current = size
      onViewportResizeRef.current(size)
    }
    report()
    // jsdom 无 ResizeObserver：必须 guard，缺失时只上报首帧尺寸。
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [canvasRef])

  useEffect(() => {
    if (!sheetOpen) return undefined
    restoreFocusRef.current =
      globalThis.document.activeElement instanceof HTMLElement
        ? globalThis.document.activeElement
        : null
    asideRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current?.()
        return
      }
      if (event.key !== 'Tab') return
      const root = asideRef.current
      if (root === null) return
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.getAttribute('aria-hidden') !== 'true')
      if (focusables.length === 0) {
        event.preventDefault()
        root.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = root.ownerDocument.activeElement
      if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      restoreFocusRef.current?.focus?.()
      restoreFocusRef.current = null
    }
  }, [sheetOpen])

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row" data-testid="rdlens-mind-map-document">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 border-b px-5 py-2 text-xs"
          style={{ borderColor: 'var(--rdlens-line)', color: 'var(--rdlens-ink-muted)' }}
        >
          <span data-testid="rdlens-mind-map-status">
            {document.status === 'partial'
              ? t('research.mindMapWorkspace.read.partial')
              : t('research.mindMapWorkspace.read.complete')}
          </span>
          <span data-testid="rdlens-mind-map-coverage">
            {t('research.mindMapWorkspace.read.coverageSummary', {
              processed: document.coverage.processed_sources,
              selected: document.coverage.selected_sources,
              partial: document.coverage.partial_sources,
              unprocessed: document.coverage.unprocessed?.length ?? 0,
            })}
          </span>
          {document.status === 'partial' ? (
            <span
              data-testid="rdlens-mind-map-partial"
              style={{ color: 'var(--rdlens-warning)' }}
            >
              {t('research.mindMapWorkspace.create.partialCoverage', {
                processed: document.coverage.processed_sources,
                selected: document.coverage.selected_sources,
              })}
            </span>
          ) : null}
          {document.status === 'partial' && (document.coverage.unprocessed?.length ?? 0) > 0 ? (
            <ul
              className="flex w-full basis-full flex-wrap gap-x-3 gap-y-0.5 text-xs"
              data-testid="rdlens-mind-map-unprocessed-sources"
              style={{ color: 'var(--rdlens-warning)' }}
            >
              {document.coverage.unprocessed?.map((item) => (
                <li key={item.source_id}>
                  {mindMapSourceTitle(document, item.source_id) ?? item.source_id}
                  {' · '}
                  {t(mindMapReasonKey(item.reason_code))}
                </li>
              ))}
            </ul>
          ) : null}
          {!isNarrow ? (
            <span className="ml-auto flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t('research.mindMapWorkspace.read.zoomOut')}
                onClick={() => onZoom(-0.1)}
              >
                <Minus aria-hidden="true" className="h-4 w-4" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t('research.mindMapWorkspace.read.zoomIn')}
                onClick={() => onZoom(0.1)}
              >
                <Plus aria-hidden="true" className="h-4 w-4" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t('research.mindMapWorkspace.read.resetView')}
                onClick={onResetView}
              >
                <RotateCcw aria-hidden="true" className="h-4 w-4" />
              </Button>
            </span>
          ) : null}
        </div>
        {/* 桌面画布用 transform 平移、不使用原生滚动：overflow-hidden + scroll 归零，
            避免 fit 缩放后按未变换布局盒出现滚动条；窄屏大纲仍走原生滚动。 */}
        <div
          ref={canvasRef}
          className={
            isNarrow
              ? 'min-h-0 flex-1 overflow-auto p-4'
              : 'min-h-0 flex-1 overflow-hidden p-4'
          }
          style={{ cursor: isNarrow ? undefined : 'grab', touchAction: isNarrow ? undefined : 'none' }}
          data-testid="rdlens-mind-map-canvas"
          data-mind-map-layout={isNarrow ? 'outline' : 'canvas'}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onEndDrag}
          onPointerCancel={onEndDrag}
          onScroll={(event) => {
            // 窄屏靠原生滚动导航；桌面 focus()/程序化滚动仍可能移动容器，一律归零。
            if (isNarrow) return
            const element = event.currentTarget
            if (element.scrollLeft || element.scrollTop) {
              element.scrollLeft = 0
              element.scrollTop = 0
            }
          }}
        >
          {isNarrow ? (
            <ul
              role="tree"
              aria-label={t('research.mindMapWorkspace.read.treeAria')}
              className="w-max min-w-full space-y-1"
            >
              {rows.map(({ node, depth, hasChildren }) => {
                const unavailable = node.available !== true
                const isCollapsed = collapsed.has(node.node_id)
                const selected = selectedNodeId === node.node_id
                return (
                  <li
                    key={node.node_id}
                    role="treeitem"
                    aria-level={depth + 1}
                    aria-selected={selected}
                    aria-expanded={hasChildren ? !isCollapsed : undefined}
                    className="list-none"
                  >
                    <div
                      className="flex items-center gap-1"
                      style={{ paddingLeft: depth * 18 }}
                    >
                      {hasChildren ? (
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={
                            isCollapsed
                              ? t('research.mindMapWorkspace.read.expand')
                              : t('research.mindMapWorkspace.read.collapse')
                          }
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-[var(--rdlens-hover)]"
                          onClick={() => onToggleCollapsed(node.node_id)}
                          data-testid="rdlens-mind-map-toggle"
                        >
                          {isCollapsed ? (
                            <ChevronRight aria-hidden="true" className="h-4 w-4" />
                          ) : (
                            <ChevronDown aria-hidden="true" className="h-4 w-4" />
                          )}
                        </button>
                      ) : (
                        <span className="h-6 w-6 shrink-0" aria-hidden="true" />
                      )}
                      <button
                        ref={(element) => registerNode(node.node_id, element)}
                        type="button"
                        tabIndex={
                          focusedNodeId === node.node_id ||
                          (focusedNodeId === null && depth === 0)
                            ? 0
                            : -1
                        }
                        className="max-w-[min(34rem,75vw)] rounded border px-3 py-1.5 text-left text-sm"
                        style={{
                          borderColor: selected ? 'var(--rdlens-accent)' : 'var(--rdlens-line)',
                          background: selected ? 'var(--rdlens-hover)' : 'transparent',
                          opacity: unavailable ? 0.7 : 1,
                        }}
                        data-mind-map-node={node.node_id}
                        data-testid="rdlens-mind-map-node"
                        aria-disabled={unavailable ? 'true' : undefined}
                        onClick={() => onSelectNode(node.node_id)}
                        onFocus={() => onNodeFocus(node.node_id)}
                        onKeyDown={(event) => onTreeKeyDown(event, node.node_id)}
                      >
                        <span className="block break-words font-medium">{node.title}</span>
                        {node.summary.length > 0 ? (
                          <span
                            className="mt-0.5 block break-words text-xs"
                            style={{ color: 'var(--rdlens-ink-muted)' }}
                          >
                            {node.summary}
                          </span>
                        ) : null}
                        {unavailable ? (
                          <span
                            className="mt-1 inline-block rounded px-1 text-[10px]"
                            style={{
                              color: 'var(--rdlens-warning)',
                              border: '1px solid var(--rdlens-warning)',
                            }}
                            data-testid="rdlens-mind-map-node-unavailable"
                          >
                            {t('research.mindMapWorkspace.read.unavailable')}
                          </span>
                        ) : null}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          ) : (
            <div
              data-testid="rdlens-mind-map-viewport"
              style={{
                position: 'relative',
                width: layout.bounds.width,
                height: layout.bounds.height,
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
                transformOrigin: 'top left',
              }}
            >
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute inset-0"
                width={layout.bounds.width}
                height={layout.bounds.height}
                viewBox={`0 0 ${layout.bounds.width} ${layout.bounds.height}`}
              >
                {/* `vector-effect="non-scaling-stroke"` 对祖先 CSS scale 无效；
                    按当前 scale 反算线宽，保持恒定视觉粗细。 */}
                {layout.edges.map((edge) => {
                  const from = layoutNodeById.get(edge.from)
                  const to = layoutNodeById.get(edge.to)
                  if (from === undefined || to === undefined) return null
                  return (
                    <path
                      key={`${edge.from}->${edge.to}`}
                      data-testid="rdlens-mind-map-edge"
                      data-edge-from={edge.from}
                      data-edge-to={edge.to}
                      d={mindMapEdgePath(from, to)}
                      fill="none"
                      stroke="var(--rdlens-line)"
                      strokeWidth={1.5 / Math.max(view.scale, 0.01)}
                    />
                  )
                })}
              </svg>
              <ul
                role="tree"
                aria-label={t('research.mindMapWorkspace.read.treeAria')}
                className="absolute inset-0 list-none m-0 p-0"
                style={{
                  width: layout.bounds.width,
                  height: layout.bounds.height,
                }}
              >
                {rows.map(({ node, depth, hasChildren }) => {
                  const unavailable = node.available !== true
                  const isCollapsed = collapsed.has(node.node_id)
                  const selected = selectedNodeId === node.node_id
                  const box = layoutNodeById.get(node.node_id)
                  if (box === undefined) return null
                  return (
                    <li
                      key={node.node_id}
                      role="treeitem"
                      aria-level={depth + 1}
                      aria-selected={selected}
                      aria-expanded={hasChildren ? !isCollapsed : undefined}
                      data-mind-map-node-layer={node.node_id}
                      className="list-none"
                      style={{
                        position: 'absolute',
                        left: box.x,
                        top: box.y,
                        width: box.width,
                        height: box.height,
                      }}
                    >
                      <button
                        ref={(element) => registerNode(node.node_id, element)}
                        type="button"
                        tabIndex={
                          focusedNodeId === node.node_id ||
                          (focusedNodeId === null && depth === 0)
                            ? 0
                            : -1
                        }
                        className="flex h-full w-full flex-col justify-center rounded border px-3 py-1.5 text-left text-sm"
                        style={{
                          borderColor: selected ? 'var(--rdlens-accent)' : 'var(--rdlens-line)',
                          background: selected ? 'var(--rdlens-hover)' : 'transparent',
                          opacity: unavailable ? 0.7 : 1,
                        }}
                        title={node.title}
                        data-mind-map-node={node.node_id}
                        data-testid="rdlens-mind-map-node"
                        aria-disabled={unavailable ? 'true' : undefined}
                        onClick={() => onSelectNode(node.node_id)}
                        onFocus={() => onNodeFocus(node.node_id)}
                        onKeyDown={(event) => onTreeKeyDown(event, node.node_id)}
                      >
                        <span className="line-clamp-2 break-words font-medium">{node.title}</span>
                      </button>
                      {hasChildren ? (
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={
                            isCollapsed
                              ? t('research.mindMapWorkspace.read.expand')
                              : t('research.mindMapWorkspace.read.collapse')
                          }
                          className="flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--rdlens-hover)]"
                          style={{
                            position: 'absolute',
                            right: -12,
                            top: '50%',
                            transform: 'translateY(-50%)',
                            zIndex: 10,
                          }}
                          onClick={() => onToggleCollapsed(node.node_id)}
                          data-testid="rdlens-mind-map-toggle"
                        >
                          {isCollapsed ? (
                            <ChevronRight aria-hidden="true" className="h-4 w-4" />
                          ) : (
                            <ChevronDown aria-hidden="true" className="h-4 w-4" />
                          )}
                        </button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </div>
      </div>

      {sheetOpen && onCloseNode !== undefined ? (
        <div
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={onCloseNode}
          aria-hidden="true"
          data-testid="rdlens-mind-map-node-backdrop"
        />
      ) : null}
      {selectedNode !== null ? (
        <aside
          ref={asideRef}
          tabIndex={-1}
          role={isSheet ? 'dialog' : undefined}
          aria-modal={isSheet ? true : undefined}
          className={
            hasNodeChat
              ? 'fixed inset-0 z-50 flex h-full w-full min-h-0 flex-col overflow-hidden bg-[var(--rdlens-surface)] px-4 py-4 focus:outline-none lg:static lg:z-auto lg:w-80 lg:shrink-0 lg:border-l lg:border-t-0'
              : 'w-full shrink-0 overflow-y-auto border-t px-4 py-4 lg:w-80 lg:border-l lg:border-t-0'
          }
          style={{ borderColor: 'var(--rdlens-line)' }}
          aria-label={t('research.mindMapWorkspace.read.nodeDetail')}
          data-testid="rdlens-mind-map-node-detail"
        >
          {hasNodeChat && onCloseNode !== undefined ? (
            <div className="mb-2 flex shrink-0 justify-end">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-11 w-11 lg:hidden"
                onClick={onCloseNode}
                aria-label={t('common.close')}
                data-testid="rdlens-mind-map-node-close"
              >
                <X aria-hidden="true" className="h-5 w-5" />
              </Button>
            </div>
          ) : null}
          <div className="shrink-0" data-testid="rdlens-mind-map-node-detail-body">
            <p className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
              {t('research.mindMapWorkspace.read.nodeDetail')}
            </p>
            <h3 className="mt-1 break-words text-sm font-medium">{selectedNode.title}</h3>
            {selectedNode.summary.length > 0 ? (
              <p className="mt-2 line-clamp-3 whitespace-pre-wrap break-words text-xs">
                {selectedNode.summary}
              </p>
            ) : null}
            {selectedNode.available !== true ? (
              <p
                className="mt-2 text-xs"
                role="status"
                style={{ color: 'var(--rdlens-warning)' }}
                data-testid="rdlens-mind-map-node-unavailable-hint"
              >
                {t('research.mindMapWorkspace.read.unavailableHint')}
              </p>
            ) : null}
            <p className="mt-4 text-xs font-medium">{t('research.mindMapWorkspace.read.citations')}</p>
            {citations.length === 0 ? (
              <p className="mt-1 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                {t('research.mindMapWorkspace.read.noCitations')}
              </p>
            ) : (
              <ul className="mt-2 max-h-28 space-y-2 overflow-y-auto">
                {citations.map((citation) => (
                  <MindMapCitationButton
                    key={citation.citation_id}
                    citation={citation}
                    document={document}
                    jobId={document.job_id}
                    t={t}
                    onOpenExactVersion={onOpenExactVersion}
                  />
                ))}
              </ul>
            )}
          </div>
          {hostedPane ? (
            <div
              ref={(element) => {
                nodeChatHost?.setViewport(element)
              }}
              className="flex min-h-0 flex-1 flex-col"
              data-testid="rdlens-mind-map-node-chat-viewport"
            />
          ) : (
            nodePane
          )}
        </aside>
      ) : null}
    </div>
  )
}

function MindMapCitationButton({
  citation,
  document,
  jobId,
  t,
  onOpenExactVersion,
}: {
  citation: ResearchMindMapCitation
  document: ResearchMindMapDocument
  jobId: string
  t: (key: string, options?: Record<string, unknown>) => string
  onOpenExactVersion: (request: TargetReaderOpenRequest) => void
}) {
  const request =
    citation.available !== true
      ? null
      : mindMapReaderRequest({
          jobId,
          sourceId: citation.source_id,
          documentId: citation.doc_id,
          documentVersion: citation.doc_version,
          pageIdx: citation.page_idx,
        })
  const sourceTitle = mindMapSourceTitle(document, citation.source_id)
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-start gap-1.5 rounded border px-2 py-1.5 text-left text-xs disabled:opacity-60"
        style={{ borderColor: 'var(--rdlens-line)' }}
        disabled={request === null}
        title={
          request === null
            ? t('research.mindMapWorkspace.read.citationUnavailable')
            : t('research.mindMapWorkspace.read.openCitation')
        }
        data-testid="rdlens-mind-map-citation"
        data-citation-id={citation.citation_id}
        onClick={() => {
          if (request !== null) onOpenExactVersion(request)
        }}
      >
        <ExternalLink aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0">
          <span className="block truncate font-medium">
            {sourceTitle ?? citation.source_id}
          </span>
          <span className="block" style={{ color: 'var(--rdlens-ink-muted)' }}>
            {citation.page_idx !== null
              ? t('research.mindMapWorkspace.read.citationPage', { page: citation.page_idx + 1 })
              : t('research.mindMapWorkspace.read.openCitation')}
            {citation.available !== true
              ? ` · ${t('research.mindMapWorkspace.read.unavailable')}`
              : ''}
          </span>
        </span>
      </button>
    </li>
  )
}
