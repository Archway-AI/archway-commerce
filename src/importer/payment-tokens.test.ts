import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUIDv7 } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { makeAppRole } from "../db/rls-test-support.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import { withTx, type Db } from "../db/client.ts";
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import { registerPaymentAccount, registerMerchantAccount } from "../payments/accounts.ts";
import { applySubscriptionEvent } from "../subscriptions/webhooks.ts";
import { applyPaymentMethodEvent } from "../subscriptions/payment-methods.ts";
import { customerPaymentMethods as cards, customers, outbox, subscriptionContracts as contracts } from "../db/schema.ts";
import { toCsv } from "./csv.ts";
import {
  buildUpdatePaymentMethodEmail, findCustomersNeedingPaymentMethodUpdate, importVaultedPaymentTokens,
  parsePaymentTokenCsv, PaymentTokenInputError,
} from "./payment-tokens.ts";

const email = "sam@example.test";
const row = {
  customer_email: email, gateway_customer_id: "cus_Sam1", gateway_payment_method_id: "pm_Sam1",
  brand: "amex", last4: "0007", exp_month: "09", exp_year: "2030",
  cardholder_name: ' Sam, "S" ', contract_id: "", provider: "",
};
type Changes = Partial<typeof row>;
const csv = (...rows: Changes[]) => "\uFEFF" + toCsv(Object.keys(row).map(k => ` ${k.toUpperCase()} `), rows.map(r => Object.values({ ...row, ...r })));

test("PCI guard refuses sensitive columns, suspicious digit runs and unlabelled extra cells without echoing input", () => {
  for (const key of ["pan", "card_number", "cardnumber", "cc_number", "account_number", "cvv", "cvc", "cvv2", "security_code", "track_data", "secret_key", "api_key"]) {
    assert.throws(() => parsePaymentTokenCsv(csv({}).replace("\r\n", `, ${key.toUpperCase()} \r\n`).trimEnd() + ",hidden"), PaymentTokenInputError);
  }
  const pan = "4242424242424242";
  for (const separator of ["", " ", "-", ".", "/", "_", "–", "—", "(", ")", "+", ":", "\u200b", "\u00ad", "\u2212"]) {
    const value = ["4242", "4242", "4242", "4242"].join(separator);
    assert.throws(() => parsePaymentTokenCsv(csv({}, { customer_email: value + "@example.test" })),
      { message: "Row 3, column customer_email: Possible PAN" });
    assert.throws(() => parsePaymentTokenCsv(csv({ cardholder_name: value })),
      { message: "Row 2, column cardholder_name: Possible PAN" });
    assert.throws(() => parsePaymentTokenCsv(csv({}).trimEnd() + "," + value),
      { message: "Row 2, column 11: Possible PAN" });
  }
  for (const column of Object.keys(row)) {
    assert.throws(() => parsePaymentTokenCsv(csv({ [column]: "abc1234567890123def" })),
      { message: `Row 2, column ${column}: Possible PAN` });
  }
  for (const value of ["４２４２４２４２４２４２４２４２", "Sam 4242 4242 4242 4242 123", "5555555555554444 1230"]) {
    assert.throws(() => parsePaymentTokenCsv(csv({ cardholder_name: value })),
      { message: "Row 2, column cardholder_name: Possible PAN" });
  }
  assert.throws(() => parsePaymentTokenCsv(csv({ cardholder_name: "Sam 123X45Y６７" })),
    { message: "Row 2, column cardholder_name: Too many digits" });
  assert.equal(parsePaymentTokenCsv(csv({ cardholder_name: "Sam 123X45Y6" })).length, 1);
  assert.throws(() => parsePaymentTokenCsv(csv({ gateway_customer_id: "cus_" + pan })),
    { message: "Row 2, column gateway_customer_id: Possible PAN" });
  for (const prefix of ["pm_", "card_"]) {
    assert.throws(() => parsePaymentTokenCsv(csv({ gateway_payment_method_id: prefix + pan })),
      { message: "Row 2, column gateway_payment_method_id: Possible PAN" });
  }
  assert.throws(() => parsePaymentTokenCsv(csv({ contract_id: "gid://shopify/SubscriptionContract/" + pan })),
    { message: "Row 2, column contract_id: Possible PAN" });
});

test("malformed mappings and conflicting duplicates fail closed", () => {
  for (const bad of [
    { customer_email: "no-at" }, { customer_email: "x".repeat(320) + "@y" }, { gateway_customer_id: "cus_abc" },
    { gateway_payment_method_id: "pm_bad_id" }, { gateway_payment_method_id: "tok_1234" }, { last4: "123" },
    { last4: "123a" }, { exp_month: "0" }, { exp_month: "13" }, { exp_month: "1.5" }, { exp_year: "1999" },
    { exp_year: "2151" }, { exp_year: "2e3" }, { cardholder_name: "x".repeat(161) }, { brand: "<b>" },
    { brand: "a".repeat(41) }, { contract_id: "gid://shopify/Order/1" },
  ]) assert.throws(() => parsePaymentTokenCsv(csv(bad)), PaymentTokenInputError);
  assert.throws(() => parsePaymentTokenCsv(csv({ provider: "other" })), /stripe/i);
  assert.throws(() => parsePaymentTokenCsv(csv({}, { exp_year: "2031" })), PaymentTokenInputError);
  assert.throws(() => parsePaymentTokenCsv(csv({}).replace("BRAND", "LAST4")), PaymentTokenInputError);
});

test("recovery email escapes shop, customer and URL and accepts only HTTPS without credentials", () => {
  const input = { customerEmail: email, shopName: "Tom & Jerry", customerName: "<Sam>", contractCount: 2, portalUrl: "https://shop.test/update?a=1&b=2" };
  const mail = buildUpdatePaymentMethodEmail(input);
  assert.equal(mail.to, email);
  assert.equal(mail.subject, "Tom & Jerry: Update your payment method");
  assert.match(mail.html, /Tom &amp; Jerry/);
  assert.throws(() => buildUpdatePaymentMethodEmail({ ...input, shopName: "Tom\r\nBcc: x@y.test" }), PaymentTokenInputError);
  for (const customerEmail of ["a@x.test, b@y.test", "a@x.test,b@y.test", "a,b@x.test", "a@x.test\r\nBcc: b@y.test", "invalid"]) {
    assert.throws(() => buildUpdatePaymentMethodEmail({ ...input, customerEmail }), PaymentTokenInputError);
    assert.throws(() => parsePaymentTokenCsv(csv({ customer_email: customerEmail })), PaymentTokenInputError);
  }
  assert.match(mail.html, /&lt;Sam&gt;/);
  assert.match(mail.html, /a=1&amp;b=2/);
  assert.doesNotMatch(mail.html, /<Sam>/);
  assert.ok(mail.text.includes(input.portalUrl));
  for (const portalUrl of ["http://shop.test", "javascript:alert(1)", "data:text/plain,x", "//shop.test", "https://", "https:///shop.test", "https://user@shop.test", "https://:pass@shop.test"]) {
    assert.throws(() => buildUpdatePaymentMethodEmail({ ...input, portalUrl }));
  }
});

async function shop(db: Db) {
  const { orgId } = await seedShop(db);
  const billing = await registerBillingRoute(db, orgId);
  const sam = randomUUIDv7(), pat = randomUUIDv7();
  await db.insert(customers).values([
    { orgId, id: sam, legacyId: 1n, email, firstName: "Sam" },
    { orgId, id: pat, legacyId: 2n, email: "pat@example.test" },
  ]);
  async function contract(legacyId: bigint, status: "active" | "paused" | "cancelled" = "active", stripePaymentMethodId: string | null = null, customerId = sam) {
    let id = randomUUIDv7();
    while (/\d{13}/.test(id.replaceAll("-", ""))) id = randomUUIDv7();
    await db.insert(contracts).values({
      ...billing, providerSubscriptionId: "sub_" + id,
      orgId, id, legacyId, customerId, status, currency: "CAD", stripeSubscriptionId: "sub_" + id,
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1,
      lines: [], stripePaymentMethodId, stripeCustomerId: stripePaymentMethodId ? row.gateway_customer_id : null,
    });
    return id;
  }
  return { orgId, sam, pat, contract };
}

const asOf = new Date("2025-06-01T12:00:00Z");
const apply = { dryRun: false, asOf };
test("a late invalid row blocks all writes, preview rolls back and repeated imports preserve ownership and revocation", async t => {
  const fixture = await testDatabase("tokenimport");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId, sam } = await shop(db);
  const run = (input: string) => importVaultedPaymentTokens(db, orgId, input, apply);
  const read = () => db.select().from(cards);
  await assert.rejects(run(csv({}, { gateway_payment_method_id: "pm_late", cardholder_name: "4242 ".repeat(4) })), PaymentTokenInputError);
  const input = csv({ customer_email: " SAM@Example.test " }, { customer_email: " SAM@Example.test " },
    { customer_email: "missing@example.test", gateway_payment_method_id: "card_1234" });
  const preview = await importVaultedPaymentTokens(db, orgId, input, { dryRun: true, emitEvents: true, asOf });
  assert.equal(preview.inserted, 1);
  assert.equal(preview.unmatchedCustomers, 1);
  assert.deepEqual(await read(), []);
  const result = await run(input);
  assert.equal(result.format, "archway.payment-token-import.v1");
  assert.equal(result.inserted, 1);
  assert.equal(result.unmatchedCustomers, 1);
  assert.doesNotMatch(JSON.stringify(result), /Sam1|example\.test|"0007"/i);
  assert.equal((await db.select().from(customers)).length, 2);
  const [card] = await read();
  assert.equal(card.customerId, sam);
  assert.equal(card.brand, "American Express");
  assert.equal(card.last4, "0007");
  assert.equal(card.cardholderName, 'Sam, "S"');
  assert.equal((await run(csv({}))).unchanged, 1);
  const minimal = toCsv(Object.keys(row).slice(0, 7), [Object.values(row).slice(0, 7)]);
  assert.equal((await run(minimal)).unchanged, 1);
  for (const change of [{ customer_email: "pat@example.test" }, { gateway_customer_id: "cus_Other" }]) {
    assert.equal((await run(csv(change))).conflicts, 1);
  }
  assert.deepEqual(await read(), [card]);
  assert.deepEqual(await db.select().from(outbox), []);
  const change = csv({ brand: "visa", exp_year: "2031", cardholder_name: "Sam" });
  assert.equal((await importVaultedPaymentTokens(db, orgId, change, { ...apply, emitEvents: true })).unchanged, 1);
  assert.deepEqual(await read(), [card]);
  assert.deepEqual(await db.select().from(outbox), []);
  await db.update(cards).set({ revokedAt: new Date(), revokedReason: "MANUALLY_REVOKED" }).where(eq(cards.id, card.id));
  const revoked = await read();
  assert.equal((await run(csv({}))).skippedRevoked, 1);
  assert.deepEqual(await read(), revoked);
});

test("post-export updates and detaches survive a replay of the old snapshot", async t => {
  const fixture = await testDatabase("tokenorder");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId, contract } = await shop(db);
  await contract(1n, "active", row.gateway_payment_method_id);
  const run = () => importVaultedPaymentTokens(db, orgId, csv({}), apply);
  const read = () => db.select().from(cards).then(rows => rows[0]);
  const deliver = (type: "payment_method.updated" | "payment_method.detached", seconds: number) => {
    const detached = type === "payment_method.detached";
    const event = {
      id: "evt_" + seconds, type, created: asOf.getTime() / 1000 + seconds,
      data: {
        object: {
          id: row.gateway_payment_method_id, type: "card", customer: detached ? null : row.gateway_customer_id,
          card: { brand: "amex", last4: row.last4, exp_month: 9, exp_year: 2035 },
        },
        previous_attributes: detached ? { customer: row.gateway_customer_id } : { card: { exp_year: 2030 } },
      },
    } as unknown as StripeEvent;
    const ctx = { orgId, eventId: event.id, now: new Date(event.created * 1000) };
    return withTx(db, tx => applyPaymentMethodEvent(tx, ctx, event), { orgId });
  };
  for (const invalid of [new Date(NaN), new Date(Date.now() + 86_400_000)]) {
    await assert.rejects(importVaultedPaymentTokens(db, orgId, csv({}), { ...apply, asOf: invalid }), PaymentTokenInputError);
  }
  assert.equal((await run()).inserted, 1);
  const original = await read();
  assert.deepEqual(original.createdAt, asOf);
  assert.deepEqual(original.updatedAt, asOf);
  await deliver("payment_method.updated", 1);
  const updated = await read();
  assert.equal(updated.expYear, 2035);
  assert.deepEqual(updated.updatedAt, new Date(asOf.getTime() + 1000));
  assert.equal((await run()).unchanged, 1);
  assert.deepEqual(await read(), updated);
  await deliver("payment_method.detached", 2);
  const revoked = await read();
  assert.deepEqual(revoked.revokedAt, new Date(asOf.getTime() + 2000));
  assert.equal((await run()).skippedRevoked, 1);
  assert.deepEqual(await read(), revoked);
});

test("concurrent imports serialize by payment token and emit a single opt-in creation event", async t => {
  const fixture = await testDatabase("tokenrace");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId } = await shop(db);
  const run = () => importVaultedPaymentTokens(db, orgId, csv({ gateway_payment_method_id: "card_1234" }), { ...apply, emitEvents: true });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(r => r.inserted).sort(), [0, 1]);
  assert.deepEqual(results.map(r => r.unchanged).sort(), [0, 1]);
  assert.deepEqual((await db.select().from(outbox)).map(e => e.topic), ["customer_payment_methods/create"]);
  assert.equal((await db.select().from(cards)).length, 1);
});

test("a backdated link preserves contract ordering for a delayed customer.subscription.updated", async t => {
  const fixture = await testDatabase("tokencontractorder");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId, contract } = await shop(db);
  const id = await contract(1n);
  const createdAt = new Date(asOf.getTime() - 1000);
  const eventAt = new Date(asOf.getTime() + 1000);
  const [before] = await db.update(contracts).set({ createdAt, updatedAt: createdAt }).where(eq(contracts.id, id)).returning();
  const read = () => db.select().from(contracts).where(eq(contracts.id, id)).then(rows => rows[0]);
  const link = () => importVaultedPaymentTokens(db, orgId, csv({ contract_id: id }), { ...apply, linkContracts: true });
  assert.ok(eventAt.getTime() < Date.now());
  assert.equal((await link()).contractsLinked, 1);
  const linked = await read();
  assert.equal(linked.stripePaymentMethodId, row.gateway_payment_method_id);
  assert.equal(linked.providerCustomerId, row.gateway_customer_id);
  assert.equal(linked.providerPaymentMethodId, row.gateway_payment_method_id);
  assert.deepEqual(linked.providerPaymentMethodSyncedAt, asOf);

  await withTx(db, tx => applySubscriptionEvent(tx, { orgId, eventId: "evt_pause", now: eventAt }, {
    id: "sub_" + id, metadata: { org_id: orgId }, status: "paused", default_payment_method: null,
  }), { orgId });
  const paused = await read();
  assert.equal(paused.status, "paused");
  assert.deepEqual(linked.updatedAt, before.updatedAt);
  assert.equal(linked.version, before.version);
  assert.deepEqual(linked.stripePaymentMethodSyncedAt, asOf);
  assert.equal(paused.stripePaymentMethodId, null);
  assert.deepEqual(paused.stripePaymentMethodSyncedAt, eventAt);

  // Replaying the snapshot must not restore the card Stripe cleared after export.
  assert.equal((await link()).contractConflicts, 1);
  assert.deepEqual(await read(), paused);
});

test("linking respects tenant and customer, previews competing rows exactly and never replaces another method", async t => {
  const fixture = await testDatabase("tokenlink");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId, pat, contract } = await shop(db);
  const other = await shop(db);
  const target = await contract(1n);
  const foreign = await other.contract(1n);
  const wrongOwner = await contract(2n, "active", null, pat);
  const occupied = await contract(3n, "active", "pm_Other");
  const query = (id: string) => db.select().from(contracts).where(eq(contracts.id, id)).then(rows => rows[0]);
  const options = { ...apply, linkContracts: true };
  const input = csv({ contract_id: "gid://shopify/SubscriptionContract/1" }, { contract_id: target, gateway_payment_method_id: "pm_Next" });
  const preview = await importVaultedPaymentTokens(db, orgId, input, { ...options, dryRun: true });
  assert.equal(preview.contractsLinked, 1);
  assert.equal(preview.contractConflicts, 1);
  assert.equal((await query(target)).stripePaymentMethodId, null);
  const result = await importVaultedPaymentTokens(db, orgId, input, options);
  assert.equal(result.contractsLinked, preview.contractsLinked);
  assert.equal(result.contractConflicts, preview.contractConflicts);
  const linked = await query(target);
  assert.equal(linked.stripeCustomerId, row.gateway_customer_id);
  assert.ok(linked.stripePaymentMethodId);
  const link = (contract_id: string) => importVaultedPaymentTokens(db, orgId,
    csv({ gateway_payment_method_id: linked.stripePaymentMethodId!, contract_id }), options);
  assert.equal((await link("1")).contractsLinked, 0);
  assert.deepEqual(await query(target), linked);
  for (const id of [foreign, wrongOwner, occupied]) {
    const before = await query(id);
    assert.equal((await link(id)).contractConflicts, 1);
    assert.deepEqual(await query(id), before);
  }
  const cancelled = await contract(4n, "cancelled");
  const before = await query(cancelled);
  const refused = await link("4");
  assert.equal(refused.contractConflicts, 1);
  assert.deepEqual(refused.diagnostics, [{ row: 2, reason: "contractConflict", detail: "inactiveContract" }]);
  assert.deepEqual(await query(cancelled), before);
  // The same email, legacy contract id and token all exist independently in the second shop.
  const second = await importVaultedPaymentTokens(db, other.orgId, csv({ contract_id: "1" }), options);
  assert.equal(second.inserted, 1);
  assert.equal(second.contractsLinked, 1);
  assert.equal((await query(foreign)).stripePaymentMethodId, row.gateway_payment_method_id);
  assert.deepEqual(await query(target), linked);
});

test("Stripe imports and recovery exclude merchant-billed contracts", async t => {
  const fixture = await testDatabase("tokenmit");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId, sam } = await shop(db);
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: "store", live: false });
  const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "counter" });
  await db.insert(contracts).values({
    orgId, id: randomUUIDv7(), legacyId: 1n, customerId: sam, status: "active", currency: "CAD",
    billingEngine: "archway_mit", paymentProvider: "braintree", providerAccountId: account.id, merchantAccountId: merchant.id,
    providerCustomerId: "shopper", providerPaymentMethodId: "vaulted",
    billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [],
  });
  const result = await importVaultedPaymentTokens(db, orgId, csv({ contract_id: "1" }), { ...apply, linkContracts: true });
  assert.equal(result.contractConflicts, 1);
  assert.equal(result.contractsLinked, 0);
  assert.deepEqual(await findCustomersNeedingPaymentMethodUpdate(db, orgId), []);
});

test("fallback groups missing and revoked methods per tenant and automatic linking only fills active/paused blanks", async t => {
  const fixture = await testDatabase("tokenaudit");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId, sam, contract } = await shop(db);
  const other = await shop(db);
  await other.contract(1n);
  await importVaultedPaymentTokens(db, other.orgId, csv({ gateway_payment_method_id: "pm_Missing" }), apply);
  const active = await contract(1n);
  const paused = await contract(2n, "paused");
  const missing = await contract(3n, "active", "pm_Missing");
  const revoked = await contract(4n, "paused", "pm_Gone");
  const cancelled = await contract(5n, "cancelled");
  await importVaultedPaymentTokens(db, orgId, csv({ gateway_payment_method_id: "pm_Gone", contract_id: active }), apply);
  await db.update(cards).set({ revokedAt: new Date(), revokedReason: "MANUALLY_REVOKED" }).where(eq(cards.orgId, orgId));
  const audit = () => findCustomersNeedingPaymentMethodUpdate(db, orgId);
  const expected = (...ids: string[]) => [{ customerId: sam, firstName: "Sam", email, contractIds: ids.sort() }];
  assert.deepEqual(await audit(), expected(active, paused, missing, revoked));
  await assert.rejects(importVaultedPaymentTokens(db, orgId, csv({}, { gateway_payment_method_id: "pm_Two2", contract_id: active }),
    { ...apply, linkContracts: true, linkUnlinkedContracts: true }), /Automatic linking/);
  assert.deepEqual(await audit(), expected(active, paused, missing, revoked));
  const linked = await importVaultedPaymentTokens(db, orgId, csv({}), { ...apply, linkContracts: true, linkUnlinkedContracts: true });
  assert.equal(linked.contractsLinked, 2);
  assert.deepEqual(await audit(), expected(missing, revoked));
  const [closed] = await db.select().from(contracts).where(eq(contracts.id, cancelled));
  assert.equal(closed.stripePaymentMethodId, null);
});

test("CLI previews by default, refuses symlinks and publishes a private no-clobber fallback report", async t => {
  const fixture = await testDatabase("tokencli");
  // The child process does not inherit the test runner's role-routing hooks.
  let databaseUrl = fixture.url;
  if (process.env.TEST_APP_ROLE === "restricted") {
    const { roleDb } = await makeAppRole(t, fixture, { grantAll: true });
    const restricted = roleDb.pool.options.connectionString;
    assert.ok(restricted);
    databaseUrl = restricted;
  } else {
    t.after(() => fixture.drop());
  }
  const { db } = fixture;
  const { orgId, contract } = await shop(db);
  await contract(1n);
  const dir = mkdtempSync(join(tmpdir(), "token-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "input.csv"), alias = join(dir, "alias.csv"), out = join(dir, "audit.json");
  writeFileSync(file, csv({ contract_id: "1" }), { mode: 0o600 });
  symlinkSync(file, alias);
  const cli = fileURLToPath(new URL("../../scripts/import-payment-tokens.ts", import.meta.url));
  const invoke = (path: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "--org", orgId, "--csv", path, "--link-contracts", ...args],
      { encoding: "utf8", env: { ...process.env, DATABASE_URL: databaseUrl } });
    const logs = result.stdout + result.stderr;
    assert.ok(!logs.includes(databaseUrl) && !logs.includes(email) && !logs.includes(row.gateway_payment_method_id));
    return result;
  };
  const run = (path: string, ...args: string[]) => invoke(path, "--as-of", asOf.toISOString(), ...args);
  assert.equal(invoke(file, "--apply").status, 1);
  for (const timestamp of ["bad", "2025-02-30T00:00:00Z", "2999-01-01T00:00:00Z"]) {
    assert.equal(invoke(file, "--apply", "--as-of", timestamp).status, 1);
  }
  assert.equal(run(alias, "--apply").status, 1);
  assert.equal(run(file, "--dry-run", "--apply").status, 1);
  const preview = run(file, "--fallback-out", out, "--portal-url", "https://shop.test/update");
  assert.equal(preview.status, 0);
  assert.equal(JSON.parse(preview.stdout).dryRun, true);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const report = readFileSync(out, "utf8");
  assert.equal(JSON.parse(report).customers[0].emailSpec.to, email);
  assert.equal(run(file, "--apply", "--fallback-out", out).status, 1);
  assert.equal(readFileSync(out, "utf8"), report);
  assert.deepEqual(await db.select().from(cards), []);
  assert.equal(invoke(file, "--apply", "--as-of", String(asOf.getTime() / 1000)).status, 0);
  const [saved] = await db.select().from(cards);
  assert.deepEqual(saved.createdAt, asOf);
  assert.deepEqual(saved.updatedAt, asOf);
  assert.deepEqual(await findCustomersNeedingPaymentMethodUpdate(db, orgId), []);
});
