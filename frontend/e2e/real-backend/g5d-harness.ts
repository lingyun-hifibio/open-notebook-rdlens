import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  expect,
  type APIRequestContext,
  type FrameLocator,
  type Page,
  type Request,
  type Response,
  type TestInfo,
} from "@playwright/test";

import {
  g5dEvidenceDir,
  newG5dRunId,
  redactText,
  redactValue,
  sanitizeHeaders,
} from "./g5d-redaction";
export { redactText, redactValue } from "./g5d-redaction";
export { scanUsageNumbers } from "../../src/lib/research/usage-scan";
export type { UsageScan } from "../../src/lib/research/usage-scan";

/**
 * G5-D 真实浏览器 E2E 的共享 harness（B1–B5）。
 *
 * 反 mock 契约（与 mind-map-real-backend.spec.ts 一致）：
 * - **禁止**对 `/v1/research/**` 注册任何 `page.route` / `route.fulfill`；
 *   这里唯一的 `page.route` 只服务宿主页 `/__e2e_host`；
 * - 所有 `/v1/research/**` 请求都打真实后端，HTTP 证据中的 `x-request-id`
 *   来自后端；harness 会把浏览器（含 iframe）与直连 API 请求/响应写入
 *   `http.json`，连同截图 / DOM / console / audit 一起落盘；
 * - 真实运行仍需先满足合并 + owner 口径 + preflight 门禁；未启用
 *   `RD_E2E_G5D_ENABLED=1` 时 spec 全部 skip。
 *
 * 权限/同意漂移的“真实变更”不在浏览器里伪造：由门禁环境的外部生命周期控制面
 * 完成（通知 RDLens PG/outbox 撤权、冻结版本或撤销同意），harness 只调用
 * `RD_E2E_G5D_LIFECYCLE_URL`（POST JSON：`{action, project_id, ...params}`），
 * 并在 finally 里 `restore` 快照。无控制面时明确失败，而不是 mock 后端。
 */

export const HOST_PATH = "/__e2e_host";

export type G5dB1Mode =
  "revoke_source" | "freeze_version" | "invalidate_consent";
export type G5dB5Mode = G5dB1Mode;
export type G5dB3Outcome = "deterministic_failed" | "sent_unknown";
export type G5dFreezeKind =
  "source_version" | "note_version" | "model_execution_revision";

export interface G5dEnv {
  readonly enabled: boolean;
  readonly backendUrl: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly sourceId: string | null;
  readonly sourceSearch: string | null;
  readonly lifecycleUrl: string | null;
  readonly lifecycleToken: string | null;
  readonly b1Mode: G5dMode;
  readonly b1ModelId: string | null;
  readonly b2ModelId: string | null;
  readonly b3ModelId: string | null;
  readonly b3Outcome: G5dB3Outcome;
  readonly b4SessionId: string | null;
  readonly b4SessionTitle: string | null;
  readonly b4LookupToken: string | null;
  readonly b4SseFixturePath: string | null;
  readonly b5NoteId: string | null;
  readonly b5Mode: G5dMode;
  readonly b5ModelId: string | null;
  readonly b5SourceId: string | null;
  readonly b1FreezeKind: G5dFreezeKind;
  readonly b1FreezeRevision: string | null;
  readonly b1NoteId: string | null;
  readonly b5FreezeKind: G5dFreezeKind;
  readonly b5FreezeRevision: string | null;
  readonly b4ContractMode: string;
  readonly b2SlowTimeoutMs: number;
  readonly b3SettleMs: number;
}

export type G5dMode = G5dB1Mode;

function trimmed(value: string | undefined): string | null {
  const text = value?.trim();
  return text !== undefined && text.length > 0 ? text : null;
}

function modeOf(value: string | undefined, fallback: G5dMode): G5dMode {
  const raw = trimmed(value);
  if (
    raw === "revoke_source" ||
    raw === "freeze_version" ||
    raw === "invalidate_consent"
  ) {
    return raw;
  }
  return fallback;
}

function outcomeOf(value: string | undefined): G5dB3Outcome {
  const raw = trimmed(value);
  if (raw === "sent_unknown") return "sent_unknown";
  return "deterministic_failed";
}

function freezeKindOf(
  value: string | undefined,
  fallback: G5dFreezeKind,
): G5dFreezeKind {
  const raw = trimmed(value);
  if (
    raw === "source_version" ||
    raw === "note_version" ||
    raw === "model_execution_revision"
  ) {
    return raw;
  }
  return fallback;
}

export function loadG5dEnv(): G5dEnv {
  const backendUrl = (
    trimmed(process.env.RD_E2E_BACKEND_URL) ?? "http://127.0.0.1:5056"
  ).replace(/\/+$/, "");
  return {
    enabled: trimmed(process.env.RD_E2E_G5D_ENABLED) === "1",
    backendUrl,
    projectId:
      trimmed(process.env.RD_E2E_PROJECT_ID) ??
      "usr_24_14cef18fae344a138ca35fca58b3768d",
    projectName:
      trimmed(process.env.RD_E2E_PROJECT_NAME) ?? "Issue 144 R2 Real Papers",
    sourceId: trimmed(process.env.RD_E2E_G5D_SOURCE_ID),
    sourceSearch: trimmed(process.env.RD_E2E_G5D_SOURCE_SEARCH),
    lifecycleUrl: trimmed(process.env.RD_E2E_G5D_LIFECYCLE_URL),
    lifecycleToken: trimmed(process.env.RD_E2E_G5D_LIFECYCLE_TOKEN),
    b1Mode: modeOf(process.env.RD_E2E_G5D_B1_MODE, "revoke_source"),
    b1ModelId: trimmed(process.env.RD_E2E_G5D_B1_MODEL_ID),
    b2ModelId: trimmed(process.env.RD_E2E_G5D_B2_MODEL_ID),
    b3ModelId: trimmed(process.env.RD_E2E_G5D_B3_MODEL_ID),
    b3Outcome: outcomeOf(process.env.RD_E2E_G5D_B3_OUTCOME),
    b4SessionId: trimmed(process.env.RD_E2E_G5D_RESTRICTED_SESSION_ID),
    b4SessionTitle: trimmed(process.env.RD_E2E_G5D_RESTRICTED_SESSION_TITLE),
    b4LookupToken: trimmed(process.env.RD_E2E_G5D_RESTRICTED_DRAFT_TOKEN),
    b4SseFixturePath: trimmed(process.env.RD_E2E_G5D_RESTRICTED_SSE_FIXTURE),
    b5NoteId: trimmed(process.env.RD_E2E_G5D_B5_NOTE_ID),
    b5Mode: modeOf(process.env.RD_E2E_G5D_B5_MODE, "revoke_source"),
    b5ModelId: trimmed(process.env.RD_E2E_G5D_B5_MODEL_ID),
    b5SourceId: trimmed(process.env.RD_E2E_G5D_B5_SOURCE_ID),
    b1FreezeKind: freezeKindOf(
      process.env.RD_E2E_G5D_B1_FREEZE_KIND,
      "source_version",
    ),
    b1FreezeRevision: trimmed(process.env.RD_E2E_G5D_B1_FREEZE_REVISION),
    b1NoteId: trimmed(process.env.RD_E2E_G5D_B1_NOTE_ID),
    b5FreezeKind: freezeKindOf(
      process.env.RD_E2E_G5D_B5_FREEZE_KIND,
      "note_version",
    ),
    b5FreezeRevision: trimmed(process.env.RD_E2E_G5D_B5_FREEZE_REVISION),
    b4ContractMode:
      trimmed(process.env.RD_E2E_G5D_B4_CONTRACT_MODE) ?? "c05-v1",
    b2SlowTimeoutMs: Number(
      trimmed(process.env.RD_E2E_G5D_B2_SLOW_TIMEOUT_MS) ?? 90_000,
    ),
    b3SettleMs: Number(trimmed(process.env.RD_E2E_G5D_B3_SETTLE_MS) ?? 8_000),
  };
}

export function requireG5dValue(
  value: string | null,
  envName: string,
  purpose: string,
): string {
  if (value === null) {
    throw new Error(
      `G5-D 门禁前置缺失：${envName}（${purpose}）。真实运行前按 e2e/real-backend/README-g5d.md 准备；本轮不 mock 后端。`,
    );
  }
  return value;
}

export function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export function projectApiPath(env: G5dEnv, suffix: string): string {
  return `/v1/research/projects/${encodeURIComponent(env.projectId)}${suffix}`;
}

export function apiUrl(env: G5dEnv, suffix: string): string {
  return `${env.backendUrl}${projectApiPath(env, suffix)}`;
}

export function isResearchApiUrl(env: G5dEnv, url: string): boolean {
  return url.startsWith(`${env.backendUrl}/v1/research/`);
}

interface BootstrapBody {
  token: string;
  expires_at: number;
  notebook_id: string;
  request_id: string;
}

function b64url(value: string): string {
  return Buffer.from(value, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** 与后端 `auth/security.py:create_jwt` 同 claims 的 HS256 现签。 */
function mintHostJwt(secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      sub: process.env.RD_E2E_USER_ID ?? "24",
      username: process.env.RD_E2E_USERNAME ?? "issue144_r2",
      email: process.env.RD_E2E_USER_EMAIL ?? "issue144-r2@hifibio.com",
      role: process.env.RD_E2E_USER_ROLE ?? "user",
      iat: now,
      nbf: now,
      exp: now + 3600,
    }),
  );
  const signature = createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export function resolveHostJwt(): string {
  const direct = trimmed(process.env.RD_E2E_AUTH_TOKEN);
  if (direct !== null) return direct;
  const file = trimmed(process.env.RD_E2E_AUTH_TOKEN_FILE);
  if (file !== null) return readFileSync(file, "utf8").trim();
  const secret = trimmed(process.env.RD_E2E_AUTH_JWT_SECRET);
  if (secret !== null) return mintHostJwt(secret);
  throw new Error(
    "缺少宿主 JWT：设置 RD_E2E_AUTH_TOKEN / RD_E2E_AUTH_TOKEN_FILE（现成 JWT）" +
      " 或 RD_E2E_AUTH_JWT_SECRET（测试内现签）。见 e2e/real-backend/README-real-backend.md。",
  );
}

/** 只服务宿主文档；iframe 仍由真实 `next dev` 提供。 */
export function hostHtml(
  researchToken: string,
  expiresAt: number,
  projectName: string,
  legacy = false,
): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>RDLens Research G5-D real-backend host</title>
    <style>
      html, body { margin: 0; height: 100%; background: #f5f5f5; }
      iframe { display: block; width: 100%; height: 100%; border: 0; }
    </style>
  </head>
  <body>
    <iframe id="research-frame" data-testid="research-frame" title="RDLens Research"></iframe>
    <script>
      (function () {
        var token = ${JSON.stringify(researchToken)};
        var expiresAt = ${JSON.stringify(expiresAt)};
        var frame = document.getElementById('research-frame');
        window.__e2e = { ready: false, authenticated: false };
        window.addEventListener('message', function (event) {
          if (event.origin !== window.location.origin) return;
          if (event.source !== frame.contentWindow) return;
          var data = event.data;
          if (!data || data.schema !== 'research-v0') return;
          if (data.type !== 'ready') return;
          window.__e2e.ready = true;
          frame.contentWindow.postMessage(
            {
              schema: 'research-v0',
              channel: data.channel,
              nonce: data.nonce,
              type: 'token',
              token: token,
              expires_at: expiresAt,
              project: { name: ${JSON.stringify(projectName)} },
            },
            window.location.origin,
          );
          window.__e2e.authenticated = true;
        });
        frame.src = ${JSON.stringify(legacy ? "/research?legacy=1" : "/research")};
      })();
    </script>
  </body>
</html>`;
}

export interface HttpRecord {
  readonly source: "browser" | "direct" | "lifecycle";
  readonly phase: "request" | "response";
  readonly method: string;
  readonly url: string;
  readonly path: string;
  status?: number;
  requestId?: string | null;
  contentType?: string | null;
  sse?: boolean;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: unknown;
  responseBody?: unknown;
  responseBodyTruncated?: boolean;
  error?: string;
}

interface RequestEntry extends HttpRecord {
  phase: "request";
}

interface PendingRecord {
  readonly request: Request;
  readonly entry: RequestEntry;
}

const MAX_BODY_CHARS = 500_000;

function parseMaybeJson(text: string): { value: unknown; truncated: boolean } {
  const truncated = text.length > MAX_BODY_CHARS;
  const slice = truncated ? text.slice(0, MAX_BODY_CHARS) : text;
  try {
    return { value: JSON.parse(slice), truncated };
  } catch {
    return { value: slice, truncated };
  }
}

/**
 * 捕获浏览器（含 iframe）的所有真实 `/v1/research/**` 请求/响应、
 * console 与直连 API 调用，收尾落盘证据。
 */
export class G5dRecorder {
  readonly records: HttpRecord[] = [];
  readonly consoleLines: string[] = [];
  readonly steps: Array<{ at: string; step: string; data: unknown }> = [];
  readonly lifecycle: Array<{
    action: string;
    status: number;
    response: unknown;
  }> = [];
  readonly runId = newG5dRunId();
  readonly summaryFiles = new Set<string>();
  private readonly pendingEntries = new Set<PendingRecord>();
  private readonly pendingBodies = new Set<Promise<void>>();
  private readonly secretValues = new Set<string>();
  private evidenceDirPath: string | null = null;
  private summaryData: Record<string, unknown> | null = null;

  constructor(
    readonly env: G5dEnv,
    readonly page: Page,
  ) {
    page.on("console", (message) => {
      if (this.consoleLines.length >= 1000) return;
      this.consoleLines.push(
        `[${message.type()}] ${message.text()} (${message.location().url}:${message.location().lineNumber})`,
      );
    });
    page.on("pageerror", (error) => {
      if (this.consoleLines.length >= 1000) return;
      this.consoleLines.push(`[pageerror] ${error.message}`);
    });
    page.on("request", (request) => {
      if (!isResearchApiUrl(env, request.url())) return;
      const requestBody = this.requestBodyOf(request);
      const entry: RequestEntry = {
        source: "browser",
        phase: "request",
        method: request.method(),
        url: this.redactString(request.url()),
        path: this.redactString(pathOf(request.url())),
        requestHeaders: sanitizeHeaders(request.headers(), this.secrets),
        ...(requestBody === undefined
          ? {}
          : { requestBody: this.redact(requestBody) }),
      };
      this.records.push(entry);
      this.pendingEntries.add({ request, entry });
    });
    page.on("response", (response) => {
      const request = response.request();
      if (!isResearchApiUrl(env, request.url())) return;
      const pending = [...this.pendingEntries].find(
        (item) => item.request === request,
      );
      if (pending !== undefined) this.pendingEntries.delete(pending);
      const contentType = response.headers()["content-type"] ?? null;
      const sse = contentType?.includes("text/event-stream") === true;
      const entry: HttpRecord = {
        source: "browser",
        phase: "response",
        method: request.method(),
        url: this.redactString(response.url()),
        path: this.redactString(pathOf(response.url())),
        status: response.status(),
        requestId: response.headers()["x-request-id"] ?? null,
        contentType,
        sse,
        responseHeaders: sanitizeHeaders(response.headers(), this.secrets),
      };
      this.records.push(entry);
      if (!sse && contentType?.includes("application/json") === true) {
        this.captureResponseBody(response, entry);
      }
    });
  }

  registerSecret(secret: string | null | undefined): void {
    if (secret !== null && secret !== undefined && secret.length >= 8) {
      this.secretValues.add(secret);
    }
  }

  private get secrets(): string[] {
    return [...this.secretValues];
  }

  redact(value: unknown): unknown {
    return redactValue(value, this.secrets);
  }

  redactString(text: string): string {
    return redactText(text, this.secrets);
  }

  evidenceDir(testInfo: TestInfo, slug: string): string {
    if (this.evidenceDirPath === null) {
      this.evidenceDirPath = g5dEvidenceDir(testInfo, slug, this.runId);
    }
    return this.evidenceDirPath;
  }

  private requestBodyOf(request: Request): unknown {
    try {
      const headers = request.headers();
      if (headers["content-type"]?.includes("application/json") === true) {
        return request.postDataJSON();
      }
      const raw = request.postData();
      if (raw === null) return undefined;
      return raw.length > 20_000 ? `${raw.slice(0, 20_000)}…[truncated]` : raw;
    } catch {
      return undefined;
    }
  }

  private captureResponseBody(response: Response, entry: HttpRecord): void {
    const task = response
      .text()
      .then((text) => {
        const { value, truncated } = parseMaybeJson(text);
        entry.responseBody = this.redact(value);
        if (truncated) entry.responseBodyTruncated = true;
      })
      .catch((error: unknown) => {
        entry.error = this.redactString(
          `response body unavailable: ${String(error)}`,
        );
      });
    this.pendingBodies.add(task);
    void task.finally(() => this.pendingBodies.delete(task));
  }

  mark(step: string, data: unknown = null): void {
    this.steps.push({
      at: new Date().toISOString(),
      step: `mark:${step}`,
      data: this.redact(data),
    });
  }

  setSummary(summary: Record<string, unknown>): void {
    this.summaryData = this.redact(summary) as Record<string, unknown>;
  }

  /** 直连 API（不走浏览器），记录完整请求/响应 JSON 作为证据。 */
  async call(
    request: APIRequestContext,
    url: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      data?: unknown;
      timeoutMs?: number;
      source?: "direct" | "lifecycle";
      label?: string;
    } = {},
  ): Promise<{
    status: number;
    text: string;
    json: unknown;
    headers: Record<string, string>;
    requestId: string | null;
  }> {
    const method = options.method ?? "GET";
    const source = options.source ?? "direct";
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const requestEntry: HttpRecord = {
      source,
      phase: "request",
      method,
      url: this.redactString(url),
      path: this.redactString(pathOf(url)),
      requestHeaders: sanitizeHeaders(headers, this.secrets),
      ...(options.data === undefined
        ? {}
        : { requestBody: this.redact(options.data) }),
    };
    this.records.push(requestEntry);
    try {
      const response = await request.fetch(url, {
        method,
        headers,
        ...(options.data === undefined ? {} : { data: options.data }),
        timeout: options.timeoutMs ?? 30_000,
      });
      const text = await response.text();
      const contentType = response.headers()["content-type"] ?? null;
      const { value, truncated } = parseMaybeJson(text);
      const responseHeaders = sanitizeHeaders(response.headers(), this.secrets);
      const requestId = response.headers()["x-request-id"] ?? null;
      this.records.push({
        source,
        phase: "response",
        method,
        url: this.redactString(url),
        path: this.redactString(pathOf(url)),
        status: response.status(),
        requestId,
        contentType,
        sse: contentType?.includes("text/event-stream") === true,
        responseHeaders,
        responseBody: this.redact(value),
        ...(truncated ? { responseBodyTruncated: true } : {}),
      });
      return {
        status: response.status(),
        text,
        json: value,
        headers: response.headers(),
        requestId,
      };
    } catch (error) {
      this.records.push({
        source,
        phase: "response",
        method,
        url: this.redactString(url),
        path: this.redactString(pathOf(url)),
        error: this.redactString(String(error)),
      });
      throw error;
    }
  }

  async flush(
    testInfo: TestInfo,
    slug: string,
    options: {
      status?: string;
      error?: unknown;
      summary?: Record<string, unknown>;
    } = {},
  ): Promise<string> {
    await Promise.allSettled([...this.pendingBodies]);
    const dir = this.evidenceDir(testInfo, slug);
    const httpPayload = JSON.stringify(this.redact(this.records), null, 2);
    writeFileSync(join(dir, "http.json"), httpPayload);
    const auditPayload = JSON.stringify(
      this.redact(
        this.records.filter(
          (record) =>
            record.path !== undefined && record.path.endsWith("/egress-audit"),
        ),
      ),
      null,
      2,
    );
    writeFileSync(join(dir, "audit.json"), auditPayload);
    const consoleText = `${this.redactString(this.consoleLines.join("\n"))}\n`;
    writeFileSync(join(dir, "console.log"), consoleText);
    const stepsPayload = JSON.stringify(this.redact(this.steps), null, 2);
    writeFileSync(join(dir, "steps.json"), stepsPayload);
    const marksPayload = JSON.stringify(
      this.redact(this.steps.filter((item) => item.step.startsWith("mark:"))),
      null,
      2,
    );
    writeFileSync(join(dir, "marks.json"), marksPayload);
    const lifecyclePayload = JSON.stringify(
      this.redact(this.lifecycle),
      null,
      2,
    );
    writeFileSync(join(dir, "lifecycle.json"), lifecyclePayload);
    const summary = {
      runId: this.runId,
      slug,
      status:
        options.status ?? (options.error === undefined ? "unknown" : "failed"),
      error:
        options.error === undefined || options.error === null
          ? null
          : this.redactString(String(options.error)),
      lifecycle: this.lifecycle,
      steps: this.steps,
      ...(this.summaryData ?? {}),
      ...(options.summary ?? {}),
    };
    const summaryPayload = JSON.stringify(this.redact(summary), null, 2);
    writeFileSync(join(dir, "summary.json"), summaryPayload);
    this.summaryFiles.add(`${slug}-summary.json`);
    await testInfo.attach(`${slug}-summary.json`, {
      body: summaryPayload,
      contentType: "application/json",
    });
    const metaPayload = JSON.stringify(
      {
        runId: this.runId,
        slug,
        flushedAt: new Date().toISOString(),
        status: options.status ?? null,
        summaries: [...this.summaryFiles],
      },
      null,
      2,
    );
    writeFileSync(join(dir, "meta.json"), metaPayload);
    await testInfo.attach(`${slug}-http.json`, {
      body: httpPayload,
      contentType: "application/json",
    });
    await testInfo.attach(`${slug}-audit.json`, {
      body: auditPayload,
      contentType: "application/json",
    });
    await testInfo.attach(`${slug}-console.log`, {
      body: consoleText,
      contentType: "text/plain",
    });
    await testInfo.attach(`${slug}-steps.json`, {
      body: stepsPayload,
      contentType: "application/json",
    });
    await testInfo.attach(`${slug}-marks.json`, {
      body: marksPayload,
      contentType: "application/json",
    });
    await testInfo.attach(`${slug}-lifecycle.json`, {
      body: lifecyclePayload,
      contentType: "application/json",
    });
    await testInfo.attach(`${slug}-meta.json`, {
      body: metaPayload,
      contentType: "application/json",
    });
    return dir;
  }
}

export async function apiCall(
  recorder: G5dRecorder,
  request: APIRequestContext,
  token: string,
  suffix: string,
  options: {
    method?: string;
    extraHeaders?: Record<string, string>;
    data?: unknown;
    timeoutMs?: number;
  } = {},
): Promise<{
  status: number;
  json: unknown;
  text: string;
  headers: Record<string, string>;
}> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(options.data === undefined
      ? {}
      : { "Content-Type": "application/json" }),
    ...(options.extraHeaders ?? {}),
  };
  return recorder.call(request, apiUrl(recorder.env, suffix), {
    method: options.method ?? "GET",
    headers,
    data: options.data,
    timeoutMs: options.timeoutMs,
  });
}

export async function expectApiStatus(
  result: { status: number; text: string },
  expected: number | number[],
  label: string,
): Promise<void> {
  const allowed = Array.isArray(expected) ? expected : [expected];
  expect(
    allowed,
    `${label}: HTTP ${result.status} ${result.text.slice(0, 500)}`,
  ).toContain(result.status);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class G5dLifecycle {
  constructor(
    private readonly env: G5dEnv,
    private readonly recorder: G5dRecorder,
    private readonly request: APIRequestContext,
  ) {
    this.recorder.registerSecret(env.lifecycleToken);
  }

  async call(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const url = requireG5dValue(
      this.env.lifecycleUrl,
      "RD_E2E_G5D_LIFECYCLE_URL",
      "权限/冻结/consent 漂移的真实变更控制面",
    );
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.env.lifecycleToken !== null) {
      headers.Authorization = `Bearer ${this.env.lifecycleToken}`;
    }
    const result = await this.recorder.call(this.request, url, {
      method: "POST",
      headers,
      data: { action, project_id: this.env.projectId, ...params },
      source: "lifecycle",
      timeoutMs: 20_000,
    });
    this.recorder.lifecycle.push({
      action,
      status: result.status,
      response: this.recorder.redact(result.json),
    });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(
        this.recorder.redactString(
          `lifecycle ${action} 失败：HTTP ${result.status} ${result.text.slice(0, 300)}（不得以 mock 代替真实变更）`,
        ),
      );
    }
    return result.json;
  }

  async snapshot(): Promise<unknown> {
    return this.call("snapshot");
  }

  async restore(snapshot: unknown): Promise<void> {
    await this.call("restore", { snapshot });
  }

  async mutate(
    mode: G5dMode,
    options: {
      sourceId?: string | null;
      freezeKind?: G5dFreezeKind;
      freezeRevision?: string | null;
      noteId?: string | null;
      modelId?: string | null;
      extra?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    const extra = options.extra ?? {};
    if (mode === "invalidate_consent") {
      await this.call("invalidate_consent", extra);
      return;
    }
    if (mode === "revoke_source") {
      const source = requireG5dValue(
        options.sourceId ?? null,
        "RD_E2E_G5D_SOURCE_ID",
        `${mode} 作用对象来源`,
      );
      await this.call("revoke_source", { source_id: source, ...extra });
      return;
    }

    // freeze_version 必须显式声明冻结对象（source_version / note_version /
    // model_execution_revision）与 revision；不能只传 source_id 冒充冻结。
    const freezeKind = options.freezeKind ?? "source_version";
    const payload: Record<string, unknown> = { freeze_target: freezeKind };
    if (freezeKind === "source_version") {
      const source = requireG5dValue(
        options.sourceId ?? null,
        "RD_E2E_G5D_SOURCE_ID",
        "source_version 冻结的来源对象",
      );
      payload.source_id = source;
      if (options.freezeRevision) payload.revision = options.freezeRevision;
    } else if (freezeKind === "note_version") {
      if (options.sourceId) payload.source_id = options.sourceId;
      payload.note_id = requireG5dValue(
        options.noteId ?? this.env.b5NoteId ?? this.env.b1NoteId,
        "RD_E2E_G5D_B5_NOTE_ID（或 RD_E2E_G5D_B1_NOTE_ID）",
        "note_version 冻结的 Note 对象",
      );
      if (options.freezeRevision) payload.revision = options.freezeRevision;
    } else {
      if (options.sourceId) payload.source_id = options.sourceId;
      payload.model_id = requireG5dValue(
        options.modelId ?? this.env.b5ModelId,
        "RD_E2E_G5D_B5_MODEL_ID",
        "model_execution_revision 冻结的模型对象",
      );
      payload.execution_revision = requireG5dValue(
        options.freezeRevision ?? null,
        "RD_E2E_G5D_B5_FREEZE_REVISION",
        "model_execution_revision 冻结的 execution_revision",
      );
    }
    await this.call("freeze_version", { ...payload, ...extra });
  }
}

export interface HostSession {
  readonly frame: FrameLocator;
  readonly token: string;
  readonly expiresAt: number;
}

export async function openG5dHost(
  page: Page,
  request: APIRequestContext,
  env: G5dEnv,
  recorder: G5dRecorder,
  options: { legacy?: boolean } = {},
): Promise<HostSession> {
  const health = await recorder.call(request, `${env.backendUrl}/health`);
  expect(health.status, "真实后端 /health").toBe(200);

  const hostJwt = resolveHostJwt();
  recorder.registerSecret(hostJwt);
  const bootstrap = await recorder.call(request, apiUrl(env, "/bootstrap"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${hostJwt}`,
      "Idempotency-Key": `g5d-bootstrap-${randomUUID()}`,
    },
  });
  expect(
    bootstrap.status,
    `bootstrap 失败: ${bootstrap.text.slice(0, 300)}`,
  ).toBe(200);
  const body = bootstrap.json as Partial<BootstrapBody> | null;
  const token = typeof body?.token === "string" ? body.token : null;
  const expiresAt =
    typeof body?.expires_at === "number" ? body.expires_at : null;
  expect(token !== null && token.length > 100, "bootstrap token 缺失").toBe(
    true,
  );
  expect(expiresAt !== null, "bootstrap expires_at 缺失").toBe(true);
  recorder.registerSecret(token);

  await page.route(`**${HOST_PATH}`, async (route) => {
    // 唯一 page.route：宿主文档。绝不拦截 /v1/research/**。
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: hostHtml(
        token as string,
        expiresAt as number,
        env.projectName,
        options.legacy === true,
      ),
    });
  });
  await page.goto(HOST_PATH, { waitUntil: "domcontentloaded" });
  const frame = page.frameLocator("#research-frame");
  if (options.legacy === true) {
    const pageMode = frame.getByTestId("research-page-mode");
    await expect(pageMode).toBeVisible({ timeout: 90_000 });
    await expect(pageMode).toHaveAttribute("data-mode", "legacy", {
      timeout: 30_000,
    });
    await expect(frame.getByTestId("workspace-tabs-row")).toBeVisible({
      timeout: 60_000,
    });
    recorder.mark("host-ready", { url: page.url(), legacy: true });
  } else {
    await expect(frame.getByTestId("rdlens-target-shell")).toBeVisible({
      timeout: 90_000,
    });
    await expect(frame.getByTestId("rdlens-target-main")).toBeVisible({
      timeout: 30_000,
    });
    recorder.mark("host-ready", { url: page.url() });
  }
  return { frame, token: token as string, expiresAt: expiresAt as number };
}

export async function closeRightPaneIfOpen(frame: FrameLocator): Promise<void> {
  const close = frame.getByTestId("rdlens-target-right-pane-close");
  if (await close.isVisible().catch(() => false)) {
    await close.click();
    await expect(close).toBeHidden({ timeout: 10_000 });
  }
}

export async function openRightPaneTasks(frame: FrameLocator): Promise<void> {
  await frame.getByTestId("rdlens-target-tasks-trigger").click();
  await expect(frame.getByTestId("rdlens-target-tasks-panel")).toBeVisible({
    timeout: 15_000,
  });
}

/**
 * 在左栏声明范围中选中指定 source（真实 `useResearchScope` 控件）。
 */
export async function selectSourceScope(
  frame: FrameLocator,
  env: G5dEnv,
  recorder: G5dRecorder,
  sourceIdOverride?: string,
): Promise<string> {
  const sourceId = requireG5dValue(
    sourceIdOverride ?? env.sourceId,
    sourceIdOverride === undefined
      ? "RD_E2E_G5D_SOURCE_ID"
      : "RD_E2E_G5D_B5_SOURCE_ID / RD_E2E_G5D_SOURCE_ID",
    "目标来源范围声明所需真实 source",
  );
  const searchText =
    sourceIdOverride === undefined ? (env.sourceSearch ?? sourceId) : sourceId;
  await closeRightPaneIfOpen(frame);
  const pane = frame.getByTestId("rdlens-target-sources-pane");
  await expect(pane).toBeVisible({ timeout: 20_000 });
  await pane
    .getByTestId("rdlens-target-sources-loading")
    .waitFor({ state: "hidden" })
    .catch(() => {});

  const selectedRadio = pane.getByTestId("rdlens-target-scope-selected");
  await selectedRadio.click();
  await expect(selectedRadio).toHaveAttribute("aria-checked", "true");

  const checkbox = pane.getByTestId(`rdlens-target-source-select-${sourceId}`);
  if (!(await checkbox.isVisible().catch(() => false))) {
    const search = pane.getByTestId("rdlens-target-sources-search");
    await expect(search).toBeVisible();
    await search.fill(searchText);
    await sleep(1_200);
    await checkbox
      .waitFor({ state: "visible", timeout: 20_000 })
      .catch(() => {});
  }
  if (!(await checkbox.isVisible().catch(() => false))) {
    const count = await pane.getByTestId("rdlens-target-source-row").count();
    throw new Error(
      `G5-D fixture：来源 ${sourceId} 未出现在目标来源列表（当前 ${count} 行；可设 RD_E2E_G5D_SOURCE_SEARCH）。` +
        " 不由 harness 伪造 source/权限。",
    );
  }
  const state = await checkbox.getAttribute("data-state");
  if (state !== "checked") await checkbox.click();
  await expect(checkbox).toHaveAttribute("data-state", "checked");
  const summary = await pane
    .getByTestId("rdlens-target-scope-summary")
    .innerText()
    .catch(() => "");
  recorder.mark("scope-selected", { sourceId, summary });
  return summary;
}

function extractSessionId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const candidates: unknown[] = [
    record.session_id,
    record.sessionId,
    (record.session_ref as Record<string, unknown> | undefined)?.session_id,
    (record.session as Record<string, unknown> | undefined)?.session_id,
    (record.session as Record<string, unknown> | undefined)?.sessionId,
    (
      (record.session as Record<string, unknown> | undefined)?.session as
        Record<string, unknown> | undefined
    )?.session_id,
    (
      (record.session as Record<string, unknown> | undefined)?.session as
        Record<string, unknown> | undefined
    )?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * 通过真实 UI 新建会话，并返回后端创建/切换的 session id（若 UI 尚未落服务端
 * 则可能为 null，后续以 HTTP 证据或 `/chat/sessions` 补取）。
 */
export async function newTargetConversation(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
): Promise<string | null> {
  await closeRightPaneIfOpen(frame);
  let button = frame.getByTestId("rdlens-target-new-conversation");
  if (!(await button.isVisible().catch(() => false))) {
    const noSessionNew = frame.getByTestId("rdlens-target-no-session-new");
    if (await noSessionNew.isVisible().catch(() => false))
      button = noSessionNew;
  }
  let sessionId: string | null = null;
  if (await button.isVisible().catch(() => false)) {
    await expect(button).toBeEnabled({ timeout: 30_000 });
    const responsePromise = page
      .waitForResponse(
        (response) => {
          const path = pathOf(response.url());
          return (
            response.request().method() === "POST" &&
            path === projectApiPath(env, "/chat/sessions")
          );
        },
        { timeout: 30_000 },
      )
      .catch(() => null);
    await button.click();
    const response = await responsePromise;
    if (response !== null) {
      try {
        sessionId = extractSessionId(await response.json());
      } catch {
        sessionId = null;
      }
    }
  }
  await expect(frame.getByTestId("chat-input")).toBeVisible({
    timeout: 30_000,
  });
  await expect(frame.getByTestId("chat-input")).toBeEnabled({
    timeout: 30_000,
  });
  recorder.mark("new-conversation", { sessionId });
  return sessionId;
}

/**
 * 全局模型栏：选 draft → 保存 → 若外部模型需同意则经真实同意对话框 ACK。
 * 必须在发送前完成，以便 B1 的退权/失效与发送之间不混入 consent guard。
 */
export async function selectModelAndConsent(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
  modelId: string,
): Promise<void> {
  const trigger = frame.getByTestId("global-model-summary-trigger");
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  const popover = frame.getByTestId("global-model-popover");
  if (!(await popover.isVisible().catch(() => false))) await trigger.click();
  await expect(popover).toBeVisible({ timeout: 10_000 });
  const select = popover.getByTestId("global-model-select");
  await expect(select).toBeEnabled({ timeout: 30_000 });
  const options = await select
    .locator("option")
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("value") ?? ""),
    );
  if (!options.includes(modelId)) {
    throw new Error(
      `G5-D fixture：模型 ${modelId} 不在真实模型目录（可用：${options.filter((v) => v.length > 0).join(", ")}）。`,
    );
  }
  await select.selectOption(modelId);
  const save = popover.getByTestId("global-model-save");
  await expect(save).toBeEnabled({ timeout: 10_000 });
  const patchPromise = page.waitForResponse(
    (response) => {
      const path = pathOf(response.url());
      return (
        ["PATCH", "PUT"].includes(response.request().method()) &&
        path === projectApiPath(env, "/execution-preferences")
      );
    },
    { timeout: 30_000 },
  );
  await save.click();
  const patchResponse = await patchPromise;
  expect(
    patchResponse.status(),
    `execution-preferences 保存失败：${patchResponse.status()}`,
  ).toBe(200);
  recorder.mark("model-selected", { modelId });

  // 外部模型需要确认：等 needsConsent 状态落定，若出现 consent 入口则真实 ACK。
  const consentButton = popover.getByTestId("global-model-consent");
  await consentButton
    .waitFor({ state: "visible", timeout: 4_000 })
    .catch(() => {});
  if (await consentButton.isVisible().catch(() => false)) {
    await consentButton.click();
    const dialog = frame.getByTestId("egress-consent-dialog");
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    const ackPromise = page.waitForResponse(
      (response) => {
        const path = pathOf(response.url());
        return (
          response.request().method() === "POST" &&
          path === projectApiPath(env, "/external-egress-consent")
        );
      },
      { timeout: 30_000 },
    );
    await dialog.getByTestId("egress-consent-confirm").click();
    const ack = await ackPromise;
    expect(ack.status(), "外发同意 ACK 失败").toBe(200);
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    recorder.mark("consent-confirmed", { modelId });
  }
  if (await popover.isVisible().catch(() => false)) {
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "hidden", timeout: 3_000 }).catch(() => {});
  }
  if (await popover.isVisible().catch(() => false)) {
    await trigger.click();
    await expect(popover).toBeHidden({ timeout: 5_000 });
  }
}

export async function fillDraftAndSend(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
  query: string,
): Promise<Response> {
  await closeRightPaneIfOpen(frame);
  const input = frame.getByTestId("chat-input");
  await expect(input).toBeVisible({ timeout: 20_000 });
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.click();
  await input.fill(query);
  const send = frame.getByTestId("chat-send");
  await expect(send).toBeEnabled({ timeout: 30_000 });
  const responsePromise = page.waitForResponse(
    (response) => {
      const path = pathOf(response.url());
      return (
        response.request().method() === "POST" &&
        path === projectApiPath(env, "/chat")
      );
    },
    { timeout: Math.max(env.b2SlowTimeoutMs, 60_000) },
  );
  recorder.mark("chat-send-clicked", { queryLength: query.length });
  await send.click();
  const response = await responsePromise;
  recorder.mark("chat-response", {
    status: response.status(),
    requestId: response.headers()["x-request-id"] ?? null,
  });
  return response;
}

export function extractErrorCode(payload: unknown): string | null {
  if (payload === null) return null;
  if (typeof payload === "string") {
    try {
      return extractErrorCode(JSON.parse(payload) as unknown);
    } catch {
      return null;
    }
  }
  if (typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  for (const key of ["code", "error_code"]) {
    if (typeof record[key] === "string" && (record[key] as string).length > 0) {
      return record[key] as string;
    }
  }
  const detail = record.detail;
  if (detail !== undefined) {
    const nested = extractErrorCode(detail);
    if (nested !== null) return nested;
  }
  if (record.error !== undefined) {
    const nested = extractErrorCode(record.error);
    if (nested !== null) return nested;
  }
  return null;
}

/** 记录 DOM 证据：截图、message area 文本与关键节点 innerText。 */
export async function captureDomEvidence(
  page: Page,
  recorder: G5dRecorder,
  testInfo: TestInfo,
  slug: string,
  target: FrameLocator,
  options: { label?: string } = {},
): Promise<{ screenshot: string; domText: string }> {
  const dir = recorder.evidenceDir(testInfo, slug);
  const label = options.label ?? "";
  const captureDir = label
    ? join(dir, label.replace(/[^A-Za-z0-9._-]/g, "-"))
    : dir;
  mkdirSync(captureDir, { recursive: true });
  const screenshot = join(captureDir, "page.png");
  await page.screenshot({ path: screenshot, fullPage: false });
  const domText = recorder.redactString(
    await target
      .locator("body")
      .innerText()
      .catch(() => ""),
  );
  writeFileSync(join(captureDir, "dom.txt"), `${domText}\n`);
  const html = recorder.redactString(
    await target
      .locator("body")
      .innerHTML()
      .catch(() => ""),
  );
  writeFileSync(join(captureDir, "dom.html"), html);
  const attachmentPrefix = label ? `${slug}-${label}` : slug;
  await testInfo.attach(`${attachmentPrefix}-page.png`, {
    path: screenshot,
    contentType: "image/png",
  });
  await testInfo.attach(`${attachmentPrefix}-dom.txt`, {
    body: `${domText}\n`,
    contentType: "text/plain",
  });
  recorder.mark("dom-captured", {
    label: label || null,
    screenshot,
    domTextLength: domText.length,
  });
  return { screenshot, domText };
}

export async function writeG5dEvidenceJson(
  testInfo: TestInfo,
  slug: string,
  filename: string,
  payload: unknown,
  recorder: G5dRecorder,
): Promise<string> {
  const dir = recorder.evidenceDir(testInfo, slug);
  const path = join(dir, filename);
  const body = JSON.stringify(recorder.redact(payload), null, 2);
  writeFileSync(path, body);
  await testInfo.attach(`${slug}-${filename}`, {
    body,
    contentType: "application/json",
  });
  return path;
}

export const ZERO_USAGE_LABEL_PATTERNS: readonly RegExp[] = [
  /0\s*in\s*\/\s*0\s*out/i,
  /\b0\s*(?:in|input)\b[^\n]{0,20}\b0\s*(?:out|output)\b/i,
  /0\s*输入[^\n]{0,20}0\s*输出/,
  /输入\s*0[^\n]{0,20}输出\s*0/,
  /0\s*prompt\s*tokens?[^\n]{0,20}0\s*(?:completion|output)\s*tokens?/i,
  /0\s*个?\s*输入\s*tokens?[^\n]{0,20}0\s*个?\s*输出\s*tokens?/i,
  /\b0\s*tokens?\s*(?:in|input)[^\n]{0,20}\b0\s*tokens?\s*(?:out|output)\b/i,
  /0\s*(?:input|prompt)[^\n]{0,20}0\s*(?:output|completion)\b/i,
];

export function assertNoZeroUsageLabel(domText: string, where: string): void {
  for (const pattern of ZERO_USAGE_LABEL_PATTERNS) {
    expect(
      pattern.test(domText),
      `${where}: DOM 不得把受限/未知 usage 显示成零用量（命中 ${String(pattern)}）`,
    ).toBe(false);
  }
}

export interface AuditEvent {
  id?: unknown;
  event_type?: unknown;
  status?: unknown;
  job_id?: unknown;
  request_id?: unknown;
  detail?: unknown;
  [key: string]: unknown;
}

export const EGRESS_AUDIT_RESPONSE_FIELDS = new Set([
  "id",
  "event_type",
  "request_id",
  "project_id",
  "user_id",
  "role",
  "job_id",
  "model_id",
  "source_id",
  "token_usage",
  "egress",
  "status",
  "latency_ms",
  "detail",
  "created_at",
]);

export const EGRESS_AUDIT_DETAIL_ALLOWED_KEYS = new Set([
  "provider_id",
  "context_level",
  "data_category",
  "target_count",
  "content_manifest",
  "manifest_digest",
  "payload_digest",
  "counts",
  "schema_version",
  "consent_scheme",
  "sent",
  "data_content_categories",
  "content_refs",
  "category_decision",
  "missing_categories",
  "consent_scheme_version",
  "recheck_stage",
  "send_attempt",
  "failure_code",
  "categories",
  "charged_tokens",
  "component",
  "estimated_input_source",
  "estimated_input_tokens",
  "tokenizer_profile",
  "tokenizer_profile_unknown",
  "daily_status",
  "daily_delta",
  "provider_input_tokens",
  "provider_total_tokens",
  "expected",
  "failure_count",
  "first_hop_sent",
  "flag_combination",
  "gate_code",
  "http_status",
  "location_origin",
  "note_count",
  "request_bytes",
  "reserved_tokens",
  "settlement_applied",
  "settlement_outcome",
  "timeout_phase",
  "current",
  "accepted_categories",
  "requested_categories",
  "granted_categories",
  "requested_scope",
  "effective_scope",
  "resource",
  "resource_type",
  "action",
  "permission",
  "policy_version",
  "scheme_version",
  "code",
  "reason",
  "reason_code",
  "status",
  "state",
  "job_id",
  "job_status",
  "generation_id",
  "request_id",
  "scope_hash",
  "source_id",
  "note_id",
  "project_id",
  "kind",
  "id",
  "version",
  "chunk_id",
  "message_id",
  "artifact_id",
  "content_hash",
]);

export const EGRESS_AUDIT_FORBIDDEN_DETAIL_KEYS = new Set([
  "content",
  "text",
  "prompt",
  "response",
  "payload",
  "body",
  "query",
  "answer",
  "message",
  "messages",
  "draft",
  "note",
  "draft_text",
  "submitted_draft_text",
  "chunk",
  "chunks",
  "completion",
  "choices",
  "raw",
]);

export function auditDetailKeyViolations(
  value: unknown,
  path = "detail",
): string[] {
  const violations: string[] = [];
  const walk = (node: unknown, nodePath: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${nodePath}[${index}]`));
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, inner] of Object.entries(
      node as Record<string, unknown>,
    )) {
      const innerPath = `${nodePath}.${key}`;
      if (EGRESS_AUDIT_FORBIDDEN_DETAIL_KEYS.has(key)) {
        violations.push(`${innerPath}（禁止内容字段）`);
      } else if (!EGRESS_AUDIT_DETAIL_ALLOWED_KEYS.has(key)) {
        violations.push(`${innerPath}（白名单外字段）`);
      }
      walk(inner, innerPath);
    }
  };
  walk(value, path);
  return violations;
}

export interface AuditResponse {
  events?: AuditEvent[];
  count?: number;
  event_types?: string[];
  availability?: string;
  pending_fallback?: number;
  [key: string]: unknown;
}

/** 解析审计响应 HTTP `Date` 头为服务端毫秒时间；缺失/非法返回 null。 */
function parseServerDateHeader(headers: Record<string, string>): number | null {
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === "date",
  );
  if (entry === undefined) return null;
  const parsed = Date.parse(entry[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export async function fetchAudit(
  recorder: G5dRecorder,
  request: APIRequestContext,
  token: string,
  params: Record<string, string | string[] | number>,
  label: string,
): Promise<{
  status: number;
  json: AuditResponse | null;
  text: string;
  serverDateMs: number | null;
}> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item);
    } else {
      search.append(key, String(value));
    }
  }
  const suffix = `/egress-audit?${search.toString()}`;
  const result = await apiCall(recorder, request, token, suffix);
  expect(
    result.status,
    `${label}: audit HTTP ${result.status} ${result.text.slice(0, 300)}`,
  ).toBe(200);
  const json = result.json as AuditResponse | null;
  expect(json, `${label}: audit 响应不是 JSON 对象`).not.toBeNull();
  expect(
    Array.isArray(json?.events),
    `${label}: audit 响应缺少 events 数组`,
  ).toBe(true);
  expect(
    json?.availability !== "degraded",
    `${label}: audit 处于 degraded（pending_fallback=${String(json?.pending_fallback)}），零行不能证明零发送`,
  ).toBe(true);
  for (const event of json?.events ?? []) {
    for (const key of Object.keys(event)) {
      expect(
        EGRESS_AUDIT_RESPONSE_FIELDS.has(key),
        `${label}: audit 响应出现白名单外字段 ${key}`,
      ).toBe(true);
    }
    expect(
      auditDetailKeyViolations(event.detail, `${label}.detail`),
      `${label}: audit detail 出现白名单外或禁止内容字段`,
    ).toEqual([]);
  }
  return {
    status: result.status,
    json,
    text: result.text,
    serverDateMs: parseServerDateHeader(result.headers),
  };
}

/** 读取受限 SSE fixture（JSON：body/headers/idempotency_key/last_event_id）。 */
export interface RestrictedSseFixture {
  /** 全局会话默认 `/chat`；来源会话可显式 `/sources/{source_id}/chat`。 */
  readonly path?: string;
  readonly body: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  readonly idempotency_key?: string;
  readonly last_event_id?: string | number;
}

export function loadRestrictedSseFixture(
  path: string | null,
  envName: string,
): RestrictedSseFixture {
  const file = requireG5dValue(
    path,
    envName,
    "受限 SSE 观察所需真实受限会话请求体（含 body/headers，可选 idempotency_key/last_event_id）",
  );
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${envName}: fixture 必须是 JSON 对象`);
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.body === null ||
    typeof record.body !== "object" ||
    Array.isArray(record.body)
  ) {
    throw new Error(`${envName}: 缺少 body JSON 对象`);
  }
  if (record.path !== undefined) {
    if (
      typeof record.path !== "string" ||
      !record.path.startsWith("/") ||
      record.path.startsWith("//") ||
      record.path.includes("://")
    ) {
      throw new Error(
        `${envName}: path 必须是站内绝对路径（不得指向外部或 mock 规则）`,
      );
    }
  }
  if (record.headers !== undefined) {
    if (
      record.headers === null ||
      typeof record.headers !== "object" ||
      Array.isArray(record.headers)
    ) {
      throw new Error(`${envName}: headers 必须是 JSON 对象`);
    }
    for (const [key, value] of Object.entries(
      record.headers as Record<string, unknown>,
    )) {
      if (typeof value !== "string") {
        throw new Error(`${envName}: headers.${key} 必须是字符串`);
      }
    }
  }
  if (
    record.last_event_id !== undefined &&
    typeof record.last_event_id !== "string" &&
    typeof record.last_event_id !== "number"
  ) {
    throw new Error(`${envName}: last_event_id 必须是字符串或数字`);
  }
  if (
    record.idempotency_key !== undefined &&
    typeof record.idempotency_key !== "string"
  ) {
    throw new Error(`${envName}: idempotency_key 必须是字符串`);
  }
  return record as unknown as RestrictedSseFixture;
}

/** 解析 `data: {...}` SSE 帧（忽略空行/注释/`[DONE]`）。 */
export function parseSseFrames(text: string): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n").trim();
    if (data.length === 0 || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        frames.push(parsed as Record<string, unknown>);
      } else {
        frames.push({ __unexpected: parsed });
      }
    } catch {
      frames.push({ __unparsed: data });
    }
  }
  return frames;
}

/**
 * Legacy Research shell（?legacy=1）辅助：B2/B3 通过真实 coverage 后台任务
 * 验证取消/失败/unknown outcome 的 UI 与审计链路；不 mock 任何后端响应。
 */
export async function selectLegacySourceScope(
  frame: FrameLocator,
  env: G5dEnv,
  recorder: G5dRecorder,
): Promise<string> {
  const sourceId = requireG5dValue(
    env.sourceId,
    "RD_E2E_G5D_SOURCE_ID",
    "legacy 左栏来源选择",
  );
  await expect(frame.getByTestId("research-scope-editor")).toBeVisible({
    timeout: 60_000,
  });
  const selected = frame.getByTestId("scope-selected");
  await expect(selected).toBeVisible({ timeout: 20_000 });
  if ((await selected.getAttribute("data-state")) !== "checked") {
    await selected.click();
  }
  await expect(selected).toHaveAttribute("data-state", "checked", {
    timeout: 10_000,
  });
  const checkbox = frame.getByTestId(`source-scope-${sourceId}`);
  await expect(
    checkbox,
    `legacy 来源列表（source-list-rows）中找不到 source-scope-${sourceId}；RD_E2E_G5D_SOURCE_ID 必须是当前项目可见来源`,
  ).toBeVisible({ timeout: 30_000 });
  if ((await checkbox.getAttribute("data-state")) !== "checked") {
    await checkbox.click();
  }
  await expect(checkbox).toHaveAttribute("data-state", "checked", {
    timeout: 10_000,
  });
  recorder.mark("legacy-source-selected", { sourceId });
  return sourceId;
}

export async function openLegacyResearchChat(
  frame: FrameLocator,
  _page: Page,
  recorder: G5dRecorder,
): Promise<void> {
  const row = frame.getByTestId("workspace-tabs-row");
  await expect(row).toBeVisible({ timeout: 30_000 });
  const chatTab = row
    .getByRole("tab", { name: /chat|对话|聊天|研究/i })
    .first();
  await expect(
    chatTab,
    "legacy workspace-tabs-row 必须包含 research-chat tab",
  ).toBeVisible({ timeout: 20_000 });
  await chatTab.click();
  await expect(frame.getByTestId("coverage-scope-selector")).toBeVisible({
    timeout: 30_000,
  });
  recorder.mark("legacy-research-chat-opened");
}

export async function selectCoverageScope(
  frame: FrameLocator,
  page: Page,
  recorder: G5dRecorder,
): Promise<void> {
  const selector = frame.getByTestId("coverage-scope-selector");
  await expect(selector).toBeVisible({ timeout: 30_000 });
  const option = frame.getByTestId("scope-all-selected-option");
  await expect(option, "coverage 作用域选项必须可见").toBeVisible({
    timeout: 15_000,
  });
  await expect(
    option,
    "coverage 选项被禁用：需要后端能力开启、已选 source（不含 note）、且来源数不超过 50",
  ).toBeEnabled({ timeout: 15_000 });
  if ((await option.getAttribute("aria-checked")) !== "true") {
    await option.click();
  }
  await expect(option).toHaveAttribute("aria-checked", "true", {
    timeout: 10_000,
  });
  await page.waitForTimeout(300);
  recorder.mark("coverage-scope-selected");
}

export async function fillCoverageAndSend(
  frame: FrameLocator,
  page: Page,
  env: G5dEnv,
  recorder: G5dRecorder,
  query: string,
): Promise<{
  jobId: string;
  sessionId: string;
  generationId: string;
  status: number;
}> {
  const input = frame.getByTestId("chat-input");
  await expect(input, "coverage 草稿输入框必须可见").toBeVisible({
    timeout: 30_000,
  });
  await input.fill(query);
  await expect(input).toHaveValue(query);
  const send = frame.getByTestId("chat-send");
  await expect(send, "coverage 发送按钮必须可点击").toBeEnabled({
    timeout: 15_000,
  });

  const chatPath = projectApiPath(env, "/chat");
  const responsePromise = page.waitForResponse(
    (response) => {
      if (response.request().method() !== "POST") return false;
      if (new URL(response.url()).pathname !== chatPath) return false;
      try {
        const data = response.request().postDataJSON() as Record<
          string,
          unknown
        > | null;
        return data?.synthesis_scope === "all_selected";
      } catch {
        return false;
      }
    },
    { timeout: 60_000 },
  );
  await send.click();
  const response = await responsePromise;
  const status = response.status();
  const body = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (status !== 202) {
    throw new Error(
      `coverage 提交应返回 202（POST ${chatPath}），实际 HTTP ${status}: ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  const jobId =
    typeof body?.job_id === "string" && body.job_id.trim().length > 0
      ? body.job_id
      : null;
  const sessionId =
    typeof body?.session_id === "string" && body.session_id.trim().length > 0
      ? body.session_id
      : null;
  const generationId =
    typeof body?.generation_id === "string" ? body.generation_id : "";
  if (jobId === null || sessionId === null) {
    throw new Error(
      `coverage 202 响应缺少 job_id/session_id: ${JSON.stringify(body).slice(0, 300)}`,
    );
  }
  recorder.mark("coverage-sent", { jobId, sessionId, generationId, status });
  return { jobId, sessionId, generationId, status };
}
