// End to end for crates/reconciler: orders and refunds made through the real app with FakeStripe, the snapshot exported from the database in a
// read-only transaction, FakeStripe's listing turned into the provider export by the offline converter, and the crate's `reconcile` binary run
// on the result. `agree` means Stripe's own listing confirmed Commerce's money; absence of evidence is never agreement.
// Needs cargo and Postgres: CI runs it in the rust-wasm job; the test shards skip every test named "reconciler end to end: ...".
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { adminDepsFromEnv } from "../src/admin/routes.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../src/checkout/test-support.ts";
import type { Shop } from "../src/checkout/test-support.ts";
import { emailDepsFromEnv } from "../src/email/config.ts";
import { createKey } from "../src/governance/keys.ts";
import { setLogSink } from "../src/ops/log.ts";
import { createApp } from "../src/server.ts";
import { outboxDepsFromEnv } from "../src/webhooks/outbox.ts";
import { exportSnapshot, snapshotJson } from "./lib/reconciler-snapshot.ts";
import type { ProviderSet } from "./lib/reconciler-snapshot.ts";
import { providerExportFromStripe } from "./lib/stripe-listing.ts";
import type { StripeCharge, StripeRefund } from "./lib/stripe-listing.ts";

type Json = any;
const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = join(root, "crates/reconciler/Cargo.toml");
const hasCargo = Boolean(process.env.CI) || spawnSync("cargo", ["--version"], { cwd: join(root, "crates/reconciler") }).status === 0;
const skip = hasCargo || process.env.CI ? false : "cargo is not installed here; CI runs this check";
const options = { skip, timeout: 900_000 };

let t: Awaited<ReturnType<typeof testDatabase>>;
let dir: string;
before(async () => {
  setLogSink(() => {});
  dir = mkdtempSync(join(tmpdir(), "reconciler-"));
});
// Opened by the first test that runs. The CI shards filter every test here out by name, and Node then runs `before` but
// not `after`, so a pool opened in `before` keeps the process alive until the job times out.
beforeEach(async () => {
  if (!skip) t ??= await testDatabase("recon");
});
after(async () => {
  rmSync(dir, { recursive: true, force: true });
  if (t) await t.drop();
});

/** Runs the crate's binary on a snapshot; returns its exit code and parsed report. */
function reconcile(snapshotText: string) {
  const file = join(dir, `snapshot-${randomUUID()}.json`);
  writeFileSync(file, snapshotText);
  const run = spawnSync("cargo", ["run", "--quiet", "--locked", "-j", "4", "--manifest-path", manifest, "--bin", "reconcile", "--", file], { encoding: "utf8", timeout: 600_000 });
  assert.ok(run.status !== null && run.status <= 2, `reconcile failed (${run.status}): ${run.stderr}`);
  return { status: run.status, report: JSON.parse(run.stdout) as Json };
}

const now = () => Math.floor(Date.now() / 1000);
/** From an hour ago to past the time test-support dates its Stripe events (src/checkout/test-support.ts STRIPE_CREATED, weeks ahead), which
 * Commerce stamps on the rows those events write: every record these tests make. */
const period = () => ({ start: now() - 3600, end: now() + 200 * 86_400 });

/** A shop with two paid orders and a 5.00 refund of the second, made the way production makes them, and Stripe's listing of it. */
async function paidShop() {
  const stripe = new FakeStripe();
  const shop: Shop = await seedShop(t.db, { stockA: 10 });
  const app: Json = await createApp(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId }), {
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  } as Json);
  const owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  const admin = async (method: string, path: string, body: unknown) => {
    const res: Response = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };

  // Two paid orders, each the way production places one: a cart, a checkout, Stripe's signed completed event.
  const tag = shop.orgId.slice(0, 8);
  const charges: StripeCharge[] = [];
  const placed: { number: number; paymentIntent: string; charge: string; total: number }[] = [];
  for (const n of [1, 2]) {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: n }]);
    const paymentIntent = `pi_recon_${tag}_${n}`;
    const total = Number(c.checkout.totalMinor);
    const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: total, paymentIntent })));
    assert.equal(res.status, 200, await res.text());
    const { rows } = await t.pool.query("select number from base.cm__orders where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, paymentIntent]);
    const charge = `ch_recon_${tag}_${n}`;
    await t.pool.query("update base.cm__orders set stripe_charge_id = $3 where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, paymentIntent, charge]);
    charges.push({ id: charge, status: "succeeded", payment_intent: paymentIntent, amount_captured: total, currency: "cad", created: now(), metadata: { org_id: shop.orgId } });
    placed.push({ number: rows[0].number, paymentIntent, charge, total });
  }

  // The owner refunds 5.00 of the second order through the admin API; Stripe then reports it with a signed charge.refunded event.
  const second = placed[1]!;
  const made = await admin("POST", `/orders/${second.number}/refunds`, { amountMinor: 500, reason: "damaged" });
  assert.ok(made.status < 300, made.text);
  const refundId = stripe.refundCalls.at(-1)!.id;
  const refunds: StripeRefund[] = [{ id: refundId, amount: 500, status: "succeeded", created: now(), charge: second.charge }];
  const refunded = await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ id: second.charge, paymentIntent: second.paymentIntent, amountRefunded: 500, orgId: shop.orgId, refunds: [{ id: refundId, amount: 500, status: "succeeded" }] })));
  assert.equal(refunded.status, 200, await refunded.text());

  const listing = (lists: { charges?: StripeCharge[]; refunds?: StripeRefund[] } = {}) =>
    providerExportFromStripe({ orgs: [shop.orgId], period: period() }, { charges: lists.charges ?? charges, refunds: lists.refunds ?? refunds }).provider;
  return { shop, placed, second, refundId, charges, refunds, listing };
}

async function exportOf(orgs: string[], providerExport: ProviderSet | null) {
  const client = await t.pool.connect();
  try { return snapshotJson(await exportSnapshot(client, orgs, providerExport)); } finally { client.release(); }
}

test("reconciler end to end: no difference in a clean export and exactly one after one row changes", options, async () => {
  const { shop, placed, second, refundId, listing } = await paidShop();
  const clean = reconcile(await exportOf([shop.orgId], listing()));
  assert.deepEqual([clean.status, clean.report.result, clean.report.differences, clean.report.not_comparable], [0, "agree", [], []], JSON.stringify(clean.report, null, 2));
  // Agreement is about money that was compared: both captures and the refund, on both sides.
  const captured = placed[0]!.total + second.total;
  assert.deepEqual(clean.report.totals.map((x: Json) => [x.merchant, x.currency, x.operation, x.provider_minor, x.commerce_minor]),
    [[shop.orgId, "CAD", "capture", captured, captured], [shop.orgId, "CAD", "refund", 500, 500]]);

  // One row changes: Commerce's refund row now says 4.00 where Stripe returned 5.00.
  const changed = await t.pool.query("update base.cm__refunds set amount_minor = 400 where org_id = $1 and stripe_refund_id = $2", [shop.orgId, refundId]);
  assert.equal(changed.rowCount, 1);
  const after = reconcile(await exportOf([shop.orgId], listing()));
  assert.equal(after.status, 1);
  assert.equal(after.report.result, "differences");
  assert.equal(after.report.differences.length, 1, JSON.stringify(after.report.differences, null, 2));
  const [d] = after.report.differences;
  assert.deepEqual([d.code, d.merchant, d.currency, d.operation, d.key, d.provider_minor, d.commerce_minor], ["refund_amount_differs", shop.orgId, "CAD", "refund", refundId, 500, 400]);
  assert.equal(typeof d.impact_preview.scopeLabel, "string");
  assert.ok(Array.isArray(d.impact_preview.metrics) && d.impact_preview.metrics.length > 0);
  const previewText = JSON.stringify(d.impact_preview);
  for (const secret of [shop.orgId, refundId, second.paymentIntent]) assert.ok(!previewText.includes(secret), `impact_preview names ${secret}`);
});

test("reconciler end to end: Commerce's stored webhooks alone never agree", options, async () => {
  const { shop, placed, refundId, listing } = await paidShop();
  // No provider export: the shop is not covered.
  const none = reconcile(await exportOf([shop.orgId], null));
  assert.equal(none.status, 2, JSON.stringify(none.report, null, 2));
  assert.ok(none.report.not_comparable.some((n: Json) => n.reason === "merchant_not_covered" && n.set === "merchants" && n.id === shop.orgId));
  assert.ok(none.report.not_comparable.some((n: Json) => n.reason === "stored_event_only"));
  // A listing that covers the shop and lists nothing (a wrong Stripe account or a test-mode key): Commerce's money is missing at Stripe.
  const empty = reconcile(await exportOf([shop.orgId], listing({ charges: [], refunds: [] })));
  assert.equal(empty.status, 1);
  assert.deepEqual(empty.report.differences.map((d: Json) => [d.code, d.key]).sort(),
    [...placed.map((p) => ["capture_missing_at_provider", p.paymentIntent]), ["refund_missing_at_provider", refundId]].sort());
});

test("reconciler end to end: an org id that names no shop is an error, and an uppercase one is the same shop", options, async () => {
  const { shop, listing } = await paidShop();
  await assert.rejects(exportOf([randomUUID()], null), /No shop has the org id/);
  const upper = reconcile(await exportOf([shop.orgId.toUpperCase()], listing()));
  assert.deepEqual([upper.status, upper.report.result], [0, "agree"], JSON.stringify(upper.report, null, 2));
  assert.equal(upper.report.totals[0].merchant, shop.orgId);
});

test("reconciler end to end: a declined attempt and its paid retry on one payment intent agree", options, async () => {
  const { shop, second, charges, listing } = await paidShop();
  const declined: StripeCharge = { id: `${second.charge}_declined`, status: "failed", payment_intent: second.paymentIntent, amount_captured: 0, currency: "cad", created: now(), metadata: { org_id: shop.orgId } };
  const r = reconcile(await exportOf([shop.orgId], listing({ charges: [declined, ...charges] })));
  assert.deepEqual([r.status, r.report.result], [0, "agree"], JSON.stringify(r.report, null, 2));
});

test("reconciler end to end: a refund in the period of a charge made before it is not missing at Stripe", options, async () => {
  const { shop, second, refundId } = await paidShop();
  // Stripe lists by creation time: a period around the refund row holds the refund and neither charge, which Commerce dates weeks away.
  const { rows: [row] } = await t.pool.query("select floor(extract(epoch from created_at))::bigint::text as at from base.cm__refunds where org_id = $1 and stripe_refund_id = $2", [shop.orgId, refundId]);
  const at = Number(row.at);
  const refund: StripeRefund = { id: refundId, amount: 500, currency: "cad", status: "succeeded", created: at, charge: second.charge, payment_intent: second.paymentIntent, metadata: { org_id: shop.orgId } };
  const listed = providerExportFromStripe({ orgs: [shop.orgId], period: { start: at - 86_400, end: at + 86_400 } }, { charges: [], refunds: [refund] }).provider;
  const r = reconcile(await exportOf([shop.orgId], listed));
  assert.deepEqual(r.report.differences, [], JSON.stringify(r.report, null, 2));
  assert.deepEqual(r.report.totals.map((x: Json) => [x.operation, x.provider_minor, x.commerce_minor]), [["refund", 500, 500]]);
  // The two sales are outside the period, so the whole is still not agreement.
  assert.deepEqual([r.status, r.report.result], [2, "incomplete"]);
  assert.deepEqual([...new Set(r.report.not_comparable.filter((n: Json) => n.set === "payment_transactions").map((n: Json) => n.reason))], ["outside_listing_period"]);
});

test("reconciler end to end: a Stripe charge that names no shop keeps a clean export from agreeing", options, async () => {
  const { shop, charges, listing } = await paidShop();
  const nobody: StripeCharge = { id: "ch_recon_nobody", status: "succeeded", payment_intent: "pi_recon_nobody", amount_captured: 1234, currency: "cad", created: now(), metadata: {} };
  const r = reconcile(await exportOf([shop.orgId], listing({ charges: [...charges, nobody] })));
  assert.deepEqual([r.status, r.report.result, r.report.differences], [2, "incomplete", []], JSON.stringify(r.report, null, 2));
  assert.deepEqual(r.report.not_comparable.map((n: Json) => [n.reason, n.side, n.set, n.id, n.merchant]), [["shop_not_named", "provider", "payments", "ch_recon_nobody", shop.orgId]]);
});

test("reconciler end to end: Commerce's record of an unplaced Stripe charge is not missing at Stripe", options, async () => {
  const { shop, second, charges, listing } = await paidShop();
  // The refunded order's charge names no shop, so neither it nor its refund can be placed.
  const unplaced = charges.map((c) => (c.id === second.charge ? { ...c, metadata: {} } : c));
  const r = reconcile(await exportOf([shop.orgId], listing({ charges: unplaced })));
  assert.deepEqual([r.status, r.report.result, r.report.differences], [2, "incomplete", []], JSON.stringify(r.report, null, 2));
  assert.deepEqual(r.report.not_comparable.filter((n: Json) => n.side === "commerce").map((n: Json) => [n.reason, n.set]),
    [["shop_not_named", "payment_transactions"], ["shop_not_named", "refunds"]]);
});

test("reconciler end to end: a refund webhook that arrives late and out of date does not make a difference", options, async () => {
  const { shop, second, refundId, listing } = await paidShop();
  // Stripe orders no webhooks: an older charge.refunded that still says pending arrives after the refund is settled.
  const stale = chargeObject({ id: second.charge, paymentIntent: second.paymentIntent, amountRefunded: 500, orgId: shop.orgId, refunds: [{ id: refundId, amount: 500, status: "pending" }] });
  const app: Json = await createApp(t.db, fakeDeps(new FakeStripe(), { paymentsShop: shop.orgId }), {
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  } as Json);
  const late = await deliver(app, shop.orgId, stripeEvent("charge.refunded", stale));
  assert.equal(late.status, 200, await late.text());
  const { rows: [row] } = await t.pool.query("select status from base.cm__refunds where org_id = $1 and stripe_refund_id = $2", [shop.orgId, refundId]);
  assert.equal(row.status, "succeeded");
  const r = reconcile(await exportOf([shop.orgId], listing()));
  assert.deepEqual([r.status, r.report.result, r.report.differences], [0, "agree", []], JSON.stringify(r.report, null, 2));
  assert.deepEqual(r.report.stored_event_disagreements.map((x: Json) => [x.set, x.id, x.status]), [["refunds", refundId, "pending"]]);
});

test("reconciler end to end: an order imported from Shopify is skipped, not reported", options, async () => {
  const { shop, placed, charges, listing } = await paidShop();
  const first = placed[0]!;
  // The first order reshaped exactly as src/importer/writes.ts writes an imported Shopify order: no payment intent, sale and refund keyed
  // shopify:..., no stored Stripe event. Stripe (rightly) lists no charge for it. Triggers that keep these columns immutable are switched off on
  // one connection of this test's own database.
  const raw = await t.pool.connect();
  try {
    await raw.query("set session_replication_role = replica");
    await raw.query("update base.cm__orders set stripe_payment_intent_id = null, stripe_checkout_session_id = 'shopify:7001', stripe_charge_id = null where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, first.paymentIntent]);
    const { rows: [o] } = await raw.query("select id from base.cm__orders where org_id = $1 and number = $2", [shop.orgId, first.number]);
    await raw.query("update base.cm__payment_transactions set stripe_object_id = 'shopify:7001:sale', provider_payment_id = null, stripe_session_id = null where org_id = $1 and order_id = $2 and kind = 'sale'", [shop.orgId, o.id]);
    await raw.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, stripe_refund_id, status) values ($1, $2, $3, 100, 'shopify:refund:9001', 'succeeded')", [shop.orgId, randomUUID(), o.id]);
    await raw.query("delete from base.cm__provider_events where org_id = $1 and payload #>> '{data,object,payment_intent}' = $2", [shop.orgId, first.paymentIntent]);
  } finally {
    // The pool hands this connection out again: triggers off would follow it (a shop inserted on it would get no counters row, db/0808).
    await raw.query("reset session_replication_role").catch(() => {});
    raw.release();
  }
  const r = reconcile(await exportOf([shop.orgId], listing({ charges: charges.filter((c) => c.id !== first.charge) })));
  assert.deepEqual([r.status, r.report.result, r.report.differences, r.report.not_comparable], [0, "agree", [], []], JSON.stringify(r.report, null, 2));
  assert.deepEqual(r.report.skipped.filter((k: Json) => k.reason === "imported_from_shopify").map((k: Json) => [k.set, k.count]), [["payment_transactions", 1], ["refunds", 1]]);
});

test("reconciler end to end: the export refuses to run where row-level security would hide the shop's rows", options, async () => {
  const { shop, listing } = await paidShop();
  // A role without BYPASSRLS, under the forced row-level security of the test database, with app.org_id unset. NOLOGIN: it is only SET ROLE to.
  const role = `recon_rls_${process.pid}`;
  await t.pool.query(`create role ${role} nologin`);
  const client = await t.pool.connect();
  try {
    await client.query(`grant usage on schema base to ${role}; grant select on all tables in schema base to ${role}`);
    await client.query(`set role ${role}`);
    const { rows: [rls] } = await client.query("select row_security_active('base.cm__orders'::regclass) as on");
    assert.equal(rls.on, true, "the test database applies row-level security");
    for (const providerExport of [null, listing()]) {
      await assert.rejects(exportSnapshot(client, [shop.orgId], providerExport), /Refusing to export: row-level security/);
    }
  } finally {
    await client.query("reset role").catch(() => {});
    await client.query(`drop owned by ${role}; drop role ${role}`).catch(() => {});
    client.release();
  }
});
