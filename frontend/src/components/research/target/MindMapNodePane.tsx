'use client'

/**
 * #1482 PR4：节点侧栏会话面板。
 *
 * 展示层复用 `ResearchChatPanel`（不重写聊天组件），发送端复用
 * headed session SSE；本组件只负责：
 * - 节点证据来源 / 引用回链（精确 doc_version，绝不回退最新版）；
 * - loading/empty/error/绑定失效降级与首轮「重试」；
 * - 「在会话中追问」聚焦输入框。
 */

import { useEffect, useMemo, useRef } from 'react'
import { Loader2, MessageSquarePlus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useMindMapNodeSession } from '@/lib/hooks/use-mind-map-node-session'
import type {
  ResearchCitationDisplayItem,
  ResearchMindMapDocument,
  ResearchMindMapNode,
} from '@/lib/research/types'
import { ResearchChatPanel } from '../ResearchChatPanel'
import {
  citationReaderRequest,
  type TargetReaderOpenRequest,
} from './target-reader-state'

export function MindMapNodePane({
  projectId,
  jobId,
  node,
  document,
  modelId,
  enabled,
  onOpenExactVersion,
}: {
  projectId: string
  jobId: string
  node: ResearchMindMapNode
  document: ResearchMindMapDocument
  modelId: string | null
  enabled: boolean
  onOpenExactVersion: (request: TargetReaderOpenRequest) => void
}) {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const session = useMindMapNodeSession({
    enabled,
    projectId,
    jobId,
    node,
    document,
    modelId,
    t,
  })

  const evidenceSources = useMemo(() => {
    const ids = Array.isArray(node.source_deps) ? node.source_deps : []
    return ids
      .map((id) => document.sources.find((source) => source.source_id === id) ?? null)
      .filter((source): source is ResearchMindMapDocument['sources'][number] => source !== null)
  }, [document.sources, node.source_deps])

  const focusComposer = () => {
    const input = rootRef.current?.querySelector<HTMLInputElement>('[data-testid="chat-input"]')
    input?.focus()
    input?.scrollIntoView?.({ block: 'nearest' })
  }

  const onCitationJump = (citation: ResearchCitationDisplayItem) => {
    // 精确版本：doc_id 相同但 doc_version 不同的来源不得互相回链。
    const source = document.sources.find(
      (item) =>
        item.doc_id === citation.doc_id &&
        citation.doc_version !== null &&
        item.doc_version === citation.doc_version,
    )
    if (source === undefined) return
    const request = citationReaderRequest({
      citation,
      sourceId: source.source_id,
      messageId: null,
    })
    // 缺成对版本（doc_id + doc_version）时禁用，绝不按最新版兜底。
    if (request.documentRef === null) return
    onOpenExactVersion({ ...request, mindMap: { jobId } })
  }

  const invalid = session.status === 'invalid'
  const loadFailed = session.status === 'error'
  const readOnly = !enabled

  // H6：pane 是高度受限的 flex 列，唯一的滚动区是 chat-messages。
  // ResearchChatPanel 的受控模式未接会话 controller，这里补齐恢复/发送后的滚底。
  useEffect(() => {
    if (session.status !== 'ready') return
    const container = rootRef.current?.querySelector<HTMLElement>('[data-testid="chat-messages"]')
    if (container === null || container === undefined) return
    container.scrollTop = container.scrollHeight
  }, [session.status, session.turns.length, session.isStreaming])

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 flex-1 flex-col gap-3"
      data-testid="rdlens-mind-map-node-chat"
    >
      {evidenceSources.length > 0 ? (
        <div className="shrink-0" data-testid="rdlens-mind-map-node-evidence">
          <p className="text-xs font-medium">{t('research.mindMapWorkspace.nodeChat.evidenceSources')}</p>
          <ul className="mt-1 space-y-1">
            {evidenceSources.map((source) => (
              <li key={source.source_id} className="truncate text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                {source.title ?? source.doc_id}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex shrink-0 items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--rdlens-line)' }}>
        <p className="text-xs font-medium">{t('research.mindMapWorkspace.nodeChat.title')}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-xs"
          onClick={focusComposer}
          disabled={readOnly || session.status !== 'ready'}
          data-testid="rdlens-mind-map-node-chat-ask"
        >
          <MessageSquarePlus aria-hidden="true" className="h-3.5 w-3.5" />
          {t('research.mindMapWorkspace.nodeChat.title')}
        </Button>
      </div>

      {session.errorCode === 'mind_map_consent_required' ? (
        <p
          className="shrink-0 text-xs"
          role="alert"
          style={{ color: 'var(--rdlens-warning)' }}
          data-testid="rdlens-mind-map-node-chat-consent"
        >
          {t('research.mindMapWorkspace.nodeChat.consentRequired')}
        </p>
      ) : null}

      {readOnly ? (
        <p
          className="text-xs"
          role="status"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-mind-map-node-chat-readonly"
        >
          {t('research.mindMapWorkspace.nodeChat.readOnly')}
        </p>
      ) : session.status === 'loading' || session.status === 'idle' ? (
        <p
          className="flex items-center gap-1.5 text-xs"
          role="status"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-mind-map-node-chat-loading"
        >
          <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
          {t('research.mindMapWorkspace.nodeChat.loading')}
        </p>
      ) : null}

      {invalid ? (
        <div className="space-y-2" role="alert" data-testid="rdlens-mind-map-node-chat-invalid">
          <p className="text-xs" style={{ color: 'var(--rdlens-warning)' }}>
            {t('research.mindMapWorkspace.nodeChat.invalid')}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={session.reload} data-testid="rdlens-mind-map-node-chat-reload">
            {t('research.mindMapWorkspace.nodeChat.retry')}
          </Button>
        </div>
      ) : null}

      {loadFailed && session.errorCode !== 'mind_map_consent_required' ? (
        <div className="space-y-2" role="alert" data-testid="rdlens-mind-map-node-chat-error">
          <p className="text-xs" style={{ color: 'var(--rdlens-warning)' }}>
            {t('research.mindMapWorkspace.nodeChat.loadFailed')}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={session.reload} data-testid="rdlens-mind-map-node-chat-reload">
            {t('research.mindMapWorkspace.nodeChat.retry')}
          </Button>
        </div>
      ) : null}

      {session.recoveringFirstTurn ? (
        <p className="text-xs" role="status" data-testid="rdlens-mind-map-node-chat-recovering">
          {t('research.mindMapWorkspace.nodeChat.retryHint')}
        </p>
      ) : null}

      {session.needsFirstTurnRetry && !session.isStreaming ? (
        <div className="space-y-2" role="status" data-testid="rdlens-mind-map-node-chat-first-turn-retry">
          <p className="text-xs" style={{ color: 'var(--rdlens-warning)' }}>
            {t('research.mindMapWorkspace.nodeChat.firstTurnFailed')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void session.retryFirstTurn()
            }}
            data-testid="rdlens-mind-map-node-chat-retry"
          >
            {t('research.mindMapWorkspace.nodeChat.retry')}
          </Button>
        </div>
      ) : null}

      {!readOnly && session.status === 'ready' ? (
        <div className="flex min-h-0 flex-1 flex-col" data-testid="rdlens-mind-map-node-chat-panel">
          <ResearchChatPanel
            key={node.node_id}
            turns={session.turns}
            isStreaming={session.isStreaming}
            onSend={(query) => session.send(query)}
            onSendCoverage={async () => ({ status: 'not_dispatched' })}
            onCitationJump={onCitationJump}
            sendDisabled={!session.canSend}
            showSessionHeader={false}
            showSessionScopeBar={false}
            showCoverageScopeSelector={false}
            submissionStatusPlacement="scrolled"
          />
        </div>
      ) : null}

      {session.retryableTurnId !== null &&
      session.retryableTurnId !== undefined &&
      !session.isStreaming ? (
        <div className="shrink-0" role="status" data-testid="rdlens-mind-map-node-chat-retry-turn">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void session.retryTurn()
            }}
          >
            {t('research.mindMapWorkspace.nodeChat.retrySameTurn')}
          </Button>
        </div>
      ) : null}

      {session.cards !== undefined && session.cards.length > 0 ? (
        <div className="shrink-0 space-y-1" data-testid="rdlens-mind-map-node-chat-cards">
          {session.cards.map((card) => (
            <p
              key={card.generation_id}
              className="text-xs"
              data-testid="rdlens-mind-map-node-chat-generation-card"
              data-status={card.status}
            >
              <span className="font-medium">{card.status}</span>
              {card.failure_code !== null && card.failure_code !== undefined
                ? ` · ${card.failure_code}`
                : ''}
            </p>
          ))}
        </div>
      ) : null}

      {!readOnly && session.status === 'ready' && !session.canSend && !session.isStreaming ? (
        <p
          className="text-xs"
          role="status"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-mind-map-node-chat-unavailable"
        >
          {t('research.mindMapWorkspace.nodeChat.unavailable')}
        </p>
      ) : null}

      {!readOnly && session.status === 'ready' && session.turns.length === 0 && !session.isStreaming ? (
        <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }} data-testid="rdlens-mind-map-node-chat-empty">
          {t('research.mindMapWorkspace.nodeChat.empty')}
        </p>
      ) : null}

      {!readOnly && session.isStreaming ? (
        <p className="sr-only" role="status" data-testid="rdlens-mind-map-node-chat-streaming">
          {t('research.mindMapWorkspace.nodeChat.streaming')}
        </p>
      ) : null}
    </div>
  )
}
