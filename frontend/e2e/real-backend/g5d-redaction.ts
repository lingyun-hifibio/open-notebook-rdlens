import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { TestInfo } from "@playwright/test";

/**
 * G5-D 真实证据脱敏与隔离目录（纯函数，可被 Vitest 单测直接导入）。
 *
 * 证据里只能留下「脱敏后的 HTTP/audit/console/DOM 与运行摘要」：
 * - 已知秘密值（bootstrap token、宿主 JWT、lookup draft_token 等）原样替换；
 * - Bearer/JWT、受限 lookup 路径段、敏感查询参数与 `key=value` 形式统一遮蔽；
 * - 敏感字段名（authorization/token/draft_token/idempotency-key/...）整值遮蔽；
 * - 每次运行使用独立 `<slug>/<runId>/` 目录，避免旧证据污染与失败残留假通过。
 */
export const REDACTED = "[redacted]";

const SENSITIVE_OBJECT_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "draft_token",
  "lookup_token",
  "idempotency_key",
  "idempotency-key",
  "authorization",
  "jwt",
  "cookie",
  "set-cookie",
  "password",
  "secret",
  "api_key",
  "apikey",
  "x-api-key",
  "x-auth-token",
]);

const ALWAYS_REDACTED_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "idempotency-key",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);

const SAFE_EVIDENCE_HEADERS = new Set([
  "content-type",
  "accept",
  "x-request-id",
  "x-research-contract",
  "x-research-session-contract",
  "x-research-context-execution",
  "x-research-mind-map",
  "x-research-note-context",
  "x-research-writing-resume",
  "x-research-writing-context",
  "last-event-id",
  "origin",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    SENSITIVE_OBJECT_KEYS.has(lower) ||
    lower.endsWith("_token") ||
    lower.endsWith("-token") ||
    lower.endsWith("_secret") ||
    lower.endsWith("-secret") ||
    lower.endsWith("_password") ||
    lower.endsWith("-password")
  );
}

/** 对任意文本做脱敏（URL、console、DOM、错误信息都走这里）。 */
export function redactText(
  text: string,
  secrets: readonly string[] = [],
): string {
  let out = text;
  for (const secret of [...secrets]
    .filter((item) => item.length >= 8)
    .sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED);
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`);
  out = out.replace(
    /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    REDACTED,
  );
  out = out.replace(/(\/submissions\/)[^/?#\s"'\\]+/g, `$1${REDACTED}`);
  out = out.replace(
    /([?&](?:token|draft_token|access_token|refresh_token|api_key|key|signature|sig|jwt|auth)=)[^&#\s"']+/gi,
    `$1${REDACTED}`,
  );
  out = out.replace(
    /((?:draft_token|lookup_token|access_token|refresh_token|idempotency_key|idempotency-key|api_key|authorization|password|secret|jwt|token)"?\s*[:=]\s*"?)(?!\[redacted\])[^"\s,}]+/gi,
    `$1${REDACTED}`,
  );
  return out;
}

export function redactValue(
  value: unknown,
  secrets: readonly string[] = [],
): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value))
    return value.map((item) => redactValue(item, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactValue(inner, secrets);
    }
    return out;
  }
  return value;
}

export function sanitizeHeaders(
  headers: Record<string, string>,
  secrets: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (ALWAYS_REDACTED_HEADERS.has(lower) || isSensitiveKey(key)) {
      out[lower] = REDACTED;
      continue;
    }
    if (SAFE_EVIDENCE_HEADERS.has(lower)) {
      out[lower] = redactText(value, secrets);
    }
  }
  return out;
}

export function newG5dRunId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
}

export function g5dEvidenceDir(
  testInfo: Pick<TestInfo, "file">,
  slug: string,
  runId: string,
): string {
  const dir = join(
    dirname(dirname(testInfo.file)),
    ".artifacts",
    "real-backend",
    "g5d",
    slug,
    runId,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}
