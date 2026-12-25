import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { levelOf, setTestOnHand } from "../checkout/test-support.ts";
import { recordSaleTax } from "../checkout/tax-sale.ts";
import { withTx } from "../db/client.ts";
import { checkouts, orderLines, orders, paymentSnapshots, products, shops, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { noneTaxProvider, type TaxProviderPort } from "../tax/port.ts";
import { previewMitTax } from "./mit-order.ts";
import { claimMitCycle, dispatchMitClaim } from "./mit-scheduler.ts";
import { fixture } from "./p2c-support.ts";

test("MIT keeps one unsent claim through a stock shortage and a missing tax quote, then books the frozen sale", async t => {
  const { db, admin, orgId, contract, shop, gateway, now, requests } = await fixture(t);
  const account = await registerTaxAccount(admin, orgId, { taxProvider: "avalara", accountRef: "test" });
  await admin.update(shops).set({ taxProvider: "avalara", taxAccountId: account.id }).where(eq(shops.orgId, orgId));
  const address = contract.deliveryMethod!.address;
  const { variantId, quantity } = contract.lines[0];
  await setTestOnHand(admin, orgId, variantId, shop.locationId, 0);
  const calls: string[] = [];
  let available = false;
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "avalara",
    async calculateTax({ lines, address }) {
      calls.push("quote");
      assert.equal(address?.line1, "1 Test St");
      if (!available) return { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } };
      return { ok: true, value: {
        calculationId: "quote", taxMinor: 200n, expiresAt: null, lineTaxes: { [lines[0].reference]: 200n },
      } };
    },
    async commitSaleTax({ calculationId, snapshotId, key, orderId }) {
      calls.push("commit");
      assert.equal(calculationId, "quote");
      assert.equal(key, `tax-sale-${orderId}`);
      assert.equal(snapshotId, ready?.snapshotId);
      const [sale] = await admin.select().from(orders).where(eq(orders.id, orderId));
      assert.equal(sale?.financialStatus, "paid");
      return { ok: true, value: { transactionId: "sale", taxMinor: 200n } };
    },
  };
  const send = gateway.chargeMit.bind(gateway);
  gateway.chargeMit = (request, options) => {
    calls.push("charge");
    return send(request, options);
  };
  const claim = () => claimMitCycle(db, orgId, contract.id, now, tax);
  const blocked = await claim();
  assert.ok(blocked);
  const dispatch = () => dispatchMitClaim(db, gateway, orgId, blocked.id, now, tax);
  await dispatch();
  assert.deepEqual(calls, []);
  await setTestOnHand(admin, orgId, variantId, shop.locationId, quantity);
  assert.equal((await claim())?.id, blocked.id);
  await dispatch();
  assert.deepEqual(calls, ["quote"]);
  const [unsent] = await admin.select().from(subscriptionCycleCharges).where(eq(subscriptionCycleCharges.id, blocked.id));
  assert.equal(unsent.claimState, "ready");
  assert.equal(unsent.paySentAt, null);
  assert.equal(unsent.claimFence, 0);
  available = true;
  const ready = await claim();
  assert.equal(ready?.id, blocked.id);
  assert.ok(ready?.snapshotId);
  const [snapshot] = await admin.select().from(paymentSnapshots).where(eq(paymentSnapshots.id, ready.snapshotId));
  assert.ok(snapshot.customerDetailsCiphertext);
  assert.ok(!snapshot.customerDetailsCiphertext.includes("Test St"));
  assert.doesNotMatch(JSON.stringify([snapshot.money, snapshot.lines, snapshot.tax]), /Test St|Toronto/);
  await setTestOnHand(admin, orgId, variantId, shop.locationId, 0);
  await dispatch();
  assert.deepEqual(calls, ["quote", "quote"]);
  await setTestOnHand(admin, orgId, variantId, shop.locationId, quantity);
  await dispatch();
  await dispatch();
  const [order] = await admin.select().from(orders).where(eq(orders.mitClaimId, ready.id));
  assert.deepEqual(requests.map(r => r.amount), [{ minor: 2700n, currency: "CAD" }]);
  assert.equal(order.taxMinor, 200n);
  assert.equal(order.taxAccountId, account.id);
  assert.deepEqual(order.shippingAddress, address);
  const [line] = await admin.select().from(orderLines).where(eq(orderLines.orderId, order.id));
  assert.equal(line.taxMinor, 200n);
  const [checkout] = await admin.select().from(checkouts).where(eq(checkouts.id, order.checkoutId!));
  assert.equal(checkout.taxTransactionId, "sale");
  await recordSaleTax(admin, tax, orgId, checkout.id);
  assert.deepEqual(calls, ["quote", "quote", "charge", "commit"]);
  assert.equal((await levelOf(admin, orgId, variantId)).committed, quantity);
});

test("MIT tax timeout leaves the committed paid cycle available for tax recovery", async t => {
  const { db, admin, orgId, contract, gateway, now, requests } = await fixture(t);
  const account = await registerTaxAccount(admin, orgId, { taxProvider: "avalara", accountRef: "test" });
  await admin.update(shops).set({ taxProvider: "avalara", taxAccountId: account.id }).where(eq(shops.orgId, orgId));
  const visible: { status: string; cycles: number }[] = [];
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "avalara",
    async calculateTax({ lines }) {
      return { ok: true, value: {
        calculationId: "quote", taxMinor: 200n, expiresAt: null, lineTaxes: { [lines[0].reference]: 200n },
      } };
    },
    async commitSaleTax({ orderId }) {
      visible.push(...await admin.select({ status: orders.financialStatus, cycles: subscriptionContracts.cyclesBilled })
        .from(orders).innerJoin(subscriptionContracts, eq(orders.subscriptionContractId, subscriptionContracts.id))
        .where(eq(orders.id, orderId)));
      throw new Error("Tax provider timed out");
    },
  };
  const claim = await claimMitCycle(db, orgId, contract.id, now, tax);
  assert.ok(claim?.snapshotId);
  await dispatchMitClaim(db, gateway, orgId, claim.id, now, tax);
  assert.deepEqual(visible, [{ status: "paid", cycles: 1 }]);
  const [paid] = await admin.select().from(subscriptionCycleCharges).where(eq(subscriptionCycleCharges.id, claim.id));
  assert.equal(paid.claimState, "paid");
  const [checkout] = await admin.select().from(checkouts).where(eq(checkouts.id, claim.snapshotId));
  assert.equal(checkout.taxProvider, "avalara");
  assert.equal(checkout.taxAccountId, account.id);
  assert.equal(checkout.taxCalculationId, "quote");
  assert.equal(checkout.taxTransactionId, null);
  tax.commitSaleTax = async () => ({ ok: true, value: { transactionId: "recovered", taxMinor: 200n } });
  await recordSaleTax(admin, tax, orgId, checkout.id);
  const [recovered] = await admin.select().from(checkouts).where(eq(checkouts.id, checkout.id));
  assert.equal(recovered.taxTransactionId, "recovered");
  assert.equal(requests.length, 1);
});

test("an MIT renewal's tax quote carries the product's tax code, and no taxCode key when the product has none", async t => {
  const { db, admin, orgId, contract, now } = await fixture(t);
  const account = await registerTaxAccount(admin, orgId, { taxProvider: "avalara", accountRef: "test" });
  await admin.update(shops).set({ taxProvider: "avalara", taxAccountId: account.id }).where(eq(shops.orgId, orgId));
  const sent: { reference: string; taxCode?: string | null }[][] = [];
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "avalara",
    async calculateTax({ lines }) {
      sent.push(lines.map(l => ({ ...l })));
      return { ok: true, value: { calculationId: "quote", taxMinor: 0n, expiresAt: null, lineTaxes: { [lines[0].reference]: 0n } } };
    },
  };
  const setCode = (taxCode: string | null) => admin.update(products).set({ taxCode }).where(and(eq(products.orgId, orgId), eq(products.id, contract.lines[0].productId)));
  await setCode("P0000000");
  const preview = await withTx(admin, tx => previewMitTax(tx, contract, tax, now));
  assert.ok(preview);
  assert.equal(preview.request.lines[0].taxCode, "P0000000");
  assert.ok(await claimMitCycle(db, orgId, contract.id, now, tax));
  assert.equal(sent.at(-1)![0].taxCode, "P0000000");
  await setCode(null);
  const plain = await withTx(admin, tx => previewMitTax(tx, contract, tax, now));
  assert.equal("taxCode" in plain!.request.lines[0], false);
});
