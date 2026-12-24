'use client'

/**
 * #1482 PR6 follow-up：从工作台无全局选材也能打开的思维导图创建对话框。
 *
 * 与 compare 一致只读展示 `confirmedModelId`；选材在本对话框内完成，
 * 提交经统一 `runGuarded` 外发闸门，成功后登记 Job 并交给调用方切到
 * `centerView='mind-map'`。
 */

import { useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useResearchGlobalModel } from '@/lib/hooks/use-research-global-model'
import { useResearchSources } from '@/lib/hooks/use-research'
import { useResearchJobsController } from '../ResearchJobsProvider'
import { newIdempotencyKey } from '@/lib/research/api'
import { researchSourceTitle } from '@/lib/research/format'
import { MIND_MAP_MAX_SOURCES, mindMapFailureKey } from '@/lib/research/mind-map'
import { useTranslation } from '@/lib/hooks/use-translation'

export interface MindMapCreateDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
  /** 能力/模型/项目不可写时的禁用原因（选材不参与）。 */
  blockedReason?: string | null
  /** 历史/重新生成时预填；不可读来源在对话框内标记且默认不选。 */
  initialSourceIds?: readonly string[]
  initialFocus?: string
  initialLanguage?: 'zh' | 'en'
  onCreated: (jobId: string) => void
}

interface SourceRow {
  source_id?: string | null
  document_id: string
  title?: string | null
  document_version: string
  status?: string | null
}

function isSelectable(source: SourceRow): boolean {
  return (source.status === 'ready' || source.status === 'stale') && source.source_id != null
}

function sourceIdOf(source: SourceRow): string | null {
  return source.source_id ?? null
}

export function MindMapCreateDialog({
  open,
  onOpenChange,
  projectId,
  blockedReason,
  initialSourceIds,
  initialFocus,
  initialLanguage,
  onCreated,
}: MindMapCreateDialogProps) {
  const { t, language } = useTranslation()
  const { confirmedModelId, canExecute, blockedReason: modelBlockedReason, runGuarded } =
    useResearchGlobalModel()
  const sourcesQuery = useResearchSources(projectId)
  const jobsController = useResearchJobsController()

  const sources = useMemo(() => sourcesQuery.data?.items ?? [], [sourcesQuery.data])
  const eligible = useMemo<SourceRow[]>(() => sources.filter(isSelectable), [sources])

  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [focusText, setFocusText] = useState('')
  const [responseLanguage, setResponseLanguage] = useState<'zh' | 'en'>('zh')
  const [submitting, setSubmitting] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const idempotencyKeyRef = useRef(newIdempotencyKey())
  const seededRef = useRef(false)

  // 打开时重置表单；来源可能仍在加载，默认勾选由下面的 seed 效果在数据
  // 首次就绪时补一次（M4：冷缓存不能永远空选）。
  useEffect(() => {
    if (!open) {
      seededRef.current = false
      return
    }
    setSelectedIds([])
    setFocusText(initialFocus ?? '')
    setResponseLanguage(
      initialLanguage ?? (language.toLowerCase().startsWith('zh') ? 'zh' : 'en'),
    )
    setErrorCode(null)
    setSubmitting(false)
    seededRef.current = false
    idempotencyKeyRef.current = newIdempotencyKey()
    // 只在打开/初始入参变化时重置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId, initialFocus, initialLanguage, initialSourceIds])

  // 来源首次就绪时补默认选择；只 seed 一次，不覆盖用户后续手动勾选。
  useEffect(() => {
    if (!open || seededRef.current) return
    const eligibleIds = eligible.map(sourceIdOf).filter((id): id is string => id !== null)
    if (eligibleIds.length === 0) return
    const wanted = (initialSourceIds ?? [])
      .filter((id) => eligibleIds.includes(id))
      .slice(0, MIND_MAP_MAX_SOURCES)
    setSelectedIds(wanted.length > 0 ? wanted : eligibleIds.slice(0, MIND_MAP_MAX_SOURCES))
    seededRef.current = true
  }, [eligible, initialSourceIds, open])

  // 输入变化 = 新请求体，旧幂等键不得复用（重试同一载荷才复用）。
  useEffect(() => {
    idempotencyKeyRef.current = newIdempotencyKey()
  }, [selectedIds, focusText, responseLanguage, confirmedModelId])

  const localBlockedReason = useMemo<string | null>(() => {
    if (blockedReason !== undefined && blockedReason !== null && blockedReason.length > 0) {
      return blockedReason
    }
    if (!sourcesQuery.isSuccess) return t('research.mindMapWorkspace.read.readFailed')
    if (!canExecute || confirmedModelId === null) {
      return (modelBlockedReason?.length ?? 0) > 0
        ? modelBlockedReason
        : t('research.mindMapWorkspace.create.modelUnavailable')
    }
    if (eligible.length === 0) return t('research.mindMapWorkspace.create.noEligibleSources')
    if (selectedIds.length === 0) return t('research.mindMapWorkspace.create.noEligibleSources')
    if (selectedIds.length > MIND_MAP_MAX_SOURCES) {
      return t('research.mindMapWorkspace.create.sourceLimit')
    }
    return null
  }, [
    blockedReason,
    canExecute,
    confirmedModelId,
    eligible.length,
    modelBlockedReason,
    selectedIds.length,
    sourcesQuery.isSuccess,
    t,
  ])

  const toggleSource = (sourceId: string) => {
    setSelectedIds((current) =>
      current.includes(sourceId)
        ? current.filter((id) => id !== sourceId)
        : current.length >= MIND_MAP_MAX_SOURCES
          ? current
          : [...current, sourceId],
    )
  }

  const submit = async () => {
    if (submitting || localBlockedReason !== null || confirmedModelId === null) return
    setSubmitting(true)
    setErrorCode(null)
    const key = idempotencyKeyRef.current
    let dispatched = false
    const result = await runGuarded(
      async (modelId) => {
        dispatched = true
        const created = await jobsController.createMindMap({
          sourceIds: selectedIds,
          modelId,
          idempotencyKey: key,
          responseLanguage,
          focus: focusText.trim(),
        })
        if (!created.ok) {
          setErrorCode(created.code)
          return false
        }
        jobsController.registerJob?.(created.jobId)
        onCreated(created.jobId)
        onOpenChange(false)
        return true
      },
      { scopeLabel: t('research.mindMapWorkspace.create.sourceCount', { count: selectedIds.length }) },
    )
    setSubmitting(false)
    if (result !== true) {
      if (!dispatched) idempotencyKeyRef.current = newIdempotencyKey()
      return
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-lg"
        data-testid="rdlens-mind-map-create-dialog"
        aria-describedby="rdlens-mind-map-create-description"
      >
        <DialogHeader>
          <DialogTitle>{t('research.mindMapWorkspace.create.dialogTitle')}</DialogTitle>
          <DialogDescription id="rdlens-mind-map-create-description">
            {t('research.mindMapWorkspace.create.dialogDescription')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-xs font-medium" id="rdlens-mind-map-create-sources-label">
              {t('research.mindMapWorkspace.create.sourcesLabel')}
            </p>
            {sourcesQuery.isLoading ? (
              <p className="text-xs" role="status">
                {t('research.mindMapWorkspace.create.sourcesLoading')}
              </p>
            ) : sourcesQuery.isError ? (
              <p className="text-xs" role="alert" data-testid="rdlens-mind-map-create-sources-error">
                {t('research.mindMapWorkspace.read.readFailed')}
              </p>
            ) : sources.length === 0 ? (
              <p className="text-xs" role="status" data-testid="rdlens-mind-map-create-sources-empty">
                {t('research.mindMapWorkspace.create.noSources')}
              </p>
            ) : (
              <ul
                className="max-h-56 space-y-1 overflow-y-auto rounded border p-2"
                style={{ borderColor: 'var(--rdlens-line)' }}
                aria-labelledby="rdlens-mind-map-create-sources-label"
              >
                {sources.map((source) => {
                  const sourceId = sourceIdOf(source)
                  const selectable = sourceId !== null && isSelectable(source)
                  const checked = sourceId !== null && selectedIds.includes(sourceId)
                  const unavailableReason =
                    source.status === 'ready' || source.status === 'stale'
                      ? null
                      : t('research.mindMapWorkspace.create.sourceUnavailable')
                  return (
                    <li key={sourceId ?? `${source.document_id}:${source.document_version}`}>
                      <label
                        className="flex cursor-pointer items-start gap-2 text-xs"
                        style={{
                          color: selectable ? undefined : 'var(--rdlens-ink-muted)',
                          cursor: selectable ? 'pointer' : 'not-allowed',
                        }}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={!selectable}
                          aria-label={researchSourceTitle(source)}
                          onCheckedChange={() => {
                            if (selectable && sourceId !== null) toggleSource(sourceId)
                          }}
                        />
                        <span className="min-w-0 flex-1 break-words">
                          {researchSourceTitle(source)}
                          {unavailableReason !== null ? (
                            <span className="ml-1">· {unavailableReason}</span>
                          ) : null}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
            <p className="text-xs" data-testid="rdlens-mind-map-create-source-count">
              {t('research.mindMapWorkspace.create.sourceCount', { count: selectedIds.length })}
            </p>
          </div>

          <label className="block space-y-1 text-xs" htmlFor="rdlens-mind-map-create-focus">
            <span>{t('research.mindMapWorkspace.create.focusLabel')}</span>
            <input
              id="rdlens-mind-map-create-focus"
              data-testid="rdlens-mind-map-create-focus"
              className="block w-full rounded border bg-transparent px-2 py-1 text-sm"
              style={{ borderColor: 'var(--rdlens-line)' }}
              value={focusText}
              placeholder={t('research.mindMapWorkspace.create.focusPlaceholder')}
              disabled={submitting}
              onChange={(event) => setFocusText(event.target.value)}
            />
          </label>

          <label className="block space-y-1 text-xs" htmlFor="rdlens-mind-map-create-language">
            <span>{t('research.mindMapWorkspace.create.languageLabel')}</span>
            <select
              id="rdlens-mind-map-create-language"
              data-testid="rdlens-mind-map-create-language"
              className="block w-full rounded border bg-transparent px-2 py-1 text-sm"
              style={{ borderColor: 'var(--rdlens-line)' }}
              value={responseLanguage}
              disabled={submitting}
              onChange={(event) => setResponseLanguage(event.target.value === 'en' ? 'en' : 'zh')}
            >
              <option value="zh">{t('research.mindMapWorkspace.create.languageZh')}</option>
              <option value="en">{t('research.mindMapWorkspace.create.languageEn')}</option>
            </select>
          </label>

          <p className="text-xs" data-testid="rdlens-mind-map-create-model">
            {t('research.mindMapWorkspace.create.modelLabel')}：
            {confirmedModelId ?? t('research.mindMapWorkspace.create.modelMissing')}
          </p>

          {localBlockedReason !== null ? (
            <p
              className="text-xs"
              role="status"
              data-testid="rdlens-mind-map-create-dialog-blocked"
              style={{ color: 'var(--rdlens-ink-muted)' }}
            >
              {localBlockedReason}
            </p>
          ) : null}
          {errorCode !== null ? (
            <p
              className="text-xs"
              role="alert"
              data-testid="rdlens-mind-map-create-dialog-error"
              style={{ color: 'var(--rdlens-warning)' }}
            >
              {t(mindMapFailureKey(errorCode))}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="rdlens-mind-map-create-cancel"
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="rdlens-mind-map-create-submit"
            disabled={submitting || localBlockedReason !== null}
            title={localBlockedReason ?? undefined}
            onClick={() => void submit()}
          >
            {submitting
              ? t('research.mindMapWorkspace.create.generating')
              : t('research.mindMapWorkspace.create.label')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
