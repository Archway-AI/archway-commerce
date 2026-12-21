import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { disputes, govRequests, outbox, paymentAccounts, providerOperations } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { insertOrder } from "../money/ledger-test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { FakePayPal } from "../payments/fake-paypal.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { createPayPalGateway } from "../payments/paypal-adapter.ts";
import { syncGatewayBatches } from "../payments/gateway-finance.ts";
import { FakeAdyen } from "../payments/fake-adyen.ts";
import { adyenGateway } from "../payments/adyen-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";

const pdf = Buffer.from("%PDF-1.7\nprivate attachment marker");
const attachment = { filename: "order.pdf", mimeType: "application/pdf", bytes: pdf.toString("base64"), field: "receipt" };
const body = {
  shippingCarrier: " UPS ", shippingTrackingNumber: "UPS-secret-tracking", shippingDate: "2026-01-19", shippingDateConfirmed: true,
  customerCommunication: "Private buyer correspondence", uncategorizedText: "Private merchant narrative", attachments: [attachment],
};
const remote = "dp_evidence";

async function setup(t: TestContext, mode: "byok" | "connect_standard" = "byok", retired = false) {
  const database = await testDatabase("dispute_evidence");
  t.after(() => database.drop());
  const { db, pool } = database;
  const logs: string[] = [];
  t.after(setLogSink(line => logs.push(line)));
  const { orgId } = await seedShop(db);
  const { orderId } = await insertOrder(pool, { orgId, lines: [] });
  const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
  const [account] = await db.insert(paymentAccounts).values({
    orgId, id: randomUUIDv7(), paymentProvider: "stripe", merchantRef: "acct_Original", authMode: mode, live: false, accepting: true,
  }).returning();
  const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: account.merchantRef });
  if (retired) await db.update(paymentAccounts).set({ accepting: false, retiredAt: new Date() }).where(eq(paymentAccounts.id, account.id));
  const [dispute] = await db.insert(disputes).values({
    id: randomUUIDv7(), orgId, orderId, paymentProvider: "stripe", providerAccountId: account.id, merchantAccountId: merchant.id,
    stripeDisputeId: remote, providerDisputeId: remote, amountMinor: 500n, currency: "EUR", reason: "fraudulent",
    kind: "chargeback", status: "needs_response", openedAt: new Date(), evidenceDueBy: new Date(Date.now() + 86_400_000),
  }).returning();
  const calls: string[] = [];
  const provider = {
    submitted: false, draft: false, refuse: false, duplicate: false, carrier: "UPS",
    keys: new Array<string>(),
    timeout: "none" as "none" | "before" | "after",
    onUpload: async () => {},
  };
  const receipt = () => ({
    id: remote, livemode: false, status: provider.submitted ? "under_review" as const : "needs_response" as const,
    evidence_details: { has_evidence: provider.submitted || provider.draft, submission_count: provider.submitted ? 1 : 0,
      submission_method: provider.submitted ? "manual" as const : "not_submitted" as const, enhanced_eligibility: {}, due_by: null, past_due: false },
  });
  const operationKey = `evidence:${dispute.id}`;
  const stripe = Object.assign(new FakeStripe(), {
    async uploadEvidence(file, key, options) {
      calls.push("upload");
      assert.equal(options.retries, 0);
      provider.keys.push(key);
      assert.deepEqual(file, { ...attachment, bytes: pdf });
      assert.equal(provider.submitted, false);
      await provider.onUpload();
      return { id: "file_receipt" };
    },
    async updateDispute(id, evidence, key, options) {
      calls.push("update");
      assert.equal(options.retries, 0);
      assert.equal(id, remote);
      provider.keys.push(key);
      assert.equal(provider.submitted, false);
      assert.deepEqual(evidence, {
        shipping_carrier: provider.carrier, shipping_tracking_number: body.shippingTrackingNumber, shipping_date: body.shippingDate,
        uncategorized_text: body.customerCommunication + "\n\n" + body.uncategorizedText, receipt: "file_receipt",
        ...(provider.duplicate ? { shipping_documentation: "file_receipt" } : {}),
      });
      if (provider.refuse) throw Object.assign(new Error(), { type: "StripeInvalidRequestError" });
      if (provider.timeout !== "before") provider.submitted = true;
      if (provider.timeout !== "none") throw Object.assign(new Error(body.customerCommunication), { type: "StripeConnectionError" });
      return receipt();
    },
    async retrieveDispute(id, options) {
      calls.push("retrieve");
      assert.equal(options.retries, 0);
      assert.equal(id, remote);
      return receipt();
    },
  } satisfies Pick<StripePort, "uploadEvidence" | "updateDispute" | "retrieveDispute">);
  const admin = adminRoutes(db, { evidenceCheckout: mode === "byok" ? { stripe } : {
    registry: (org, binding) => {
      assert.equal(org, orgId);
      assert.deepEqual(binding?.route, { orgId, paymentProvider: "stripe", accountId: account.id, merchantAccountId: merchant.id, live: false });
      return new Map([[merchant.id, new StripeGatewayAdapter(binding.route, stripe)]]);
    },
  } });
  const root = `/admin/v1/orgs/${orgId}`;
  const path = `${root}/finance/disputes/`;
  const post = (key: string = randomUUIDv7(), data: object = body, ref = remote, actor = owner.key) => admin.request(
    `${path}${encodeURIComponent(ref)}/evidence`, {
      method: "POST", headers: { authorization: "Bearer " + actor, "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(data),
    });
  const read = async () => (await (await admin.request(path + remote, { headers: { authorization: "Bearer " + owner.key } })).json()).dispute;
  async function confirmed(attempt = 1) {
    const [row] = await db.select().from(disputes).where(eq(disputes.id, dispute.id));
    assert.ok(row.evidenceSentOn);
    assert.equal(row.evidenceSubmissionCount, 1);
    const view = await read();
    assert.equal(view.evidenceSentOn, row.evidenceSentOn.toISOString());
    assert.equal(view.evidenceSubmissionCount, 1);
    assert.equal(view.canSubmitEvidence, false);
    const operations = await db.select().from(providerOperations);
    assert.deepEqual(operations.map(op => [op.operationKey, op.state, op.remoteId]).sort(), [
      [operationKey, "confirmed", remote],
      ...Array.from({ length: attempt }, (_, i) => [`evidence_file:${dispute.id}:a${i + 1}:0`, "confirmed", "file_receipt"]),
    ]);
    const events = await db.select().from(outbox).where(eq(outbox.topic, "disputes/update"));
    assert.equal(events.length, 1);
    const requests = await db.select().from(govRequests);
    assert.equal(requests.filter(r => r.status === "executed").length, 1);
    const persisted = JSON.stringify({ requests, operations, logs, events }, (_, v) => typeof v === "bigint" ? String(v) : v);
    for (const raw of [body.customerCommunication, body.uncategorizedText, body.shippingTrackingNumber, attachment.bytes,
      "private attachment marker", JSON.stringify([...pdf])]) assert.equal(persisted.includes(raw), false);
  }
  return { db, orgId, admin, root, dispute, provider, post, read, calls, confirmed, owner };
}

for (const mode of ["byok", "connect_standard"] as const) {
  for (const retired of [false, true]) {
    test(`V-W4-DSP2 ${retired ? "retired" : "active"} ${mode} confirms one final submission and replays its receipt`, async t => {
      const { dispute, post, read, calls, confirmed } = await setup(t, mode, retired);
      assert.equal((await read()).canSubmitEvidence, true);
      const key = randomUUIDv7();
      const ref = gid("ShopifyPaymentsDispute", dispute.legacyId);
      const first = await post(key, body, ref);
      const result = await first.json();
      assert.equal(first.status, 200, JSON.stringify(result));
      assert.ok(result.evidenceSentOn);
      assert.equal(result.evidenceSubmissionCount, 1);
      const replay = await post(key, body, ref);
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), result);
      assert.equal((await post()).status, 409);
      assert.deepEqual(calls, ["upload", "update"]);
      await confirmed();
    });
  }
}

for (const timeout of ["before", "after"] as const) {
  test(`V-W4-DSP2 reconciles a timeout ${timeout} the write and reuses the stored file`, async t => {
    const { db, dispute, post, calls, confirmed, provider } = await setup(t);
    const key = randomUUIDv7();
    provider.timeout = timeout;
    assert.equal((await post(key)).status, 503);
    assert.equal((await post(key, { ...body, shippingCarrier: "FedEx" })).status, 409);
    if (timeout === "after") await db.update(disputes).set({ status: "under_review" }).where(eq(disputes.id, dispute.id));
    provider.timeout = "none";
    const retry = await post(key);
    assert.equal(retry.status, 200, await retry.text());
    assert.deepEqual(calls, ["upload", "update", "retrieve", ...(timeout === "before" ? ["update"] : [])]);
    const update = `evidence:${dispute.id}:a1`;
    assert.deepEqual(provider.keys, [`evidence_file:${dispute.id}:a1:0`, update, ...(timeout === "before" ? [update] : [])]);
    await confirmed();
  });
}

test("V-W4-DSP2 recovers an expired sent lease without changing the Stripe attempt", async t => {
  const { db, dispute, post, calls, provider, confirmed } = await setup(t);
  const key = randomUUIDv7();
  provider.timeout = "before";
  assert.equal((await post(key)).status, 503);
  await db.update(providerOperations).set({ state: "sent", leaseUntil: new Date(0) })
    .where(eq(providerOperations.operation, "evidence"));
  provider.timeout = "none";
  assert.equal((await post(undefined, { ...body, shippingCarrier: "FedEx" })).status, 409);
  assert.equal((await post(key)).status, 200);
  const update = `evidence:${dispute.id}:a1`;
  assert.deepEqual(provider.keys, [`evidence_file:${dispute.id}:a1:0`, update, update]);
  assert.deepEqual(calls, ["upload", "update", "retrieve", "update"]);
  await confirmed();
});

test("V-W4-DSP2 uploads identical evidence bytes once across fields", async t => {
  const { post, calls, provider, confirmed } = await setup(t);
  provider.duplicate = true;
  const attachments = [attachment, { ...attachment, field: "shipping_documentation", filename: "shipping.pdf" }];
  assert.equal((await post(undefined, { ...body, attachments })).status, 200);
  assert.deepEqual(calls, ["upload", "update"]);
  await confirmed();
});

test("V-W4-DSP2 rejects oversized Stripe text fields before reservation", async t => {
  const { post, calls, db } = await setup(t);
  assert.equal((await post(undefined, { productDescription: "x".repeat(20_001) })).status, 400);
  assert.equal((await post(undefined, { customerCommunication: "x".repeat(19_999), uncategorizedText: "y" })).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(await db.select().from(providerOperations), []);
});

for (const carrier of ["FedEx", "UPS"]) {
  test(`V-W4-DSP2 retries refused UPS evidence with ${carrier} on a fresh Stripe attempt`, async t => {
    const { post, calls, db, dispute, provider, confirmed } = await setup(t);
    provider.refuse = true;
    assert.equal((await post()).status, 409);
    const reservation = async () => (await db.select().from(providerOperations).where(eq(providerOperations.operation, "evidence")))[0];
    const first = await reservation();
    assert.equal(first.state, "refused");
    provider.refuse = false;
    provider.carrier = carrier;
    const retry = await post(undefined, { ...body, shippingCarrier: carrier });
    assert.equal(retry.status, 200, await retry.text());
    const second = await reservation();
    assert.equal(second.attemptFence, 2);
    assert.equal(second.requestDigest === first.requestDigest, carrier === "UPS");
    assert.deepEqual(calls, ["upload", "update", "upload", "update"]);
    assert.deepEqual(provider.keys, [1, 2].flatMap(i => [`evidence_file:${dispute.id}:a${i}:0`, `evidence:${dispute.id}:a${i}`]));
    await confirmed(2);
  });
}

test("V-W4-DSP2 directs the owner to finish a saved Stripe Dashboard draft", async t => {
  const { post, calls, db, provider } = await setup(t);
  const key = randomUUIDv7();
  provider.timeout = "before";
  assert.equal((await post(key)).status, 503);
  provider.timeout = "none";
  provider.draft = true;
  const retry = await post(key);
  assert.equal(retry.status, 409);
  assert.match(await retry.text(), /draft.*Stripe Dashboard/i);
  assert.deepEqual(calls, ["upload", "update", "retrieve"]);
  const [op] = await db.select().from(providerOperations).where(eq(providerOperations.operation, "evidence"));
  assert.equal(op.state, "refused");
});

test("V-W4-DSP2 denies finance staff before creating an approval request", async t => {
  const { db, orgId, owner, admin, root, post, calls } = await setup(t);
  const staff = await createKey(db, { orgId, kind: "person", role: "staff", display: "Staff" });
  const grant = await admin.request(`${root}/keys/${staff.id}/scopes`, {
    method: "POST", headers: { authorization: "Bearer " + owner.key, "content-type": "application/json" }, body: JSON.stringify({ scope: "finance" }),
  });
  assert.equal(grant.status, 200);
  const before = await db.select().from(govRequests);
  const response = await post(undefined, body, remote, staff.key);
  assert.equal(response.status, 403);
  assert.match(await response.text(), /Submitting dispute evidence requires a shop owner key/);
  assert.deepEqual(await db.select().from(govRequests), before);
  assert.deepEqual(calls, []);
  const detail = await admin.request(`${root}/finance/disputes/${remote}`, { headers: { authorization: "Bearer " + staff.key } });
  assert.equal((await detail.json()).dispute.canSubmitEvidence, false);
});

test("V-W4-DSP2 reserves a dispute across idempotency keys before upload", async t => {
  const { post, calls, confirmed, provider } = await setup(t);
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  provider.onUpload = () => { entered.resolve(); return release.promise; };
  const first = post();
  await Promise.race([entered.promise, Promise.resolve(first).then(() => assert.fail("Upload never started"))]);
  try {
    assert.equal((await post()).status, 409);
    assert.deepEqual(calls, ["upload"]);
  } finally {
    release.resolve();
  }
  assert.equal((await first).status, 200);
  await confirmed();
});

test("V-W4-DSP2 rejects unconfirmed dates, spoofed files and oversized uploads before reserving a dispute", async t => {
  const { post, calls, db } = await setup(t);
  assert.equal((await post(undefined, { ...body, shippingDateConfirmed: false })).status, 400);
  const file = (size: number, field: string) => {
    const bytes = Buffer.alloc(size);
    pdf.copy(bytes);
    return { ...attachment, field, bytes: bytes.toString("base64") };
  };
  const mib = 1024 * 1024;
  for (const attachments of [
    [{ ...attachment, mimeType: "text/plain" }],
    [{ ...attachment, mimeType: "image/jpeg" }],
    [{ ...attachment, mimeType: "image/png" }],
    [{ ...attachment, bytes: Buffer.from("not a PDF").toString("base64") }],
    ["receipt", "shipping_documentation", "customer_communication", "refund_policy", "customer_signature", "uncategorized_file"]
      .map(field => ({ ...attachment, field })),
    [file(4 * mib + 1, "receipt")],
    [file(4 * mib, "receipt"), file(mib / 2 + 1, "shipping_documentation")],
  ]) {
    assert.equal((await post(undefined, { ...body, attachments })).status, 400);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await db.select().from(providerOperations), []);
});

test("V-W4-DSP2 requires personal finance access, an idempotency key and an eligible dispute", async t => {
  const { db, orgId, owner, admin, root, post, calls, dispute, read } = await setup(t);
  const staff = await createKey(db, { orgId, kind: "person", role: "staff", display: "Staff" });
  const agent = await createKey(db, { orgId, kind: "agent", onBehalfOf: staff.id, display: "Ledger" });
  const grant = await admin.request(`${root}/keys/${agent.id}/scopes`, {
    method: "POST", headers: { authorization: "Bearer " + owner.key, "content-type": "application/json" }, body: JSON.stringify({ scope: "finance" }),
  });
  assert.equal(grant.status, 200);
  for (const actor of [staff, agent]) assert.equal((await post(undefined, body, remote, actor.key)).status, 403);
  assert.equal((await post("")).status, 400);
  assert.equal((await post(undefined, body, "dp_missing")).status, 404);
  for (const update of [{ evidenceDueBy: new Date(0) }, { evidenceDueBy: null, status: "under_review" }]) {
    await db.update(disputes).set(update).where(eq(disputes.id, dispute.id));
    assert.equal((await read()).canSubmitEvidence, false);
    assert.equal((await post()).status, 409);
  }
  assert.deepEqual(calls, []);
});

test("V-W4-DSP2 denies a disconnected route even with an eligible dispute", async t => {
  const { db, owner, root, calls } = await setup(t);
  const app = adminRoutes(db, { evidenceCheckout: { registry: () => new Map() } });
  const path = root + "/finance/disputes/" + remote;
  const headers = { authorization: "Bearer " + owner.key, "content-type": "application/json", "idempotency-key": randomUUIDv7() };
  const detail = await app.request(path, { headers });
  assert.equal((await detail.json()).dispute.canSubmitEvidence, false);
  const denied = await app.request(path + "/evidence", { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal(denied.status, 409);
  assert.deepEqual(calls, []);
  assert.deepEqual(await db.select().from(providerOperations), []);
});

test("V-W4-DSP2 rejects ambiguous references and unsupported providers without dispatch", async t => {
  const { db, orgId, post, calls, dispute } = await setup(t);
  for (const paymentProvider of ["adyen", "braintree", "nmi", "authorizenet"] as const) {
    const account = await registerPaymentAccount(db, orgId, { paymentProvider, merchantRef: paymentProvider, live: false });
    const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "default" });
    const providerDisputeId = paymentProvider === "adyen" ? dispute.legacyId.toString() : paymentProvider + "-dispute";
    const [row] = await db.insert(disputes).values({
      orgId, orderId: dispute.orderId, id: randomUUIDv7(), providerDisputeId, paymentProvider,
      providerAccountId: account.id, merchantAccountId: merchant.id, status: "open", openedAt: new Date(),
      amountMinor: 500n, currency: "EUR", kind: "chargeback", reason: "fraudulent",
    }).returning();
    const response = await post(undefined, body, gid("ShopifyPaymentsDispute", row.legacyId));
    assert.equal(response.status, 409);
    assert.match(await response.text(), /unsupported/i);
  }
  const ambiguous = await post(undefined, body, dispute.legacyId.toString());
  assert.equal(ambiguous.status, 409);
  assert.match(await ambiguous.text(), /ambiguous/i);
  assert.deepEqual(calls, []);
});

for (const paymentProvider of ["braintree", "adyen"] as const) {
  async function merchantRoute(t: TestContext) {
    const { db, orgId, root, owner, dispute } = await setup(t);
    const fake = paymentProvider === "adyen" ? await new FakeAdyen().start() : new FakeBraintree("merchant", "EUR");
    if (fake instanceof FakeAdyen) t.after(() => fake.stop());
    const externalRef = fake instanceof FakeAdyen ? fake.merchantAccount : "merchant";
    const account = await registerPaymentAccount(db, orgId, { paymentProvider, merchantRef: "company", live: false, accepting: true });
    const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef, currency: "EUR" });
    const route = { orgId, paymentProvider, accountId: account.id, merchantAccountId: merchant.id, live: false };
    const gateway = fake instanceof FakeAdyen
      ? adyenGateway(db, route, { environment: "test", merchantAccount: externalRef, apiKey: fake.apiKey }, { testEndpoint: fake.endpoint })
      : braintreeGateway(db, route, { environment: "sandbox", merchantId: "company", merchantAccountId: externalRef,
          privateKey: "fake_private", publicKey: "fake_public" }, { gateway: fake });
    const app = adminRoutes(db, { evidenceCheckout: paymentProvider === "adyen" ? { adyenGateway: () => gateway }
      : { registry: () => new Map([[merchant.id, gateway]]) } });
    const providerDisputeId = "8826123456789012";
    fake.seedDispute(providerDisputeId);
    const [row] = await db.insert(disputes).values({
      orgId, orderId: dispute.orderId, id: randomUUIDv7(), providerDisputeId, paymentProvider,
      providerAccountId: account.id, merchantAccountId: merchant.id, status: "open", openedAt: new Date(),
      amountMinor: 500n, currency: "EUR", kind: "chargeback", reason: "fraudulent",
    }).returning();
    const path = root + "/finance/disputes/" + encodeURIComponent(gid("ShopifyPaymentsDispute", row.legacyId));
    const headers = { authorization: "Bearer " + owner.key, "content-type": "application/json", "idempotency-key": randomUUIDv7() };
    const read = async () => (await (await app.request(path, { headers })).json()).dispute;
    assert.equal((await read()).canSubmitEvidence, true);
    const post = (key = headers["idempotency-key"]) => app.request(path + "/evidence", {
      method: "POST", headers: { ...headers, "idempotency-key": key }, body: JSON.stringify(body),
    });
    return { db, merchant, fake, providerDisputeId, read, post };
  }

  test(`${paymentProvider} leaves externally defended disputes and merchant drafts unsubmitted locally`, async t => {
    const { fake, providerDisputeId, read, post } = await merchantRoute(t);
    if (fake instanceof FakeAdyen) fake.seedDispute(providerDisputeId, "defended");
    else fake.seedDispute(providerDisputeId, "won");
    assert.equal((await post()).status, 409);
    assert.equal((await read()).evidenceSentOn, null);

    fake.seedDispute(providerDisputeId);
    if (fake instanceof FakeAdyen) fake.disputes.get(providerDisputeId)!.documents.set(attachment.bytes, "TIDorInvoice");
    else fake.disputes.get(providerDisputeId)!.evidence.push({ comment: "merchant draft" });
    const response = await post(randomUUIDv7());
    assert.equal(response.status, 409);
    assert.match(await response.text(), fake instanceof FakeAdyen ? /draft.*Adyen Customer Area/ : /draft.*Braintree Control Panel/);
    assert.equal((await read()).evidenceSentOn, null);
  });

  test(`an owner submits ${paymentProvider} evidence through the original merchant route exactly once`, async t => {
    const { db, merchant, read, post } = await merchantRoute(t);
    for (const res of [await post(), await post()]) assert.equal(res.status, 200, await res.text());
    assert.equal((await read()).canSubmitEvidence, false);
    const ops = await db.select().from(providerOperations);
    assert.ok(ops.some(op => op.operation === "evidence_file"));
    assert.ok(ops.every(op => op.paymentProvider === paymentProvider && op.state === "confirmed" && op.merchantAccountId === merchant.id));
    assert.equal((await db.select().from(outbox).where(eq(outbox.topic, "disputes/update"))).length, 1);
  });
}

test("PayPal evidence and Transaction Search retain the original seller after disconnect", async t => {
  const { db, orgId, owner, root, dispute } = await setup(t);
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "paypal", merchantRef: "SELLER", live: false });
  const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "SELLER" });
  const fake = new FakePayPal(Date.now);
  const client = new PayPalClient({ clientId: "platform", clientSecret: "test-only", fetch: fake.fetch });
  const gateway = createPayPalGateway({ orgId, paymentProvider: "paypal", accountId: account.id, merchantAccountId: merchant.id, live: false }, client);
  await db.update(paymentAccounts).set({ accepting: false, lastDisconnectedAt: new Date() }).where(eq(paymentAccounts.id, account.id));
  const app = adminRoutes(db, { evidenceCheckout: { registry: () => new Map([[merchant.id, gateway]]) } });
  const providerDisputeId = "PP-R-12345";
  fake.addDispute(providerDisputeId);
  await db.insert(disputes).values({
    orgId, orderId: dispute.orderId, id: randomUUIDv7(), providerDisputeId, paymentProvider: "paypal",
    providerAccountId: account.id, merchantAccountId: merchant.id, status: "open", openedAt: new Date(),
    amountMinor: 500n, currency: "EUR", kind: "chargeback", reason: "fraudulent",
  });
  const path = root + "/finance/disputes/" + providerDisputeId;
  const headers = { authorization: "Bearer " + owner.key, "content-type": "application/json", "idempotency-key": randomUUIDv7() };
  assert.equal((await (await app.request(path, { headers })).json()).dispute.canSubmitEvidence, true);
  fake.disputes.get(providerDisputeId)!.status = "UNDER_REVIEW";
  const refused = await app.request(path + "/evidence", { method: "POST", headers: { ...headers, "idempotency-key": randomUUIDv7() }, body: JSON.stringify(body) });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /PayPal Resolution Center/);
  fake.addDispute(providerDisputeId);
  for (let i = 0; i < 2; i++) {
    const response = await app.request(path + "/evidence", { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  }
  assert.equal((await (await app.request(path, { headers })).json()).dispute.evidenceSubmissionCount, 1);
  fake.transactions.push({ transaction_id: "CAP", transaction_status: "S", transaction_event_code: "T0006",
    transaction_amount: { currency_code: "EUR", value: "5.00" }, fee_amount: { currency_code: "EUR", value: "-0.25" },
    transaction_initiation_date: new Date().toISOString(), transaction_updated_date: new Date().toISOString() });
  fake.addPayout("PO", { currency_code: "EUR", value: "-1.00" });
  await syncGatewayBatches(db, gateway);
  const read = await app.request(root + "/finance/transactions?provider=paypal", { headers });
  assert.equal(read.status, 200);
  const { transactions, balances } = await read.json();
  assert.equal(transactions.length, 2);
  const capture = transactions.find((row: { id: string }) => row.id === "CAP");
  assert.equal(capture.gross.amount, "5.0");
  assert.equal(capture.fee.amount, "-0.25");
  assert.equal(capture.net.amount, "4.75");
  assert.equal(balances[0].available[0].amountMinor, "375");
});
