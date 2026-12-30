'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'

import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useResearchWorkspace } from '@/lib/embedded/workspace-context'
import { useRequestIngest } from '@/lib/embedded/shell'
import { useResearchSources, useResearchNotes } from '@/lib/hooks/use-research'
import { useResearchScope, formatScopeLabel } from '@/lib/research/scope'
import { researchSourceTitle } from '@/lib/research/format'
import { useSourceCostView } from '@/lib/research/chat-preflight'
import type { ResearchNote, ResearchSource, ResearchSourceStatus } from '@/lib/types/research'

/**
 * UI-04 左资料栏（W1 #1104；UI 规格 v1 §5.3）。
 *
 * - 宽度由 shell 负责（默认 282px，可调 240–640px，2026-12-25 增补），独立滚动；
 * - 标题「资料」+ 添加入口（复用 `useRequestIngest` 宿主入库对话框，不重复
 *   实现上传/访问校验）；
 * - 搜索框：本地过滤当前项目资料与笔记；无匹配显示空态 + 清除搜索（不留白）；
 * - 范围单选组：唯一范围权威仍是既有 `ResearchScopeProvider`（不建第二套
 *   状态）；`single` 是叠加态，不占单选位；
 * - 资料列表：复选框（仅 ready/stale 且 source_id 非空可选，24px 点击区）＋
 *   标题按钮（打开右栏 UI-17 预览）＋版本＋状态文字（状态不只靠颜色）；
 * - 笔记区（UI-04「选用笔记或草稿继续讨论」）：列表 + 复选（写入同一 Scope
 *   provider）、空态；不新建范围权威、不提供编辑器（W3）；
 * - 底部范围摘要：`formatScopeLabel` 统一覆盖 sources + notes（F9）；
 * - 空 selected 是用户可达的阻断态（BEH-03）：说明 + 选资料/改回全部；
 *   #1106 起在推断能力可用时另给「改为探索讨论/写作」显式纠正动作（真实
 *   purpose=explicit，不静默换目的，D6）。
 */

const STATUS_LABEL_KEYS: Record<ResearchSourceStatus, string> = {
  pending: 'research.sources.statusPending',
  ready: 'research.sources.statusReady',
  stale: 'research.sources.statusStale',
  failed: 'research.sources.statusFailed',
  retiring: 'research.sources.statusRetiring',
  deleted: 'research.sources.statusDeleted',
}

function isSelectableStatus(status: ResearchSourceStatus): boolean {
  return status === 'ready' || status === 'stale'
}

function rowKey(item: ResearchSource): string {
  return `${item.document_id}:${item.document_version}:${item.source_id ?? 'null'}`
}

/** F18：24×24 最小点击区（A11Y-04），checkbox 本体保持 16px 视觉。 */
function CheckboxHitArea({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center">{children}</span>
  )
}

function SourceTitleButton({
  item,
  openTitleKey,
  setOpenTitleKey,
  onOpenSource,
}: {
  item: ResearchSource
  openTitleKey: string | null
  setOpenTitleKey: React.Dispatch<React.SetStateAction<string | null>>
  onOpenSource: (sourceId: string, trigger: HTMLElement) => void
}) {
  const { t } = useTranslation()
  const title = researchSourceTitle(item)
  const button = useRef<HTMLButtonElement>(null)
  const key = rowKey(item)
  const open = openTitleKey === key
  const [hovering, setHovering] = useState(false)

  const showIfTruncated = useCallback(() => {
    const el = button.current
    if (el && el.scrollWidth > el.clientWidth) setOpenTitleKey(key)
  }, [key, setOpenTitleKey])

  // 旧行的关闭回调不能关闭刚打开的新行。搜索过滤掉当前行时也清理它。
  const close = useCallback(() => {
    setOpenTitleKey((current) => (current === key ? null : current))
  }, [key, setOpenTitleKey])

  useEffect(() => {
    if (open) return close
  }, [open, close])

  // 宽度变化可从外部关闭提示，独立计时避免 Radix 跳过下一次悬停延迟。
  useEffect(() => {
    if (!hovering) return
    const timer = window.setTimeout(() => {
      setHovering(false)
      showIfTruncated()
    }, 300)
    return () => window.clearTimeout(timer)
  }, [hovering, showIfTruncated])

  useEffect(() => {
    if (!hovering) return
    // 已显示的提示由 Radix 处理 Esc。仅有截断标题待显示时，首次 Esc 留给它。
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setHovering(false)
      const el = button.current
      if (openTitleKey === null && el && el.scrollWidth > el.clientWidth) {
        event.stopPropagation()
      }
    }
    // 在 Radix 的 document 捕获监听器关闭旧行、触发重新渲染前取消计时。
    window.addEventListener('keydown', cancelOnEscape, true)
    return () => window.removeEventListener('keydown', cancelOnEscape, true)
  }, [hovering, openTitleKey])

  useEffect(() => {
    const el = button.current
    if (!open || !el) return

    const checkWidth = () => {
      if (el.scrollWidth <= el.clientWidth) close()
    }
    checkWidth()
    const observer = new ResizeObserver(checkWidth)
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, title, close])

  return (
    <Tooltip
      open={open}
      onOpenChange={(show) => {
        setHovering(false)
        if (show) showIfTruncated()
        else close()
      }}
    >
      <TooltipTrigger
        asChild
        // 仅跳过 Radix 内置的悬停计时，保留聚焦、Esc 和移出处理。
        onPointerMove={(event) => event.preventDefault()}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch' && !open) setHovering(true)
        }}
        onPointerLeave={() => setHovering(false)}
        onPointerDown={() => setHovering(false)}
      >
        <button
          ref={button}
          type="button"
          className="min-w-0 flex-1 truncate text-left text-sm"
          aria-label={t('research.target.sources.openAria', { name: title })}
          aria-disabled={item.source_id === null || undefined}
          onClick={(event) => {
            if (item.source_id !== null) onOpenSource(item.source_id, event.currentTarget)
          }}
          data-testid="rdlens-target-source-open"
        >
          {title}
        </button>
      </TooltipTrigger>
      <TooltipContent
        // 让 Radix 关闭提示，避免同一次 Esc 继续触发工作台的右栏关闭快捷键。
        onEscapeKeyDown={(event) => event.stopPropagation()}
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className="w-max max-w-[calc(100vw-16px)] whitespace-normal text-wrap [overflow-wrap:anywhere]"
      >
        {title}
      </TooltipContent>
    </Tooltip>
  )
}

export function TargetSourcesPane({
  onOpenSource,
  scopeFocusRequest = 0,
  purposeInferenceAvailable = false,
  onSetWorkPurpose,
}: {
  /** 打开右栏资料预览（UI-17）；传入触发元素用于关闭后焦点返回（F7） */
  onOpenSource: (sourceId: string, trigger: HTMLElement) => void
  /** 递增序号：composer 紧凑范围标签点击后聚焦范围单选组（§3.3） */
  scopeFocusRequest?: number
  /** #1106：后端严格 `purpose_inference === true` 时才提供目的纠正动作 */
  purposeInferenceAvailable?: boolean
  /**
   * #1106/BEH-03：空 selected 的「改为探索讨论/写作」显式纠正动作——
   * 把下一请求目的设为显式 exploration/writing（不静默换目的、不扩大范围；
   * 后端 D5 对显式 exploration/writing 放行空 selected）。
   */
  onSetWorkPurpose?: (purpose: 'exploration' | 'writing') => void
}) {
  const { t } = useTranslation()
  // #1768 PR6：预检资料成本视图（与 CapacityRecoveryDialog 同源的 SourceCostView）。
  // hook 在会话切换/卸载/自动阅读关闭时清空 store（传 null），因此非 null 即
  // 当前活动会话的成本视图；不在此处自行推断会话匹配。
  const cost = useSourceCostView()
  const tokensUnit = t('research.target.autoReading.unit.tokens')
  // Wire units are machine tokens (`estimated_input_tokens`); never show them raw.
  const costUnitLabel = (unit: string | null | undefined): string =>
    unit === null || unit === undefined || unit === '' || unit === 'estimated_input_tokens'
      ? tokensUnit
      : unit
  const { projectId } = useResearchWorkspace()
  const { data, isLoading, isError, refetch } = useResearchSources(projectId)
  const notesQuery = useResearchNotes(projectId)
  const {
    mode,
    selectedSourceIds,
    selectedNoteIds,
    singlePin,
    toggleSource,
    removeSource,
    toggleNote,
    removeNote,
    getSnapshot,
    setMode,
  } = useResearchScope()
  const requestIngest = useRequestIngest()
  const [search, setSearch] = useState('')
  const [openTitleKey, setOpenTitleKey] = useState<string | null>(null)
  const scopeRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const selectedCount = selectedSourceIds.length + selectedNoteIds.length

  // §3.3：紧凑态点击 composer 范围标签 → 关闭右栏并聚焦左栏范围控件。
  useEffect(() => {
    if (scopeFocusRequest <= 0) return
    scopeRef.current?.querySelector<HTMLElement>('[role="radio"]')?.focus()
  }, [scopeFocusRequest])

  const items = useMemo(() => data?.items ?? [], [data])
  const notes = useMemo<ResearchNote[]>(() => notesQuery.data?.items ?? [], [notesQuery.data])
  const query = search.trim().toLowerCase()
  const filteredSources = useMemo(() => {
    if (query.length === 0) return items
    return items.filter(
      (item) =>
        researchSourceTitle(item).toLowerCase().includes(query) ||
        item.document_id.toLowerCase().includes(query),
    )
  }, [items, query])
  const filteredNotes = useMemo(() => {
    if (query.length === 0) return notes
    return notes.filter((note) => note.title.toLowerCase().includes(query))
  }, [notes, query])

  // F9：范围摘要统一走 formatScopeLabel（sources + notes + single 一致）。
  const summaryText = formatScopeLabel(getSnapshot(), t, singlePin?.sourceId ?? null)
  const scopeBlocked = mode === 'selected' && selectedCount === 0

  // F17：聚焦第一个**可操作**的复选框（跳过 disabled 行）。
  const focusFirstSelectable = (): void => {
    const selector =
      '[data-testid^="rdlens-target-source-select-"]:not(:disabled), ' +
      '[data-testid^="rdlens-target-note-select-"]:not(:disabled)'
    listRef.current?.querySelector<HTMLElement>(selector)?.focus()
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="rdlens-target-sources-pane">
      <div className="shrink-0 px-6 pb-2 pt-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            <h2 className="text-sm font-semibold" data-testid="rdlens-target-sources-title">
              {t('research.target.sources.title')}
            </h2>
            {/* UI-04 §5.3「项目资料列表（含数量）」 */}
            {!isLoading && !isError && (
              <span
                className="text-xs"
                style={{ color: 'var(--rdlens-ink-muted)' }}
                data-testid="rdlens-target-sources-count"
                data-visible={filteredSources.length}
                data-total={items.length}
              >
                {query.length > 0
                  ? t('research.target.sources.countFiltered', {
                      visible: filteredSources.length,
                      total: items.length,
                    })
                  : t('research.target.sources.count', { count: items.length })}
              </span>
            )}
          </div>
          {requestIngest !== null && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 gap-1 px-2 text-xs"
              data-testid="rdlens-target-sources-add"
              onClick={requestIngest}
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              {t('research.target.sources.add')}
            </Button>
          )}
        </div>

        {/* 搜索：过滤当前资料与笔记；空态含清除搜索 */}
        <div className="mt-3">
          <label className="sr-only" htmlFor="rdlens-target-source-search">
            {t('research.target.sources.searchLabel')}
          </label>
          <div className="flex items-center gap-1">
            <input
              id="rdlens-target-source-search"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('research.target.sources.searchPlaceholder')}
              className="h-9 w-full min-w-0 rounded-[5px] border px-2 text-sm"
              style={{
                borderColor: 'var(--rdlens-line-control)',
                backgroundColor: 'var(--rdlens-surface)',
                color: 'var(--rdlens-ink)',
              }}
              data-testid="rdlens-target-sources-search"
            />
            {search.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-9 shrink-0 px-2"
                aria-label={t('research.target.sources.searchClear')}
                data-testid="rdlens-target-sources-search-clear"
                onClick={() => setSearch('')}
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        {/* 范围单选组：既有 Scope Provider 是唯一权威 */}
        <fieldset className="mt-4 min-w-0" data-testid="rdlens-target-scope-fieldset">
          <legend className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
            {t('research.target.sources.scopeLegend')}
          </legend>
          <RadioGroup
            ref={scopeRef}
            value={mode === 'single' ? '' : mode}
            onValueChange={(value) => setMode(value as 'all' | 'selected')}
            className="mt-2 flex min-w-0 flex-col gap-2"
            aria-label={t('research.target.sources.scopeLegend')}
            data-testid="rdlens-target-scope-group"
          >
            <label className="flex min-w-0 items-center gap-2 text-sm">
              <RadioGroupItem value="all" data-testid="rdlens-target-scope-all" />
              <span className="min-w-0">{t('research.target.sources.scopeAll')}</span>
            </label>
            <label className="flex min-w-0 items-center gap-2 text-sm">
              <RadioGroupItem
                value="selected"
                // 空 selected 是可达的阻断态（BEH-03）：已选中时保持可读，
                // 仅禁止从 all 切到空的 selected。
                disabled={selectedCount === 0 && mode !== 'selected'}
                data-testid="rdlens-target-scope-selected"
              />
              <span className="min-w-0">{t('research.target.sources.scopeSelected')}</span>
            </label>
          </RadioGroup>
          {mode === 'all' && (
            <p className="mt-2 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
              {t('research.layout.scope.allHint')}
            </p>
          )}
          {/* BEH-03：空 selected 是用户可达的阻断态——说明原因 + 下一步
              （选资料 / 改为全部可用资料）；不静默回退 all、不扩大范围。
              「改为探索/写作」随 #1106 本次用途提供，W1 不造假控件（F13）。 */}
          {scopeBlocked && (
            <div
              role="alert"
              className="mt-3 space-y-2 rounded-[4px] px-3 py-2"
              style={{ backgroundColor: 'var(--rdlens-warning-field)', color: 'var(--rdlens-ink)' }}
              data-testid="rdlens-target-scope-blocked"
            >
              <p className="text-sm font-medium">{t('research.target.sources.scopeEmptySelected')}</p>
              <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                {t('research.target.sources.scopeBlockedHint')}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={focusFirstSelectable}
                  data-testid="rdlens-target-scope-blocked-choose"
                >
                  {t('research.target.sources.scopeBlockedChoose')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setMode('all')}
                  data-testid="rdlens-target-scope-blocked-all"
                >
                  {t('research.target.sources.scopeBlockedAll')}
                </Button>
                {/* #1106/BEH-03/D6：空 selected 的另一条真实出路——显式改成
                    探索讨论/写作（purpose=explicit），而不是静默回退 all 或
                    静默换目的。仅 infer/contract 能力可用时渲染（不造假控件）。 */}
                {purposeInferenceAvailable &&
                  onSetWorkPurpose !== undefined && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onSetWorkPurpose('exploration')}
                        data-testid="rdlens-target-scope-blocked-exploration"
                      >
                        {t('research.target.sources.scopeBlockedExploration')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onSetWorkPurpose('writing')}
                        data-testid="rdlens-target-scope-blocked-writing"
                      >
                        {t('research.target.sources.scopeBlockedWriting')}
                      </Button>
                    </>
                  )}
              </div>
            </div>
          )}
        </fieldset>
      </div>

      {/* 列表：独立滚动；行最小高度 44px（§3.4） */}
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-[6px]" data-testid="rdlens-target-sources-list">
        {/* #1768 PR6：资料成本摘要——还需减少总量与缺件清单（与恢复弹窗同源
            的 reduce_by / missing，不编造数字；未知值不展示）。 */}
        {cost !== null && (cost.reduceBy !== null || cost.missing.length > 0) && (
          <section className="space-y-1 px-2 pb-2 pt-1" data-testid="rdlens-sources-cost">
            {cost.reduceBy !== null && (
              <p
                className="flex min-w-0 flex-wrap items-baseline gap-x-1 text-xs"
                data-testid="rdlens-sources-reduce-by"
              >
                <span style={{ color: 'var(--rdlens-ink-muted)' }}>
                  {t('research.target.capacityRecovery.reduceByLabel')}
                </span>
                <span className="font-medium">
                  {cost.reduceBy} {costUnitLabel(cost.unit)}
                </span>
              </p>
            )}
            {cost.missing.length > 0 && (
              <div className="space-y-1" data-testid="rdlens-sources-missing">
                <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
                  {t('research.target.capacityRecovery.missingTitle')}
                </p>
                <ul className="min-w-0 space-y-0.5">
                  {cost.missing.map((entry, index) => (
                    <li
                      key={entry.source_id ?? `missing-${index}`}
                      className="flex min-w-0 flex-wrap items-baseline gap-x-1 text-xs"
                      data-testid="rdlens-sources-missing-item"
                    >
                      <span className="font-medium">
                        {entry.label !== null && entry.label.trim() !== ''
                          ? entry.label
                          : t('research.target.autoReading.missing.unknownSource')}
                      </span>
                      {entry.reason !== null && entry.reason.trim() !== '' && (
                        <span style={{ color: 'var(--rdlens-ink-muted)' }}>
                          {entry.reason}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}
        {isLoading && (
          <p
            className="px-3 py-2 text-sm"
            role="status"
            aria-busy="true"
            style={{ color: 'var(--rdlens-ink-muted)' }}
            data-testid="rdlens-target-sources-loading"
          >
            {t('research.target.sources.loading')}
          </p>
        )}
        {!isLoading && isError && (
          <div
            className="space-y-2 px-3 py-2"
            role="alert"
            data-testid="rdlens-target-sources-error"
          >
            <p className="text-sm" style={{ color: 'var(--rdlens-warning)' }}>
              {t('research.target.sources.loadFailed')}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void refetch()}
              data-testid="rdlens-target-sources-retry"
            >
              {t('research.target.sources.retry')}
            </Button>
          </div>
        )}
        {!isLoading && !isError && items.length === 0 && (
          <p className="px-3 py-2 text-sm" style={{ color: 'var(--rdlens-ink-muted)' }} data-testid="rdlens-target-sources-empty">
            {t('research.target.sources.empty')}
          </p>
        )}
        {!isLoading && !isError && (items.length > 0 || notes.length > 0) && filteredSources.length === 0 && filteredNotes.length === 0 && (
          <div
            className="space-y-2 px-3 py-2"
            role="status"
            data-testid="rdlens-target-sources-search-empty"
          >
            <p className="text-sm" style={{ color: 'var(--rdlens-ink-muted)' }}>
              {t('research.target.sources.searchEmpty', { query: search.trim() })}
            </p>
            <p className="text-xs" style={{ color: 'var(--rdlens-ink-muted)' }}>
              {t('research.target.sources.searchEmptyHint')}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setSearch('')}
              data-testid="rdlens-target-sources-search-empty-clear"
            >
              {t('research.target.sources.searchClear')}
            </Button>
          </div>
        )}

        {!isLoading && !isError && filteredSources.length > 0 && (
          <ul className="min-w-0" data-testid="rdlens-target-sources-rows">
            {filteredSources.map((item) => {
              const selectable = item.source_id !== null && isSelectableStatus(item.status)
              const selected =
                item.source_id !== null && selectedSourceIds.includes(item.source_id)
              const statusLabel = t(STATUS_LABEL_KEYS[item.status])
              // #1768 PR6：每篇预计占用——数值按 `${value} ${本地化单位}`；
              // 缺失/null（或未同步 source_id）用既有「无法估算」文案，不编造数字。
              const sourceCostTokens =
                cost !== null && item.source_id !== null
                  ? cost.bySource[item.source_id]
                  : undefined
              const sourceCostText =
                typeof sourceCostTokens === 'number'
                  ? `${sourceCostTokens} ${costUnitLabel(cost?.unit)}`
                  : t('research.target.autoReading.sourceCostUnknown')
              return (
                <li
                  key={rowKey(item)}
                  className="flex min-h-11 min-w-0 flex-wrap items-center gap-2 rounded px-2 py-1.5"
                  style={{ borderBottom: '1px solid var(--rdlens-line)' }}
                  data-testid="rdlens-target-source-row"
                  data-source-status={item.status}
                >
                  <CheckboxHitArea>
                    <Checkbox
                      checked={selected}
                      // BEH-01/BEH-03：只按“是否可选”禁用；取消最后一份必须
                      // 可用（否则“selected 为空”的阻断路径不可达）。
                      disabled={!selectable}
                      onCheckedChange={() => {
                        if (item.source_id === null) return
                        if (selected) removeSource(item.source_id)
                        else toggleSource(item.source_id)
                      }}
                      aria-label={t('research.target.sources.selectAria', {
                        name: researchSourceTitle(item),
                      })}
                      title={selectable ? undefined : t('research.target.sources.notSelectable')}
                      className="shrink-0"
                      data-testid={`rdlens-target-source-select-${item.source_id ?? `doc-${item.document_id}-${item.document_version}`}`}
                    />
                  </CheckboxHitArea>
                  <SourceTitleButton
                    item={item}
                    openTitleKey={openTitleKey}
                    setOpenTitleKey={setOpenTitleKey}
                    onOpenSource={onOpenSource}
                  />
                  <span
                    className="shrink-0 text-xs"
                    style={{ color: 'var(--rdlens-ink-muted)' }}
                    data-testid="rdlens-target-source-version"
                  >
                    {item.document_version}
                  </span>
                  <span
                    className="shrink-0 text-xs font-medium"
                    style={{
                      color:
                        item.status === 'failed' || item.status === 'deleted'
                          ? 'var(--rdlens-warning)'
                          : 'var(--rdlens-ink-muted)',
                    }}
                    aria-label={t('research.target.sources.statusAria', {
                      status: statusLabel,
                    })}
                    data-testid="rdlens-target-source-status"
                  >
                    {statusLabel}
                  </span>
                  {cost !== null && (
                    <span
                      className="w-full pl-8 text-[11px] leading-4"
                      style={{ color: 'var(--rdlens-ink-muted)' }}
                      data-testid={`rdlens-source-cost-${item.source_id ?? `doc-${item.document_id}-${item.document_version}`}`}
                    >
                      {sourceCostText}
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {/* 笔记区：UI-04「选用笔记或草稿继续讨论」——入口标题/提示/
            列表 + 复选 + 空态；写入同一 Scope provider，不新建范围权威（F10）。
            草稿（成果编辑形态）属 W3，PR 欠项登记。 */}
        {!notesQuery.isLoading && !notesQuery.isError && (items.length > 0 || notes.length > 0) && (
          <section className="mt-3 min-w-0" aria-label={t('research.target.sources.notesTitle')}>
            <h3
              className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wide"
              style={{ color: 'var(--rdlens-ink-muted)' }}
              data-testid="rdlens-target-notes-title"
            >
              {t('research.target.sources.notesTitle')}
            </h3>
            <p className="px-2 pb-1 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }} data-testid="rdlens-target-notes-entry-hint">
              {t('research.target.sources.notesHint')}
            </p>
            <ul className="min-w-0" data-testid="rdlens-target-notes-rows">
              {filteredNotes.map((note) => {
                const selected = selectedNoteIds.includes(note.note_id)
                return (
                  <li
                    key={note.note_id}
                    className="flex min-h-11 min-w-0 items-center gap-2 rounded px-2 py-1.5"
                    style={{ borderBottom: '1px solid var(--rdlens-line)' }}
                    data-testid="rdlens-target-note-row"
                  >
                    <CheckboxHitArea>
                      <Checkbox
                        checked={selected}
                        onCheckedChange={() => {
                          if (selected) removeNote(note.note_id)
                          else toggleNote(note.note_id)
                        }}
                        aria-label={t('research.target.sources.noteSelectAria', {
                          name: note.title,
                        })}
                        className="shrink-0"
                        data-testid={`rdlens-target-note-select-${note.note_id}`}
                      />
                    </CheckboxHitArea>
                    <span className="min-w-0 truncate text-sm" title={note.title}>
                      {note.title}
                    </span>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        {notesQuery.isLoading && (
          <p className="px-3 py-2 text-sm" role="status" aria-busy="true" style={{ color: 'var(--rdlens-ink-muted)' }} data-testid="rdlens-target-notes-loading">
            {t('research.target.sources.loading')}
          </p>
        )}
        {!notesQuery.isLoading && notesQuery.isError && (
          <div className="space-y-2 px-3 py-2" role="alert" data-testid="rdlens-target-notes-error">
            <p className="text-sm" style={{ color: 'var(--rdlens-warning)' }}>
              {t('research.target.sources.loadFailed')}
            </p>
            <Button type="button" size="sm" variant="outline" onClick={() => void notesQuery.refetch()}>
              {t('research.target.sources.retry')}
            </Button>
          </div>
        )}
        {!notesQuery.isLoading && !notesQuery.isError && notes.length === 0 && items.length > 0 && (
          <p className="px-3 py-2 text-xs" style={{ color: 'var(--rdlens-ink-muted)' }} data-testid="rdlens-target-notes-empty">
            {t('research.target.sources.notesEmpty')}
          </p>
        )}
      </div>

      {/* 底部范围摘要（F9：formatScopeLabel 覆盖 sources + notes） */}
      <div
        className="shrink-0 border-t px-6 py-3"
        style={{ borderColor: 'var(--rdlens-line)' }}
        data-testid="rdlens-target-scope-summary"
      >
        <p className="text-[11px] font-medium uppercase tracking-wide" style={{ color: 'var(--rdlens-ink-muted)' }}>
          {t('research.target.sources.summaryLabel')}
        </p>
        <p className="mt-1 text-sm" role="status" aria-live="polite">
          {summaryText}
        </p>
      </div>
    </div>
  )
}
