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

import { useMemo, useRef } from 'react'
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
    const source = document.sources.find((item) => item.doc_id === citation.doc_id)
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

  return (
    <div ref={rootRef} className="mt-4 space-y-3" data-testid="rdlens-mind-map-node-chat">
      {evidenceSources.length > 0 ? (
        <div data-testid="rdlens-mind-map-node-evidence">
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

      <div className="flex items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--rdlens-line)' }}>
        <p className="text-xs font-medium">{t('research.mindMapWorkspace.nodeChat.title')}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-xs"
          onClick={focusComposer}
          disabled={session.status !== 'ready'}
          data-testid="rdlens-mind-map-node-chat-ask"
        >
          <MessageSquarePlus aria-hidden="true" className="h-3.5 w-3.5" />
          {t('research.mindMapWorkspace.nodeChat.title')}
        </Button>
      </div>

      {session.status === 'loading' || session.status === 'idle' ? (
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

      {loadFailed ? (
        <div className="space-y-2" role="alert" data-testid="rdlens-mind-map-node-chat-error">
          <p className="text-xs" style={{ color: 'var(--rdlens-warning)' }}>
            {t('research.mindMapWorkspace.nodeChat.sendFailed')}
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

      {session.status === 'ready' ? (
        <div data-testid="rdlens-mind-map-node-chat-panel">
          <ResearchChatPanel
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

      {session.status === 'ready' && !session.canSend && !session.isStreaming ? (
        <p
          className="text-xs"
          role="status"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-mind-map-node-chat-unavailable"
        >
          {t('research.mindMapWorkspace.nodeChat.unavailable')}
        </p>
      ) : null}

      {session.status === 'ready' && session.turns.length === 0 && !session.isStreaming ? (
        <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }} data-testid="rdlens-mind-map-node-chat-empty">
          {t('research.mindMapWorkspace.nodeChat.empty')}
        </p>
      ) : null}

      {session.isStreaming ? (
        <p className="sr-only" role="status" data-testid="rdlens-mind-map-node-chat-streaming">
          {t('research.mindMapWorkspace.nodeChat.streaming')}
        </p>
      ) : null}
    </div>
  )
}
