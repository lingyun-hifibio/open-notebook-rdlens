import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CapacityRecoveryDialog,
  type CapacityRecoveryDialogProps,
} from './CapacityRecoveryDialog'

// Interpolate the two parameterised keys the dialog actually renders so the
// localized unit label is observable (all other keys stay as their key text).
vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      if (key === 'research.target.autoReading.unit.tokens') return 'tokens'
      if (key === 'research.target.autoReading.sourceCost' && params) {
        return `${params.tokens} ${params.unit} estimated`
      }
      return key
    },
    language: 'en-US',
    setLanguage: vi.fn(),
  }),
}))

const baseProps = (
  overrides: Partial<CapacityRecoveryDialogProps> = {},
): CapacityRecoveryDialogProps => ({
  open: true,
  description: 'default',
  unit: 'tokens',
  requiredInput: 180000,
  inputBudget: 128000,
  reduceBy: 52000,
  sources: [
    { sourceId: 'src_a', label: 'Source A', tokens: 90000, checked: true },
    { sourceId: 'src_b', label: 'Source B', tokens: null, checked: true },
  ],
  missing: [],
  checking: false,
  failed: false,
  notChecked: false,
  hint: null,
  applyEnabled: true,
  actions: ['adjust_sources', 'switch_model', 'edit_question', 'new_conversation'],
  modelOptions: [
    { modelId: 'model_2', displayName: 'Model Two', inputBudget: 180000 },
    { modelId: 'model_3', displayName: null, inputBudget: null },
  ],
  selectedModelId: 'model_2',
  onSelectModel: vi.fn(),
  switchEnabled: true,
  onSwitchModelAndSend: vi.fn(),
  newConversationEnabled: true,
  onNewConversation: vi.fn(),
  showReferenceHint: false,
  modelError: null,
  onToggleSource: vi.fn(),
  onApply: vi.fn(),
  onEditQuestion: vi.fn(),
  onCancel: vi.fn(),
  ...overrides,
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('CapacityRecoveryDialog', () => {
  it('renders the over-limit explanation, required/budget/reduce numbers and per-source cost', () => {
    render(<CapacityRecoveryDialog {...baseProps()} />)

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('data-testid', 'rdlens-capacity-recovery-dialog')
    expect(screen.getByText('research.target.capacityRecovery.title')).toBeInTheDocument()
    expect(
      screen.getByText('research.target.capacityRecovery.description.default'),
    ).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-required')).toHaveTextContent('180,000 tokens')
    expect(screen.getByTestId('rdlens-capacity-budget')).toHaveTextContent('128,000 tokens')
    expect(screen.getByTestId('rdlens-capacity-reduce-by')).toHaveTextContent('52,000 tokens')

    const rows = screen.getAllByTestId('rdlens-capacity-source-row')
    expect(rows).toHaveLength(2)
    expect(screen.getByTestId('rdlens-capacity-cost-src_a')).toHaveTextContent(
      '90,000 tokens estimated',
    )
    // tokens: null（未知）明确显示“无法估算”文案，不留空白或 0。
    expect(screen.getByTestId('rdlens-capacity-cost-src_b')).toHaveTextContent(
      'research.target.autoReading.sourceCostUnknown',
    )
    expect(screen.getByTestId('rdlens-capacity-cost-src_b')).not.toHaveTextContent('0')
    expect(screen.getByRole('checkbox', { name: 'Source A' })).toHaveAttribute(
      'data-state',
      'checked',
    )
  })

  it('keeps unknown numbers blank-safe and shows them as em dash when null', () => {
    render(
      <CapacityRecoveryDialog
        {...baseProps({ requiredInput: null, inputBudget: null, reduceBy: null })}
      />,
    )
    expect(screen.getByTestId('rdlens-capacity-required')).toHaveTextContent('—')
    expect(screen.getByTestId('rdlens-capacity-budget')).toHaveTextContent('—')
    expect(screen.getByTestId('rdlens-capacity-reduce-by')).toHaveTextContent('—')
  })

  it('never shows the wire machine unit and renders the localized token label everywhere', () => {
    const { rerender } = render(
      <CapacityRecoveryDialog {...baseProps({ unit: 'estimated_input_tokens' })} />,
    )
    expect(screen.getByTestId('rdlens-capacity-required')).toHaveTextContent('180,000 tokens')
    expect(screen.getByTestId('rdlens-capacity-budget')).toHaveTextContent('128,000 tokens')
    expect(screen.getByTestId('rdlens-capacity-reduce-by')).toHaveTextContent('52,000 tokens')
    expect(screen.getByTestId('rdlens-capacity-cost-src_a')).toHaveTextContent(
      '90,000 tokens estimated',
    )
    expect(document.body).not.toHaveTextContent('estimated_input_tokens')

    rerender(<CapacityRecoveryDialog {...baseProps({ unit: null })} />)
    expect(screen.getByTestId('rdlens-capacity-required')).toHaveTextContent('180,000 tokens')
    expect(screen.getByTestId('rdlens-capacity-cost-src_a')).toHaveTextContent(
      '90,000 tokens estimated',
    )

    rerender(<CapacityRecoveryDialog {...baseProps({ unit: 'custom_units' })} />)
    expect(screen.getByTestId('rdlens-capacity-required')).toHaveTextContent('180,000 custom_units')
    expect(screen.getByTestId('rdlens-capacity-cost-src_a')).toHaveTextContent(
      '90,000 custom_units estimated',
    )
  })

  it('calls onToggleSource with the source id when a source checkbox is toggled', () => {
    const onToggleSource = vi.fn()
    render(<CapacityRecoveryDialog {...baseProps({ onToggleSource })} />)

    fireEvent.click(screen.getByTestId('rdlens-capacity-source-src_a'))
    expect(onToggleSource).toHaveBeenCalledTimes(1)
    expect(onToggleSource).toHaveBeenCalledWith('src_a')

    fireEvent.click(screen.getByTestId('rdlens-capacity-source-src_b'))
    expect(onToggleSource).toHaveBeenLastCalledWith('src_b')
  })

  it.each([
    ['missingRequired', 'description.missingRequired'],
    ['serviceRejected', 'description.serviceRejected'],
  ] as const)('renders the %s description variant', (description, keySuffix) => {
    render(<CapacityRecoveryDialog {...baseProps({ description })} />)
    expect(
      screen.getByText(`research.target.capacityRecovery.${keySuffix}`),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('research.target.capacityRecovery.description.default'),
    ).not.toBeInTheDocument()
  })

  it('renders missing required sources with label and reason and hides the section when empty', () => {
    const { rerender } = render(<CapacityRecoveryDialog {...baseProps()} />)
    expect(screen.queryByTestId('rdlens-capacity-missing')).not.toBeInTheDocument()

    rerender(
      <CapacityRecoveryDialog
        {...baseProps({
          missing: [
            { source_id: 'src_b', label: 'Source B', reason: 'document_too_large' },
            { source_id: null, label: null, reason: null },
          ],
        })}
      />,
    )
    const missing = screen.getByTestId('rdlens-capacity-missing')
    const items = screen.getAllByTestId('rdlens-capacity-missing-item')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Source B')
    expect(items[0]).toHaveTextContent('document_too_large')
    expect(items[1]).toHaveTextContent('research.target.autoReading.missing.unknownSource')
    expect(missing).toHaveTextContent('Source B')
    expect(
      screen.getByText('research.target.autoReading.missing.hint'),
    ).toBeInTheDocument()
  })

  it('disables “Apply and send” unless the latest preflight fits, no required source is missing and no apply is running', () => {
    const { rerender } = render(<CapacityRecoveryDialog {...baseProps()} />)
    const apply = () => screen.getByTestId('rdlens-capacity-apply')
    expect(apply()).not.toBeDisabled()

    rerender(<CapacityRecoveryDialog {...baseProps({ applyEnabled: false })} />)
    expect(apply()).toBeDisabled()

    rerender(<CapacityRecoveryDialog {...baseProps({ checking: true })} />)
    expect(apply()).toBeDisabled()

    rerender(<CapacityRecoveryDialog {...baseProps({ failed: true })} />)
    expect(apply()).toBeDisabled()

    rerender(<CapacityRecoveryDialog {...baseProps({ applying: true })} />)
    expect(apply()).toBeDisabled()
  })

  it('applies once when enabled and ignores clicks while disabled', () => {
    const onApply = vi.fn()
    const { rerender } = render(<CapacityRecoveryDialog {...baseProps({ onApply })} />)

    fireEvent.click(screen.getByTestId('rdlens-capacity-apply'))
    expect(onApply).toHaveBeenCalledTimes(1)

    const disabledApply = vi.fn()
    rerender(
      <CapacityRecoveryDialog
        {...baseProps({ onApply: disabledApply, applyEnabled: false })}
      />,
    )
    fireEvent.click(screen.getByTestId('rdlens-capacity-apply'))
    expect(disabledApply).not.toHaveBeenCalled()
  })

  it('routes cancel and edit-question without applying', () => {
    const onCancel = vi.fn()
    const onEditQuestion = vi.fn()
    const onApply = vi.fn()
    render(
      <CapacityRecoveryDialog {...baseProps({ onCancel, onEditQuestion, onApply })} />,
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('rdlens-capacity-edit-question'))
    expect(onEditQuestion).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('treats Escape as cancel (restores the previous temporary selection via the owner)', () => {
    const onCancel = vi.fn()
    render(<CapacityRecoveryDialog {...baseProps({ onCancel })} />)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('renders an accessible close button that cancels exactly once per click', () => {
    const onCancel = vi.fn()
    render(<CapacityRecoveryDialog {...baseProps({ onCancel })} />)

    const closeButton = screen.getByRole('button', {
      name: 'research.target.capacityRecovery.close',
    })
    expect(closeButton).toHaveAttribute('type', 'button')
    expect(screen.getByTestId('rdlens-capacity-close')).toBe(closeButton)

    fireEvent.click(closeButton)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('cancels once when the overlay is pressed', async () => {
    const onCancel = vi.fn()
    render(<CapacityRecoveryDialog {...baseProps({ onCancel })} />)
    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    expect(overlay).not.toBeNull()
    // Radix attaches the outside-pointerdown listener after a macrotask.
    await new Promise((resolve) => setTimeout(resolve, 0))
    fireEvent.pointerDown(overlay as Element)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('shows checking, failed, not-checked and contextual hint states only when applicable', () => {
    const { rerender } = render(
      <CapacityRecoveryDialog
        {...baseProps({ checking: true, failed: true, notChecked: true, hint: 'hint-key' })}
      />,
    )
    expect(screen.getByTestId('rdlens-capacity-checking')).toHaveTextContent(
      'research.target.capacityRecovery.checking',
    )
    expect(screen.queryByTestId('rdlens-capacity-failed')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-capacity-not-checked')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-capacity-hint')).not.toBeInTheDocument()

    rerender(<CapacityRecoveryDialog {...baseProps({ failed: true })} />)
    expect(screen.getByTestId('rdlens-capacity-failed')).toHaveTextContent(
      'research.target.capacityRecovery.preflightFailed',
    )
    expect(screen.queryByTestId('rdlens-capacity-not-checked')).not.toBeInTheDocument()

    rerender(<CapacityRecoveryDialog {...baseProps({ notChecked: true })} />)
    expect(screen.getByTestId('rdlens-capacity-not-checked')).toHaveTextContent(
      'research.target.capacityRecovery.notEstimated',
    )

    rerender(<CapacityRecoveryDialog {...baseProps({ hint: 'research.target.autoReading.hint.overLimit' })} />)
    expect(screen.getByTestId('rdlens-capacity-hint')).toHaveTextContent(
      'research.target.autoReading.hint.overLimit',
    )
  })

  it('renders nothing when closed', () => {
    render(<CapacityRecoveryDialog {...baseProps({ open: false })} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('renders model candidates only when modelOptions is non-empty and selects without submitting', () => {
    const onSelectModel = vi.fn()
    const onApply = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    const { rerender } = render(
      <CapacityRecoveryDialog {...baseProps({ modelOptions: [] })} />,
    )
    expect(screen.queryByTestId('rdlens-capacity-switch-model')).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-capacity-switch-model-item-model_2')).not.toBeInTheDocument()

    rerender(
      <CapacityRecoveryDialog
        {...baseProps({ onSelectModel, onApply, onSwitchModelAndSend })}
      />,
    )
    expect(
      screen.getByRole('radiogroup', {
        name: 'research.target.capacityRecovery.modelCandidates',
      }),
    ).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-switch-model-item-model_2')).toHaveTextContent(
      'Model Two',
    )
    expect(screen.getByTestId('rdlens-capacity-switch-model-item-model_3')).toHaveTextContent(
      'model_3',
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-switch-model-item-model_2'))
    expect(onSelectModel).toHaveBeenCalledTimes(1)
    expect(onSelectModel).toHaveBeenCalledWith('model_2')
    expect(onApply).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
  })

  it('enables “Switch model and send” only when the contract allows it and calls it once', () => {
    const onSwitchModelAndSend = vi.fn()
    const onApply = vi.fn()
    const { rerender } = render(
      <CapacityRecoveryDialog
        {...baseProps({ onSwitchModelAndSend, onApply, switchEnabled: false })}
      />,
    )
    const switchButton = () => screen.getByTestId('rdlens-capacity-switch-model')
    expect(switchButton()).toBeDisabled()
    fireEvent.click(switchButton())
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()

    rerender(
      <CapacityRecoveryDialog
        {...baseProps({ onSwitchModelAndSend, onApply, switchEnabled: true })}
      />,
    )
    expect(switchButton()).not.toBeDisabled()
    fireEvent.click(switchButton())
    expect(onSwitchModelAndSend).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()

    rerender(
      <CapacityRecoveryDialog
        {...baseProps({ onSwitchModelAndSend, onApply, switchEnabled: true, applying: true })}
      />,
    )
    expect(switchButton()).toBeDisabled()
    fireEvent.click(switchButton())
    expect(onSwitchModelAndSend).toHaveBeenCalledTimes(1)
  })

  it('renders all four actions when allowed and routes each callback once', () => {
    const onApply = vi.fn()
    const onEditQuestion = vi.fn()
    const onSelectModel = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    const onNewConversation = vi.fn()
    render(
      <CapacityRecoveryDialog
        {...baseProps({
          onApply,
          onEditQuestion,
          onSelectModel,
          onSwitchModelAndSend,
          onNewConversation,
        })}
      />,
    )

    expect(screen.getByTestId('rdlens-capacity-actions')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-apply')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-edit-question')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-switch-model')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-new-conversation')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('rdlens-capacity-apply'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-edit-question'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-switch-model'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-new-conversation'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-switch-model-item-model_2'))

    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onEditQuestion).toHaveBeenCalledTimes(1)
    expect(onSwitchModelAndSend).toHaveBeenCalledTimes(1)
    expect(onNewConversation).toHaveBeenCalledTimes(1)
    expect(onSelectModel).toHaveBeenCalledTimes(1)
    expect(onSelectModel).toHaveBeenCalledWith('model_2')
  })

  it('hides actions that are not allowed or lack proven data', () => {
    const { rerender } = render(
      <CapacityRecoveryDialog
        {...baseProps({ actions: ['adjust_sources', 'edit_question'], modelOptions: [] })}
      />,
    )
    expect(screen.queryByTestId('rdlens-capacity-switch-model')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-capacity-new-conversation')).not.toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-apply')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-edit-question')).toBeInTheDocument()

    rerender(
      <CapacityRecoveryDialog
        {...baseProps({
          actions: ['adjust_sources', 'switch_model'],
          newConversationEnabled: false,
        })}
      />,
    )
    expect(screen.getByTestId('rdlens-capacity-switch-model')).toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-capacity-new-conversation')).not.toBeInTheDocument()
  })

  it('shows the reference hint only when showReferenceHint is true', () => {
    const { rerender } = render(<CapacityRecoveryDialog {...baseProps()} />)
    expect(screen.queryByTestId('rdlens-capacity-reference-hint')).not.toBeInTheDocument()

    rerender(<CapacityRecoveryDialog {...baseProps({ showReferenceHint: true })} />)
    expect(screen.getByTestId('rdlens-capacity-reference-hint')).toHaveTextContent(
      'research.target.capacityRecovery.referenceHint',
    )
  })

  it('shows modelError as an alert without blocking cancel or edit question', () => {
    const onCancel = vi.fn()
    const onEditQuestion = vi.fn()
    const onApply = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    render(
      <CapacityRecoveryDialog
        {...baseProps({
          modelError: 'Could not save the model. Nothing was sent; try again.',
          onCancel,
          onEditQuestion,
          onApply,
          onSwitchModelAndSend,
        })}
      />,
    )

    const alert = screen.getByTestId('rdlens-capacity-action-error')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveTextContent('Could not save the model. Nothing was sent; try again.')

    fireEvent.click(screen.getByTestId('rdlens-capacity-edit-question'))
    expect(onEditQuestion).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('rdlens-capacity-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
  })

  it('cancels once with the new actions present and never submits', () => {
    const onCancel = vi.fn()
    const onApply = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    const onNewConversation = vi.fn()
    const onSelectModel = vi.fn()
    const { unmount } = render(
      <CapacityRecoveryDialog
        {...baseProps({
          onCancel,
          onApply,
          onSwitchModelAndSend,
          onNewConversation,
          onSelectModel,
        })}
      />,
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(2)

    expect(onApply).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
    expect(onNewConversation).not.toHaveBeenCalled()
    expect(onSelectModel).not.toHaveBeenCalled()
    unmount()
  })
})
