'use client'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import type { PreflightAction } from '@/lib/research/chat-preflight'

/** One candidate model offered by the capacity recovery actions (merged display name + budget). */
export interface CapacityRecoveryActionModelOption {
  readonly modelId: string
  readonly displayName: string | null
  readonly inputBudget: number | null
}

/**
 * #1768 PR7：容量恢复动作承载面。
 *
 * 纯受控、无内部状态、无副作用：只按 `actions` 与数据已证明的可用性渲染
 * 允许的动作（调整资料 / 编辑问题 / 切换模型 / 新对话），来源列表仍由
 * `CapacityRecoveryDialog` 承载；任何提交、保存与防重入都由 owner 负责。
 */
export interface CapacityRecoveryActionsProps {
  readonly actions: readonly PreflightAction[]
  readonly checking: boolean
  readonly failed: boolean
  readonly applying: boolean
  readonly applyEnabled: boolean
  readonly onApply: () => void
  readonly modelCandidates: readonly CapacityRecoveryActionModelOption[]
  readonly selectedModelId: string | null
  readonly onSelectModel: (modelId: string) => void
  readonly switchEnabled: boolean
  readonly onSwitchModelAndSend: () => void
  readonly newConversationEnabled: boolean
  readonly onNewConversation: () => void
  readonly showReferenceHint: boolean
  readonly onEditQuestion: () => void
  readonly error: string | null
}

export function CapacityRecoveryActions({
  actions,
  checking,
  failed,
  applying,
  applyEnabled,
  onApply,
  modelCandidates,
  selectedModelId,
  onSelectModel,
  switchEnabled,
  onSwitchModelAndSend,
  newConversationEnabled,
  onNewConversation,
  showReferenceHint,
  onEditQuestion,
  error,
}: CapacityRecoveryActionsProps) {
  const { t } = useTranslation()
  // 候选模型 radio 在 `failed` 时保持可点：owner 的 `selectAutoReadingModel`
  // 不拦截 failed，重选候选会发起新预检以重试；`applying`/`checking` 期间
  // 才禁用，避免在途提交/预检竞态。CTA 与其它按钮仍按各自门控在 failed 禁用。
  const candidateSelectionBlocked = applying || checking
  const interactionBlocked = applying || checking || failed
  const showSwitch = actions.includes('switch_model') && modelCandidates.length > 0
  const selectedCandidate =
    selectedModelId !== null &&
    modelCandidates.some((candidate) => candidate.modelId === selectedModelId)
  const showNewConversation =
    actions.includes('new_conversation') && newConversationEnabled

  return (
    <div data-testid="rdlens-capacity-actions" className="flex flex-col gap-2">
      {error !== null && error !== '' ? (
        <p
          data-testid="rdlens-capacity-action-error"
          role="alert"
          className="text-sm text-destructive"
        >
          {error}
        </p>
      ) : null}

      {showSwitch ? (
        <section className="space-y-1">
          <div
            role="radiogroup"
            aria-label={t('research.target.capacityRecovery.modelCandidates')}
            className="flex flex-wrap gap-2"
          >
            {modelCandidates.map((candidate) => {
              const checked = candidate.modelId === selectedModelId
              return (
                <button
                  key={candidate.modelId}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={candidateSelectionBlocked}
                  data-testid={`rdlens-capacity-switch-model-item-${candidate.modelId}`}
                  onClick={() => onSelectModel(candidate.modelId)}
                  className="rounded-[4px] border px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 aria-checked:border-primary"
                >
                  {candidate.displayName ?? candidate.modelId}
                </button>
              )
            })}
          </div>
          <Button
            type="button"
            variant="outline"
            data-testid="rdlens-capacity-switch-model"
            disabled={
              !switchEnabled ||
              applying ||
              checking ||
              failed ||
              selectedModelId === null ||
              !selectedCandidate
            }
            onClick={onSwitchModelAndSend}
          >
            {t('research.target.capacityRecovery.switchModel')}
          </Button>
        </section>
      ) : null}

      {showReferenceHint ? (
        <p
          data-testid="rdlens-capacity-reference-hint"
          className="text-xs text-muted-foreground"
        >
          {t('research.target.capacityRecovery.referenceHint')}
        </p>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        {showNewConversation ? (
          <Button
            type="button"
            variant="outline"
            data-testid="rdlens-capacity-new-conversation"
            disabled={interactionBlocked}
            onClick={onNewConversation}
          >
            {t('research.target.capacityRecovery.newConversation')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          data-testid="rdlens-capacity-edit-question"
          disabled={!actions.includes('edit_question') || applying}
          onClick={onEditQuestion}
        >
          {t('research.target.capacityRecovery.editQuestion')}
        </Button>
        <Button
          type="button"
          data-testid="rdlens-capacity-apply"
          disabled={
            !actions.includes('adjust_sources') ||
            !applyEnabled ||
            checking ||
            failed ||
            applying
          }
          onClick={onApply}
        >
          {t('research.target.capacityRecovery.apply')}
        </Button>
      </div>
    </div>
  )
}
