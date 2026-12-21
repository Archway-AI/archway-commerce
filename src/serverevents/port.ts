// The server-side events port. Browsers block, drop and consent-gate the pixel, so what money actually did is also reported from the server:
// paid orders, refunds and fulfillments, taken from the outbox. Each is sent to the ad and analytics platforms through an adapter (GA4 Measurement
// Protocol, Meta Conversions API, TikTok Events API, Segment). The event_id is the browser pixel's for the same fact (packages/pixel ids.ts), which is
// how the platforms drop the duplicate. Each adapter builds the platform's real request and hands it to a transport. The default transport sends
// nothing (dry-run); fetchTransport sends for real, and transportFromEnv picks it only when the deployment says so (SERVER_EVENTS_LIVE=1).
//
// One owner per destination: a shop that already reports purchases to a platform from its own server pipeline must leave that platform's
// credentials unset here until it moves over, or the platform hears of each purchase twice under different ids (docs/RUNBOOK.md, scheduler).
import { createHash } from "node:crypto";
import { majorUnits } from "../format.ts";

export type ServerEventName = "purchase" | "refund" | "fulfillment";

export type ServerEvent = {
  eventId: string;
  name: ServerEventName;
  occurredAt: Date;
  orderId: string;
  orderNumber?: string;
  currency?: string;
  /** In minor units (cents). */
  amountMinor?: number;
  /** The shopper's email, lower-cased and SHA-256 hashed, never raw. */
  emailHash?: string;
  /** The browser's client id, when the browser reported the same event (cm__events). */
  clientId?: string;
  trackingNumber?: string;
  /**
   * What helps a platform match the event to a person, from the browser's report of the same purchase (src/checkout/collect.ts keeps it only with
   * marketing consent and without Global Privacy Control; a customer's erasure deletes that report).
   */
  match?: MatchSignals;
};

export type MatchSignals = { fbp?: string; fbc?: string; gclid?: string; userAgent?: string; ipAddress?: string };

export type ProviderRequest = { url: string; headers: Record<string, string>; body: unknown };
export type SendResult = { ok: true } | { ok: false; error: string; retryable: boolean };
/** Sends a built request for a platform (fetchTransport refuses one that names none). The default sends nothing; a test passes a recorder. */
export type ServerTransport = (request: ProviderRequest, provider?: ServerEventsAdapter["provider"]) => Promise<{ status: number }>;

export interface ServerEventsAdapter {
  readonly provider: "ga4" | "meta" | "tiktok" | "segment";
  /** The request for an event, or null when the platform has no such event (the delivery is then recorded as skipped). */
  build(event: ServerEvent): ProviderRequest | null;
  send(event: ServerEvent): Promise<SendResult | "skipped">;
}

export const hashEmail = (email: string | null | undefined): string | undefined => {
  const e = email?.trim().toLowerCase();
  return e ? createHash("sha256").update(e).digest("hex") : undefined;
};

export const major = (minor: number | undefined, currency: string | undefined) =>
  minor === undefined ? undefined : majorUnits(Math.round(minor), currency ?? "USD");

/** Nothing leaves the process: what an adapter uses unless it is given a transport. A delivery it "sends" is recorded as sent. */
export const noNetwork: ServerTransport = async () => ({ status: 204 });

/** The one host each platform's API is on. A live request to any other host, or not over https on its default port, is refused unsent. */
export const PROVIDER_HOSTS: Readonly<Record<ServerEventsAdapter["provider"], string>> = {
  ga4: "www.google-analytics.com", meta: "graph.facebook.com", tiktok: "business-api.tiktok.com", segment: "api.segment.io",
};

/** A refusal retrying cannot fix: the request names a host its platform is not on. */
export class DestinationNotAllowed extends Error {
  override name = "DestinationNotAllowed";
}

const allowed = (url: URL, provider: ServerEventsAdapter["provider"] | undefined) =>
  provider !== undefined && Object.hasOwn(PROVIDER_HOSTS, provider) && url.protocol === "https:" && url.hostname === PROVIDER_HOSTS[provider]
  && url.port === "" && url.username === "" && url.password === "";

/**
 * Posts the request with fetch: to its platform's own host only, no redirects (one could lead anywhere), at most `timeoutMs` (10 seconds). A failure
 * is thrown as its kind only: fetch's own message can hold the address, and GA4's address holds its secret.
 */
export function fetchTransport(opts: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {}): ServerTransport {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return async (request, provider) => {
    const url = URL.parse(request.url);
    if (!url || !allowed(url, provider)) throw new DestinationNotAllowed(`${provider ?? "unnamed platform"}: destination not allowed`);
    const send = opts.fetch ?? globalThis.fetch;
    try {
      const res = await send(url, { method: "POST", headers: request.headers, body: JSON.stringify(request.body), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      await res.body?.cancel().catch(() => {});
      return { status: res.status };
    } catch (error) {
      const name = (error as Error)?.name;
      throw new Error(name === "TimeoutError" || name === "AbortError" ? `${provider}: timed out after ${timeoutMs} ms` : `${provider}: request failed (${name || "error"})`);
    }
  };
}

/**
 * The deployment's transport: dry-run (noNetwork) unless SERVER_EVENTS_LIVE=1, and dry-run again when SERVER_EVENTS_DRY_RUN=1. A platform is
 * only called at all when its credentials are set (adapters.ts adaptersFromEnv).
 */
export function transportFromEnv(env: NodeJS.ProcessEnv, fetch?: typeof globalThis.fetch): ServerTransport {
  return env.SERVER_EVENTS_LIVE?.trim() === "1" && env.SERVER_EVENTS_DRY_RUN?.trim() !== "1" ? fetchTransport({ fetch }) : noNetwork;
}

export function makeAdapter(provider: ServerEventsAdapter["provider"], build: (e: ServerEvent) => ProviderRequest | null, transport: ServerTransport = noNetwork): ServerEventsAdapter {
  return {
    provider, build,
    async send(event) {
      const request = build(event);
      if (!request) return "skipped";
      try {
        const { status } = await transport(request, provider);
        if (status >= 200 && status < 300) return { ok: true };
        return { ok: false, error: `HTTP ${status}`, retryable: status === 429 || status >= 500 };
      } catch (error) {
        return { ok: false, error: `${(error as Error).name}: ${(error as Error).message}`.slice(0, 300), retryable: !(error instanceof DestinationNotAllowed) };
      }
    },
  };
}
