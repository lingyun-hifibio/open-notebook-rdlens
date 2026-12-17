'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import { useResearchSources } from '@/lib/hooks/use-research'
import { useResearchJobsController } from '@/components/research/ResearchJobsProvider'
import type { UseResearchSessionsResult } from '@/lib/hooks/use-research-sessions'
import { formatResearchTimestamp } from '@/lib/research/format'
import type { ResearchJob } from '@/lib/research/types'
import type { ResearchJobDetails } from '@/lib/hooks/use-research-jobs'
import { resolveJobStage } from '@/lib/research/jobs'
import type { ResearchSessionRef } from '@/lib/research/session-contract'
import { sessionRefEquals } from '@/lib/research/session-contract'
import type { ResearchSource } from '@/lib/types/research'
import {
  RESEARCH_SESSION_SWITCHER_PLACEHOLDERS,
} from '../ResearchSessionSwitcher'
import { translateOrFallback } from '@/lib/locales/translate-or-fallback'
import { TargetOutcomesPane } from './TargetOutcomesPane'
import { ExecutionFacts, ResearchJobDetailFacts, jobStageText } from '../ResearchJobList'
import { CoverageJobDetails } from '../CoverageJobDetails'
import {
  TARGET_RIGHT_PANE_TITLE_KEYS,
  type TargetCitationPreview,
  type TargetRightPaneKind,
} from './target-types'

const STATUS_LABEL_KEYS: Record<ResearchSource['status'], string> = {
  pending: 'research.sources.statusPending',
  ready: 'research.sources.statusReady',
  stale: 'research.sources.statusStale',
  failed: 'research.sources.statusFailed',
  retiring: 'research.sources.statusRetiring',
  deleted: 'research.sources.statusDeleted',
}

const JOB_STATUS_KEYS: Record<ResearchJob['status'], string> = {
  queued: 'research.activity.state.queued',
  running: 'research.activity.state.running',
  cancelling: 'research.activity.state.cancelling',
  cancelled: 'research.activity.state.cancelled',
  completed: 'research.activity.state.completed',
  failed: 'research.activity.state.failed',
}

function isSelectableStatus(status: ResearchSource['status']): boolean {
  return status === 'ready' || status === 'stale'
}

/**
 * UI-12 按需右栏（W1 #1104；UI 规格 v1 §5.6）。
 *
 * - 355px 固定、独立滚动；一次一项；标题区 eyebrow + 标题 + 关闭；
 * - 打开由 shell 负责焦点进入（标题/关闭按钮），关闭由 shell 负责 `Esc` 与
 *   焦点返回触发控件（A11Y-02）；
 * - 五个面板：引用预览 / 资料预览 / 对话历史 / 成果目录 / 任务历史；
 * - 空/加载/错误/受限/不可用状态按 §8.2 如实呈现；W2/W3/P6 未开放能力
 *   明确说明，不绘制假阅读器/假编辑入口。
 */
export function TargetRightPane({
  kind,
  onClose,
  citationPreview,
  sourceId,
  sessions,
  activeRef,
  onOpenSession,
  onNewSession,
  onAskThisSource,
  jobs,
  jobDetails,
  onEnsureJobDetails,
  onCoverageRetry,
  canPinSingleSource,
  readerReady,
  onOpenCitationOriginal,
  onOpenSourceOriginal,
  mindMapReadable = false,
  onOpenMindMap,
}: {
  kind: TargetRightPaneKind
  onClose: () => void
  citationPreview: TargetCitationPreview | null
  sourceId: string | null
  sessions: UseResearchSessionsResult | null
  activeRef: ResearchSessionRef | null
  onOpenSession: (ref: ResearchSessionRef) => void
  onNewSession: () => void
  onAskThisSource: (sourceId: string) => void
  jobs: readonly ResearchJob[]
  /**
   * #1502 P7：按需取回的单 Job 详情投影。目标壳任务历史不并读详情——列表
   * 行自足，展开某条任务时才回源，冷刷新后的终态任务同样可取。
   */
  jobDetails?: ResearchJobDetails
  /** #1502 P7：按需详情回源（授权拒绝时清详情并停读）。 */
  onEnsureJobDetails?: (
    jobIds: readonly string[],
    opts?: { retryFailed?: boolean },
  ) => Promise<void>
  /**
   * COV-09 §12.2：outcome_unknown 的显式人工重试（确认计费风险后真正发
   * `POST /jobs/{id}/retry`，新幂等键）。必须来自 Jobs 控制器真实
   * `retryCoverage`——**不能**复用上面的详情回源（ready 详情短路且恒真，
   * 点击「重试」会静默无效）。undefined（Admin 只读/模型禁用）时不渲染入口。
   */
  onCoverageRetry?: (jobId: string) => Promise<boolean>
  /** 单篇 pin 只能绑定到当前活动会话（BEH-02/F3） */
  canPinSingleSource: boolean
  /** W2 #1077：D1-E 阅读能力就绪（fail-closed：非严格 true = 不可用） */
  readerReady: boolean
  /** W2 #1077：引用预览「打开原文」（已解析来源；版本精确） */
  onOpenCitationOriginal: (source: ResearchSource) => void
  /** W2 #1077：资料预览「打开原文」（按最新版读取） */
  onOpenSourceOriginal: (source: ResearchSource) => void
  /** #1482：`capabilities.mind_map_read === true` 时才提供导图入口。 */
  mindMapReadable?: boolean
  /** #1482：打开思维导图中央视图（任务历史行）。 */
  onOpenMindMap?: (jobId: string) => void
}) {
  const { t, language } = useTranslation()
  const { projectId, isAdminReadonly } = useResearchWorkspace()
  // COV-09 §12.2：目标壳卡沿用**唯一** Jobs 控制器（RWV2-40，context 单例），
  // 计费重试必须走真实 `retryCoverage`——它发 `POST /jobs/{id}/retry`（新
  // 幂等键），而非详情回源（ready 详情短路且恒真 → 点击静默无效）。Admin
  // 只读在消费层省略入口（RWV2-40：按钮由角色决定可见性）。
  const jobsController = useResearchJobsController()
  const coverageRetry =
    onCoverageRetry ?? (isAdminReadonly ? undefined : jobsController.retryCoverage)
  // G5-D B2：目标壳任务历史提供显式取消入口（复用唯一 Jobs 控制器；
  // Admin 只读在消费层省略，后端授权仍是最终权威）。
  const jobCancel = isAdminReadonly ? undefined : jobsController.cancel
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const sourcesQuery = useResearchSources(projectId)
  const title = t(TARGET_RIGHT_PANE_TITLE_KEYS[kind])

  // 打开面板 → 焦点进入（标题区关闭按钮；不抢焦点到正文）。
  useEffect(() => {
    closeRef.current?.focus()
  }, [kind])

  const sources = useMemo(() => sourcesQuery.data?.items ?? [], [sourcesQuery.data])

  const citationSource = useMemo(() => {
    if (citationPreview === null) return null
    const citation = citationPreview.citation
    const direct = citationPreview.sourceId !== null
      ? sources.find((item) => item.source_id === citationPreview.sourceId)
      : undefined
    if (direct !== undefined) return direct
    return sources.find(
      (item) =>
        item.document_id === citation.doc_id &&
        (citation.doc_version === undefined ||
          citation.doc_version === null ||
          item.document_version === citation.doc_version),
    ) ?? null
  }, [citationPreview, sources])

  const previewSource = useMemo(
    () => sources.find((item) => item.source_id === sourceId) ?? null,
    [sourceId, sources],
  )

  return (
    <aside
      id="rdlens-target-right-pane"
      aria-labelledby="rdlens-target-right-pane-title"
      className="flex h-full min-h-0 w-[355px] shrink-0 flex-col border-l"
      style={{
        borderColor: 'var(--rdlens-line)',
        backgroundColor: 'var(--rdlens-surface)',
      }}
      data-testid="rdlens-target-right-pane"
      data-pane-kind={kind}
    >
      <div
        className="shrink-0 border-b px-6 pb-3 pt-5"
        style={{ borderColor: 'var(--rdlens-line)' }}
      >
        <p
          className="text-[11px] font-medium uppercase tracking-wide"
          style={{ color: 'var(--rdlens-ink-muted)' }}
        >
          {t('research.target.rightPane.eyebrow')}
        </p>
        <div className="mt-1 flex min-w-0 items-start justify-between gap-2">
          <h2
            id="rdlens-target-right-pane-title"
            className="rdlens-serif min-w-0 truncate text-base font-medium"
            title={title}
          >
            {title}
          </h2>
          <Button
            ref={closeRef}
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 shrink-0 px-2"
            aria-label={t('research.target.rightPane.close')}
            onClick={onClose}
            data-testid="rdlens-target-right-pane-close"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-[6px]" data-testid="rdlens-target-right-pane-body">
        {kind === 'citation' && (
          <CitationPreview
            preview={citationPreview}
            source={citationSource}
            onAskThisSource={onAskThisSource}
            canPinSingleSource={canPinSingleSource}
            readerReady={readerReady}
            onOpenOriginal={onOpenCitationOriginal}
          />
        )}
        {kind === 'source' && (
          <SourcePreview
            source={previewSource}
            loading={sourcesQuery.isLoading}
            error={sourcesQuery.isError}
            onRetry={() => void sourcesQuery.refetch()}
            onAskThisSource={onAskThisSource}
            canPinSingleSource={canPinSingleSource}
            readerReady={readerReady}
            onOpenOriginal={onOpenSourceOriginal}
          />
        )}
        {kind === 'conversations' && (
          <ConversationHistory
            sessions={sessions}
            activeRef={activeRef}
            onOpenSession={onOpenSession}
            onNewSession={onNewSession}
            locale={language}
          />
        )}
        {/* #1191 W3-G1：成果目录接入 d2-v1 W3 目录（编排/状态机由常驻
            `TargetNotesWorkspaceProvider` 持有，右栏只渲染目录与入口）。 */}
        {kind === 'outcomes' && <TargetOutcomesPane />}
        {kind === 'tasks' && (
          <TaskHistory
            jobs={jobs}
            jobDetails={jobDetails}
            onEnsureJobDetails={onEnsureJobDetails}
            onCoverageRetry={coverageRetry}
            onCancelJob={jobCancel}
            actionError={jobsController.actionError ?? null}
            onClearActionError={jobsController.clearActionError}
            locale={language}
            mindMapReadable={mindMapReadable}
            onOpenMindMap={onOpenMindMap}
          />
        )}
      </div>
    </aside>
  )
}

function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="space-y-1 px-5 py-4" data-testid="rdlens-target-pane-empty">
      <p className="text-sm" style={{ color: 'var(--rdlens-ink-muted)' }}>
        {title}
      </p>
      {hint !== undefined && (
        <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
          {hint}
        </p>
      )}
    </div>
  )
}

function CitationPreview({
  preview,
  source,
  onAskThisSource,
  canPinSingleSource,
  readerReady,
  onOpenOriginal,
}: {
  preview: TargetCitationPreview | null
  source: ResearchSource | null
  onAskThisSource: (sourceId: string) => void
  canPinSingleSource: boolean
  readerReady: boolean
  onOpenOriginal: (source: ResearchSource) => void
}) {
  const { t } = useTranslation()
  if (preview === null) {
    return <EmptyState title={t('research.target.rightPane.locatorUnavailable')} />
  }
  const citation = preview.citation
  const canPin =
    canPinSingleSource &&
    source !== null &&
    source.source_id !== null &&
    isSelectableStatus(source.status)
  // W2 #1077（§5.6 UI-13）：两个独立禁用原因——引用无法解析到来源
  // （citationUnavailable，陈旧/跨版本/citation source 未解析）优先于
  // 环境能力缺失（capabilityUnavailable，D1-E 能力未就绪）。
  const originalUnavailableReason =
    source === null || source.source_id === null
      ? t('research.target.reader.citationUnavailable')
      : !readerReady
        ? t('research.target.reader.capabilityUnavailable')
        : null
  return (
    <div className="space-y-3 px-5 py-4" data-testid="rdlens-target-citation-preview">
      <div className="space-y-0.5">
        <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.citationSource')}
        </p>
        <p className="text-sm" data-testid="rdlens-target-citation-source">
          {citation.doc_display_name ?? citation.doc_id}
        </p>
      </div>
      <div className="space-y-0.5">
        <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.citationLocator')}
        </p>
        <p className="rdlens-mono text-sm" data-testid="rdlens-target-citation-locator">
          {typeof citation.page_idx === 'number'
            ? t('research.target.rightPane.locatorPage', { page: citation.page_idx + 1 })
            : t('research.target.rightPane.locatorUnavailable')}
        </p>
      </div>
      <div className="space-y-0.5">
        <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.citationExcerpt')}
        </p>
        <p className="text-sm leading-relaxed" data-testid="rdlens-target-citation-excerpt">
          {citation.claim}
        </p>
      </div>
      <div className="space-y-2 pt-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={originalUnavailableReason !== null}
          aria-describedby={
            originalUnavailableReason === null ? undefined : 'rdlens-target-open-original-reason'
          }
          onClick={() => {
            if (source !== null && source.source_id !== null && readerReady) {
              onOpenOriginal(source)
            }
          }}
          data-testid="rdlens-target-open-original"
        >
          {t('research.target.rightPane.openOriginal')}
        </Button>
        {originalUnavailableReason !== null && (
          <p
            id="rdlens-target-open-original-reason"
            className="text-xs"
            style={{ color: 'var(--rdlens-ink-muted)' }}
            data-testid="rdlens-target-open-original-reason"
          >
            {originalUnavailableReason}
          </p>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canPin}
          title={
            canPin
              ? undefined
              : !canPinSingleSource
                ? t('research.target.conversation.noActiveSession')
                : t('research.target.rightPane.askThisSourceUnavailable')
          }
          onClick={() => {
            if (source?.source_id) onAskThisSource(source.source_id)
          }}
          data-testid="rdlens-target-ask-this-source"
        >
          {t('research.target.rightPane.askThisSource')}
        </Button>
      </div>
    </div>
  )
}

function SourcePreview({
  source,
  loading,
  error,
  onRetry,
  onAskThisSource,
  canPinSingleSource,
  readerReady,
  onOpenOriginal,
}: {
  source: ResearchSource | null
  loading: boolean
  error: boolean
  onRetry: () => void
  onAskThisSource: (sourceId: string) => void
  canPinSingleSource: boolean
  readerReady: boolean
  onOpenOriginal: (source: ResearchSource) => void
}) {
  const { t } = useTranslation()
  if (loading) {
    return (
      <p className="px-5 py-4 text-sm" role="status" aria-busy="true" style={{ color: 'var(--rdlens-ink-muted)' }}>
        {t('research.target.sources.loading')}
      </p>
    )
  }
  if (error) {
    return (
      <div className="space-y-2 px-5 py-4" role="alert">
        <p className="text-sm" style={{ color: 'var(--rdlens-warning)' }}>
          {t('research.target.sources.loadFailed')}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          {t('research.target.sources.retry')}
        </Button>
      </div>
    )
  }
  if (source === null) {
    return <EmptyState title={t('research.target.rightPane.emptySource')} />
  }
  const statusLabel = t(STATUS_LABEL_KEYS[source.status])
  const canPin =
    canPinSingleSource &&
    source.source_id !== null &&
    isSelectableStatus(source.status)
  // W2 #1077（§5.6 UI-17）：资料预览按最新版读取；能力未就绪时独立禁用原因。
  const originalUnavailableReason = !readerReady
    ? t('research.target.reader.capabilityUnavailable')
    : null
  return (
    <div className="space-y-3 px-5 py-4" data-testid="rdlens-target-source-preview">
      <div className="space-y-0.5">
        <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.citationSource')}
        </p>
        <p className="text-sm" data-testid="rdlens-target-source-preview-name">
          {source.document_id}
        </p>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>{t('research.target.rightPane.sourceVersion')}</dt>
        <dd className="rdlens-mono">{source.document_version}</dd>
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>{t('research.target.rightPane.sourceStatus')}</dt>
        <dd>{statusLabel}</dd>
        <dt style={{ color: 'var(--rdlens-ink-muted)' }}>{t('research.target.rightPane.sourceLocator')}</dt>
        <dd style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.rightPane.locatorUnavailable')}
        </dd>
      </dl>
      <div className="space-y-2 pt-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={originalUnavailableReason !== null}
          aria-describedby={
            originalUnavailableReason === null
              ? undefined
              : 'rdlens-target-source-open-original-reason'
          }
          onClick={() => {
            if (readerReady) onOpenOriginal(source)
          }}
          data-testid="rdlens-target-source-open-original"
        >
          {t('research.target.rightPane.openOriginal')}
        </Button>
        {originalUnavailableReason !== null && (
          <p
            id="rdlens-target-source-open-original-reason"
            className="text-xs"
            style={{ color: 'var(--rdlens-ink-muted)' }}
            data-testid="rdlens-target-source-open-original-reason"
          >
            {originalUnavailableReason}
          </p>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canPin}
          onClick={() => {
            if (source.source_id) onAskThisSource(source.source_id)
          }}
          data-testid="rdlens-target-source-ask-this-source"
        >
          {t('research.target.rightPane.askThisSource')}
        </Button>
      </div>
    </div>
  )
}

function ConversationHistory({
  sessions,
  activeRef,
  onOpenSession,
  onNewSession,
  locale,
}: {
  sessions: UseResearchSessionsResult | null
  activeRef: ResearchSessionRef | null
  onOpenSession: (ref: ResearchSessionRef) => void
  onNewSession: () => void
  /** I18N-03：日期按 locale 格式化（F8） */
  locale: string
}) {
  const { t } = useTranslation()
  if (sessions === null) {
    return <EmptyState title={t('research.target.rightPane.conversationsUnavailable')} />
  }
  if (sessions.loading) {
    return (
      <p className="px-5 py-4 text-sm" role="status" aria-busy="true" style={{ color: 'var(--rdlens-ink-muted)' }}>
        {t('research.target.conversation.loading')}
      </p>
    )
  }
  if (sessions.error !== null) {
    return (
      <div className="space-y-2 px-5 py-4" role="alert">
        <p className="text-sm" style={{ color: 'var(--rdlens-warning)' }}>
          {t('research.loadFailed')}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={() => sessions.refresh()}>
          {t('research.target.sources.retry')}
        </Button>
      </div>
    )
  }
  if (sessions.sessions.length === 0) {
    return (
      <EmptyState
        title={t('research.target.rightPane.conversationsEmpty')}
        hint={t('research.target.rightPane.conversationsHint')}
      />
    )
  }
  return (
    <div className="space-y-2 px-3 py-3" data-testid="rdlens-target-conversation-history">
      <ul className="space-y-1">
        {sessions.sessions.map((item) => {
          const unnamed = translateOrFallback(
            t,
            'research.session.unnamed',
            RESEARCH_SESSION_SWITCHER_PLACEHOLDERS.unnamedSession,
          )
          const title =
            item.visibility === 'visible'
              ? item.title ?? unnamed
              : item.visibility === 'legacy_context_unverifiable'
                ? item.title ?? unnamed
                : item.visibility === 'restricted'
                  ? translateOrFallback(
                      t,
                      'research.session.restrictedConversation',
                      RESEARCH_SESSION_SWITCHER_PLACEHOLDERS.restrictedSession,
                    )
                  : translateOrFallback(
                      t,
                      'research.session.unknownVisibility',
                      RESEARCH_SESSION_SWITCHER_PLACEHOLDERS.unknownVisibilitySession,
                    )
          const current = activeRef !== null && sessionRefEquals(item.ref, activeRef)
          const updated =
            item.updatedAt === null || item.updatedAt === undefined
              ? null
              : formatResearchTimestamp(item.updatedAt, { lang: locale })
          return (
            <li key={item.ref.sessionId}>
              <button
                type="button"
                aria-current={current ? 'true' : undefined}
                className="flex min-h-11 w-full min-w-0 flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left"
                style={{
                  backgroundColor: current ? 'var(--rdlens-cite-field)' : 'transparent',
                }}
                onClick={() => onOpenSession(item.ref)}
                data-testid="rdlens-target-conversation-item"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
                  {current && (
                    <span className="shrink-0 text-xs" style={{ color: 'var(--rdlens-evidence)' }}>
                      {t('research.target.rightPane.currentConversation')}
                    </span>
                  )}
                </span>
                {updated !== null && (
                  <span className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                    {updated}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      {/* F11：>1 页历史（每页 20）必须可继续加载或显式说明，不静默截断。 */}
      {sessions.hasMore && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-full"
          disabled={sessions.loadingMore}
          aria-busy={sessions.loadingMore}
          onClick={() => sessions.loadMore()}
          data-testid="rdlens-target-conversation-load-more"
        >
          {sessions.loadingMore
            ? t('research.pagination.loadingMore')
            : t('research.pagination.loadMore')}
        </Button>
      )}
      {sessions.loadMoreError !== null && (
        <p
          className="text-xs"
          role="alert"
          style={{ color: 'var(--rdlens-warning)' }}
          data-testid="rdlens-target-conversation-load-more-error"
        >
          {t('research.loadFailed')}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="w-full"
        disabled={!sessions.canCreate}
        onClick={onNewSession}
        data-testid="rdlens-target-conversation-new"
      >
        {t('research.target.conversation.newConversation')}
      </Button>
    </div>
  )
}

const MAX_TASK_DETAIL_ROWS = 20

/**
 * #1502 P7：目标壳任务历史。
 *
 * 列表行只渲染自足字段（job_id / 状态 / 阶段 / 执行事实摘要），**不**在
 * 挂载时逐行并读详情（避免 N+1 与冷刷新抖动）；可见行首屏最多
 * `MAX_TASK_DETAIL_ROWS` 条按需取详情，展开某条时再确保其详情在位。
 * 三次呈现都遵守同一诚实规则：阶段未记录 = 「未知（未记录）」，发送事实
 * 缺段 = 未知，绝不猜测为「未发送」。
 */
function TaskHistory({
  jobs,
  jobDetails,
  onEnsureJobDetails,
  onCoverageRetry,
  onCancelJob,
  actionError,
  onClearActionError,
  locale,
  mindMapReadable,
  onOpenMindMap,
}: {
  jobs: readonly ResearchJob[]
  jobDetails?: ResearchJobDetails
  onEnsureJobDetails?: (
    jobIds: readonly string[],
    opts?: { retryFailed?: boolean },
  ) => Promise<void>
  onCoverageRetry?: (jobId: string) => Promise<boolean>
  onCancelJob?: (jobId: string) => void
  actionError: string | null
  onClearActionError?: () => void
  locale: string
  mindMapReadable: boolean
  onOpenMindMap?: (jobId: string) => void
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const visibleIdsKey = jobs
    .slice(0, MAX_TASK_DETAIL_ROWS)
    .map((job) => job.job_id)
    .join(',')

  // 可见行按需取详情（含 localStorage 无缓存的终态任务）。依赖集合化后
  // 的 key，避免每次轮询渲染触发重复回源。
  useEffect(() => {
    if (onEnsureJobDetails === undefined) return
    const ids = visibleIdsKey.split(',').filter((id) => id.length > 0)
    if (ids.length === 0) return
    void onEnsureJobDetails(ids)
  }, [onEnsureJobDetails, visibleIdsKey])

  const toggleDetail = (jobId: string): void => {
    const willOpen = !expanded.has(jobId)
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(jobId)) next.delete(jobId)
      else next.add(jobId)
      return next
    })
    // 用户展开是显式动作：失败的详情允许重试一次。
    if (willOpen && onEnsureJobDetails !== undefined) {
      void onEnsureJobDetails([jobId], { retryFailed: true })
    }
  }

  return (
    <div className="space-y-3 px-5 py-4" data-testid="rdlens-target-tasks-panel">
      {actionError !== null && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          data-testid="rdlens-target-task-action-error"
        >
          <span className="min-w-0 flex-1">{actionError}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onClearActionError?.()}
          >
            {t('research.activity.actionErrorDismiss')}
          </Button>
        </div>
      )}
      {jobs.length === 0 ? (
        <EmptyState
          title={t('research.target.rightPane.tasksEmpty')}
          hint={t('research.target.rightPane.tasksHint')}
        />
      ) : (
        <ul className="space-y-2">
          {jobs.map((job) => {
            const created = formatResearchTimestamp(job.created_at, { lang: locale })
            const status = translateOrFallback(
              t,
              JOB_STATUS_KEYS[job.status],
              job.status,
            )
            const stage = resolveJobStage(job.stage)
            const stageText = jobStageText(stage, t)
            const detail = jobDetails?.[job.job_id]
            const detailView = detail?.job ?? job
            return (
              <li
                key={job.job_id}
                className="min-w-0 space-y-0.5 rounded px-1 py-1"
                data-testid="rdlens-target-task-item"
                data-task-status={job.status}
                data-detail-status={detail?.status ?? 'idle'}
              >
                <p className="truncate text-sm" title={job.job_id}>
                  {job.job_id}
                </p>
                <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                  {status}
                  {job.job_type === 'mind_map' && ` · ${t('research.mindMapWorkspace.title')}`}
                  {created !== null && ` · ${t('research.target.rightPane.taskCreated')}: ${created}`}
                  {job.model_id !== null && ` · ${t('research.target.rightPane.taskModel')}: ${job.model_id}`}
                </p>
                <p
                  className="text-xs"
                  style={{ color: 'var(--rdlens-ink-muted)' }}
                  data-testid="rdlens-target-task-stage"
                >
                  {t('research.jobsStage')}: {stageText}
                </p>
                {onCancelJob !== undefined &&
                (job.status === 'queued' ||
                  job.status === 'running' ||
                  job.status === 'cancelling') ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={job.status === 'cancelling'}
                    data-testid={`rdlens-target-task-cancel-${job.job_id}`}
                    onClick={() => onCancelJob(job.job_id)}
                  >
                    {t(
                      job.status === 'cancelling'
                        ? 'research.jobsCancelling'
                        : 'research.jobsCancel',
                    )}
                  </Button>
                ) : null}
                <ExecutionFacts
                  job={job}
                  testId="rdlens-target-task-execution"
                />
                <details
                  className="text-xs"
                  onToggle={(event) => {
                    if (event.currentTarget.open) toggleDetail(job.job_id)
                    else if (expanded.has(job.job_id)) toggleDetail(job.job_id)
                  }}
                  data-testid="rdlens-target-task-details"
                >
                  <summary className="cursor-pointer text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                    {t('research.target.rightPane.taskDetailsOpen')}
                  </summary>
                  <ResearchJobDetailFacts
                    job={detailView}
                    detail={detail}
                    locale={locale}
                    onRetry={
                      onEnsureJobDetails === undefined
                        ? undefined
                        : (jobId) => void onEnsureJobDetails([jobId], { retryFailed: true })
                    }
                  />
                  {/* #1502 P8：research_coverage 的逐篇状态/计数复用旧壳
                      CoverageJobDetails；详情只来自 P7 的 jobDetails（denied
                      时 detailView 回退列表行 → 显示同步中，不泄漏受限段）。 */}
                  {job.job_type === 'research_coverage' ||
                  job.coverage !== undefined ||
                  detailView.coverage !== undefined ? (
                    <div className="mt-2">
                      <CoverageJobDetails
                        job={detailView}
                        onRetry={onCoverageRetry}
                        executionFactsSlot={
                          <ExecutionFacts
                            job={detailView}
                            testId="rdlens-target-task-coverage-execution"
                          />
                        }
                      />
                    </div>
                  ) : null}
                </details>
                {mindMapReadable &&
                job.job_type === 'mind_map' &&
                onOpenMindMap !== undefined ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="rdlens-target-task-open-mind-map"
                    onClick={() => onOpenMindMap(job.job_id)}
                  >
                    {t('research.target.rightPane.openMindMap')}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
