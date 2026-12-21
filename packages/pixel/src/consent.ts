// Consent: the pixel sends nothing to the collector until analytics consent is granted. Events published before the answer wait in a bounded
// queue (oldest dropped first); a "denied" answer discards the queue. Subscribers in the page still see every event: they are the merchant's own code
// running on the merchant's page, and Shopify's customer events behave the same way. Only what leaves the browser is gated.
export type ConsentState = "unknown" | "granted" | "denied";

export type ConsentGate = {
  readonly state: ConsentState;
  /** Marketing consent: advertising click ids leave the browser only while this is true. Separate from analytics, false until granted. */
  readonly marketing: boolean;
  /** Answers the analytics question and, when given, the marketing one. */
  set(analytics: boolean, marketing?: boolean): void;
  setMarketing(marketing: boolean): void;
  onChange(listener: (state: ConsentState) => void): () => void;
};

export function createConsent(initial: ConsentState = "unknown", initialMarketing = false): ConsentGate {
  let state = initial;
  let marketing = initialMarketing && initial === "granted"; // marketing is never allowed without analytics consent
  const listeners = new Set<(s: ConsentState) => void>();
  return {
    get state() { return state; },
    get marketing() { return marketing; },
    setMarketing(value) { marketing = value === true && state === "granted"; },
    set(analytics, withMarketing) {
      if (withMarketing !== undefined) marketing = withMarketing === true && analytics === true;
      if (!analytics) marketing = false;
      const next: ConsentState = analytics ? "granted" : "denied";
      if (next === state) return;
      state = next;
      for (const l of [...listeners]) l(state);
    },
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}
