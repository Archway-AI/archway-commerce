// The chaos scenarios: real network faults (Toxiproxy toxics) on the engine's Stripe and Postgres connections and on a shop's webhook receiver.
// Each scenario has an id, a budget, and invariants; it returns its checks and measured numbers. A failed check is a finding about the product, not
// about the harness: it is reported, never retried away.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { invariantViolations, type Fixture, type Shop } from "./fixture.ts";
import { isolationCheck, isolationLimit, noDoubleCharge, setup, type Check, type Witness } from "./verdict.ts";

export type { Check } from "./verdict.ts";
/** `witness` is the evidence that the fault fired; without it the scenario is incomplete, not a pass (verdict.ts). */
export type Outcome = { checks: Check[]; witness: Witness; measured: Record<string, unknown> };
export type Scenario = { id: string; family: "stripe" | "postgres" | "webhooks"; summary: string; budgetMs: number; run: (f: Fixture) => Promise<Outcome> };

const check = (checks: Check[], name: string, ok: boolean, detail: string) => { checks.push({ name, ok, detail }); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What a customer may be told: an answer (any status) within the deadline. A reset or a hang is not an answer. */
const clean = (r: { status: number; error?: string }) => r.status > 0;
const PI = /^\/v1\/payment_intents$/;
const REFUND = /^\/v1\/refunds$/;

/** Stripe's view of one shop's charges: effective (non-replayed) PaymentIntent creations whose metadata names the shop. */
function chargesFor(f: Fixture, shop: Shop) {
  const intents = [...f.stripe.intents.values()].filter((p) => (p.metadata as Record<string, string>)?.org_id === shop.orgId);
  return { intents, succeeded: intents.filter((p) => p.status === "succeeded").length };
}

async function moneyChecks(f: Fixture, checks: Check[], tag: string) {
  const inv = await invariantViolations(f.dbUrl, join(f.dir, `invariants-${tag}.log`));
  check(checks, "money invariants (scripts/check-invariants.ts) report 0 violations", inv.violations === 0, inv.violations === null ? `no verdict: ${inv.output}` : `${inv.violations} violation(s)`);
  return inv.violations;
}

/** A: one Stripe fault during the PaymentIntent confirm of an ACP checkout, then recovery and a retry by the agent. */
type ToxicSpec = Parameters<Fixture["toxi"]["addToxic"]>[1];
/** The answer is held 500 ms and the connection reset at 200 ms. Meant to lose the answer after Stripe acted; on this host the reset hits the TLS handshake of the new connection stripe-node opens, so the request does not land (docs/verification-chaos.md, Limits). */
const ANSWER_LOST: ToxicSpec[] = [{ name: "hold", type: "latency", attributes: { latency: 500, jitter: 0 } }, { name: "reset", type: "reset_peer", attributes: { timeout: 200 } }];

/**
 * A checkout of another shop just before the fault, meant to leave a keep-alive TLS connection for the faulted call to ride (stripe-node shares one
 * https.Agent). On this host the faulted call still opens a new connection, so the fault hits its TLS handshake; the warm-up is kept so the
 * scenario stays meaningful if that changes.
 */
async function warmStripe(f: Fixture) {
  await setup("warm-up checkout", async () => {
    const shop = await f.seedShop("warm");
    const r = await f.acpComplete(shop, await f.acpSession(shop), `chaos-${randomUUID()}`, 35_000);
    if (r.json?.status !== "completed") throw new Error(`the warm-up checkout did not complete (${r.status})`);
  });
}

/** How long a customer may wait: the engine's Stripe budget is 10 s a try and one retry (src/checkout/stripe.ts:133-137), plus the database. */
const ANSWER_MS = Number(process.env.CHAOS_ANSWER_MS) || 35_000;

type Answer = Awaited<ReturnType<Fixture["call"]>>;
const described = (first: Answer) => `first answer ${first.status} ${first.json?.code ?? first.json?.status ?? first.error ?? ""} in ${first.ms} ms`;
/**
 * Fault witnesses, each the answer shape its fault produces (a witness is evidence, not proof: an unrelated failure of the same shape would also
 * count; the retry that must then complete the checkout once the fault is lifted narrows that).
 * A Stripe connection that failed: the engine keeps the attempt open and answers 503 payment_pending (src/acp/checkout.ts:702-703).
 */
const stripeFailed = (first: Answer): Witness => ({ fired: first.status === 503 && first.json?.code === "payment_pending", detail: described(first) });
/** A Stripe call that hangs: no answer before the deadline, or payment_pending only after at least one 10 s Stripe timeout ran out. */
const stripeHung = (first: Answer): Witness => ({ fired: (first.status === 0 && /no answer within/.test(first.error ?? "")) || (first.json?.code === "payment_pending" && first.ms >= 10_000), detail: described(first) });
/** A Postgres connection that dropped: the engine answers 500 or 503 without completing the checkout. */
const postgresFailed = (first: Answer): Witness => ({ fired: (first.status === 500 || first.status === 503) && first.json?.status !== "completed", detail: described(first) });
const failedFirst = stripeFailed;
/** The fault fired if the first answer took at least `ms` (an injected latency). */
const slowFirst = (ms: number) => (first: Answer): Witness => ({ fired: first.ms >= ms, detail: `first answer in ${first.ms} ms (injected at least ${ms} ms)` });

function stripeConfirm(id: string, summary: string, toxics: ToxicSpec[], budgetMs: number, warm = false, witness: (first: Answer) => Witness = failedFirst): Scenario {
  return {
    id, family: "stripe", summary, budgetMs,
    async run(f) {
      const checks: Check[] = [];
      const { shop, session } = await setup("seed and open a checkout", async () => { const shop = await f.seedShop(id); return { shop, session: await f.acpSession(shop) }; });
      if (warm) await warmStripe(f);
      for (const t of toxics) await f.toxi.addToxic("stripe", t);
      const first = await f.acpComplete(shop, session, `chaos-${randomUUID()}`, ANSWER_MS);
      for (const t of toxics) await f.toxi.removeToxic("stripe", t.name);
      check(checks, `the customer gets an answer within ${ANSWER_MS / 1000} s (no hang)`, clean(first), `status ${first.status} in ${first.ms} ms${first.error ? `: ${first.error}` : ""}`);
      // The agent retries after recovery, with a new request key, as an ACP agent does after payment_pending.
      let second = first;
      for (let i = 0; i < 3 && second.json?.status !== "completed"; i++) {
        await sleep(1000);
        second = await f.acpComplete(shop, session, `chaos-${randomUUID()}`, 35_000);
      }
      check(checks, "after recovery a retry completes the checkout", second.json?.status === "completed", `status ${second.status} ${second.json?.status ?? second.json?.code ?? ""}`);
      const charges = chargesFor(f, shop);
      const rows = await f.shopRows(shop.orgId);
      checks.push(noDoubleCharge(charges.intents));
      check(checks, "every PaymentIntent POST carried an idempotency key", f.stripe.unkeyed(PI).length === 0, `${f.stripe.unkeyed(PI).length} unkeyed`);
      check(checks, "orders and sale rows match what Stripe took", rows.orders === charges.succeeded && rows.sales === rows.orders,
        `orders ${rows.orders}, sales ${rows.sales}, succeeded PaymentIntents ${charges.succeeded}, attempts ${JSON.stringify(rows.attempts)}`);
      await moneyChecks(f, checks, id);
      const replays = f.stripe.seen.filter((s) => s.replayed && PI.test(s.path)).length;
      return { checks, witness: witness(first), measured: { firstStatus: first.status, firstCode: first.json?.code ?? first.json?.status ?? null, firstMs: first.ms, retryMs: second.ms, stripeRequests: f.stripe.seen.length, idempotentReplays: replays, orders: rows.orders } };
    },
  };
}

/** A: a reset while the admin refund reaches Stripe, then the same request retried with its Idempotency-Key. */
const stripeRefundReset: Scenario = {
  id: "stripe-refund-reset", family: "stripe", summary: "latency 500 ms + reset_peer at 200 ms on the Stripe connection during an admin refund, then the same refund request retried with its Idempotency-Key", budgetMs: 120_000,
  async run(f) {
    const checks: Check[] = [];
    const { shop, order } = await setup("a paid order to refund", async () => {
      const shop = await f.seedShop("refund");
      const paid = await f.acpComplete(shop, await f.acpSession(shop), `chaos-${randomUUID()}`, 35_000);
      if (paid.json?.status !== "completed") throw new Error(`the checkout did not complete (${paid.status})`);
      const [order] = await f.query(`select id::text, total_minor::text as total from base.cm__orders where org_id = $1`, [shop.orgId]);
      return { shop, order };
    });
    const key = `chaos-refund-${randomUUID()}`;
    await warmStripe(f);
    const refund = () => f.call("POST", `/admin/v1/orgs/${shop.orgId}/orders/${order.id}/refunds`, {
      headers: { authorization: `Bearer ${shop.ownerKey}`, "Idempotency-Key": key }, body: { amountMinor: 1000, reason: "chaos" }, timeoutMs: 35_000,
    });
    for (const t of ANSWER_LOST) await f.toxi.addToxic("stripe", t);
    const first = await refund();
    for (const t of ANSWER_LOST) await f.toxi.removeToxic("stripe", t.name);
    check(checks, "the refund request gets an answer within 35 s (no hang)", clean(first), `status ${first.status} in ${first.ms} ms${first.error ? `: ${first.error}` : ""}`);
    let second = await refund();
    for (let i = 0; i < 3 && second.status >= 500; i++) { await sleep(1500); second = await refund(); }
    const pis = chargesFor(f, shop).intents.map((p) => p.id);
    const standIn = [...f.stripe.refunds.values()].filter((r) => pis.includes(String(r.payment_intent)));
    const dbRefunds = await f.query(`select status, amount_minor::text as amount from base.cm__payment_transactions where org_id = $1 and kind = 'refund'`, [shop.orgId]);
    check(checks, "the retried refund request succeeds", second.status >= 200 && second.status < 300, `retry answered ${second.status}`);
    check(checks, "exactly one refund at Stripe for the one request (none lost, none doubled)", standIn.length === 1, `${standIn.length} refund(s) at the stand-in; ${f.stripe.effective(REFUND).length} effective refund POSTs, ${f.stripe.seen.filter((s) => s.replayed && REFUND.test(s.path)).length} replays`);
    check(checks, "every refund POST carried an idempotency key", f.stripe.unkeyed(REFUND).length === 0, `${f.stripe.unkeyed(REFUND).length} unkeyed`);
    const succeeded = dbRefunds.filter((r) => r.status === "succeeded").length;
    check(checks, "refund rows match what Stripe refunded once the retry settles", succeeded === standIn.length, `db succeeded refund rows ${succeeded} (${JSON.stringify(dbRefunds)}), stand-in refunds ${standIn.length}; retry status ${second.status}`);
    await moneyChecks(f, checks, "refund");
    return { checks, witness: { fired: first.status === 502 || first.status === 503 || (first.status === 0 && /no answer within/.test(first.error ?? "")), detail: `first refund answer ${first.status} in ${first.ms} ms (a lost Stripe answer: 502 or 503, or no answer)` }, measured: { firstStatus: first.status, firstMs: first.ms, retryStatus: second.status, retryMs: second.ms, standInRefunds: standIn.length, dbRefundRows: dbRefunds.length } };
  },
};

/** B: a Postgres fault while an ACP checkout completes, then recovery and a retry. */
function postgresComplete(id: string, summary: string, fault: (f: Fixture) => Promise<() => Promise<void>>, budgetMs: number, witness: (first: Answer) => Witness = postgresFailed): Scenario {
  return {
    id, family: "postgres", summary, budgetMs,
    async run(f) {
      const checks: Check[] = [];
      const { shop, session } = await setup("seed and open a checkout", async () => { const shop = await f.seedShop(id); return { shop, session: await f.acpSession(shop) }; });
      const heal = await fault(f);
      // The engine's own database budget: 10 s to get a connection (src/db/client.ts) and 15 s a statement; 40 s covers a write that waits once for each.
      const first = await f.acpComplete(shop, session, `chaos-${randomUUID()}`, 40_000);
      await heal();
      check(checks, "the customer gets an answer within 40 s (fails fast, no hang)", clean(first), `status ${first.status} in ${first.ms} ms${first.error ? `: ${first.error}` : ""}`);
      let second = first;
      for (let i = 0; i < 4 && second.json?.status !== "completed"; i++) { await sleep(1500); second = await f.acpComplete(shop, session, `chaos-${randomUUID()}`, 40_000); }
      check(checks, "after recovery a retry completes the checkout", second.json?.status === "completed", `status ${second.status} ${second.json?.status ?? second.json?.code ?? ""}`);
      const rows = await f.shopRows(shop.orgId);
      const charges = chargesFor(f, shop);
      check(checks, "exactly one order for the one checkout, and one charge", rows.orders === 1 && charges.intents.length === 1 && charges.succeeded === 1, `orders ${rows.orders}, sales ${rows.sales}, PaymentIntents ${charges.intents.length}, attempts ${JSON.stringify(rows.attempts)}`);
      check(checks, "no partly committed order: an order has its sale row", rows.sales === rows.orders, `orders ${rows.orders}, sales ${rows.sales}`);
      await moneyChecks(f, checks, id);
      await sleep(3000);
      const backends = await f.backends();
      const total = Object.values(backends).reduce((a, b) => a + b, 0);
      check(checks, "no connection leak: no backend idle in a transaction, at most the pool's 10", !backends["idle in transaction"] && !backends["idle in transaction (aborted)"] && total <= 10, JSON.stringify(backends));
      return { checks, witness: witness(first), measured: { firstStatus: first.status, firstCode: first.json?.code ?? first.json?.status ?? null, firstMs: first.ms, retryMs: second.ms, backends } };
    },
  };
}

const limitData = (bytes: number) => async (f: Fixture) => {
  await f.toxi.addToxic("postgres", { name: "cut", type: "limit_data", stream: "upstream", attributes: { bytes } });
  return () => f.toxi.removeToxic("postgres", "cut") as Promise<void>;
};

/** B2: Neon's scale-to-zero as the engine sees it: refused for 3 s, then 1.5 s latency. */
const coldStart = postgresComplete("pg-cold-start", "Postgres refuses connections for 3 s (proxy disabled, open connections cut), then answers with 1.5 s latency, during a checkout", async (f) => {
  await f.toxi.setEnabled("postgres", false);
  const warm = (async () => {
    await sleep(3000);
    await f.toxi.setEnabled("postgres", true);
    await f.toxi.addToxic("postgres", { name: "cold", type: "latency", attributes: { latency: 1500, jitter: 0 } });
  })();
  return async () => { await warm; await f.toxi.removeToxic("postgres", "cold"); };
}, 150_000, (first) => ({ fired: postgresFailed(first).fired || (first.json?.status === "completed" && first.ms >= 1500), detail: `${described(first)} (refused, or at least the 1.5 s latency)` }));

/** B3: every packet to and from Postgres is late; five checkouts at once. */
const slowPool: Scenario = {
  id: "pg-slow-pool", family: "postgres", summary: "150 ms latency on every Postgres packet; five ACP checkouts complete at once", budgetMs: 180_000,
  async run(f) {
    const checks: Check[] = [];
    const { shops, sessions } = await setup("seed five shops and open their checkouts", async () => {
      const shops = await Promise.all([1, 2, 3, 4, 5].map((i) => f.seedShop(`slow${i}`)));
      return { shops, sessions: await Promise.all(shops.map((s) => f.acpSession(s))) };
    });
    await f.toxi.addToxic("postgres", { name: "slow", type: "latency", attributes: { latency: 150, jitter: 20 } });
    const answers = await Promise.all(shops.map((s, i) => f.acpComplete(s, sessions[i], `chaos-${randomUUID()}`, 90_000)));
    await f.toxi.removeToxic("postgres", "slow");
    check(checks, "every request gets an answer within 90 s", answers.every(clean), answers.map((a) => `${a.status}/${a.ms}ms`).join(", "));
    const rows = await Promise.all(shops.map((s) => f.shopRows(s.orgId)));
    const completed = answers.filter((a) => a.json?.status === "completed").length;
    check(checks, "each completed checkout has exactly one order with its sale row, and no other has one", rows.every((r, i) => r.orders === (answers[i].json?.status === "completed" ? 1 : 0) && r.sales === r.orders),
      rows.map((r) => `${r.orders}/${r.sales}`).join(", "));
    await moneyChecks(f, checks, "slow");
    await sleep(3000);
    const backends = await f.backends();
    check(checks, "no connection leak", !backends["idle in transaction"] && !backends["idle in transaction (aborted)"] && Object.values(backends).reduce((a, b) => a + b, 0) <= 10, JSON.stringify(backends));
    const ms = answers.map((a) => a.ms).sort((a, b) => a - b);
    // A checkout makes dozens of round trips to Postgres; at 150 ms each, none can finish within 1.5 s unless the latency was missing.
    return { checks, witness: { fired: ms[0] >= 1500, detail: `fastest answer ${ms[0]} ms` }, measured: { completed, msMin: ms[0], msMax: ms.at(-1), backends } };
  },
};

type Hit = { at: number; headers: IncomingHttpHeaders; body: string };
async function receiver(f: Fixture): Promise<{ port: number; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => { let body = ""; req.on("data", (c) => { body += c; }); req.on("end", () => { hits.push({ at: Date.now(), headers: req.headers, body }); res.end("ok"); }); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  f.onStop(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return { port: (server.address() as { port: number }).port, hits };
}

/** C: shop A's receiver is a tarpit; shop B's deliveries must not wait for it. */
const webhookIsolation: Scenario = {
  id: "webhook-tarpit-isolation", family: "webhooks", summary: "shop A's webhook receiver accepts and never answers (timeout toxic); shop B's is healthy; orders/create for both. Regression guard for F2 (fixed): the cron route once delivered shop by shop in turn, so B waited up to 5 s for A's stalled deliveries when A came first (docs/verification-chaos.md)", budgetMs: 180_000,
  async run(f) {
    const checks: Check[] = [];
    const { a, b, ra, rb, hookA } = await setup("two shops, two receivers, A's proxy", async () => {
      // A is the shop whose org id sorts first: the order in which the delivery run meets the orgs decides whether F2 shows (REPORT.md),
      // so the scenario fixes it instead of leaving it to two random ids.
      const seeded = [await f.seedShop("hookA"), await f.seedShop("hookB")].sort((x, y) => (x.orgId < y.orgId ? -1 : 1));
      const [a, b] = seeded;
      const [ra, rb] = [await receiver(f), await receiver(f)];
      return { a, b, ra, rb, hookA: await f.toxi.proxy("hookA", `127.0.0.1:${ra.port}`) };
    });
    const subscribe = async (shop: Shop, url: string) => {
      const r = await f.call("POST", `/admin/v1/orgs/${shop.orgId}/webhooks`, { headers: { authorization: `Bearer ${shop.ownerKey}`, "Idempotency-Key": randomUUID() }, timeoutMs: 20_000, body: { topic: "orders/create", webhookSubscription: { callbackUrl: url, format: "JSON" } } });
      if (r.status >= 300) throw new Error(`setup: subscribe ${shop.orgId}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
    };
    await setup("subscribe both shops to orders/create", async () => { await subscribe(a, `http://${hookA}/hooks`); await subscribe(b, `http://127.0.0.1:${rb.port}/hooks`); });
    const order = (shop: Shop) => setup("an order that raises orders/create", async () => {
      const r = await f.acpComplete(shop, await f.acpSession(shop), `chaos-${randomUUID()}`, 35_000);
      if (r.json?.status !== "completed") throw new Error(`order for ${shop.orgId}: ${r.status}`);
    });
    const deliver = () => f.call("POST", "/internal/webhooks/deliver", { headers: { authorization: `Bearer ${f.cronSecret}` }, timeoutMs: 60_000 });
    /** Orders for both shops, then one delivery run; B's latency is from the run's start to B's last hit. */
    const phase = async (n: number) => {
      const before = rb.hits.length;
      for (let i = 0; i < n; i++) { await order(a); await order(b); }
      await sleep(500);
      const started = Date.now();
      const run = await deliver();
      const deadline = Date.now() + 20_000;
      while (rb.hits.length < before + n && Date.now() < deadline) await sleep(50);
      const bHits = rb.hits.slice(before);
      // B's arrival is stamped when B's receiver has the whole request; the run's end when the delivery job answered. Both from the run's start.
      return { run, bReceived: bHits.length, bLatencyMs: bHits.length ? Math.max(...bHits.map((h) => h.at)) - started : null, runEndMs: run.ms };
    };
    const n = 3;
    await deliver(); // drains anything queued before the phases (subscription tests, earlier events)
    const baseline = await phase(n);
    await f.toxi.addToxic("hookA", { name: "tarpit", type: "timeout", stream: "upstream", attributes: { timeout: 0 } });
    const tarpit = await phase(n);
    // The documented factor (docs/verification-chaos.md, verdict.ts isolationLimit): 3x the baseline, with a 1 s floor.
    const limit = baseline.bLatencyMs === null ? null : isolationLimit(baseline.bLatencyMs);
    check(checks, "B gets all its deliveries with A healthy (baseline)", baseline.bReceived === n, `${baseline.bReceived}/${n} in ${baseline.bLatencyMs} ms`);
    const isolated = isolationCheck(n, { received: baseline.bReceived, latencyMs: baseline.bLatencyMs }, { received: tarpit.bReceived, latencyMs: tarpit.bLatencyMs });
    checks.push({ ...isolated, detail: `${isolated.detail}; the delivery run answered ${tarpit.run.status} in ${tarpit.run.ms} ms; A's org id sorts ${a.orgId < b.orgId ? "before" : "after"} B's` });
    const backlog = await f.query(`select attempts, next_attempt_at, delivered_at from base.cm__webhook_deliveries where org_id = $1 and delivered_at is null`, [a.orgId]);
    const soonest = backlog.length ? Math.min(...backlog.map((r) => new Date(r.next_attempt_at).getTime())) - Date.now() : null;
    check(checks, "A's stuck deliveries are kept and retried later with backoff (next try at least 30 s away)", backlog.length === n && soonest !== null && soonest >= 30_000, `${backlog.length} undelivered, attempts ${backlog.map((r) => r.attempts).join(",")}, next try in ${soonest === null ? "-" : Math.round(soonest / 1000)} s`);
    const attemptsBefore = backlog.reduce((s, r) => s + Number(r.attempts), 0);
    const again = await deliver();
    const [after] = await f.query(`select coalesce(sum(attempts), 0)::int as n from base.cm__webhook_deliveries where org_id = $1 and delivered_at is null`, [a.orgId]);
    check(checks, "no hot loop: an immediate second delivery run does not try A again", after.n === attemptsBefore, `A attempts ${attemptsBefore} -> ${after.n}; second run answered ${again.status} in ${again.ms} ms`);
    const leaked = rb.hits.filter((h) => h.body.includes(a.orgId) || h.headers["x-shopify-shop-domain"] !== rb.hits[0]?.headers["x-shopify-shop-domain"]);
    const aOrders = await f.query(`select id::text from base.cm__orders where org_id = $1`, [a.orgId]);
    const aLeak = rb.hits.filter((h) => aOrders.some((o) => h.body.includes(o.id)));
    check(checks, "no cross-shop data: B's receiver saw only B's shop domain and none of A's ids", leaked.length === 0 && aLeak.length === 0, `${rb.hits.length} hits at B, ${leaked.length + aLeak.length} with A's data`);
    return { checks, witness: { fired: backlog.length === n, detail: `${backlog.length}/${n} of A's deliveries left undelivered by the tarpit` }, measured: { aOrgSortsFirst: a.orgId < b.orgId, baselineBMs: baseline.bLatencyMs, tarpitBMs: tarpit.bLatencyMs, limitMs: limit, deliveryRunBaselineMs: baseline.run.ms, deliveryRunTarpitMs: tarpit.run.ms, aBacklog: backlog.length, aNextTryS: soonest === null ? null : Math.round(soonest / 1000) } };
  },
};

export const SCENARIOS: Scenario[] = [
  stripeConfirm("stripe-reset-before-confirm", "reset_peer at once on the Stripe connection while the engine confirms a PaymentIntent (ACP complete): the request never lands", [{ name: "reset", type: "reset_peer", attributes: { timeout: 0 } }], 120_000),
  stripeConfirm("stripe-reset-after-confirm", "latency 500 ms + reset_peer at 200 ms on the Stripe connection during the confirm, after a warm-up call (on this host the request does not land: stripe-node opens a new connection and the reset hits its TLS handshake)", ANSWER_LOST, 120_000, true),
  stripeConfirm("stripe-timeout-confirm", "Stripe accepts a new connection and never answers (timeout toxic): the TLS handshake stalls. Finding F1: on a stalled handshake each stripe-node try lasts about 2x its 10 s timeout (1x once a handshake has completed); about 41 s in all, inferred by scaling (REPORT.md)", [{ name: "hang", type: "timeout", attributes: { timeout: 0 } }], 150_000, false, stripeHung),
  stripeConfirm("stripe-latency-confirm", "Stripe answers the confirm 4 s late (latency)", [{ name: "slow", type: "latency", attributes: { latency: 4000, jitter: 0 } }], 120_000, false, slowFirst(4000)),
  stripeConfirm("stripe-bandwidth-cut", "Stripe's answer to the confirm is cut after 300 bytes on a warm keep-alive connection (limit_data): headers or body cut mid-way", [{ name: "cut", type: "limit_data", attributes: { bytes: 300 } }], 120_000, true),
  stripeRefundReset,
  postgresComplete("pg-cut-2k", "Postgres connections are cut after 2 kB sent during a checkout's completion (limit_data upstream)", limitData(2_000), 150_000),
  postgresComplete("pg-cut-8k", "Postgres connections are cut after 8 kB sent during a checkout's completion (limit_data upstream)", limitData(8_000), 150_000),
  postgresComplete("pg-cut-32k", "Postgres connections are cut after 32 kB sent during a checkout's completion (limit_data upstream)", limitData(32_000), 150_000),
  postgresComplete("pg-reset-peer", "TCP RST on every Postgres connection 300 ms into a checkout's completion (reset_peer)", async (f) => {
    await f.toxi.addToxic("postgres", { name: "rst", type: "reset_peer", attributes: { timeout: 300 } });
    return () => f.toxi.removeToxic("postgres", "rst") as Promise<void>;
  }, 150_000),
  coldStart,
  slowPool,
  webhookIsolation,
];

export const scenarioIds = () => SCENARIOS.map((s) => s.id);
