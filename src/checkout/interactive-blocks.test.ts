import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { platformAppExecutors } from "../apps/platform.ts";
import { clientSecretOf, platformClientSecretOf } from "../apps/secrets.ts";
import { recordSmsConsentIn } from "../customer/sms-consent.ts";
import { withOrg } from "../db/org-scope.ts";
import { appInstallations, apps, cartLines, carts, checkoutBlocks, checkouts, customerConsents, customers, orders, outbox, shopDomains, variants } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import type { ExecCtx } from "../governance/run.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { PLATFORM_ORG } from "../shop/platform-org.ts";
import { requestShop } from "../shop/resolve.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { marketingChoice } from "./consent.ts";
import { parseCheckoutBlocks } from "./blocks.ts";
import { placementReceipt, providerMetadata } from "./block-page.ts";
import { postProvider, resolveProviders } from "./block-provider.ts";
import { beginCheckout, deliver, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

const row = { enabled: true, order: 0, slot: "after_order_summary" };
const thanks = "thank_you_after_details";
const offer = { ...row, id: "offer", type: "upsell_offer", heading: "Add another size?", variantIds: ["11", "12"], ctaLabel: "Add" };
const smsContent = { type: "sms_opt_in", heading: "News", placeholder: "Mobile number",
  defaultCountry: "CA", ctaLabel: "Subscribe", consentCopy: "I agree to receive marketing texts.", listKey: "updates" };
const sms = { ...row, slot: thanks, id: "sms", ...smsContent };
const help = { ...row, slot: thanks, id: "help", type: "support_launcher", label: "Need help?", supportUrl: "https://shop.example/help" };
const key = "checkout-blocks-local-only-signature-key";
const origin = "https://checkout.example";
const appId = randomUUID();
const provider = { ...row, id: "reviews", source: "app", appId, endpointUrl: "https://reviews.example/blocks", timeoutMs: 800,
  fallbackBlock: { type: "quote_card", quote: "Great fit", attribution: "Sam" } };

test("interactive settings reject misplaced, unbounded and untrusted content, including split variants", () => {
  for (const bad of [
    { ...help, slot: row.slot }, { ...sms, slot: "order_status_after_details" },
    { ...help, supportUrl: "javascript:void(0)" }, { ...sms, consentCopy: "<input>" },
    { ...offer, variantIds: ["1", "2", "3", "4"] }, { ...offer, variantIds: ["11", "gid://shopify/ProductVariant/11"] },
    { ...offer, price: 1 }, { ...offer, customAttributes: [{ key: "_accepts_marketing", value: "true" }] },
    { ...provider, timeoutMs: 801 }, { ...provider, endpointUrl: "http://reviews.example" },
    { ...provider, fallbackBlock: { type: "support_launcher", label: "Help", supportUrl: help.supportUrl } },
    { ...row, id: "split", experiment: { experimentId: "support" }, variants: [
      { variantKey: "a", weight: 50, block: { type: "control_holdout" } },
      { variantKey: "b", weight: 50, block: { type: "support_launcher", label: "Help", supportUrl: help.supportUrl } },
    ] },
  ]) assert.throws(() => parseCheckoutBlocks([bad]), { status: 400 });
});

const storefront = "https://shop.example";
const internal = "http://127.0.0.1:4300";
const storefrontSettings = settingsFromEnv({ ARCHWAY_STOREFRONT_URL: storefront, ARCHWAY_PUBLIC_URL: internal });

function blockRequest(target: string, from: string | undefined, body: object, contentType = "application/json") {
  const headers = new Headers({ "content-type": contentType, "x-forwarded-host": "other.example" });
  if (from !== undefined) headers.set("origin", from);
  return new Request(target + "/checkouts/blocks", { method: "POST", headers, body: JSON.stringify(body) });
}

test("proxied offers require the signed shop's origin or the browser-facing request origin before writing a cart", async t => {
  const fixture = await testDatabase("blockproxy");
  t.after(() => fixture.drop());
  const { db } = fixture;
  for (const target of ["http://shop.example", "http://shop.example:443", internal]) {
    await t.test(target, async () => {
      const shop = await seedShop(db);
      const { orgId } = shop;
      const app = testApp(db, fakeDeps(new FakeStripe(), { paymentsShop: orgId, statusLinkSecret: key }));
      await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [offer] });
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const path = "/checkouts/cn/" + cart.token + "?key=" + cart.key;
      const html = await (await withOrg(orgId, () => app.request(target + path))).text();
      const proof = html.match(/data-offer="([^"]+)"/)?.[1];
      assert.ok(proof);
      const [checkout] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
      const body = { proof, token: cart.token, key: cart.key, sessionId: checkout.stripeSessionId };
      const settings = target === internal ? storefrontSettings : settingsFromEnv({});
      const post = (from?: string, type?: string) => withShopSettings(orgId, settings, () =>
        app.request(blockRequest(target, from, body, type)));
      for (const bad of [undefined, "null", "https://other.example", storefront + "/", storefront + ":8080"]) {
        assert.equal((await post(bad)).status, 403);
      }
      assert.equal((await post(storefront, "text/plain")).status, 403);
      const downgrade = blockRequest(target, target, body);
      downgrade.headers.set("x-forwarded-proto", "https");
      assert.equal((await app.request(downgrade)).status, 403);
      assert.equal((await db.select().from(cartLines).where(eq(cartLines.orgId, orgId))).length, 1);
      const response = await post(storefront, "application/json; charset=utf-8");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { checkoutUrl: storefront + path });
      assert.equal((await db.select().from(cartLines).where(eq(cartLines.orgId, orgId))).length, 2);
    });
  }
});

test("thank-you offers start a cart only when the receipt can open that checkout", async t => {
  const fixture = await testDatabase("blockreturn");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }));
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [{ ...offer, slot: thanks }] });
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_thanks_offer",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const page = await (await withOrg(orgId, () => app.request(storefront + "/orders/thanks?session_id=" + sessionId))).text();
  const proof = page.match(/data-offer="([^"]+)"/)?.[1];
  assert.ok(proof);
  const settings = settingsFromEnv({ ARCHWAY_CHECKOUT_URL: origin, ARCHWAY_STOREFRONT_URL: storefront });
  const post = (from: string) => withShopSettings(orgId, settings, () => app.request(blockRequest(from, from, { proof, sessionId })));
  const count = async () => (await db.select({ id: carts.id }).from(carts).where(eq(carts.orgId, orgId))).length;
  assert.equal((await post(storefront)).status, 403);
  assert.equal(await count(), 1);
  const response = await post(origin);
  assert.equal(response.status, 200);
  const url = new URL((await response.json()).checkoutUrl);
  assert.equal(url.origin, origin);
  assert.match(url.pathname, /^\/checkouts\/cn\//);
  assert.ok(url.searchParams.get("key"));
  assert.equal(await count(), 2);
});

test("concurrent offer adds and marketing saves both commit without a PostgreSQL deadlock", async t => {
  const fixture = await testDatabase("blocklocks");
  t.after(() => fixture.drop());
  const { db, pool } = fixture;
  const shop = await seedShop(db, { stockA: 10 });
  const { orgId } = shop;
  const app = testApp(db, fakeDeps(new FakeStripe(), { paymentsShop: orgId, statusLinkSecret: key }));
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [offer] });
  const waitForLocks = async (expected: number) => {
    const deadline = Date.now() + 4000;
    while (true) {
      const waiting = await pool.query("select pid from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0");
      if (waiting.rows.length >= expected) return;
      assert.ok(Date.now() < deadline, "expected both requests to queue behind the cart lock");
      await delay(10);
    }
  };
  for (let i = 0; i < 6; i++) {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const page = await app.request(origin + "/checkouts/cn/" + cart.token + "?key=" + cart.key);
    const proof = (await page.text()).match(/data-offer="([^"]+)"/)?.[1];
    assert.ok(proof);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.cartId, cart.id));
    const sessionId = checkout.stripeSessionId;
    const acceptsMarketing = i % 2 === 0;
    // Hold the cart until both requests queue. In the old order the save already owns the checkout,
    // so releasing the cart to the offer creates a cycle and one of these requests fails.
    const pending = await db.transaction(async tx => {
      await tx.select({ id: carts.id }).from(carts).where(eq(carts.id, cart.id)).for("update");
      const add = app.request(blockRequest(origin, origin, { proof, token: cart.token, key: cart.key, sessionId }));
      await waitForLocks(1);
      const save = app.request(origin + "/checkouts/cn/" + cart.token, {
        method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ sessionId, acceptsMarketing }),
      });
      await waitForLocks(2);
      return [add, save];
    });
    const responses = await Promise.all(pending);
    assert.deepEqual(responses.map(r => r.status), [200, 204]);
    const [savedCart] = await db.select().from(carts).where(eq(carts.id, cart.id));
    const [savedCheckout] = await db.select().from(checkouts).where(eq(checkouts.id, checkout.id));
    assert.equal(marketingChoice(savedCart.attributes), acceptsMarketing);
    assert.equal(marketingChoice(savedCheckout.attributes), acceptsMarketing);
    assert.equal((await db.select().from(cartLines).where(eq(cartLines.cartId, cart.id))).length, 2);
  }
  const stats = await pool.query("select deadlocks from pg_stat_database where datname = current_database()");
  assert.equal(Number(stats.rows[0].deadlocks), 0);
});

test("pending receipts keep support but withhold SMS until payment succeeds", async t => {
  const fixture = await testDatabase("blocks_pending");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }));
  await db.insert(shopDomains).values({ orgId, host: "shop.example", verified: true });
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [sms, help] });
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const args = { checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_pending_sms" };
  const receipt = async () => (await app.request(origin + "/orders/thanks?session_id=" + sessionId)).text();
  assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", sessionObject({ ...args, paymentStatus: "unpaid" })))).status, 200);
  const pending = await receipt();
  assert.match(pending, /payment is processing/);
  assert.doesNotMatch(pending, /data-sms=/);
  assert.match(pending, /data-checkout-block="help"/);
  assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.async_payment_succeeded", sessionObject(args)))).status, 200);
  assert.match(await receipt(), /data-sms=/);
});

test("SMS list assignments survive concurrent retries and keep existing global consent intact", async t => {
  const fixture = await testDatabase("blocklists");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }));
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [sms, { ...sms, id: "sales", listKey: "sales" }] });
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_lists",
  }));
  // The shared Stripe fixture dates events weeks ahead. Keep this order between the opt-in and opt-out.
  assert.equal((await deliver(app, orgId, { ...event, created: Math.floor(Date.now() / 1000) })).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  const customerId = order.customerId!;
  const beforeOrder = new Date(order.placedAt.getTime() - 1000);
  const decision = (state: "SUBSCRIBED" | "UNSUBSCRIBED", at: Date) => db.transaction(tx =>
    recordSmsConsentIn(tx, orgId, customerId, { state, optInLevel: "CONFIRMED_OPT_IN", consentUpdatedAt: at }, "admin", at));
  await db.update(customers).set({ phone: "+14165550100" }).where(eq(customers.id, customerId));
  await decision("SUBSCRIBED", beforeOrder);
  const page = await (await app.request(origin + "/orders/thanks?session_id=" + sessionId)).text();
  const proofs = [...page.matchAll(/data-sms="([^"]+)"/g)].map(m => m[1]);
  assert.equal(proofs.length, 2);
  const post = (proof: string) => app.request(blockRequest(origin, origin, { proof, sessionId, phone: "(416) 555-0100", consent: true }));
  const results = await Promise.all([...proofs, ...proofs, ...proofs].map(post));
  assert.ok(results.every(response => response.status === 200));
  const lists = async () => (await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "marketing/sms_opt_in"))))
    .map(row => (row.payload as { list_key: string }).list_key).sort();
  assert.deepEqual(await lists(), ["sales", "updates"]);
  const history = await db.select().from(customerConsents).where(and(eq(customerConsents.customerId, customerId), eq(customerConsents.channel, "sms")));
  assert.deepEqual(history.map(h => [h.state, h.optInLevel, h.source]), [["subscribed", "CONFIRMED_OPT_IN", "admin"]]);
  await decision("UNSUBSCRIBED", new Date());
  assert.equal((await post(proofs[0])).status, 409);
  assert.deepEqual(await lists(), ["sales", "updates"]);
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId));
  assert.equal(customer.smsMarketingState, "unsubscribed");
});

test("thank-you SMS opt-in deduplicates across opt-in level upgrades and allows fresh assignment after resubscribe", async t => {
  const fixture = await testDatabase("blocksms_epoch");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = await createApp(
    db,
    fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }),
    opsDepsFromEnv({}, db),
  );
  await db.insert(shopDomains).values({ orgId, host: "checkout.example", verified: true });
  const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Shop owner" });
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [sms] });

  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const paidEvent = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_sms_epoch",
  }));
  assert.equal((await deliver(app, orgId, { ...paidEvent, created: Math.floor(Date.now() / 1000) })).status, 200);

  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  const customerId = order.customerId!;
  const thanksHtml = await (await withOrg(orgId, () => app.request(origin + "/orders/thanks?session_id=" + sessionId))).text();
  const proof = thanksHtml.match(/data-sms="([^"]+)"/)?.[1];
  assert.ok(proof);

  const submitSms = () => app.request(blockRequest(origin, origin, {
    proof, sessionId, phone: "(416) 555-0100", consent: true,
  }));
  const updateConsent = (marketingState: "SUBSCRIBED" | "UNSUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" | "CONFIRMED_OPT_IN") =>
    app.request(`${origin}/admin/v1/orgs/${orgId}/customers/${customerId}/sms-marketing-consent`, {
      method: "PUT",
      headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" },
      body: JSON.stringify({ smsMarketingConsent: { marketingState, marketingOptInLevel }, source: "admin" }),
    });
  const listEvents = () => db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "marketing/sms_opt_in")));

  // 1. Initial Thank-You SMS opt-in subscribes customer (SINGLE_OPT_IN) and emits one list-assignment event.
  assert.equal((await submitSms()).status, 200);
  assert.equal((await listEvents()).length, 1);

  // 2. Unchanged replay stays deduplicated.
  assert.equal((await submitSms()).status, 200);
  assert.equal((await listEvents()).length, 1);

  // 3. Shop upgrades opt-in level (SINGLE_OPT_IN -> CONFIRMED_OPT_IN) while customer stays subscribed.
  await delay(5);
  assert.equal((await updateConsent("SUBSCRIBED", "CONFIRMED_OPT_IN")).status, 200);

  // Replays (serial and concurrent) within the same continuous subscription must NOT emit a duplicate event.
  const replays = await Promise.all([submitSms(), submitSms(), submitSms()]);
  assert.ok(replays.every(r => r.status === 200));
  assert.equal((await listEvents()).length, 1);

  // 4. Unsubscribing blocks old-receipt replay (409) without emitting any event.
  await delay(5);
  assert.equal((await updateConsent("UNSUBSCRIBED", "CONFIRMED_OPT_IN")).status, 200);
  assert.equal((await submitSms()).status, 409);
  assert.equal((await listEvents()).length, 1);

  // 5. Genuine resubscribe begins a new subscription epoch, so Thank-You list assignment runs once again.
  await delay(5);
  assert.equal((await updateConsent("SUBSCRIBED", "SINGLE_OPT_IN")).status, 200);
  assert.equal((await submitSms()).status, 200);
  assert.equal((await listEvents()).length, 2);

  // 6. Another opt-in level upgrade in the new epoch still deduplicates replays.
  await delay(5);
  assert.equal((await updateConsent("SUBSCRIBED", "CONFIRMED_OPT_IN")).status, 200);
  assert.equal((await submitSms()).status, 200);
  assert.equal((await listEvents()).length, 2);
});

test("reprice, replace the open payment, and require explicit paid-receipt SMS consent", async t => {
  const meta = { blockId: "offer", blockType: "upsell_offer" as const, slot: "after_order_summary" as const, sourceApp: appId, cartToken: "a".repeat(32) };
  const receipt = placementReceipt(meta, "this-checkout", key);
  assert.deepEqual(providerMetadata(receipt, "this-checkout", key), meta);
  assert.equal(providerMetadata(receipt, "another-checkout", key), undefined);
  assert.equal(providerMetadata(receipt + "a", "this-checkout", key), undefined);
  const fixture = await testDatabase("interactiveblocks");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }));
  await db.insert(shopDomains).values({ orgId, host: "shop.example", verified: true });
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [offer, sms, help] });
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
  const open = async () => {
    const res = await app.request(origin + "/checkouts/cn/" + cart.token + "?key=" + cart.key);
    assert.equal(res.status, 200);
    const [checkout] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.status, "open")));
    return { html: await res.text(), checkout, sessionId: checkout.stripeSessionId! };
  };
  const request = (input: object, from = origin) => blockRequest(origin, from, input);
  const post = (input: object, from = origin) => app.request(request(input, from));
  const first = await open();
  assert.doesNotMatch(first.html, /data-sms=|Need help/);
  assert.equal(first.html.match(/data-offer=/g)?.length, 1);
  const proof = first.html.match(/data-offer="([^"]+)"/)?.[1];
  assert.ok(proof);
  const add = { proof, token: cart.token, key: cart.key, sessionId: first.sessionId };
  const routed = request(add);
  assert.deepEqual(await requestShop(db, routed), { kind: "shop", orgId });
  assert.deepEqual(await routed.json(), add);
  assert.equal((await requestShop(db, request({ sessionId: "unknown" }))).kind, "refused");
  assert.equal((await post(add, "https://other.example")).status, 403);
  assert.equal((await post({ ...add, proof: proof + "x" })).status, 403);
  assert.equal((await post({ ...add, key: "wrong" })).status, 403);
  const variant = and(eq(variants.orgId, orgId), eq(variants.id, shop.A.id));
  await db.update(variants).set({ priceMinor: 2300n }).where(variant);
  assert.equal((await post(add)).status, 409);
  await db.update(variants).set({ priceMinor: 2000n }).where(variant);
  const attempts = await Promise.all([post(add), post(add)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
  const second = await open();
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(stripe.sessions.get(first.sessionId)?.status, "expired");
  assert.equal(second.checkout.totalMinor, first.checkout.totalMinor! + 2000n);
  assert.equal((await db.select().from(cartLines).where(eq(cartLines.orgId, orgId))).length, 2);
  assert.doesNotMatch(second.html, /data-offer=/);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: second.checkout.id, orgId, sessionId: second.sessionId, amountTotal: Number(second.checkout.totalMinor), paymentIntent: "pi_local_block",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const confirmation = await (await app.request(origin + "/orders/thanks?session_id=" + second.sessionId)).text();
  assert.match(confirmation, /https:\/\/shop.example\/help/);
  const smsProof = confirmation.match(/data-sms="([^"]+)"/)?.[1];
  assert.ok(smsProof);
  const form = { proof: smsProof, sessionId: second.sessionId, phone: "+14165550100", consent: true };
  assert.equal((await post({ ...form, consent: false })).status, 403);
  assert.equal((await post({ ...form, sessionId: first.sessionId })).status, 403);
  assert.equal((await post({ ...form, phone: "invalid" })).status, 422);
  for (const bad of [undefined, "null", "https://other.example", "http://checkout.example"]) {
    assert.equal((await app.request(blockRequest(origin, bad, form))).status, 403);
  }
  assert.equal((await db.select().from(customerConsents).where(eq(customerConsents.orgId, orgId))).length, 0);
  await db.update(customers).set({ phone: "+1 (416) 555-0100" }).where(eq(customers.orgId, orgId));
  assert.equal((await post({ ...form, phone: "+14165550199" })).status, 409);
  const getPhone = async () => (await db.select().from(customers).where(eq(customers.orgId, orgId)))[0].phone;
  assert.equal(await getPhone(), "+1 (416) 555-0100");
  assert.equal((await withShopSettings(orgId, storefrontSettings, () => app.request(blockRequest(internal, storefront, form)))).status, 200);
  assert.equal(await getPhone(), form.phone);
  assert.equal((await app.request(blockRequest("http://shop.example", storefront, form))).status, 200);
  assert.equal((await post(form)).status, 200);
  const decisions = await db.select().from(customerConsents).where(and(eq(customerConsents.orgId, orgId), eq(customerConsents.channel, "sms")));
  assert.deepEqual(decisions.map(d => d.state), ["subscribed"]);
  const events = await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "marketing/sms_opt_in")));
  assert.equal(events.length, 1);
  assert.equal((events[0].payload as Record<string, unknown>).list_key, "updates");
  assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId))).length, 1);
});

test("render accepts legacy or signed replies and authenticates even an empty response", async () => {
  const orgId = randomUUID();
  const app = { id: appId, clientId: "reviews", appUrl: provider.endpointUrl, secretVersion: 1, scopes: ["read_orders"] };
  const secret = clientSecretOf(key, orgId, appId, app.secretVersion);
  const now = Math.floor(Date.now() / 1000);
  function signed(body: string, timestamp = now) {
    const mac = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
    return { "X-Archway-Timestamp": String(timestamp), "X-Archway-Signature": "v1=" + mac };
  }
  const quote = { type: "quote_card", quote: "Très bien", attribution: "Taylor" };
  for (const raw of [JSON.stringify(quote, null, 2), null]) {
    const render = (headers: Record<string, string>) => postProvider(app, orgId, { key }, app.appUrl, {}, 800,
      async () => new Response(raw, { status: raw === null ? 204 : 200, headers: { "content-type": "application/json", ...headers } }));
    const expected = raw === null ? undefined : quote;
    const valid = signed(raw ?? "");
    assert.deepEqual(await render({}), expected);
    assert.deepEqual(await render(valid), expected);
    await assert.rejects(render(signed((raw ?? "") + " ")), /Invalid provider signature/);
    await assert.rejects(render(signed(raw ?? "", now - 301)), /Invalid provider signature/);
    await assert.rejects(render({ "X-Archway-Timestamp": String(now) }), /Invalid provider signature/);
    await assert.rejects(render({ "X-Archway-Signature": valid["X-Archway-Signature"] }), /Invalid provider signature/);
  }
});

test("provider signatures, experiment fallback and installation checks protect receipt actions", async t => {
  const fixture = await testDatabase("blockprovider");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }));
  const { checkout, sessionId, cart } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_provider",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  await db.insert(apps).values({ orgId, id: appId, legacyId: 100n, kind: "oauth", title: "Sample reviews", handle: "reviews",
    clientId: "sample-client", appUrl: "https://reviews.example", createdBy: "owner" });
  await db.insert(appInstallations).values({ orgId, id: randomUUID(), appId, legacyId: 101n, grantedScopes: ["read_orders"], installedBy: "owner" });
  const resolve = (transport: typeof fetch, input = provider) =>
    resolveProviders(db, { orgId, checkoutId: checkout.id }, parseCheckoutBlocks([input]), { key }, transport);
  let sent = "";
  const started = Math.floor(Date.now() / 1000);
  let headers = new Headers();
  const [result] = await resolve(async (_url, init) => {
    sent = String(init?.body);
    headers = new Headers(init?.headers);
    return Response.json({ type: "quote_card", quote: "Beautiful", attribution: "Taylor" });
  });
  const timestamp = headers.get("X-Archway-Timestamp");
  assert.ok(timestamp && /^\d+$/.test(timestamp));
  assert.ok(Number(timestamp) >= started && Number(timestamp) <= Math.floor(Date.now() / 1000));
  const secret = clientSecretOf(key, orgId, appId, 1);
  const mac = createHmac("sha256", secret).update(timestamp + ".").update(sent).digest("hex");
  assert.equal(headers.get("X-Archway-Signature"), "v1=" + mac);
  const body = JSON.parse(sent);
  assert.equal(body.slot, provider.slot);
  assert.equal(body.clientId, "sample-client");
  assert.equal(body.orgId, orgId);
  assert.equal(headers.get("X-Archway-Client-Id"), body.clientId);
  assert.equal(headers.get("X-Archway-Org-Id"), body.orgId);
  assert.ok(!sent.includes(cart.key) && !sent.includes(cart.token) && !sent.includes(sessionId));
  assert.equal(body.placementId, provider.id);
  assert.deepEqual(body.acceptedTypes, ["upsell_offer", "callout_banner", "control_holdout"]);
  assert.deepEqual(Object.keys(body).sort(), ["acceptedTypes", "cartLines", "cartToken", "clientId", "countryCode", "currencyCode", "orgId", "placementId", "slot", "subtotal"]);
  assert.ok("type" in result && result.type === "quote_card" && result.quote === "Beautiful");
  const fallback = async (transport: typeof fetch, input = provider) => {
    const [block] = await resolve(transport, input);
    assert.ok("type" in block && block.type === "quote_card" && block.quote === "Great fit");
  };
  await fallback(async () => Response.json({ type: "quote_card", quote: "<iframe>", attribution: "Taylor" }));
  await fallback(async () => Response.json({ type: "quote_card", slot: provider.slot, quote: "Nice", attribution: "Taylor" }));
  await fallback(async () => Response.json({ blocks: [{ type: "quote_card", quote: "Nice", attribution: "Taylor" }] }));
  await fallback(async (_url, init) => new Promise((_ok, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
  }), { ...provider, timeoutMs: 10 });
  await fallback(async () => new Response("bad gateway", { status: 502 }));
  let called = false;
  await fallback(async () => { called = true; return Response.json({}); }, { ...provider, endpointUrl: "https://elsewhere.example/blocks" });
  assert.equal(called, false);
  await t.test("duplicate experiments use the configured fallback or omit a placement in configuration order", async () => {
    const experiment = { experimentId: "reviews", variantKey: "test" };
    const serve = async () => Response.json({ type: "quote_card", quote: "Beautiful", attribution: "Taylor", experiment });
    const other = { ...provider, id: "other" };
    const none = { ...provider, id: "none", fallbackBlock: undefined };
    const placements = async (blocks: unknown[]) => resolveProviders(db, { orgId, checkoutId: checkout.id }, parseCheckoutBlocks(blocks), { key }, serve);
    const answers = await placements([provider, other, none]);
    assert.deepEqual(answers.map(b => [b.id, "type" in b && b.type === "quote_card" && b.quote, b.experiment?.experimentId]), [
      ["reviews", "Beautiful", "reviews"], ["other", "Great fit", undefined],
    ]);
    const control = { ...row, id: "control", type: "control_holdout", experiment };
    const collision = await placements([provider, control, none]);
    assert.deepEqual(collision.map(b => [b.id, b.experiment?.experimentId]), [["reviews", undefined], ["control", "reviews"]]);
  });

  // Without an app transport the configured fallback is still usable while the app is active.
  const dynamic = { ...provider, slot: thanks, fallbackBlock: smsContent };
  await db.insert(checkoutBlocks).values({ orgId, blocks: [dynamic], version: 1 });
  const receiptPage = async () => (await app.request(origin + "/orders/thanks?session_id=" + sessionId)).text();
  const priorProof = (await receiptPage()).match(/data-sms="([^"]+)"/)?.[1];
  assert.ok(priorProof);
  const submitPrior = () => app.request(blockRequest(origin, origin, { proof: priorProof, sessionId, phone: "+14165550100", consent: true }));
  await db.update(appInstallations).set({ grantedScopes: [] }).where(eq(appInstallations.orgId, orgId));
  assert.doesNotMatch(await receiptPage(), /data-sms=/);
  assert.equal((await submitPrior()).status, 403);
  await db.update(appInstallations).set({ grantedScopes: ["read_orders"] }).where(eq(appInstallations.orgId, orgId));
  // Once the app is removed, only non-interactive fallback content remains available.
  await db.update(appInstallations).set({ uninstalledAt: new Date() }).where(eq(appInstallations.orgId, orgId));
  assert.doesNotMatch(await receiptPage(), /data-sms=/);
  assert.equal((await submitPrior()).status, 403);
  const offerFallback = { ...provider, fallbackBlock: { type: "upsell_offer", variantIds: ["11"], ctaLabel: "Add", heading: "Another?" } };
  assert.deepEqual(await resolveProviders(db, { orgId, checkoutId: checkout.id }, parseCheckoutBlocks([offerFallback]), { key },
    async () => { called = true; return Response.json({}); }), []);
  await fallback(async () => { called = true; return Response.json({}); });
  assert.equal(called, false);
});

test("a platform app's provider requests carry the platform client id, sign with the platform secret and follow cm.platform_app.rotate_secret", async t => {
  const fixture = await testDatabase("blockprovider_platform");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: key }));
  const { checkout } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const platformKey = "checkout-blocks-platform-key-local-only";
  const executors = platformAppExecutors({ key, platformKey, allowInsecure: false, inline: false });
  const ctx = { db, orgId: PLATFORM_ORG, requestId: randomUUID(), requester: { kind: "person", id: "platform-admin", display: "Platform admin" } } as unknown as ExecCtx;
  const made = await executors["cm.platform_app.create"]!(ctx, { body: { handle: "platform-reviews", title: "Platform reviews", scopes: ["read_orders"], appUrl: "https://reviews.example" } });
  const platform = (made.body as { app: { id: string; clientId: string; version: number } }).app;
  const id = randomUUID();
  await db.insert(apps).values({ orgId, id, legacyId: 200n, kind: "oauth", title: "Platform reviews", handle: "platform-reviews",
    clientId: `plat_${platform.id}_${orgId}`, appUrl: "https://reviews.example", createdBy: "platform", platformAppId: platform.id });
  await db.insert(appInstallations).values({ orgId, id: randomUUID(), appId: id, legacyId: 201n, grantedScopes: ["read_orders"], installedBy: "platform" });
  const signed = async (keys: { key?: string; platformKey?: string }) => {
    let sent = "";
    let headers = new Headers();
    const [block] = await resolveProviders(db, { orgId, checkoutId: checkout.id }, parseCheckoutBlocks([{ ...provider, appId: id }]), keys, async (_url, init) => {
      sent = String(init?.body);
      headers = new Headers(init?.headers);
      return Response.json({ type: "quote_card", quote: "Beautiful", attribution: "Taylor" });
    });
    return { block, sent, headers };
  };
  const macOf = (secret: string, headers: Headers, sent: string) => "v1=" + createHmac("sha256", secret).update(`${headers.get("X-Archway-Timestamp")}.${sent}`).digest("hex");

  const first = await signed({ key, platformKey });
  assert.equal(first.headers.get("X-Archway-Client-Id"), platform.clientId, "the app knows itself by the platform's client id");
  assert.equal(JSON.parse(first.sent).clientId, platform.clientId);
  assert.equal(first.headers.get("X-Archway-Signature"), macOf(platformClientSecretOf(platformKey, platform.id, 1), first.headers, first.sent));
  assert.notEqual(first.headers.get("X-Archway-Signature"), macOf(clientSecretOf(key, orgId, id, 1), first.headers, first.sent), "never the shop key's derivation");

  const rotated = await executors["cm.platform_app.rotate_secret"]!(ctx, { handle: "platform-reviews", expectedVersion: platform.version });
  const next = (rotated as { once?: { clientSecret?: string } }).once?.clientSecret;
  assert.equal(next, platformClientSecretOf(platformKey, platform.id, 2));
  const second = await signed({ key, platformKey });
  assert.equal(second.headers.get("X-Archway-Signature"), macOf(next!, second.headers, second.sent), "the rotated secret signs the next request");

  // A server that holds only the deployment key (no shop signing key) still asks a platform app, signed with the platform secret (P1/P2-3).
  const platformOnly = await signed({ key: undefined, platformKey });
  assert.equal(platformOnly.headers.get("X-Archway-Client-Id"), platform.clientId);
  assert.equal(platformOnly.headers.get("X-Archway-Signature"), macOf(platformClientSecretOf(platformKey, platform.id, 2), platformOnly.headers, platformOnly.sent));
  assert.ok("type" in platformOnly.block && platformOnly.block.type === "quote_card" && platformOnly.block.quote === "Beautiful", "the provider's block, not the fallback");

  // Without the deployment key a platform app's request cannot be signed: the configured fallback shows and nothing is sent.
  const unsigned = await signed({ key });
  assert.equal(unsigned.sent, "");
  assert.ok("type" in unsigned.block && unsigned.block.type === "quote_card" && unsigned.block.quote === "Great fit");
});
