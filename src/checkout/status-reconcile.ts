// The thank-you page's fallback for a late webhook. A shopper who paid waits on "Confirming your payment" until Stripe's
// checkout.session.completed event makes the order. When that event is late, the page's own status questions (/orders/status and the page
// itself) read the session from Stripe and, when Stripe says it is complete and paid, make the order through the recovery path
// (src/ops/recover.ts): the webhook's own handler, run with the fixed event id `evt_recover_<session id>` under the cart lock. So the order is
// made once, whichever of the fallback and the real webhook comes first, and the other changes nothing.
//
// Bounds, so a page left open cannot spend the shop's Stripe rate limit:
//   - grace: nothing changes for the first GRACE_MS after this process first sees the session; the webhook usually lands in that time.
//   - window: at most one Stripe read per checkout per WINDOW_MS. A question inside the window gets the last answer.
//   - cap: at most MAX_READS reads per checkout. After that the last answer stands; a reload of the page after the cap still shows it.
//   - single flight: questions that arrive while a read is running wait for that read. The order is looked up first, so a question that
//     finds the order made by another process or the webhook reads nothing.
// No database connection is held across the Stripe read or the recovery: a read can take seconds, and on a small pool (3 on Vercel) a held
// connection is one every other request waits for. So nothing locks across processes.
// The window, the cap, the grace and the single flight live in this process's memory: on a host with many instances each counts for itself,
// so two instances may each read once in a window. The order is made once whatever the instances do; the bounds only limit Stripe reads.
//
// Nothing here trusts the browser: the session id is the receipt key the page already holds, the checkout is the one that id names in this
// database (and this server's payments shop), and recovery makes an order only from a session that names that checkout in that org.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverWebhooksInBackground } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { logger } from "../ops/log.ts";
import type { CheckoutRoute } from "./release.ts";
import { recoverReadSession, RecoverError, recoveryRoute, readSessionStatus } from "../ops/recover.ts";
import type { Retrieved } from "../ops/recover.ts";
import { CLOSE_BUDGET_MS } from "./close.ts";
import type { CheckoutDeps } from "./config.ts";
import type { PendingKind } from "./thanks-page.ts";

export const GRACE_MS = 5_000;
export const WINDOW_MS = 5_000;
export const MAX_READS = 12;

type CachedAnswer = PendingKind | "not_completed";
export type PaymentAnswer = CachedAnswer | "open";

export function paymentAnswer(session: Pick<Retrieved, "status" | "payment_status">): PaymentAnswer {
  if (session.status === "complete") return session.payment_status === "unpaid" ? "processing" : "paid";
  if (session.status === "expired" && session.payment_status === "unpaid") return "not_completed";
  return "open";
}

/**
 * `order`: the order exists now (this call made it, or another writer did). `answer`: no order; what Stripe said, or the last thing it said.
 * `skip`: the fallback does not apply (inside the grace, or the checkout is past its session's lifetime): the caller answers as it always has.
 */
export type ReconcileOutcome =
  | { kind: "order" }
  | { kind: "answer"; answer: PaymentAnswer }
  | { kind: "skip" };

export type ReconcileOptions = { now?: () => number; graceMs?: number; windowMs?: number; maxReads?: number; maxKeys?: number };

type Entry = { firstSeenAt: number; lastReadAt: number | null; reads: number; last: CachedAnswer; inflight: Promise<ReconcileOutcome> | null };

/** What the order lookup and the Stripe read decided: an outcome, or a paid session whose order recovery makes. */
type Decision = ReconcileOutcome | { kind: "recover"; session: Retrieved; route: CheckoutRoute };

/** The checkout as the status endpoint found it by its session id. */
export type StatusCheckout = { orgId: string; id: string; expiresAt: Date };

export class StatusReconciler {
  readonly #db: Db;
  readonly #deps: CheckoutDeps;
  readonly #email: EmailDeps | undefined;
  readonly #events: EventsConfig | undefined;
  readonly #now: () => number;
  readonly #graceMs: number;
  readonly #windowMs: number;
  readonly #maxReads: number;
  readonly #maxKeys: number;
  /** By `${orgId}:${checkoutId}`. A Map iterates in insertion order, so the first key is the one touched longest ago. */
  readonly #entries = new Map<string, Entry>();

  constructor(db: Db, deps: CheckoutDeps, email: EmailDeps | undefined, opts: ReconcileOptions = {}, events?: EventsConfig) {
    this.#db = db;
    this.#deps = deps;
    this.#email = email;
    this.#events = events;
    this.#now = opts.now ?? Date.now;
    this.#graceMs = opts.graceMs ?? GRACE_MS;
    this.#windowMs = opts.windowMs ?? WINDOW_MS;
    this.#maxReads = opts.maxReads ?? MAX_READS;
    this.#maxKeys = opts.maxKeys ?? 10_000;
  }

  /** Called only for an open checkout that has no order yet. */
  async check(checkout: StatusCheckout, sessionId: string): Promise<ReconcileOutcome> {
    const now = this.#now();
    if (!this.#deps.stripe) return { kind: "skip" };
    const key = `${checkout.orgId}:${checkout.id}`;
    const entry = this.#touch(key, now);
    if (checkout.expiresAt.getTime() <= now || now - entry.firstSeenAt < this.#graceMs) return { kind: "skip" };
    if (entry.inflight) return entry.inflight;
    if (entry.reads >= this.#maxReads || (entry.lastReadAt !== null && now - entry.lastReadAt < this.#windowMs)) {
      return entry.lastReadAt === null ? { kind: "skip" } : { kind: "answer", answer: entry.last };
    }
    // The slot is taken before anything is awaited, so a question that arrives meanwhile waits for this read instead of starting another.
    entry.reads += 1;
    entry.lastReadAt = now;
    entry.inflight = this.#read(checkout, sessionId, entry).finally(() => { entry.inflight = null; });
    return entry.inflight;
  }

  #touch(key: string, now: number): Entry {
    let entry = this.#entries.get(key);
    if (entry) {
      this.#entries.delete(key); // re-insert, so this key becomes the newest
    } else {
      entry = { firstSeenAt: now, lastReadAt: null, reads: 0, last: "confirming", inflight: null };
    }
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#maxKeys) this.#entries.delete(this.#entries.keys().next().value!);
    return entry;
  }

  async #read(checkout: StatusCheckout, sessionId: string, entry: Entry): Promise<ReconcileOutcome> {
    const outcome = await this.#decide(checkout, sessionId, entry)
      .then((decision) => decision.kind === "recover" ? this.#recover(checkout, sessionId, decision.session, decision.route) : decision)
      .catch((error: unknown) => {
        logger.warn("checkout.status_reconcile.failed", { orgId: checkout.orgId, checkoutId: checkout.id, sessionId, reason: error instanceof Error ? error.message : String(error) });
        return { kind: "answer", answer: "confirming" } as const;
      });
    if (outcome.kind === "answer") entry.last = outcome.answer === "open" ? "confirming" : outcome.answer;
    return outcome;
  }

  async #decide(checkout: StatusCheckout, sessionId: string, entry: Entry): Promise<Decision> {
    const [made] = await this.#db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, checkout.orgId), eq(orders.checkoutId, checkout.id)));
    if (made) return { kind: "order" };
    const originalRead = entry.inflight!;
    entry.inflight = originalRead.then((outcome) => outcome.kind === "answer" ? { kind: "answer", answer: entry.last } : outcome);
    const { route, saved } = await recoveryRoute(this.#db, checkout.orgId, { id: checkout.id, sessionId });
    let session: Retrieved;
    try {
      session = await readSessionStatus(this.#deps.stripe!, route, checkout.id, sessionId, CLOSE_BUDGET_MS);
    } catch (error) {
      logger.warn("checkout.thanks.session_lookup_failed", { sessionId, reason: error instanceof Error ? error.message : String(error) });
      return { kind: "answer", answer: "unknown" };
    }
    if (session.status === "complete" && (session.payment_status === "paid" || (saved.captureMethod !== "automatic" && session.payment_status === "unpaid"))) return { kind: "recover", session, route: saved };
    return { kind: "answer", answer: paymentAnswer(session) };
  }

  /** Makes the order through the webhook's own path, which makes it once (src/ops/recover.ts), whoever else is making it. */
  async #recover(checkout: StatusCheckout, sessionId: string, session: Retrieved, route: CheckoutRoute): Promise<ReconcileOutcome> {
    try {
      await recoverReadSession(this.#db, this.#deps.stripe!, checkout.orgId, { id: checkout.id, sessionId, route }, session, undefined, { email: this.#email });
      logger.warn("checkout.status_reconcile.recovered", { orgId: checkout.orgId, checkoutId: checkout.id, sessionId });
      // The order's mail went out in recovery (as after the webhook); its webhook deliveries go now too, not at the next cron. Delivery claims only
      // what is due, so an order another writer made sends nothing twice.
      deliverWebhooksInBackground(this.#db, this.#events);
      return { kind: "order" };
    } catch (error) {
      // A session that names another checkout, another mode, or came back partial makes no order. Stripe said paid, so the page says so.
      const fields = { orgId: checkout.orgId, checkoutId: checkout.id, sessionId };
      if (error instanceof RecoverError) logger.warn("checkout.status_reconcile.refused", { ...fields, reason: error.message });
      else logger.error("checkout.status_reconcile.recover_failed", error, fields);
      return { kind: "answer", answer: paymentAnswer(session) };
    }
  }
}
