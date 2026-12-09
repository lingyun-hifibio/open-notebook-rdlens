import { describe, expect, it } from 'vitest'

import {
  buildMindMapTree,
  isActiveMindMapJobStatus,
  isMindMapJob,
  mindMapFailureKey,
  mindMapJobFrom,
  mindMapNodeCitations,
  mindMapReadFailureKey,
  mindMapReasonKey,
  parseMindMapCreateResponse,
  parseMindMapDocument,
  parseMindMapSummaryPage,
  readMindMapCapabilities,
  resolveMindMapScope,
} from './mind-map'
import type { ResearchJob } from './types'

const citation = {
  citation_id: 1,
  source_id: 'src_1',
  doc_id: 'doc_1',
  doc_version: 'v1',
  chunk_id: 'chunk_1',
  page_idx: 4,
  available: true,
}

const node = {
  node_id: 'root',
  parent_id: null,
  kind: 'root',
  stance: 'overview',
  title: '根',
  summary: '摘要',
  citation_ids: [1],
  children_order: ['child'],
  evidence_status: 'sufficient',
  available: true,
}

const child = {
  node_id: 'child',
  parent_id: 'root',
  kind: 'theme',
  stance: 'finding',
  title: '子',
  summary: '',
  citation_ids: [],
  children_order: [],
  evidence_status: 'insufficient',
  available: false,
}

const document = {
  schema_version: 'mind-map-v1',
  job_id: 'job_1',
  generation_id: 'gen_1',
  project_id: 'proj_1',
  response_language: 'zh',
  focus: '关注点',
  status: 'partial',
  sources: [
    {
      source_id: 'src_1',
      doc_id: 'doc_1',
      doc_version: 'v1',
      title: '资料一',
      state: 'processed',
      reason_code: null,
      processed_chunks: 3,
      total_chunks: 4,
    },
  ],
  coverage: {
    selected_sources: 2,
    processed_sources: 1,
    partial_sources: 1,
    unprocessed: [{ source_id: 'src_2', reason_code: 'over_budget' }],
  },
  root_node_id: 'root',
  nodes: [node, child],
  citations: [citation],
}

function job(overrides: Partial<ResearchJob> = {}): ResearchJob {
  return {
    job_id: 'job_1',
    job_type: 'mind_map',
    project_id: 'proj_1',
    status: 'running',
    model_id: 'm1',
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
    ...overrides,
  } as ResearchJob
}

describe('mind-map parsers', () => {
  it('parses a complete document and keeps citation identity', () => {
    const parsed = parseMindMapDocument(document)
    expect(parsed).not.toBeNull()
    expect(parsed?.status).toBe('partial')
    expect(parsed?.nodes.map((item) => item.node_id)).toEqual(['root', 'child'])
    expect(mindMapNodeCitations(parsed!, parsed!.nodes[0])).toEqual([
      expect.objectContaining({ source_id: 'src_1', doc_version: 'v1', page_idx: 4 }),
    ])
  })

  it('rejects a document with duplicate node ids or a missing root', () => {
    expect(
      parseMindMapDocument({ ...document, nodes: [node, { ...child, node_id: 'root' }] }),
    ).toBeNull()
    expect(parseMindMapDocument({ ...document, root_node_id: 'missing' })).toBeNull()
  })

  it('rejects malformed citations instead of guessing fields', () => {
    expect(
      parseMindMapDocument({ ...document, citations: [{ ...citation, doc_version: '' }] }),
    ).toBeNull()
    expect(
      parseMindMapDocument({ ...document, citations: [{ ...citation, page_idx: '4' }] }),
    ).toBeNull()
  })

  it('rejects a node with a non-null/undefined parent_id mismatch', () => {
    const withoutParent = { ...child } as Record<string, unknown>
    delete withoutParent.parent_id
    expect(parseMindMapDocument({ ...document, nodes: [node, withoutParent] })).toBeNull()
  })

  it('parses create response only with a job id', () => {
    expect(parseMindMapCreateResponse({ job_id: 'job_1' })).toEqual({ job_id: 'job_1' })
    expect(parseMindMapCreateResponse({})).toBeNull()
    expect(parseMindMapCreateResponse({ job_id: '' })).toBeNull()
  })

  it('parses summary page and rejects invalid cursor', () => {
    const page = parseMindMapSummaryPage({
      items: [
        {
          job_id: 'job_1',
          status: 'complete',
          focus: null,
          model_id: 'm1',
          response_language: 'en',
          source_count: 2,
          processed_sources: 2,
          partial_sources: 0,
          unprocessed_count: 0,
          created_at: '2026-12-09T00:00:00Z',
        },
      ],
      next_cursor: 'c1',
    })
    expect(page?.items[0].job_id).toBe('job_1')
    expect(parseMindMapSummaryPage({ items: [], next_cursor: 1 })).toBeNull()
    expect(parseMindMapSummaryPage({ items: [{ job_id: 'j', status: 'running' }] })).toBeNull()
  })
})

describe('mind-map tree', () => {
  it('walks preorder, skips missing/duplicate children and collapses', () => {
    const parsed = parseMindMapDocument(document)!
    expect(buildMindMapTree(parsed.nodes, 'root', new Set()).map((row) => row.node.node_id)).toEqual([
      'root',
      'child',
    ])
    expect(
      buildMindMapTree(
        [...parsed.nodes, { ...child, node_id: 'loop', children_order: ['root'], parent_id: 'child' }],
        'root',
        new Set(['root']),
      ).map((row) => row.node.node_id),
    ).toEqual(['root'])
  })
})

describe('mind-map scope', () => {
  const available = ['src_1', 'src_2']

  it('resolves all/selected/single and fails closed on unavailable ids', () => {
    expect(
      resolveMindMapScope(
        { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        available,
      ),
    ).toEqual({ ok: true, sourceIds: ['src_1', 'src_2'] })
    expect(
      resolveMindMapScope(
        { mode: 'selected', sourceIds: ['src_2'], noteIds: [], singleSourceId: null },
        available,
      ),
    ).toEqual({ ok: true, sourceIds: ['src_2'] })
    expect(
      resolveMindMapScope(
        { mode: 'selected', sourceIds: ['ghost'], noteIds: [], singleSourceId: null },
        available,
      ),
    ).toEqual({ ok: false, reason: 'unavailable' })
    expect(
      resolveMindMapScope(
        { mode: 'single', sourceIds: [], noteIds: [], singleSourceId: 'ghost' },
        available,
      ),
    ).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('fails closed above the server source cap (200)', () => {
    const tooMany = Array.from({ length: 201 }, (_, index) => `src_${index}`)
    expect(
      resolveMindMapScope(
        { mode: 'all', sourceIds: [], noteIds: [], singleSourceId: null },
        tooMany,
      ),
    ).toEqual({ ok: false, reason: 'too_many' })
    expect(
      resolveMindMapScope(
        {
          mode: 'selected',
          sourceIds: tooMany,
          noteIds: [],
          singleSourceId: null,
        },
        tooMany,
      ),
    ).toEqual({ ok: false, reason: 'too_many' })
  })
})

describe('mind-map job projections', () => {
  it('accepts only mind_map jobs and detects active/completed states', () => {
    expect(isMindMapJob(job())).toBe(true)
    expect(isMindMapJob(job({ job_type: 'compare' }))).toBe(false)
    expect(isActiveMindMapJobStatus('queued')).toBe(true)
    expect(isActiveMindMapJobStatus('cancelling')).toBe(true)
    expect(isActiveMindMapJobStatus('completed')).toBe(false)
    const view = mindMapJobFrom(
      job({
        status: 'completed',
        mind_map: {
          status: 'partial',
          progress_stage: 'done',
          coverage: { selected: 2, processed: 1, partial: 1, unprocessed_count: 1 },
          selection: { selected: [], eligible: [], excluded: [] },
          failure: null,
          artifact_available: true,
          model_id: 'm1',
          response_language: 'zh',
        },
      }),
    )
    expect(view?.status).toBe('partial')
    expect(mindMapJobFrom(job({ job_type: 'compare' }))).toBeNull()
  })

  it('maps failure codes without leaking raw strings', () => {
    expect(mindMapFailureKey('mind_map_budget_invalid')).toBe(
      'research.mindMapWorkspace.create.budgetInvalid',
    )
    expect(mindMapFailureKey('unknown')).toBe('research.mindMapWorkspace.create.generationFailed')
    expect(mindMapReadFailureKey('mind_map_version_unavailable')).toBe(
      'research.mindMapWorkspace.reader.versionUnavailable',
    )
    expect(mindMapReadFailureKey('mind_map_weird')).toBe(
      'research.mindMapWorkspace.read.readFailed',
    )
    expect(mindMapReasonKey('over_budget')).toBe(
      'research.mindMapWorkspace.read.reasonOverBudget',
    )
    expect(mindMapReasonKey('no_permission')).toBe(
      'research.mindMapWorkspace.read.reasonRevoked',
    )
    expect(mindMapReasonKey('version_unlocatable')).toBe(
      'research.mindMapWorkspace.read.reasonNotFound',
    )
    expect(mindMapReasonKey('no_eligible_chunks')).toBe(
      'research.mindMapWorkspace.read.reasonNotParsed',
    )
    expect(mindMapReasonKey('weird')).toBe(
      'research.mindMapWorkspace.read.reasonUnknown',
    )
  })

  it('fails availability closed when the field is missing', () => {
    const parsed = parseMindMapDocument({
      ...document,
      nodes: [
        { ...node, available: undefined },
        { ...child, available: undefined },
      ],
      citations: [{ ...citation, available: undefined }],
    })
    expect(parsed?.nodes.every((item) => item.available === false)).toBe(true)
    expect(parsed?.citations[0]?.available).toBe(false)
  })

  it('keeps unprocessed reasons on history summaries', () => {
    const page = parseMindMapSummaryPage({
      items: [
        {
          job_id: 'job_1',
          status: 'partial',
          source_count: 2,
          unprocessed_count: 1,
          unprocessed: [{ source_id: 'src_2', reason_code: 'over_budget' }],
        },
      ],
      next_cursor: null,
    })
    expect(page?.items[0]?.unprocessed).toEqual([
      { source_id: 'src_2', reason_code: 'over_budget' },
    ])
  })

  it('reads capability flags fail-closed', () => {
    expect(readMindMapCapabilities(undefined)).toEqual({
      read: false,
      create: false,
      nodeChat: false,
    })
    expect(
      readMindMapCapabilities({ mind_map_read: true, mind_map_create: 'yes', mind_map_node_chat: 1 }),
    ).toEqual({ read: true, create: false, nodeChat: false })
  })
})
