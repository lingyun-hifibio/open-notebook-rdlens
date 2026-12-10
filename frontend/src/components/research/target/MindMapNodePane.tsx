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

import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, MessageSquarePlus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useMindMapNodeSession } from '@/lib/hooks/use-mind-map-node-session'
import {
  readMindMapNodeChatState,
  saveMindMapNodeChatDraft,
  saveMindMapNodeChatScroll,
} from '@/lib/research/mind-map-node-chat-storage'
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
  onStreamingChange,
  validate,
}: {
  projectId: string
  jobId: string
  node: ResearchMindMapNode
  document: ResearchMindMapDocument
  modelId: string | null
  enabled: boolean
  onOpenExactVersion: (request: TargetReaderOpenRequest) => void
  /** 宿主据此判断该实例是否闲置（最多 2 个重型 panel 的淘汰依据）。 */
  onStreamingChange?: (streaming: boolean) => void
  /** 宿主回调前校验 project/viewer/authGeneration/job/node 仍为当前目标。 */
  validate?: () => boolean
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
  const [initialDraft] = useState(
    () => readMindMapNodeChatState(jobId, node.node_id)?.draft ?? '',
  )
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollRestoredRef = useRef(false)

  const evidenceSources = useMemo(() => {
    const ids = Array.isArray(node.source_deps) ? node.source_deps : []
    return ids
      .map((id) => document.sources.find((source) => source.source_id === id) ?? null)
      .filter((source): source is ResearchMindMapDocument['sources'][number] => source !== null)
  }, [document.sources, node.source_deps])

  const focusComposer = () => {
    const input = rootRef.current?.querySelector<HTMLInputElement>('[data-testid="chat-input"]')
    input?.focus()
    input?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  const onCitationJump = (citation: ResearchCitationDisplayItem) => {
    if (validate !== undefined && !validate()) return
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

  // 宿主每次渲染都会传入新的内联回调；只跟随 isStreaming 变化上报，
  // 否则 setStreaming 触发宿主重渲染会再次调用 effect，形成更新死循环。
  const onStreamingChangeRef = useRef(onStreamingChange)
  useEffect(() => {
    onStreamingChangeRef.current = onStreamingChange
  }, [onStreamingChange])
  useEffect(() => {
    onStreamingChangeRef.current?.(session.isStreaming)
  }, [session.isStreaming])

  useEffect(
    () => () => {
      if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current)
      if (scrollTimerRef.current !== null) clearTimeout(scrollTimerRef.current)
    },
    [],
  )

  const handleQueryChange = (text: string) => {
    if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current)
    if (text === '') {
      saveMindMapNodeChatDraft(jobId, node.node_id, '')
      return
    }
    // 输入防抖；发送成功由面板回调空串立即删除草稿。
    draftTimerRef.current = setTimeout(() => {
      saveMindMapNodeChatDraft(jobId, node.node_id, text)
      draftTimerRef.current = null
    }, 300)
  }

  // 草稿/scrollTop 按节点持久化：重开恢复原位置；只有用户本来就在底部
  // （或首次发送后）才跟随新内容，避免“加载即滚底”。
  useEffect(() => {
    if (session.status !== 'ready') return
    const container = rootRef.current?.querySelector<HTMLElement>('[data-testid="chat-messages"]')
    if (container === null || container === undefined) return
    if (!scrollRestoredRef.current) {
      scrollRestoredRef.current = true
      const saved = readMindMapNodeChatState(jobId, node.node_id)?.scrollTop ?? 0
      container.scrollTop = saved
      return
    }
    const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight
    if (session.turns.length > 0 && distanceToBottom < 96) {
      container.scrollTop = container.scrollHeight
    }
  }, [session.status, session.turns.length])

  useEffect(() => {
    if (session.status !== 'ready' || readOnly) return
    const container = rootRef.current?.querySelector<HTMLElement>('[data-testid="chat-messages"]')
    if (container === null || container === undefined) return
    const onScroll = () => {
      if (scrollTimerRef.current !== null) clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = setTimeout(() => {
        saveMindMapNodeChatScroll(jobId, node.node_id, container.scrollTop)
        scrollTimerRef.current = null
      }, 250)
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      container.removeEventListener('scroll', onScroll)
    }
  }, [jobId, node.node_id, readOnly, session.status])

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

      {/* P1-4：consent/fingerprint 变化必须重新授权「模型 + 资料范围」；
          确认后才重放原提交，取消零派发并保留输入。 */}
      <Dialog
        open={session.consentRequired}
        onOpenChange={(open) => {
          if (!open) session.cancelConsent()
        }}
      >
        <DialogContent data-testid="rdlens-mind-map-node-chat-consent-dialog">
          <DialogHeader>
            <DialogTitle>{t('research.mindMapWorkspace.nodeChat.consentTitle')}</DialogTitle>
            <DialogDescription>
              {t('research.mindMapWorkspace.nodeChat.consentRequired')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1 text-xs">
            <p data-testid="rdlens-mind-map-node-chat-consent-model">
              {t('research.mindMapWorkspace.nodeChat.consentModel', {
                model: modelId ?? t('research.mindMapWorkspace.nodeChat.modelMissing'),
              })}
            </p>
            <p data-testid="rdlens-mind-map-node-chat-consent-sources">
              {t('research.mindMapWorkspace.nodeChat.consentSources', {
                count: document.sources.length,
                titles: document.sources
                  .slice(0, 5)
                  .map((source) => source.title ?? source.doc_id)
                  .join('、'),
              })}
            </p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={session.cancelConsent}
              data-testid="rdlens-mind-map-node-chat-consent-cancel"
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => {
                void session.confirmConsent()
              }}
              data-testid="rdlens-mind-map-node-chat-consent-confirm"
            >
              {t('research.mindMapWorkspace.nodeChat.consentConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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

      {session.firstTurnRejected && !session.isStreaming ? (
        <div
          className="space-y-2"
          role="alert"
          data-testid="rdlens-mind-map-node-chat-first-turn-rejected"
        >
          <p className="text-xs" style={{ color: 'var(--rdlens-warning)' }}>
            {session.needsFirstTurnRetry
              ? t('research.mindMapWorkspace.nodeChat.rejected')
              : t('research.mindMapWorkspace.nodeChat.rejectedKeyMissing')}
          </p>
          {session.needsFirstTurnRetry ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                if (validate !== undefined && !validate()) return
                void session.retryFirstTurn()
              }}
              data-testid="rdlens-mind-map-node-chat-rejected-retry"
            >
              {t('research.mindMapWorkspace.nodeChat.retryOriginalKey')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {session.firstTurnUnknown && !session.isStreaming ? (
        <div
          className="space-y-2"
          role="status"
          data-testid="rdlens-mind-map-node-chat-first-turn-unknown"
        >
          <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.mindMapWorkspace.nodeChat.unknown')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              if (validate !== undefined && !validate()) return
              session.reload()
            }}
            data-testid="rdlens-mind-map-node-chat-confirm-lookup"
          >
            {t('research.mindMapWorkspace.nodeChat.confirmLookup')}
          </Button>
        </div>
      ) : null}

      {session.needsFirstTurnRetry &&
      !session.isStreaming &&
      !session.firstTurnRejected &&
      !session.firstTurnUnknown ? (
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
            onSend={(query) => {
              if (validate !== undefined && !validate()) return Promise.resolve(false)
              return session.send(query)
            }}
            onSendCoverage={async () => ({ status: 'not_dispatched' })}
            onCitationJump={onCitationJump}
            sendDisabled={!session.canSend}
            initialQuery={initialDraft}
            onQueryChange={handleQueryChange}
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
              if (validate !== undefined && !validate()) return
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
