// CORE-SUB-1 phase 1b: a subscriber's saved card, fed by Stripe's payment_method events through the real webhook route, read through the real Admin
// GraphQL route (Customer.paymentMethods, CustomerPaymentMethod, CustomerCreditCard, Customer.subscriptionContracts), and announced as Shopify's
// customer_payment_methods/create, /update and /revoke webhooks. The contract is made by the real checkout (FakeStripe). Expected values are written
// out by hand from the Stripe objects below: a Visa ending 4242 that expires 8/2031, held by Mia Chen, attached to Stripe customer cus_test_1.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { customerPaymentMethods, customers, outbox, providerEvents, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { webhookProbe } from "../events/shopify/contract-support.ts";
import { assertMatchesSample } from "../events/shopify/contract-support.ts";
import type { Delivered } from "../events/shopify/contract-support.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { setLogSink } from "../ops/log.ts";
import { keepFailedEvent } from "../webhooks/stripe.ts";
import { ADMIN_TOKEN, IDS, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world, GROUP_BODY } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };
const TOPICS = ["customer_payment_methods/create", "customer_payment_methods/update", "customer_payment_methods/revoke"];
const ATTACHED_AT = 1_900_000_000; // 2030-03-17T17:46:40Z
const FULL_NUMBER = "4242424242424242";
const FINGERPRINT = "fpXsecretFingerprint";

/** A card payment method as Stripe sends it in a payment_method.* event: it carries a fingerprint and the card's checks, which Archway must not keep or send. */
const card = (over: { customer?: string | null; exp_month?: number; exp_year?: number; id?: string } = {}) => ({
  id: over.id ?? "pm_card_mia", object: "payment_method", type: "card", created: ATTACHED_AT, livemode: false, metadata: {},
  customer: over.customer === undefined ? IDS.customer : over.customer,
  billing_details: { name: "Mia Chen", email: "mia@example.com", phone: null, address: { line1: "1 Main St", city: "Toronto", postal_code: "M5V 1A1", country: "CA", line2: null, state: "ON" } },
  card: {
    brand: "visa", last4: "4242", exp_month: over.exp_month ?? 8, exp_year: over.exp_year ?? 2031, fingerprint: FINGERPRINT, funding: "credit", country: "US",
    checks: { cvc_check: "pass", address_line1_check: null, address_postal_code_check: null }, wallet: null, networks: { available: ["visa"], preferred: null },
  },
});
const at = (event: ReturnType<typeof stripeEvent>, created: number) => ({ ...event, created }) as ReturnType<typeof stripeEvent>;

describe("Admin GraphQL and webhooks: a customer's saved card from Stripe's payment_method events", () => {
  let w: World;
  let restoreLog: () => void;
  let probe: ReturnType<typeof webhookProbe>;
  let customerGid: string;
  let customerLegacyId: number;
  let contractGid: string;
  let checkoutId: string;
  const admin = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const methodRows = () => w.t.db.select().from(customerPaymentMethods).where(eq(customerPaymentMethods.orgId, w.shop.orgId));
  const queued = async () => (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.createdAt), asc(outbox.id)))
    .filter((r) => r.topic.startsWith("customer_payment_methods/")).map((r) => r.topic);
  /** Every row a read could touch, to prove the reads change none. */
  const snapshot = async () => JSON.stringify(await Promise.all([
    methodRows(),
    w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)),
    w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.id)),
  ]), (_k, v) => typeof v === "bigint" ? v.toString() : v);
  const CARD_QUERY = `query($id: ID!, $revoked: Boolean) { customer(id: $id) {
    id
    subscriptionContracts(first: 5) { nodes { id } }
    paymentMethods(first: 5, showRevoked: $revoked) { nodes {
      id createdAt revokedAt revokedReason customer { id }
      subscriptionContracts(first: 5) { nodes { id } }
      instrument { __typename ... on CustomerCreditCard {
        brand lastDigits expiryMonth expiryYear name maskedNumber expiresSoon isRevocable firstDigits source virtualLastDigits
      } }
    } }
  } }`;
  /** No delivery may carry the card's number, its fingerprint, Stripe's id for it or any Stripe secret. */
  const assertNoCardSecrets = (deliveries: Delivered[]) => {
    for (const d of deliveries) {
      for (const needle of [FULL_NUMBER, FINGERPRINT, "pm_card_mia", "cus_test_1", "sk_", "whsec_", "1 Main St"]) assert.ok(!d.raw.includes(needle), `${d.topic} carries ${needle}`);
    }
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqlpm", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "mia@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "mia@example.com" }))).status, 200);
    // Stripe Checkout makes the subscription with the card the shopper paid with as its default_payment_method.
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId, { default_payment_method: "pm_card_mia" }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    assert.equal(contract.stripeCustomerId, IDS.customer);
    contractGid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
    const [customer] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, contract.customerId)));
    customerLegacyId = Number(customer.legacyId);
    customerGid = `gid://shopify/Customer/${customer.legacyId}`;
    // The shop-wide subscriptions an operator would make, written as rows (this app is made without the events route's key). One more for the create
    // topic is made by a key without the right to read personal data: it must not get the cardholder's name.
    const subscribe = (topic: string, url: string, personal: boolean) => w.t.pool.query(
      "insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, personal_data) values ($1, gen_random_uuid(), (select coalesce(max(legacy_id), 0) + 1 from base.cm__webhook_subscriptions where org_id = $1), $2, $3, $4)",
      [w.shop.orgId, topic, url, personal]);
    for (const topic of TOPICS) await subscribe(topic, `https://probe.example.com/${topic.replace("/", "-")}`, true);
    await subscribe("customer_payment_methods/create", "https://probe.example.com/no-pii", false);
    probe = webhookProbe({ db: w.t.db } as never, config);
    await probe.collect(); // the contract's own topics, not this test's
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("payment_method.attached saves the card summary, queues customer_payment_methods/create, and Customer.paymentMethods shows it", async () => {
    const attached = at(stripeEvent("payment_method.attached", card(), "evt_pm_attached"), ATTACHED_AT);
    assert.equal((await deliver(w.app, w.shop.orgId, attached)).status, 200);
    const [row] = await methodRows();
    assert.ok(row, "the card was saved");
    assert.deepEqual(await queued(), ["customer_payment_methods/create"]);
    const methodGid = `gid://shopify/CustomerPaymentMethod/${row.id}`;

    const deliveries = await probe.collect();
    assertNoCardSecrets(deliveries);
    const created = deliveries.filter((d) => d.topic === "customer_payment_methods/create");
    assert.equal(created.length, 2);
    const full = created.find((d) => d.url.endsWith("customer_payment_methods-create"))!;
    assertMatchesSample("customer_payment_methods/create", full.body);
    assert.deepEqual(full.body, {
      admin_graphql_api_id: methodGid, token: row.id, customer_id: customerLegacyId, admin_graphql_api_customer_id: customerGid, instrument_type: "CustomerCreditCard",
      payment_instrument: { last_digits: "4242", month: 8, year: 2031, name: "Mia Chen", brand: "Visa" }, resource_type: "Subscriptions",
    });
    const redacted = created.find((d) => d.url.endsWith("no-pii"))!;
    assert.equal(redacted.body.payment_instrument.name, null, "a subscriber without personal data does not get the cardholder's name");
    assert.equal(redacted.body.payment_instrument.last_digits, "4242");

    const before = await snapshot();
    const data = await admin(CARD_QUERY, { id: customerGid });
    assert.equal(await snapshot(), before, "a read changes no row");
    assert.deepEqual(data.customer.subscriptionContracts.nodes, [{ id: contractGid }]);
    assert.deepEqual(data.customer.paymentMethods.nodes, [{
      id: methodGid, createdAt: "2030-03-17T17:46:40Z", revokedAt: null, revokedReason: null, customer: { id: customerGid },
      subscriptionContracts: { nodes: [{ id: contractGid }] },
      instrument: {
        __typename: "CustomerCreditCard", brand: "Visa", lastDigits: "4242", expiryMonth: 8, expiryYear: 2031, name: "Mia Chen", maskedNumber: "•••• •••• •••• 4242",
        expiresSoon: false, isRevocable: true, firstDigits: null, source: null, virtualLastDigits: null,
      },
    }]);
    const raw = JSON.stringify(await methodRows());
    assert.ok(!raw.includes(FINGERPRINT) && !raw.includes(FULL_NUMBER), "the stored row keeps no fingerprint or number");
  });

  test("a redelivered event, and the same card announced again under a new event id, change nothing and queue nothing", async () => {
    assert.equal((await methodRows()).length, 1, "the first event saved the card");
    const rows = JSON.stringify(await methodRows());
    const count = (await queued()).length;
    assert.equal(count, 1);
    const again = at(stripeEvent("payment_method.attached", card(), "evt_pm_attached"), ATTACHED_AT);
    assert.equal((await deliver(w.app, w.shop.orgId, again)).status, 200);
    const sameUnderNewId = at(stripeEvent("payment_method.updated", card(), "evt_pm_same"), ATTACHED_AT + 10);
    assert.equal((await deliver(w.app, w.shop.orgId, sameUnderNewId)).status, 200);
    assert.equal(JSON.stringify(await methodRows()), rows);
    assert.equal((await queued()).length, count);
    assert.deepEqual(await probe.collect(), []);
  });

  test("payment_method.updated with a new expiry queues customer_payment_methods/update and shows the new expiry", async () => {
    // A card that expires at the end of this month expires soon.
    const now = new Date();
    const month = now.getUTCMonth() + 1, year = now.getUTCFullYear();
    const updated = at(stripeEvent("payment_method.updated", card({ exp_month: month, exp_year: year }), "evt_pm_updated"), ATTACHED_AT + 100);
    assert.equal((await deliver(w.app, w.shop.orgId, updated)).status, 200);
    assert.deepEqual(await queued(), ["customer_payment_methods/create", "customer_payment_methods/update"]);
    const [row] = await methodRows();
    const deliveries = await probe.collect();
    assertNoCardSecrets(deliveries);
    assert.equal(deliveries.length, 1);
    assertMatchesSample("customer_payment_methods/update", deliveries[0].body);
    assert.deepEqual(deliveries[0].body.payment_instrument, { last_digits: "4242", month, year, name: "Mia Chen", brand: "Visa" });
    assert.equal(deliveries[0].body.admin_graphql_api_id, `gid://shopify/CustomerPaymentMethod/${row.id}`);

    const data = await admin(CARD_QUERY, { id: customerGid });
    const instrument = data.customer.paymentMethods.nodes[0].instrument;
    assert.deepEqual([instrument.expiryMonth, instrument.expiryYear, instrument.expiresSoon], [month, year, true]);

    // An older event that arrives late does not undo the newer expiry.
    const late = at(stripeEvent("payment_method.updated", card({ exp_month: 1, exp_year: 2029 }), "evt_pm_late"), ATTACHED_AT + 50);
    assert.equal((await deliver(w.app, w.shop.orgId, late)).status, 200);
    assert.equal((await queued()).length, 2);
    assert.deepEqual([(await methodRows())[0].expMonth, (await methodRows())[0].expYear], [month, year]);
  });

  // SubscriptionContract.customerPaymentMethod(showRevoked: Boolean = false), as Shopify's 2026-10 Admin API has it: the
  // card the contract is billed to (the contract customer's card on the contract's Stripe customer), null once it is revoked unless asked for.
  const CONTRACT_CARD = `query($id: ID!, $revoked: Boolean) { subscriptionContract(id: $id) {
    customerPaymentMethod(showRevoked: $revoked) { id revokedAt instrument { ... on CustomerCreditCard { lastDigits } } }
  } }`;
  test("SubscriptionContract.customerPaymentMethod is the card the contract is billed to", async () => {
    const [row] = await methodRows();
    const before = await snapshot();
    const data = await admin(CONTRACT_CARD, { id: contractGid });
    assert.equal(await snapshot(), before, "a read changes no row");
    assert.deepEqual(data.subscriptionContract.customerPaymentMethod, { id: `gid://shopify/CustomerPaymentMethod/${row.id}`, revokedAt: null, instrument: { lastDigits: "4242" } });
  });

  test("payment_method.detached revokes the card: hidden unless showRevoked, revoke webhook queued once", async () => {
    const detached = { ...at(stripeEvent("payment_method.detached", card({ customer: null }), "evt_pm_detached"), ATTACHED_AT + 200), data: { object: card({ customer: null }), previous_attributes: { customer: IDS.customer } } };
    assert.equal((await deliver(w.app, w.shop.orgId, detached as never)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, { ...detached, id: "evt_pm_detached_again", created: ATTACHED_AT + 210 } as never)).status, 200);
    assert.deepEqual(await queued(), ["customer_payment_methods/create", "customer_payment_methods/update", "customer_payment_methods/revoke"]);
    const [row] = await methodRows();
    const deliveries = await probe.collect();
    assertNoCardSecrets(deliveries);
    assert.equal(deliveries.length, 1);
    assertMatchesSample("customer_payment_methods/revoke", deliveries[0].body);
    assert.equal(deliveries[0].body.admin_graphql_api_id, `gid://shopify/CustomerPaymentMethod/${row.id}`);

    const before = await snapshot();
    const hidden = await admin(CARD_QUERY, { id: customerGid });
    const shown = await admin(CARD_QUERY, { id: customerGid, revoked: true });
    assert.equal(await snapshot(), before, "a read changes no row");
    assert.deepEqual(hidden.customer.paymentMethods.nodes, []);
    assert.equal(shown.customer.paymentMethods.nodes.length, 1);
    const [method] = shown.customer.paymentMethods.nodes;
    assert.deepEqual([method.revokedAt, method.revokedReason], ["2030-03-17T17:50:00Z", "MANUALLY_REVOKED"]);
    assert.equal((await admin(CONTRACT_CARD, { id: contractGid })).subscriptionContract.customerPaymentMethod, null, "a revoked card is not the contract's, by default");
    assert.deepEqual((await admin(CONTRACT_CARD, { id: contractGid, revoked: true })).subscriptionContract.customerPaymentMethod,
      { id: method.id, revokedAt: "2030-03-17T17:50:00Z", instrument: { lastDigits: "4242" } }, "showRevoked shows it");
  });

  test("a card of a Stripe customer with no contract in this shop, or one that is not a card, is ignored", async () => {
    assert.equal((await methodRows()).length, 1, "the shop's own card is saved");
    const rows = JSON.stringify(await methodRows());
    const count = (await queued()).length;
    assert.equal(count, 3);
    const stranger = at(stripeEvent("payment_method.attached", card({ id: "pm_card_stranger", customer: "cus_someone_else" }), "evt_pm_stranger"), ATTACHED_AT + 300);
    const res = await deliver(w.app, w.shop.orgId, stranger);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { receipt: string }).receipt, "ignored");
    const bank = at(stripeEvent("payment_method.attached", { ...card({ id: "pm_bank_mia" }), type: "us_bank_account", card: undefined }, "evt_pm_bank"), ATTACHED_AT + 310);
    assert.equal((await deliver(w.app, w.shop.orgId, bank)).status, 200);
    assert.equal(JSON.stringify(await methodRows()), rows);
    assert.equal((await queued()).length, count);
  });

  test("a card saved later is not the contract's; Stripe's subscription moving to it is; a contract with no recorded card shows none", async () => {
    const newer = card({ id: "pm_card_newer" });
    newer.card = { ...newer.card, last4: "0005", fingerprint: "fpXnewerFingerprint" };
    assert.equal((await deliver(w.app, w.shop.orgId, at(stripeEvent("payment_method.attached", newer, "evt_pm_newer"), ATTACHED_AT + 320))).status, 200);
    const newerRow = (await methodRows()).find((m) => m.stripePaymentMethodId === "pm_card_newer")!;
    assert.equal(newerRow.revokedAt, null, "the newer card is live");
    const reverse = await admin(`query($id: ID!) { customerPaymentMethod(id: $id) { subscriptionContracts(first: 5) { nodes { id } } } }`,
      { id: `gid://shopify/CustomerPaymentMethod/${newerRow.id}` });
    assert.deepEqual(reverse.customerPaymentMethod.subscriptionContracts.nodes, []);
    // The contract is still billed to the 4242, now revoked: none by default, the 4242 with showRevoked, never the newer card.
    assert.equal((await admin(CONTRACT_CARD, { id: contractGid })).subscriptionContract.customerPaymentMethod, null);
    assert.equal((await admin(CONTRACT_CARD, { id: contractGid, revoked: true })).subscriptionContract.customerPaymentMethod.instrument.lastDigits, "4242");
    // Stripe's subscription is moved to the newer card (by the customer portal, say): the contract's card follows it. Nothing else of the
    // contract changed, so its version (an open staff draft's base) stays and no subscription_contracts webhook is queued; a redelivery does nothing.
    const contractNow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
    const contractTopics = async () => (await w.t.db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, w.shop.orgId)))
      .filter((r) => r.topic.startsWith("subscription_contracts/")).length;
    const [version, topics] = [(await contractNow()).version, await contractTopics()];
    const moved = at(subscriptionEvent(w, "updated", checkoutId, { default_payment_method: "pm_card_newer" }), ATTACHED_AT + 330);
    assert.equal((await deliver(w.app, w.shop.orgId, moved)).status, 200);
    assert.deepEqual((await admin(CONTRACT_CARD, { id: contractGid })).subscriptionContract.customerPaymentMethod,
      { id: `gid://shopify/CustomerPaymentMethod/${newerRow.id}`, revokedAt: null, instrument: { lastDigits: "0005" } });
    assert.equal((await contractNow()).version, version, "a card change alone leaves the contract's version");
    assert.equal(await contractTopics(), topics, "and queues no contract webhook");
    const row = JSON.stringify(await contractNow(), (_k, v) => typeof v === "bigint" ? v.toString() : v);
    assert.equal((await deliver(w.app, w.shop.orgId, { ...moved, id: "evt_sub_moved_again" })).status, 200);
    assert.equal(JSON.stringify(await contractNow(), (_k, v) => typeof v === "bigint" ? v.toString() : v), row, "the same card again changes nothing");
    // A contract made before Archway recorded which card it is billed to cannot say: none, even with showRevoked.
    await w.t.db.update(subscriptionContracts).set({ stripePaymentMethodId: null }).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    assert.equal((await admin(CONTRACT_CARD, { id: contractGid, revoked: true })).subscriptionContract.customerPaymentMethod, null);
  });

  test("erasing the customer leaves no card detail in the stored payment_method events, processed or failed", async () => {
    // A second card: no email on it, only the name, a phone, a street and Stripe's fingerprint. Then an update of it that failed and waits for a replay,
    // kept as the webhook route keeps a failed event (the whole body, for the replay).
    const second = { ...card({ id: "pm_card_erase" }), billing_details: { name: "Mia Chen", email: null, phone: "+14165550199", address: { line1: "9 Queen St W", city: "Toronto", postal_code: "M5H 2N2", country: "CA", line2: null, state: "ON" } } };
    second.card = { ...second.card, fingerprint: "fpXsecondFingerprint" };
    assert.equal((await deliver(w.app, w.shop.orgId, at(stripeEvent("payment_method.attached", second, "evt_pm_erase_attached"), ATTACHED_AT + 400))).status, 200);
    await keepFailedEvent(w.t.db, w.shop.orgId, at(stripeEvent("payment_method.updated", second, "evt_pm_erase_failed"), ATTACHED_AT + 410), "test: Stripe could not be read");
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    const erased = await w.admin(`/customers/${contract.customerId}/privacy/redact`, { by: "dpo@mock.example", reason: "customer asked", force: true });
    assert.equal(erased.status, 200, await erased.text());

    const stored = await w.t.db.select({ eventId: providerEvents.eventId, payload: providerEvents.payload, processedAt: providerEvents.processedAt })
      .from(providerEvents).where(and(eq(providerEvents.orgId, w.shop.orgId), sql`${providerEvents.type} like 'payment_method.%'`)).orderBy(asc(providerEvents.eventId));
    const text = JSON.stringify(stored);
    for (const needle of ["Mia Chen", "mia@example.com", "+14165550199", "9 Queen St W", "1 Main St", "M5H 2N2", FINGERPRINT, "fpXsecondFingerprint"]) assert.ok(!text.includes(needle), `a stored event keeps ${needle}`);
    const byId = new Map(stored.map((r) => [r.eventId, r]));
    // A processed card event is kept as the id, type, mode and time only, as m1/v1 keeps an event it does not act on.
    assert.deepEqual(byId.get("evt_pm_erase_attached")!.payload, { id: "evt_pm_erase_attached", type: "payment_method.attached", livemode: false, created: ATTACHED_AT + 400, body_not_stored: true });
    // The failed one still waits for a replay; erasing its owner left only Stripe's ids.
    assert.equal(byId.get("evt_pm_erase_failed")!.processedAt, null);
    assert.deepEqual(byId.get("evt_pm_erase_failed")!.payload, {
      id: "evt_pm_erase_failed", type: "payment_method.updated", livemode: false, created: ATTACHED_AT + 410, redacted: true, data: { object: { id: "pm_card_erase", object: "payment_method" } },
    });
  });
});
