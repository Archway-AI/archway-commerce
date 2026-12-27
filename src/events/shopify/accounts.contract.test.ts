// What a Shopify app receives for the accounts family: customers, the shop, apps and the compliance topics. Each test makes the real write against a
// mock shop, collects what a delivery run sends and compares the body with the topic's synthetic sample (assertMatchesSample), then
// checks real values: the ids are the numbers the database holds, the names and addresses are the ones that were written.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { adminGid, derivedLegacyId } from "../../admin-graphql/gids.ts";
import { actionNeeds, topicAlso, topicNeeds } from "../../apps/scopes.ts";
import { redactWebhookPayload } from "../../governance/pii.ts";
import { EVENT_CATALOGUE } from "../catalogue.ts";
import { problems } from "../schema.ts";
import { ADMIN_TOKEN, mockShop } from "../../content/test-support.ts";
import type { MockShop } from "../../content/test-support.ts";
import { FakeStripe } from "../../checkout/test-support.ts";
import { customerApp, newClient, signIn } from "../../customer/test-support.ts";
import { shopDomainOf, shopIdOf } from "../../shop/domain.ts";
import { eq } from "drizzle-orm";
import { deliver as deliverStripe } from "../../checkout/test-support.ts";
import { sellingPlans } from "../../db/schema.ts";
import { GROUP_BODY, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../../subscriptions/test-support.ts";
import type { World } from "../../subscriptions/test-support.ts";
import { renderPayload, ResourceGone } from "./render.ts";
import { ADMIN_TOKEN as ORDER_ADMIN_TOKEN, orderWorld, type OrderWorld } from "../../orders/test-support.ts";
import { deliverWebhooks, retryDelayMs, settleWebhookDeliveries } from "../webhooks.ts";
import type { EventsConfig } from "../webhooks.ts";
import { assertMatchesSample, openReverseFulfillment, SAMPLES, webhookProbe } from "./contract-support.ts";
import type { Delivered } from "./contract-support.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };

const CUSTOMER_EXTRA = { extra: { tags: "Shopify's customer payload carries tags; the sample leaves it out", email_marketing_consent: "same: the email consent decision", sms_marketing_consent: "same: the SMS consent decision" } };

describe("accounts webhooks carry Shopify's REST resources", () => {
  let s: MockShop;
  let probe: ReturnType<typeof webhookProbe>;
  const byTopic = (all: Delivered[], topic: string) => {
    const got = all.filter((d) => d.topic === topic);
    assert.equal(got.length, 1, `expected one ${topic}, got ${got.length} of [${all.map((d) => d.topic).join(", ")}]`);
    return got[0].body;
  };
  const customerRow = (email: string) => s.one<{ id: string; legacy_id: string; version: number }>("select id, legacy_id, version from base.cm__customers where org_id = $1 and email = $2", [s.orgId, email]);

  before(async () => {
    s = await mockShop("acct", { events: config });
    probe = webhookProbe(s, config);
    await probe.subscribe("customers/create", "customers/update", "customers/enable", "customers_email_marketing_consent/update", "customers_marketing_consent/update", "shop/update", "customers/data_request", "customers/redact");
  });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  const ADA = {
    email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", phone: "+16135550100", tags: ["vip", "early"], note: "Prefers email", taxExempt: true,
    addresses: [
      { address1: "1 Main St", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K2P 2L8", firstName: "Ada", lastName: "Lovelace", phone: "+16135550101" },
      { address1: "22 Second Ave", address2: "Suite 4", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1", company: "Analytical Engines" },
    ],
    emailMarketingConsent: { marketingState: "SUBSCRIBED" },
  };

  test("customers/create: the customer with both addresses, the default one, and the email consent topic", async () => {
    await s.ok("POST", "/customers", ADA, 201);
    const all = await probe.collect();
    const body = byTopic(all, "customers/create");
    assertMatchesSample("customers/create", body, CUSTOMER_EXTRA);
    const row = await customerRow("ada@example.com");
    assert.equal(body.id, Number(row.legacy_id));
    assert.equal(Number.isSafeInteger(body.id), true);
    assert.equal(body.admin_graphql_api_id, `gid://shopify/Customer/${row.legacy_id}`);
    assert.deepEqual([body.email, body.first_name, body.last_name, body.phone, body.note, body.tax_exempt], ["ada@example.com", "Ada", "Lovelace", "+16135550100", "Prefers email", true]);
    assert.equal(body.state, "disabled", "no sign-in yet");
    assert.equal(body.verified_email, false);
    assert.equal(body.currency, (await s.one<{ currency: string }>("select currency from base.cm__shops where org_id = $1", [s.orgId])).currency.trim());
    assert.equal(body.addresses.length, 2);
    const sampleKeys = Object.keys((SAMPLES["customers/create"] as Json).default_address).sort();
    for (const a of body.addresses) {
      assert.deepEqual(Object.keys(a).sort(), sampleKeys, "each address has the keys of Shopify's default_address");
      assert.equal(a.customer_id, body.id);
      assert.equal(typeof a.id, "number");
      assert.equal(a.country_code, "CA");
      assert.equal(a.country_name, "Canada");
      assert.equal(a.province_code, "ON");
    }
    assert.deepEqual(body.addresses.map((a: Json) => [a.address1, a.city, a.zip, a.default]), [["1 Main St", "Ottawa", "K2P 2L8", true], ["22 Second Ave", "Toronto", "M5V 1A1", false]]);
    assert.equal(body.addresses[1].address2, "Suite 4");
    assert.equal(body.addresses[1].company, "Analytical Engines");
    assert.equal(body.addresses[0].name, "Ada Lovelace");
    assert.deepEqual(body.default_address, body.addresses[0]);
    const ids = (await s.t_pool_rows("select legacy_id from base.cm__customer_addresses where org_id = $1 order by created_at, legacy_id", [s.orgId])).map((r) => Number(r.legacy_id));
    assert.deepEqual(body.addresses.map((a: Json) => a.id), ids);

    // The consent decision rides under Shopify's customers_email_marketing_consent/update.
    const consent = byTopic(all, "customers_email_marketing_consent/update");
    assertMatchesSample("customers_email_marketing_consent/update", consent);
    assert.equal(consent.customer_id, body.id);
    assert.equal(consent.email_address, "ada@example.com");
    assert.equal(consent.email_marketing_consent.state, "subscribed");
    const at = await s.one<{ at: Date }>("select marketing_consent_at at from base.cm__customers where org_id = $1 and email = $2", [s.orgId, "ada@example.com"]);
    assert.equal(consent.email_marketing_consent.consent_updated_at, at.at.toISOString());
  });

  test("customers/update: the changed profile with its addresses", async () => {
    const row = await customerRow("ada@example.com");
    await s.ok("PATCH", `/customers/${row.id}`, { expectedVersion: row.version, firstName: "Augusta", lastName: "King", note: null, tags: ["vip"], phone: null });
    const body = byTopic(await probe.collect(), "customers/update");
    assertMatchesSample("customers/update", body, CUSTOMER_EXTRA);
    assert.equal(body.id, Number(row.legacy_id));
    assert.deepEqual([body.first_name, body.last_name, body.note, body.phone], ["Augusta", "King", null, null]);
    assert.equal(body.addresses.length, 2);
    assert.equal(body.default_address.address1, "1 Main St");
  });

  test("email and SMS marketing decisions reach separate Shopify subscribers", async () => {
    const phone = "+16135550122";
    const email = "consent@example.test";
    await s.ok("POST", "/customers", { email, phone }, 201);
    const row = await customerRow(email);
    await probe.collect();
    const response = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json", "idempotency-key": "consent-hook" },
      body: JSON.stringify({ query: `mutation {
        customerEmailMarketingConsentUpdate(input: {
          customerId:"gid://shopify/Customer/${row.legacy_id}",
          emailMarketingConsent:{ marketingState:PENDING marketingOptInLevel:SINGLE_OPT_IN }
        }) { userErrors { message } }
      }` }),
    });
    const result = await response.json() as Json;
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data.customerEmailMarketingConsentUpdate.userErrors, []);
    const emailOnly = await probe.collect();
    const decision = byTopic(emailOnly, "customers_email_marketing_consent/update");
    assert.equal(decision.email_marketing_consent.state, "pending");
    assert.equal(decision.email_marketing_consent.opt_in_level, "single_opt_in");
    assert.equal(emailOnly.some(d => d.topic === "customers_marketing_consent/update"), false);
    await s.ok("PUT", `/customers/${row.id}/sms-marketing-consent`, {
      smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "CONFIRMED_OPT_IN", consentUpdatedAt: "2025-01-02T03:00:00Z" },
    });
    const smsOnly = await probe.collect();
    const sms = byTopic(smsOnly, "customers_marketing_consent/update");
    assertMatchesSample("customers_marketing_consent/update", sms);
    assert.deepEqual(sms, {
      id: Number(row.legacy_id), phone, sms_marketing_consent: {
        state: "subscribed", opt_in_level: "confirmed_opt_in", consent_collected_from: "other", consent_updated_at: "2025-01-02T03:00:00.000Z",
      },
    });
    assert.equal(smsOnly.some(d => d.topic === "customers_email_marketing_consent/update"), false);
  });

  test("customers/enable: a guest with an order signs in; the account is enabled and verified", async () => {
    await s.ok("POST", "/orders/import", {
      sourceIdentifier: "acct-order-1", email: "grace@example.com", currency: (await s.one<{ currency: string }>("select currency from base.cm__shops where org_id = $1", [s.orgId])).currency.trim(),
      processedAt: "2026-11-01T10:00:00Z", financialStatus: "PAID", lineItems: [{ title: "Tee", quantity: 1, priceMinor: 2400 }], totalMinor: 2400,
    }, 201);
    await probe.collect(); // the import's own customers/create
    const stripe = new FakeStripe();
    const c = customerApp(s.db, stripe);
    const client = await newClient(s.db, s.orgId);
    await signIn(c, client, "grace@example.com");
    const body = byTopic(await probe.collect(), "customers/enable");
    assertMatchesSample("customers/enable", body, CUSTOMER_EXTRA);
    const row = await customerRow("grace@example.com");
    assert.equal(body.id, Number(row.legacy_id));
    assert.equal(body.email, "grace@example.com");
    assert.equal(body.state, "enabled");
    assert.equal(body.verified_email, true);
    assert.deepEqual(body.addresses, []);
    assert.equal(body.default_address, null);
  });

  test("shop/update: the whole shop resource, with the shop's own id, domain and address", async () => {
    await s.ok("PATCH", "/shop/details", {
      contactEmail: "owner@mock.example", moneyFormat: "${{amount}}", address: { address1: "190 MacLaren Street", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K2P 0L6", phone: "+16135550199" },
    });
    const body = byTopic(await probe.collect(), "shop/update");
    assertMatchesSample("shop/update", body);
    const shop = await s.one<{ name: string; currency: string; handle: string }>("select name, currency, handle from base.cm__shops where org_id = $1", [s.orgId]);
    assert.equal(body.id, shopIdOf(s.orgId));
    assert.equal(Number.isSafeInteger(body.id), true);
    assert.equal(body.name, shop.name);
    assert.equal(body.currency, shop.currency.trim());
    assert.equal(body.myshopify_domain, await shopDomainOf(s.db, s.orgId));
    assert.equal(body.customer_email, "owner@mock.example");
    assert.deepEqual([body.address1, body.city, body.province_code, body.country_code, body.country_name, body.zip, body.phone], ["190 MacLaren Street", "Ottawa", "ON", "CA", "Canada", "K2P 0L6", "+16135550199"]);
    assert.equal(body.money_with_currency_format, `\${{amount}} ${shop.currency.trim()}`);
    assert.deepEqual(body.enabled_presentment_currencies, [shop.currency.trim()]);
    assert.equal(body.has_discounts, (await s.one<{ n: number }>("select count(*)::int n from base.cm__discount_codes where org_id = $1", [s.orgId])).n > 0);
    assert.equal(typeof body.created_at, "string");
  });

  test("shopIdOf is stable and 48 bits", () => {
    assert.equal(shopIdOf(s.orgId), shopIdOf(s.orgId));
    assert.notEqual(shopIdOf(s.orgId), shopIdOf("00000000-0000-4000-8000-000000000000"));
    assert.ok(shopIdOf(s.orgId) > 0 && shopIdOf(s.orgId) < 2 ** 48);
  });

  test("customers/data_request: Shopify's body with the customer, their order ids and a numeric request id", async () => {
    const row = await customerRow("grace@example.com");
    const order = await s.one<{ legacy_id: string }>("select legacy_id from base.cm__orders where org_id = $1 and email = $2", [s.orgId, "grace@example.com"]);
    await s.ok("POST", `/customers/${row.id}/privacy/data-request`, { by: "dpo@mock.example", reason: "customer asked" });
    const body = byTopic(await probe.collect(), "customers/data_request");
    assertMatchesSample("customers/data_request", body);
    assert.equal(body.shop_id, shopIdOf(s.orgId));
    assert.equal(body.shop_domain, await shopDomainOf(s.db, s.orgId));
    assert.deepEqual(body.customer, { id: Number(row.legacy_id), admin_graphql_api_id: `gid://shopify/Customer/${row.legacy_id}`, email: "grace@example.com", phone: null });
    assert.deepEqual(body.orders_requested, [Number(order.legacy_id)]);
    assert.equal(Number.isSafeInteger(body.data_request.id), true);
    const request = await s.one<{ id: string }>("select id from base.cm__privacy_requests where org_id = $1 and kind = 'data_request' order by requested_at desc limit 1", [s.orgId]);
    assert.ok(request, "the request is on record");
  });

  test("customers/redact: Shopify's body; the erased person's email and phone are not sent", async () => {
    const row = await customerRow("grace@example.com");
    const order = await s.one<{ legacy_id: string }>("select legacy_id from base.cm__orders where org_id = $1 and customer_id = $2", [s.orgId, row.id]);
    await s.ok("POST", `/customers/${row.id}/privacy/redact`, { by: "dpo@mock.example", reason: "customer asked", force: true });
    const body = byTopic(await probe.collect(), "customers/redact");
    assertMatchesSample("customers/redact", body);
    assert.equal(body.shop_id, shopIdOf(s.orgId));
    assert.equal(body.customer.id, Number(row.legacy_id));
    assert.equal(body.customer.admin_graphql_api_id, `gid://shopify/Customer/${row.legacy_id}`);
    assert.deepEqual([body.customer.email, body.customer.phone], [null, null], "the row was erased before the body was made");
    assert.deepEqual(body.orders_to_redact, [Number(order.legacy_id)]);
    assert.equal("redact_request" in body, false);
  });
});

describe("accounts webhooks of an app", () => {
  let s: MockShop;
  let probe: ReturnType<typeof webhookProbe>;
  before(async () => { s = await mockShop("acctapp", { events: config }); probe = webhookProbe(s, config); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  /** What an app's own subscription is: a row for its installation (the executor behind the GraphQL mutation writes the same). */
  const appSubscribe = (installationId: string, topic: string) => s.t_pool_rows_raw(
    "insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, installation_id) values ($1, gen_random_uuid(), (select coalesce(max(legacy_id), 0) + 1 from base.cm__webhook_subscriptions where org_id = $1), $2, $3, $4)",
    [s.orgId, topic, `https://app.example.com/${topic.replace("/", "-")}`, installationId]);

  test("app/scopes_update and app/uninstalled reach only the app, as the installation and as the shop", async () => {
    const made = await s.ok("POST", "/apps", { title: "Grower", kind: "custom", scopes: ["read_products"] }, 201);
    const installed = await s.ok("POST", `/apps/${made.app.id}/install`, {});
    const installationId = installed.app.installation.id as string;
    await appSubscribe(installationId, "app/scopes_update");
    await appSubscribe(installationId, "app/uninstalled");

    await s.ok("POST", `/apps/${made.app.id}/install`, { scopes: ["read_products", "write_products"] });
    const scopes = (await probe.collect()).filter((d) => d.topic === "app/scopes_update");
    assert.equal(scopes.length, 1);
    assertMatchesSample("app/scopes_update", scopes[0].body);
    const installation = await s.one<{ legacy_id: string }>("select legacy_id from base.cm__app_installations where org_id = $1 and id = $2", [s.orgId, installationId]);
    assert.equal(scopes[0].body.id, Number(installation.legacy_id));
    assert.equal(scopes[0].body.admin_graphql_api_id, `gid://shopify/AppInstallation/${installation.legacy_id}`);
    assert.equal(scopes[0].body.shop_id, `gid://shopify/Shop/${shopIdOf(s.orgId)}`);
    assert.deepEqual(scopes[0].body.previous, ["read_products"]);
    assert.deepEqual(scopes[0].body.current, ["read_products", "write_products"]);

    await s.ok("POST", `/apps/${made.app.id}/uninstall`, {});
    const gone = (await probe.collect()).filter((d) => d.topic === "app/uninstalled");
    assert.equal(gone.length, 1);
    assertMatchesSample("app/uninstalled", gone[0].body);
    const shop = await s.one<{ name: string }>("select name from base.cm__shops where org_id = $1", [s.orgId]);
    const domain = await shopDomainOf(s.db, s.orgId);
    assert.equal(gone[0].body.id, shopIdOf(s.orgId));
    assert.equal(gone[0].body.name, shop.name);
    assert.equal(gone[0].body.myshopify_domain, domain);
    assert.equal(gone[0].headers["x-shopify-shop-domain"], domain);
  });
});

describe("shop/redact", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("acctredact", { events: config }); });
  after(async () => { await s.dropAll(); });

  // Nothing queues shop/redact yet (the lead adds the emitter), so the renderer is called with the payload the emitter will queue: the shop's.
  test("the body is Shopify's: the shop's id and domain", async () => {
    const domain = await shopDomainOf(s.db, s.orgId);
    const body = await renderPayload({ db: s.db, orgId: s.orgId, topic: "shop/redact", shopDomain: domain, metafieldNamespaces: [], at: new Date() }, { id: 0, name: "Mock" }) as Json;
    assertMatchesSample("shop/redact", JSON.parse(JSON.stringify(body)));
    assert.deepEqual(body, { shop_id: shopIdOf(s.orgId), shop_domain: domain });
  });
});

function returnDeliveries(w: OrderWorld, retryTopic: string) {
  const sent: Delivered[] = [];
  const collect = (now: Date, status: number) => deliverWebhooks(w.db, config, {
    now,
    fetch: async (url, init) => {
      const headers = init!.headers as Record<string, string>;
      const topic = headers["x-shopify-topic"];
      const raw = String(init!.body);
      sent.push({ topic, headers, body: JSON.parse(raw), raw, url: String(url) });
      return new Response("", { status: topic === retryTopic ? status : 200 });
    },
  });
  return { sent, collect };
}

test("removals preserve approval quantities, fee changes and the first webhook through a later edit and retry", async t => {
  const w = await orderWorld("return-updates", { events: config });
  t.after(() => w.done());
  const topic = "returns/update";
  assert.deepEqual(actionNeeds("cm.return.remove"), ["write_returns"]);
  assert.deepEqual(topicNeeds(topic), ["read_returns"]);
  assert.deepEqual(topicAlso(topic), []);
  for (const name of [topic, "returns/request", "returns/approve", "returns/close"]) {
    await w.ok("POST", "/webhooks", { topic: name, webhookSubscription: { callbackUrl: "https://probe.example.com/updates", format: "JSON" } }, 201);
  }
  const order = await w.place([{ variant: w.shop.A, quantity: 3 }]);
  await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  const { returnId, returnLineId, restockingFeeId, shippingFeeId, remove } =
    await openReverseFulfillment(w.app, ORDER_ADMIN_TOKEN, adminGid("Order", order.legacyId), 3, { restockingPercent: 10, shipping: "1.25" });
  assert.ok(restockingFeeId && shippingFeeId);
  const { sent, collect } = returnDeliveries(w, topic);
  assert.equal(await remove(2), 1);
  const start = Date.now() + 1000;
  assert.equal((await collect(new Date(start), 503)).failed, 1);
  for (const name of ["returns/request", "returns/approve"]) {
    const { body } = sent.find(d => d.topic === name)!;
    assert.equal(body.total_return_line_items, 3);
    assert.equal(body.return_line_items[0].quantity, 3);
    assert.equal(body.return_line_items[0].admin_graphql_api_id, returnLineId);
    assert.equal(body.return_shipping_fees[0].admin_graphql_api_id, shippingFeeId);
    assert.deepEqual(body.return_shipping_fees[0].price.shop_money, { amount: "1.25", currency_code: "CAD" });
  }
  const [first] = sent.filter(d => d.topic === topic);
  assertMatchesSample(topic, first.body);
  assert.deepEqual(first.body, {
    admin_graphql_api_id: returnId,
    return_line_items: { removals: [{ admin_graphql_api_id: returnLineId, delta: 2 }] },
    restocking_fees: { updates: [{ admin_graphql_api_id: restockingFeeId }], removals: [] },
    return_shipping_fees: { updates: [], removals: [] },
  });
  assert.equal(await remove(1), 0);
  const snapshots = await w.events(topic);
  assert.equal(snapshots.length, 2);
  for (const row of snapshots) assert.deepEqual(problems(EVENT_CATALOGUE[topic].payload, row), []);
  const changed = snapshots[0].restocking_fees.updates[0];
  assert.ok(BigInt(changed.before_minor) > BigInt(changed.after_minor));
  assert.equal(snapshots[1].restocking_fees.removals[0].before_minor, changed.after_minor);
  assert.equal(snapshots[1].return_shipping_fees.removals[0].before_minor, "125");
  await collect(new Date(start + retryDelayMs(1) + 5000), 200);
  const updates = sent.filter(d => d.topic === topic);
  assert.equal(updates.length, 3);
  const repeated = updates.filter(d => d.headers["x-shopify-event-id"] === first.headers["x-shopify-event-id"]);
  assert.equal(repeated.length, 2);
  assert.equal(repeated[1].raw, first.raw);
  assert.equal(repeated[1].headers["x-shopify-webhook-id"], first.headers["x-shopify-webhook-id"]);
  const last = updates.find(d => d.headers["x-shopify-event-id"] !== first.headers["x-shopify-event-id"])!;
  assert.deepEqual(last.body, {
    admin_graphql_api_id: returnId,
    return_line_items: { removals: [{ admin_graphql_api_id: returnLineId, delta: 1 }] },
    restocking_fees: { updates: [], removals: [{ admin_graphql_api_id: restockingFeeId }] },
    return_shipping_fees: { updates: [], removals: [{ admin_graphql_api_id: shippingFeeId }] },
  });
  assert.equal(sent.filter(d => d.topic === "returns/close").length, 1);
});

test("return shipment retries preserve the first label and tracking snapshot without exposing notification details", async t => {
  const w = await orderWorld("return-shipping", { events: config });
  t.after(() => w.done());
  const topic = "reverse_deliveries/attach_deliverable";
  assert.deepEqual(topicNeeds(topic), ["read_returns"]);
  assert.deepEqual(topicAlso(topic), ["read_customers"]);
  await w.ok("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl: "https://probe.example.com/return-shipping", format: "JSON" } }, 201);
  const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
  await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  const { returnId, ship, graphql } = await openReverseFulfillment(w.app, ORDER_ADMIN_TOKEN, adminGid("Order", order.legacyId), 1);
  const { sent, collect } = returnDeliveries(w, topic);
  const tracking = { number: "1Z999AA10123456784", url: "https://returns.example.com/parcel/first" };
  const delivery = await ship(tracking);
  const start = Date.now() + 1000;
  assert.equal((await collect(new Date(start), 503)).failed, 1);
  assert.equal(sent.length, 1);
  const [first] = sent;
  assert.equal(first.topic, topic);
  assertMatchesSample(topic, first.body);
  const uuid = delivery.id.split("/").at(-1);
  assert.deepEqual(first.body, {
    id: Number(derivedLegacyId(uuid)), admin_graphql_api_id: delivery.id,
    return: { id: Number(returnId.split("/").at(-1)), admin_graphql_api_id: returnId },
    shipping_deliverable: {
      tracking: { carrier_name: delivery.deliverable.tracking.carrierName, tracking_number: tracking.number, tracking_url: tracking.url },
      label: { public_file_url: null, created_at: null },
    },
  });
  const url = "https://returns.example.com/label.pdf";
  const { reverseDeliveryShippingUpdate: updated } = await graphql(`mutation($id: ID!, $url: URL!) {
    reverseDeliveryShippingUpdate(reverseDeliveryId: $id, labelInput: {fileUrl: $url}, notifyCustomer: false) {
      reverseDelivery { deliverable { ... on ReverseDeliveryShippingDeliverable { label { createdAt } } } }
      userErrors { message }
    }
  }`, { id: delivery.id, url });
  assert.deepEqual(updated.userErrors, []);
  const snapshots = await w.events(topic);
  assert.equal(snapshots.length, 2);
  for (const row of snapshots) {
    assert.deepEqual(problems(EVENT_CATALOGUE[topic].payload, row), []);
    assert.equal(row.order_id, order.id);
    assert.equal(row.delivery_id, uuid);
    assert.equal(row.notify_customer, false);
  }
  assert.equal(snapshots[1].delivery_version, snapshots[0].delivery_version + 1);
  await collect(new Date(start + retryDelayMs(1) + 5000), 200);
  assert.equal(sent.length, 3);
  const same = sent.filter(d => d.headers["x-shopify-event-id"] === first.headers["x-shopify-event-id"]);
  assert.equal(same.length, 2);
  assert.equal(same[1].raw, first.raw);
  const next = sent.find(d => d.headers["x-shopify-event-id"] !== first.headers["x-shopify-event-id"])!;
  const created_at = updated.reverseDelivery.deliverable.label.createdAt;
  assert.deepEqual(next.body, {
    ...first.body,
    shipping_deliverable: { tracking: first.body.shipping_deliverable.tracking, label: { public_file_url: url, created_at } },
  });
  await assert.rejects(renderPayload({
    db: w.db, orgId: w.shop.orgId, topic, shopDomain: "mock.example", metafieldNamespaces: [], at: new Date(),
  }, { id: first.body.id, redacted: true }), ResourceGone);
  const masked = redactWebhookPayload(topic, next.body, true) as Json;
  assert.deepEqual(masked.shipping_deliverable, {
    tracking: { carrier_name: delivery.deliverable.tracking.carrierName, tracking_number: null, tracking_url: null },
    label: { public_file_url: null, created_at },
  });
});

test("a reverse fulfillment delivery retries the original disposition after a second partial write", async t => {
  const w = await orderWorld("dispositions", { events: config });
  t.after(() => w.done());
  const topic = "reverse_fulfillment_orders/dispose";
  await w.ok("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl: "https://probe.example.com/warehouse", format: "JSON" } }, 201);
  const order = await w.place([{ variant: w.shop.A, quantity: 3 }]);
  await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  const { reverseId, lineId, dispose } = await openReverseFulfillment(w.app, ORDER_ADMIN_TOKEN, adminGid("Order", order.legacyId), 3);
  const { sent, collect } = returnDeliveries(w, topic);
  const locationId = adminGid("Location", w.shop.locationId);
  await dispose({ dispositionType: "RESTOCKED", quantity: 2, locationId });
  const start = Date.now() + 1000;
  assert.equal((await collect(new Date(start), 503)).failed, 1);
  const [first] = sent;
  assert.equal(first.topic, topic);
  assertMatchesSample(topic, first.body);
  const ref = (gid: string) => ({ id: Number(derivedLegacyId(gid.split("/").at(-1)!)), admin_graphql_api_id: gid });
  assert.deepEqual(first.body, {
    ...ref(reverseId), total_dispositions: 1, dispositions: [{
      reverse_fulfillment_order_line_item: ref(lineId), reverse_delivery_line_item: null,
      type: "restocked", location: ref(locationId), quantity: 2,
    }],
  });
  await dispose({ dispositionType: "MISSING", quantity: 1 });
  const rows = await w.events(topic);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.deepEqual(problems(EVENT_CATALOGUE[topic].payload, row), []);
  await collect(new Date(start + retryDelayMs(1) + 5000), 200);
  assert.equal(sent.length, 3);
  const retries = sent.filter(d => d.headers["x-shopify-event-id"] === first.headers["x-shopify-event-id"]);
  assert.equal(retries.length, 2);
  assert.equal(retries[1].raw, first.raw);
  const second = sent.find(d => d.headers["x-shopify-event-id"] !== first.headers["x-shopify-event-id"])!;
  assert.deepEqual(second.body.dispositions, [{ ...first.body.dispositions[0], location: null, type: "missing", quantity: 1 }]);
});

test("a delayed cancellation and its retry preserve one return's original transitions", async t => {
  const w = await orderWorld("return-events", { events: config });
  t.after(() => w.done());
  for (const topic of ["returns/request", "returns/approve", "returns/cancel"]) {
    await w.ok("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl: "https://probe.example.com/returns", format: "JSON" } }, 201);
  }
  const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
  await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  const [line] = (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id])).rows;
  const open = async () => (await w.ok("POST", `/orders/${order.number}/returns/create`, {
    returnLineItems: [{ lineItemId: line.id, quantity: 1, customerNote: "changed my mind" }],
  }, 201)).return;
  const first = await open();
  await w.ok("POST", `/returns/${first.id}/cancel`, {});

  const { sent, collect } = returnDeliveries(w, "returns/cancel");
  const start = Date.now() + 1000;
  assert.equal((await collect(new Date(start), 503)).failed, 1);
  assert.equal(sent.length, 3);
  assert.equal(sent.find(d => d.topic === "returns/request")?.body.status, "requested");
  assert.equal(sent.find(d => d.topic === "returns/approve")?.body.status, "open");
  const canceled = sent.find(d => d.topic === "returns/cancel")!;
  assertMatchesSample("returns/cancel", canceled.body);
  assert.deepEqual(canceled.body, {
    id: Number(first.legacyResourceId), admin_graphql_api_id: first.admin_graphql_api_id, order_id: Number(order.legacyId), status: "canceled",
  });

  const replacement = await open();
  assert.notEqual(replacement.id, first.id);
  await collect(new Date(start + retryDelayMs(1) + 5000), 200);
  const attempts = sent.filter(d => d.topic === "returns/cancel");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].raw, canceled.raw);
  for (const name of ["x-shopify-webhook-id", "x-shopify-event-id", "x-shopify-triggered-at"]) {
    assert.ok(canceled.headers[name]);
    assert.equal(attempts[1].headers[name], canceled.headers[name]);
  }
});

describe("discounts, returns and selling plan groups", () => {
  let s: MockShop;
  let probe: ReturnType<typeof webhookProbe>;
  let currency: string;
  before(async () => {
    s = await mockShop("acctmisc", { events: config });
    probe = webhookProbe(s, config);
    currency = (await s.one<{ currency: string }>("select currency from base.cm__shops where org_id = $1", [s.orgId])).currency.trim();
    await probe.subscribe("discounts/create", "discounts/update", "discounts/delete", "returns/request", "returns/approve", "returns/decline", "returns/close", "returns/reopen",
      "selling_plan_groups/create", "selling_plan_groups/update", "selling_plan_groups/delete");
  });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });
  const one = async (topic: string) => {
    const got = (await probe.collect()).filter((d) => d.topic === topic);
    assert.equal(got.length, 1, `one ${topic}`);
    return got[0].body;
  };

  test("discounts/create, update and delete: Shopify's discount node, then its deletion", async () => {
    await s.ok("POST", "/discounts", { kind: "percentage", code: "SPRING10", title: "Spring", percentOff: 10 }, 201);
    const row = await s.one<{ id: string; version: number }>("select id, version from base.cm__discount_codes where org_id = $1 and code = 'SPRING10'", [s.orgId]);
    const created = await one("discounts/create");
    assertMatchesSample("discounts/create", created);
    assert.match(created.admin_graphql_api_id, /^gid:\/\/shopify\/DiscountCodeNode\/\d+$/);
    assert.equal(created.title, "Spring");
    assert.equal(created.status, "ACTIVE");

    await s.ok("PATCH", `/discounts/${row.id}`, { expectedVersion: row.version, title: "Spring sale", percentOff: 15 });
    const updated = await one("discounts/update");
    assertMatchesSample("discounts/update", updated);
    assert.equal(updated.title, "Spring sale");
    assert.equal(updated.admin_graphql_api_id, created.admin_graphql_api_id, "the same discount has the same id");
    assert.equal(Number(updated.admin_graphql_api_id.split("/").pop()) < 2 ** 53, true);

    await s.ok("PATCH", `/discounts/${row.id}`, { expectedVersion: row.version + 1, active: false });
    assert.equal((await one("discounts/update")).status, "EXPIRED", "an inactive discount is not active");

    await s.ok("DELETE", `/discounts/${row.id}`, { expectedVersion: row.version + 2 });
    const deleted = await one("discounts/delete");
    assertMatchesSample("discounts/delete", deleted);
    assert.equal(deleted.admin_graphql_api_id, created.admin_graphql_api_id);
    assert.equal(Number.isNaN(Date.parse(deleted.deleted_at)), false);
  });

  test("an automatic discount is a DiscountAutomaticNode", async () => {
    await s.ok("POST", "/discounts", { kind: "free_shipping", method: "automatic", title: "Free shipping over 50" }, 201);
    const body = await one("discounts/create");
    assertMatchesSample("discounts/create", body);
    assert.match(body.admin_graphql_api_id, /^gid:\/\/shopify\/DiscountAutomaticNode\/\d+$/);
    assert.equal(body.title, "Free shipping over 50");
  });

  test("returns/request, approve, close, reopen and decline: Shopify's return, with its lines", async () => {
    await s.ok("POST", "/orders/import", {
      sourceIdentifier: "acct-return-order", email: "ret@example.com", currency,
      // Recent: RET2's return policy refuses a return after its window (30 days by default).
      processedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), financialStatus: "PAID",
      lineItems: [{ title: "Tee", quantity: 2, priceMinor: 2400 }, { title: "Mug", quantity: 1, priceMinor: 1500 }], totalMinor: 6300,
    }, 201);
    await probe.collect();
    const order = await s.one<{ id: string; legacy_id: string; number: number }>("select id, legacy_id, number from base.cm__orders where org_id = $1 and email = 'ret@example.com'", [s.orgId]);
    // Imported Shopify orders are read-only (no returns, refunds or edits). The import is only a quick way to get an order with two lines
    // here, so the fixture makes it Archway's own order, which a customer may return.
    await s.t_pool_rows("update base.cm__orders set source = null, source_id = null where org_id = $1 and id = $2", [s.orgId, order.id]);
    const lines = await s.t_pool_rows("select id, product_title from base.cm__order_lines where org_id = $1 and order_id = $2 order by product_title desc", [s.orgId, order.id]);
    const [tee, mug] = lines;

    await s.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: tee.id, quantity: 2, returnReason: "size_too_large", customerNote: "too big" }] }, 201);
    const requested = await one("returns/request");
    const ret = await s.one<{ id: string; legacy_id: string; number: number }>("select id, legacy_id, number from base.cm__returns where org_id = $1 order by created_at limit 1", [s.orgId]);
    assertMatchesSample("returns/request", requested);
    assert.equal(requested.id, Number(ret.legacy_id));
    assert.equal(requested.admin_graphql_api_id, `gid://shopify/Return/${ret.legacy_id}`);
    assert.equal(requested.status, "requested");
    assert.deepEqual(requested.order, { id: Number(order.legacy_id), admin_graphql_api_id: `gid://shopify/Order/${order.legacy_id}` });
    assert.equal(requested.total_return_line_items, 2);
    assert.equal(requested.return_line_items.length, 1);
    assert.deepEqual([requested.return_line_items[0].quantity, requested.return_line_items[0].return_reason, requested.return_line_items[0].customer_note], [2, "size_too_large", "too big"]);
    assert.equal(typeof requested.requested_at, "string");

    await s.ok("POST", `/returns/${ret.id}/approve`, {});
    const approved = await one("returns/approve");
    assertMatchesSample("returns/approve", approved, { emptyOk: {
      "return_shipping_fees[]": "This return was created without a return shipping fee.",
      "exchange_line_items[]": "This return includes no exchange lines.",
    } });
    assert.equal(approved.status, "open");
    assert.deepEqual([approved.return_shipping_fees, approved.exchange_line_items, approved.total_exchange_line_items], [[], [], 0]);

    await s.ok("POST", `/returns/${ret.id}/close`, {});
    const closed = await one("returns/close");
    assertMatchesSample("returns/close", closed);
    assert.deepEqual(closed, { id: Number(ret.legacy_id), admin_graphql_api_id: `gid://shopify/Return/${ret.legacy_id}`, order_id: Number(order.legacy_id), status: "closed" });

    await s.ok("POST", `/returns/${ret.id}/reopen`, {});
    await s.ok("POST", `/returns/${ret.id}/close`, {});
    const transitions = (await probe.collect()).filter(d => d.topic === "returns/reopen" || d.topic === "returns/close");
    assert.equal(transitions.length, 2);
    const reopened = transitions.find(d => d.topic === "returns/reopen")!.body;
    assertMatchesSample("returns/reopen", reopened);
    assert.deepEqual(reopened, { ...closed, status: "open" });
    assert.deepEqual(transitions.find(d => d.topic === "returns/close")!.body, closed);

    await s.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: mug.id, quantity: 1, returnReason: "unwanted" }] }, 201);
    await probe.collect();
    const second = await s.one<{ id: string; legacy_id: string }>("select id, legacy_id from base.cm__returns where org_id = $1 order by created_at desc limit 1", [s.orgId]);
    await s.ok("POST", `/returns/${second.id}/decline`, { declineReason: "RETURN_PERIOD_ENDED", declineNote: "Past 30 days" });
    const declined = await one("returns/decline");
    assertMatchesSample("returns/decline", declined);
    assert.equal(declined.id, Number(second.legacy_id));
    assert.equal(declined.status, "declined");
    assert.deepEqual(declined.decline, { reason: "return_period_ended", note: "Past 30 days" });
  });

  test("selling_plan_groups/create, update and delete: Shopify's group with its plans, products and policies", async () => {
    const product = await s.one<{ id: string; legacy_id: string; title: string }>("select id, legacy_id, title from base.cm__products where org_id = $1 order by legacy_id limit 1", [s.orgId]);
    await s.ok("POST", "/selling-plan-groups", {
      name: "Subscribe and save", options: ["Delivery every"], productIds: [product.id],
      plans: [
        { name: "Every week", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 }, adjustment: { type: "percentage", value: 10 } },
        { name: "Every month", options: ["1 month"], billing: { interval: "MONTH", intervalCount: 1 }, adjustment: { type: "fixed_amount", value: 500 } },
      ],
    }, 201);
    const row = await s.one<{ id: string; legacy_id: string; version: number }>("select id, legacy_id, version from base.cm__selling_plan_groups where org_id = $1", [s.orgId]);
    const created = await one("selling_plan_groups/create");
    assertMatchesSample("selling_plan_groups/create", created);
    assert.equal(created.id, Number(row.legacy_id));
    assert.equal(created.admin_graphql_api_id, `gid://shopify/SellingPlanGroup/${row.legacy_id}`);
    assert.deepEqual([created.name, created.options], ["Subscribe and save", ["Delivery every"]]);
    assert.deepEqual(created.selling_plans.map((p: Json) => [p.name, p.options, p.billing_policy.interval, p.billing_policy.interval_count, p.delivery_policy.interval]), [
      ["Every week", ["1 week"], "week", 1, "week"], ["Every month", ["1 month"], "month", 1, "month"],
    ]);
    assert.deepEqual(created.selling_plans.map((p: Json) => p.pricing_policies.map((x: Json) => [x.adjustment_type, x.adjustment_value])), [[["percentage", 10]], [["fixed_amount", "5.0"]]]);
    assert.deepEqual(created.products.map((p: Json) => [p.id, p.title]), [[Number(product.legacy_id), product.title]]);

    await s.ok("PATCH", `/selling-plan-groups/${row.id}`, { expectedVersion: row.version, name: "Subscribe and save more" });
    const updated = await one("selling_plan_groups/update");
    assertMatchesSample("selling_plan_groups/update", updated);
    assert.equal(updated.name, "Subscribe and save more");
    assert.equal(updated.selling_plans.length, 2);

    await s.ok("DELETE", `/selling-plan-groups/${row.id}`, { expectedVersion: row.version + 1 });
    const deleted = await one("selling_plan_groups/delete");
    assertMatchesSample("selling_plan_groups/delete", deleted);
    assert.deepEqual(deleted, { admin_graphql_api_id: `gid://shopify/SellingPlanGroup/${row.legacy_id}`, id: Number(row.legacy_id) });
  });
});

describe("subscription contracts", () => {
  let w: World;
  let probe: ReturnType<typeof webhookProbe>;
  before(async () => {
    w = await world("acctsub");
    // The shop-wide subscriptions an operator would make; written as rows because this app is made without the events route's key.
    for (const topic of ["subscription_contracts/create", "subscription_contracts/update", "subscription_contracts/cancel"]) {
      await w.t.pool.query(
        "insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url) values ($1, gen_random_uuid(), (select coalesce(max(legacy_id), 0) + 1 from base.cm__webhook_subscriptions where org_id = $1), $2, $3)",
        [w.shop.orgId, topic, `https://probe.example.com/${topic.replace("/", "-")}`]);
    }
    probe = webhookProbe({ db: w.t.db } as never, config);
  });
  after(async () => { await w.t.drop(); });

  test("create, update and cancel: Shopify's contract, with the customer and the origin order as numbers and gids", async () => {
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "sub-contract@example.com");
    const started = await startCheckout(w, cart);
    assert.equal((await deliverStripe(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "sub-contract@example.com" }))).status, 200);

    const row = await w.t.pool.query("select c.legacy_id, c.version, cu.legacy_id customer, o.legacy_id origin from base.cm__subscription_contracts c join base.cm__customers cu on cu.org_id = c.org_id and cu.id = c.customer_id join base.cm__orders o on o.org_id = c.org_id and o.id = c.origin_order_id where c.org_id = $1", [w.shop.orgId]);
    const contract = row.rows[0];
    const made = (await probe.collect()).filter((d) => d.topic === "subscription_contracts/create");
    assert.equal(made.length, 1);
    const body = made[0].body;
    assertMatchesSample("subscription_contracts/create", body);
    assert.equal(body.id, Number(contract.legacy_id));
    assert.equal(body.admin_graphql_api_id, `gid://shopify/SubscriptionContract/${contract.legacy_id}`);
    assert.equal(body.customer_id, Number(contract.customer));
    assert.equal(body.admin_graphql_api_customer_id, `gid://shopify/Customer/${contract.customer}`);
    assert.equal(body.origin_order_id, Number(contract.origin));
    assert.equal(body.admin_graphql_api_origin_order_id, `gid://shopify/Order/${contract.origin}`);
    assert.equal(body.status, "active");
    assert.deepEqual(body.billing_policy, { interval: "week", interval_count: 1, min_cycles: null, max_cycles: null });
    assert.deepEqual(body.delivery_policy, { interval: "week", interval_count: 1 });
    assert.equal(typeof body.revision_id, "string");

    // Stripe says the subscription ended: the contract is cancelled, and both the update and the cancel topics go out.
    assert.equal((await deliverStripe(w.app, w.shop.orgId, subscriptionEvent(w, "deleted", started.checkout.id, { status: "canceled" }))).status, 200);
    const after = await probe.collect();
    const cancelled = after.filter((d) => d.topic === "subscription_contracts/cancel");
    const updated = after.filter((d) => d.topic === "subscription_contracts/update");
    assert.equal(cancelled.length, 1);
    assert.ok(updated.length >= 1);
    assertMatchesSample("subscription_contracts/cancel", cancelled[0].body);
    assertMatchesSample("subscription_contracts/update", updated[0].body);
    assert.equal(cancelled[0].body.status, "cancelled");
    assert.equal(cancelled[0].body.id, body.id);
    assert.notEqual(cancelled[0].body.revision_id, body.revision_id, "the contract changed");
  });
});
