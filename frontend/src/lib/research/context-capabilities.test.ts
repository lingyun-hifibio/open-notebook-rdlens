/**
 * RDLens #1731 PR3b（U1/U2）：上下文档位与范围能力协商读取（fail-closed）。
 *
 * 契约来源：3a 协商契约（加性字段）——
 * - 模型视图：`provider_is_external` / `supports_document_context` /
 *   `entry_context_levels.chat`（缺省/旧 payload → `['focused']`）；
 * - 能力块：`capabilities.scope_capabilities.all_with_note === true` 才允许
 *   all+Note 组合（缺失/畸形/false 一律不允许）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  allWithNoteAllowed,
  modelEntryContextLevels,
  modelProviderIsExternal,
  modelSupportsDocumentContext,
  normalizeChatContextLevel,
} from './context-capabilities'
import {
  acquireResearchScopeCapabilities,
  allWithNotePendingOrAllowed,
  getResearchScopeCapabilities,
  resetResearchScopeCapabilities,
  setResearchScopeCapabilities,
  subscribeResearchScopeCapabilities,
} from './scope-capabilities'
import type { ResearchModelOption } from './types'

function model(overrides: Partial<ResearchModelOption> = {}): ResearchModelOption {
  return { model_id: 'm1', ...overrides }
}

describe('context-capabilities: entry_context_levels.chat（U1）', () => {
  it('旧 payload（无 entry_context_levels）→ 仅 focused，不广告 document', () => {
    const old = model({ data_egress: false, interactive_context_levels: ['focused', 'document', 'workspace'] })
    expect(modelEntryContextLevels(old)).toEqual(['focused'])
    expect(modelSupportsDocumentContext(old)).toBe(false)
  })

  it('后端声明 chat=[focused, document] 且 supports_document_context=true → 保留声明顺序', () => {
    const declared = model({
      supports_document_context: true,
      entry_context_levels: { chat: ['focused', 'document'] },
    })
    expect(modelEntryContextLevels(declared)).toEqual(['focused', 'document'])
    expect(modelSupportsDocumentContext(declared)).toBe(true)
  })

  it('chat=[document] 且 supports_document_context=true → 补齐默认 focused 在前', () => {
    expect(
      modelEntryContextLevels(
        model({
          supports_document_context: true,
          entry_context_levels: { chat: ['document'] },
        }),
      ),
    ).toEqual(['focused', 'document'])
  })

  it('非法/重复/未知档位值（含 workspace）被忽略，畸形 payload 回退 focused', () => {
    expect(
      modelEntryContextLevels(
        model({
          supports_document_context: true,
          entry_context_levels: { chat: ['document', 'bogus', 'document', 'workspace', 3 as never] },
        }),
      ),
    ).toEqual(['focused', 'document'])
    expect(
      modelEntryContextLevels(
        model({ supports_document_context: true, entry_context_levels: { chat: 'document' as never } }),
      ),
    ).toEqual(['focused'])
    expect(modelEntryContextLevels(model({ entry_context_levels: null }))).toEqual(['focused'])
    expect(modelEntryContextLevels(null)).toEqual(['focused'])
  })

  it('supports_document_context=true 但无 entry_context_levels → 仅 focused（fail-closed）', () => {
    const legacyFlag = model({ supports_document_context: true })
    expect(modelEntryContextLevels(legacyFlag)).toEqual(['focused'])
    expect(modelSupportsDocumentContext(legacyFlag)).toBe(false)
  })

  it('entry_context_levels.chat 含 document 但缺 supports_document_context → 仅 focused', () => {
    const declaredOnly = model({ entry_context_levels: { chat: ['focused', 'document'] } })
    expect(modelEntryContextLevels(declaredOnly)).toEqual(['focused'])
    expect(modelSupportsDocumentContext(declaredOnly)).toBe(false)
  })

  it('supports_document_context=false 显式否决时即便 chat 列了 document 也不广告', () => {
    const denied = model({
      supports_document_context: false,
      entry_context_levels: { chat: ['focused', 'document'] },
    })
    expect(modelEntryContextLevels(denied)).toEqual(['focused'])
    expect(modelSupportsDocumentContext(denied)).toBe(false)
  })
})

describe('context-capabilities: provider_is_external（R18/HIGH-5 三态）', () => {
  it('严格 true/false 分别视为外部/本地；缺失/null/非法为 unknown(null)', () => {
    expect(modelProviderIsExternal(model({ provider_is_external: true }))).toBe(true)
    expect(modelProviderIsExternal(model({ provider_is_external: false }))).toBe(false)
    expect(modelProviderIsExternal(model({ provider_is_external: null }))).toBeNull()
    expect(modelProviderIsExternal(model({ provider_is_external: undefined }))).toBeNull()
    expect(modelProviderIsExternal(model({ provider_is_external: 'true' as never }))).toBeNull()
  })

  it('禁止用 data_egress 推断外部类型（旧 payload 为 unknown）', () => {
    expect(modelProviderIsExternal(model({ data_egress: true }))).toBeNull()
    expect(
      modelProviderIsExternal(model({ data_egress: true, provider_is_external: undefined })),
    ).toBeNull()
    expect(modelProviderIsExternal(null)).toBeNull()
  })
})

describe('context-capabilities: allWithNoteAllowed（U2）', () => {
  it('仅 scope_capabilities.all_with_note===true 才允许', () => {
    expect(allWithNoteAllowed({ scope_capabilities: { all_with_note: true } })).toBe(true)
    expect(allWithNoteAllowed({ scope_capabilities: { all_with_note: false } })).toBe(false)
    expect(allWithNoteAllowed({ scope_capabilities: { all_with_note: 'true' } })).toBe(false)
    expect(allWithNoteAllowed({ scope_capabilities: null })).toBe(false)
    expect(allWithNoteAllowed({})).toBe(false)
    expect(allWithNoteAllowed(undefined)).toBe(false)
    expect(allWithNoteAllowed(null)).toBe(false)
  })
})

describe('context-capabilities: normalizeChatContextLevel', () => {
  it('不在允许集合内的档位回退 focused', () => {
    expect(normalizeChatContextLevel('document', ['focused'])).toBe('focused')
    expect(normalizeChatContextLevel('document', ['focused', 'document'])).toBe('document')
    expect(normalizeChatContextLevel('workspace' as never, ['focused', 'document'])).toBe('focused')
    expect(normalizeChatContextLevel(null, ['focused', 'document'])).toBe('focused')
    expect(normalizeChatContextLevel(undefined, ['focused'])).toBe('focused')
  })
})

describe('scope-capabilities: 模块桥（fail-closed + 通知）', () => {
  beforeEach(() => resetResearchScopeCapabilities())

  it('默认 all_with_note=false 且 known=false（未知态）', () => {
    expect(getResearchScopeCapabilities()).toEqual({ allWithNote: false, known: false })
    expect(allWithNotePendingOrAllowed()).toBe(true)
  })

  it('set 后通知订阅者；reset 回到 fail-closed', () => {
    let calls = 0
    const unsubscribe = subscribeResearchScopeCapabilities(() => {
      calls += 1
    })
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    expect(getResearchScopeCapabilities()).toEqual({ allWithNote: true, known: true })
    expect(calls).toBe(1)
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    expect(calls).toBe(1)
    resetResearchScopeCapabilities()
    expect(getResearchScopeCapabilities()).toEqual({ allWithNote: false, known: false })
    expect(calls).toBe(2)
    unsubscribe()
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    expect(calls).toBe(2)
  })

  it('已知且不支持时 all+Note 不保留；未知时保留 pending', () => {
    setResearchScopeCapabilities({ allWithNote: false, known: true })
    expect(allWithNotePendingOrAllowed()).toBe(false)
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    expect(allWithNotePendingOrAllowed()).toBe(true)
  })

  it('owner 生命周期：多发布者卸载不重置，最后一个释放才回未知态', () => {
    const releaseA = acquireResearchScopeCapabilities('a')
    const releaseB = acquireResearchScopeCapabilities('b')
    setResearchScopeCapabilities({ allWithNote: true, known: true })
    releaseA()
    expect(getResearchScopeCapabilities()).toEqual({ allWithNote: true, known: true })
    releaseB()
    expect(getResearchScopeCapabilities()).toEqual({ allWithNote: false, known: false })
  })
})
