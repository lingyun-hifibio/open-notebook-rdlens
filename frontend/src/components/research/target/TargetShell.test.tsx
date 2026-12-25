import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps, ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    language: 'zh-CN',
    setLanguage: vi.fn(),
  }),
}))

import { ResearchWorkspaceProvider } from '@/lib/embedded/workspace-context'
import { ResearchHostProvider } from '@/lib/embedded/host-context'
import { ResearchScopeProvider, useResearchScope } from '@/lib/research/scope'
import { TargetShell, closeHistoryThenJump } from './TargetShell'
import type { TargetConversationState } from './use-target-conversation'
import type { UseResearchSessionsResult } from '@/lib/hooks/use-research-sessions'
import type { TopicOverviewWire } from '@/lib/research/topic-overview'
import type { ResearchJob } from '@/lib/research/types'

// W1 #1104（UI 规格 v1 §3/§5/§7）：目标工作台壳。
// 被测边界：TargetShell 的布局/顶栏入口/右栏开关与焦点/左栏收起与恢复/
// composer 交互。对话数据接线（session/editor/SSE）在 use-target-conversation
// 单测与集成层验证；本文件对其替身化。

const fixtureRows = vi.hoisted(() => ({
  sources: [
    { source_id: 'src_ready', document_id: 'doc_ready', document_version: 'v1', status: 'ready', content_hash: null, synced_at: null, last_error: null },
    { source_id: 'src_stale', document_id: 'doc_stale', document_version: 'v2', status: 'stale', content_hash: null, synced_at: null, last_error: null },
    { source_id: 'src_pending', document_id: 'doc_pending', document_version: 'v1', status: 'pending', content_hash: null, synced_at: null, last_error: null },
    { source_id: 'src_failed', document_id: 'doc_failed', document_version: 'v1', status: 'failed', content_hash: null, synced_at: null, last_error: 'boom' },
  ],
  notes: [
    {
      note_id: 'note_1',
      project_id: 'proj_1',
      title: 'Outcome note',
      content: 'content',
      note_type: 'human',
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-02T00:00:00Z',
    },
  ],
}))

const media = vi.hoisted(() => ({ wide: false }))
// #1482：思维导图能力位（默认 false = 入口不渲染，既有用例布局不变）。
const mindMapFixture = vi.hoisted(() => ({ read: false, create: false }))
const conversationFixture = vi.hoisted(() => ({
  send: vi.fn(async () => true),
  openSession: vi.fn(),
  newSession: vi.fn(async () => {}),
  pinSingleSource: vi.fn(() => true),
  flags: {
    canExecute: true,
    noActiveSession: false,
    canPinSingleSource: false,
    sendError: null as string | null,
    // #1125 round-1：是否有活动会话（`sessionWired`）——决定「继续讨论」
    // 是否接线草稿；默认 false 保持既有 50 例的 composer 语义不变。
    sessionWired: false,
    // #1106：用途能力位/当前显式 purpose（用例可覆盖）
    purposeInferenceAvailable: false,
    workPurpose: null as 'document_qa' | 'exploration' | 'writing' | null,
    setWorkPurpose: vi.fn(),
    // W2 #1077：活动会话（citation 返回目标/宿主态）与消息面 turns。
    activeRef: null as {
      domain: 'research'
      kind: 'global'
      projectId: string
      sessionId: string
      sourceId: null
    } | null,
    turns: [] as unknown[],
  },
  // shell 传给 useTargetConversation 的 options（getPendingSelection 断言用）。
  lastOptions: null as Record<string, unknown> | null,
  editor: {
    snapshot: null,
    controller: null,
    transportWired: false,
    setDraftText: vi.fn(),
    setScope: vi.fn(),
    setChatAnchor: vi.fn(),
    setReaderAnchor: vi.fn(),
    flush: vi.fn(async () => 'skipped' as const),
    hold: vi.fn(),
    release: vi.fn(),
    retrySave: vi.fn(async () => 'skipped' as const),
    adoptServerVersion: vi.fn(async () => 'skipped' as const),
    saveLocalOverServer: vi.fn(async () => 'skipped' as const),
    clearAfterSubmission: vi.fn(async () => 'cleared' as const),
    markTokenConsumed: vi.fn(),
    canSubmit: vi.fn(() => ({ allowed: true as const })),
    restoreDraft: vi.fn(),
    refreshDraftCandidates: vi.fn(),
    releaseDocument: vi.fn(),
  },
  sessions: null as UseResearchSessionsResult | null,
  // #1718 R13：当前会话元信息（标题/受限可见性），默认 null 保持既有用例。
  sessionMeta: null as TargetConversationState['sessionMeta'],
  // #1718 R21/R22：滚动契约状态替身（供 TargetConversation 透传给消息面断言）。
  viewGeneration: 3,
  followTailNotice: null as TargetConversationState['followTailNotice'],
  consumeFollowTailNotice: vi.fn(() => true),
  reportUserScrollTakeover: vi.fn(),
  registerPositionFlush: vi.fn(() => () => {}),
  writeChatAnchor: vi.fn(),
  flushPosition: vi.fn(),
}))

const ingest = vi.hoisted(() => vi.fn())

vi.mock('@/lib/hooks/use-media-query', () => ({
  useMediaQuery: () => media.wide,
  useIsDesktop: () => true,
}))

// W2 #1077：阅读器数据层/UI/能力位替身（被测边界 = shell 接线）：
// - useResearchD1e：readerReady（fail-closed 入口禁用）；
// - useSourceMedia：不 fetch，回放可控媒体状态并记录入参（pageIdx/wantPageImage）；
// - TargetReaderFocus：捕获 props（request/return/answer/选段）并用最小假控件
//   触发 shell 回调（真实 reader 形态由 reader-ui 自己的测试覆盖）。
const d1eFixture = vi.hoisted(() => ({ ready: false }))
// #1017（D1-H）：C05 compare 能力位替身。默认 false = legacy 路径（既有用例
// 语义不变）；需要 target 壳 C05 父层装配的用例显式置 true。
const c05CompareFixture = vi.hoisted(() => ({ compareReady: false }))

vi.mock('@/lib/hooks/use-research-c05', () => ({
  useResearchD1e: () => ({
    capability: d1eFixture.ready ? { contract: 'd1e-roundtrip-v1', enabled: true } : null,
    ready: d1eFixture.ready,
    loading: false,
  }),
  useResearchC05: () => ({
    caps: null,
    loading: false,
    dispatchReady: (entry: string) => entry === 'compare' && c05CompareFixture.compareReady,
    unavailableReason: () => '',
    supportsMode: () => false,
    previewSupported: false,
  }),
}))

const sourceMediaFixture = vi.hoisted(() => {
  const result = {
    detail: {
      source_id: 'src_ready',
      document_id: 'doc_ready',
      document_version: 'v1',
      status: 'ready',
      content_hash: null,
      synced_at: null,
      last_error: null,
      title: 'Paper A',
      source_type: 'pdf',
      file_available: true,
      markdown_chunks: [
        { chunk_id: 'chunk_0', page_idx: 0, markdown: 'page zero' },
        { chunk_id: 'chunk_2', page_idx: 2, markdown: 'page two' },
      ],
    },
    detailStatus: 'ready' as 'idle' | 'loading' | 'ready' | 'error',
    detailFailure: null,
    retryDetail: vi.fn(),
    versionState: { kind: 'match' as const },
    sourceType: 'pdf' as string | null,
    restricted: false,
    pages: [0, 2],
    pageImage: { status: 'idle' as const, url: null, failure: null },
    retryPageImage: vi.fn(),
    file: { status: 'idle' as const, failure: null },
    openFile: vi.fn(),
  }
  return {
    result,
    calls: [] as Array<Record<string, unknown>>,
  }
})

vi.mock('@/lib/hooks/use-source-media', () => ({
  useSourceMedia: (input: Record<string, unknown>) => {
    sourceMediaFixture.calls.push(input)
    return sourceMediaFixture.result
  },
}))

/** 假阅读器触发的「讨论选段」载荷（真实 Body 产物形状）。 */
const pendingSelectionFixture = {
  selection: {
    sourceId: 'src_ready',
    documentId: 'doc_ready',
    documentVersion: 'v1',
    chunkId: 'chunk_2',
    chunkOrdinal: 2,
    pageIdx: 2,
    startOffset: 0,
    endOffset: 6,
    quote: 'page two',
    quoteHash: 'quote_hash',
    contentHash: 'content_hash',
  },
  sourceId: 'src_ready',
  sourceTitle: 'Paper A',
  pageIdx: 2,
  chunkOrdinal: 2,
  target: 'global' as const,
}

const readerFocusFixture = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))

vi.mock('@/components/research/target/TargetReaderFocus', () => ({
  TargetReaderFocus: (props: Record<string, unknown>) => {
    readerFocusFixture.props = props
    return (
      <div data-testid="rdlens-target-reader" role="dialog" aria-modal="true">
        <span data-testid="fake-reader-origin">
          {(props.request as { origin?: string }).origin ?? ''}
        </span>
        <span data-testid="fake-reader-source">
          {(props.request as { sourceId?: string }).sourceId ?? ''}
        </span>
        <span data-testid="fake-reader-message-id">
          {String((props.request as { messageId?: string | null }).messageId ?? '')}
        </span>
        <span data-testid="fake-reader-page-idx">{String(props.pageIdx ?? '')}</span>
        <span data-testid="fake-reader-answer">{String(props.answerContext ?? '')}</span>
        <span data-testid="fake-reader-return-available">{String(props.returnAvailable)}</span>
        <span data-testid="fake-reader-return-unavailable">
          {String(props.returnUnavailableNotice)}
        </span>
        <button type="button" data-testid="fake-reader-close" onClick={props.onClose as () => void} />
        <button
          type="button"
          data-testid="fake-reader-return"
          onClick={props.onReturnToAnswer as () => void}
        />
        <button
          type="button"
          data-testid="fake-reader-ask-source"
          onClick={props.onAskThisSource as () => void}
        />
        <button
          type="button"
          data-testid="fake-reader-open-file"
          onClick={props.onOpenFile as () => void}
        />
        <button
          type="button"
          data-testid="fake-reader-discuss"
          onClick={() =>
            (props.onDiscussSelection as (pending: unknown) => void)(pendingSelectionFixture)
          }
        />
      </div>
    )
  },
}))

vi.mock('@/lib/hooks/use-research', () => ({
  useResearchSources: () => ({
    data: { items: fixtureRows.sources, total: fixtureRows.sources.length },
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
  useResearchNotes: () => ({
    data: { items: fixtureRows.notes, total: fixtureRows.notes.length },
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch: vi.fn(),
  }),
}))

vi.mock('@/lib/hooks/use-research-global-model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hooks/use-research-global-model')>()
  return {
    ...actual,
    useResearchGlobalModel: () => ({
      runGuarded: async (operation: (modelId: string) => Promise<boolean> | boolean) => {
        const result = await operation('model_1')
        return result === true
      },
      canExecute: true,
      blockedReason: null,
      confirmedModelId: 'model_1',
      confirmedModelIsExternal: true,
      localModelUnavailableMessage: null,
      mindMapRead: mindMapFixture.read,
      mindMapCreate: mindMapFixture.create,
      mindMapNodeChat: false,
    }),
  }
})

// #1125（owner 2026-11-09「选A」）：主题概览入口接线的替身。默认
// `capability=false` ⇒ 目标壳既有布局零变化，且不发起任何概览请求；
// 需要验证接线的用例显式打开能力位并给出就绪 wire。
const overviewFixture = vi.hoisted(() => ({
  capability: false,
  data: null as unknown,
}))

vi.mock('@/lib/hooks/use-research-topic-overview', () => ({
  topicOverviewGenerateMutationKey: (projectId: string) => [
    'research',
    projectId,
    'topic-overview',
    'generate',
  ],
  useResearchTopicOverviewCapability: () => overviewFixture.capability,
  useResearchTopicOverview: () => ({
    data: overviewFixture.data,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useGenerateTopicOverview: () => ({
    data: null,
    isPending: false,
    reset: vi.fn(),
    mutateAsync: vi.fn(),
  }),
}))

vi.mock('@/lib/hooks/use-research-mind-maps', () => ({
  useResearchMindMaps: () => ({
    data: { pages: [{ items: [], next_cursor: null }] },
    isLoading: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    refetch: vi.fn(),
    fetchNextPage: vi.fn(),
  }),
  useResearchMindMap: () => ({
    data: null,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}))

vi.mock('@/components/ui/markdown-renderer', () => ({
  MarkdownRenderer: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="markdown">{children}</div>
  ),
}))

// #1429：搜索历史只读入口——能力位与记录 API 替身（真实 Dialog 由
// `SearchHistoryDialog.test.tsx` 覆盖；这里只验证 shell 接线与关闭时序）。
const searchHistoryFixture = vi.hoisted(() => ({
  capability: false,
  /** 能力位查询入参（L-3：必须按当前 projectId 查询）。 */
  capabilityCalls: [] as string[],
  listPage: {
    schema_version: 'd1f-search-record-list-v1',
    items: [
      {
        schema_version: 'd1f-search-record-v1',
        record_id: 'gen_1',
        generation_id: 'gen_1',
        created_at: '2026-11-04T10:00:00+00:00',
        completed_at: null,
        query: 'prior query',
        outcome: 'completed',
        outcome_detail: null,
        generation_state: 'completed',
        requested_mode: 'auto',
        resolved_mode: 'hybrid_rag',
        context_level: 'focused',
        hit_count: 1,
        scope_mode: 'all',
        source_total: 4,
        failure_code: null,
        degradation_codes: [],
      },
    ],
    next_cursor: null,
  },
  detail: {
    schema_version: 'd1f-search-record-v2',
    record_id: 'gen_1',
    generation_id: 'gen_1',
    created_at: '2026-11-04T10:00:00+00:00',
    completed_at: '2026-11-04T10:00:05+00:00',
    query: 'prior query',
    outcome: 'completed',
    outcome_detail: null,
    generation_state: 'completed',
    requested_mode: 'auto',
    resolved_mode: 'hybrid_rag',
    context_level: 'focused',
    hit_count: 1,
    scope: {
      schema_version: 'd1f-search-scope-v1',
      contract_version: null,
      resolution: 'execution_resolution',
      mode: 'selected',
      requested_source_ids: [],
      note_ids: [],
      resolved_source_refs: [{ document_id: 'doc_ready', document_version: 'v1' }],
      missing_source_ids: [],
      includes_exact_versions: true,
      contains_document_body: false,
      single_source_id: null,
      warnings: [],
      source_total: 1,
    },
    source_counts: { total: 1, visible: 1, restricted: 0 },
    sources: [
      {
        document_id: 'doc_ready',
        document_version: 'v1',
        source_id: 'src_ready',
        status: 'ready',
        warning: null,
      },
    ],
    conclusion: { text: 'prior conclusion', truncated: false },
    degradations: [],
    degradation_schema_version: null,
    failure: null,
    coverage: null,
    record_visibility: 'visible',
    warnings: [],
    result_available: true,
    hits: { total: 0, truncated: false, items: [] },
    citations: {
      total: 1,
      truncated: false,
      items: [
        {
          citation_id: 1,
          chunk_id: 'chunk_1',
          document_id: 'doc_ready',
          document_version: 'v1',
          page_idx: 2,
          source_id: 'src_ready',
          claim: 'prior claim',
          snippet: 'prior snippet',
          warning: null,
        },
      ],
    },
    model: { model_id: 'model_1', provider_id: 'provider_1' },
  },
}))

vi.mock('@/lib/research/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/research/api')>()
  return {
    ...original,
    listModels: vi.fn(async () => ({
      capabilities: { search_history: searchHistoryFixture.capability },
    })),
    listSearchRecords: vi.fn(async () => searchHistoryFixture.listPage),
    getSearchRecord: vi.fn(async () => searchHistoryFixture.detail),
  }
})

vi.mock('@/lib/hooks/use-research-search-records', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('@/lib/hooks/use-research-search-records')
  >()
  return {
    ...original,
    useResearchSearchHistoryCapability: (projectId: string) => {
      searchHistoryFixture.capabilityCalls.push(projectId)
      return searchHistoryFixture.capability
    },
  }
})

vi.mock('@/components/research/ResearchGlobalModelBar', () => ({
  ResearchGlobalModelBar: () => <div data-testid="model-bar" />,
}))

const jobsFixture = vi.hoisted(() => ({
  jobs: [
    {
      job_id: 'job_1',
      project_id: 'proj_1',
      job_type: 'deep_compare',
      status: 'running',
      stage: null,
      progress: 0,
      model_id: 'model_1',
      generation_epoch: 1,
      retry_count: 0,
      last_error: null,
      result_ref: null,
      created_at: '2026-11-06T10:00:00Z',
      updated_at: '2026-11-06T10:00:00Z',
    },
    {
      job_id: 'job_2',
      project_id: 'proj_1',
      job_type: 'deep_compare',
      status: 'completed',
      stage: null,
      progress: 100,
      model_id: 'model_1',
      generation_epoch: 1,
      retry_count: 0,
      last_error: null,
      result_ref: null,
      created_at: '2026-11-05T10:00:00Z',
      updated_at: '2026-11-05T10:05:00Z',
    },
  ] as ResearchJob[],
  isCreating: false,
  error: null as string | null,
  errorCode: null as string | null,
  createCompare: vi.fn(),
  // #1017：target 壳的 C05 父层装配入口（既有 createCompare 保持 legacy 语义）
  createCompareDeclaredScope: vi.fn(),
}))

vi.mock('@/components/research/ResearchJobsProvider', () => ({
  ResearchJobsProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useResearchJobsController: () => jobsFixture,
}))

vi.mock('@/lib/embedded/shell', () => ({
  useRequestIngest: () => ingest,
}))

const chatPanelFixture = vi.hoisted(() => ({
  scrollToMessage: null as Record<string, unknown> | null,
  props: null as Record<string, unknown> | null,
}))

vi.mock('@/components/research/ResearchChatPanel', () => ({
  ResearchChatPanel: (props: {
    onCitationReturn?: (citation: Record<string, unknown>, messageId: string | null) => void
    onSelectionJump?: (selection: Record<string, unknown>) => void
    onOpenNoteContextJob?: (jobId: string, trigger: HTMLElement | null) => void
    scrollToMessage?: Record<string, unknown> | null
    hideComposer?: boolean
    showSessionScopeBar?: boolean
    showCoverageScopeSelector?: boolean
    showSessionHeader?: boolean
    suppressColdStartLookup?: boolean
    contentSlot?: ReactNode
    targetCompact?: boolean
    surfaceActive?: boolean
    viewGeneration?: number
    followTailNotice?: unknown
    onConsumeFollowTailNotice?: (notice: unknown) => boolean
    onRegisterPositionFlush?: (flush: () => void) => () => void
    onUserScrollTakeover?: () => void
    onChatAnchorChange?: (anchor: unknown) => void
    onFlushPosition?: () => void
  }) => {
    chatPanelFixture.scrollToMessage = props.scrollToMessage ?? null
    chatPanelFixture.props = props as unknown as Record<string, unknown>
    return (
      <div
        data-testid="chat-panel"
        data-hide-composer={props.hideComposer === true ? 'true' : undefined}
        data-show-scope-bar={props.showSessionScopeBar === true ? 'true' : undefined}
        data-show-coverage={props.showCoverageScopeSelector === true ? 'true' : undefined}
        data-suppress-cold-start={props.suppressColdStartLookup === true ? 'true' : undefined}
        data-target-compact={props.targetCompact === true ? 'true' : undefined}
        data-surface-active={props.surfaceActive === true ? 'true' : undefined}
      >
        {/* 与真实 ResearchChatPanel 同构：唯一纵向滚动容器 + 消息流首部 contentSlot。 */}
        <div data-testid="chat-messages" className="min-h-0 flex-1 overflow-y-auto">
          {props.contentSlot}
          <div data-testid="chat-messages-list" />
        </div>
        <button
          type="button"
          data-testid="simulate-citation"
          onClick={() =>
            props.onCitationReturn?.(
              {
                citation_id: 1,
                claim: 'Evidence claim text',
                doc_id: 'doc_ready',
                page_idx: 2,
                doc_version: 'v1',
              },
              'msg_1',
            )
          }
        />
        {props.onOpenNoteContextJob !== undefined && (
          <button
            type="button"
            data-testid="simulate-note-context-open-job"
            onClick={(event) =>
              props.onOpenNoteContextJob?.('job_42', event.currentTarget)
            }
          />
        )}
        <button
          type="button"
          data-testid="simulate-citation-unresolved"
          onClick={() =>
            props.onCitationReturn?.(
              {
                citation_id: 2,
                claim: 'Unknown claim',
                doc_id: 'doc_missing',
                page_idx: null,
                doc_version: null,
              },
              'msg_2',
            )
          }
        />
        <button
          type="button"
          data-testid="simulate-citation-no-message"
          onClick={() =>
            props.onCitationReturn?.(
              {
                citation_id: 3,
                claim: 'Live claim',
                doc_id: 'doc_ready',
                page_idx: 2,
                doc_version: 'v1',
              },
              null,
            )
          }
        />
        <button
          type="button"
          data-testid="simulate-selection-jump"
          onClick={() =>
            props.onSelectionJump?.({
              sourceId: 'src_ready',
              documentId: 'doc_ready',
              documentVersion: 'v1',
              chunkId: 'chunk_2',
              chunkOrdinal: 2,
              pageIdx: 2,
              startOffset: 0,
              endOffset: 6,
              quote: 'page two',
              quoteHash: 'quote_hash',
              contentHash: 'content_hash',
              visibility: 'visible',
              reasonCode: 'ok',
            })
          }
        />
      </div>
    )
  },
}))

vi.mock('./use-target-conversation', async () => {
  const scopeModule = await vi.importActual<typeof import('@/lib/research/scope')>(
    '@/lib/research/scope',
  )
  return {
    useTargetConversation: (options: Record<string, unknown> = {}): TargetConversationState => {
      conversationFixture.lastOptions = options
      const sessions = conversationFixture.sessions
      // 空 selected 的阻断文案与真实 hook 同源（BEH-03）：从 provider 快照推导。
      const snapshot = scopeModule.useResearchScope().getSnapshot()
      const scopeEmpty =
        snapshot.mode === 'selected' &&
        snapshot.sourceIds.length === 0 &&
        snapshot.noteIds.length === 0
      // #1106/D5：与真实 hook 同源——显式 exploration/writing 或
      // inference 能力可用时的自动判断（null）放行空 selected。
      const purpose = conversationFixture.flags.workPurpose
      const purposeAllowsEmpty =
        purpose === 'exploration' ||
        purpose === 'writing' ||
        (purpose === null && conversationFixture.flags.purposeInferenceAvailable)
      return {
        sessionWired: conversationFixture.flags.sessionWired,
        runtimeAvailable: sessions !== null,
        sessions,
        activeRef: conversationFixture.flags.activeRef,
        confirmedModelId: null,
        confirmedModel: null,
        noteContextModelLabel: (modelId: string) => modelId,
        turns: conversationFixture.flags.turns as TargetConversationState['turns'],
        isStreaming: false,
        backgroundNotice: null,
        resolveChatOrigin: async () => null,
        conversation: null,
        sessionMeta: conversationFixture.sessionMeta,
        sessionCards: [],
        submissionLookup: null,
        markerWriteFailed: false,
        refreshMarkerLookups: undefined,
        editor: conversationFixture.editor as unknown as TargetConversationState['editor'],
        editorSnapshot: null,
        submissionReady: undefined,
        canExecute: conversationFixture.flags.canExecute,
        blockedHint: conversationFixture.flags.canExecute
          ? ''
          : 'research.globalModel.selectModelHint',
        scopeBlockedText:
          scopeEmpty && !purposeAllowsEmpty ? 'research.target.composer.scopeBlocked' : null,
        noActiveSession: conversationFixture.flags.noActiveSession,
        sendError: conversationFixture.flags.sendError,
        clearSendError: vi.fn(),
        canPinSingleSource: conversationFixture.flags.canPinSingleSource,
        workPurpose: conversationFixture.flags.workPurpose,
        setWorkPurpose: conversationFixture.flags.setWorkPurpose,
        purposeInferenceAvailable: conversationFixture.flags.purposeInferenceAvailable,
        contextLevel: 'focused',
        allowedContextLevels: ['focused'],
        setContextLevel: vi.fn(),
        contextLevelBlockedText: null,
        send: conversationFixture.send,
        sendWithPurpose: vi.fn(async () => true),
        sendWithContextLevel: vi.fn(async () => true),
        retryTurn: vi.fn(async () => true),
        canRetryTurn: vi.fn(() => true),
        retrySubmission: vi.fn(async () => true),
        openSession: conversationFixture.openSession,
        newSession: conversationFixture.newSession,
        pinSingleSource: conversationFixture.pinSingleSource,
        viewGeneration: conversationFixture.viewGeneration,
        followTailNotice: conversationFixture.followTailNotice,
        consumeFollowTailNotice: conversationFixture.consumeFollowTailNotice,
        reportUserScrollTakeover: conversationFixture.reportUserScrollTakeover,
        registerPositionFlush: conversationFixture.registerPositionFlush,
        writeChatAnchor: conversationFixture.writeChatAnchor,
        flushPosition: conversationFixture.flushPosition,
      }
    },
  }
})

// W3 #1191：目标壳 W3 接线（provider 以 mock 边界挂载——真实 provider 编排放
// `TargetNotesWorkspace.test.tsx`/`target-w3-wiring.test.tsx`；shell 只验证
// 成果入口→目录→编辑器 overlay、inert/焦点、reveal 与 reader/editor 互斥）。
const notesWorkspaceFixture = vi.hoisted(() => ({
  value: null as unknown as Record<string, unknown>,
  providerProps: null as Record<string, unknown> | null,
}))

vi.mock('./TargetNotesWorkspace', async () => {
  const React = await import('react')
  return {
    TargetNotesWorkspaceProvider: (props: { children?: React.ReactNode }) => {
      notesWorkspaceFixture.providerProps = props as unknown as Record<string, unknown>
      return React.createElement(React.Fragment, null, props.children)
    },
    useTargetNotesWorkspace: () => notesWorkspaceFixture.value,
    TargetNotesWorkspaceContext: React.createContext(null),
  }
})

const noteWorkspaceProviderFixture = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock('@/components/research/notes/NoteWorkspaceProvider', async () => {
  const React = await import('react')
  return {
    NoteWorkspaceProvider: (props: { children?: React.ReactNode } & Record<string, unknown>) => {
      noteWorkspaceProviderFixture.props = props
      return React.createElement(React.Fragment, null, props.children)
    },
    useNoteWorkspaceOptional: () => null,
  }
})

const editorFocusFixture = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock('./TargetEditorFocus', async () => {
  const React = await import('react')
  return {
    TargetEditorFocus: (props: Record<string, unknown>) => {
      editorFocusFixture.props = props
      return React.createElement(
        'div',
        { 'data-testid': 'fake-editor-overlay', role: 'dialog', 'aria-modal': 'true' },
        React.createElement('span', { 'data-testid': 'fake-editor-title' }, String(
          (props.state as { title?: string }).title ?? '',
        )),
        React.createElement('button', {
          'data-testid': 'fake-editor-close',
          onClick: props.onRequestClose as () => void,
        }),
      )
    },
  }
})

function makeNotesWorkspaceValue(): Record<string, unknown> {
  return {
    projectId: 'proj_1',
    isAdminReadonly: false,
    catalog: {
      items: [
        {
          note_id: 'note_w3',
          project_id: 'proj_1',
          title: 'W3 笔记',
          content: 'W3 正文',
          note_type: 'human',
          created_at: '2026-11-01T00:00:00Z',
          updated_at: '2026-11-01T00:00:00Z',
          revision: 2,
          snapshot_hash: 'a'.repeat(64),
          edit_schema: 'd2-v1',
          access_state: 'visible',
        },
      ],
      isLoading: false,
      error: null,
      refresh: vi.fn(async () => undefined),
    },
    capabilities: {
      capabilities: {
        noteEditor: { available: true, reason: null },
        noteEditorExisting: { available: true, reason: null },
        markdownExport: { available: true, reason: null },
        writingLocal: { available: true, reason: null },
        writingExternal: { available: false, reason: 'not_ready' },
      },
      isLoading: false,
      error: null,
      refresh: vi.fn(async () => undefined),
    },
    editor: {
      state: {
        status: 'idle',
        note: null,
        title: '',
        content: '',
        saveStatus: 'idle',
        conflict: null,
        pendingMutationId: null,
        cacheStatus: 'ok',
        restoredFromCache: false,
        canUndo: false,
        blockReason: null,
        error: null,
        authGeneration: 0,
        leaveBlockReason: null,
      },
      actions: {
        closeEditor: vi.fn(async () => true),
        openNote: vi.fn(async () => undefined),
        createBlankNote: vi.fn(async () => null),
        saveNow: vi.fn(async () => undefined),
        retrySave: vi.fn(async () => undefined),
        setTitle: vi.fn(),
        setContent: vi.fn(),
        discardLocal: vi.fn(),
        loadLatest: vi.fn(async () => undefined),
        saveAsCopy: vi.fn(async () => null),
        flushBeforeLeave: vi.fn(async () => null),
      },
    },
    search: '',
    setSearch: vi.fn(),
    revealId: null,
    revealNoteInCatalog: vi.fn(),
    canCreate: true,
    createBlockedReason: null,
    createPending: false,
    onCreateBlank: vi.fn(),
    onOpenNote: vi.fn(),
    excerptAvailable: true,
    onExcerptNote: vi.fn(),
    canDeleteNote: () => true,
    onRequestDelete: vi.fn(),
    editorDeleteAvailable: false,
    onRequestDeleteEditor: vi.fn(),
    canEnableProtected: true,
    onRequestEnable: vi.fn(),
    recoverableDrafts: [],
    restrictedNoteIds: new Set<string>(),
    onOpenRecovery: vi.fn(),
    onCopyRecovery: vi.fn(),
    onDownloadRecovery: vi.fn(),
    editorRequest: null,
    openEditor: vi.fn(),
    requestCloseEditor: vi.fn(async () => true),
    takeEditorTrigger: vi.fn(() => null),
    retryOpenNoteId: null,
    retryOpenEditor: vi.fn(),
    refreshCatalog: vi.fn(async () => undefined),
    refreshCapabilities: vi.fn(),
    onEditorCopySaved: vi.fn(),
  }
}

function sessionFixture(options: {
  hasMore?: boolean
  loading?: boolean
  loadingMore?: boolean
  loadMoreError?: 'list_failed' | null
} = {}): UseResearchSessionsResult {
  return {
    sessions: [
      {
        ref: { domain: 'research', kind: 'global', projectId: 'proj_1', sessionId: 'sess_1', sourceId: null },
        title: 'Conversation A',
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-02T00:00:00Z',
        visibility: 'visible',
        hasDraft: null,
        legacy: false,
        visibilityDegraded: false,
      },
      {
        ref: { domain: 'research', kind: 'global', projectId: 'proj_1', sessionId: 'sess_2', sourceId: null },
        title: null,
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
        visibility: 'visible',
        hasDraft: null,
        legacy: false,
        visibilityDegraded: false,
      },
    ],
    loading: options.loading ?? false,
    loadingMore: options.loadingMore ?? false,
    error: null,
    loadMoreError: options.loadMoreError ?? null,
    unauthorized: false,
    sourceUnavailable: false,
    hasMore: options.hasMore ?? false,
    capabilitiesReady: true,
    canList: true,
    canCreate: true,
    listDisabledReason: null,
    createDisabledReason: null,
    creating: false,
    createError: null,
    created: null,
    refresh: vi.fn(),
    loadMore: vi.fn(),
    create: vi.fn(async () => null),
  } as unknown as UseResearchSessionsResult
}

/**
 * #1125：已就绪主题概览 wire（最小完整形状）。引用指向左栏 fixture 中
 * ready/v1 的 `doc_ready`，用于验证「引用跳转 → 右栏来源预览」的目标壳
 * 既有链路。
 */
function readyOverviewFixture(): TopicOverviewWire {
  return {
    overview_id: 'ovw_1',
    generation_id: 'gen_1',
    generated_at: '2026-11-05T10:00:00+00:00',
    generation_created_at: '2026-11-05T09:55:00+00:00',
    focus: null,
    visibility: 'ready',
    content_markdown: 'Overview markdown',
    sections: {
      main_questions: 'Main questions',
      findings: 'Findings',
      disagreements: 'Disagreements',
      reading_priorities: 'Reading priorities',
    },
    citations: [
      {
        citation_id: 1,
        claim: 'claim-one',
        doc_id: 'doc_ready',
        doc_version: 'v1',
        page_idx: 2,
        chunk_id: 'chunk_1',
        source_id: 'src_ready',
        warning: null,
      },
    ],
    scope: {
      mode: 'selected',
      contract_version: 'c05-v1',
      includes_exact_versions: true,
      captured_at: '2026-11-05T09:55:00+00:00',
      source_count: 1,
      refs_truncated: false,
      // 空数组 ⇒ Entry 不做资料变化比较（不误报 added/retired）。
      sources: [],
      missing_source_ids: [],
      single_source_id: null,
    },
    processing: {
      resolved_mode: 'hybrid_rag',
      evidence_chunk_count: 3,
      citation_count: 1,
      citations_total: 1,
      citations_dropped: 0,
      evidence_modalities: { text: 3, table: 0, figure: 0, mixed: 0 },
      coverage: { trimmed: 1, missing: 0 },
      included_sources: [
        {
          document_id: 'doc_ready',
          document_version: 'v1',
          chunk_count: 2,
          source_id: 'src_ready',
        },
      ],
      degradations: [],
      degradation_reason: null,
      evidence_degraded: null,
      full_text_read: false,
    },
    model: { model_id: 'model_1', provider_id: 'p_local' },
    purpose: null,
    limitations: ['full_text_not_read'],
    warnings: [],
  }
}

function ScopeProbe() {
  const { mode, selectedSourceIds, selectedNoteIds } = useResearchScope()
  return (
    <div>
      <span data-testid="scope-probe-mode">{mode}</span>
      <span data-testid="scope-probe-source-count">{selectedSourceIds.length}</span>
      <span data-testid="scope-probe-note-count">{selectedNoteIds.length}</span>
    </div>
  )
}

function renderShell(
  projectName: string | null = 'Project Alpha',
  role: 'owner' | 'admin_readonly' = 'owner',
  hostOptions: Partial<ComponentProps<typeof ResearchHostProvider>> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <ResearchWorkspaceProvider projectId="proj_1" role={role} userId="user_1">
        <ResearchScopeProvider userId="user_1" projectId="proj_1">
          <ResearchHostProvider projectName={projectName} {...hostOptions}>
            <TargetShell />
            <ScopeProbe />
          </ResearchHostProvider>
        </ResearchScopeProvider>
      </ResearchWorkspaceProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  cleanup()
  window.localStorage.clear()
  media.wide = false
  mindMapFixture.read = false
  mindMapFixture.create = false
  conversationFixture.sessions = sessionFixture()
  conversationFixture.flags.canExecute = true
  conversationFixture.flags.noActiveSession = false
  conversationFixture.flags.canPinSingleSource = false
  conversationFixture.flags.sendError = null
  conversationFixture.flags.purposeInferenceAvailable = false
  conversationFixture.flags.workPurpose = null
  conversationFixture.flags.sessionWired = false
  conversationFixture.flags.activeRef = null
  conversationFixture.flags.turns = []
  conversationFixture.lastOptions = null
  conversationFixture.sessionMeta = null
  d1eFixture.ready = false
  sourceMediaFixture.calls.length = 0
  sourceMediaFixture.result.detailStatus = 'ready'
  sourceMediaFixture.result.versionState = { kind: 'match' }
  sourceMediaFixture.result.sourceType = 'pdf'
  sourceMediaFixture.result.pageImage = { status: 'idle', url: null, failure: null }
  readerFocusFixture.props = null
  editorFocusFixture.props = null
  notesWorkspaceFixture.providerProps = null
  noteWorkspaceProviderFixture.props = null
  notesWorkspaceFixture.value = makeNotesWorkspaceValue()
  chatPanelFixture.scrollToMessage = null
  chatPanelFixture.props = null
  conversationFixture.flags.setWorkPurpose.mockClear()
  conversationFixture.send.mockClear()
  conversationFixture.openSession.mockClear()
  conversationFixture.newSession.mockClear()
  conversationFixture.pinSingleSource.mockClear()
  conversationFixture.pinSingleSource.mockReturnValue(true)
  conversationFixture.editor.setDraftText.mockClear()
  overviewFixture.capability = false
  overviewFixture.data = null
  searchHistoryFixture.capability = false
  searchHistoryFixture.capabilityCalls.length = 0
  ingest.mockClear()
})

afterEach(() => {
  cleanup()
})

describe('目标壳布局与地标（§3）', () => {
  it('渲染顶栏/左资料栏/中央对话与 skip link', () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-topbar')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-sources-aside')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-main')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-conversation')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'research.target.a11y.skipToComposer' })).toHaveAttribute(
      'href',
      '#rdlens-target-composer',
    )
    // 右栏默认收起
    expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull()
  })

  it('R14：skip link 可被键盘定位并激活后把焦点交给 composer', () => {
    renderShell()
    const skip = screen.getByTestId('rdlens-target-skip-link')
    expect(skip).toHaveClass('skip-to-content')
    skip.focus()
    expect(document.activeElement).toBe(skip)
    fireEvent.click(skip)
    expect(document.activeElement).toBe(screen.getByTestId('rdlens-target-composer'))
  })

  it('A11Y-02：purpose 浮层 Escape 只关闭浮层并把焦点还给 purpose trigger', async () => {
    conversationFixture.flags.purposeInferenceAvailable = true
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-topbar-history-trigger'))
    await waitFor(() => expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument())
    const toggle = screen.getByTestId('rdlens-target-purpose-toggle')
    toggle.focus()
    fireEvent.click(toggle)
    expect(screen.getByTestId('rdlens-target-purpose-options')).toBeInTheDocument()
    // 真实浏览器以 document 为 React 根，同一节点上的右栏 Esc 监听会在
    // stopPropagation 后仍被触发；把事件派发到 document，覆盖该路径。
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('rdlens-target-purpose-options')).toBeNull()
    expect(document.activeElement).toBe(toggle)
    // Escape 归浮层：底层右栏不被顺带关闭，焦点也不被抢回 history trigger。
    expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument()
  })

  it('1024–1279 + 右栏打开：左栏临时收起但不卸载；关闭后恢复且状态保留', async () => {
    media.wide = false
    renderShell()
    expect(screen.getByTestId('rdlens-target-shell')).toHaveAttribute('data-breakpoint', 'compact')

    const search = screen.getByTestId('rdlens-target-sources-search')
    fireEvent.change(search, { target: { value: 'doc_ready' } })
    expect(search).toHaveValue('doc_ready')

    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    await waitFor(() => expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument())
    expect(screen.getByTestId('rdlens-target-shell')).toHaveAttribute('data-left-pane-collapsed', 'true')
    // 保持挂载（display:none），搜索状态不丢
    expect(screen.getByTestId('rdlens-target-sources-aside')).toHaveClass('hidden')
    expect(screen.getByTestId('rdlens-target-sources-search')).toHaveValue('doc_ready')

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    expect(screen.getByTestId('rdlens-target-sources-aside')).toHaveClass('flex')
    expect(screen.getByTestId('rdlens-target-sources-search')).toHaveValue('doc_ready')
  })

  it('#1234（R-14）：标题区/概览行/消息区同处滚动容器，composer 固定在容器外，消息区有最小高度', async () => {
    media.wide = false
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    await waitFor(() => expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument())
    // 整列只保留消息面内的唯一纵向滚动（#1718 紧凑布局：旧独立标题区/外层滚动已移除）。
    const scroll = screen.getByTestId('chat-messages')
    expect(scroll).toContainElement(screen.getByTestId('rdlens-target-overview-slot'))
    expect(scroll).toContainElement(screen.getByTestId('chat-messages-list'))
    expect(screen.getByTestId('rdlens-target-message-area-padded')).toContainElement(
      screen.getByTestId('rdlens-target-message-area'),
    )
    // 消息区最小高度（#1234：1024+右栏时不被压成窄条）
    expect(screen.getByTestId('rdlens-target-message-area-padded')).toHaveStyle({
      minHeight: '160px',
    })
    // composer 固定在中央列底部：在滚动容器之外
    expect(scroll.contains(screen.getByTestId('rdlens-target-composer'))).toBe(false)
    expect(screen.queryByTestId('rdlens-target-conversation-scroll')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-conversation-header')).toBeNull()
    // #1718 R21/R22：紧凑模式与滚动契约回调经真实面板接口透传。
    expect(chatPanelFixture.props).toMatchObject({
      targetCompact: true,
      hideComposer: true,
      suppressColdStartLookup: true,
      viewGeneration: 3,
    })
    expect(typeof chatPanelFixture.props?.onRegisterPositionFlush).toBe('function')
    expect(typeof chatPanelFixture.props?.onConsumeFollowTailNotice).toBe('function')
    expect(typeof chatPanelFixture.props?.onUserScrollTakeover).toBe('function')
  })

  it('≥1280 + 右栏打开：三栏并排，左栏不收起', async () => {
    media.wide = true
    renderShell()
    expect(screen.getByTestId('rdlens-target-shell')).toHaveAttribute('data-breakpoint', 'wide')
    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    await waitFor(() => expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument())
    expect(screen.getByTestId('rdlens-target-shell')).not.toHaveAttribute('data-left-pane-collapsed')
    expect(screen.getByTestId('rdlens-target-sources-aside')).toHaveClass('flex')
  })
})

describe('UI-02 顶栏（§5.2 / D-UI-01）', () => {
  it('宿主项目名显示为唯一项目身份：1 行省略 + 完整 aria-label', () => {
    renderShell('Project Alpha')
    const name = screen.getByTestId('rdlens-target-project-name')
    expect(name).toHaveTextContent('Project Alpha')
    expect(name).toHaveAttribute('title', 'Project Alpha')
    expect(name).toHaveAttribute('aria-label', 'research.target.topbar.projectLabel')
    expect(name).toHaveAttribute('data-project-source', 'host')
  })

  it('宿主未提供项目名：回退通用 Research，不伪造项目身份', () => {
    renderShell(null)
    const name = screen.getByTestId('rdlens-target-project-name')
    expect(name).toHaveTextContent('research.target.topbar.projectFallback')
    expect(name).toHaveAttribute('data-project-source', 'fallback')
  })

  it('任务入口显示未完成计数并打开任务历史；成果入口打开成果目录', async () => {
    renderShell()
    const tasks = screen.getByTestId('rdlens-target-tasks-trigger')
    // 未完成计数：queued/running/cancelling（completed 不计）
    expect(screen.getByTestId('rdlens-target-tasks-badge')).toHaveTextContent('1')
    expect(tasks).toHaveAttribute('aria-expanded', 'false')
    // A11Y-03：面板未渲染时不输出 aria-controls（不悬空）
    expect(tasks).not.toHaveAttribute('aria-controls')

    fireEvent.click(tasks)
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute('data-pane-kind', 'tasks'),
    )
    expect(screen.getByTestId('rdlens-target-tasks-trigger')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('rdlens-target-tasks-trigger')).toHaveAttribute(
      'aria-controls',
      'rdlens-target-right-pane',
    )
    expect(screen.getAllByTestId('rdlens-target-task-item')).toHaveLength(2)

    fireEvent.click(screen.getByTestId('rdlens-target-outcomes-trigger'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute('data-pane-kind', 'outcomes'),
    )
    // W3 #1191：成果目录接入 d2-v1 W3 目录（旧只读列表/文案删除）。
    expect(screen.getByTestId('rdlens-target-outcomes-panel')).toBeInTheDocument()
    expect(screen.getByTestId('note-catalog-row-note_w3')).toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-target-outcome-item')).toBeNull()
    expect(screen.queryByText('research.target.rightPane.outcomesReadOnly')).toBeNull()
  })

  it('P11 交接卡：已兑换 Job 的入口把任务右栏打开（job 仍由卡内展示）', async () => {
    // TargetShell.test 用面板替身（面板/卡片行为见 noteContext 专项测试）；
    // 本用例只锚定 TargetConversation → shell 的 Job 入口接线。
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-note-context-open-job'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'tasks',
      ),
    )
  })
})

describe('#1429 搜索历史只读入口（顶栏）', () => {
  it('capability=false：不渲染入口（fail-closed）', () => {
    renderShell()
    expect(screen.queryByTestId('rdlens-target-search-history')).toBeNull()
  })

  it('capability=true：入口可访问名/标题为既有文案 key，且按 projectId 查询能力位', async () => {
    searchHistoryFixture.capability = true
    renderShell()
    const entry = screen.getByTestId('rdlens-target-search-history')
    expect(entry).toHaveAttribute('aria-label', 'research.searchHistory.title')
    expect(entry).toHaveAttribute('title', 'research.searchHistory.title')
    // L-2：声明打开的是 dialog；展开态真实反映弹层开合（不伪造）。
    expect(entry).toHaveAttribute('aria-haspopup', 'dialog')
    expect(entry).toHaveAttribute('aria-expanded', 'false')
    // L-3：能力位必须按当前项目查询（非空串/非全局）。
    expect(searchHistoryFixture.capabilityCalls.length).toBeGreaterThan(0)
    expect(searchHistoryFixture.capabilityCalls.every((id) => id === 'proj_1')).toBe(true)
    fireEvent.click(entry)
    expect(await screen.findByTestId('search-history-dialog')).toBeInTheDocument()
    expect(await screen.findByTestId('search-history-row-gen_1')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-search-history')).toHaveAttribute(
        'aria-expanded',
        'true',
      ),
    )
  })

  it('对话列表 loading：历史入口仍可打开（不依赖会话列表）', async () => {
    searchHistoryFixture.capability = true
    conversationFixture.sessions = sessionFixture({ loading: true })
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-search-history'))
    expect(await screen.findByTestId('search-history-dialog')).toBeInTheDocument()
  })

  it('对话列表 error：历史入口仍可打开（不依赖会话列表）', async () => {
    searchHistoryFixture.capability = true
    conversationFixture.sessions = {
      ...sessionFixture(),
      error: 'unavailable',
    }
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-search-history'))
    expect(await screen.findByTestId('search-history-dialog')).toBeInTheDocument()
  })

  it('sources=[] 时历史仍可读（不因资料为空阻断）', async () => {
    searchHistoryFixture.capability = true
    const originalSources = fixtureRows.sources
    fixtureRows.sources = []
    try {
      renderShell()
      fireEvent.click(screen.getByTestId('rdlens-target-search-history'))
      expect(await screen.findByTestId('search-history-list')).toBeInTheDocument()
      expect(screen.getByTestId('search-history-row-gen_1')).toBeInTheDocument()
    } finally {
      fixtureRows.sources = originalSources
    }
  })

  it('引用跳转调用时序固定：先关 Dialog，再执行跳转（L-4 mock 记录顺序）', () => {
    const order: string[] = []
    const closeHistory = vi.fn(() => {
      order.push('close-dialog')
    })
    const jump = vi.fn(() => {
      order.push('jump')
    })
    closeHistoryThenJump(closeHistory, jump, 'src_ready', 2)
    expect(order).toEqual(['close-dialog', 'jump'])
    expect(closeHistory.mock.invocationCallOrder[0]).toBeLessThan(
      jump.mock.invocationCallOrder[0],
    )
    expect(jump).toHaveBeenCalledWith('src_ready', 2)
  })

  it('引用跳转先关 Dialog，再复用右栏资料预览链路并透传 page_idx=2', async () => {
    searchHistoryFixture.capability = true
    d1eFixture.ready = true
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-search-history'))
    fireEvent.click(await screen.findByTestId('search-history-row-gen_1'))
    fireEvent.click(await screen.findByTestId('search-record-citation-jump-0'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'source',
      ),
    )
    expect(screen.queryByTestId('search-history-dialog')).toBeNull()
    expect(screen.getByTestId('rdlens-target-source-preview-name')).toHaveTextContent('doc_ready')
    // page_idx=2 不是仅打开右栏：作为资料预览的初始页提示，再进 reader 时
    // 成为 `initialPageIdx` 并落到 reader 的当前页（等价于 spy openSourcePreview）。
    fireEvent.click(screen.getByTestId('rdlens-target-source-open-original'))
    await screen.findByTestId('rdlens-target-reader')
    expect(readerFocusFixture.props?.request).toMatchObject({
      origin: 'source',
      sourceId: 'src_ready',
      initialPageIdx: 2,
    })
    await waitFor(() => expect(screen.getByTestId('fake-reader-page-idx')).toHaveTextContent('2'))
  })
})

describe('UI-12 右栏焦点与 Esc（§5.6 / A11Y-02）', () => {
  it('打开时焦点进入面板关闭按钮；Esc 关闭后焦点回到触发控件', async () => {
    renderShell()
    const trigger = screen.getByTestId('rdlens-target-tasks-trigger')
    trigger.focus()
    fireEvent.click(trigger)
    const close = await screen.findByTestId('rdlens-target-right-pane-close')
    await waitFor(() => expect(document.activeElement).toBe(close))

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    // F7：关闭后焦点回到触发控件（close 通过 effect 在恢复左栏可见后执行）
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('关闭按钮同样把焦点还给触发控件', async () => {
    renderShell()
    const trigger = screen.getByTestId('rdlens-target-outcomes-trigger')
    fireEvent.click(trigger)
    const close = await screen.findByTestId('rdlens-target-right-pane-close')
    fireEvent.click(close)
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('同一时刻只承担一项辅助内容：打开另一项即替换', async () => {
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    await waitFor(() => expect(screen.getByTestId('rdlens-target-tasks-panel')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('rdlens-target-outcomes-trigger'))
    await waitFor(() => expect(screen.getByTestId('rdlens-target-outcomes-panel')).toBeInTheDocument())
    expect(screen.queryByTestId('rdlens-target-tasks-panel')).toBeNull()
  })
})

describe('UI-07 对话标题区与历史入口（§5.4 / UI-16）', () => {
  it('历史打开右栏对话历史；点击会话/新对话调用既有 session 能力', async () => {
    renderShell()
    const history = screen.getByTestId('rdlens-target-topbar-history-trigger')
    expect(history).not.toBeDisabled()
    fireEvent.click(history)
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute('data-pane-kind', 'conversations'),
    )
    const items = screen.getAllByTestId('rdlens-target-conversation-item')
    expect(items).toHaveLength(2)
    // 未命名会话渲染占位（真实 i18n 下为 research.session.unnamed 译文）
    expect(items[1]).toHaveTextContent('Untitled conversation')
    fireEvent.click(items[0])
    expect(conversationFixture.openSession).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('rdlens-target-topbar-new-conversation'))
    expect(conversationFixture.newSession).toHaveBeenCalledTimes(1)
  })

  it('会话能力缺失时历史/新对话为明确不可用（disabled + 原因），不造假控件', () => {
    conversationFixture.sessions = null
    renderShell()
    expect(screen.getByTestId('rdlens-target-topbar-history-trigger')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-topbar-new-conversation')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-topbar-history-reason')).toHaveTextContent(
      'research.target.rightPane.conversationsUnavailable',
    )
  })
})

describe('引用点击 → 右栏引用预览（W1 最小可用）', () => {
  it('citation 点击打开引用预览并显示来源/定位/摘录', async () => {
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-citation'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute('data-pane-kind', 'citation'),
    )
    expect(screen.getByTestId('rdlens-target-citation-source')).toHaveTextContent('doc_ready')
    expect(screen.getByTestId('rdlens-target-citation-locator')).toHaveTextContent(
      'research.target.rightPane.locatorPage',
    )
    expect(screen.getByTestId('rdlens-target-citation-excerpt')).toHaveTextContent('Evidence claim text')
    // W2 #1077：能力位未就绪（fail-closed）→ 独立禁用原因（不再是 W1 的
    // openOriginalUnavailable 通用文案）。
    expect(screen.getByTestId('rdlens-target-open-original')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-open-original-reason')).toHaveTextContent(
      'research.target.reader.capabilityUnavailable',
    )
  })

  it('只问此来源：调用既有 single-pin 能力并关闭右栏', async () => {
    conversationFixture.flags.canPinSingleSource = true
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-citation'))
    const ask = await screen.findByTestId('rdlens-target-ask-this-source')
    fireEvent.click(ask)
    expect(conversationFixture.pinSingleSource).toHaveBeenCalledWith('src_ready')
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
  })
})

describe('composer（UI-10，§5.5）', () => {
  it('空输入不可提交；输入后 Ctrl/Cmd+Enter 提交，Enter 仅换行', async () => {
    renderShell()
    const textarea = screen.getByTestId('chat-input')
    const send = screen.getByTestId('chat-send')
    expect(send).toBeDisabled()

    fireEvent.change(textarea, { target: { value: 'What changed?' } })
    expect(send).not.toBeDisabled()

    // Enter 不提交（目标壳快捷键为 Ctrl/Cmd+Enter）
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(conversationFixture.send).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    expect(conversationFixture.send).toHaveBeenCalledWith('What changed?')
  })

  it('次级操作行：不再有独立证据搜索入口；比较资料可用，深入研究明确不可用', () => {
    renderShell()
    expect(screen.queryByTestId('rdlens-target-secondary-search')).toBeNull()
    expect(screen.getByTestId('rdlens-target-secondary-compare')).not.toBeDisabled()
    expect(screen.getByTestId('rdlens-target-secondary-deep-research')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-deep-research-reason')).toHaveTextContent(
      'research.target.secondary.deepResearchUnavailable',
    )
  })

  it('#1718 F3：工具栏合并用途/研究按钮/发送，状态行合并快捷键/空输入说明/深入研究原因', () => {
    renderShell()
    const toolbar = screen.getByTestId('research-draft-toolbar')
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-purpose'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-compare'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-mind-map'))
    expect(toolbar).toContainElement(screen.getByTestId('rdlens-target-secondary-deep-research'))
    expect(toolbar).toContainElement(screen.getByTestId('chat-send'))

    const statusRow = screen.getByTestId('research-draft-status-row')
    expect(statusRow).toContainElement(screen.getByTestId('rdlens-target-composer-shortcut-hint'))
    expect(statusRow).toContainElement(screen.getByTestId('rdlens-target-empty-disabled'))
    expect(statusRow).toContainElement(screen.getByTestId('rdlens-target-deep-research-reason'))
    expect(screen.getByTestId('rdlens-target-empty-disabled')).toHaveTextContent(
      'research.target.composer.emptyDisabled',
    )
    expect(screen.getByTestId('rdlens-target-composer-shortcut-hint')).toHaveTextContent(
      'research.target.composer.shortcutHint',
    )
    // 常态空输入不额外渲染独立 alert 行（空输入说明已并入状态行）。
    expect(screen.queryByTestId('research-draft-gate-hint')).toBeNull()
    // 深入研究原因与按钮关联，可见且为同一节点。
    const deepButton = screen.getByTestId('rdlens-target-secondary-deep-research')
    expect(deepButton).toHaveAttribute('aria-describedby', 'rdlens-target-deep-research-reason')
    expect(document.getElementById('rdlens-target-deep-research-reason')).toBe(
      screen.getByTestId('rdlens-target-deep-research-reason'),
    )
    // 思维导图禁用原因内联在按钮旁（同一工具栏行），不额外占一行辅助区。
    expect(toolbar).toContainElement(
      screen.getByTestId('rdlens-target-secondary-mind-map-blocked'),
    )
    expect(document.getElementById('rdlens-target-mind-map-reason')).toBe(
      screen.getByTestId('rdlens-target-secondary-mind-map-blocked'),
    )
    expect(screen.queryByTestId('research-draft-aux')).toBeNull()
    // 输入框 aria-describedby 同时关联快捷键与空输入说明。
    const describedBy = (
      screen.getByTestId('chat-input').getAttribute('aria-describedby') ?? ''
    ).split(' ')
    expect(describedBy).toContain('rdlens-target-composer-shortcut')
    expect(describedBy).toContain('rdlens-target-composer-empty-hint')
    // #1718 F3 高度契约：真实 TargetConversation 路径保持目标壳最小 52px（UI 规格 §3.4）
    // 与 block/outer py-0.5（紧凑减高；实际高度以浏览器测量为准）。
    const chatInput = screen.getByTestId('chat-input')
    expect(chatInput.style.minHeight).toBe('52px')
    expect(chatInput).toHaveClass('block')
    expect(screen.getByTestId('rdlens-target-composer')).toHaveClass('py-0.5')
  })

  it('T5：无任何资料时比较按钮禁用，并通过可访问描述说明原因', () => {
    const originalSources = fixtureRows.sources.splice(0)
    try {
      renderShell()
      const compare = screen.getByTestId('rdlens-target-secondary-compare')
      expect(compare).toBeDisabled()
      expect(compare).toHaveAttribute('title', 'research.target.secondary.compareUnavailable')
      expect(compare).toHaveAttribute('aria-describedby', 'rdlens-target-compare-reason')
      expect(document.getElementById('rdlens-target-compare-reason')).toHaveTextContent(
        'research.target.secondary.compareUnavailable',
      )
    } finally {
      fixtureRows.sources.push(...originalSources)
    }
  })

  it('#1017 capability true + all：target 壳按 C05 声明范围派发（不再被 legacy 空选阻断）', async () => {
    c05CompareFixture.compareReady = true
    jobsFixture.createCompareDeclaredScope.mockClear()
    jobsFixture.createCompare.mockClear()
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-compare'))
    const createButton = await screen.findByTestId('compare-create')
    await waitFor(() => expect(createButton).not.toBeDisabled())
    expect(screen.queryByTestId('compare-entire-project')).toBeNull()
    fireEvent.click(createButton)

    await waitFor(() => expect(jobsFixture.createCompareDeclaredScope).toHaveBeenCalledTimes(1))
    // 父层按 scope provider 快照装配：all → 空 source 集合，模型沿用 confirmed 快照
    expect(jobsFixture.createCompareDeclaredScope).toHaveBeenCalledWith(
      { mode: 'all', sourceIds: [] },
      'model_1',
      undefined,
    )
    expect(jobsFixture.createCompare).not.toHaveBeenCalled()
    c05CompareFixture.compareReady = false
  })

  it('#1017 capability false + all：target 壳保持 legacy 阻断（不发 C05）', async () => {
    c05CompareFixture.compareReady = false
    jobsFixture.createCompareDeclaredScope.mockClear()
    jobsFixture.createCompare.mockClear()
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-compare'))
    expect(await screen.findByTestId('compare-entire-project')).toBeInTheDocument()
    expect(screen.getByTestId('compare-create')).toBeDisabled()
    expect(jobsFixture.createCompareDeclaredScope).not.toHaveBeenCalled()
    expect(jobsFixture.createCompare).not.toHaveBeenCalled()
  })

  it('比较资料打开既有面板作为中央次级视图、对话保活并可返回对话', async () => {
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-compare'))
    await waitFor(() =>
      expect(screen.getByTestId('compare-entire-project')).toBeInTheDocument(),
    )
    // 对话保持挂载（隐藏不卸载）
    expect(screen.getByTestId('rdlens-target-conversation')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-back'))
    await waitFor(() =>
      expect(screen.queryByTestId('rdlens-target-secondary-panel')).toBeNull(),
    )
  })
})

describe('左资料栏（UI-04，§5.3）', () => {
  describe('资料全名提示', () => {
    // jsdom 不做布局。只通知实际观察该按钮的实例（含 Radix 定位层）。
    const observers = new Set<{ resize(target: Element): void }>()

    beforeEach(() => {
      vi.stubGlobal('ResizeObserver', class {
        private elements = new Set<Element>()
        constructor(private callback: ResizeObserverCallback) {}
        observe(element: Element) {
          this.elements.add(element)
          observers.add(this)
        }
        unobserve(element: Element) {
          this.elements.delete(element)
        }
        disconnect() {
          observers.delete(this)
        }
        resize(target: Element) {
          if (this.elements.has(target)) this.callback([{ target } as ResizeObserverEntry], this)
        }
      })
    })

    afterEach(() => {
      cleanup()
      observers.clear()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    })

    function setTitleWidth(button: HTMLElement, width: number) {
      Object.defineProperties(button, {
        scrollWidth: { value: 200, configurable: true },
        clientWidth: { value: width, configurable: true },
      })
    }

    function titleButton(width: number) {
      renderShell()
      const button = screen.getAllByTestId('rdlens-target-source-open')[0]
      setTitleWidth(button, width)
      return button
    }

    function expectClosed(button: HTMLElement) {
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(button).toHaveAttribute('data-state', 'closed')
      expect(button).not.toHaveAttribute('aria-describedby')
    }

    it('标题恰好放下时聚焦不显示提示', () => {
      const button = titleButton(200)
      act(() => button.focus())
      expectClosed(button)
    })

    it('截断时聚焦显示全名，Esc 关闭并保留焦点', () => {
      const button = titleButton(100)
      act(() => button.focus())
      expect(screen.getByRole('tooltip').textContent).toBe(button.textContent)
      fireEvent.keyDown(button, { key: 'Escape' })
      expectClosed(button)
      expect(button).toHaveFocus()
    })

    it('右栏预览打开时，首次 Esc 只关闭另一行的全名提示，再按 Esc 关闭预览', async () => {
      renderShell()
      const [first, second] = screen.getAllByTestId('rdlens-target-source-open')
      fireEvent.click(first)
      const preview = await screen.findByTestId('rdlens-target-source-preview-name')
      expect(preview).toHaveTextContent('doc_ready')

      setTitleWidth(second, 100)
      act(() => second.focus())
      expect(screen.getByRole('tooltip').textContent).toBe(second.textContent)
      fireEvent.keyDown(second, { key: 'Escape' })
      expectClosed(second)
      expect(preview).toBeInTheDocument()
      expect(second).toHaveFocus()

      fireEvent.keyDown(second, { key: 'Escape' })
      expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull()
      await waitFor(() => expect(first).toHaveFocus())
    })

    it.each([
      { width: 100, truncated: true },
      { width: 200, truncated: false },
    ])('仅悬停等待时，首次 Esc 只为截断标题保留预览 (width=$width)', async ({ width, truncated }) => {
      renderShell()
      const [first, second] = screen.getAllByTestId('rdlens-target-source-open')
      fireEvent.click(first)
      const preview = await screen.findByTestId('rdlens-target-source-preview-name')
      const search = screen.getByTestId('rdlens-target-sources-search')
      act(() => search.focus())
      setTitleWidth(second, width)
      vi.useFakeTimers()
      fireEvent.pointerOver(second, { relatedTarget: document.body, pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(150))
      expectClosed(second)
      fireEvent.keyDown(search, { key: 'Escape' })
      if (truncated) {
        expect(preview).toBeInTheDocument()
        expect(search).toHaveFocus()
        act(() => vi.advanceTimersByTime(300))
        expectClosed(second)
        fireEvent.keyDown(search, { key: 'Escape' })
      }
      expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull()
    })

    it('Esc 同时取消另一行尚未到期的悬停，重新进入才再次计时', () => {
      renderShell()
      const [first, second] = screen.getAllByTestId('rdlens-target-source-open')
      setTitleWidth(first, 100)
      setTitleWidth(second, 100)
      vi.useFakeTimers()
      act(() => first.focus())
      expect(screen.getByRole('tooltip').textContent).toBe(first.textContent)
      fireEvent.pointerOver(second, { relatedTarget: document.body, pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(150))
      fireEvent.keyDown(first, { key: 'Escape' })
      expectClosed(first)
      act(() => vi.advanceTimersByTime(300))
      expectClosed(second)
      expect(first).toHaveFocus()

      fireEvent.pointerOut(second, { relatedTarget: document.body })
      fireEvent.pointerOver(second, { relatedTarget: document.body, pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(299))
      expectClosed(second)
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByRole('tooltip').textContent).toBe(second.textContent)
    })

    it('聚焦第一行再悬停第二行只保留第二个提示，一次 Esc 全部关闭', () => {
      renderShell()
      const [first, second] = screen.getAllByTestId('rdlens-target-source-open')
      setTitleWidth(first, 100)
      setTitleWidth(second, 100)
      vi.useFakeTimers()
      act(() => first.focus())
      expect(screen.getByRole('tooltip').textContent).toBe(first.textContent)
      fireEvent.pointerOver(second, { relatedTarget: document.body, pointerType: 'mouse' })
      fireEvent.pointerMove(second, { pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(300))
      expect(screen.getByRole('tooltip').textContent).toBe(second.textContent)
      expect(first).not.toHaveAttribute('aria-describedby')
      expect(first).toHaveAttribute('data-state', 'closed')
      fireEvent.keyDown(first, { key: 'Escape' })
      expectClosed(first)
      expectClosed(second)
      expect(first).toHaveFocus()
    })

    it('标题更新后即使按钮等宽也会关闭已能放下的提示', () => {
      const row = fixtureRows.sources[0]
      try {
        const button = titleButton(100)
        act(() => button.focus())
        expect(screen.getByRole('tooltip')).toBeInTheDocument()
        Object.assign(row, { title: 'doc' })
        Object.defineProperty(button, 'scrollWidth', { value: 100 })
        fireEvent.change(screen.getByTestId('rdlens-target-sources-search'), {
          target: { value: 'doc' },
        })
        expect(button).toHaveTextContent('doc')
        expect(button).toHaveFocus()
        expectClosed(button)
      } finally {
        Reflect.deleteProperty(row, 'title')
      }
    })

    it('完整标题悬停后收窄侧栏，再次悬停仍需等待 300ms', () => {
      const button = titleButton(200)
      vi.useFakeTimers()
      fireEvent.pointerOver(button, { relatedTarget: document.body })
      fireEvent.pointerMove(button, { pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(300))
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(button).toHaveAttribute('data-state', 'closed')
      fireEvent.pointerOut(button, { relatedTarget: document.body })
      Object.defineProperty(button, 'clientWidth', { value: 100 })
      fireEvent.pointerOver(button, { relatedTarget: document.body })
      fireEvent.pointerMove(button, { pointerType: 'mouse' })
      act(() => vi.advanceTimersByTime(299))
      expect(screen.queryByRole('tooltip')).toBeNull()
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByRole('tooltip').textContent).toBe(button.textContent)
    })

    it('悬停中途离开取消计时，重新进入后从头等待', () => {
      const button = titleButton(100)
      vi.useFakeTimers()
      fireEvent.pointerOver(button, { relatedTarget: document.body })
      act(() => vi.advanceTimersByTime(150))
      fireEvent.pointerOut(button, { relatedTarget: document.body })
      act(() => vi.advanceTimersByTime(300))
      expectClosed(button)
      fireEvent.pointerOver(button, { relatedTarget: document.body })
      act(() => vi.advanceTimersByTime(299))
      expectClosed(button)
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByRole('tooltip').textContent).toBe(button.textContent)
    })

    it('保持焦点时加宽侧栏关闭提示，Esc 后收窄不会自行重开', () => {
      const button = titleButton(100)
      function resize(width: number) {
        Object.defineProperty(button, 'clientWidth', { value: width })
        act(() => [...observers].forEach((observer) => observer.resize(button)))
      }

      act(() => button.focus())
      expect(screen.getByRole('tooltip')).toBeInTheDocument()
      resize(200)
      expect(button).toHaveFocus()
      expectClosed(button)
      fireEvent.keyDown(button, { key: 'Escape' })
      resize(100)
      expectClosed(button)
      act(() => button.blur())
      act(() => button.focus())
      expect(screen.getByRole('tooltip')).toBeInTheDocument()
    })

    it('无 source_id 时仍能聚焦查看全名，点击不会打开预览', () => {
      const row = fixtureRows.sources[0]
      const originalId = row.source_id
      try {
        Object.assign(row, { source_id: null })
        const button = titleButton(100)
        expect(button).toHaveAttribute('aria-disabled', 'true')
        act(() => button.focus())
        expect(screen.getByRole('tooltip').textContent).toBe(button.textContent)
        fireEvent.click(button)
        expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull()
      } finally {
        row.source_id = originalId
      }
    })
  })

  it('搜索过滤资料；无匹配显示空态与清除搜索', () => {
    renderShell()
    const search = screen.getByTestId('rdlens-target-sources-search')
    fireEvent.change(search, { target: { value: 'doc_ready' } })
    expect(screen.getAllByTestId('rdlens-target-source-row')).toHaveLength(1)

    fireEvent.change(search, { target: { value: 'nothing-matches' } })
    expect(screen.getByTestId('rdlens-target-sources-search-empty')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('rdlens-target-sources-search-empty-clear'))
    expect(search).toHaveValue('')
    expect(screen.getAllByTestId('rdlens-target-source-row')).toHaveLength(4)
  })

  it('状态六值映射为文字（不只靠颜色），不可选状态复选框 disabled 且有原因', () => {
    renderShell()
    expect(screen.getAllByTestId('rdlens-target-source-status').length).toBeGreaterThan(0)
    const pendingCheckbox = screen.getByTestId('rdlens-target-source-select-src_pending')
    expect(pendingCheckbox).toBeDisabled()
    expect(pendingCheckbox).toHaveAttribute('title', 'research.target.sources.notSelectable')
    const failedCheckbox = screen.getByTestId('rdlens-target-source-select-src_failed')
    expect(failedCheckbox).toBeDisabled()
  })

  it('勾选资料切换到 selected 范围（唯一范围权威仍是既有 provider）', () => {
    renderShell()
    // 默认 all
    expect(screen.getByTestId('rdlens-target-scope-all')).toHaveAttribute('data-state', 'checked')
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    expect(screen.getByTestId('rdlens-target-scope-selected')).toHaveAttribute(
      'data-state',
      'checked',
    )
    // 底部范围摘要反映既有 scope 语义
    expect(screen.getByTestId('rdlens-target-scope-summary')).toHaveTextContent(
      'research.scopeSummary.sourceOne',
    )
  })

  it('selected 可清空到空：取消最后一份后范围仍为 selected（不回退 all）并显示阻断说明', () => {
    renderShell()
    // all → 勾选两份 → selected 2
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_stale'))
    expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('selected')
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('2')
    expect(screen.queryByTestId('rdlens-target-scope-blocked')).toBeNull()

    // 取消第一份（仍有 1 份）
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('1')
    expect(screen.queryByTestId('rdlens-target-scope-blocked')).toBeNull()

    // 有草稿时先确认可提交（对照组：非阻断态不被 composer 门禁挡）
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'Next question' } })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()

    // 取消最后一份：checkbox 必须可用（旧实现会禁用导致空 selected 不可达），
    // 且保留稳定可访问名（含资料名）。
    const lastCheckbox = screen.getByTestId('rdlens-target-source-select-src_stale')
    expect(lastCheckbox).not.toBeDisabled()
    expect(lastCheckbox).toHaveAccessibleName('research.target.sources.selectAria')
    fireEvent.click(lastCheckbox)
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')
    // BEH-01：selected 为空**不回退 all**（不静默扩大范围）
    expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('selected')
    // BEH-03：左栏阻断说明 + 下一步动作可见
    const blocked = screen.getByTestId('rdlens-target-scope-blocked')
    expect(blocked).toBeInTheDocument()
    expect(within(blocked).getByText('research.target.sources.scopeEmptySelected')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-scope-blocked-choose')).toBeInTheDocument()
    // composer 同源阻断：提交门禁关闭 + 原因可见（不是只显示文案）
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.target.composer.scopeBlocked',
    )

    // 明确动作才扩大到 all（用户主动，而非静默）
    fireEvent.click(screen.getByTestId('rdlens-target-scope-blocked-all'))
    expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('all')
    expect(screen.queryByTestId('rdlens-target-scope-blocked')).toBeNull()
  })

  it('打开资料预览（UI-17）显示版本/状态；能力位未就绪时「打开原文」禁用并显示独立原因', async () => {
    renderShell()
    fireEvent.click(screen.getAllByTestId('rdlens-target-source-open')[0])
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute('data-pane-kind', 'source'),
    )
    expect(screen.getByTestId('rdlens-target-source-preview-name')).toHaveTextContent('doc_ready')
    expect(screen.getByTestId('rdlens-target-source-open-original')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-source-open-original-reason')).toHaveTextContent(
      'research.target.reader.capabilityUnavailable',
    )
  })
})

describe('审查第 1 轮修复回归（F3/F4/F5/F7/F9/F10/F11/F15/F18/F19/F21）', () => {
  it('F4：空 selected 阻断比较（搜索入口已移除），并显示与 composer 同源的阻断原因', () => {
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_stale'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_stale'))
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')
    expect(screen.queryByTestId('rdlens-target-secondary-search')).toBeNull()
    expect(screen.getByTestId('rdlens-target-secondary-compare')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-secondary-blocked')).toHaveTextContent(
      'research.target.composer.scopeBlocked',
    )
  })

  it('F4：次级视图已打开后 range 变空 → 不渲染比较面板，fail-closed 显示阻断', async () => {
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-compare'))
    await waitFor(() =>
      expect(screen.getByTestId('compare-entire-project')).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-secondary-scope-blocked')).toBeInTheDocument(),
    )
    expect(screen.queryByTestId('rdlens-target-secondary-panel')).toBeNull()
  })

  it('F5：无可用模型 → composer 提交禁用且原因可见（不是可点后静默失败）', () => {
    conversationFixture.flags.canExecute = false
    renderShell()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'Hello' } })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.globalModel.selectModelHint',
    )
  })

  it('F3：runtime 可用但无活动会话 → 显示新建/选择会话说明并禁用发送', () => {
    conversationFixture.flags.noActiveSession = true
    renderShell()
    expect(screen.getByTestId('rdlens-target-no-session')).toBeInTheDocument()
    // #1718：无活动会话提示位于消息流首部（chat-messages > contentSlot），
    // 与消息面同一滚动区域。
    expect(screen.getByTestId('chat-messages')).toContainElement(
      screen.getByTestId('rdlens-target-no-session'),
    )
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'Hello' } })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.target.composer.noActiveSession',
    )
  })

  it('F1/F5：发送被阻断/失败的可视原因（sendError）', () => {
    conversationFixture.flags.sendError = 'research.target.composer.scopeChanged'
    renderShell()
    expect(screen.getByTestId('rdlens-target-send-error')).toHaveTextContent(
      'research.target.composer.scopeChanged',
    )
  })

  it('F7：引用预览关闭后焦点回到引用按钮（citation 触发元素被记录）', async () => {
    renderShell()
    const cite = screen.getByTestId('simulate-citation')
    cite.focus()
    fireEvent.click(cite)
    const close = await screen.findByTestId('rdlens-target-right-pane-close')
    fireEvent.click(close)
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(cite))
  })

  it('F7：compact 下资料预览关闭后焦点回到资料行按钮（左栏恢复可见后）', async () => {
    media.wide = false
    renderShell()
    const open = screen.getAllByTestId('rdlens-target-source-open')[0]
    fireEvent.click(open)
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'source',
      ),
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(open))
  })

  it('F9/F10：笔记区可选入同一 Scope；notes-only 摘要包含笔记（formatScopeLabel）', () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-notes-title')).toBeInTheDocument()
    expect(screen.getAllByTestId('rdlens-target-note-row')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('rdlens-target-note-select-note_1'))
    expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('selected')
    expect(screen.getByTestId('scope-probe-note-count')).toHaveTextContent('1')
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')
    expect(screen.getByTestId('rdlens-target-scope-summary')).toHaveTextContent(
      'research.scopeSummary.noteOne',
    )
  })

  it('F10：笔记区空态（无笔记）有明确说明', () => {
    // 通过清空 notes fixture 验证空态（vi.mock 工厂读取同一 hoisted 对象）
    const hoisted = fixtureRows as { notes: unknown[] }
    const original = hoisted.notes
    hoisted.notes = []
    renderShell()
    expect(screen.getByTestId('rdlens-target-notes-empty')).toBeInTheDocument()
    hoisted.notes = original
  })

  it('F11：>1 页会话历史显示「加载更多」并调用 loadMore', async () => {
    const loadMore = vi.fn()
    conversationFixture.sessions = {
      ...sessionFixture({ hasMore: true }),
      loadMore,
    }
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-topbar-history-trigger'))
    const button = await screen.findByTestId('rdlens-target-conversation-load-more')
    fireEvent.click(button)
    expect(loadMore).toHaveBeenCalledTimes(1)
  })

  it('F15：历史加载中显示 loading 原因；新对话不可用原因常显（aria-describedby 不悬空）', () => {
    conversationFixture.sessions = sessionFixture({ loading: true })
    renderShell()
    const history = screen.getByTestId('rdlens-target-topbar-history-trigger')
    expect(history).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-topbar-history-reason')).toHaveTextContent(
      'research.target.conversation.loading',
    )
    expect(history).toHaveAttribute('aria-describedby', 'rdlens-target-topbar-history-reason')
    const create = screen.getByTestId('rdlens-target-topbar-new-conversation')
    expect(create).toBeDisabled()
    expect(create).toHaveAttribute('aria-describedby', 'rdlens-target-topbar-new-reason')
    expect(screen.getByTestId('rdlens-target-topbar-new-reason')).toBeInTheDocument()
  })

  it('F18：资料/笔记 checkbox 有 24×24 点击区包装（A11Y-04）', () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-source-select-src_ready').parentElement).toHaveClass(
      'h-6',
      'w-6',
    )
    expect(screen.getByTestId('rdlens-target-note-select-note_1').parentElement).toHaveClass(
      'h-6',
      'w-6',
    )
  })

  it('F19：1440 视口 + 右栏打开 → 中央列宽按真实视口推导（>=720）', async () => {
    const originalWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    media.wide = true
    try {
      renderShell()
      fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
      await waitFor(() =>
        expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument(),
      )
      // 1440 − 282 − 355 = 803
      expect(screen.getByTestId('rdlens-target-shell')).toHaveAttribute('data-center-width', '803')
      // 关闭右栏 → 焦点回到触发控件（1440/wide 焦点返回也覆盖）
      const trigger = screen.getByTestId('rdlens-target-tasks-trigger')
      fireEvent.click(trigger)
      await waitFor(() =>
        expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument(),
      )
      fireEvent.click(screen.getByTestId('rdlens-target-right-pane-close'))
      await waitFor(() => expect(document.activeElement).toBe(trigger))
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
    }
  })

  it('F21：任务计数徽标不小于 11px 可见文字', () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-tasks-badge').className).toContain('text-[11px]')
  })
})

describe('审查第 1 轮 LOW 修复（F8/F17/F22）', () => {
  it('F8：对话历史时间按 locale 格式化（zh-CN 下不是 ISO 裸串）', async () => {
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-topbar-history-trigger'))
    await waitFor(() =>
      expect(screen.getAllByTestId('rdlens-target-conversation-item').length).toBeGreaterThan(0),
    )
    const item = screen.getAllByTestId('rdlens-target-conversation-item')[0]
    expect(item.textContent ?? '').toContain('2026')
    expect(item.textContent ?? '').not.toContain('2026-11-02T00:00:00Z')
  })

  it('F17：空 selected 的「选择资料」聚焦第一个未 disabled 的复选（跳过 pending/failed）', () => {
    const hoisted = fixtureRows as { sources: unknown[] }
    const original = hoisted.sources
    // 首行不可选（pending），第二行可选：聚焦必须落到第二行
    hoisted.sources = [original[2], original[0], original[1], original[3]]
    try {
      renderShell()
      fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
      fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
      expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')
      fireEvent.click(screen.getByTestId('rdlens-target-scope-blocked-choose'))
      expect(document.activeElement).toBe(
        screen.getByTestId('rdlens-target-source-select-src_ready'),
      )
    } finally {
      hoisted.sources = original
    }
  })
})

describe('审查 B 附条件修复（I18N/数量/说明/搜索档位/内边距）', () => {
  it('UI-04：资料列表显示数量，过滤时显示 visible/total', () => {
    renderShell()
    const count = screen.getByTestId('rdlens-target-sources-count')
    expect(count).toHaveAttribute('data-total', '4')
    expect(count).toHaveAttribute('data-visible', '4')
    expect(count).toHaveTextContent('research.target.sources.count')
    fireEvent.change(screen.getByTestId('rdlens-target-sources-search'), {
      target: { value: 'doc_ready' },
    })
    expect(count).toHaveAttribute('data-visible', '1')
    expect(count).toHaveAttribute('data-total', '4')
    expect(count).toHaveTextContent('research.target.sources.countFiltered')
  })

  it('UI-07：会话上下文由统一顶栏承担，旧标题区/说明已移除', () => {
    conversationFixture.sessionMeta = { title: '会话标题', recordVisibility: 'visible' }
    renderShell()
    const topbar = screen.getByTestId('rdlens-target-topbar')
    expect(within(topbar).getByTestId('rdlens-target-topbar-conversation-title')).toHaveTextContent(
      '会话标题',
    )
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-trigger')).toHaveTextContent(
      'research.target.topbar.conversationHistory',
    )
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-conversation')).toHaveTextContent(
      'research.target.topbar.newConversation',
    )
    // 旧对话标题区/说明不再渲染（与目标壳单一滚动/紧凑结构一致）。
    expect(screen.queryByTestId('rdlens-target-conversation-header')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-conversation-description')).toBeNull()
  })

  it('笔记区入口（选用笔记继续讨论）常显标题/提示 + 空态', () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-notes-title')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-notes-entry-hint')).toBeInTheDocument()
  })

  it('F10：资料栏/右栏滚动容器留 ≥6px 焦点环空间', async () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-sources-list').className).toContain('py-[6px]')
    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    const body = await screen.findByTestId('rdlens-target-right-pane-body')
    expect(body.className).toContain('p-[6px]')
  })
})

describe('第 2 轮重审修复（N3 notes-only / N4 正文对齐）', () => {
  it('N3：notes-only 项目（sources 为空、notes 非空）仍渲染笔记区并可选择', () => {
    const hoisted = fixtureRows as { sources: unknown[] }
    const original = hoisted.sources
    hoisted.sources = []
    try {
      renderShell()
      expect(screen.getByTestId('rdlens-target-notes-title')).toBeInTheDocument()
      const checkbox = screen.getByTestId('rdlens-target-note-select-note_1')
      fireEvent.click(checkbox)
      expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('selected')
      expect(screen.getByTestId('scope-probe-note-count')).toHaveTextContent('1')
      expect(screen.getByTestId('rdlens-target-scope-summary')).toHaveTextContent(
        'research.scopeSummary.noteOne',
      )
    } finally {
      hoisted.sources = original
    }
  })

  it('N4：正文列与 header/composer 使用同一 clamp padding + 850 内宽', () => {
    renderShell()
    const padded = screen.getByTestId('rdlens-target-message-area-padded')
    expect(padded.getAttribute('style') ?? '').toContain('clamp(28px, 5vw, 84px)')
    const inner = screen.getByTestId('rdlens-target-message-area')
    expect(inner.getAttribute('style') ?? '').toContain('850px')
    // composer 内宽容器同样是 850（左缘与正文一致，旧独立 header 已移除）
    const composer = screen.getByTestId('rdlens-target-composer')
    const innerComposer = composer.parentElement as HTMLElement | null
    expect(innerComposer?.getAttribute('style') ?? '').toContain('850px')
    expect(screen.queryByTestId('rdlens-target-conversation-header')).toBeNull()
  })
})

describe('真实 harness 发送缺陷回归（冷启动查回阻断发送）', () => {
  it('目标壳把 suppressColdStartLookup 传给消息面（外部 composer 草稿不查回）', () => {
    renderShell()
    expect(screen.getByTestId('chat-panel')).toHaveAttribute(
      'data-suppress-cold-start',
      'true',
    )
  })
})

// W1 #1106 PR-B（UI-11 / D5 / D6）：composer「本次用途」与空 selected 放行。
describe('#1106 本次用途（UI-11）', () => {
  it('能力可用：摘要+展开三选，选择回传显式 purpose', () => {
    conversationFixture.flags.purposeInferenceAvailable = true
    renderShell()
    const container = screen.getByTestId('rdlens-target-purpose')
    expect(container).toHaveAttribute('data-purpose-inference', 'true')
    expect(container).toHaveAttribute('data-purpose', 'auto')
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-toggle'))
    for (const id of ['auto', 'document_qa', 'exploration', 'writing']) {
      expect(screen.getByTestId(`rdlens-target-purpose-option-${id}`)).toBeInTheDocument()
    }
    // 写作诚实标注 W3（不主张写作产物）
    expect(screen.getByTestId('rdlens-target-purpose-writing-hint')).toHaveTextContent(
      'research.target.composer.purpose.writingHint',
    )
    fireEvent.click(screen.getByTestId('rdlens-target-purpose-option-exploration'))
    expect(conversationFixture.flags.setWorkPurpose).toHaveBeenCalledWith('exploration')
  })

  it('能力关闭：显示「默认（资料问答）」静态摘要，不显示假控件/空 selected 纠正动作', () => {
    renderShell()
    expect(screen.getByTestId('rdlens-target-purpose')).toHaveAttribute(
      'data-purpose-inference',
      'false',
    )
    expect(screen.getByTestId('rdlens-target-purpose-default')).toHaveTextContent(
      'research.target.composer.purpose.defaultSummary',
    )
    expect(screen.queryByTestId('rdlens-target-purpose-toggle')).toBeNull()
    // 空 selected：仅原有两个动作，不渲染 exploration/writing
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    expect(screen.queryByTestId('rdlens-target-scope-blocked-exploration')).toBeNull()
  })

  it('D5：空 selected + 自动判断 + inference on → 可发送（交服务端推断），并提供改为探索讨论动作', () => {
    conversationFixture.flags.purposeInferenceAvailable = true
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')
    // 空 selected 的说明仍可见（BEH-03），但 composer 不再被本地阻断。
    expect(screen.getByTestId('rdlens-target-scope-blocked')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '我们讨论一个假设' } })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()
    expect(screen.queryByTestId('research-draft-gate-hint')).toBeNull()
    // 「改为探索讨论」显式动作（不静默换目的）：设置为显式 exploration。
    fireEvent.click(screen.getByTestId('rdlens-target-scope-blocked-exploration'))
    expect(conversationFixture.flags.setWorkPurpose).toHaveBeenCalledWith('exploration')
  })

  it('D5：空 selected + inference off → 保持现行本地阻断（不静默放行）', () => {
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '问题' } })
    expect(screen.getByTestId('chat-send')).toBeDisabled()
    expect(screen.getByTestId('research-draft-gate-hint')).toHaveTextContent(
      'research.target.composer.scopeBlocked',
    )
  })

  it('显式 exploration 作用下一请求：摘要与空 selected 放行同步（D5/D7）', () => {
    conversationFixture.flags.purposeInferenceAvailable = true
    conversationFixture.flags.workPurpose = 'exploration'
    renderShell()
    expect(screen.getByTestId('rdlens-target-purpose')).toHaveAttribute(
      'data-purpose',
      'exploration',
    )
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.click(screen.getByTestId('rdlens-target-source-select-src_ready'))
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '讨论' } })
    expect(screen.getByTestId('chat-send')).not.toBeDisabled()
  })
})

// #1125（owner 2026-11-09「选A」，defect 修复）：#1016 主题概览此前只在
// legacy 壳挂载，默认目标壳（/research 非 legacy）无入口 → UI 规格 v1
// BEH-12/§5.4/D-UI-04=A 在默认路径不可达。以下断言目标壳真实接线：
// 入口位于中央对话起始位置；Dialog 复用既有语义；引用跳转先关闭 Dialog
// 再打开右栏来源预览（HIGH-1：跳转对用户真实可见）；继续讨论写当前会话
// 草稿并关闭 Dialog，无活动会话时 fail-closed 隐藏（MEDIUM-1）；次级视图
// 不渲染入口（LOW-1）。
describe('#1125：主题概览入口接入默认目标壳（中央对话起始位置）', () => {
  it('能力位 true：入口在对话起始；引用跳转关闭 Dialog 后右栏来源预览可见（HIGH-1）', async () => {
    overviewFixture.capability = true
    overviewFixture.data = readyOverviewFixture()
    renderShell()

    const conversation = screen.getByTestId('rdlens-target-conversation')
    const slot = screen.getByTestId('rdlens-target-overview-slot')
    const entry = screen.getByTestId('topic-overview-entry')
    const messageArea = screen.getByTestId('rdlens-target-message-area')
    const chatMessages = screen.getByTestId('chat-messages')
    // 起始位置：概览入口作为消息流首项挂在 chat-messages 内（不覆盖/不拦截消息面）。
    expect(conversation).toContainElement(slot)
    expect(slot).toContainElement(entry)
    expect(messageArea).toContainElement(chatMessages)
    expect(chatMessages.firstElementChild).toBe(slot)
    expect(
      slot.compareDocumentPosition(screen.getByTestId('chat-messages-list')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    // 旧外层滚动/标题区已移除（单一滚动容器 + 统一顶栏）。
    expect(screen.queryByTestId('rdlens-target-conversation-scroll')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-conversation-header')).toBeNull()

    // 已有概览 ⇒ 入口按钮为「查看」；点击打开既有 Dialog（四段正文）。
    fireEvent.click(screen.getByTestId('topic-overview-entry-open'))
    expect(await screen.findByTestId('topic-overview-dialog')).toBeInTheDocument()
    expect(await screen.findByTestId('topic-overview-sections')).toBeInTheDocument()

    // HIGH-1（round-1 审查）：概览 Dialog 是 Radix modal（overlay z-50），
    // 目标壳右栏无 z-index；不关 Dialog 则右栏来源预览被遮住、用户不可见。
    // 断言 Dialog 消失 + 右栏 source 预览真实打开（用户可见/可交互）。
    fireEvent.click(await screen.findByTestId('topic-overview-citation-jump-0'))
    await waitFor(() => expect(screen.queryByTestId('topic-overview-dialog')).toBeNull())
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'source',
      ),
    )
    expect(screen.getByTestId('rdlens-target-source-preview-name')).toHaveTextContent('doc_ready')
  })

  it('MEDIUM-1：有活动会话时「继续讨论」写草稿并关闭 Dialog（草稿用户可见）', async () => {
    overviewFixture.capability = true
    overviewFixture.data = readyOverviewFixture()
    // 真实语义：有活动会话才传 editor（shell 侧 fail-closed）。
    conversationFixture.flags.sessionWired = true
    renderShell()

    fireEvent.click(screen.getByTestId('topic-overview-entry-open'))
    expect(await screen.findByTestId('topic-overview-sections')).toBeInTheDocument()
    fireEvent.click(await screen.findByTestId('topic-overview-discuss'))

    // 写目标壳当前会话既有草稿（shell 传入 conversation.editor）。
    expect(conversationFixture.editor.setDraftText).toHaveBeenCalledTimes(1)
    // 写入后 Dialog 关闭：composer 在中央列底部可见（不是静默/被遮挡）。
    await waitFor(() => expect(screen.queryByTestId('topic-overview-dialog')).toBeNull())
  })

  it('MEDIUM-1：无活动会话（sessionWired=false）⇒「继续讨论」fail-closed 隐藏', async () => {
    overviewFixture.capability = true
    overviewFixture.data = readyOverviewFixture()
    // 默认 sessionWired=false：与真实 useTargetConversation 无活动会话同源。
    renderShell()

    fireEvent.click(screen.getByTestId('topic-overview-entry-open'))
    expect(await screen.findByTestId('topic-overview-sections')).toBeInTheDocument()
    expect(screen.queryByTestId('topic-overview-discuss')).toBeNull()
    expect(conversationFixture.editor.setDraftText).not.toHaveBeenCalled()
  })

  it('LOW-1：比较次级视图不渲染概览入口（仅对话中心视图注入 slot），返回后恢复', async () => {
    overviewFixture.capability = true
    overviewFixture.data = readyOverviewFixture()
    renderShell()
    expect(screen.getByTestId('topic-overview-entry')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('rdlens-target-secondary-compare'))
    await waitFor(() =>
      expect(screen.getByTestId('compare-entire-project')).toBeInTheDocument(),
    )
    await waitFor(() => expect(chatPanelFixture.props?.surfaceActive).toBe(false))
    // 次级视图：对话列 hidden 且概览入口**未挂载**（不残留 hidden 入口）。
    expect(screen.queryByTestId('rdlens-target-overview-slot')).toBeNull()
    expect(screen.queryByTestId('topic-overview-entry')).toBeNull()

    fireEvent.click(screen.getByTestId('rdlens-target-secondary-back'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-secondary-panel')).toBeNull())
    expect(await screen.findByTestId('topic-overview-entry')).toBeInTheDocument()
    await waitFor(() => expect(chatPanelFixture.props?.surfaceActive).toBe(true))
  })

  it('能力位 false（默认）：目标壳零变化，无概览入口/Dialog', () => {
    renderShell()
    expect(screen.queryByTestId('topic-overview-entry')).toBeNull()
    expect(screen.queryByTestId('topic-overview-dialog')).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// W2 #1077：宽屏阅读器接线（DESIGN「reader-shell 接线契约」）。
// 真实 reader 形态/焦点陷阱由 reader-ui 测试覆盖；这里只验证 shell 的
// 入口启用与独立禁用原因、请求透传、返回原回答、选段 chip/发送、inert/焦点。
// ─────────────────────────────────────────────────────────────────────────────
const ACTIVE_GLOBAL_REF = {
  domain: 'research' as const,
  kind: 'global' as const,
  projectId: 'proj_1',
  sessionId: 'sess_1',
  sourceId: null,
}

async function openCitationReader(): Promise<void> {
  fireEvent.click(screen.getByTestId('simulate-citation'))
  const pane = await screen.findByTestId('rdlens-target-right-pane')
  expect(pane).toHaveAttribute('data-pane-kind', 'citation')
  fireEvent.click(screen.getByTestId('rdlens-target-open-original'))
  await screen.findByTestId('rdlens-target-reader')
}

describe('W2 #1077 阅读器入口（引用预览/资料预览「打开原文」）', () => {
  it('D1-E 能力未就绪：引用与资料入口均禁用，原因=capabilityUnavailable（fail-closed）', async () => {
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-citation'))
    await screen.findByTestId('rdlens-target-right-pane')
    expect(screen.getByTestId('rdlens-target-open-original')).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-open-original-reason')).toHaveTextContent(
      'research.target.reader.capabilityUnavailable',
    )

    fireEvent.click(screen.getAllByTestId('rdlens-target-source-open')[0])
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'source',
      ),
    )
    expect(screen.getByTestId('rdlens-target-source-open-original')).toBeDisabled()
    expect(
      screen.getByTestId('rdlens-target-source-open-original-reason'),
    ).toHaveTextContent('research.target.reader.capabilityUnavailable')
  })

  it('引用无法解析到来源：独立禁用原因 citationUnavailable（优先于能力位）', async () => {
    d1eFixture.ready = true
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-citation-unresolved'))
    await screen.findByTestId('rdlens-target-right-pane')
    const button = screen.getByTestId('rdlens-target-open-original')
    expect(button).toBeDisabled()
    expect(screen.getByTestId('rdlens-target-open-original-reason')).toHaveTextContent(
      'research.target.reader.citationUnavailable',
    )
    // 未打开阅读器（不伪造原文）。
    expect(screen.queryByTestId('rdlens-target-reader')).toBeNull()
  })

  it('citation 入口：请求携带 citation page_idx/messageId 与解析后的来源；aside 回答上下文绑定 durable message', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    conversationFixture.flags.turns = [
      {
        id: 'turn_1',
        role: 'assistant',
        content: 'Durable answer body',
        serverMessageId: 'msg_1',
        citations: [],
      },
    ]
    renderShell()
    await openCitationReader()

    expect(readerFocusFixture.props?.request).toMatchObject({
      origin: 'citation',
      sourceId: 'src_ready',
      messageId: 'msg_1',
      initialPageIdx: 2,
    })
    expect(
      (readerFocusFixture.props?.request as { citation: { doc_id: string } }).citation.doc_id,
    ).toBe('doc_ready')
    expect(screen.getByTestId('fake-reader-answer')).toHaveTextContent('Durable answer body')
    // 初始页 = citation.page_idx（版本一致且属于可定位页集合）；页图按当前页单页请求。
    await waitFor(() => expect(screen.getByTestId('fake-reader-page-idx')).toHaveTextContent('2'))
    const lastMediaCall = sourceMediaFixture.calls[sourceMediaFixture.calls.length - 1]
    expect(lastMediaCall.pageIdx).toBe(2)
    expect(lastMediaCall.wantPageImage).toBe(true)
    // 右栏保持挂载（overlay 不销毁工作台）。
    expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument()
  })

  it('引用跳转保留 page_idx：资料预览语义打开，再进 reader 时作为 initial_page_idx（§2.3-3）', async () => {
    d1eFixture.ready = true
    overviewFixture.capability = true
    overviewFixture.data = readyOverviewFixture()
    renderShell()
    fireEvent.click(screen.getByTestId('topic-overview-entry-open'))
    fireEvent.click(await screen.findByTestId('topic-overview-citation-jump-0'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'source',
      ),
    )
    // 跳转页 = overview citation page_idx(2) 作为资料预览的初始页提示。
    fireEvent.click(screen.getByTestId('rdlens-target-source-open-original'))
    await screen.findByTestId('rdlens-target-reader')
    expect(readerFocusFixture.props?.request).toMatchObject({
      origin: 'source',
      sourceId: 'src_ready',
      initialPageIdx: 2,
    })
    await waitFor(() => expect(screen.getByTestId('fake-reader-page-idx')).toHaveTextContent('2'))
  })

  it('资料预览入口：source 请求按最新版（无 citation/messageId），初始页=可定位页集合首页', async () => {
    d1eFixture.ready = true
    renderShell()
    fireEvent.click(screen.getAllByTestId('rdlens-target-source-open')[0])
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'source',
      ),
    )
    fireEvent.click(screen.getByTestId('rdlens-target-source-open-original'))
    await screen.findByTestId('rdlens-target-reader')
    expect(readerFocusFixture.props?.request).toMatchObject({
      origin: 'source',
      sourceId: 'src_ready',
      citation: null,
      messageId: null,
      documentRef: null,
    })
    await waitFor(() => expect(screen.getByTestId('fake-reader-page-idx')).toHaveTextContent('0'))
  })

  it('user turn 选段 chip（onSelectionJump）→ source 阅读器并定位选段页', async () => {
    d1eFixture.ready = true
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-selection-jump'))
    await screen.findByTestId('rdlens-target-reader')
    expect(readerFocusFixture.props?.request).toMatchObject({
      origin: 'source',
      sourceId: 'src_ready',
      initialPageIdx: 2,
    })
    await waitFor(() => expect(screen.getByTestId('fake-reader-page-idx')).toHaveTextContent('2'))
  })
})

describe('W2 #1077 阅读器内「只问此来源」', () => {
  it('调用既有 single-pin 能力（BEH-02）并关闭阅读器/右栏，不制造未绑定 pin', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    conversationFixture.flags.canPinSingleSource = true
    renderShell()
    await openCitationReader()
    fireEvent.click(screen.getByTestId('fake-reader-ask-source'))
    expect(conversationFixture.pinSingleSource).toHaveBeenCalledWith('src_ready')
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
  })
})

describe('W2 #1077 返回原回答', () => {
  it('navigate：关闭阅读器与右栏，并向对话下发 durable message 滚动请求', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    renderShell()
    await openCitationReader()
    // citation 点击即记录返回目标（sessionStorage + localStorage）。
    const keys = Object.keys(window.localStorage)
    expect(keys.some((key) => key.includes('rdlens.research.return-target.v1'))).toBe(true)
    expect(screen.getByTestId('fake-reader-return-available')).toHaveTextContent('true')

    fireEvent.click(screen.getByTestId('fake-reader-return'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    expect(chatPanelFixture.scrollToMessage).toMatchObject({
      sessionId: 'sess_1',
      messageId: 'msg_1',
    })
  })

  it('navigate：不把焦点送回 citation 触发控件（focus 滚动不得拉走目标回答）', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    renderShell()
    await openCitationReader()
    const citationTrigger = document.querySelector(
      '[data-testid="simulate-citation"]',
    ) as HTMLElement
    expect(citationTrigger).not.toBeNull()
    fireEvent.click(screen.getByTestId('fake-reader-return'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    // 返回原回答的滚动定位由 scrollToMessage 负责；右栏关闭不得再把焦点
    // （及其浏览器 focus 滚动）送回 citation 触发控件。
    expect(document.activeElement).not.toBe(citationTrigger)
  })

  it('live citation 无 durable message_id：不记录返回目标、不显示返回入口', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    renderShell()
    fireEvent.click(screen.getByTestId('simulate-citation-no-message'))
    await screen.findByTestId('rdlens-target-right-pane')
    fireEvent.click(screen.getByTestId('rdlens-target-open-original'))
    await screen.findByTestId('rdlens-target-reader')
    expect(screen.getByTestId('fake-reader-return-available')).toHaveTextContent('false')
  })

  it('position_unavailable：目标不可用时只显示不可用提示（不跳最新、不关阅读器）', async () => {
    d1eFixture.ready = true
    // 无活动会话 ⇒ citation 点击无法记录返回目标。
    renderShell()
    await openCitationReader()
    expect(screen.getByTestId('fake-reader-return-available')).toHaveTextContent('false')
    fireEvent.click(screen.getByTestId('fake-reader-return'))
    await waitFor(() =>
      expect(screen.getByTestId('fake-reader-return-unavailable')).toHaveTextContent('true'),
    )
    expect(screen.getByTestId('rdlens-target-reader')).toBeInTheDocument()
    expect(chatPanelFixture.scrollToMessage).toBeNull()
  })
})

describe('W2 #1077 选段 → composer chip / selection_context', () => {
  it('讨论选段：关闭阅读器，composer 显示选段 chip，pending 供 hook 读取', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    renderShell()
    await openCitationReader()
    fireEvent.click(screen.getByTestId('fake-reader-discuss'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())

    const chip = screen.getByTestId('rdlens-target-selection-chip')
    expect(chip).toHaveTextContent('research.selection.chip')
    expect(screen.getByTitle('page two')).toBeInTheDocument()
    // 选段不改范围（provider 仍是 all）。
    expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('all')
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')

    const options = conversationFixture.lastOptions as {
      getPendingSelection?: () => unknown
    }
    expect(options.getPendingSelection?.()).toMatchObject({
      target: 'global',
      sourceId: 'src_ready',
      selection: { sourceId: 'src_ready', chunkId: 'chunk_2', pageIdx: 2 },
    })
  })

  it('移除 chip：pending 清空（后续请求不再携带 selection_context）', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    renderShell()
    await openCitationReader()
    fireEvent.click(screen.getByTestId('fake-reader-discuss'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
    expect(screen.getByTestId('rdlens-target-selection-chip')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('rdlens-target-selection-chip-remove'))
    await waitFor(() =>
      expect(screen.queryByTestId('rdlens-target-selection-chip')).toBeNull(),
    )
    const options = conversationFixture.lastOptions as {
      getPendingSelection?: () => unknown
    }
    expect(options.getPendingSelection?.()).toBeNull()
  })

  it('发送成功：清空选段 chip；实际发送文本与范围不变', async () => {
    d1eFixture.ready = true
    conversationFixture.flags.activeRef = ACTIVE_GLOBAL_REF
    renderShell()
    await openCitationReader()
    fireEvent.click(screen.getByTestId('fake-reader-discuss'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())

    const textarea = screen.getByTestId('chat-input')
    fireEvent.change(textarea, { target: { value: 'Question' } })
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(conversationFixture.send).toHaveBeenCalledWith('Question'))
    // 发送经 shell 包装：成功后清空 pending chip。
    await waitFor(() =>
      expect(screen.queryByTestId('rdlens-target-selection-chip')).toBeNull(),
    )
    expect(screen.getByTestId('scope-probe-mode')).toHaveTextContent('all')
    expect(screen.getByTestId('scope-probe-source-count')).toHaveTextContent('0')
  })
})

describe('W2 #1077 overlay 保活 / inert / 焦点', () => {
  it('打开阅读器：工作台 inert+aria-hidden 且对话/右栏/草稿保持；关闭后移除并回焦触发控件', async () => {
    d1eFixture.ready = true
    renderShell()
    const draft = screen.getByTestId('chat-input')
    fireEvent.change(draft, { target: { value: 'Draft stays' } })

    fireEvent.click(screen.getByTestId('simulate-citation'))
    await screen.findByTestId('rdlens-target-right-pane')
    const openOriginal = screen.getByTestId('rdlens-target-open-original')
    openOriginal.focus()
    fireEvent.click(openOriginal)
    await screen.findByTestId('rdlens-target-reader')
    await waitFor(() => expect(chatPanelFixture.props?.surfaceActive).toBe(false))

    const content = screen.getByTestId('rdlens-target-shell-content')
    expect(content).toHaveAttribute('inert')
    expect(content).toHaveAttribute('aria-hidden', 'true')
    // 工作台不卸载：右栏、对话与草稿仍在。
    expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument()
    expect(screen.getByTestId('chat-panel')).toBeInTheDocument()
    expect(screen.getByTestId('chat-input')).toHaveValue('Draft stays')

    fireEvent.click(screen.getByTestId('fake-reader-close'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
    await waitFor(() => expect(chatPanelFixture.props?.surfaceActive).toBe(true))
    expect(content).not.toHaveAttribute('inert')
    expect(content).not.toHaveAttribute('aria-hidden')
    expect(screen.getByTestId('chat-input')).toHaveValue('Draft stays')
    // 焦点回触发控件（「打开原文」按钮）。
    await waitFor(() => expect(document.activeElement).toBe(openOriginal))
  })
})

describe('W3 #1191 目标壳编辑器 overlay 接线', () => {
  /** 修改 mock context 后重渲染 shell（fixture 值由 beforeEach 重置为默认）。 */
  function rerenderShell(ui: ReturnType<typeof renderShell>) {
    ui.rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ResearchWorkspaceProvider projectId="proj_1" role="owner" userId="user_1">
          <ResearchScopeProvider userId="user_1" projectId="proj_1">
            <ResearchHostProvider projectName="Project Alpha">
              <TargetShell />
              <ScopeProbe />
            </ResearchHostProvider>
          </ResearchScopeProvider>
        </ResearchWorkspaceProvider>
      </QueryClientProvider>,
    )
  }

  it('编辑器打开：工作台 inert+aria-hidden，overlay 可交互且对话/右栏保活；关闭后移除 inert', async () => {
    const ui = renderShell()
    const content = screen.getByTestId('rdlens-target-shell-content')
    fireEvent.click(screen.getByTestId('rdlens-target-outcomes-trigger'))
    await screen.findByTestId('rdlens-target-outcomes-panel')

    const value = notesWorkspaceFixture.value as {
      editorRequest: unknown
      editor: { state: Record<string, unknown> & { title: string } }
      takeEditorTrigger: (() => HTMLElement | null) | undefined
    }
    value.editorRequest = { kind: 'attached' }
    value.editor.state = { ...value.editor.state, status: 'ready', title: 'W3 笔记' }
    rerenderShell(ui)

    const overlay = await screen.findByTestId('fake-editor-overlay')
    expect(overlay).toBeInTheDocument()
    expect(screen.getByTestId('fake-editor-title')).toHaveTextContent('W3 笔记')
    expect(content).toHaveAttribute('inert')
    expect(content).toHaveAttribute('aria-hidden', 'true')
    // 工作台保活：对话与右栏仍在 DOM（未卸载）。
    expect(screen.getByTestId('chat-panel')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument()
    // overlay 关闭请求经 provider requestCloseEditor。
    fireEvent.click(screen.getByTestId('fake-editor-close'))
    expect(
      (notesWorkspaceFixture.value as { requestCloseEditor: { mock: { calls: unknown[][] } } })
        .requestCloseEditor.mock.calls.length,
    ).toBeGreaterThanOrEqual(1)

    // 关闭后（provider 清除请求）移除 inert 并把焦点还给触发控件。
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    ;(notesWorkspaceFixture.value as { editorRequest: unknown; takeEditorTrigger: () => HTMLElement | null })
      .takeEditorTrigger = () => trigger
    ;(notesWorkspaceFixture.value as { editorRequest: unknown }).editorRequest = null
    rerenderShell(ui)
    await waitFor(() => expect(screen.queryByTestId('fake-editor-overlay')).toBeNull())
    expect(content).not.toHaveAttribute('inert')
    expect(content).not.toHaveAttribute('aria-hidden')
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    trigger.remove()
  })

  it('编辑器打开时 Esc 不关闭底层右栏（overlay 拥有 Esc）', async () => {
    const ui = renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-outcomes-trigger'))
    await screen.findByTestId('rdlens-target-outcomes-panel')
    ;(notesWorkspaceFixture.value as { editorRequest: unknown }).editorRequest = { kind: 'attached' }
    rerenderShell(ui)
    await screen.findByTestId('fake-editor-overlay')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument()
  })

  it('reader 打开时编辑请求仍同一时刻最多一个 focus view（reader 关闭，不叠加双层）', async () => {
    d1eFixture.ready = true
    const ui = renderShell()
    fireEvent.click(screen.getByTestId('simulate-citation'))
    await screen.findByTestId('rdlens-target-right-pane')
    fireEvent.click(screen.getByTestId('rdlens-target-open-original'))
    await screen.findByTestId('rdlens-target-reader')
    ;(notesWorkspaceFixture.value as { editorRequest: unknown }).editorRequest = { kind: 'attached' }
    rerenderShell(ui)
    await screen.findByTestId('fake-editor-overlay')
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
  })

  it('onNotesChanged：保存/摘入成功后打开成果目录并 reveal 该行', async () => {
    renderShell()
    const providerProps = noteWorkspaceProviderFixture.props as {
      onNotesChanged?: (noteId: string | null) => void
    }
    expect(typeof providerProps.onNotesChanged).toBe('function')
    act(() => {
      providerProps.onNotesChanged?.('note_w3')
    })
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-outcomes-panel')).toBeInTheDocument(),
    )
    expect(
      (
        notesWorkspaceFixture.value as {
          revealNoteInCatalog: { mock: { calls: unknown[][] } }
        }
      ).revealNoteInCatalog.mock.calls.at(-1),
    ).toEqual(['note_w3'])
  })
})

describe('#1482 思维导图入口电接线', () => {
  it('read=false 时禁用入口并给原因', () => {
    renderShell()
    const disabled = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(disabled).toHaveProperty('disabled', true)
    expect(screen.getByTestId('rdlens-target-secondary-mind-map-blocked').textContent).toContain(
      'research.mindMapWorkspace.read.notFound',
    )
  })

  it('read=true/create=false 时入口仍可查看已有导图，新建在面板内显式阻断', () => {
    mindMapFixture.read = true
    mindMapFixture.create = false
    renderShell()
    const entry = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(entry).toHaveProperty('disabled', false)
    expect(screen.queryByTestId('rdlens-target-secondary-mind-map-blocked')).toBeNull()

    fireEvent.click(entry)
    expect(screen.getByTestId('rdlens-mind-map-panel')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('rdlens-mind-map-create-blocked').textContent).toContain(
      'research.mindMapWorkspace.create.disabled',
    )
  })

  it('admin_readonly 时仍可按 read 进入查看，入口不因只读置灰', () => {
    mindMapFixture.read = true
    mindMapFixture.create = true
    renderShell('Project Alpha', 'admin_readonly')
    const entry = screen.getByTestId('rdlens-target-secondary-mind-map')
    expect(entry).toHaveProperty('disabled', false)
    fireEvent.click(entry)
    expect(screen.getByTestId('rdlens-mind-map-panel')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-mind-map-create')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('rdlens-mind-map-create-blocked').textContent).toContain(
      'research.mindMapWorkspace.create.adminReadonly',
    )
  })

  it('capability 开时从次级操作进入中央视图并可返回', () => {
    mindMapFixture.read = true
    mindMapFixture.create = true
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-mind-map'))
    expect(screen.getByTestId('rdlens-target-secondary-mindmap')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-mind-map-panel')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-back'))
    expect(screen.getByTestId('rdlens-target-conversation')).toBeInTheDocument()
  })
})

describe('#1718 PR-1 统一顶栏与宿主顶栏协议显示', () => {
  it('真实会话标题与历史/新对话门禁、可访问名称迁移到统一顶栏', async () => {
    conversationFixture.sessionMeta = { title: 'Conversation One', recordVisibility: 'visible' }
    renderShell()
    const topbar = screen.getByTestId('rdlens-target-topbar')
    const title = within(topbar).getByTestId('rdlens-target-topbar-conversation-title')
    expect(title).toHaveTextContent('Conversation One')
    expect(title).toHaveAttribute('title', 'Conversation One')
    expect(title).toHaveAttribute('aria-label', 'Conversation One')

    const history = within(topbar).getByTestId('rdlens-target-topbar-history-trigger')
    expect(history).not.toBeDisabled()
    expect(history).toHaveAttribute('aria-label', 'research.target.topbar.conversationHistory')
    fireEvent.click(history)
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toHaveAttribute(
        'data-pane-kind',
        'conversations',
      ),
    )
    expect(history).toHaveAttribute('aria-expanded', 'true')

    const create = within(topbar).getByTestId('rdlens-target-topbar-new-conversation')
    expect(create).toHaveAttribute('aria-label', 'research.target.topbar.newConversation')
    fireEvent.click(create)
    expect(conversationFixture.newSession).toHaveBeenCalledTimes(1)

    // 对话历史与资料搜索历史的可访问名称必须区分；搜索历史严格能力门禁。
    expect(within(topbar).queryByTestId('rdlens-target-search-history')).toBeNull()
    cleanup()
    searchHistoryFixture.capability = true
    renderShell()
    const freshTopbar = screen.getByTestId('rdlens-target-topbar')
    expect(within(freshTopbar).getByTestId('rdlens-target-topbar-history-trigger')).toHaveAttribute(
      'aria-label',
      'research.target.topbar.conversationHistory',
    )
    expect(within(freshTopbar).getByTestId('rdlens-target-search-history')).toHaveAttribute(
      'aria-label',
      'research.searchHistory.title',
    )
  })

  it('R14：1366/1440 顶栏文字标签折叠为图标按钮（≥1600 恢复），全部控件与可访问名保留', () => {
    const requestTopbarAction = vi.fn(() => true)
    renderShell('Project Alpha', 'owner', {
      topbar: { offerId: 7, username: 'Dr. Alice Very Long Username', ready: true },
      language: 'zh-CN',
      requestTopbarAction,
    })
    const topbar = screen.getByTestId('rdlens-target-topbar')
    const cases: Array<[string, string]> = [
      ['rdlens-target-topbar-history-trigger', 'research.target.topbar.conversationHistory'],
      ['rdlens-target-topbar-new-conversation', 'research.target.topbar.newConversation'],
      ['rdlens-target-tasks-trigger', 'research.target.topbar.tasksActive'],
      ['rdlens-target-outcomes-trigger', 'research.target.topbar.outcomes'],
      ['rdlens-target-topbar-language', 'research.target.topbar.language'],
      ['rdlens-target-topbar-logout', 'research.target.topbar.logout'],
    ]
    for (const [testId, accessibleName] of cases) {
      const button = within(topbar).getByTestId(testId)
      expect(button).toHaveAccessibleName(accessibleName)
      const label = button.querySelector('span')
      expect(label?.className).toContain('hidden')
      expect(label?.className).toContain('min-[1600px]:inline')
      expect(button).toHaveAttribute('title')
    }
    // 关键控件不因折叠标签而减少：返回/模型/用户名仍在。
    expect(within(topbar).getByTestId('rdlens-target-topbar-back')).toBeInTheDocument()
    expect(within(topbar).getByTestId('model-bar')).toBeInTheDocument()
    expect(within(topbar).getByTestId('rdlens-target-topbar-username')).toHaveTextContent(
      'Dr. Alice Very Long Username',
    )
  })

  it('loading / 会话不可用 / 不可创建 / creating 时迁移原门禁与可见原因', () => {
    conversationFixture.sessions = sessionFixture({ loading: true })
    renderShell()
    let topbar = screen.getByTestId('rdlens-target-topbar')
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-trigger')).toBeDisabled()
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-conversation')).toBeDisabled()
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-reason')).toHaveTextContent(
      'research.target.conversation.loading',
    )
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-reason')).toHaveTextContent(
      'research.target.conversation.loading',
    )
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-trigger')).toHaveAttribute(
      'aria-describedby',
      'rdlens-target-topbar-history-reason',
    )

    cleanup()
    conversationFixture.sessions = { ...sessionFixture(), canCreate: false }
    renderShell()
    topbar = screen.getByTestId('rdlens-target-topbar')
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-trigger')).not.toBeDisabled()
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-conversation')).toBeDisabled()
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-reason')).toHaveTextContent(
      'research.target.conversation.newUnavailable',
    )

    cleanup()
    conversationFixture.sessions = { ...sessionFixture(), creating: true }
    renderShell()
    topbar = screen.getByTestId('rdlens-target-topbar')
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-conversation')).toBeDisabled()

    cleanup()
    conversationFixture.sessions = null
    renderShell()
    topbar = screen.getByTestId('rdlens-target-topbar')
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-trigger')).toBeDisabled()
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-conversation')).toBeDisabled()
    expect(within(topbar).getByTestId('rdlens-target-topbar-history-reason')).toHaveTextContent(
      'research.target.rightPane.conversationsUnavailable',
    )
    expect(within(topbar).getByTestId('rdlens-target-topbar-new-reason')).toHaveTextContent(
      'research.target.conversation.newUnavailable',
    )
  })

  it('R13 受限会话：顶栏标题恒为占位，可见文案/title/aria-label 不泄露真实标题', () => {
    conversationFixture.sessionMeta = { title: 'Top Secret Title', recordVisibility: 'restricted' }
    renderShell()
    const topbar = screen.getByTestId('rdlens-target-topbar')
    const title = within(topbar).getByTestId('rdlens-target-topbar-conversation-title')
    expect(title).toHaveTextContent('Restricted conversation')
    expect(title).toHaveAttribute('title', 'Restricted conversation')
    expect(title).toHaveAttribute('aria-label', 'Restricted conversation')
    expect(topbar.textContent).not.toContain('Top Secret Title')
    expect(topbar.innerHTML).not.toContain('Top Secret Title')
  })

  it('次级视图不呈现历史/新对话入口，返回对话视图后恢复', () => {
    mindMapFixture.read = true
    mindMapFixture.create = true
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-mind-map'))
    expect(screen.getByTestId('rdlens-target-secondary-mindmap')).toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-target-topbar-history-trigger')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-topbar-new-conversation')).toBeNull()
    fireEvent.click(screen.getByTestId('rdlens-target-secondary-back'))
    expect(screen.getByTestId('rdlens-target-topbar-history-trigger')).toBeInTheDocument()
  })

  it('从统一顶栏打开对话历史，Esc 关闭后焦点回到顶栏触发控件', async () => {
    renderShell()
    const trigger = screen.getByTestId('rdlens-target-topbar-history-trigger')
    trigger.focus()
    fireEvent.click(trigger)
    const close = await screen.findByTestId('rdlens-target-right-pane-close')
    await waitFor(() => expect(document.activeElement).toBe(close))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('旧宿主未协商 host_topbar 时不呈现伪宿主控制', () => {
    const requestTopbarAction = vi.fn(() => false)
    renderShell('Project Alpha', 'owner', { requestTopbarAction })
    expect(screen.queryByTestId('rdlens-target-topbar-back')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-topbar-language')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-topbar-username')).toBeNull()
    expect(screen.queryByTestId('rdlens-target-topbar-logout')).toBeNull()
    expect(requestTopbarAction).not.toHaveBeenCalled()
  })

  it('已协商 host_topbar：呈现返回/语言/用户名/退出，仅请求宿主有限动作', () => {
    const requestTopbarAction = vi.fn(() => true)
    renderShell('Project Alpha', 'owner', {
      topbar: { offerId: 7, username: 'Dr. Alice Very Long Username', ready: true },
      language: 'zh-CN',
      requestTopbarAction,
    })
    const topbar = screen.getByTestId('rdlens-target-topbar')
    const username = within(topbar).getByTestId('rdlens-target-topbar-username')
    expect(username).toHaveTextContent('Dr. Alice Very Long Username')
    expect(username).toHaveAttribute('title', 'Dr. Alice Very Long Username')
    expect(username).toHaveAttribute('aria-label', 'Dr. Alice Very Long Username')
    expect(username.className).toContain('truncate')

    const language = within(topbar).getByTestId('rdlens-target-topbar-language')
    expect(language).toHaveTextContent('research.target.topbar.languageZh')
    expect(language).toHaveAttribute('aria-label', 'research.target.topbar.language')
    fireEvent.click(language)
    expect(requestTopbarAction).toHaveBeenLastCalledWith({ action: 'set_language', language: 'en-US' })

    fireEvent.click(within(topbar).getByTestId('rdlens-target-topbar-back'))
    expect(requestTopbarAction).toHaveBeenLastCalledWith({ action: 'back' })
    fireEvent.click(within(topbar).getByTestId('rdlens-target-topbar-logout'))
    expect(requestTopbarAction).toHaveBeenLastCalledWith({ action: 'logout' })
    expect(requestTopbarAction).toHaveBeenCalledTimes(3)
  })

  it('用户名可键盘聚焦，完整原值可查看（title/无障碍名不被截断）', () => {
    const requestTopbarAction = vi.fn(() => true)
    renderShell('Project Alpha', 'owner', {
      topbar: { offerId: 7, username: 'Dr. Alice Very Long Username', ready: true },
      requestTopbarAction,
    })
    const username = within(screen.getByTestId('rdlens-target-topbar')).getByTestId(
      'rdlens-target-topbar-username',
    )
    // 视觉省略只是 CSS 截断；键盘用户须能聚焦用户名并拿到完整原值。
    expect(username).toHaveAttribute('tabindex', '0')
    username.focus()
    expect(username).toHaveFocus()
    expect(username).toHaveTextContent('Dr. Alice Very Long Username')
    expect(username).toHaveAttribute('title', 'Dr. Alice Very Long Username')
    expect(username).toHaveAttribute('aria-label', 'Dr. Alice Very Long Username')
    expect(username).toHaveAccessibleName('Dr. Alice Very Long Username')
    expect(username.className).toContain('truncate')
  })

  it('语言控件显示宿主下发的 en-US 偏好并请求切回 zh-CN', () => {
    const requestTopbarAction = vi.fn(() => true)
    renderShell('Project Alpha', 'owner', {
      topbar: { offerId: 2, username: 'alice', ready: true },
      language: 'en-US',
      requestTopbarAction,
    })
    const language = screen.getByTestId('rdlens-target-topbar-language')
    expect(language).toHaveTextContent('research.target.topbar.languageEn')
    fireEvent.click(language)
    expect(requestTopbarAction).toHaveBeenLastCalledWith({ action: 'set_language', language: 'zh-CN' })
  })

  it('宽屏阅读器遮蔽顶栏时撤销就绪，关闭后恢复，卸载撤销', async () => {
    d1eFixture.ready = true
    const setTopbarAvailable = vi.fn()
    const ui = renderShell('Project Alpha', 'owner', {
      topbar: { offerId: 1, username: 'alice', ready: true },
      setTopbarAvailable,
    })
    await waitFor(() => expect(setTopbarAvailable).toHaveBeenLastCalledWith(true))
    fireEvent.click(screen.getByTestId('simulate-citation'))
    await screen.findByTestId('rdlens-target-right-pane')
    fireEvent.click(screen.getByTestId('rdlens-target-open-original'))
    await screen.findByTestId('rdlens-target-reader')
    await waitFor(() => expect(setTopbarAvailable).toHaveBeenLastCalledWith(false))
    fireEvent.click(screen.getByTestId('fake-reader-close'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-reader')).toBeNull())
    await waitFor(() => expect(setTopbarAvailable).toHaveBeenLastCalledWith(true))
    ui.unmount()
    expect(setTopbarAvailable).toHaveBeenLastCalledWith(false)
  })
})

describe('左栏可调宽度（2026-12-25 增补 §3.2/§3.3）', () => {
  const STORAGE_KEY = 'rdlens.research.target.left-pane-width'
  let originalInnerWidth = 1024

  beforeEach(() => {
    originalInnerWidth = window.innerWidth
  })

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
  })

  function useViewport(width: number): void {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }

  function pointerEvent(
    type: string,
    init: { pointerId?: number; button?: number; clientX?: number } = {},
  ): Event {
    // jsdom 没有 PointerEvent：fireEvent.pointerDown 走通用 Event 构造器会丢掉
    // clientX/pointerId；这里手工构造 Event 再补齐 React 合成事件读取的字段。
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { pointerId: 1, button: 0, clientX: 0, ...init })
    return event
  }

  const shell = () => screen.getByTestId('rdlens-target-shell')
  const aside = () => screen.getByTestId('rdlens-target-sources-aside')

  it('默认 282px 并渲染可聚焦分隔条（role=separator + aria 值），不再使用固定 w-[282px]', () => {
    renderShell()
    expect(shell()).toHaveAttribute('data-left-pane-width', '282')
    expect(aside()).toHaveStyle({ width: '282px' })
    expect(aside().className).not.toContain('w-[282px]')
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    expect(handle).toHaveAttribute('role', 'separator')
    expect(handle).toHaveAttribute('aria-orientation', 'vertical')
    expect(handle).toHaveAttribute('aria-label', 'research.layout.resizeSource')
    expect(handle).toHaveAttribute('aria-valuemin', '240')
    // 默认 jsdom 视口 1024 + compact 无右栏：上限 = 1024 − 640 = 384
    expect(handle).toHaveAttribute('aria-valuemax', '384')
    expect(handle).toHaveAttribute('aria-valuenow', '282')
    expect(handle).toHaveAttribute('tabindex', '0')
    expect(handle.className).toContain('cursor-col-resize')
    handle.focus()
    expect(handle).toHaveFocus()
  })

  it('拖拽分隔条实时调整左栏宽度，pointerup 才写入 localStorage', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    expect(document.body.style.cursor).toBe('col-resize')
    fireEvent(handle, pointerEvent('pointermove', { clientX: 560 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '342')
    expect(aside()).toHaveStyle({ width: '342px' })
    expect(shell()).toHaveAttribute('data-center-width', '682')
    // 拖拽过程中不落盘
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
    fireEvent(handle, pointerEvent('pointerup', { clientX: 560 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('342')
    expect(document.body.style.cursor).toBe('')
    // 结束后的 pointermove 不再生效
    fireEvent(handle, pointerEvent('pointermove', { clientX: 700 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '342')
  })

  it('拖拽夹紧到 240–640 且中央列 ≥640（1024 无右栏上限 384）', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 900 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '384')
    expect(shell()).toHaveAttribute('data-center-width', '640')
    fireEvent(handle, pointerEvent('pointerup', { clientX: 900 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('384')

    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 0 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '240')
    expect(handle).toHaveAttribute('aria-valuenow', '240')
    fireEvent(handle, pointerEvent('pointerup', { clientX: 0 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('240')
  })

  it('非主键按下 / pointerId 不匹配的事件被忽略，不中断活动拖拽', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { button: 2, clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { button: 2, clientX: 600 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '282')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { pointerId: 2, clientX: 600 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '282')
    // 非活动指针的 pointerup 不结束拖拽：随后活动指针的移动仍生效
    fireEvent(handle, pointerEvent('pointerup', { pointerId: 2, clientX: 600 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 520 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '302')
    fireEvent(handle, pointerEvent('pointerup', { clientX: 520 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 600 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '302')
  })

  it('键盘：←/→ 步进 16px，Home/End 到最小/最大，越界不再变化，逐步持久化', () => {
    useViewport(1440)
    media.wide = true
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    handle.focus()
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '298')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('298')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '282')
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '240')
    expect(handle).toHaveAttribute('aria-valuenow', '240')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '240')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '640')
    expect(handle).toHaveAttribute('aria-valuenow', '640')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('640')
    // 无关键不改变宽度也不写存储
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '640')
  })

  it('双击分隔条复位 282px 并持久化', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '384')
    fireEvent.doubleClick(handle)
    expect(shell()).toHaveAttribute('data-left-pane-width', '282')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('282')
  })

  it('1440 宽屏无右栏：分隔条上限为 640，拖拽可达新上限且中央列 800', () => {
    useViewport(1440)
    media.wide = true
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    expect(handle).toHaveAttribute('aria-valuemax', '640')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 282 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 2000 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '640')
    expect(handle).toHaveAttribute('aria-valuenow', '640')
    expect(shell()).toHaveAttribute('data-center-width', '800')
    fireEvent(handle, pointerEvent('pointerup', { clientX: 2000 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('640')
  })

  it('挂载时恢复 localStorage：合法值生效、非法值回落 282、越界值夹紧且不写回覆盖', () => {
    window.localStorage.setItem(STORAGE_KEY, '360')
    renderShell()
    expect(shell()).toHaveAttribute('data-left-pane-width', '360')
    expect(aside()).toHaveStyle({ width: '360px' })
    cleanup()

    window.localStorage.setItem(STORAGE_KEY, 'abc')
    renderShell()
    expect(shell()).toHaveAttribute('data-left-pane-width', '282')
    cleanup()

    window.localStorage.setItem(STORAGE_KEY, '120')
    renderShell()
    expect(shell()).toHaveAttribute('data-left-pane-width', '240')
    // 读取时只夹紧生效宽度，不回写覆盖保存的期望值
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('120')
  })

  it('视口约束收紧只夹紧生效宽度，不改写已保存的期望宽度；放宽后恢复期望值', async () => {
    useViewport(1440)
    media.wide = true
    window.localStorage.setItem(STORAGE_KEY, '450')
    renderShell()
    expect(shell()).toHaveAttribute('data-left-pane-width', '450')
    expect(shell()).toHaveAttribute('data-center-width', '990')

    // 宽屏 + 右栏打开：上限 1440−355−640=445 → 生效 445、存储仍 450
    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument(),
    )
    expect(shell()).toHaveAttribute('data-left-pane-width', '445')
    expect(shell()).toHaveAttribute('data-center-width', '640')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('450')

    // 关闭右栏后恢复期望 450
    fireEvent.click(screen.getByTestId('rdlens-target-right-pane-close'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    expect(shell()).toHaveAttribute('data-left-pane-width', '450')
  })

  it('compact + 右栏打开左栏临时收起时不渲染分隔条，关闭右栏后恢复且宽度保留', async () => {
    renderShell()
    fireEvent.keyDown(screen.getByTestId('rdlens-target-left-pane-resize'), { key: 'ArrowRight' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '298')
    fireEvent.click(screen.getByTestId('rdlens-target-topbar-history-trigger'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument(),
    )
    expect(screen.queryByTestId('rdlens-target-left-pane-resize')).toBeNull()
    expect(aside()).toHaveClass('hidden')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    expect(screen.getByTestId('rdlens-target-left-pane-resize')).toBeInTheDocument()
    expect(aside()).toHaveClass('flex')
    expect(shell()).toHaveAttribute('data-left-pane-width', '298')
  })

  it('pointerdown 即把焦点移到分隔条（preventDefault 不阻断键盘调整）', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    expect(handle).toHaveFocus()
    fireEvent(handle, pointerEvent('pointerup', { clientX: 500 }))
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(shell()).toHaveAttribute('data-left-pane-width', '298')
  })

  it('活动拖拽期间第二个 pointerdown 被忽略，不劫持当前拖拽', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { pointerId: 1, clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { pointerId: 1, clientX: 540 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '322')
    fireEvent(handle, pointerEvent('pointerdown', { pointerId: 2, clientX: 100 }))
    fireEvent(handle, pointerEvent('pointermove', { pointerId: 2, clientX: 900 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '322')
    fireEvent(handle, pointerEvent('pointermove', { pointerId: 1, clientX: 560 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '342')
    fireEvent(handle, pointerEvent('pointerup', { pointerId: 1, clientX: 560 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('342')
  })

  it('分隔条收不到 pointerup / pointercancel 时由窗口级兜底结束拖拽并恢复样式', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 550 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '332')
    fireEvent(window, pointerEvent('pointerup', { clientX: 550 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('332')
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    fireEvent(handle, pointerEvent('pointermove', { clientX: 700 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '332')

    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 530 }))
    fireEvent(window, pointerEvent('pointercancel', { clientX: 530 }))
    // 第二次拖拽从已保存的 332 起步：+30 → 362
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('362')
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
  })

  it('pointercancel / lostpointercapture 结束拖拽：恢复样式并持久化', () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 540 }))
    fireEvent(handle, pointerEvent('pointercancel', { clientX: 540 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('322')
    expect(document.body.style.cursor).toBe('')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 560 }))
    fireEvent(handle, pointerEvent('lostpointercapture', { clientX: 560 }))
    // 第二次拖拽从已保存的 322 起步：+60 → 382
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('382')
    expect(document.body.style.cursor).toBe('')
  })

  it('拖拽结束恢复 body 原有内联样式，而不是一律清空', () => {
    document.body.style.cursor = 'text'
    document.body.style.userSelect = 'all'
    try {
      renderShell()
      const handle = screen.getByTestId('rdlens-target-left-pane-resize')
      fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
      expect(document.body.style.cursor).toBe('col-resize')
      expect(document.body.style.userSelect).toBe('none')
      fireEvent(handle, pointerEvent('pointerup', { clientX: 500 }))
      expect(document.body.style.cursor).toBe('text')
      expect(document.body.style.userSelect).toBe('all')
    } finally {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  })

  it('拖拽中左栏因右栏打开临时收起：中断拖拽、恢复样式且不写回中途宽度', async () => {
    renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 560 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '342')
    expect(document.body.style.cursor).toBe('col-resize')

    fireEvent.click(screen.getByTestId('rdlens-target-topbar-history-trigger'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument(),
    )
    expect(screen.queryByTestId('rdlens-target-left-pane-resize')).toBeNull()
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    const restoredHandle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(restoredHandle, pointerEvent('pointermove', { clientX: 700 }))
    expect(shell()).toHaveAttribute('data-left-pane-width', '342')
    fireEvent(restoredHandle, pointerEvent('pointerup', { clientX: 700 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('组件在拖拽中卸载：恢复 body 样式并移除窗口兜底，后续 pointerup 不写存储', () => {
    const { unmount } = renderShell()
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 560 }))
    expect(document.body.style.cursor).toBe('col-resize')
    unmount()
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    fireEvent(window, pointerEvent('pointerup', { clientX: 560 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('零位移单击 / 在夹紧上限外拖拽不写回存储，已保存的期望宽度不被覆盖', async () => {
    useViewport(1440)
    media.wide = true
    window.localStorage.setItem(STORAGE_KEY, '450')
    renderShell()
    fireEvent.click(screen.getByTestId('rdlens-target-tasks-trigger'))
    await waitFor(() =>
      expect(screen.getByTestId('rdlens-target-right-pane')).toBeInTheDocument(),
    )
    // 上限 1440−355−640=445，期望 450 被夹紧为 445
    expect(shell()).toHaveAttribute('data-left-pane-width', '445')
    const handle = screen.getByTestId('rdlens-target-left-pane-resize')
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 445 }))
    fireEvent(handle, pointerEvent('pointerup', { clientX: 445 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('450')
    // 在夹紧上限处继续向右拖：生效宽度不变，同样不写存储
    fireEvent(handle, pointerEvent('pointerdown', { clientX: 445 }))
    fireEvent(handle, pointerEvent('pointermove', { clientX: 500 }))
    fireEvent(handle, pointerEvent('pointerup', { clientX: 500 }))
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('450')
    // 关闭右栏后恢复期望值 450
    fireEvent.click(screen.getByTestId('rdlens-target-right-pane-close'))
    await waitFor(() => expect(screen.queryByTestId('rdlens-target-right-pane')).toBeNull())
    expect(shell()).toHaveAttribute('data-left-pane-width', '450')
  })
})
