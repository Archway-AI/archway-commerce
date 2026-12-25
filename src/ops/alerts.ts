// Zero-PII, fail-open operational alerting for unhandled 5xx errors and scheduled health pollers.
// Supports either a Slack-compatible public HTTPS incoming webhook (`ARCHWAY_OPS_ALERT_WEBHOOK_URL`,
// posting `{ text, source, severity, title, lines, requestId?, sentAt }`) or Slack Bot API
// (`ARCHWAY_OPS_SLACK_BOT_TOKEN` + `ARCHWAY_OPS_SLACK_CHANNEL`). Server-error alerts send only
// route templates, GraphQL schema field names, error class/code, and requestId — raw error
// messages and concrete paths stay in server logs (`src/ops/http.ts`).
import { isPublicHost, pinnedFetch } from "../events/egress.ts";
import { escapeAngleEntities } from "../http/html.ts";
import { cleanText, logger } from "./log.ts";

// Keep top-level imports zero-dependency so standalone CI pollers (`scripts/prod-health-check.ts`)
// can run directly under Node without `pnpm install`. Only load `@vercel/functions` on Vercel.
const vercelWaitUntil = process.env.VERCEL
  ? await import("@vercel/functions").then((m) => m.waitUntil).catch(() => undefined)
  : undefined;

export type OpsAlert = {
  source: string;
  severity: "error" | "critical";
  title: string;
  lines: readonly string[];
  requestId?: string;
  dedupeKey?: string;
};

export type OpsAlertTarget =
  | { kind: "webhook"; url: string }
  | { kind: "slack"; token: string; channel: string };

export type OpsAlertSender = (alert: OpsAlert) => Promise<boolean>;

const ALERT_TIMEOUT_MS = 5_000;
const MAX_LINES = 10;
const MAX_TEXT_LENGTH = 2_000;
const SLACK_POST_URL = "https://slack.com/api/chat.postMessage";
const SAFE_SLACK_CHANNEL = /^[A-Za-z0-9#._-]{1,80}$/;
const SAFE_ERR_NAME = /^[A-Za-z0-9_$.-]{1,64}$/;
const SAFE_ERR_CODE = /^[A-Z0-9_]{2,24}$/;
const SAFE_FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const defaultFetch = pinnedFetch({ allowInsecure: false, timeoutMs: ALERT_TIMEOUT_MS });

/** Escapes Slack mrkdwn control characters so untrusted text cannot trigger pings (`<!channel>`) or links. */
export function escapeSlackMrkdwn(text: string): string {
  return escapeAngleEntities(text);
}

/**
 * Collapses concrete path identifiers (UUIDs, checkout handles, download grants, numeric IDs, and
 * opaque tokens) into route-template placeholders so neither capability tokens nor high-cardinality
 * URLs ever leave the server or explode alert signatures.
 */
export function normalizeAlertPath(rawPath: string | undefined): string {
  if (!rawPath) return "(unknown)";
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly) return "(unknown)";
  const redactions = pathOnly
    .replace(/(\/checkouts\/cn\/)[^/]+/g, "$1:token")
    .replace(/(\/checkouts\/)[^/]+(\/recover\/?$)/g, "$1:id$2")
    .replace(/(\/downloads\/)[^/]+\/[^/]+/g, "$1:org/:grant")
    .replace(/(\/api\/acp\/checkout_sessions\/)[^/]+/g, "$1:id");
  const segments = redactions.split("/").map((seg) => {
    if (!seg || seg.startsWith(":")) return seg;
    if (UUID_SEG.test(seg)) return ":uuid";
    if (/^\d+$/.test(seg)) return ":id";
    if (seg.length >= 24 && /^[A-Za-z0-9._~-]+$/.test(seg)) return ":token";
    return seg;
  });
  return segments.join("/").slice(0, 160) || "/";
}

export function resolveOpsAlertTarget(env: NodeJS.ProcessEnv): OpsAlertTarget | null {
  const webhookRaw = env.ARCHWAY_OPS_ALERT_WEBHOOK_URL?.trim();
  if (webhookRaw) {
    const parsed = URL.parse(webhookRaw);
    if (parsed && parsed.protocol === "https:" && !parsed.username && !parsed.password && isPublicHost(parsed.hostname)) {
      return { kind: "webhook", url: parsed.href };
    }
    return null;
  }
  const token = env.ARCHWAY_OPS_SLACK_BOT_TOKEN?.trim();
  const channel = env.ARCHWAY_OPS_SLACK_CHANNEL?.trim();
  if (token && channel && SAFE_SLACK_CHANNEL.test(channel) && !/[\s\u0000-\u001f\u007f]/.test(token)) {
    return { kind: "slack", token, channel };
  }
  return null;
}

/** Returns a safe, value-free warning when alert env vars are partially set or invalid; undefined when unset or valid. */
export function describeOpsAlertEnvWarning(env: NodeJS.ProcessEnv): string | undefined {
  const webhookRaw = env.ARCHWAY_OPS_ALERT_WEBHOOK_URL?.trim();
  if (webhookRaw) {
    return resolveOpsAlertTarget(env)
      ? undefined
      : "ARCHWAY_OPS_ALERT_WEBHOOK_URL is set but invalid (must be a public https:// URL without credentials); ops alerting is disabled";
  }
  const token = env.ARCHWAY_OPS_SLACK_BOT_TOKEN?.trim();
  const channel = env.ARCHWAY_OPS_SLACK_CHANNEL?.trim();
  if (!token && !channel) return undefined;
  if (token && !channel) return "ARCHWAY_OPS_SLACK_BOT_TOKEN is set without ARCHWAY_OPS_SLACK_CHANNEL; ops alerting is disabled";
  if (!token && channel) return "ARCHWAY_OPS_SLACK_CHANNEL is set without ARCHWAY_OPS_SLACK_BOT_TOKEN; ops alerting is disabled";
  if (!resolveOpsAlertTarget(env)) {
    return "ARCHWAY_OPS_SLACK_BOT_TOKEN or ARCHWAY_OPS_SLACK_CHANNEL has an invalid format; ops alerting is disabled";
  }
  return undefined;
}

export function formatOpsAlertText(alert: OpsAlert, label?: string): string {
  const sev = alert.severity === "critical" ? "CRITICAL" : "ERROR";
  const scope = label?.trim() ? `${escapeSlackMrkdwn(cleanText(label.trim()))} · ` : "";
  const header = `[${sev}] ${scope}${escapeSlackMrkdwn(cleanText(alert.source))}: ${escapeSlackMrkdwn(cleanText(alert.title))}`;
  const meta = alert.requestId ? `requestId: ${escapeSlackMrkdwn(cleanText(alert.requestId))}` : undefined;
  const cleanedLines = alert.lines
    .slice(0, MAX_LINES)
    .map((line) => `- ${escapeSlackMrkdwn(cleanText(line).replace(/\s+/g, " ").trim())}`)
    .filter((line) => line.length > 2);
  const parts = [header, ...(meta ? [meta] : []), ...cleanedLines];
  const joined = parts.join("\n");
  return joined.length > MAX_TEXT_LENGTH ? `${joined.slice(0, MAX_TEXT_LENGTH - 1)}…` : joined;
}

export async function sendOpsAlert(
  alert: OpsAlert,
  env: NodeJS.ProcessEnv = process.env,
  opts: { label?: string; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const target = resolveOpsAlertTarget(env);
  if (!target) return false;
  const text = formatOpsAlertText(alert, opts.label);
  const cleanedLines = alert.lines.slice(0, MAX_LINES).map((line) => cleanText(line));
  const doFetch = opts.fetchImpl ?? defaultFetch;
  try {
    if (target.kind === "webhook") {
      const res = await doFetch(target.url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          text,
          source: cleanText(alert.source),
          severity: alert.severity,
          title: cleanText(alert.title),
          lines: cleanedLines,
          ...(alert.requestId ? { requestId: cleanText(alert.requestId) } : {}),
          sentAt: new Date().toISOString(),
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      });
      void res.body?.cancel().catch(() => {});
      if (!res.ok) logger.warn("ops.alert.send_failed", { targetKind: target.kind, status: res.status });
      return res.ok;
    }
    const res = await doFetch(SLACK_POST_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${target.token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ channel: target.channel, text }),
      redirect: "manual",
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      logger.warn("ops.alert.send_failed", { targetKind: target.kind, status: res.status });
      return false;
    }
    const data = (await res.json().catch(() => null)) as { ok?: unknown } | null;
    if (data?.ok !== true) {
      logger.warn("ops.alert.send_failed", { targetKind: target.kind, status: res.status, slackOk: false });
      return false;
    }
    return true;
  } catch {
    logger.warn("ops.alert.send_failed", { targetKind: target.kind });
    return false;
  }
}

export type ServerErrorReport = {
  event: "http.error" | "graphql.error";
  method?: string;
  /** Route template (e.g. `/checkouts/cn/:token`) or concrete path that will be normalized before sending. */
  routeTemplate?: string;
  path?: string;
  /** Schema-defined top-level GraphQL field name (not client alias, no list indices). */
  graphqlField?: string;
  requestId?: string;
  error: unknown;
};

function safeErrorMetadata(error: unknown): { name: string; code?: string } {
  const rawName = error instanceof Error ? error.name : "Error";
  const name = SAFE_ERR_NAME.test(rawName) ? rawName : "Error";
  const rawCode = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  const code = typeof rawCode === "string" && SAFE_ERR_CODE.test(rawCode) ? rawCode : undefined;
  return { name, code };
}

function safeRouteFor(input: ServerErrorReport): string {
  if (input.event === "graphql.error") {
    const field = input.graphqlField?.trim();
    if (field && SAFE_FIELD.test(field)) return field;
    const firstSeg = input.path?.split(".").find((s) => s.length > 0 && !/^\d+$/.test(s));
    if (firstSeg && SAFE_FIELD.test(firstSeg)) return firstSeg;
    return "(graphql)";
  }
  const tpl = input.routeTemplate?.trim();
  const base = tpl && tpl !== "/*" ? normalizeAlertPath(tpl) : normalizeAlertPath(input.path);
  return input.method ? `${input.method} ${base}` : base;
}

export function createErrorAlertDispatcher(opts: {
  cooldownMs?: number;
  maxEntries?: number;
  maxPerMinute?: number;
  maxInFlight?: number;
  now?: () => number;
  send: OpsAlertSender;
}) {
  const cooldownMs = opts.cooldownMs ?? 5 * 60_000;
  const maxEntries = opts.maxEntries ?? 256;
  const maxPerMinute = opts.maxPerMinute ?? 10;
  const maxInFlight = opts.maxInFlight ?? 4;
  const now = opts.now ?? (() => Date.now());
  const lastSent = new Map<string, number>();
  const recentDispatches: number[] = [];
  let inFlight = 0;
  let suppressed = 0;

  return {
    report(input: ServerErrorReport): boolean {
      const { name: errName, code: errCode } = safeErrorMetadata(input.error);
      const route = safeRouteFor(input);
      const sig = `${input.event}:${route}:${errName}${errCode ? `:${errCode}` : ""}`;
      const ts = now();

      const prev = lastSent.get(sig);
      if (prev !== undefined && ts - prev < cooldownMs) return false;

      // Global sliding-window token bucket + concurrency cap prevent outbound alert storms.
      while (recentDispatches.length > 0 && ts - recentDispatches[0]! >= 60_000) {
        recentDispatches.shift();
      }
      if (recentDispatches.length >= maxPerMinute || inFlight >= maxInFlight) {
        suppressed += 1;
        return false;
      }

      lastSent.delete(sig);
      lastSent.set(sig, ts);
      while (lastSent.size > maxEntries) {
        const oldest = lastSent.keys().next().value;
        if (oldest === undefined) break;
        lastSent.delete(oldest);
      }

      recentDispatches.push(ts);
      const droppedBefore = suppressed;
      suppressed = 0;

      const lines = [
        `${errName}${errCode ? ` (${errCode})` : ""}: unhandled server error; inspect server logs by requestId`,
        ...(droppedBefore > 0 ? [`${droppedBefore} alert(s) suppressed by global rate/concurrency limit`] : []),
      ];

      inFlight += 1;
      const alert: OpsAlert = {
        source: "commerce-engine",
        severity: "error",
        title: `${input.event} on ${route}`,
        lines,
        requestId: input.requestId,
        dedupeKey: sig,
      };
      let raw: Promise<boolean>;
      try {
        raw = Promise.resolve(opts.send(alert));
      } catch {
        raw = Promise.resolve(false);
      }
      const promise = raw
        .catch(() => false)
        .finally(() => {
          inFlight = Math.max(0, inFlight - 1);
        });
      if (process.env.VERCEL && vercelWaitUntil) vercelWaitUntil(promise);
      return true;
    },
    clear(): void {
      lastSent.clear();
      recentDispatches.length = 0;
      inFlight = 0;
      suppressed = 0;
    },
  };
}

let customSender: OpsAlertSender | null = null;
const defaultDispatcher = createErrorAlertDispatcher({
  send: (alert) => (customSender ? customSender(alert) : sendOpsAlert(alert, process.env)),
});

/** Test hook to intercept ops error alerts without network access. */
export function setOpsAlertSender(next: OpsAlertSender | null): () => void {
  const previous = customSender;
  customSender = next;
  defaultDispatcher.clear();
  return () => {
    customSender = previous;
    defaultDispatcher.clear();
  };
}

/** Fire-and-forget notification for unhandled 5xx / internal GraphQL errors. Zero-cost no-op when unconfigured. */
export function notifyServerError(input: ServerErrorReport): void {
  if (!customSender && !resolveOpsAlertTarget(process.env)) return;
  defaultDispatcher.report(input);
}
