/**
 * RDLens #1731 PR3b：Chat 上下文档位与范围能力协商（加性字段，fail-closed）。
 *
 * 契约（3a 协商）：
 * - 模型视图 `entry_context_levels.chat` 声明已接通的 headed Chat 入口可用档位；
 *   缺省/旧 payload/畸形一律视为 `['focused']`（不广告 document）；
 * - `supports_document_context` 为显式声明：`true` 且无 entry 列表时允许
 *   document；`false` 显式否决时即便 entry 列表列了 document 也不广告；
 * - `provider_is_external` 是唯一外部模型事实；**禁止**用 `data_egress` 推断；
 * - `capabilities.scope_capabilities.all_with_note === true` 才允许 all+Note。
 */
import type { ResearchCapabilities, ResearchContextLevel, ResearchModelOption } from './types'

export const CHAT_CONTEXT_LEVEL_FALLBACK: readonly ResearchContextLevel[] = ['focused']

const KNOWN_CHAT_LEVELS: readonly ResearchContextLevel[] = ['focused', 'document', 'workspace']

function isChatContextLevel(value: unknown): value is ResearchContextLevel {
  return typeof value === 'string' && (KNOWN_CHAT_LEVELS as readonly string[]).includes(value)
}

function readEntryChatLevels(model: ResearchModelOption): unknown {
  const entry = (model as { entry_context_levels?: unknown }).entry_context_levels
  if (entry === null || entry === undefined || typeof entry !== 'object' || Array.isArray(entry)) {
    return undefined
  }
  return (entry as { chat?: unknown }).chat
}

/** 模型在 Chat 入口可用的上下文档位（focused 恒在首位；旧/畸形 payload 仅 focused）。 */
export function modelEntryContextLevels(
  model: ResearchModelOption | null | undefined,
): ResearchContextLevel[] {
  const levels: ResearchContextLevel[] = ['focused']
  if (model === null || model === undefined || typeof model !== 'object') return levels
  if ((model as { supports_document_context?: unknown }).supports_document_context === false) {
    // 显式否决：不广告 document（其余已声明档位仍保留）。
    const declared = readEntryChatLevels(model)
    if (Array.isArray(declared)) {
      for (const value of declared) {
        if (isChatContextLevel(value) && value !== 'document' && !levels.includes(value)) {
          levels.push(value)
        }
      }
    }
    return levels
  }
  const declared = readEntryChatLevels(model)
  if (Array.isArray(declared)) {
    for (const value of declared) {
      if (isChatContextLevel(value) && !levels.includes(value)) levels.push(value)
    }
    return levels
  }
  if ((model as { supports_document_context?: unknown }).supports_document_context === true) {
    levels.push('document')
  }
  return levels
}

/** 后端是否明确允许 Chat 的 document 档位。 */
export function modelSupportsDocumentContext(
  model: ResearchModelOption | null | undefined,
): boolean {
  return modelEntryContextLevels(model).includes('document')
}

/** 外部模型事实：仅严格 `provider_is_external === true`；绝不读 `data_egress`。 */
export function modelProviderIsExternal(model: ResearchModelOption | null | undefined): boolean {
  if (model === null || model === undefined || typeof model !== 'object') return false
  return (model as { provider_is_external?: unknown }).provider_is_external === true
}

/** all+Note 组合能力：仅 `scope_capabilities.all_with_note === true`。 */
export function allWithNoteAllowed(
  capabilities: ResearchCapabilities | null | undefined,
): boolean {
  if (capabilities === null || capabilities === undefined || typeof capabilities !== 'object') {
    return false
  }
  const scope = (capabilities as { scope_capabilities?: unknown }).scope_capabilities
  if (scope === null || scope === undefined || typeof scope !== 'object' || Array.isArray(scope)) {
    return false
  }
  return (scope as { all_with_note?: unknown }).all_with_note === true
}

/** 当前档位不在允许集合时回退默认 focused（旧客户端语义）。 */
export function normalizeChatContextLevel(
  level: ResearchContextLevel | null | undefined,
  allowed: readonly ResearchContextLevel[],
): ResearchContextLevel {
  if (level !== null && level !== undefined && allowed.includes(level)) return level
  return 'focused'
}
