// The offline converter from saved Stripe list JSON to the reconciler's provider export (scripts/lib/stripe-listing.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTime, providerExportFromStripe, readStripeList } from "./lib/stripe-listing.ts";
import type { StripeCharge, StripeRefund } from "./lib/stripe-listing.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const period = { start: 1_000, end: 2_000 };
const charge = (id: string, intent: string | null, amount: number, extra: Partial<StripeCharge> = {}): StripeCharge =>
  ({ id, status: "succeeded", payment_intent: intent, amount_captured: amount, currency: "cad", created: 1_500, metadata: { org_id: A }, ...extra });

test("a declined attempt and its paid retry on one payment intent are one paid payment", () => {
  const { provider } = providerExportFromStripe({ orgs: [A], period }, {
    charges: [charge("ch_declined", "pi_1", 0, { status: "failed", created: 1_400 }), charge("ch_paid", "pi_1", 5000)],
  });
  assert.deepEqual(provider.payments, [{ id: "pi_1", merchant: A, currency: "CAD", captured_minor: "5000", status: "succeeded", source: "provider_export", created: 1_400 }]);
});

test("several succeeded captures on one payment intent are summed, even when they are alike", () => {
  const { provider } = providerExportFromStripe({ orgs: [A], period }, { charges: [charge("ch_1", "pi_mc", 1000), charge("ch_2", "pi_mc", 1000)] });
  assert.deepEqual(provider.payments.map((p) => [p.id, p.captured_minor]), [["pi_mc", "2000"]]);
});

test("a subscription invoice's charge takes its shop from the subscription the invoice is for", () => {
  const charges = [charge("ch_sub_1", "pi_sub_first", 1800, { metadata: {} }), charge("ch_sub_2", "pi_sub_renew", 1800, { metadata: {}, invoice: "in_renew" })];
  const invoices = [
    { id: "in_first", payments: { data: [{ payment: { payment_intent: "pi_sub_first" } }] }, parent: { subscription_details: { metadata: { org_id: A } } } },
    { id: "in_renew", subscription_details: { metadata: { org_id: A } } },
  ];
  const { provider, unattributed } = providerExportFromStripe({ orgs: [A], period }, { charges, invoices, paymentIntents: [{ id: "pi_sub_first", metadata: {} }] });
  assert.deepEqual(provider.payments.map((p) => [p.id, p.merchant, p.captured_minor]), [["pi_sub_first", A, "1800"], ["pi_sub_renew", A, "1800"]]);
  assert.deepEqual(unattributed, []);
});

test("refunds take their charge's shop and payment intent; other shops are left out; what names no shop is returned", () => {
  const charges = [
    charge("ch_a", "pi_a", 5000, { refunds: { data: [{ id: "re_embedded", amount: 100, created: 1_600 }] } }),
    charge("ch_b", "pi_b", 7000, { metadata: { org_id: B } }),
    charge("ch_unknown", "pi_unknown", 900, { metadata: {} }),
  ];
  const refunds = [
    { id: "re_listed", amount: 500, status: "pending", created: 1_700, charge: "ch_a" },
    { id: "re_b", amount: 10, created: 1_700, charge: "ch_b" },
    { id: "re_orphan", amount: 10, created: 1_700, charge: "ch_elsewhere" },
  ];
  const { provider, unattributed } = providerExportFromStripe({ orgs: [A.toUpperCase()], period }, { charges, refunds });
  assert.deepEqual(provider.merchants, [A]);
  assert.deepEqual(provider.period, period);
  assert.deepEqual(provider.payments.map((p) => p.id), ["pi_a"]);
  assert.deepEqual(provider.refunds.map((r) => [r.id, r.merchant, r.payment_id, r.currency, r.amount_minor, r.status, r.created]),
    [["re_listed", A, "pi_a", "CAD", "500", "pending", 1_700], ["re_embedded", A, "pi_a", "CAD", "100", "succeeded", 1_600]]);
  assert.deepEqual(unattributed, ["ch_unknown", "re_orphan"]);
});

test("a refund whose charge is not listed is placed by its payment intent, else by its own metadata", () => {
  const refund = (id: string, intent: string, extra: Partial<StripeRefund> = {}): StripeRefund =>
    ({ id, amount: 500, currency: "cad", created: 1_700, charge: `ch_before_${id}`, payment_intent: intent, ...extra });
  const { provider, unattributed } = providerExportFromStripe({ orgs: [A], period }, {
    charges: [],
    refunds: [
      refund("re_intent", "pi_intent"),
      refund("re_invoice", "pi_invoice"),
      refund("re_own", "pi_own", { metadata: { org_id: A.toUpperCase() } }),
      refund("re_other_shop", "pi_b", { metadata: { org_id: A } }),
      refund("re_nothing", "pi_nothing"),
    ],
    paymentIntents: [{ id: "pi_intent", metadata: { org_id: A } }, { id: "pi_b", metadata: { org_id: B } }],
    invoices: [{ id: "in_1", payment_intent: "pi_invoice", parent: { subscription_details: { metadata: { org_id: A } } } }],
  });
  assert.deepEqual(provider.refunds.map((r) => [r.id, r.merchant, r.payment_id, r.currency, r.amount_minor]),
    [["re_intent", A, "pi_intent", "CAD", "500"], ["re_invoice", A, "pi_invoice", "CAD", "500"], ["re_own", A, "pi_own", "CAD", "500"]]);
  assert.deepEqual(unattributed, ["re_nothing"]);
});

test("a page saved twice counts each charge and refund once", () => {
  const page = [charge("ch_1", "pi_1", 5000), charge("ch_nobody", "pi_nobody", 900, { metadata: {} })];
  const orphan = { id: "re_orphan", amount: 10, created: 1_700, charge: "ch_elsewhere" };
  const { provider, unattributed } = providerExportFromStripe({ orgs: [A], period }, { charges: [...page, ...page], refunds: [orphan, orphan] });
  assert.deepEqual(provider.payments.map((p) => [p.id, p.captured_minor]), [["pi_1", "5000"]]);
  assert.deepEqual(unattributed, ["ch_nobody", "re_orphan"]);
  assert.deepEqual(provider.unattributed, [{ set: "payments", id: "ch_nobody", payment_id: "pi_nobody" }, { set: "refunds", id: "re_orphan" }]);
});

test("only an unplaced record that moved money is carried into the snapshot; every one is returned", () => {
  const nobody = (id: string, extra: Partial<StripeCharge> = {}) => charge(id, `pi_${id}`, 900, { metadata: {}, ...extra });
  const orphan = (id: string, status: string) => ({ id, amount: 10, status, created: 1_700, charge: "ch_elsewhere" });
  const { provider, unattributed } = providerExportFromStripe({ orgs: [A], period }, {
    charges: [nobody("declined", { status: "failed", amount_captured: 0 }), nobody("authorized", { amount_captured: 0 }), nobody("taken"), nobody("direct", { payment_intent: null })],
    refunds: [orphan("re_failed", "failed"), orphan("re_canceled", "canceled"), orphan("re_pending", "pending"), orphan("re_pending", "failed")],
  });
  assert.deepEqual(unattributed, ["declined", "authorized", "taken", "direct", "re_failed", "re_canceled", "re_pending"]);
  assert.deepEqual(provider.unattributed, [{ set: "payments", id: "taken", payment_id: "pi_taken" }, { set: "payments", id: "direct", payment_id: "direct" }, { set: "refunds", id: "re_pending" }]);
});

test("a payment with a capture outside the period is dated outside it", () => {
  const made = (charges: StripeCharge[]) => providerExportFromStripe({ orgs: [A], period }, { charges }).provider.payments.map((p) => [p.captured_minor, p.created]);
  assert.deepEqual(made([charge("ch_mc_1", "pi_mc", 1000), charge("ch_mc_2", "pi_mc", 1000, { created: 2_050 })]), [["2000", 2_050]]);
  assert.deepEqual(made([charge("ch_mc_1", "pi_mc", 1000, { created: 900 }), charge("ch_mc_2", "pi_mc", 1000)]), [["2000", 900]]);
  // The period's end is outside it, and its start inside.
  assert.deepEqual(made([charge("ch_mc_1", "pi_mc", 1000, { created: 1_000 }), charge("ch_mc_2", "pi_mc", 1000, { created: 2_000 })]), [["2000", 2_000]]);
});

test("records outside the period are kept with their time, for the reconciler to mark not comparable", () => {
  const { provider } = providerExportFromStripe({ orgs: [A], period }, { charges: [charge("ch_old", "pi_old", 300, { created: 10 })] });
  assert.deepEqual(provider.payments.map((p) => [p.id, p.created]), [["pi_old", 10]]);
});

test("a saved list is read page by page, and a listing that says it has more is refused", () => {
  const page = (data: unknown[], has_more: boolean) => ({ object: "list", data, has_more });
  assert.deepEqual(readStripeList(JSON.stringify([page([1, 2], true), page([3], false)]), "charges"), [1, 2, 3]);
  assert.deepEqual(readStripeList(JSON.stringify(page([1], false)), "charges"), [1]);
  assert.throws(() => readStripeList(JSON.stringify(page([1], true)), "charges"), /has more/);
  assert.throws(() => readStripeList(JSON.stringify([1, 2]), "charges"), /not a Stripe list object/);
});

test("times are Unix seconds or ISO 8601, and a period must start before it ends", () => {
  assert.equal(parseTime("1767225600"), 1_767_225_600);
  assert.equal(parseTime("2026-01-01T00:00:00Z"), 1_767_225_600);
  assert.throws(() => parseTime("yesterday"));
  assert.throws(() => providerExportFromStripe({ orgs: [A], period: { start: 5, end: 5 } }, { charges: [] }), /start before/);
});
