import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CapacityRecoveryActions,
  type CapacityRecoveryActionModelOption,
  type CapacityRecoveryActionsProps,
} from './CapacityRecoveryActions'

// Keep the keys visible so assertions can target the contract's i18n keys.
vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    language: 'en-US',
    setLanguage: vi.fn(),
  }),
}))

const CANDIDATES: readonly CapacityRecoveryActionModelOption[] = [
  { modelId: 'model_2', displayName: 'Model Two', inputBudget: 120000 },
  { modelId: 'model_3', displayName: null, inputBudget: null },
]

const baseProps = (
  overrides: Partial<CapacityRecoveryActionsProps> = {},
): CapacityRecoveryActionsProps => ({
  actions: ['adjust_sources', 'switch_model', 'edit_question', 'new_conversation'],
  checking: false,
  failed: false,
  applying: false,
  applyEnabled: true,
  onApply: vi.fn(),
  modelCandidates: CANDIDATES,
  selectedModelId: 'model_2',
  onSelectModel: vi.fn(),
  switchEnabled: true,
  onSwitchModelAndSend: vi.fn(),
  newConversationEnabled: true,
  onNewConversation: vi.fn(),
  showReferenceHint: false,
  onEditQuestion: vi.fn(),
  error: null,
  ...overrides,
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('CapacityRecoveryActions', () => {
  it('renders the action surface container with the contract test ids and labels', () => {
    render(<CapacityRecoveryActions {...baseProps()} />)

    expect(screen.getByTestId('rdlens-capacity-actions')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-apply')).toHaveTextContent(
      'research.target.capacityRecovery.apply',
    )
    expect(screen.getByTestId('rdlens-capacity-edit-question')).toHaveTextContent(
      'research.target.capacityRecovery.editQuestion',
    )
    expect(screen.getByTestId('rdlens-capacity-switch-model')).toHaveTextContent(
      'research.target.capacityRecovery.switchModel',
    )
    expect(screen.getByTestId('rdlens-capacity-new-conversation')).toHaveTextContent(
      'research.target.capacityRecovery.newConversation',
    )
  })

  it.each<[string, Partial<CapacityRecoveryActionsProps>]>([
    ['adjust_sources is not allowed', { actions: ['switch_model', 'edit_question', 'new_conversation'] }],
    ['applyEnabled is false', { applyEnabled: false }],
    ['checking is true', { checking: true }],
    ['failed is true', { failed: true }],
    ['applying is true', { applying: true }],
  ])('disables apply when %s and ignores clicks', (_label, overrides) => {
    const onApply = vi.fn()
    render(<CapacityRecoveryActions {...baseProps({ ...overrides, onApply })} />)

    const apply = screen.getByTestId('rdlens-capacity-apply')
    expect(apply).toBeDisabled()
    fireEvent.click(apply)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('applies once when enabled and never triggers the other actions', () => {
    const onApply = vi.fn()
    const onEditQuestion = vi.fn()
    const onSelectModel = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    const onNewConversation = vi.fn()
    render(
      <CapacityRecoveryActions
        {...baseProps({
          onApply,
          onEditQuestion,
          onSelectModel,
          onSwitchModelAndSend,
          onNewConversation,
        })}
      />,
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-apply'))
    expect(onApply).toHaveBeenCalledTimes(1)
    expect(onEditQuestion).not.toHaveBeenCalled()
    expect(onSelectModel).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
    expect(onNewConversation).not.toHaveBeenCalled()
  })

  it.each<[string, Partial<CapacityRecoveryActionsProps>]>([
    ['edit_question is not allowed', { actions: ['adjust_sources', 'switch_model', 'new_conversation'] }],
    ['applying is true', { applying: true }],
  ])('disables edit when %s and ignores clicks', (_label, overrides) => {
    const onEditQuestion = vi.fn()
    render(<CapacityRecoveryActions {...baseProps({ ...overrides, onEditQuestion })} />)

    const edit = screen.getByTestId('rdlens-capacity-edit-question')
    expect(edit).toBeDisabled()
    fireEvent.click(edit)
    expect(onEditQuestion).not.toHaveBeenCalled()
  })

  it('edits the question once when enabled without applying', () => {
    const onEditQuestion = vi.fn()
    const onApply = vi.fn()
    render(
      <CapacityRecoveryActions {...baseProps({ onEditQuestion, onApply })} />,
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-edit-question'))
    expect(onEditQuestion).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()
  })

  it('omits the switch region when switch_model is not allowed or there are no candidates', () => {
    const { rerender } = render(
      <CapacityRecoveryActions
        {...baseProps({ actions: ['adjust_sources', 'edit_question', 'new_conversation'] })}
      />,
    )
    expect(screen.queryByTestId('rdlens-capacity-switch-model')).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()

    rerender(
      <CapacityRecoveryActions
        {...baseProps({ actions: ['adjust_sources', 'switch_model'], modelCandidates: [] })}
      />,
    )
    expect(screen.queryByTestId('rdlens-capacity-switch-model')).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
  })

  it('renders only modelCandidates as a radiogroup and selects a candidate without submitting', () => {
    const onSelectModel = vi.fn()
    const onApply = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    render(
      <CapacityRecoveryActions
        {...baseProps({ onSelectModel, onApply, onSwitchModelAndSend })}
      />,
    )

    const group = screen.getByRole('radiogroup', {
      name: 'research.target.capacityRecovery.modelCandidates',
    })
    expect(group).toBeInTheDocument()
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(CANDIDATES.length)

    const modelTwo = screen.getByTestId('rdlens-capacity-switch-model-item-model_2')
    const modelThree = screen.getByTestId('rdlens-capacity-switch-model-item-model_3')
    expect(modelTwo).toHaveTextContent('Model Two')
    // Missing displayName falls back to the model id.
    expect(modelThree).toHaveTextContent('model_3')
    expect(modelTwo).toHaveAttribute('aria-checked', 'true')
    expect(modelThree).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(modelTwo)
    expect(onSelectModel).toHaveBeenCalledTimes(1)
    expect(onSelectModel).toHaveBeenCalledWith('model_2')
    expect(onApply).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()

    fireEvent.click(modelThree)
    expect(onSelectModel).toHaveBeenCalledTimes(2)
    expect(onSelectModel).toHaveBeenLastCalledWith('model_3')
  })

  it.each<[string, Partial<CapacityRecoveryActionsProps>]>([
    ['applying is true', { applying: true }],
    ['checking is true', { checking: true }],
  ])('disables candidate radios when %s and ignores selection', (_label, overrides) => {
    const onSelectModel = vi.fn()
    render(
      <CapacityRecoveryActions {...baseProps({ ...overrides, onSelectModel })} />,
    )

    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).toBeDisabled()
      fireEvent.click(radio)
    }
    expect(onSelectModel).not.toHaveBeenCalled()
  })

  it('keeps candidate radios clickable after a failed preflight so a retry can start, while switch and new conversation stay disabled', () => {
    const onSelectModel = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    const onNewConversation = vi.fn()
    const onApply = vi.fn()
    const onEditQuestion = vi.fn()
    render(
      <CapacityRecoveryActions
        {...baseProps({
          failed: true,
          onSelectModel,
          onSwitchModelAndSend,
          onNewConversation,
          onApply,
          onEditQuestion,
        })}
      />,
    )

    const modelThree = screen.getByTestId('rdlens-capacity-switch-model-item-model_3')
    expect(modelThree).not.toBeDisabled()
    expect(screen.getByTestId('rdlens-capacity-switch-model-item-model_2')).not.toBeDisabled()
    fireEvent.click(modelThree)
    expect(onSelectModel).toHaveBeenCalledTimes(1)
    expect(onSelectModel).toHaveBeenCalledWith('model_3')

    // Retry does not submit anything on its own: the switch CTA stays disabled
    // until the owner's new preflight fits, and the other actions keep the
    // contract's failed-state gating.
    expect(screen.getByTestId('rdlens-capacity-switch-model')).toBeDisabled()
    expect(screen.getByTestId('rdlens-capacity-new-conversation')).toBeDisabled()
    expect(screen.getByTestId('rdlens-capacity-apply')).toBeDisabled()
    expect(screen.getByTestId('rdlens-capacity-edit-question')).not.toBeDisabled()

    fireEvent.click(screen.getByTestId('rdlens-capacity-switch-model'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-new-conversation'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-apply'))
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
    expect(onNewConversation).not.toHaveBeenCalled()
    expect(onApply).not.toHaveBeenCalled()
  })

  it.each<[string, Partial<CapacityRecoveryActionsProps>]>([
    ['switchEnabled is false', { switchEnabled: false }],
    ['applying is true', { applying: true }],
    ['checking is true', { checking: true }],
    ['failed is true', { failed: true }],
    ['selectedModelId is null', { selectedModelId: null }],
    ['selectedModelId is not a candidate', { selectedModelId: 'model_missing' }],
  ])('disables switch-model-and-send when %s and ignores clicks', (_label, overrides) => {
    const onSwitchModelAndSend = vi.fn()
    render(
      <CapacityRecoveryActions {...baseProps({ ...overrides, onSwitchModelAndSend })} />,
    )

    const switchButton = screen.getByTestId('rdlens-capacity-switch-model')
    expect(switchButton).toBeDisabled()
    fireEvent.click(switchButton)
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
  })

  it('switches model and sends once when enabled without applying', () => {
    const onSwitchModelAndSend = vi.fn()
    const onApply = vi.fn()
    const onNewConversation = vi.fn()
    render(
      <CapacityRecoveryActions
        {...baseProps({ onSwitchModelAndSend, onApply, onNewConversation })}
      />,
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-switch-model'))
    expect(onSwitchModelAndSend).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()
    expect(onNewConversation).not.toHaveBeenCalled()
  })

  it('renders the new-conversation CTA only for the allowed and data-proven action', () => {
    const { rerender } = render(
      <CapacityRecoveryActions
        {...baseProps({ actions: ['adjust_sources', 'switch_model', 'edit_question'] })}
      />,
    )
    expect(screen.queryByTestId('rdlens-capacity-new-conversation')).not.toBeInTheDocument()

    rerender(
      <CapacityRecoveryActions
        {...baseProps({
          actions: ['adjust_sources', 'new_conversation'],
          newConversationEnabled: false,
        })}
      />,
    )
    expect(screen.queryByTestId('rdlens-capacity-new-conversation')).not.toBeInTheDocument()
  })

  it.each<[string, Partial<CapacityRecoveryActionsProps>]>([
    ['applying is true', { applying: true }],
    ['checking is true', { checking: true }],
    ['failed is true', { failed: true }],
  ])('disables new conversation when %s and ignores clicks', (_label, overrides) => {
    const onNewConversation = vi.fn()
    render(
      <CapacityRecoveryActions {...baseProps({ ...overrides, onNewConversation })} />,
    )

    const newConversation = screen.getByTestId('rdlens-capacity-new-conversation')
    expect(newConversation).toBeDisabled()
    fireEvent.click(newConversation)
    expect(onNewConversation).not.toHaveBeenCalled()
  })

  it('starts a new conversation once when enabled without submitting', () => {
    const onNewConversation = vi.fn()
    const onApply = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    render(
      <CapacityRecoveryActions
        {...baseProps({ onNewConversation, onApply, onSwitchModelAndSend })}
      />,
    )

    fireEvent.click(screen.getByTestId('rdlens-capacity-new-conversation'))
    expect(onNewConversation).toHaveBeenCalledTimes(1)
    expect(onApply).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
  })

  it('shows the reference hint only when showReferenceHint is true', () => {
    const { rerender } = render(<CapacityRecoveryActions {...baseProps()} />)
    expect(screen.queryByTestId('rdlens-capacity-reference-hint')).not.toBeInTheDocument()

    rerender(<CapacityRecoveryActions {...baseProps({ showReferenceHint: true })} />)
    expect(screen.getByTestId('rdlens-capacity-reference-hint')).toHaveTextContent(
      'research.target.capacityRecovery.referenceHint',
    )
  })

  it('shows the action error only when it is a non-empty string', () => {
    const { rerender } = render(<CapacityRecoveryActions {...baseProps({ error: null })} />)
    expect(screen.queryByTestId('rdlens-capacity-action-error')).not.toBeInTheDocument()

    rerender(<CapacityRecoveryActions {...baseProps({ error: '' })} />)
    expect(screen.queryByTestId('rdlens-capacity-action-error')).not.toBeInTheDocument()

    rerender(
      <CapacityRecoveryActions {...baseProps({ error: 'Could not save the model' })} />,
    )
    const alert = screen.getByTestId('rdlens-capacity-action-error')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveTextContent('Could not save the model')
  })

  it('renders the container with zero callbacks when actions is empty', () => {
    const onApply = vi.fn()
    const onEditQuestion = vi.fn()
    const onSelectModel = vi.fn()
    const onSwitchModelAndSend = vi.fn()
    const onNewConversation = vi.fn()
    render(
      <CapacityRecoveryActions
        {...baseProps({
          actions: [],
          onApply,
          onEditQuestion,
          onSelectModel,
          onSwitchModelAndSend,
          onNewConversation,
        })}
      />,
    )

    expect(screen.getByTestId('rdlens-capacity-actions')).toBeInTheDocument()
    expect(screen.getByTestId('rdlens-capacity-apply')).toBeDisabled()
    expect(screen.getByTestId('rdlens-capacity-edit-question')).toBeDisabled()
    expect(screen.queryByTestId('rdlens-capacity-switch-model')).not.toBeInTheDocument()
    expect(screen.queryByTestId('rdlens-capacity-new-conversation')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('rdlens-capacity-apply'))
    fireEvent.click(screen.getByTestId('rdlens-capacity-edit-question'))
    expect(onApply).not.toHaveBeenCalled()
    expect(onEditQuestion).not.toHaveBeenCalled()
    expect(onSelectModel).not.toHaveBeenCalled()
    expect(onSwitchModelAndSend).not.toHaveBeenCalled()
    expect(onNewConversation).not.toHaveBeenCalled()
  })
})
