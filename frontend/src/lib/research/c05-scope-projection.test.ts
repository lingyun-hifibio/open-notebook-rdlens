/**
 * Issue #601 PR5：投影校验测试（T16/T31）。
 */
import { describe, expect, it } from 'vitest'
import {
  extractScopeProjection,
  parseMessageScopes,
  parseResolvedScope,
  resolvedScopeToSnapshot,
} from './c05-scope-projection'

const VALID = {
  mode: 'all', contract_version: 'c05-v1',
  resolved_source_refs: [{ document_id: 'doc_a', document_version: 'v2' }],
  note_ids: [], single_source_id: null, missing_source_ids: [],
  includes_exact_versions: true, contains_document_body: false,
  warnings: [{
    code: 'stale_fallback', message: 'newest version is not readable',
    documents: [{ document_id: 'doc_a', used_version: 'v1', skipped_version: 'v2' }],
  }],
}

describe('parseResolvedScope', () => {
  it('合法投影解析成功', () => {
    const r = parseResolvedScope(VALID)
    expect(r.kind).toBe('present')
    if (r.kind === 'present') {
      expect(r.scope.mode).toBe('all')
      expect(r.scope.resolved_source_refs).toHaveLength(1)
      expect(r.scope.warnings[0].documents![0].used_version).toBe('v1')
    }
  })
  it('undefined/null → absent（不猜测，T31）', () => {
    expect(parseResolvedScope(undefined).kind).toBe('absent')
    expect(parseResolvedScope(null).kind).toBe('absent')
  })
  it.each([
    ['contains_document_body=true', { ...VALID, contains_document_body: true }],
    ['contract_version 错', { ...VALID, contract_version: 'v1' }],
    ['mode 非法', { ...VALID, mode: 'entire_project' }],
    ['refs 成员类型错', { ...VALID, resolved_source_refs: [{ document_id: 1, document_version: 'v1' }] }],
    ['warnings 形状错', { ...VALID, warnings: [{ code: 1, message: 'x' }] }],
    ['非对象', 'nope'],
  ])('畸形 → invalid（%s）', (_name, value) => {
    expect(parseResolvedScope(value).kind).toBe('invalid')
  })
  it('used_version 空串被保留（不虚构被回退版本）', () => {
    const r = parseResolvedScope({
      ...VALID,
      warnings: [{ code: 'stale_fallback', message: 'x', documents: [{ document_id: 'd', used_version: '', skipped_version: 'v9' }] }],
    })
    if (r.kind === 'present') {
      expect(r.scope.warnings[0].documents![0].used_version).toBe('')
    } else expect.fail()
  })
})

describe('extractScopeProjection', () => {
  it('无字段 → absent', () => {
    expect(extractScopeProjection({ request_id: 'r' }).kind).toBe('absent')
  })
  it('合法投影体提取成功', () => {
    const r = extractScopeProjection({ scope_contract_version: 'c05-v1', resolved_scope: VALID })
    expect(r.kind).toBe('present')
  })
  it('头值不是 c05-v1 → invalid', () => {
    expect(extractScopeProjection({ scope_contract_version: 'v1', resolved_scope: VALID }).kind).toBe('invalid')
  })
})

describe('#1731 resolvedScopeToSnapshot（与 lookup scope_snapshot 同形）', () => {
  it('selected：refs 的 document_id → sourceIds，singleSourceId 恒为 null', () => {
    const parsed = parseResolvedScope({
      ...VALID,
      mode: 'selected',
      resolved_source_refs: [
        { document_id: 'doc_a', document_version: 'v2' },
        { document_id: 'doc_b', document_version: 'v1' },
      ],
      note_ids: ['note_1', 'note_2'],
      single_source_id: null,
    })
    if (parsed.kind !== 'present') throw new Error('fixture invalid')
    expect(resolvedScopeToSnapshot(parsed.scope)).toEqual({
      mode: 'selected',
      sourceIds: ['doc_a', 'doc_b'],
      noteIds: ['note_1', 'note_2'],
      singleSourceId: null,
    })
  })

  it('all：sourceIds 恒为空、singleSourceId=null（不由 refs 推导来源数）', () => {
    const parsed = parseResolvedScope({ ...VALID, mode: 'all' })
    if (parsed.kind !== 'present') throw new Error('fixture invalid')
    expect(resolvedScopeToSnapshot(parsed.scope)).toEqual({
      mode: 'all',
      sourceIds: [],
      noteIds: [],
      singleSourceId: null,
    })
  })

  it('single：sourceIds 恒为空、singleSourceId 原样透传（与 lookup mode=single 一致）', () => {
    const parsed = parseResolvedScope({
      ...VALID,
      mode: 'single',
      resolved_source_refs: [{ document_id: 'doc_a', document_version: 'v2' }],
      note_ids: ['note_1'],
      single_source_id: 'doc_a',
    })
    if (parsed.kind !== 'present') throw new Error('fixture invalid')
    expect(resolvedScopeToSnapshot(parsed.scope)).toEqual({
      mode: 'single',
      sourceIds: [],
      noteIds: ['note_1'],
      singleSourceId: 'doc_a',
    })
  })

  it('非 single 不透传 wire 残留的 single_source_id（互斥约束）', () => {
    const parsed = parseResolvedScope({ ...VALID, mode: 'selected', single_source_id: 'doc_a' })
    if (parsed.kind !== 'present') throw new Error('fixture invalid')
    expect(resolvedScopeToSnapshot(parsed.scope)).toEqual({
      mode: 'selected',
      sourceIds: ['doc_a'],
      noteIds: [],
      singleSourceId: null,
    })
  })
})

describe('#1731 parseMessageScopes', () => {
  it('解析顶层 message_scopes：entry 的 resolved_scope 与 context_level', () => {
    const result = parseMessageScopes({
      msg_a: {
        scope_contract_version: 'c05-v1',
        resolved_scope: { ...VALID, mode: 'selected' },
        context_level: 'document',
      },
      msg_b: {
        scope_contract_version: 'c05-v1',
        resolved_scope: { ...VALID, mode: 'single', note_ids: ['note_1'], single_source_id: 'doc_a' },
      },
    })
    expect(result.get('msg_a')).toEqual({
      scopeSnapshot: {
        mode: 'selected',
        sourceIds: ['doc_a'],
        noteIds: [],
        singleSourceId: null,
      },
      contextLevel: 'document',
    })
    expect(result.get('msg_b')).toEqual({
      scopeSnapshot: {
        mode: 'single',
        sourceIds: [],
        noteIds: ['note_1'],
        singleSourceId: 'doc_a',
      },
      contextLevel: null,
    })
  })

  it.each([
    ['null', null],
    ['数组', []],
    ['字符串', 'nope'],
    ['undefined', undefined],
  ])('顶层值缺失/非对象 → 空映射（%s，旧后端兼容）', (_name, value) => {
    expect(parseMessageScopes(value).size).toBe(0)
  })

  it('缺失 context_level 保持 null，不由 mode 推导', () => {
    const result = parseMessageScopes({
      msg_a: {
        scope_contract_version: 'c05-v1',
        resolved_scope: { ...VALID, mode: 'selected' },
      },
    })
    expect(result.get('msg_a')?.contextLevel).toBeNull()
  })

  it('未知 context_level 字面量保持 null（不半真）', () => {
    const result = parseMessageScopes({
      msg_a: {
        scope_contract_version: 'c05-v1',
        resolved_scope: VALID,
        context_level: 'global',
      },
    })
    expect(result.get('msg_a')?.contextLevel).toBeNull()
  })

  it('#1731 R1-M1：合法 context_level=workspace 原样保留（不降级/不丢弃）', () => {
    const result = parseMessageScopes({
      msg_a: {
        scope_contract_version: 'c05-v1',
        resolved_scope: VALID,
        context_level: 'workspace',
      },
    })
    expect(result.get('msg_a')?.contextLevel).toBe('workspace')
  })

  it('畸形 entry（协议版本错/resolved_scope 无效/非对象）整条省略', () => {
    const result = parseMessageScopes({
      msg_ok: { scope_contract_version: 'c05-v1', resolved_scope: VALID },
      msg_version: { scope_contract_version: 'v1', resolved_scope: VALID },
      msg_malformed: { scope_contract_version: 'c05-v1', resolved_scope: { ...VALID, mode: 'bad' } },
      msg_missing_scope: { scope_contract_version: 'c05-v1' },
      msg_null: null,
      msg_string: 'nope',
    })
    expect([...result.keys()]).toEqual(['msg_ok'])
  })
})
