import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { agentHarness } from "./agent-harness.ts";
import { ATTEMPT_QUIET_MS, reconcileAgentPayments } from "./agent-payments.ts";
import { deliver, stripeEvent } from "./test-support.ts";

describe("risk assessment of direct agent orders", () => {
  const adminKey = testKey("agent-risk-admin");
  const origin = "https://pay.shop.test";
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => {
    h = await agentHarness("agentrisk", { deps: { checkoutOrigin: origin } });
    await seedKey(h.t.db, h.shop.orgId, adminKey);
  });
  after(async () => { await h?.close(); });

  const payment = () => h.stripe.paymentIntentCalls.at(-1)!;
  type ChargeOptions = { expanded?: boolean; withoutMetadata?: boolean };
  const highestRisk = ({ expanded, withoutMetadata }: ChargeOptions = {}) => {
    const { result, params } = payment();
    const created = Math.floor(Date.now() / 1000) - 1;
    const event = stripeEvent("charge.succeeded", {
      id: result.chargeId, object: "charge", payment_intent: expanded ? { id: result.id } : result.id, amount: result.amountReceived,
      currency: result.currency, amount_refunded: 0, created,
      metadata: withoutMetadata ? {} : params.metadata,
      outcome: { risk_level: "highest", risk_score: 97 },
    });
    return { ...event, created };
  };
  const deliverCharge = async (options?: ChargeOptions) => {
    assert.equal((await deliver(h.app, h.shop.orgId, highestRisk(options))).status, 200);
  };
  const order = async () => {
    const [row] = await h.t.db.select().from(orders)
      .where(and(eq(orders.orgId, h.shop.orgId), eq(orders.stripePaymentIntentId, payment().result.id)));
    assert.ok(row);
    return row;
  };
  const assertHeld = async () => {
    const placed = await order();
    assert.equal(placed.riskLevel, "HIGH");
    assert.match(placed.holdReason ?? "", /Stripe Radar rated this payment highest risk/);
    const prefix = `/admin/v1/orgs/${h.shop.orgId}/orders/${placed.number}`;
    const headers = { authorization: `Bearer ${adminKey}`, "content-type": "application/json" };
    const risk = await h.app.request(`${prefix}/risk`, { headers });
    assert.equal(risk.status, 200);
    assert.equal((await risk.json()).assessment.riskLevel, "HIGH");
    const shipment = await h.app.request(`${prefix}/fulfillments`, { method: "POST", headers, body: "{}" });
    assert.equal(shipment.status, 409);
  };

  test("a highest-risk charge received after placement holds the order", async () => {
    const { out: created } = await h.ucpCreate();
    assert.equal((await h.ucpComplete(created.id, "cccccccc-cccc-4ccc-8ccc-cccccccccc01")).out.status, "completed");
    await deliverCharge();
    await assertHeld();
  });

  test("a charge with an expanded payment intent received during confirmation holds the order as it is placed", async () => {
    const { out: created } = await h.ucpCreate();
    h.stripe.duringConfirm = () => deliverCharge({ expanded: true });
    assert.equal((await h.ucpComplete(created.id, "cccccccc-cccc-4ccc-8ccc-cccccccccc02")).out.status, "completed");
    await assertHeld();
  });

  test("the reconciler holds an order after the confirmation answer was lost", async () => {
    const { out: created } = await h.ucpCreate();
    h.stripe.confirmFault = "timeout_after";
    await h.ucpComplete(created.id, "cccccccc-cccc-4ccc-8ccc-cccccccccc03");
    await deliverCharge();
    const result = await reconcileAgentPayments(h.t.db, { stripe: h.stripe }, { now: new Date(Date.now() + ATTEMPT_QUIET_MS + 1000) });
    assert.equal(result.settled, 1);
    await assertHeld();
  });

  test("UCP and ACP handoff links open the browser checkout on the shop checkout host", async () => {
    const { out } = await h.ucpCreate();
    const { json } = await h.acpCreate();
    const urls = [new URL(out.continue_url), new URL(json.continue_url)];
    assert.deepEqual(urls.map((url) => url.origin), [origin, origin]);
    for (const url of urls) {
      assert.match(url.pathname, /^\/checkouts\/cn\/c1-/);
      assert.ok(url.searchParams.get("key"));
      assert.equal((await h.app.request(url)).status, 200);
    }
  });

  test("a charge without org metadata arriving while placement commits is assessed before the webhook finishes", async () => {
    const { out: created } = await h.ucpCreate();
    await h.t.pool.query(`
      create function pause_order_commit() returns trigger language plpgsql as $$begin
        perform pg_advisory_xact_lock(671, 423);
        return new;
      end$$;
      create constraint trigger pause_order_commit after insert on base.cm__orders
        deferrable initially deferred for each row execute function pause_order_commit();
    `);
    const gate = await h.t.pool.connect();
    const waitFor = async (condition: () => Promise<boolean>) => {
      const deadline = Date.now() + 4000;
      while (!(await condition())) {
        assert.ok(Date.now() < deadline, "the transactions did not reach the expected point");
        await delay(10);
      }
    };
    const blocking = async (pid: number): Promise<number[]> => (await gate.query<{ pid: number }>(
      "select pid from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))", [pid],
    )).rows.map((row) => row.pid);
    const { rows: [{ pid }] } = await gate.query<{ pid: number }>("select pg_backend_pid() as pid, pg_advisory_lock(671, 423)");
    const placing = h.ucpComplete(created.id, "cccccccc-cccc-4ccc-8ccc-cccccccccc04");
    let webhook: Promise<void> | undefined;
    try {
      await waitFor(async () => (await blocking(pid)).length > 0);
      const [placementPid] = await blocking(pid);
      let chargeFinished = false;
      webhook = deliverCharge({ withoutMetadata: true }).finally(() => { chargeFinished = true; });
      await waitFor(async () => chargeFinished || (await blocking(placementPid)).length > 0);
    } finally {
      try {
        await gate.query("select pg_advisory_unlock(671, 423)");
      } finally {
        gate.release();
      }
      const [completed] = await Promise.all([placing, webhook]);
      assert.equal(completed.out.status, "completed");
    }
    await assertHeld();
  });
});
