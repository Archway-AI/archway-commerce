// One JSON-over-HTTPS call for the fraud adapters: native fetch, an AbortSignal deadline, no redirects with credentials, one retry for reads
// only, and failures reduced to the payments Failure vocabulary. Errors carry codes only: never a URL, header, credential or provider body.
import { InvalidResponseBody, readBoundedUtf8 } from "../http/bounded-utf8.ts";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Failure } from "../payments/port.ts";

export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type Json = Record<string, unknown>;
export type CallResult = { ok: true; value: Json } | { ok: false; error: Failure };

export const fail = (error: Failure) => ({ ok: false as const, error });
export const invalid = fail({ kind: "provider", code: "invalid", unknown: false });
export const configuration = fail({ kind: "provider", code: "configuration", unknown: false });
export const malformed = fail({ kind: "provider", code: "malformed", unknown: true });

export function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid object");
  return value as Json;
}

function httpFailure(status: number, write: boolean): Failure {
  if (status === 401 || status === 403) return { kind: "provider", code: "configuration", unknown: false };
  if (status === 409) return { kind: "provider", code: "conflict", unknown: write };
  if (status === 429) return { kind: "retryable", code: "rate", outcome: write ? "unknown" : "unsent" };
  if (status === 408) return { kind: "retryable", code: "timeout", outcome: "unknown" };
  if (status >= 500) return { kind: "retryable", code: "unavailable", outcome: "unknown" };
  return { kind: "provider", code: "invalid", unknown: false };
}

export async function jsonCall(
  transport: Transport, allowed: () => boolean, url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: Json; write: boolean },
  o: CallOptions,
): Promise<CallResult> {
  if (!allowed()) return configuration;
  if (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs <= 0) return invalid;
  const signal = AbortSignal.timeout(Math.min(o.timeoutMs, 30000));
  for (let attempt = 0; ; attempt++) {
    const retry = !init.write && o.retries === 1 && attempt === 0;
    try {
      const response = await transport(url, {
        method: init.method, redirect: "error", signal,
        headers: { ...init.headers, Accept: "application/json", ...(init.body && { "Content-Type": "application/json" }) },
        body: init.body && JSON.stringify(init.body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        const error = httpFailure(response.status, init.write);
        if (retry && error.kind === "retryable") continue;
        return fail(error);
      }
      const raw = await readBoundedUtf8(response);
      if (!raw) return { ok: true, value: {} };
      try { return { ok: true, value: object(JSON.parse(raw)) }; } catch { return malformed; }
    } catch (error) {
      if (error instanceof InvalidResponseBody) return malformed;
      if (retry && !signal.aborted) continue;
      return fail({ kind: "retryable", code: signal.aborted ? "timeout" : "unavailable", outcome: "unknown" });
    }
  }
}

/** A header value from a Headers object or a plain record, looked up case-insensitively. Null when absent or repeated. */
export function header(headers: Headers | Record<string, string | string[] | undefined>, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const wanted = name.toLowerCase();
  const values = Object.entries(headers).filter(([key]) => key.toLowerCase() === wanted).map(([, v]) => v);
  if (values.length !== 1) return null;
  const value = values[0];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : null;
  return value ?? null;
}

export const finiteScore = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
