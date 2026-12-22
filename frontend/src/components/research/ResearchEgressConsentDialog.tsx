'use client'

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
import { useResearchGlobalModel } from '@/lib/hooks/use-research-global-model'
import { modelProviderIsExternal } from '@/lib/research/context-capabilities'

/**
 * Research 根级外发确认弹窗（Issue #243 GMOD-FE-01，计划 §6.8）。
 *
 * 全 Workspace 只有这一个确认入口，由 `useResearchGlobalModel` 的
 * single-flight guard 驱动：
 *
 * - 弹窗打开时执行体尚未调用，因此取消不可能残留 turn/job/loading/
 *   idempotency 状态（不变量 9）；
 * - 确认成功后 guard 用**调用时刻捕获的模型快照**执行原操作，不重新读取
 *   后来的全局模型（不变量 4）；
 * - 后端 dispatch gate 仍是最终权威——前端判断只决定是否先展示确认。
 * - RWV2-11（K5/K10）：Scope 行只在本笔派发登记了 Scope 摘要
 *   （`pendingScopeLabel` 非空）时展示——Search/Chat/Coverage/Compare
 *   派发可见；未登记派发（SourceChat/Insights/Transformation/模型条空操作）
 *   不显示，避免展示与派发无关的工作区范围。
 */
export function ResearchEgressConsentDialog() {
  const { t } = useTranslation()
  const {
    isConsentPromptOpen,
    isConsentInFlight,
    consentResponse,
    consentError,
    pendingScopeLabel,
    pendingModelId,
    models,
    confirmConsent,
    cancelConsent,
  } = useResearchGlobalModel()

  // RWV2-42：Model 行数据源 = 登记快照（pendingModelId），绝不读 live
  // confirmed——登记后当前模型被改时，弹窗仍展示将实际执行的模型。
  const pendingModel =
    pendingModelId === null ? null : (models.find((m) => m.model_id === pendingModelId) ?? null)

  // RWV2-42：Model 行文案。目录命中 → 名称(+provider) + Local/External
  // 身份；目录缺失/查询失败 → 仅 id + unavailable 标记（不猜测身份）。
  // LOW-4：身份三态只认 provider_is_external（R17）；未知不标 Local/External。
  // R18 下 Research 入口不再打开本弹窗（needsConsent 恒 false），此渲染仅保留
  // 旧入口兼容，不因旧 data_egress 语义阻断。
  const pendingModelExternal =
    pendingModel === null ? null : modelProviderIsExternal(pendingModel)
  const pendingModelIdentity =
    pendingModelExternal === true
      ? ` (${t('research.globalModel.external')})`
      : pendingModelExternal === false
        ? ` (${t('research.globalModel.local')})`
        : ''
  const modelLabel =
    pendingModelId === null
      ? null
      : pendingModel !== null
        ? `${pendingModel.display_name || pendingModel.model_id}${
            pendingModel.provider_id ? ` · ${pendingModel.provider_id}` : ''
          }${pendingModelIdentity}`
        : `${pendingModelId} (${t('research.globalModel.unavailable')})`

  return (
    <Dialog
      open={isConsentPromptOpen}
      onOpenChange={(open) => {
        // 关闭（含 Esc / 点击遮罩）等同取消：丢弃登记，不执行
        if (!open) cancelConsent()
      }}
    >
      <DialogContent data-testid="egress-consent-dialog">
        <DialogHeader>
          <DialogTitle>{t('research.consentTitle')}</DialogTitle>
          <DialogDescription>{t('research.consentIntro')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <div>
            <p className="font-medium">{t('research.consentDestinations')}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {(consentResponse?.required_scope.provider_destinations ?? []).map(
                (destination) => (
                  <li
                    key={destination.provider_id}
                    data-testid="egress-consent-destination"
                  >
                    {destination.provider_id} · {destination.api_base_url}
                  </li>
                ),
              )}
            </ul>
          </div>
          <div>
            <p className="font-medium">{t('research.consentCategories')}</p>
            <p
              className="mt-1 text-xs text-muted-foreground"
              data-testid="egress-consent-categories"
            >
              {(consentResponse?.required_scope.data_categories ?? []).join(', ')}
            </p>
          </div>
          {pendingScopeLabel !== null && (
            <div>
              <p className="font-medium">{t('research.consentScopeTitle')}</p>
              <p
                className="mt-1 text-xs text-muted-foreground"
                data-testid="egress-consent-scope"
              >
                {pendingScopeLabel}
              </p>
            </div>
          )}
          {modelLabel !== null && (
            <div>
              <p className="font-medium">{t('research.consentModelTitle')}</p>
              <p
                className="mt-1 text-xs text-muted-foreground"
                data-testid="egress-consent-model"
              >
                {modelLabel}
              </p>
            </div>
          )}
          <p
            className="text-xs text-muted-foreground"
            data-testid="egress-consent-embedding-note"
          >
            {t('research.consentEmbeddingLocal')}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('research.consentPreviewNote')}
          </p>
          {consentError && (
            <p
              className="text-xs font-medium text-destructive"
              role="alert"
              data-testid="egress-consent-error"
            >
              {t('research.globalModel.consentFailed')}
              {': '}
              {consentError}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={cancelConsent}
            disabled={isConsentInFlight}
            data-testid="egress-consent-cancel"
          >
            {t('research.consentCancel')}
          </Button>
          <Button
            onClick={() => void confirmConsent()}
            disabled={isConsentInFlight}
            data-testid="egress-consent-confirm"
          >
            {t('research.consentConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
