// The edit balance must not depend on the database clock and the application clock agreeing. An edit's time comes from the database clock
// (money-clock.ts), a refund's from the application's; the order lock's write_seq is what orders them. A Base refund request takes its number
// from the same sequence under the same lock (db/0731, governance/ledger.ts insertRequest). Each world here shifts its own test
// database's clock_timestamp() (what dbNow reads) against the application clock, then runs the same histories, through Commerce's refund route
// and through Base's (FakeBase runs the refund).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { orders } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { baseGovernance } from "../governance/base.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { outstanding, owedAtTotal, timelineMoney } from "./edit-balance.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "./test-support.ts";

async function skewDatabaseClock(w: OrderWorld, ms: number) {
  const admin = new pg.Client({ connectionString: w.t.url });
  await admin.connect();
  try {
    await admin.query("create schema skew");
    await admin.query(`create function skew.clock_timestamp() returns timestamptz language sql volatile as $$ select pg_catalog.clock_timestamp() + interval '${ms} milliseconds' $$`);
    await admin.query(`alter database ${admin.escapeIdentifier(new URL(w.t.url).pathname.slice(1))} set search_path = skew, pg_catalog, "$user", public`);
    await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()");
  } finally {
    await admin.end();
  }
  for (let i = 0; ; i++) {
    try {
      const { rows } = await w.t.pool.query("select round(extract(epoch from clock_timestamp() - pg_catalog.clock_timestamp()) * 1000)::int as skew");
      if (rows[0].skew === ms) return;
    } catch (error) {
      if (i > 20) throw error;
    }
    if (i > 20) assert.fail(`the database clock is not ${ms} ms away from the application clock`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

for (const skew of [0, 3000, -3000, 100, -100, 300, -300]) {
  describe(`edit balance with the database clock ${skew} ms away from the application clock`, () => {
    let w: OrderWorld;
    let fake: FakeBase;
    let askBase: (orderId: string, amountMinor: number) => Response | Promise<Response>;
    before(async () => {
      w = await orderWorld(`balskew${skew < 0 ? "m" : "p"}${Math.abs(skew)}`, { stockA: 500 });
      await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
      w.stripe.taxRateBps = 1300;
      if (skew !== 0) await skewDatabaseClock(w, skew);
      fake = await new FakeBase().start();
      fake.setRule(w.shop.orgId, "cm.payment.refund", { level: 2 });
      const base = w.adminWith(baseGovernance(w.t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 10_000 }));
      askBase = (orderId, amountMinor) => base.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${orderId}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
        body: JSON.stringify({ amountMinor, reason: "Edit credit" }) });
    });
    after(async () => { await fake.stop(); await settleBackgroundEmails(); await w.done(); });

    const row = async (orderId: string) => (await w.db.select().from(orders).where(eq(orders.id, orderId)))[0];
    const balance = async (orderId: string) => outstanding(w.db, await row(orderId));
    /** Base ran the refund: the route answers that Base executed it, and the request is stored. */
    const baseRefunds = async (orderId: string, amountMinor: number) => {
      const r = await askBase(orderId, amountMinor);
      assert.equal(r.status, 409);
      assert.equal((await r.json() as { error?: string }).error, "executed_by_base");
    };
    const lineOf = async (orderId: string) => (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, orderId])).rows[0].id as string;
    const cut = async (orderId: string, quantity: number) => {
      const { calculatedOrder: s } = await w.ok("POST", `/orders/${orderId}/edit-sessions`, {}, 201);
      await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(orderId)}/quantity`, { quantity });
      return w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
    };

    test("a refund of an edit's credit settles it, and a later edit that adds A is owed in full", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      await cut(order.id, 1);
      assert.equal(await balance(order.id), -2260n);
      assert.equal((await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 2260, reason: "Edit credit" })).status, 201);
      assert.equal(await balance(order.id), 0n);
      const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
      await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
      const add = await w.admin("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" });
      assert.equal(add.status, 201);
      assert.deepEqual(add.json.balance, { kind: "owed", amountMinor: "2260" });
      assert.equal(await balance(order.id), 2260n);
    });

    test("a goodwill refund before an edit's cut does not settle the cut's credit", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      assert.equal((await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 500, reason: "Goodwill" })).status, 201);
      await cut(order.id, 1);
      assert.equal(await balance(order.id), -2260n);
    });

    test("a Base refund of an edit's credit, asked at once, settles it, and a later edit that adds A is owed in full", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      await cut(order.id, 1);
      await baseRefunds(order.id, 2260);
      assert.equal(await balance(order.id), 0n);
      assert.equal((await row(order.id)).attentionReason, null);
      const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
      await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
      const add = await w.admin("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" });
      assert.equal(add.status, 201);
      assert.deepEqual(add.json.balance, { kind: "owed", amountMinor: "2260" });
      assert.equal(await balance(order.id), 2260n);
      assert.equal((await row(order.id)).attentionReason, null);
    });

    // TAXREV2 P1 (rule 5, docs/order-edit-and-risk-contracts.md): Base accepts a refund of a cut's credit; before Commerce has its answer, an edit
    // spends that credit and a second Base refund of one cent is stored. When the first answer arrives, the credit the edit spent is owed again.
    test("a late Base refund of a cut's credit, answered after an edit spent it, makes the spent credit owed", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      await cut(order.id, 2);
      assert.equal(await balance(order.id), -1130n);
      const { calculatedOrder: add } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
      await w.ok("POST", `/edit-sessions/${add.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
      const network = globalThis.fetch;
      const answered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      let held = false;
      globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
        const response = await network(...args);
        if (!held && String(args[0]).endsWith("/v1/commerce/requests") && args[1]?.method === "POST") {
          held = true;
          answered.resolve();
          await resume.promise;
        }
        return response;
      };
      const late = baseRefunds(order.id, 1130);
      let editId: string;
      try {
        await answered.promise;
        const swap = await w.ok("POST", `/edit-sessions/${add.id}/commit`, { collectBalance: "later" }, 201);
        assert.deepEqual(swap.balance, { kind: "owed", amountMinor: "1130" });
        editId = swap.orderEdit.id;
        await baseRefunds(order.id, 1);
      } finally {
        resume.resolve();
        globalThis.fetch = network;
        await late;
      }
      assert.equal(await balance(order.id), 2260n);
      await w.ok("POST", `/order-edits/${editId!}/payment-link`, {}, 201);
      const link = [...w.stripe.sessions.values()].filter(s => s.params.metadata?.order_id === order.id).at(-1)!;
      assert.equal(link.params.line_items![0].price_data!.unit_amount, 2260);
    });

    test("a Base goodwill refund just before an edit's cut does not settle the cut's credit", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
      await baseRefunds(order.id, 500);
      const c = await cut(order.id, 1);
      assert.equal(c.refundOffer.amountMinor, "2260");
      assert.equal(await balance(order.id), -2260n);
      assert.equal((await row(order.id)).attentionReason, null);
    });
  });
}

// The smallest history the reviewer's model found: an order of 666, paid; an edit cuts 333 (write_seq 1); Base refunds 333, stored 21 ms
// later (write_seq 2). The database clock, which stamps the edit, is 100 ms ahead of the application's, which stamps the request.
test("a Base refund stored 21 ms after an edit counts after it, whatever the two clocks say", () => {
  const app = (ms: number) => new Date(Date.UTC(2026, 11, 1, 12) + ms);
  const db = (ms: number) => app(ms + 100);
  const change = { op: "set_quantity" as const, lineId: "B", variantId: null, title: "B", fromQuantity: 2, toQuantity: 1, unitPriceMinor: "333", grossMinor: "-333", taxChangeMinor: "0" };
  const { applied } = timelineMoney({
    order: { totalMinor: 666n, capturedMinor: 666n, status: "open" },
    edits: [{ id: "edit", seq: 1n, at: db(0), amount: -333n, changes: [change], absorbed: 0n }],
    payments: [],
    refunds: [{ id: "base", seq: 2n, at: app(21), base: true, askedSeq: null, returnId: null, amount: 333n }],
    returnedAdded: new Map(),
  });
  assert.equal(owedAtTotal(333n, { capturedMinor: 666n, refundedMinor: 0n }, applied, 333n), 0n);
});
