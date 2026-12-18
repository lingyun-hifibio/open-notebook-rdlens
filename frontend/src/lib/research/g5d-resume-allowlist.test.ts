import { describe, expect, it } from 'vitest'

import {
  G5_CONSENT_CODES,
  G5_SOURCE_ACCESS_CODES,
  G5_VERSION_CODES,
  G5_WRITING_ASYNC_FAILURE_CODES,
  g5dWritingResumeSyncAllowlist,
  isG5dB5RetryableEnvironmentFailure,
} from './g5d-resume-allowlist'

describe('g5dWritingResumeSyncAllowlist (I-1 按模式/冻结对象拆分)', () => {
  it('note_version 仅允许 409 note_revision_conflict（正例）', () => {
    const allowed = g5dWritingResumeSyncAllowlist('freeze_version', 'note_version')
    expect(allowed).toEqual(['note_revision_conflict'])
    expect(allowed).toContain('note_revision_conflict')
  })

  it('note_version 负例：拒绝 503 可重试码、异步失败码、泛化 conflict 与其他模式码', () => {
    const allowed = g5dWritingResumeSyncAllowlist('freeze_version', 'note_version')
    for (const code of [
      'note_snapshot_unavailable',
      'note_dependency_unavailable',
      'revision_changed',
      'writing_segment_not_sent',
      'conflict',
      'source_access_restricted',
      'consent_required',
      'note_access_restricted',
      'writing_access_revoked',
    ]) {
      expect(allowed, `${code} 不得被 note_version 同步拒绝接受`).not.toContain(code)
    }
  })

  it('source_version 保留版本码集合，拒绝 note/consent 码', () => {
    const allowed = g5dWritingResumeSyncAllowlist(
      'freeze_version',
      'source_version',
    )
    expect(allowed).toEqual(G5_VERSION_CODES)
    for (const code of [
      'selection_version_unavailable',
      'scope_selected_version_unavailable',
      'source_access_restricted',
    ]) {
      expect(allowed).toContain(code)
    }
    expect(allowed).not.toContain('note_revision_conflict')
    expect(allowed).not.toContain('consent_required')
  })

  it('revoke_source 只接受 source access 码；invalidate_consent 只接受 consent 码', () => {
    const sourceAllowed = g5dWritingResumeSyncAllowlist('revoke_source', 'note_version')
    expect(sourceAllowed).toEqual(G5_SOURCE_ACCESS_CODES)
    expect(sourceAllowed).toContain('writing_access_revoked')
    expect(sourceAllowed).not.toContain('consent_required')
    expect(sourceAllowed).not.toContain('note_revision_conflict')

    const consentAllowed = g5dWritingResumeSyncAllowlist(
      'invalidate_consent',
      'note_version',
    )
    expect(consentAllowed).toEqual(G5_CONSENT_CODES)
    expect(consentAllowed).toContain('consent_scheme_upgrade_required')
    expect(consentAllowed).not.toContain('source_access_restricted')
    expect(consentAllowed).not.toContain('note_revision_conflict')
  })

  it('model_execution_revision 同步 allowlist 为空（必须走异步 202 分支）', () => {
    expect(
      g5dWritingResumeSyncAllowlist('freeze_version', 'model_execution_revision'),
    ).toEqual([])
  })

  it('未知模式/冻结对象 fail-closed 为空集合', () => {
    expect(g5dWritingResumeSyncAllowlist('unknown', 'note_version')).toEqual([])
    expect(g5dWritingResumeSyncAllowlist('freeze_version', 'unknown')).toEqual([])
  })

  it('异步失败码只包含 worker 发送前稳定码', () => {
    expect(G5_WRITING_ASYNC_FAILURE_CODES).toEqual([
      'writing_segment_not_sent',
      'revision_changed',
    ])
    expect(G5_WRITING_ASYNC_FAILURE_CODES).not.toContain('note_revision_conflict')
    expect(G5_WRITING_ASYNC_FAILURE_CODES).not.toContain('conflict')
  })
})

describe('isG5dB5RetryableEnvironmentFailure (503 不计为漂移拒绝)', () => {
  it('5xx 或可重试 note 存储/依赖码视为环境故障', () => {
    expect(isG5dB5RetryableEnvironmentFailure(503, 'note_snapshot_unavailable')).toBe(true)
    expect(isG5dB5RetryableEnvironmentFailure(503, 'note_dependency_unavailable')).toBe(true)
    expect(isG5dB5RetryableEnvironmentFailure(500, null)).toBe(true)
    expect(isG5dB5RetryableEnvironmentFailure(409, 'note_snapshot_unavailable')).toBe(true)
    expect(isG5dB5RetryableEnvironmentFailure(502, 'note_revision_conflict')).toBe(true)
  })

  it('4xx 永久拒绝码不视为可重试环境故障', () => {
    expect(isG5dB5RetryableEnvironmentFailure(409, 'note_revision_conflict')).toBe(false)
    expect(isG5dB5RetryableEnvironmentFailure(403, 'note_access_restricted')).toBe(false)
    expect(isG5dB5RetryableEnvironmentFailure(403, 'consent_scheme_upgrade_required')).toBe(false)
    expect(isG5dB5RetryableEnvironmentFailure(400, null)).toBe(false)
  })
})
