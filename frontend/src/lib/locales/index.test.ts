import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { resources } from './index'
import { enUS } from './en-US'

const getKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
  return Object.keys(obj).reduce((res: string[], el) => {
    const val = obj[el]
    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      return [...res, ...getKeys(val as Record<string, unknown>, prefix + el + '.')]
    }
    return [...res, prefix + el]
  }, [])
}

// Flatten to a map of dotted-key -> string leaf value (skips non-string leaves).
const getLeafStrings = (
  obj: Record<string, unknown>,
  prefix = '',
  acc: Record<string, string> = {},
): Record<string, string> => {
  for (const el of Object.keys(obj)) {
    const val = obj[el]
    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      getLeafStrings(val as Record<string, unknown>, prefix + el + '.', acc)
    } else if (typeof val === 'string') {
      acc[prefix + el] = val
    }
  }
  return acc
}

// Collect the set of i18next `{{name}}` placeholder names in a string.
const doubleBracePlaceholders = (value: string): Set<string> => {
  const set = new Set<string>()
  for (const m of value.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
    set.add(m[1])
  }
  return set
}

// Find stray single-brace `{name}` tokens (the exact #998 drift). We strip the
// valid `{{...}}` pairs first, so only lone single-brace tokens remain.
const straySingleBraceTokens = (value: string): string[] => {
  const withoutDouble = value.replace(/\{\{\s*\w+\s*\}\}/g, '')
  return [...withoutDouble.matchAll(/\{\s*\w+\s*\}/g)].map(m => m[0])
}

describe('Locale Parity', () => {
  const enKeys = getKeys(enUS)

  // #1768 PR6：仅 en-US 与 zh-CN 必须同键同结构；其余 locale 允许缺键
  // （运行时由 translate-or-fallback 回退 en-US），但不得出现 en-US 没有的键。
  it('zh-CN should have the same keys as en-US', () => {
    const code = 'zh-CN'
    const resource = resources[code]
    const localeKeys = getKeys(resource.translation as Record<string, unknown>)

    const missing = enKeys.filter(key => !localeKeys.includes(key))
    const extra = localeKeys.filter(key => !enKeys.includes(key))

    expect(missing, `Missing keys in ${code}: ${missing.join(', ')}`).toEqual([])
    expect(extra, `Extra keys in ${code}: ${extra.join(', ')}`).toEqual([])
  })

  const otherLocales = Object.entries(resources).filter(
    ([code]) => code !== 'en-US' && code !== 'zh-CN',
  )

  it.each(otherLocales.map(([code, resource]) => [code, resource] as const))(
    '%s should not define keys absent from en-US',
    (code, resource) => {
      const localeKeys = getKeys(resource.translation as Record<string, unknown>)
      const extra = localeKeys.filter(key => !enKeys.includes(key))

      expect(extra, `Extra keys in ${code}: ${extra.join(', ')}`).toEqual([])
    },
  )
})

describe('Placeholder Parity', () => {
  const enLeaves = getLeafStrings(enUS)

  const locales = Object.entries(resources).filter(([code]) => code !== 'en-US')

  it.each(locales.map(([code, resource]) => [code, resource] as const))(
    '%s interpolation placeholders should match en-US',
    (code, resource) => {
      const localeLeaves = getLeafStrings(
        resource.translation as Record<string, unknown>,
      )

      const mismatches: string[] = []
      const strays: string[] = []

      for (const [key, enValue] of Object.entries(enLeaves)) {
        const localeValue = localeLeaves[key]
        // Missing keys are covered by the parity test; skip here.
        if (localeValue === undefined) continue

        const enSet = doubleBracePlaceholders(enValue)
        const localeSet = doubleBracePlaceholders(localeValue)

        const missing = [...enSet].filter(p => !localeSet.has(p))
        const extra = [...localeSet].filter(p => !enSet.has(p))
        if (missing.length || extra.length) {
          mismatches.push(
            `${key}: missing [${missing.join(', ')}] extra [${extra.join(', ')}]`,
          )
        }

        // A stray single-brace token is only drift if en-US expects a
        // placeholder there (i.e. the token name is a real placeholder).
        const stray = straySingleBraceTokens(localeValue).filter(tok => {
          const name = tok.replace(/[{}\s]/g, '')
          return enSet.has(name)
        })
        if (stray.length) {
          strays.push(`${key}: ${stray.join(', ')}`)
        }
      }

      expect(
        mismatches,
        `Placeholder mismatches in ${code}:\n${mismatches.join('\n')}`,
      ).toEqual([])
      expect(
        strays,
        `Single-brace placeholder(s) in ${code} that should be {{...}}:\n${strays.join('\n')}`,
      ).toEqual([])
    },
  )
})

describe('Long Report Citations Copy (#1442)', () => {
  const key = 'research.longReportCitationsNotRecorded'

  it('all 14 locales define a non-empty translation (not the key itself)', () => {
    const entries = Object.entries(resources)
    expect(entries).toHaveLength(14)

    const invalid: string[] = []
    for (const [code, resource] of entries) {
      const value: string | undefined = getLeafStrings(
        resource.translation as Record<string, unknown>,
      )[key]
      if (typeof value !== 'string' || value.trim() === '' || value === key) {
        invalid.push(
          `${code}: ${value === undefined ? '<missing>' : JSON.stringify(value)}`,
        )
      }
    }

    expect(invalid, `Invalid ${key} translations:\n${invalid.join('\n')}`).toEqual(
      [],
    )
  })

  it('en-US / zh-CN lock the agreed copy', () => {
    expect(getLeafStrings(enUS)[key]).toBe(
      'References were not recorded when this report was produced.',
    )
    expect(
      getLeafStrings(resources['zh-CN'].translation as Record<string, unknown>)[key],
    ).toBe('该报告生成时未记录引用来源。')
  })
})

describe('Unused Key Detection', () => {
  it(
    'all en-US leaf keys should be referenced in source files',
    () => {
      const srcDir = path.resolve(__dirname, '../../..')
      const localesDir = path.resolve(__dirname)

      const files = fs.readdirSync(srcDir, { recursive: true }) as string[]
      const sourceFiles = files.filter(f => {
        const full = path.join(srcDir, f)
        if (full.startsWith(localesDir)) return false
        if (f.endsWith('.test.ts') || f.endsWith('.test.tsx')) return false
        return f.endsWith('.ts') || f.endsWith('.tsx')
      })

      // Normalize optional chaining (t?.common?.key → t.common.key)
      // so that keys like "common.errorDetails" match "common?.errorDetails"
      const corpus = sourceFiles
        .map(f => fs.readFileSync(path.join(srcDir, f), 'utf-8'))
        .join('\n')
        .replace(/\?\./g, '.')

      // Plural forms (key_one, key_other, …) are resolved by i18next from the
      // base key passed to t(), so check the base key instead.
      const pluralSuffix = /_(zero|one|two|few|many|other)$/
      const leafKeys = getKeys(enUS)
      const unused = leafKeys.filter(
        key => !corpus.includes(key.replace(pluralSuffix, '')),
      )

      expect(
        unused,
        `Found ${unused.length} unused i18n key(s):\n${unused.join('\n')}`,
      ).toEqual([])
    },
    30_000,
  )
})

// #1502 P7：目标壳任务历史新增文案在全部 locale 齐备（parity），且
// `submission.notObserved` 不再断言「未受理」这类未观测事实。
describe('#1502 P7 任务历史文案与提交状态措辞', () => {
  const asRecord = (value: unknown): Record<string, unknown> | null =>
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : null

  const requiredKeys = [
    'stageNotRecorded',
    'stageUnrecognized',
    'taskDetailsOpen',
    'taskDetailsLoading',
    'taskDetailsDenied',
    'taskDetailsError',
    'taskDetailsRetry',
    'taskTypeLabel',
    'taskAttemptsLabel',
    'taskUpdatedLabel',
    'taskErrorLabel',
  ]

  it('全部 locale 具备 rightPane 详情文案', () => {
    for (const [code, resource] of Object.entries(resources)) {
      const translation = resource.translation as Record<string, unknown>
      const rightPane = asRecord(
        asRecord(asRecord(translation.research)?.target)?.rightPane,
      )
      expect(rightPane, code).toBeTruthy()
      for (const key of requiredKeys) {
        expect(typeof rightPane?.[key], `${code}.${key}`).toBe('string')
      }
      expect(rightPane?.tasksUnavailable, `${code}.tasksUnavailable`).toBeUndefined()
    }
  })

  it('notObserved 只陈述「未记录」，不断言未受理', () => {
    for (const [code, resource] of Object.entries(resources)) {
      const translation = resource.translation as Record<string, unknown>
      const notObserved = asRecord(asRecord(translation.research)?.submission)?.notObserved
      expect(typeof notObserved, code).toBe('string')
      expect(notObserved as string, code).not.toMatch(/未受理|not accepted/i)
    }
  })
})
