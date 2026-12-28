/**
 * ResearchGlobalModelBar 组件测试（Issue #243 GMOD-FE-01，评审 Minor-7）。
 *
 * RWV2-UIOPT-A（fork #57）：组件收敛为紧凑 Trigger + Popover 单一形态，
 * `layout` 参数删除。Trigger 是页面常驻摘要，只描述 **confirmed** 模型：
 * - Trigger 组成：confirmed display name（缺 display name 用 model ID）+
 *   显式 Local/External + 当前最高优先级状态；
 * - Trigger 永不读取 draft：draft 未保存时 Trigger 名称不变、仅状态行
 *   提示 Unsaved（计划 §6.3，防「未保存 draft 被当成正在使用」）；
 * - confirmed 模型从目录消失 → Trigger 显示原 ID + Unavailable，绝不因
 *   元数据缺失推断为 Local（不变量 7）；
 * - 未配置模型 → Trigger 显示 Select model，不出现虚假的 Local/External；
 * - 外发标识必须直接出现在 Trigger，不得只藏在 Tooltip/Popover 内
 *   （RWV2-42 D9/计划 §6.3）。
 *
 * 控件级行为（不变量 2/3/7、Admin readonly、Consent 入口）由 use
 * global-model-stub 替身隔离，用例先打开 Popover 再断言。
 *
 * #1731 LOW-2：fixture 使用新契约——provider_is_external 三态
 * （true/false/缺失=未知），不再用 data_egress 推断 external；
 * interactive_context_levels 不再含 workspace（Chat 入口契约仅 focused/document）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ResearchGlobalModelBar } from './ResearchGlobalModelBar'
import {
  GLOBAL_MODEL_STUB_ID,
  resetGlobalModelStub,
  setGlobalModelStub,
} from '@/test/global-model-stub'
import type { ResearchModelOption } from '@/lib/research/types'

vi.mock('@/lib/hooks/use-research-global-model')
vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

const MODELS: ResearchModelOption[] = [
  {
    model_id: GLOBAL_MODEL_STUB_ID,
    display_name: 'Local M',
    data_egress: false,
    provider_is_external: false,
    interactive_context_levels: ['focused', 'document'],
  },
  {
    model_id: 'm-other',
    display_name: 'Other M',
    data_egress: false,
    provider_is_external: false,
    interactive_context_levels: ['focused', 'document'],
  },
]

/** 打开紧凑 Trigger 的 Popover（控件只存在于浮层内）。 */
function openPopover() {
  fireEvent.click(screen.getByTestId('global-model-summary-trigger'))
}

describe('ResearchGlobalModelBar（RWV2-UIOPT-A 紧凑 Trigger）', () => {
  beforeEach(() => {
    resetGlobalModelStub()
  })

  it('Trigger 常驻：confirmed 模型名 + Local 标记；select 只在 Popover 内', () => {
    setGlobalModelStub({
      models: MODELS,
      confirmedModelId: GLOBAL_MODEL_STUB_ID,
      draftModelId: GLOBAL_MODEL_STUB_ID,
    })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('Local M')
    expect(trigger.textContent).toContain('research.globalModel.local')
    // 控件收进 Popover，不在页面流中
    expect(screen.queryByTestId('global-model-select')).toBeNull()
    openPopover()
    expect(screen.getByTestId('global-model-select')).toBeTruthy()
  })

  it('Trigger 永远显示 confirmed；draft 改动后名称不变且出现 Unsaved 状态（不变量 2）', () => {
    setGlobalModelStub({
      models: MODELS,
      confirmedModelId: GLOBAL_MODEL_STUB_ID,
      draftModelId: 'm-other',
    })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('Local M')
    // draft（Other M）绝不出现在摘要里
    expect(trigger.textContent).not.toContain('Other M')
    expect(trigger.textContent).toContain('research.globalModel.draftUnsaved')
  })

  it('confirmed 从目录消失 → Trigger 显示原 ID + Unavailable，不误标 Local（不变量 7）', () => {
    setGlobalModelStub({ confirmedModelId: 'm-gone' })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('m-gone')
    expect(trigger.textContent).toContain('research.globalModel.unavailable')
    // 元数据缺失不得推断部署身份
    expect(trigger.textContent).not.toContain('research.globalModel.local')
    expect(trigger.textContent).not.toContain('research.globalModel.external')
  })

  it('External 模型在 Trigger 直接显示 External（外发标识不藏进 Popover）', () => {
    const external: ResearchModelOption[] = [
      {
        model_id: 'm-ext',
        display_name: 'Ext M',
        data_egress: true,
        provider_is_external: true,
        interactive_context_levels: ['focused', 'document'],
      },
    ]
    setGlobalModelStub({
      models: external,
      confirmedModelId: 'm-ext',
      draftModelId: 'm-ext',
    })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('Ext M')
    expect(trigger.textContent).toContain('research.globalModel.external')
    expect(trigger.textContent).not.toContain('research.globalModel.local')
  })

  it('未配置模型 → Trigger 显示 Select model，不出现虚假 Local/External', () => {
    setGlobalModelStub({ confirmedModelId: null, draftModelId: null })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('research.globalModel.placeholder')
    expect(trigger.textContent).not.toContain('research.globalModel.local')
    expect(trigger.textContent).not.toContain('research.globalModel.external')
  })

  it('未配置模型时首次保存失败：Save failed 仍直接上 Trigger（评审 L1：不只藏在 Popover）', () => {
    setGlobalModelStub({ confirmedModelId: null, draftModelId: null, saveModelError: 'boom' })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('research.globalModel.saveFailed')
    expect(trigger.textContent).toContain('research.globalModel.placeholder')
  })

  it('目录加载中不把暂未命中的 confirmed 误标 Unavailable（评审 L4：等目录落地再判定）', () => {
    setGlobalModelStub({ confirmedModelId: 'm-gone', isLoadingModel: true })
    render(<ResearchGlobalModelBar />)

    const trigger = screen.getByTestId('global-model-summary-trigger')
    // 名称槽仍显示原 ID（真实已确认值），但不抢在目录之前断言 Unavailable
    expect(trigger.textContent).toContain('m-gone')
    expect(trigger.textContent).not.toContain('research.globalModel.unavailable')
    // 加载结束后目录无此模型 → Unavailable 正常出现
    cleanup()
    resetGlobalModelStub()
    setGlobalModelStub({ confirmedModelId: 'm-gone' })
    render(<ResearchGlobalModelBar />)
    expect(screen.getByTestId('global-model-summary-trigger').textContent).toContain(
      'research.globalModel.unavailable',
    )
  })

  it('Trigger 长文本视觉截断且完整名称经 title 保留（评审 L3）', () => {
    setGlobalModelStub({
      models: MODELS,
      confirmedModelId: GLOBAL_MODEL_STUB_ID,
      draftModelId: GLOBAL_MODEL_STUB_ID,
    })
    render(<ResearchGlobalModelBar />)

    expect(screen.getByTestId('global-model-summary-trigger')).toHaveAttribute('title', 'Local M')
    expect(screen.getByTestId('global-model-summary-name')).toHaveClass('truncate')
  })

  it('已保存模型从目录消失时在 Popover 内保留为 unavailable 条目并置顶（不变量 7）', () => {
    setGlobalModelStub({ confirmedModelId: 'm-gone' })
    render(<ResearchGlobalModelBar />)
    openPopover()

    const select = screen.getByTestId('global-model-select') as HTMLSelectElement
    const values = Array.from(select.options).map((option) => option.value)
    // placeholder 后的首位是消失模型（不可用），绝不自动改选
    expect(values[1]).toBe('m-gone')
    expect(select.value).toBe('m-gone')
    // 状态行提示不可用
    expect(screen.getByTestId('global-model-status').textContent).toContain(
      'research.globalModel.unavailable',
    )
  })

  it('无已保存偏好时保持空选，不自动选中第一个模型（不变量 7）', () => {
    setGlobalModelStub({ confirmedModelId: null, draftModelId: null })
    render(<ResearchGlobalModelBar />)
    openPopover()

    const select = screen.getByTestId('global-model-select') as HTMLSelectElement
    expect(select.value).toBe('')
    expect(screen.getByTestId('global-model-status').textContent).toContain(
      'research.globalModel.selectModelHint',
    )
    // 未选择时保存不可用
    expect((screen.getByTestId('global-model-save') as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('draft 与 confirmed 不一致时提示「尚未保存」且保存可用（不变量 2）', () => {
    setGlobalModelStub({ models: MODELS, draftModelId: 'm-other' })
    render(<ResearchGlobalModelBar />)
    openPopover()

    const select = screen.getByTestId('global-model-select') as HTMLSelectElement
    expect(select.value).toBe('m-other')
    expect(screen.getByTestId('global-model-status').textContent).toContain(
      'research.globalModel.draftUnsaved',
    )
    expect((screen.getByTestId('global-model-save') as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('Admin readonly 禁用全部控件并提示', () => {
    setGlobalModelStub({ blockedReason: 'admin-readonly' })
    render(<ResearchGlobalModelBar />)
    openPopover()

    const select = screen.getByTestId('global-model-select') as HTMLSelectElement
    const save = screen.getByTestId('global-model-save') as HTMLButtonElement
    const clear = screen.getByTestId('global-model-clear') as HTMLButtonElement
    expect(select.disabled).toBe(true)
    expect(save.disabled).toBe(true)
    expect(clear.disabled).toBe(true)
    expect(screen.getByTestId('global-model-status').textContent).toContain(
      'research.globalModel.adminReadonly',
    )
  })

  it('保存中冻结控件（不变量 3）', () => {
    setGlobalModelStub({ isSavingModel: true })
    render(<ResearchGlobalModelBar />)
    openPopover()

    expect(
      (screen.getByTestId('global-model-select') as HTMLSelectElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('global-model-save') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(screen.getByTestId('global-model-status').textContent).toContain(
      'research.globalModel.saving',
    )
  })

  it('本地与外部模型身份在 Popover 下拉选项中显式标记（RWV2-42）', () => {
    const mixed: ResearchModelOption[] = [
      { model_id: 'm-loc', display_name: 'Local M', data_egress: false, provider_is_external: false },
      { model_id: 'm-ext', display_name: 'Ext M', data_egress: true, provider_is_external: true },
    ]
    setGlobalModelStub({
      models: mixed,
      confirmedModelId: 'm-ext',
      draftModelId: 'm-ext',
    })
    render(<ResearchGlobalModelBar />)
    openPopover()

    const select = screen.getByTestId('global-model-select') as HTMLSelectElement
    const text = Array.from(select.options).map((option) => option.textContent ?? '')
    // t() 在测试中映射为 key：断言组件选择正确文案 key，而非猜测语言
    const extOption = text.find((t) => t.startsWith('Ext M'))
    expect(extOption).toContain('research.globalModel.external')
    const locOption = text.find((t) => t.startsWith('Local M'))
    expect(locOption).toContain('research.globalModel.local')
  })

  it('R18：旧 consent 待确认不再提供外发确认入口或阻断状态', () => {
    const onRunGuarded = vi.fn()
    setGlobalModelStub({
      needsConsent: true,
      deferGuarded: true,
      onRunGuarded,
    })
    render(<ResearchGlobalModelBar />)
    openPopover()

    expect(screen.queryByTestId('global-model-consent')).toBeNull()
    expect(screen.queryByTestId('global-model-status')).toBeNull()
  })

  it('#1731 HIGH-5：缺 provider_is_external 的模型不标 Local/External（未知态不误标）', () => {
    const unknown: ResearchModelOption[] = [
      { model_id: 'm-unknown', display_name: 'Unknown M', data_egress: false },
    ]
    setGlobalModelStub({
      models: unknown,
      confirmedModelId: 'm-unknown',
      draftModelId: 'm-unknown',
    })
    render(<ResearchGlobalModelBar />)
    const trigger = screen.getByTestId('global-model-summary-trigger')
    expect(trigger.textContent).toContain('Unknown M')
    expect(trigger.textContent).not.toContain('research.globalModel.local')
    expect(trigger.textContent).not.toContain('research.globalModel.external')
    expect(screen.queryByTestId('global-model-summary-visibility')).toBeNull()
  })

  it('#1766：模型详情不展示模型窗口/已验证窗口/预算方式（窗口信息缺席断言）', () => {
    // 目录即使携带窗口/预算事实，模型详情也不得展示；用哨兵值验证不借用目录值。
    const withWindowMetadata: ResearchModelOption[] = [
      {
        model_id: GLOBAL_MODEL_STUB_ID,
        display_name: 'Local M',
        data_egress: false,
        provider_is_external: false,
        interactive_context_levels: ['focused', 'document'],
        context_window: 987654,
        interactive_input_cap: 123456,
      },
    ]
    setGlobalModelStub({
      models: withWindowMetadata,
      confirmedModelId: GLOBAL_MODEL_STUB_ID,
      draftModelId: GLOBAL_MODEL_STUB_ID,
    })
    const { container } = render(<ResearchGlobalModelBar />)
    openPopover()

    // 先证明 Trigger 与详情弹层已真实渲染且常规内容在位，缺席断言不是对空 DOM 取样。
    const trigger = screen.getByTestId('global-model-summary-trigger')
    const popover = screen.getByTestId('global-model-popover')
    expect(trigger.textContent).toContain('Local M')
    expect(popover.textContent).toContain('research.globalModel.label')
    const select = screen.getByTestId('global-model-select') as HTMLSelectElement
    const optionTexts = Array.from(select.options).map((option) => option.textContent)
    // 普通模型名与 Local 标记保留，不误伤合理文案。
    expect(optionTexts).toContain('Local M (research.globalModel.local)')
    expect(screen.getByTestId('global-model-save')).toBeTruthy()
    expect(screen.getByTestId('global-model-clear')).toBeTruthy()

    // Trigger（container）与弹层（Portal 到 body）的渲染文本合并检查。
    const text = `${trigger.textContent ?? ''}\n${popover.textContent ?? ''}`
    // 模型窗口 / 已验证窗口 / 预算方式相关 i18n key 不得出现（测试中 t() 映射为 key）。
    for (const key of [
      'research.target.composer.contextLevel.plan.window',
      'research.target.composer.contextLevel.plan.verifiedWindow',
      'research.target.composer.contextLevel.plan.budget',
      'research.capacity.window',
      'research.capacity.verifiedWindow',
      'research.capacity.budgetMethod',
    ]) {
      expect(text).not.toContain(key)
    }
    // 即便未来改用真实译文或硬编码文案，也不得出现这些用户可见标签。
    for (const label of [
      '模型窗口',
      '已验证窗口',
      '预算方式',
      'Model window',
      'Verified window',
      'Budget method',
    ]) {
      expect(text).not.toContain(label)
    }
    // 目录事实里的窗口/预算数值（哨兵）不得出现在模型详情。
    expect(text).not.toContain('987654')
    expect(text).not.toContain('123456')
    // 窗口/预算计划区对应的 data-testid 与 data-plan-* 标记同样缺席。
    for (const root of [container, popover]) {
      expect(root.querySelector('[data-testid="rdlens-target-context-plan"]')).toBeNull()
      expect(
        root.querySelector('[data-testid="rdlens-target-context-plan-window"]'),
      ).toBeNull()
      expect(
        root.querySelector('[data-testid="rdlens-target-context-plan-verified-window"]'),
      ).toBeNull()
      expect(
        root.querySelector('[data-testid="rdlens-target-context-plan-budget"]'),
      ).toBeNull()
      expect(root.querySelector('[data-plan-window]')).toBeNull()
      expect(root.querySelector('[data-plan-budget]')).toBeNull()
    }
  })
})
