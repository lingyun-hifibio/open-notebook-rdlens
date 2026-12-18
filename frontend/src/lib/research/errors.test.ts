import { describe, expect, it } from 'vitest'
import {
  G5_STABLE_ERROR_CODES,
  RESEARCH_ERROR_USER_COPY,
  RESEARCH_GENERIC_ERROR_KEY,
  extractResearchErrorCode,
  isG5StableErrorCode,
  userErrorMessageKey,
} from './errors'

describe('userErrorMessageKey（RWV2-42 U4）', () => {
  it('收录的稳定码映射到对应 key（daily_limit/superseded 复用既有 key，M14）', () => {
    expect(userErrorMessageKey('daily_limit_exceeded')).toBe(
      'research.chatErrorDailyLimitExceeded',
    )
    expect(userErrorMessageKey('superseded')).toBe('research.chatErrorSuperseded')
    expect(userErrorMessageKey('consent_required')).toBe(
      'research.errors.consentRequired',
    )
    expect(userErrorMessageKey('quota_exceeded')).toBe('research.errors.quotaExceeded')
    expect(userErrorMessageKey('model_unavailable')).toBe('research.errors.modelUnavailable')
  })

  it('null/空/未知码 → generic 兜底（raw 不作主消息）', () => {
    expect(userErrorMessageKey(null)).toBe(RESEARCH_GENERIC_ERROR_KEY)
    expect(userErrorMessageKey(undefined)).toBe(RESEARCH_GENERIC_ERROR_KEY)
    expect(userErrorMessageKey('mystery_internal_code')).toBe(RESEARCH_GENERIC_ERROR_KEY)
    // job 终态码仍回落 generic（#358 只豁免提交端点可达的 coverage_not_enabled）
    expect(userErrorMessageKey('coverage_lease_lost')).toBe(RESEARCH_GENERIC_ERROR_KEY)
  })

  it('#358：coverage_not_enabled（提交端点可达码）映射明确文案，非 generic', () => {
    expect(userErrorMessageKey('coverage_not_enabled')).toBe(
      'research.chatErrorCoverageNotEnabled',
    )
  })

  it('表中不含内部/job 终态码条目（R4-H1 可达性分类；#358 唯一豁免 coverage_not_enabled）', () => {
    for (const key of Object.keys(RESEARCH_ERROR_USER_COPY)) {
      if (key === 'coverage_not_enabled') continue // #358：提交端点 detail.code，非 Job 终态
      expect(key).not.toMatch(/^coverage_/)
      expect(key).not.toMatch(/^artifact_/)
      expect(key).not.toMatch(/^lease_|^quota_state$|^quota_reserved_tokens$/)
    }
  })
})

describe('extractResearchErrorCode（shape 守卫，R6-4）', () => {
  const withDetail = (detail: unknown) => ({ response: { data: { detail } } })

  it('业务对象 detail {code,message} → 提取 code', () => {
    expect(
      extractResearchErrorCode(withDetail({ code: 'quota_exceeded', message: 'x' })),
    ).toBe('quota_exceeded')
  })

  it('FastAPI 校验 detail 为数组 → null（不误读）', () => {
    expect(
      extractResearchErrorCode(
        withDetail([{ loc: ['body'], msg: 'field required', type: 'value_error' }]),
      ),
    ).toBeNull()
  })

  it('detail 为字符串 / 缺 code / code 非 string → null', () => {
    expect(extractResearchErrorCode(withDetail('upstream oops'))).toBeNull()
    expect(extractResearchErrorCode(withDetail({ message: 'no code' }))).toBeNull()
    expect(extractResearchErrorCode(withDetail({ code: 42 }))).toBeNull()
  })

  it('网络错误（无 response）/ 非对象 → null', () => {
    expect(extractResearchErrorCode(new Error('Network Error'))).toBeNull()
    expect(extractResearchErrorCode(undefined)).toBeNull()
    expect(extractResearchErrorCode('string')).toBeNull()
    expect(extractResearchErrorCode({})).toBeNull()
  })
})

/**
 * PR5（D-24/AC8）：传输层新增的客户端码必须有**主文案**——否则用户只拿到
 * generic 兜底，看到「出错了」却不知道下一步做什么（与 D-09 同类缺陷）。
 */
describe('PR5（D-24）：传输层客户端码有稳定文案', () => {
  it('stream_idle_timeout / stream_protocol_error 均映射到专用文案（不是 generic）', () => {
    expect(userErrorMessageKey('stream_idle_timeout')).toBe('research.errors.streamIdleTimeout')
    expect(userErrorMessageKey('stream_protocol_error')).toBe('research.errors.streamProtocolError')
    expect(userErrorMessageKey('stream_lost')).toBe('research.errors.streamLost')
    // 对照：真正未知的码仍兜底 generic
    expect(userErrorMessageKey('definitely_not_a_code')).toBe('research.errors.generic')
  })
})


describe('G5-B/C 共享稳定码表（IMP-8）', () => {
  it('新权限/冻结/consent 码均映射到专用文案且入表', () => {
    expect(userErrorMessageKey('note_access_restricted')).toBe(
      'research.errors.noteAccessRestricted',
    )
    expect(userErrorMessageKey('consent_scheme_upgrade_required')).toBe(
      'research.errors.consentSchemeUpgradeRequired',
    )
    expect(userErrorMessageKey('revision_changed')).toBe('research.errors.revisionChanged')
    expect(userErrorMessageKey('note_revision_conflict')).toBe(
      'research.errors.noteRevisionConflict',
    )
    expect(userErrorMessageKey('note_snapshot_unavailable')).toBe(
      'research.errors.noteSnapshotUnavailable',
    )
    expect(userErrorMessageKey('note_dependency_unavailable')).toBe(
      'research.errors.noteDependencyUnavailable',
    )
    expect(userErrorMessageKey('conflict')).toBe('research.notes.writing.errors.conflict')
    expect(userErrorMessageKey('writing_segment_not_sent')).toBe(
      'research.notes.writing.errors.writingSegmentNotSent',
    )
    for (const code of [
      'conflict',
      'note_access_restricted',
      'note_revision_conflict',
      'note_snapshot_unavailable',
      'note_dependency_unavailable',
      'consent_scheme_upgrade_required',
      'revision_changed',
      'writing_segment_not_sent',
      'source_access_restricted',
      'consent_scope_changed',
      'selection_version_unavailable',
      'selection_source_unavailable',
      'selection_source_restricted',
      'scope_selected_version_unavailable',
      'scope_selected_source_unavailable',
      'mind_map_version_unavailable',
      'content_restricted',
      'scope_denied',
      'forbidden',
      'writing_access_revoked',
      'consent_expired',
      'data_egress_disabled',
      'model_disabled',
      'egress_category_not_authorized',
      'task_scope_not_authorized',
    ]) {
      expect(G5_STABLE_ERROR_CODES.has(code)).toBe(true)
      expect(isG5StableErrorCode(code)).toBe(true)
    }
  })

  it('G5 共享稳定码表中的每个码都有非 generic 主文案', () => {
    for (const code of G5_STABLE_ERROR_CODES) {
      const key = userErrorMessageKey(code)
      expect(key, `${code} 必须有专用文案`).not.toBe(RESEARCH_GENERIC_ERROR_KEY)
      expect(
        key.startsWith('research.'),
        `${code} 文案 key 必须为完整 dotted key`,
      ).toBe(true)
    }
  })

  it('仅接受非空字符串稳定码；未知码/非字符串一律拒绝', () => {
    expect(isG5StableErrorCode('random_unrecognized')).toBe(false)
    expect(isG5StableErrorCode('')).toBe(false)
    expect(isG5StableErrorCode(null)).toBe(false)
    expect(isG5StableErrorCode(undefined)).toBe(false)
    expect(isG5StableErrorCode(42)).toBe(false)
    expect(isG5StableErrorCode({ code: 'revision_changed' })).toBe(false)
  })

  it('envelope 前提：detail 对象内 code 才算稳定码；数组/字符串 detail 提取为 null', () => {
    const obj = extractResearchErrorCode({
      response: { data: { detail: { code: 'note_access_restricted' } } },
    })
    expect(obj).toBe('note_access_restricted')
    expect(isG5StableErrorCode(obj)).toBe(true)
    for (const detail of [[{ code: 'note_access_restricted' }], 'note_access_restricted']) {
      const code = extractResearchErrorCode({ response: { data: { detail } } })
      expect(code).toBeNull()
      expect(isG5StableErrorCode(code)).toBe(false)
    }
  })
})
