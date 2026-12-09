import type { Page, Route } from '@playwright/test'

/**
 * #1482 浏览器验收夹具。
 *
 * - 宿主页由 Playwright `page.route` 提供，只做契约 v0 的 ready/token 握手；
 * - `/v1/research/**` 同样由 `page.route` 拦截，不依赖真实 Gateway / 登录态；
 * - 所有响应字段按前端防御性解析器的契约构造，避免“测试通过但页面空态”。
 */

export const PROJECT_ID = 'p-e2e'
export const JOB_ID = 'job-e2e-1'
export const SESSION_ID = 'sess_e2e_node'

export const HOST_PATH = '/__e2e_host'

/** 仅用于本地验收的未签名 JWT；claims 由浏览器端 base64 解码，不验签。 */
export function makeToken(): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  const header = encode({ alg: 'none', typ: 'JWT' })
  const payload = encode({
    sub: 'user-e2e',
    project_id: PROJECT_ID,
    role: 'owner',
    scopes: ['research:read', 'research:write'],
    exp: Math.floor(Date.now() / 1000) + 3600,
  })
  return `${header}.${payload}.e2e-signature-not-verified`
}

/**
 * 宿主页：与真实 RDLens 主页面相同的 postMessage 握手。
 * iframe 同源（/research），因此不需要放宽 CSP/CORS。
 */
export function hostHtml(): string {
  const token = makeToken()
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>RDLens Research E2E host</title>
    <style>
      html, body { margin: 0; height: 100%; background: #f5f5f5; }
      iframe { display: block; width: 100%; height: 100%; border: 0; }
    </style>
  </head>
  <body>
    <iframe id="research-frame" data-testid="research-frame" title="RDLens Research"></iframe>
    <script>
      (function () {
        var token = ${JSON.stringify(token)};
        var frame = document.getElementById('research-frame');
        window.__e2e = { token: token, ready: false, authenticated: false };
        window.addEventListener('message', function (event) {
          if (event.origin !== window.location.origin) return;
          if (event.source !== frame.contentWindow) return;
          var data = event.data;
          if (!data || data.schema !== 'research-v0') return;
          if (data.type === 'ready') {
            window.__e2e.ready = true;
            frame.contentWindow.postMessage(
              {
                schema: 'research-v0',
                channel: data.channel,
                nonce: data.nonce,
                type: 'token',
                token: token,
                expires_at: Date.now() + 3600000,
                project: { name: 'E2E Project' },
              },
              window.location.origin,
            );
            window.__e2e.authenticated = true;
            return;
          }
        });
        frame.src = '/research';
      })();
    </script>
  </body>
</html>`
}

const LONG_TITLE =
  '证据链与跨来源一致性检查：这个节点标题故意很长，用于在 900px 视口内制造横向溢出并固定真实 DOM 结构'

function node(
  id: string,
  parent: string | null,
  title: string,
  summary: string,
  children: string[],
  citations: number[] = [],
): Record<string, unknown> {
  return {
    node_id: id,
    parent_id: parent,
    kind: 'claim',
    stance: 'support',
    title,
    summary,
    citation_ids: citations,
    children_order: children,
    evidence_status: 'supported',
    available: true,
    source_deps: ['source-e2e-1'],
  }
}

export function mindMapDocument(): Record<string, unknown> {
  const nodes = [
    node('node-root', null, 'E2E 导图根节点', '根节点摘要', [
      'node-a',
      'node-b',
      'node-b1',
    ]),
    node('node-a', 'node-root', `${LONG_TITLE}（A）`, 'A 节点摘要', ['node-a1'], [1]),
    node('node-a1', 'node-a', `${LONG_TITLE}（A1）`, 'A1 节点摘要', [], [1]),
    node('node-b', 'node-root', `${LONG_TITLE}（B）`, 'B 节点摘要', ['node-b2'], [1]),
    node('node-b1', 'node-root', 'B1 节点', 'B1 节点摘要', [], [1]),
    node('node-b2', 'node-b', 'B2 节点', 'B2 节点摘要', [], [1]),
  ]
  return {
    schema_version: '1',
    job_id: JOB_ID,
    generation_id: 'gen-mind-map-e2e',
    project_id: PROJECT_ID,
    model: { model_id: 'model-e2e', provider_id: 'e2e', execution_revision: 1 },
    response_language: 'zh-CN',
    focus: 'E2E 验收导图',
    status: 'complete',
    sources: [
      {
        source_id: 'source-e2e-1',
        doc_id: 'doc-e2e-1',
        doc_version: 'v1',
        title: 'E2E 证据来源',
        state: 'ready',
        processed_chunks: 2,
        total_chunks: 2,
      },
    ],
    coverage: {
      selected_sources: 1,
      processed_sources: 1,
      partial_sources: 0,
      unprocessed: [],
    },
    root_node_id: 'node-root',
    nodes,
    citations: [
      {
        citation_id: 1,
        source_id: 'source-e2e-1',
        doc_id: 'doc-e2e-1',
        doc_version: 'v1',
        chunk_id: 'chunk-e2e-1',
        page_idx: 0,
        available: true,
        original_text: 'E2E 证据原文用于引用阅读器验收。',
      },
    ],
  }
}

function messages(): Record<string, unknown>[] {
  return Array.from({ length: 24 }, (_, index) => ({
    message_id: `msg-${index + 1}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${index + 1} 条历史消息：用于验证节点栏 scrollTop 在 display:none 切换后仍然保留。`,
    thinking: '',
    citations: [],
    created_at: '2026-01-01T00:00:00Z',
  }))
}

function sessionDetail(nodeId: string): Record<string, unknown> {
  return {
    session: {
      session_id: SESSION_ID,
      title: 'E2E 节点会话',
      owner_user_id: 'user-e2e',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      record_visibility: 'private',
    },
    messages: messages(),
    cards: [],
    next_cursor: null,
    session_ref: {
      domain: 'research',
      kind: 'global',
      project_id: PROJECT_ID,
      session_id: SESSION_ID,
      source_id: null,
    },
    editor_revision: 1,
    editor_intent_hash: 'intent-e2e',
    mind_map_job_id: JOB_ID,
    mind_map_node_id: nodeId,
    mind_map_artifact_id: 'artifact-e2e',
    first_turn_state: 'accepted',
    first_turn_idempotency_key: null,
  }
}

function sseBody(answer: string): string {
  return [
    'event: answer',
    `data: ${JSON.stringify({ event_id: 1, type: 'answer', delta: answer })}`,
    '',
    'event: done',
    `data: ${JSON.stringify({ event_id: 2, type: 'done' })}`,
    '',
    '',
  ].join('\n')
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function fulfillJson(route: Route, value: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(value),
  })
}

/**
 * 安装 `/v1/research/**` 的 mock。按路径分流；未覆盖的读接口返回空页，
 * 写接口返回空对象，避免 404 噪声掩盖真正的契约错误。
 */
export async function installResearchMocks(page: Page): Promise<void> {
  await page.route('**/__e2e_host', async (route) => {
    await route.fulfill({ status: 200, contentType: 'text/html', body: hostHtml() })
  })

  await page.route('**/v1/research/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace(/^\/v1\/research\/projects\/[^/]+/, '')
    const method = request.method()

    if (method === 'GET' && path === '/models') {
      await fulfillJson(route, {
        models: [
          {
            model_id: 'model-e2e',
            display_name: 'E2E Mock Model',
            provider_id: 'mock-provider',
            context_window: 128000,
            data_egress: false,
            interactive_context_levels: ['focused', 'balanced', 'wide'],
          },
        ],
        capabilities: {
          mind_map_read: true,
          mind_map_create: true,
          mind_map_node_chat: true,
        },
      })
      return
    }

    if (method === 'GET' && path === '/execution-preferences') {
      await fulfillJson(route, {
        project_id: PROJECT_ID,
        default_context_level: 'focused',
        preferred_model_id: 'model-e2e',
        updated_by: 'user-e2e',
        updated_at: '2026-01-01T00:00:00Z',
      })
      return
    }

    if (method === 'GET' && path === '/external-egress-consent') {
      await fulfillJson(route, {
        consent: null,
        required_scope: {
          policy_version: 'e2e-v1',
          provider_destinations: ['mock-provider'],
          data_categories: ['query'],
          scope_hash: 'scope-e2e',
        },
      })
      return
    }

    if (method === 'GET' && path === '/sources') {
      await fulfillJson(route, {
        items: [
          {
            source_id: 'source-e2e-1',
            document_id: 'doc-e2e-1',
            document_version: 'v1',
            status: 'ready',
            content_hash: 'hash-e2e',
            synced_at: '2026-01-01T00:00:00Z',
            last_error: null,
          },
        ],
        next_cursor: null,
      })
      return
    }

    if (method === 'GET' && path === '/jobs') {
      await fulfillJson(route, { items: [], next_cursor: null })
      return
    }

    if (method === 'GET' && path === '/notes') {
      await fulfillJson(route, { items: [], next_cursor: null })
      return
    }

    if (method === 'GET' && path === '/mind-maps') {
      await fulfillJson(route, {
        items: [
          {
            job_id: JOB_ID,
            status: 'complete',
            focus: 'E2E 验收导图',
            model_id: 'model-e2e',
            response_language: 'zh-CN',
            source_count: 1,
            processed_sources: 1,
            partial_sources: 0,
            unprocessed_count: 0,
            unprocessed: [],
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
        next_cursor: null,
      })
      return
    }

    if (method === 'GET' && path === `/mind-maps/${JOB_ID}`) {
      await fulfillJson(route, mindMapDocument())
      return
    }

    if (
      method === 'GET' &&
      path === `/mind-maps/${JOB_ID}/sources/source-e2e-1/document`
    ) {
      await fulfillJson(route, {
        source_id: 'source-e2e-1',
        document_id: 'doc-e2e-1',
        document_version: 'v1',
        status: 'ready',
        content_hash: 'hash-e2e',
        synced_at: '2026-01-01T00:00:00Z',
        last_error: null,
        title: 'E2E 证据来源',
        source_type: 'markdown',
        file_available: false,
        markdown_chunks: [
          {
            chunk_id: 'chunk-e2e-1',
            page_idx: 0,
            markdown: 'E2E 证据原文用于引用阅读器验收。',
            chunk_ordinal: 0,
            content_hash: 'chunk-hash-e2e',
          },
        ],
      })
      return
    }

    if (method === 'POST' && path === '/chat/sessions') {
      const body = request.postDataJSON()
      const sessionId =
        isJsonObject(body) && typeof body.session_id === 'string'
          ? body.session_id
          : SESSION_ID
      const nodeId =
        isJsonObject(body) && typeof body.mind_map_node_id === 'string'
          ? body.mind_map_node_id
          : 'node-a'
      await fulfillJson(route, {
        session_ref: {
          domain: 'research',
          kind: 'global',
          project_id: PROJECT_ID,
          session_id: sessionId,
          source_id: null,
        },
        editor_revision: 1,
        editor_intent_hash: 'intent-e2e',
        mind_map_job_id: JOB_ID,
        mind_map_node_id: nodeId,
        mind_map_artifact_id: 'artifact-e2e',
        first_turn_idempotency_key: null,
        first_turn_state: 'accepted',
      })
      return
    }

    if (method === 'GET' && path.startsWith('/chat/sessions/')) {
      const nodeId = url.searchParams.get('node_id') ?? 'node-a'
      await fulfillJson(route, sessionDetail(nodeId))
      return
    }

    if (method === 'GET' && path === '/chat/sessions') {
      await fulfillJson(route, { items: [], next_cursor: null })
      return
    }

    if (method === 'POST' && path === '/chat') {
      const lastEventId = request.headers()['last-event-id']
      if (lastEventId === undefined) {
        const body = request.postDataJSON()
        const sessionId =
          isJsonObject(body) && typeof body.session_id === 'string'
            ? body.session_id
            : SESSION_ID
        const draftToken =
          isJsonObject(body) && typeof body.draft_token === 'string'
            ? body.draft_token
            : ''
        const editorIntentHash =
          isJsonObject(body) && typeof body.editor_intent_hash === 'string'
            ? body.editor_intent_hash
            : ''
        const editorRevision =
          isJsonObject(body) && typeof body.editor_revision === 'number'
            ? body.editor_revision
            : 1
        await fulfillJson(route, {
          acceptance_state: 'accepted',
          session_ref: {
            domain: 'research',
            kind: 'global',
            project_id: PROJECT_ID,
            session_id: sessionId,
            source_id: null,
          },
          generation_id: 'gen-turn-e2e',
          request_id: 'req-turn-e2e',
          draft_token: draftToken,
          editor_intent_hash: editorIntentHash,
          editor_revision: editorRevision,
        }, 202)
        return
      }
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: sseBody('E2E mock answer'),
      })
      return
    }

    if (method === 'GET') {
      await fulfillJson(route, { items: [], next_cursor: null })
      return
    }
    await fulfillJson(route, {})
  })
}

export async function bootResearch(page: Page): Promise<ReturnType<Page['frameLocator']>> {
  await page.goto(HOST_PATH)
  const frame = page.frameLocator('[data-testid="research-frame"]')
  await frame.getByTestId('rdlens-target-shell').waitFor({ timeout: 60_000 })
  return frame
}

export async function openMindMapDocument(
  frame: ReturnType<Page['frameLocator']>,
): Promise<void> {
  const entry = frame.getByTestId('rdlens-target-secondary-mind-map')
  await entry.waitFor({ state: 'visible', timeout: 30_000 })
  await entry.click()
  const historyItem = frame.locator(
    `[data-testid="rdlens-mind-map-history-item"][data-job-id="${JOB_ID}"]`,
  )
  await historyItem.waitFor({ state: 'visible', timeout: 30_000 })
  await historyItem.click()
  await frame.locator('[data-mind-map-node="node-root"]').waitFor({ state: 'visible' })
}
