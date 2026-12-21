// The Archway pixel: Shopify's customer-events API (`analytics.subscribe`, `analytics.publish`) plus a consent-aware batching sender that posts to
// the collector (POST /api/collect). No dependencies; everything the browser provides is injected, so it runs the same in a test.
import { createConsent } from "./consent.ts";
import type { ConsentGate } from "./consent.ts";
import { newEventId, purchaseEventId } from "./ids.ts";
import { isStandardEvent } from "./types.ts";
import { cleanUrlFields } from "./url.ts";
import type { CustomEvent, EventData, PixelContext, PixelEvent, StandardEventName, WireBatch, WireEvent } from "./types.ts";

export * from "./types.ts";
export * from "./ids.ts";
export * from "./consent.ts";
export * from "./url.ts";

export type Transport = (url: string, body: string) => Promise<boolean>;
export type KeyValueStore = { get(key: string): string | null; set(key: string, value: string): void };

export type PixelOptions = {
  /** The collector, e.g. https://shop.example.com/api/collect. */
  endpoint: string;
  /** The storefront access token that names the shop (sent in the batch body: a beacon cannot set headers). */
  token?: string;
  consent?: ConsentGate;
  /**
   * Development only (the engine's ARCHWAY_DEV_ASSUME_CONSENT; never set it in production): without a `consent` gate of your own, the pixel starts
   * with analytics and marketing consent granted. A gate you pass is the real signal and wins, and a later `consent.set(false)` still denies.
   */
  assumeConsent?: boolean;
  context?: () => PixelContext;
  transport?: Transport;
  /** Where the client id and session survive a page load. Without it they live as long as the pixel does. Only written once analytics is granted. */
  store?: KeyValueStore;
  now?: () => Date;
  newId?: () => string;
  /** Events per request (default 20), the wait before a partial batch is sent in ms (default 2000; 0 sends on the next tick), the unsent events kept (default 200). */
  batchSize?: number;
  flushMs?: number;
  maxQueue?: number;
  /** A session ends after this much quiet (default 30 minutes). */
  sessionMs?: number;
};

type Listener = (event: PixelEvent | CustomEvent) => void;

export type Pixel = {
  analytics: {
    subscribe(name: StandardEventName | "all_standard_events" | "all_events" | (string & {}), listener: Listener): () => void;
    publish<N extends StandardEventName>(name: N, data: EventData[N], opts?: { id?: string }): PixelEvent<N>;
    publish(name: string, customData: unknown, opts?: { id?: string }): CustomEvent;
  };
  consent: ConsentGate;
  /** Sends what is queued now (when consent allows). Resolves when the requests are done. */
  flush(): Promise<void>;
  readonly clientId: string;
  /** Events waiting for consent or for a send. */
  readonly pending: number;
};

const CLIENT_KEY = "archway_client_id";
const SESSION_KEY = "archway_session";

export function defaultTransport(): Transport {
  return async (url, body) => {
    const nav = (globalThis as { navigator?: { sendBeacon?: (u: string, b: Blob) => boolean } }).navigator;
    if (nav?.sendBeacon && nav.sendBeacon(url, new Blob([body], { type: "text/plain" }))) return true; // text/plain keeps the beacon a simple CORS request
    const res = await fetch(url, { method: "POST", body, keepalive: true, headers: { "content-type": "application/json" } });
    return res.ok;
  };
}

function defaultContext(): PixelContext {
  const g = globalThis as { location?: Location; document?: Document; navigator?: Navigator };
  // The query and fragment are copied here and cleaned in `publish`, which keeps only the allowed parameters.
  return {
    document: {
      location: { href: g.location?.href ?? "", pathname: g.location?.pathname ?? "", search: g.location?.search ?? "", hash: g.location?.hash, host: g.location?.host, origin: g.location?.origin },
      referrer: g.document?.referrer ?? "", title: g.document?.title ?? "",
    },
    navigator: { language: g.navigator?.language ?? "", languages: g.navigator ? [...g.navigator.languages] : [], userAgent: g.navigator?.userAgent ?? "", cookieEnabled: g.navigator?.cookieEnabled },
  };
}

export function createPixel(options: PixelOptions): Pixel {
  const consent = options.consent ?? (options.assumeConsent === true ? createConsent("granted", true) : createConsent());
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? newEventId;
  const transport = options.transport ?? defaultTransport();
  const context = options.context ?? defaultContext;
  const batchSize = options.batchSize ?? 20;
  const flushMs = options.flushMs ?? 2000;
  const maxQueue = options.maxQueue ?? 200;
  const sessionMs = options.sessionMs ?? 30 * 60_000;

  // Identity. Before consent the ids are in memory only; granting consent persists them (or loads the ones a past visit stored).
  let clientId = newId();
  let session = { id: newId(), last: now().getTime() };
  const persist = () => {
    if (consent.state !== "granted" || !options.store) return;
    options.store.set(CLIENT_KEY, clientId);
    options.store.set(SESSION_KEY, JSON.stringify(session));
  };
  const restore = () => {
    if (!options.store) return;
    const c = options.store.get(CLIENT_KEY);
    if (c) clientId = c;
    try {
      const s = JSON.parse(options.store.get(SESSION_KEY) ?? "null") as { id: string; last: number } | null;
      if (s && typeof s.id === "string" && now().getTime() - s.last < sessionMs) session = s;
    } catch { /* a stored session that does not parse is replaced */ }
  };
  const touchSession = () => {
    const t = now().getTime();
    if (t - session.last >= sessionMs) session = { id: newId(), last: t };
    else session.last = t;
    persist();
  };

  const listeners = new Map<string, Set<Listener>>();
  const queue: WireEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<void> = Promise.resolve();

  const enqueue = (wire: WireEvent) => {
    if (consent.state === "denied") return;
    queue.push(wire);
    while (queue.length > maxQueue) queue.shift();
    schedule();
  };
  const schedule = () => {
    if (consent.state !== "granted" || !queue.length || timer !== undefined) return;
    if (queue.length >= batchSize) { void flush(); return; }
    timer = setTimeout(() => { timer = undefined; void flush(); }, flushMs);
    (timer as { unref?: () => void }).unref?.();
  };

  function flush(): Promise<void> {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    inflight = inflight.then(async () => {
      while (consent.state === "granted" && queue.length) {
        const events = queue.splice(0, batchSize);
        const batch: WireBatch = { token: options.token, sentAt: now().toISOString(), consent: { analytics: true, marketing: consent.marketing }, events };
        let ok = false;
        try { ok = await transport(options.endpoint, JSON.stringify(batch)); } catch { ok = false; }
        if (!ok) { queue.unshift(...events); while (queue.length > maxQueue) queue.shift(); break; } // kept for the next flush
      }
    });
    return inflight;
  }

  consent.onChange((state) => {
    if (state === "granted") {
      restore(); persist();
      for (const e of queue) { e.clientId = clientId; e.sessionId = session.id; } // events from before the answer take the identity the visitor now has
      schedule();
    }
    if (state === "denied") queue.length = 0;
  });
  if (consent.state === "granted") restore();

  const emit = (name: string, event: PixelEvent | CustomEvent) => {
    for (const key of [name, isStandardEvent(name) ? "all_standard_events" : "", "all_events"]) {
      if (!key) continue;
      for (const l of [...(listeners.get(key) ?? [])]) {
        try { l(event); } catch (error) { queueMicrotask(() => { throw error; }); } // one subscriber's mistake does not stop the others or the send
      }
    }
  };

  function publish(name: string, data: unknown, opts: { id?: string } = {}): PixelEvent | CustomEvent {
    touchSession();
    // Whatever the context supplies, its URLs leave here without query secrets, fragments or (without marketing consent) click ids.
    const ctx = cleanUrlFields(context(), { marketing: consent.marketing });
    const standard = isStandardEvent(name);
    // A purchase's id comes from the order, so the server's report of the same order shares it.
    const orderId = name === "checkout_completed" ? (data as EventData["checkout_completed"] | undefined)?.checkout?.order?.id : undefined;
    const id = opts.id ?? (orderId ? purchaseEventId(orderId) : newId());
    const timestamp = now().toISOString();
    const event = standard ? { id, name, timestamp, clientId, context: ctx, data } as PixelEvent : { id, name, timestamp, clientId, context: ctx, customData: data } as CustomEvent;
    emit(name, event);
    // Only Shopify's standard events are collected; a custom event stays on the page.
    if (standard) enqueue({ event_id: id, name, timestamp, clientId, sessionId: session.id, context: ctx, data });
    return event;
  }

  return {
    analytics: {
      subscribe(name, listener) {
        const set = listeners.get(name) ?? new Set<Listener>();
        set.add(listener);
        listeners.set(name, set);
        return () => { set.delete(listener); };
      },
      publish: publish as Pixel["analytics"]["publish"],
    },
    consent,
    flush,
    get clientId() { return clientId; },
    get pending() { return queue.length; },
  };
}
