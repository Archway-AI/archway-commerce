// The finance port: one contract, run against FakeFinance and against stripe-node pointed at a local server that answers like Stripe's
// GET /v1/balance, /v1/payouts and /v1/balance_transactions (filters, pages, `expand`). No real Stripe call is made.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { FakeFinance } from "./fake.ts";
import type { FakeTransaction } from "./fake.ts";
import { FinanceError, payoutFromStripe, stripeFinance } from "./port.ts";
import type { FinancePort, StripeBalance, StripeBalanceTxn, StripePayout } from "./port.ts";

const CALL = { timeoutMs: 2_000, retries: 0 } as const;
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// What Stripe answers, in its own shapes.
const BALANCE = { object: "balance", livemode: false, available: [{ amount: 1250, currency: "usd" }], pending: [{ amount: 300, currency: "usd" }, { amount: -40, currency: "eur" }] };
const PAYOUTS = [
  { id: "po_2", object: "payout", amount: 4200, currency: "usd", status: "in_transit", arrival_date: T("2026-11-20T00:00:00Z"), created: T("2026-11-18T00:00:00Z"), automatic: true, livemode: false },
  { id: "po_1", object: "payout", amount: 1000, currency: "usd", status: "paid", arrival_date: T("2026-11-10T00:00:00Z"), created: T("2026-11-08T00:00:00Z"), automatic: true, livemode: false },
];
const charge = { id: "ch_1", object: "charge", payment_intent: "pi_1" };
const TXNS = [
  { id: "txn_5", object: "balance_transaction", type: "stripe_fee", reporting_category: "fee", amount: -200, fee: 0, net: -200, currency: "usd", status: "pending", created: T("2026-11-17T00:00:00Z"), available_on: T("2026-11-19T00:00:00Z"), source: null, payout: null },
  { id: "txn_4", object: "balance_transaction", type: "adjustment", reporting_category: "dispute", amount: -1500, fee: 1500, net: -3000, currency: "usd", status: "available", created: T("2026-11-16T00:00:00Z"), available_on: T("2026-11-16T00:00:00Z"), source: { id: "dp_1", object: "dispute", charge: "ch_1", payment_intent: { id: "pi_1", object: "payment_intent" } }, payout: "po_2" },
  { id: "txn_3", object: "balance_transaction", type: "refund", reporting_category: "refund", amount: -500, fee: 0, net: -500, currency: "usd", status: "available", created: T("2026-11-15T00:00:00Z"), available_on: T("2026-11-15T00:00:00Z"), source: { id: "re_1", object: "refund", charge: "ch_1", payment_intent: "pi_1" }, payout: "po_2" },
  { id: "txn_2", object: "balance_transaction", type: "payout", reporting_category: "payout", amount: -1000, fee: 0, net: -1000, currency: "usd", status: "available", created: T("2026-11-08T00:00:00Z"), available_on: T("2026-11-08T00:00:00Z"), source: { id: "po_1", object: "payout" }, payout: "po_1" },
  { id: "txn_1", object: "balance_transaction", type: "charge", reporting_category: "charge", amount: 1030, fee: 30, net: 1000, currency: "usd", status: "available", created: T("2026-11-01T00:00:00Z"), available_on: T("2026-11-03T00:00:00Z"), source: charge, payout: "po_1" },
];

// What every adapter must answer, in the port's types.
const d = (iso: string) => new Date(iso);
const EXPECTED_BALANCE: StripeBalance = { available: [{ amountMinor: 1250n, currency: "USD" }], pending: [{ amountMinor: 300n, currency: "USD" }, { amountMinor: -40n, currency: "EUR" }] };
const EXPECTED_PAYOUTS: StripePayout[] = [
  { id: "po_2", status: "in_transit", amountMinor: 4200n, currency: "USD", arrivalDate: d("2026-11-20T00:00:00Z"), created: d("2026-11-18T00:00:00Z"), automatic: true, livemode: false },
  { id: "po_1", status: "paid", amountMinor: 1000n, currency: "USD", arrivalDate: d("2026-11-10T00:00:00Z"), created: d("2026-11-08T00:00:00Z"), automatic: true, livemode: false },
];
const txn = (id: string, o: Partial<StripeBalanceTxn>): StripeBalanceTxn => ({
  id, type: "charge", reportingCategory: "charge", amountMinor: 0n, feeMinor: 0n, netMinor: 0n, currency: "USD", status: "available", created: d("2026-11-01T00:00:00Z"),
  availableOn: d("2026-11-01T00:00:00Z"), source: null, chargeId: null, paymentIntentId: null, refundId: null, disputeId: null, livemode: false, ...o,
});
const EXPECTED_TXNS: StripeBalanceTxn[] = [
  txn("txn_5", { type: "stripe_fee", reportingCategory: "fee", amountMinor: -200n, netMinor: -200n, status: "pending", created: d("2026-11-17T00:00:00Z"), availableOn: d("2026-11-19T00:00:00Z") }),
  txn("txn_4", { type: "adjustment", reportingCategory: "dispute", amountMinor: -1500n, feeMinor: 1500n, netMinor: -3000n, created: d("2026-11-16T00:00:00Z"), availableOn: d("2026-11-16T00:00:00Z"),
    source: { id: "dp_1", kind: "dispute" }, chargeId: "ch_1", paymentIntentId: "pi_1", disputeId: "dp_1" }),
  txn("txn_3", { type: "refund", reportingCategory: "refund", amountMinor: -500n, netMinor: -500n, created: d("2026-11-15T00:00:00Z"), availableOn: d("2026-11-15T00:00:00Z"),
    source: { id: "re_1", kind: "refund" }, chargeId: "ch_1", paymentIntentId: "pi_1", refundId: "re_1" }),
  txn("txn_2", { type: "payout", reportingCategory: "payout", amountMinor: -1000n, netMinor: -1000n, created: d("2026-11-08T00:00:00Z"), availableOn: d("2026-11-08T00:00:00Z"), source: { id: "po_1", kind: "payout" } }),
  txn("txn_1", { amountMinor: 1030n, feeMinor: 30n, netMinor: 1000n, availableOn: d("2026-11-03T00:00:00Z"), source: { id: "ch_1", kind: "charge" }, chargeId: "ch_1", paymentIntentId: "pi_1" }),
];
const PAYOUT_OF: Record<string, string | null> = Object.fromEntries(TXNS.map((t) => [t.id, t.payout]));

const collect = async <X>(items: AsyncIterable<X>) => { const out: X[] = []; for await (const x of items) out.push(x); return out; };

/** What every adapter must do. */
function contract(name: string, make: () => FinancePort) {
  test(`${name}: the balance, available and pending, per currency`, async () => {
    assert.deepEqual(await make().getBalance(CALL), EXPECTED_BALANCE);
  });
  test(`${name}: payouts newest first, and only those created since createdGte`, async () => {
    const port = make();
    assert.deepEqual(await collect(port.listPayouts({ limit: 1 }, CALL)), EXPECTED_PAYOUTS, "every page is read");
    assert.deepEqual(await collect(port.listPayouts({ limit: 10, createdGte: d("2026-11-09T00:00:00Z") }, CALL)), [EXPECTED_PAYOUTS[0]]);
  });
  test(`${name}: balance transactions newest first, with the charge, payment intent, refund and dispute behind each`, async () => {
    const port = make();
    assert.deepEqual(await collect(port.listBalanceTransactions({ limit: 2 }, CALL)), EXPECTED_TXNS, "every page is read");
    assert.deepEqual(await collect(port.listBalanceTransactions({ limit: 10, payout: "po_1" }, CALL)), EXPECTED_TXNS.filter((t) => PAYOUT_OF[t.id] === "po_1"));
    assert.deepEqual((await collect(port.listBalanceTransactions({ limit: 10, createdGte: d("2026-11-15T00:00:00Z") }, CALL))).map((t) => t.id), ["txn_5", "txn_4", "txn_3"]);
  });
}

describe("finance port", () => {
  let server: Server;
  let port = 0;
  const seen: { method?: string; path: string; query: URLSearchParams; auth?: string }[] = [];
  let failure: { status: number; body: unknown } | null = null;

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://stripe.test");
      seen.push({ method: req.method, path: url.pathname, query: url.searchParams, auth: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      if (failure) { res.statusCode = failure.status; res.end(JSON.stringify(failure.body)); return; }
      const page = (all: { id: string; created: number }[]) => {
        const gte = Number(url.searchParams.get("created[gte]") ?? 0);
        const after = url.searchParams.get("starting_after");
        const limit = Number(url.searchParams.get("limit") ?? 10);
        const matching = all.filter((x) => x.created >= gte);
        const start = after ? matching.findIndex((x) => x.id === after) + 1 : 0;
        const data = matching.slice(start, start + limit);
        return { object: "list", url: url.pathname, has_more: start + limit < matching.length, data };
      };
      if (url.pathname === "/v1/balance") res.end(JSON.stringify(BALANCE));
      else if (url.pathname === "/v1/payouts") res.end(JSON.stringify(page(PAYOUTS)));
      else if (url.pathname === "/v1/balance_transactions") {
        const payout = url.searchParams.get("payout");
        const expanded = url.searchParams.getAll("expand[]").includes("data.source") || url.searchParams.get("expand[0]") === "data.source";
        const rows = TXNS.filter((t) => !payout || t.payout === payout).map(({ payout: _p, ...t }) => ({ ...t, source: expanded || !t.source ? t.source : t.source.id }));
        res.end(JSON.stringify(page(rows)));
      } else { res.statusCode = 404; res.end(JSON.stringify({ error: { message: "no such route" } })); }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  const stripe = () => stripeFinance("sk_test_fake_for_finance_contract", { host: "127.0.0.1", port, protocol: "http", maxNetworkRetries: 0 });
  const fake = () => new FakeFinance({
    balance: EXPECTED_BALANCE, payouts: EXPECTED_PAYOUTS,
    transactions: EXPECTED_TXNS.map((t): FakeTransaction => ({ ...t, payout: PAYOUT_OF[t.id] })),
  });

  contract("fake", fake);
  contract("stripe", stripe);

  test("the Stripe adapter only reads: GETs with the key as a bearer token, and asks Stripe to expand each transaction's source", async () => {
    seen.length = 0;
    const port = stripe();
    await port.getBalance(CALL);
    await collect(port.listPayouts({ limit: 10 }, CALL));
    await collect(port.listBalanceTransactions({ limit: 10, payout: "po_2" }, CALL));
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ["GET /v1/balance", "GET /v1/payouts", "GET /v1/balance_transactions"]);
    assert.ok(seen.every((s) => s.auth === "Bearer sk_test_fake_for_finance_contract"));
    const last = seen.at(-1)!.query;
    assert.equal(last.get("payout"), "po_2");
    assert.ok([...last.entries()].some(([k, v]) => k.startsWith("expand") && v === "data.source"));
  });

  test("a Stripe error becomes a FinanceError that carries Stripe's message and never the key, on every call", async () => {
    failure = { status: 401, body: { error: { type: "invalid_request_error", message: "Invalid API Key provided: sk_test_****ract" } } };
    try {
      const port = stripe();
      for (const call of [() => port.getBalance(CALL), () => collect(port.listPayouts({ limit: 10 }, CALL)), () => collect(port.listBalanceTransactions({ limit: 10 }, CALL))]) {
        await assert.rejects(call(), (error: unknown) => {
          assert.ok(error instanceof FinanceError);
          assert.match(error.message, /Invalid API Key provided/);
          assert.ok(!error.message.includes("sk_test_fake_for_finance_contract"));
          return true;
        });
      }
    } finally {
      failure = null;
    }
  });

  test("a failing fake throws the same FinanceError, and records each call", async () => {
    const f = fake();
    f.fail = true;
    await assert.rejects(f.getBalance(), FinanceError);
    await assert.rejects(collect(f.listPayouts({})), FinanceError);
    assert.deepEqual(f.calls, ["getBalance", "listPayouts"]);
  });

  test("a payout status Stripe has not defined is refused at the boundary, not stored as something else", () => {
    assert.throws(() => payoutFromStripe({ ...PAYOUTS[0], status: "teleported" } as never), FinanceError);
  });
});
