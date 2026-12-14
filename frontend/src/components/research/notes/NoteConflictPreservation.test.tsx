/**
 * #1501 C3 UI 证据（组件级，非 Playwright）：
 * 真实 createNoteEditorMachine + 真实 NoteEditorView/NoteConflictDialog。
 *
 * 覆盖“沿用现有版本校验显示冲突，用户修改保留”的 UI 保留路径：
 * - 本地用户修改 -> 保存撞 409 note_revision_conflict -> 冲突对话框展示本地字节；
 * - 继续编辑：本地字节仍在编辑器，冲突期间不自动保存、不覆盖服务端并发版本；
 * - 另存为副本：新 Note 请求体携带本地字节，源 Note 服务端版本不被覆盖；
 * - 复制本地内容：剪贴板得到本地字节，编辑器仍保留本地文本。
 *
 * 说明：这是 jsdom 组件测试，不启动浏览器/Playwright；真实 409 与用户修改保留
 * 的 API/DB 证据由 #1501 C2/C3 conflict drill 单独覆盖。
 */
import { useCallback, useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NoteEditorView } from './NoteEditorView'
import {
  createNoteEditorMachine,
  type NoteEditorMachine,
} from '@/lib/research/notes/note-editor-machine'
import type {
  NoteApiClient,
  NoteD2CopyRequest,
  NoteD2SaveRequest,
} from '@/lib/research/notes/note-client'
import type {
  NoteApiError,
  NoteCapabilities,
  NoteReceipt,
  ResearchNoteD2,
} from '@/lib/research/notes/types'

vi.mock('@/lib/hooks/use-translation', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key} ${Object.values(opts).join(' ')}` : key,
  }),
}))

vi.mock('@/components/ui/markdown-editor', () => ({
  MarkdownEditor: ({
    value,
    onChange,
    preview,
  }: {
    value?: string
    onChange?: (value?: string) => void
    preview?: string
  }) => (
    <textarea
      data-testid="markdown-editor"
      data-preview={preview}
      value={value ?? ''}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}))

const PROJECT_ID = 'proj_c3'
const NOTE_ID = 'note_c3'
const NOTE_TITLE = 'C3 冲突保留笔记'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_COPY = 'c'.repeat(64)
const SERVER_INITIAL = '服务端初始正文\n第二行'
const LOCAL_DRAFT = '用户本地修改：保留这段字节\n- 第一项\n- 第二项'
const LOCAL_DRAFT_MORE = `${LOCAL_DRAFT}\n继续编辑补充`
const SERVER_UPDATED = '另一处修改后的服务端正文'

const CAPABILITIES: NoteCapabilities = {
  noteEditor: { available: true, reason: null },
  noteEditorExisting: { available: true, reason: null },
  markdownExport: { available: false, reason: 'not_ready' },
  writingLocal: { available: false, reason: 'not_ready' },
  writingExternal: { available: false, reason: 'not_ready' },
}

const machines: NoteEditorMachine[] = []

afterEach(() => {
  cleanup()
  for (const machine of machines) machine.dispose()
  machines.length = 0
})

function makeNote(overrides: Partial<ResearchNoteD2> = {}): ResearchNoteD2 {
  return {
    note_id: NOTE_ID,
    project_id: PROJECT_ID,
    title: NOTE_TITLE,
    content: SERVER_INITIAL,
    note_type: 'human',
    created_at: '2026-12-15T03:50:00Z',
    updated_at: '2026-12-15T03:50:00Z',
    revision: 1,
    snapshot_hash: HASH_A,
    edit_schema: 'd2-v1',
    access_state: 'visible',
    ...overrides,
  }
}

function conflictError(note: ResearchNoteD2): NoteApiError {
  return {
    code: 'note_revision_conflict',
    message: 'note changed on server',
    retryable: false,
    status: 409,
    currentRevision: note.revision,
    currentSnapshotHash: note.snapshot_hash,
  }
}

function createHarness(options: { writeClipboard?: (text: string) => Promise<void> } = {}) {
  const server = { note: makeNote() }
  const saveBodies: NoteD2SaveRequest[] = []
  const copyBodies: NoteD2CopyRequest[] = []
  const copies: Array<{ note_id: string; title: string; content: string }> = []
  let mutationSeq = 0

  const getNote = vi.fn(
    async (_projectId: string, noteId: string): Promise<ResearchNoteD2> => {
      if (noteId !== server.note.note_id) throw new Error(`unexpected note ${noteId}`)
      return { ...server.note }
    },
  )

  const saveNote = vi.fn(
    async (
      _projectId: string,
      _noteId: string,
      body: NoteD2SaveRequest,
    ): Promise<NoteReceipt> => {
      saveBodies.push(body)
      if (body.expected_revision !== server.note.revision) {
        // 与真实后端一致：旧基线 revision 保存永远不能覆盖已推进的服务端版本。
        throw conflictError(server.note)
      }
      const nextRevision = (server.note.revision ?? 0) + 1
      const nextHash = 'd'.repeat(64)
      server.note = {
        ...server.note,
        title: body.title,
        content: body.content,
        revision: nextRevision,
        snapshot_hash: nextHash,
        updated_at: '2026-12-15T04:00:00Z',
      }
      return {
        note_id: server.note.note_id,
        mutation_id: body.mutation_id,
        applied_revision: nextRevision,
        snapshot_hash: nextHash,
        saved_at: '2026-12-15T04:00:00Z',
        replayed: false,
      }
    },
  )

  const copyNote = vi.fn(
    async (
      _projectId: string,
      _noteId: string,
      body: NoteD2CopyRequest,
    ): Promise<NoteReceipt> => {
      copyBodies.push(body)
      const copyId = `note_copy_c3_${copyBodies.length}`
      // 服务端 copies：正文取请求内容（本地草稿），不从源 Note 最新版复制。
      copies.push({ note_id: copyId, title: body.title, content: body.content })
      return {
        note_id: copyId,
        mutation_id: body.mutation_id,
        applied_revision: 1,
        snapshot_hash: HASH_COPY,
        saved_at: '2026-12-15T04:00:01Z',
        replayed: false,
      }
    },
  )

  const unused = vi.fn(async () => {
    throw new Error('unexpected note client call')
  })

  const client = {
    listNotes: unused,
    getNote,
    createNote: unused,
    saveNote,
    deleteNote: unused,
    enableNoteEditing: unused,
    copyNote,
    insertFragment: unused,
    createNoteFragment: unused,
  } as unknown as NoteApiClient

  const machine = createNoteEditorMachine({
    projectId: PROJECT_ID,
    viewerUserId: 'user_c3',
    isAdminReadonly: false,
    authGeneration: 1,
    capabilities: CAPABILITIES,
    client,
    storage: null,
    tabId: `tab_c3_${Date.now()}`,
    now: () => new Date('2026-12-15T04:00:00.000Z'),
    nextMutationId: () => `mut_c3_${++mutationSeq}`,
    // 冲突前允许短 debounce；保存按钮会先清掉它。冲突后必须暂停自动保存。
    debounceMs: 20,
    writeClipboard: options.writeClipboard,
  })
  machines.push(machine)

  return { server, saveBodies, copyBodies, copies, getNote, saveNote, copyNote, machine }
}

function Harness({
  machine,
  onCopySaved,
}: {
  machine: NoteEditorMachine
  onCopySaved?: (noteId: string) => void
}) {
  const subscribe = useCallback(
    (listener: () => void) => machine.subscribe(listener),
    [machine],
  )
  const getSnapshot = useCallback(() => machine.getState(), [machine])
  const state = useSyncExternalStore(subscribe, getSnapshot)
  return (
    <NoteEditorView
      state={state}
      actions={machine.getActions()}
      capabilities={CAPABILITIES}
      onRequestClose={vi.fn()}
      onCopySaved={onCopySaved}
    />
  )
}

async function injectConcurrentUpdateAndSave(
  h: ReturnType<typeof createHarness>,
): Promise<void> {
  // 并发编辑窗口：编辑器基线仍为 revision 1，服务端已推进到 revision 2。
  h.server.note = {
    ...h.server.note,
    revision: 2,
    snapshot_hash: HASH_B,
    content: SERVER_UPDATED,
    updated_at: '2026-12-15T03:59:00Z',
  }
  fireEvent.click(screen.getByTestId('note-editor-save-now'))
  await screen.findByTestId('note-conflict-dialog')
}

describe('#1501 C3 UI: conflict dialog preserves local user edits', () => {
  it('真实状态机 409 后展示本地修改字节；继续编辑不自动保存、不覆盖服务端', async () => {
    const onCopySaved = vi.fn()
    const h = createHarness()
    render(<Harness machine={h.machine} onCopySaved={onCopySaved} />)
    await act(async () => {
      await h.machine.getActions().openNote(NOTE_ID)
    })
    fireEvent.change(screen.getByTestId('markdown-editor'), {
      target: { value: LOCAL_DRAFT },
    })
    expect(h.machine.getState().content).toBe(LOCAL_DRAFT)

    await injectConcurrentUpdateAndSave(h)

    // 真实状态机：409 进入 conflict 状态，携带服务端当前 revision/hash。
    expect(h.machine.getState()).toMatchObject({
      saveStatus: 'conflict',
      conflict: { currentRevision: 2, currentSnapshotHash: HASH_B },
      content: LOCAL_DRAFT,
    })
    // 请求绑定旧基线 revision 1，正文是本地用户修改字节。
    expect(h.saveNote).toHaveBeenCalledTimes(1)
    expect(h.saveBodies[0]).toMatchObject({
      expected_revision: 1,
      title: NOTE_TITLE,
      content: LOCAL_DRAFT,
    })
    // 服务端并发版本未被旧基线覆盖。
    expect(h.server.note).toMatchObject({
      revision: 2,
      snapshot_hash: HASH_B,
      content: SERVER_UPDATED,
    })

    // 冲突对话框展示本地内容原文（逐字节）与当前服务端 revision。
    expect(screen.getByTestId('note-conflict-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('note-conflict-local-content').textContent).toBe(LOCAL_DRAFT)
    expect(screen.getByTestId('note-conflict-current-revision')).toHaveTextContent('2')
    expect(screen.queryByRole('button', { name: /merge|合并/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /overwrite|覆盖/i })).toBeNull()

    // 409 后没有自动重试/自动覆盖；等过一个 debounce 窗口仍只有一次保存请求。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    expect(h.saveNote).toHaveBeenCalledTimes(1)

    // 用户选择“继续编辑”：本地字节仍在编辑器，对话框关闭，服务端版本不变。
    fireEvent.click(screen.getByTestId('note-conflict-keep-editing'))
    await waitFor(() => expect(screen.queryByTestId('note-conflict-dialog')).toBeNull())
    expect(screen.getByTestId('markdown-editor')).toHaveValue(LOCAL_DRAFT)
    expect(h.machine.getState().content).toBe(LOCAL_DRAFT)
    expect(h.server.note.content).toBe(SERVER_UPDATED)

    // 冲突期间继续输入也不触发自动保存（等过 debounce 窗口）。
    fireEvent.change(screen.getByTestId('markdown-editor'), {
      target: { value: LOCAL_DRAFT_MORE },
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    expect(screen.getByTestId('markdown-editor')).toHaveValue(LOCAL_DRAFT_MORE)
    expect(h.machine.getState().content).toBe(LOCAL_DRAFT_MORE)
    expect(h.saveNote).toHaveBeenCalledTimes(1)
    expect(h.server.note.content).toBe(SERVER_UPDATED)
    expect(onCopySaved).not.toHaveBeenCalled()
  })

  it('409 后另存为副本：副本正文为本地修改字节，源 Note 服务端版本不被覆盖', async () => {
    const onCopySaved = vi.fn()
    const h = createHarness()
    render(<Harness machine={h.machine} onCopySaved={onCopySaved} />)
    await act(async () => {
      await h.machine.getActions().openNote(NOTE_ID)
    })
    fireEvent.change(screen.getByTestId('markdown-editor'), {
      target: { value: LOCAL_DRAFT },
    })
    await injectConcurrentUpdateAndSave(h)
    expect(h.machine.getState().saveStatus).toBe('conflict')

    fireEvent.click(screen.getByTestId('note-conflict-save-as-copy'))
    await waitFor(() => expect(onCopySaved).toHaveBeenCalledWith('note_copy_c3_1'))

    // copies 请求携带本地草稿基线 + 本地正文；新 Note 正文就是用户本地修改。
    expect(h.copyNote).toHaveBeenCalledTimes(1)
    expect(h.copyBodies[0]).toMatchObject({
      source_revision: 1,
      source_snapshot_hash: HASH_A,
      title: NOTE_TITLE,
      content: LOCAL_DRAFT,
    })
    expect(h.copyBodies[0].mutation_id).toMatch(/^mut_c3_/)
    expect(h.copies).toEqual([
      { note_id: 'note_copy_c3_1', title: NOTE_TITLE, content: LOCAL_DRAFT },
    ])

    // 没有对源 Note 发出覆盖写：唯一一次 saveNote 仍是冲突前那次失败尝试。
    expect(h.saveNote).toHaveBeenCalledTimes(1)
    expect(h.saveBodies[0].content).toBe(LOCAL_DRAFT)
    expect(h.server.note).toMatchObject({
      revision: 2,
      snapshot_hash: HASH_B,
      content: SERVER_UPDATED,
    })
    expect(h.getNote).toHaveBeenCalledTimes(2)

    // 副本保存成功后源编辑器回读服务端最新版；本地字节保留在新副本中。
    await waitFor(() => expect(screen.queryByTestId('note-conflict-dialog')).toBeNull())
    expect(screen.getByTestId('markdown-editor')).toHaveValue(SERVER_UPDATED)
    expect(h.machine.getState()).toMatchObject({
      content: SERVER_UPDATED,
      saveStatus: 'saved',
      conflict: null,
    })
  })

  it('冲突对话框复制本地内容：剪贴板得到本地字节，编辑器不被服务端版覆盖', async () => {
    const clipboardWrites: string[] = []
    const h = createHarness({
      writeClipboard: async (text) => {
        clipboardWrites.push(text)
      },
    })
    render(<Harness machine={h.machine} />)
    await act(async () => {
      await h.machine.getActions().openNote(NOTE_ID)
    })
    fireEvent.change(screen.getByTestId('markdown-editor'), {
      target: { value: LOCAL_DRAFT },
    })
    await injectConcurrentUpdateAndSave(h)

    fireEvent.click(screen.getByTestId('note-conflict-copy-local'))
    await waitFor(() => expect(clipboardWrites).toEqual([LOCAL_DRAFT]))

    expect(screen.getByTestId('note-conflict-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('markdown-editor')).toHaveValue(LOCAL_DRAFT)
    expect(h.machine.getState().content).toBe(LOCAL_DRAFT)
    expect(h.copyNote).not.toHaveBeenCalled()
    expect(h.saveNote).toHaveBeenCalledTimes(1)
    expect(h.server.note.content).toBe(SERVER_UPDATED)
  })
})
