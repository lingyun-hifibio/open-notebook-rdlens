'use client'

import { useEffect, useId, useMemo, useState } from 'react'

import { useTranslation } from '@/lib/hooks/use-translation'
import {
  NOTE_CONTEXT_MAX_ATTEMPTS,
  isNoteContextHandoffEnabled,
  noteContextScopeLabelKey,
  noteContextStatusCopyKey,
} from '@/lib/research/note-context-handoff'
import type { NoteContextHandoffState } from '@/lib/research/conversation-machine'
import type { NoteContextSynthesisScope } from '@/lib/research/session-contract'
import type { EditorSnapshot } from '@/lib/research/types'

/** 与 `ResearchChatTurnStatus` 对齐（避免组件依赖 hook 模块）。 */
export type NoteContextTurnStatus = 'streaming' | 'reconnecting' | 'done' | 'error'

export interface NoteContextHandoffCardProps {
  /** P10 投影状态；null 表示该轮没有交接（零 DOM）。 */
  readonly handoff: NoteContextHandoffState | null
  readonly turnStatus: NoteContextTurnStatus
  /** 该轮的稳定错误码（C1 的 `context_limit_exceeded` 影响标题/说明）。 */
  readonly errorCode?: string | null
  /** 只有 live turn 允许兑换；历史轮只读展示 + 重新提交。 */
  readonly isCurrentTurn: boolean
  /** undefined = 宿主未接线；null = 已接线但无 global 会话。 */
  readonly editor?: EditorSnapshot | null
  readonly currentModelId?: string | null
  readonly modelLabel?: (modelId: string) => string
  /** 测试/宿主 seam；缺省读构建期 env。 */
  readonly enabled?: boolean
  /** false = 当前壳没有 P10 兑换 transport（只提示，不发请求）。 */
  readonly transportAvailable?: boolean
  readonly language?: string
  readonly onChooseScope: (scope: NoteContextSynthesisScope) => void
  readonly onOpenJob: (jobId: string, trigger: HTMLElement | null) => void
  readonly onResubmit: () => void
}

interface Gate {
  readonly key: string
  readonly vars?: Record<string, string | number>
}

/**
 * #144：量级行的紧凑格式（仅展示）。千位以下原样，千位以上 12.5k，
 * 百万以上 1.3M；整数去掉 `.0` 尾巴。
 */
function formatCompactCount(value: number): string {
  const units: ReadonlyArray<readonly [number, string]> = [
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'k'],
  ]
  for (const [size, suffix] of units) {
    if (Math.abs(value) >= size) {
      const rounded = Math.round((value / size) * 10) / 10
      const text = Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)
      return `${text}${suffix}`
    }
  }
  return String(value)
}

/**
 * #1500 P11：长笔记上下文交接卡。
 *
 * 只是 P10 状态的展示层——phase/尝试次数/错误码全部来自 `handoff`，
 * 本组件不做兑换决策。所有可操作入口在点击时调用宿主回调。
 */
export function NoteContextHandoffCard({
  handoff,
  turnStatus,
  errorCode = null,
  isCurrentTurn,
  editor = null,
  currentModelId = null,
  modelLabel,
  enabled,
  transportAvailable = true,
  language = 'en-US',
  onChooseScope,
  onOpenJob,
  onResubmit,
}: NoteContextHandoffCardProps) {
  const { t } = useTranslation()
  const titleId = useId()
  const confirmTitleId = useId()
  const on = enabled ?? isNoteContextHandoffEnabled()
  const projection = handoff?.projection ?? null
  const [selectedScope, setSelectedScope] =
    useState<NoteContextSynthesisScope>('relevant')
  const [confirmingAllSelected, setConfirmingAllSelected] = useState(false)

  const ref = projection?.ref ?? null
  useEffect(() => {
    if (!handoff) return
    const allAvailable =
      handoff.projection?.synthesisScopes.includes('all_selected') ?? false
    const chosen = handoff.chosenScope ?? 'relevant'
    // hard 档不提供 all_selected：即使旧状态残留该选择也回落到 relevant，
    // 避免禁用/不渲染的选项留下悬空选中态。
    setSelectedScope(chosen === 'all_selected' && !allAvailable ? 'relevant' : chosen)
    setConfirmingAllSelected(false)
    // 只在交接 ref 变化时重置：同一交接内 chosenScope 的后续更新
    // （例如兑换中）不应覆盖用户尚未提交的范围选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随投影 ref 重置
  }, [ref])

  const labelFor = useMemo(
    () => modelLabel ?? ((id: string) => id),
    [modelLabel],
  )
  const gate = useMemo<Gate | null>(() => {
    if (!handoff || !projection) return null
    if (handoff.protocolError) {
      return { key: 'research.noteContext.protocolError' }
    }
    if (!transportAvailable) {
      return { key: 'research.noteContext.transportUnavailable' }
    }
    if (!isCurrentTurn) return { key: 'research.noteContext.notCurrent' }
    if (turnStatus === 'streaming' || turnStatus === 'reconnecting') {
      return { key: 'research.noteContext.streamingHint' }
    }
    if (!editor || editor.loading || editor.saving) {
      return { key: 'research.noteContext.editorNotReady' }
    }
    if (
      editor.dirty ||
      editor.phase !== 'ready' ||
      editor.blocked ||
      editor.readOnly
    ) {
      return { key: 'research.noteContext.draftChanged' }
    }
    if (currentModelId === null) {
      return { key: 'research.noteContext.modelUnavailable' }
    }
    if (currentModelId !== projection.model.modelId) {
      return {
        key: 'research.noteContext.conflictModel',
        vars: { model: labelFor(projection.model.modelId) },
      } as Gate
    }
    if (handoff.attempts >= NOTE_CONTEXT_MAX_ATTEMPTS) {
      return {
        key: 'research.noteContext.attemptsExhausted',
        vars: { max: NOTE_CONTEXT_MAX_ATTEMPTS },
      } as Gate
    }
    return null
  }, [
    handoff,
    projection,
    isCurrentTurn,
    turnStatus,
    editor,
    transportAvailable,
    currentModelId,
    labelFor,
  ])

  if (!on || !handoff || !projection) return null
  if (handoff.phase === 'idle') return null

  const phase = handoff.phase
  const statusKey = noteContextStatusCopyKey(handoff)
  const notAccepted = errorCode === 'context_limit_exceeded'
  const exchanging = phase === 'exchanging'
  const canRetry =
    (phase === 'conflict' || phase === 'failed') &&
    handoff.protocolError === null &&
    handoff.lastError?.retryable === true &&
    handoff.attempts < NOTE_CONTEXT_MAX_ATTEMPTS
  const showScopePicker = phase === 'projected' || exchanging || canRetry
  const showSubmit = phase === 'projected' || exchanging
  const submitDisabled = exchanging || gate !== null
  const resubmitDisabled =
    turnStatus === 'streaming' || turnStatus === 'reconnecting'

  const title =
    phase === 'redeemed'
      ? t('research.noteContext.redeemedTitle')
      : phase === 'expired'
        ? t('research.noteContext.expiredTitle')
        : phase === 'conflict'
          ? t('research.noteContext.conflictTitle')
          : phase === 'unavailable'
            ? t('research.noteContext.unavailableTitle')
            : phase === 'failed'
              ? t(
                  statusKey ?? 'research.noteContext.failedGeneric',
                  statusKey === null || statusKey.endsWith('failedGeneric')
                    ? { code: handoff.lastError?.code ?? 'unknown' }
                    : undefined,
                )
              : t(
                  notAccepted
                    ? 'research.noteContext.notAcceptedTitle'
                    : 'research.noteContext.title',
                )

  const hint: string | null =
    phase === 'projected' || exchanging
      ? handoff.protocolError
        ? t('research.noteContext.protocolError')
        : notAccepted
          ? t('research.noteContext.notAcceptedHint')
          : t('research.noteContext.offerHint')
      : phase === 'expired'
        ? t('research.noteContext.expiredHint')
        : phase === 'conflict' || phase === 'unavailable'
          ? handoff.protocolError
            ? t('research.noteContext.protocolError')
            : t(
                statusKey ??
                  (phase === 'conflict'
                    ? 'research.noteContext.conflictScope'
                    : 'research.noteContext.unavailableHint'),
                {
                  code: handoff.lastError?.code ?? 'unknown',
                  model: labelFor(projection.model.modelId),
                },
              )
          : null

  const expiryText =
    projection.expiresAtMs === null
      ? projection.expiresAt
      : new Intl.DateTimeFormat(language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(projection.expiresAtMs)

  const allSelectedAvailable =
    projection.synthesisScopes.includes('all_selected')

  const chooseScope = () => {
    if (gate !== null || exchanging) return
    // soft 档全文覆盖是纯前端两段式：第一次点击只展开本地确认，
    // 不触发宿主回调；服务端不做手势校验。
    if (selectedScope === 'all_selected' && projection.requiresConfirmation) {
      setConfirmingAllSelected(true)
      return
    }
    onChooseScope(selectedScope)
  }

  const confirmAllSelected = () => {
    if (gate !== null || exchanging) return
    setConfirmingAllSelected(false)
    onChooseScope('all_selected')
  }

  const selectScope = (scope: NoteContextSynthesisScope) => {
    setSelectedScope(scope)
    setConfirmingAllSelected(false)
  }

  return (
    <div
      data-testid="chat-note-context-handoff"
      data-phase={phase}
      data-expires-at={projection.expiresAt}
      role="group"
      aria-labelledby={titleId}
      className="rounded-lg border border-sky-300/60 bg-sky-50/50 p-3 text-sm dark:border-sky-500/40 dark:bg-sky-950/20"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 id={titleId} className="font-medium text-foreground">
          {title}
        </h4>
        <span
          data-testid="chat-note-context-model"
          className="text-xs text-muted-foreground"
        >
          {t('research.noteContext.frozenModelLabel')}
          {' · '}
          <span data-testid="chat-note-context-model-name">
            {labelFor(projection.model.modelId)}
          </span>
        </span>
      </div>

      {hint !== null && (
        <p
          data-testid="chat-note-context-hint"
          className="mt-1 text-xs text-muted-foreground"
        >
          {hint}
        </p>
      )}

      <p
        data-testid="chat-note-context-magnitude"
        className="mt-1 text-xs text-muted-foreground"
      >
        {t('research.noteContext.magnitudeNotes', {
          count: projection.frozen.notes,
        })}
        {' · '}
        {t('research.noteContext.magnitudeChars', {
          count: projection.frozen.noteChars,
        })}
        {projection.estimatedCalls !== null ? (
          <>
            {' · '}
            {t('research.noteContext.estimateCalls', {
              count: projection.estimatedCalls,
            })}
          </>
        ) : null}
        {projection.estimatedNoteTokens !== null ? (
          <>
            {' · '}
            {t('research.noteContext.estimateTokens', {
              tokens: formatCompactCount(projection.estimatedNoteTokens),
            })}
          </>
        ) : null}
      </p>

      {projection.estimatedCallsWindow !== null ? (
        <p
          data-testid="chat-note-context-calls-window"
          data-window={projection.estimatedCallsWindow}
          className="mt-1 text-xs text-muted-foreground"
        >
          {t(
            projection.estimatedCallsWindow === 'model_declared'
              ? 'research.noteContext.callsWindowDeclared'
              : 'research.noteContext.callsWindowMeasured',
          )}
        </p>
      ) : null}

      {phase === 'projected' || exchanging || phase === 'redeemed' ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('research.noteContext.frozenModelHint')}
        </p>
      ) : null}

      {phase === 'projected' || exchanging ? (
        <p
          data-testid="chat-note-context-expiry"
          data-expires-at={projection.expiresAt}
          className="mt-1 text-xs text-muted-foreground"
        >
          {t('research.noteContext.expiresAt', { time: expiryText })}
        </p>
      ) : null}

      {phase === 'redeemed' ? (
        <div className="mt-2 space-y-1">
          <p className="text-xs text-muted-foreground">
            {t('research.noteContext.redeemedScope', {
              scope: t(
                noteContextScopeLabelKey(
                  projection.redemption.synthesisScope ?? 'relevant',
                ),
              ),
            })}
          </p>
          {handoff.jobId !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="chat-note-context-job"
                className="font-mono text-xs"
              >
                {t('research.noteContext.jobLabel')} <code>{handoff.jobId}</code>
              </span>
              <button
                type="button"
                data-testid="chat-note-context-open-job"
                className="text-xs font-medium text-sky-700 underline underline-offset-2 dark:text-sky-300"
                onClick={(event) => onOpenJob(handoff.jobId ?? '', event.currentTarget)}
              >
                {t('research.noteContext.openJob')}
              </button>
            </div>
          )}
        </div>
      ) : null}

      {showScopePicker ? (
        <fieldset
          className="mt-2 space-y-1"
          aria-label={t('research.noteContext.title')}
          disabled={exchanging}
        >
          {(['relevant', 'all_selected'] as const)
            .filter((scope) => scope === 'relevant' || allSelectedAvailable)
            .map((scope) => {
              const hintKey =
                scope === 'relevant'
                  ? 'research.noteContext.scopeRelevantHint'
                  : 'research.noteContext.scopeAllSelectedHint'
              return (
                <label
                  key={scope}
                  className="flex items-start gap-2 text-xs text-muted-foreground"
                >
                  <input
                    type="radio"
                    name={`note-context-scope-${projection.ref}`}
                    data-testid={`chat-note-context-scope-${
                      scope === 'relevant' ? 'relevant' : 'all-selected'
                    }`}
                    checked={selectedScope === scope}
                    onChange={() => selectScope(scope)}
                  />
                  <span>
                    <span className="font-medium text-foreground">
                      {t(noteContextScopeLabelKey(scope))}
                    </span>
                    {' — '}
                    {t(hintKey)}
                  </span>
                </label>
              )
            })}
          {!allSelectedAvailable && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {t('research.noteContext.scopeUnavailable')}
            </p>
          )}
        </fieldset>
      ) : null}

      {gate !== null && (showSubmit || canRetry) ? (
        <p
          data-testid="chat-note-context-gate"
          className="mt-2 text-xs text-amber-700 dark:text-amber-300"
        >
          {t(gate.key, gate.vars)}
        </p>
      ) : null}

      {showSubmit ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="chat-note-context-submit"
            className="rounded-md bg-sky-600 px-3 py-1 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
            disabled={submitDisabled}
            onClick={chooseScope}
          >
            {t(
              exchanging
                ? 'research.noteContext.exchanging'
                : 'research.noteContext.submit',
            )}
          </button>
          <button
            type="button"
            data-testid="chat-note-context-resubmit"
            className="text-xs font-medium text-muted-foreground underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={exchanging || resubmitDisabled}
            onClick={onResubmit}
          >
            {t('research.noteContext.resubmit')}
          </button>
        </div>
      ) : null}

      {confirmingAllSelected && (showSubmit || canRetry) ? (
        <div
          data-testid="chat-note-context-confirm"
          role="alertdialog"
          aria-labelledby={confirmTitleId}
          className="mt-2 rounded-md border border-amber-300/60 bg-amber-50/60 p-2 dark:border-amber-500/40 dark:bg-amber-950/20"
        >
          <p id={confirmTitleId} className="text-xs font-medium text-foreground">
            {t('research.noteContext.confirmAllSelectedTitle')}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('research.noteContext.confirmAllSelectedBody')}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="chat-note-context-confirm-continue"
              className="rounded-md bg-sky-600 px-3 py-1 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
              disabled={exchanging || gate !== null}
              onClick={confirmAllSelected}
            >
              {t('research.noteContext.confirmContinue')}
            </button>
            <button
              type="button"
              data-testid="chat-note-context-confirm-cancel"
              className="text-xs font-medium text-muted-foreground underline underline-offset-2"
              onClick={() => setConfirmingAllSelected(false)}
            >
              {t('research.noteContext.confirmCancel')}
            </button>
          </div>
        </div>
      ) : null}

      {phase === 'conflict' || phase === 'failed' ? (
        <p
          data-testid="chat-note-context-attempts"
          className="mt-2 text-xs text-muted-foreground"
        >
          {t('research.noteContext.attempts', {
            count: handoff.attempts,
            max: NOTE_CONTEXT_MAX_ATTEMPTS,
          })}
        </p>
      ) : null}

      {canRetry ? (
        <div className="mt-2 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="chat-note-context-retry"
              className="rounded-md bg-sky-600 px-3 py-1 text-xs font-medium text-white disabled:cursor-not-allowed disabled:opacity-50"
              disabled={gate !== null}
              onClick={chooseScope}
            >
              {t('research.noteContext.retry')}
            </button>
            <button
              type="button"
              data-testid="chat-note-context-resubmit"
              className="text-xs font-medium text-muted-foreground underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={resubmitDisabled}
              onClick={onResubmit}
            >
              {t('research.noteContext.resubmit')}
            </button>
          </div>
        </div>
      ) : null}

      {phase === 'expired' || phase === 'conflict' || phase === 'unavailable' || phase === 'failed' ? (
        !canRetry && phase !== 'expired' ? (
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              data-testid="chat-note-context-resubmit"
              className="text-xs font-medium text-muted-foreground underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={resubmitDisabled}
              onClick={onResubmit}
            >
              {t('research.noteContext.resubmit')}
            </button>
          </div>
        ) : null
      ) : null}

      {phase === 'expired' ? (
        <div className="mt-2">
          <button
            type="button"
            data-testid="chat-note-context-resubmit"
            className="text-xs font-medium text-muted-foreground underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={resubmitDisabled}
            onClick={onResubmit}
          >
            {t('research.noteContext.resubmit')}
          </button>
        </div>
      ) : null}

      {projection.frozen.zeroSend ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('research.noteContext.zeroSend')}
        </p>
      ) : null}
    </div>
  )
}
