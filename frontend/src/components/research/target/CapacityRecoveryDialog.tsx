'use client'

import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { X } from 'lucide-react'
import { useTranslation } from '@/lib/hooks/use-translation'
import type { PreflightAction, ReadingPlanMissing } from '@/lib/research/chat-preflight'
import {
  CapacityRecoveryActions,
  type CapacityRecoveryActionModelOption,
} from './CapacityRecoveryActions'

/** Dialog explanation variant: over-limit (default), missing required sources, or service rejection. */
export type CapacityRecoveryDescription = 'default' | 'missingRequired' | 'serviceRejected'

/** One source row offered for temporary selection inside the capacity recovery dialog. */
export interface CapacityRecoverySourceRow {
  readonly sourceId: string
  readonly label: string
  readonly tokens: number | null
  readonly checked: boolean
}

export interface CapacityRecoveryDialogProps {
  readonly open: boolean
  readonly description?: CapacityRecoveryDescription
  readonly unit: string | null
  readonly requiredInput: number | null
  readonly inputBudget: number | null
  readonly reduceBy: number | null
  readonly sources: readonly CapacityRecoverySourceRow[]
  readonly missing: readonly ReadingPlanMissing[]
  /** Latest preflight for the temporary selection is in flight. */
  readonly checking: boolean
  /** Latest preflight for the temporary selection failed or was malformed. */
  readonly failed: boolean
  /** No preflight diagnostic exists yet for the temporary selection. */
  readonly notChecked: boolean
  /** Contextual hint, e.g. why "Apply and send" stays disabled. */
  readonly hint: string | null
  /** Latest preflight fit and all required sources are present. */
  readonly applyEnabled: boolean
  readonly applying?: boolean
  /** #1768 PR7：诊断允许的动作集合（缺省为空 → 动作区只渲染禁用态）。 */
  readonly actions?: readonly PreflightAction[]
  /** 已合并 displayName/inputBudget 的候选模型（来源仅 fitting_models）。 */
  readonly modelOptions?: readonly CapacityRecoveryActionModelOption[]
  readonly selectedModelId?: string | null
  readonly onSelectModel?: (modelId: string) => void
  readonly switchEnabled?: boolean
  readonly onSwitchModelAndSend?: () => void
  readonly newConversationEnabled?: boolean
  readonly onNewConversation?: () => void
  readonly showReferenceHint?: boolean
  readonly modelError?: string | null
  readonly onToggleSource: (sourceId: string) => void
  readonly onApply: () => void
  readonly onEditQuestion: () => void
  readonly onCancel: () => void
}

const noop = (): void => {}

const formatTokens = (value: number | null, unit: string): string | null =>
  value === null ? null : `${value.toLocaleString('en-US')} ${unit}`

/** Wire units are machine tokens (`estimated_input_tokens`); never show them raw. */
const resolveUnitLabel = (unit: string | null, fallback: string): string =>
  unit === null || unit === '' || unit === 'estimated_input_tokens' ? fallback : unit

/** Capacity recovery dialog: over-limit explanation, per-source cost, temporary selection and apply. */
export function CapacityRecoveryDialog({
  open,
  description = 'default',
  unit,
  requiredInput,
  inputBudget,
  reduceBy,
  sources,
  missing,
  checking,
  failed,
  notChecked,
  hint,
  applyEnabled,
  applying = false,
  actions = [],
  modelOptions = [],
  selectedModelId = null,
  onSelectModel,
  switchEnabled = false,
  onSwitchModelAndSend,
  newConversationEnabled = false,
  onNewConversation,
  showReferenceHint = false,
  modelError = null,
  onToggleSource,
  onApply,
  onEditQuestion,
  onCancel,
}: CapacityRecoveryDialogProps) {
  const { t } = useTranslation()
  const unitLabel = resolveUnitLabel(unit, t('research.target.autoReading.unit.tokens'))
  const requiredText = formatTokens(requiredInput, unitLabel)
  const budgetText = formatTokens(inputBudget, unitLabel)
  const reduceText = formatTokens(reduceBy, unitLabel)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
    >
      <DialogContent data-testid="rdlens-capacity-recovery-dialog" showCloseButton={false}>
        <DialogClose
          type="button"
          data-testid="rdlens-capacity-close"
          aria-label={t('research.target.capacityRecovery.close')}
          className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </DialogClose>
        <DialogHeader>
          <DialogTitle>{t('research.target.capacityRecovery.title')}</DialogTitle>
          <DialogDescription>
            {t(
              description === 'missingRequired'
                ? 'research.target.capacityRecovery.description.missingRequired'
                : description === 'serviceRejected'
                  ? 'research.target.capacityRecovery.description.serviceRejected'
                  : 'research.target.capacityRecovery.description.default',
            )}
          </DialogDescription>
        </DialogHeader>

        <dl className="grid grid-cols-3 gap-2 text-sm">
          <div>
            <dt className="text-muted-foreground">{t('research.target.capacityRecovery.requiredLabel')}</dt>
            <dd data-testid="rdlens-capacity-required">{requiredText ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('research.target.capacityRecovery.budgetLabel')}</dt>
            <dd data-testid="rdlens-capacity-budget">{budgetText ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('research.target.capacityRecovery.reduceByLabel')}</dt>
            <dd data-testid="rdlens-capacity-reduce-by">{reduceText ?? '—'}</dd>
          </div>
        </dl>

        {missing.length > 0 ? (
          <section className="space-y-1">
            <h3 className="text-sm font-medium">{t('research.target.capacityRecovery.missingTitle')}</h3>
            <ul data-testid="rdlens-capacity-missing" className="space-y-1 text-sm">
              {missing.map((item, index) => (
                <li key={`${item.source_id ?? 'unknown'}-${index}`} data-testid="rdlens-capacity-missing-item">
                  <span>{item.label ?? t('research.target.autoReading.missing.unknownSource')}</span>
                  {item.reason !== null && item.reason !== '' ? (
                    <span className="text-muted-foreground"> — {item.reason}</span>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              {t('research.target.autoReading.missing.hint')}
            </p>
          </section>
        ) : null}

        <section className="space-y-1">
          <h3 className="text-sm font-medium">{t('research.target.capacityRecovery.sourcesTitle')}</h3>
          <p className="text-xs text-muted-foreground">
            {t('research.target.capacityRecovery.sourcesHint')}
          </p>
          <div role="group" aria-label={t('research.target.capacityRecovery.bySourceTitle')}>
            <ul data-testid="rdlens-capacity-sources" className="max-h-48 space-y-1 overflow-y-auto text-sm">
              {sources.map((row) => {
                const costText =
                  row.tokens === null
                    ? t('research.target.autoReading.sourceCostUnknown')
                    : t('research.target.autoReading.sourceCost', {
                        tokens: row.tokens.toLocaleString('en-US'),
                        unit: unitLabel,
                      })
                return (
                  <li
                    key={row.sourceId}
                    data-testid="rdlens-capacity-source-row"
                    className="flex items-center gap-2"
                  >
                    <Checkbox
                      checked={row.checked}
                      disabled={applying}
                      onCheckedChange={() => onToggleSource(row.sourceId)}
                      aria-label={row.label}
                      data-testid={`rdlens-capacity-source-${row.sourceId}`}
                    />
                    <span className="min-w-0 flex-1 truncate">{row.label}</span>
                    <span
                      data-testid={`rdlens-capacity-cost-${row.sourceId}`}
                      className="shrink-0 text-xs text-muted-foreground"
                    >
                      {costText}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        </section>

        <div className="space-y-1 text-sm" aria-live="polite">
          {checking ? (
            <p data-testid="rdlens-capacity-checking" role="status">
              {t('research.target.capacityRecovery.checking')}
            </p>
          ) : null}
          {!checking && failed ? (
            <p data-testid="rdlens-capacity-failed" role="alert" className="text-destructive">
              {t('research.target.capacityRecovery.preflightFailed')}
            </p>
          ) : null}
          {!checking && !failed && notChecked ? (
            <p data-testid="rdlens-capacity-not-checked" className="text-muted-foreground">
              {t('research.target.capacityRecovery.notEstimated')}
            </p>
          ) : null}
          {!checking && !failed && hint !== null ? (
            <p data-testid="rdlens-capacity-hint" className="text-muted-foreground">
              {hint}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            data-testid="rdlens-capacity-cancel"
            onClick={onCancel}
          >
            {t('research.target.capacityRecovery.cancel')}
          </Button>
          <CapacityRecoveryActions
            actions={actions}
            checking={checking}
            failed={failed}
            applying={applying}
            applyEnabled={applyEnabled}
            onApply={onApply}
            modelCandidates={modelOptions}
            selectedModelId={selectedModelId}
            onSelectModel={onSelectModel ?? noop}
            switchEnabled={switchEnabled}
            onSwitchModelAndSend={onSwitchModelAndSend ?? noop}
            newConversationEnabled={newConversationEnabled}
            onNewConversation={onNewConversation ?? noop}
            showReferenceHint={showReferenceHint}
            onEditQuestion={onEditQuestion}
            error={modelError}
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
