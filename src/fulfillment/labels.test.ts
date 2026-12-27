// Shipping labels (db/0833, src/fulfillment/labels.ts) through the admin API, against local mocks of ShipEngine and EasyPost
// (src/fulfillment/label-test-support.ts): quotes, purchases in each format, the fulfilment's tracking, voids, retries under the same reference, a
// provider that took the money and did not say so, unreadable and unsafe answers, return labels, the API key's absence everywhere, and RLS.
import assert from "node:assert/strict";
import { returnClient } from "../admin-graphql/return-test-support.ts";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orders, shippingLabels } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { expandSettings, useSettingsSource } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { startLabelProviders } from "./label-test-support.ts";
import type { LabelProvider } from "./label-test-support.ts";
import { buyInput, buyShippingLabel, listOrderLabels, quoteInput, voidShippingLabel } from "./labels.ts";

const providers = await startLabelProviders();
after(() => providers.close());
const rateOptions = { baseUrls: providers.baseUrls };

describe("input", () => {
  const orderId = randomUUID();
  test("a purchase names its order and a quoted rate or a carrier service; unknown fields, a bad format or a misplaced id are refused", () => {
    assert.deepEqual(buyInput({ orderId, rateId: "se-rate-1", shipmentId: "se-shp-1" }), { orderId, direction: "outbound", format: "pdf", rateId: "se-rate-1", shipmentId: "se-shp-1" });
    assert.deepEqual(buyInput({ orderId, carrierCode: "usps", serviceCode: "Priority", format: "zpl", parcel: { weightGrams: 500 } }),
      { orderId, direction: "outbound", format: "zpl", carrierCode: "usps", serviceCode: "Priority", parcel: { weightGrams: 500 } });
    for (const [body, field] of [
      [{ orderId }, "rateId"], [{ rateId: "r" }, "orderId"], [{ orderId, rateId: "r", format: "gif" }, "format"], [{ orderId, rateId: "r", address: "1 Main St" }, "address"],
      [{ orderId, rateId: "r", returnId: randomUUID() }, "returnId"], [{ orderId, rateId: "bad id with spaces" }, "rateId"], [{ orderId, rateId: "r", parcel: { weightGrams: 0 } }, "parcel"],
    ] as const) {
      assert.throws(() => buyInput(body), (e: any) => e.status === 400 && e.field?.[0] === field, JSON.stringify(body));
    }
    assert.throws(() => quoteInput({ direction: "return" }), (e: any) => e.status === 400 && e.field?.[0] === "returnId");
    assert.throws(() => quoteInput({ direction: "sideways" }), (e: any) => e.status === 400 && e.field?.[0] === "direction");
  });
});

describe("shipping labels through the admin API", () => {
  let w: OrderWorld;
  const settingsOf = new Map<string, ShopSettings>();
  const logs: string[] = [];
  const keys: string[] = [];
  let restoreSettings: () => void;
  let restoreLog: () => void;

  before(async () => {
    w = await orderWorld("ship_labels", { rateOptions });
    restoreSettings = useSettingsSource((orgId) => settingsOf.get(orgId) ?? expandSettings({}));
    restoreLog = setLogSink((line) => logs.push(line));
    await w.t.pool.query(`update base.cm__locations set address = '{"address1":"500 King St W","city":"Toronto","provinceCode":"ON","zip":"M5V 1L9","countryCode":"CA"}' where org_id = $1`, [w.shop.orgId]);
    await w.t.pool.query("update base.cm__variants set weight_grams = 250, length_mm = 300, width_mm = 200, height_mm = 40 where org_id = $1", [w.shop.orgId]);
  });
  after(async () => {
    restoreLog();
    restoreSettings();
    await w.done();
  });

  /** A new account at the provider, made the shop's label provider. */
  function use(provider: LabelProvider) {
    const account = providers.account(provider);
    keys.push(account.key);
    settingsOf.set(w.shop.orgId, expandSettings(provider === "shipengine"
      ? { "shipping.rateProvider": "shipengine", "shipping.shipengineApiKey": account.key, "shipping.rateCarrierIds": "se-usps" }
      : { "shipping.rateProvider": "easypost", "shipping.easypostApiKey": account.key }));
    return account;
  }
  const refused = async (method: string, path: string, body: unknown, status: number, code: string) => {
    const res = await w.admin(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    assert.equal(res.json.userErrors?.[0]?.code, code, JSON.stringify(res.json));
    return res.json;
  };
  const row = async (id: string) => (await w.t.pool.query("select * from base.cm__shipping_labels where id = $1", [id])).rows[0] as Json;
  const fulfilled = async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { fulfillment } = await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: false }, 201);
    return { order, fulfillment };
  };
  const quote = async (number: number, body: Json = {}) => w.ok("POST", `/orders/${number}/shipping-labels/rates`, body);

  test("a shop with no label provider: the list says so, a quote and a purchase are refused, and nothing is stored", async () => {
    settingsOf.delete(w.shop.orgId);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.deepEqual(await w.ok("GET", `/orders/${order.number}/shipping-labels`, undefined), { labels: [], providerConfigured: false, provider: null });
    await refused("POST", `/orders/${order.number}/shipping-labels/rates`, {}, 409, "LABEL_PROVIDER_NOT_CONFIGURED");
    await refused("POST", `/orders/${order.number}/shipping-labels`, { rateId: "r1" }, 409, "LABEL_PROVIDER_NOT_CONFIGURED");
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__shipping_labels")).rows[0].n, 0);
  });

  for (const provider of ["shipengine", "easypost"] as const) {
    describe(provider, () => {
      test("quote, buy pdf, zpl and png labels, the fulfilment gets the tracking, the file URL is kept; a void, a double void, a shipped parcel", async () => {
        const account = use(provider);
        const { order, fulfillment } = await fulfilled();
        const quoted = await quote(order.number, { fulfillmentId: fulfillment.id });
        assert.equal(quoted.provider, provider);
        assert.equal(quoted.reference, `out:${fulfillment.id}:1`);
        assert.deepEqual(quoted.rates.map((r: Json) => [r.amountMinor, r.currency]), [[610, "CAD"], [945, "CAD"]], "cheapest first, in the order's currency");
        const [cheap] = quoted.rates;

        const bought = await w.ok("POST", `/orders/${order.number}/shipping-labels`, {
          fulfillmentId: fulfillment.id, rateId: cheap.rateId, shipmentId: cheap.shipmentId, format: "pdf", serviceName: cheap.serviceName,
        }, 201);
        assert.equal(bought.reused, false);
        const label = bought.label;
        assert.equal(label.status, "purchased");
        assert.equal(label.reference, `out:${fulfillment.id}:1`);
        assert.equal(label.format, "pdf");
        assert.equal(label.direction, "outbound");
        assert.equal(label.costMinor, "610");
        assert.equal(label.currency, "CAD");
        assert.match(label.labelUrl, /^https:\/\/labels\.example\/.+\.pdf$/);
        assert.ok(label.trackingNumber);
        assert.equal(account.state.purchases, 1);
        const stored = await row(label.id);
        assert.equal(stored.label_url, label.labelUrl);
        assert.equal(stored.provider_rate_id, cheap.rateId);

        // The fulfilment now carries the label's tracking, through the fulfilment update and its topic.
        const [f] = (await w.t.pool.query("select tracking_number, tracking_company from base.cm__fulfillments where id = $1", [fulfillment.id])).rows;
        assert.equal(f.tracking_number, label.trackingNumber);
        assert.ok((await w.events("fulfillments/update")).some((p) => p.fulfillmentId === fulfillment.id && p.trackingChanged === true && p.tracking_number === label.trackingNumber));

        // Asking again for the same target buys nothing: the label it has is the answer.
        const again = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { fulfillmentId: fulfillment.id, rateId: cheap.rateId, shipmentId: cheap.shipmentId, format: "pdf" }, 201);
        assert.equal(again.reused, true);
        assert.equal(again.label.id, label.id);
        assert.equal(account.state.purchases, 1);

        // The whole order is not another target while its fulfillment has a live label: that would buy its postage twice.
        const zplRate = (await quote(order.number)).rates[1];
        await refused("POST", `/orders/${order.number}/shipping-labels`, { rateId: zplRate.rateId, shipmentId: zplRate.shipmentId, format: "zpl" }, 409, "LABEL_TARGET_OVERLAP");
        assert.equal(account.state.purchases, 1);
        // Another order, for the whole order: a zpl label. A third: a png label.
        const second = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const zplRate2 = (await quote(second.number)).rates[1];
        const zpl = (await w.ok("POST", `/orders/${second.number}/shipping-labels`, { rateId: zplRate2.rateId, shipmentId: zplRate2.shipmentId, format: "zpl" }, 201)).label;
        assert.equal(zpl.reference, `out:${second.id}:1`);
        assert.equal(zpl.format, "zpl");
        assert.match(zpl.labelUrl, /\.zpl$/);
        const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const pngRate = (await quote(other.number)).rates[0];
        const png = (await w.ok("POST", `/orders/${other.number}/shipping-labels`, { rateId: pngRate.rateId, shipmentId: pngRate.shipmentId, format: "png" }, 201)).label;
        assert.equal(png.format, "png");
        assert.match(png.labelUrl, /\.png$/);
        assert.equal(account.state.purchases, 3);
        const listed = await w.ok("GET", `/orders/${order.number}/shipping-labels`, undefined);
        assert.deepEqual([listed.providerConfigured, listed.provider], [true, provider]);
        assert.deepEqual(listed.labels.map((l: Json) => l.id), [label.id]);

        // A void gives the postage back; a second one is answered from the row, with no provider call.
        const voided = await w.ok("POST", `/shipping-labels/${label.id}/void`, {});
        assert.equal(voided.label.status, "voided");
        assert.ok(voided.label.voidedAt);
        assert.equal(account.state.voids, 1);
        const calls = account.state.requests.length;
        assert.equal((await w.ok("POST", `/shipping-labels/${label.id}/void`, {})).label.status, "voided");
        assert.equal(account.state.requests.length, calls, "a voided label is not asked about again");
        // Its reference is spent: the target's next label is quoted and bought under the next one.
        assert.equal((await quote(order.number, { fulfillmentId: fulfillment.id })).reference, `out:${fulfillment.id}:2`);

        // A parcel the carrier has scanned cannot be voided: 409, and the label stays purchased.
        account.state.shipped = true;
        await refused("POST", `/shipping-labels/${png.id}/void`, {}, 409, "LABEL_ALREADY_SHIPPED");
        assert.equal((await row(png.id)).status, "purchased");
        account.state.shipped = false;
        assert.deepEqual(await w.violations(), []);
      });

      test("a provider that took the money and did not say so: pending with the error, then the retry gets the label it sold and buys nothing more", async () => {
        const account = use(provider);
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const [rate] = (await quote(order.number)).rates;
        account.state.nextPurchase = "paid_then_500";
        const failed = await refused("POST", `/orders/${order.number}/shipping-labels`, { rateId: rate.rateId, shipmentId: rate.shipmentId }, 502, "LABEL_PROVIDER_ERROR");
        assert.equal(JSON.stringify(failed).includes(account.key), false);
        assert.equal(account.state.purchases, 1);
        const [pending] = (await w.t.pool.query("select * from base.cm__shipping_labels where order_id = $1", [order.id])).rows;
        assert.equal(pending.status, "pending");
        assert.equal(pending.reference, `out:${order.id}:1`);
        assert.equal(pending.provider_rate_id, rate.rateId);
        assert.match(pending.last_error, /\[redacted\]/, "the provider's error quoted the key: it is kept redacted");
        const [request] = (await w.t.pool.query("select status from base.cm__gov_requests where org_id = $1 and action = 'cm.shipping_label.buy' order by created_at desc limit 1", [w.shop.orgId])).rows;
        assert.equal(request.status, "outcome_unknown");

        const retried = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { rateId: rate.rateId, shipmentId: rate.shipmentId }, 201);
        assert.equal(retried.label.id, pending.id);
        assert.equal(retried.label.status, "purchased");
        assert.equal(retried.label.reference, pending.reference);
        assert.equal(retried.label.lastError, null);
        assert.equal(account.state.purchases, 1, "the retry found the label under its reference and paid for nothing");
      });

      test("a provider that is down before buying: the label stays pending; the retry asks again under the same reference with the persisted rate pair; one in flight is a 409", async () => {
        const account = use(provider);
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const [first, second] = (await quote(order.number)).rates;
        account.state.nextPurchase = "down";
        await refused("POST", `/orders/${order.number}/shipping-labels`, { rateId: first.rateId, shipmentId: first.shipmentId }, 502, "LABEL_PROVIDER_ERROR");
        assert.equal(account.state.purchases, 0);
        const [pending] = (await w.t.pool.query("select * from base.cm__shipping_labels where order_id = $1", [order.id])).rows;
        assert.deepEqual([pending.status, pending.provider_rate_id, pending.provider_shipment_id], ["pending", first.rateId, first.shipmentId]);

        // A pending label with no error, touched just now, is a purchase still waiting on the provider.
        await w.t.pool.query("update base.cm__shipping_labels set last_error = null, updated_at = now() where id = $1", [pending.id]);
        await refused("POST", `/orders/${order.number}/shipping-labels`, { rateId: first.rateId, shipmentId: first.shipmentId }, 409, "LABEL_PURCHASE_IN_PROGRESS");
        await w.t.pool.query("update base.cm__shipping_labels set updated_at = now() - interval '3 minutes' where id = $1", [pending.id]);

        // The retry names the other rate; the label is still bought with the rate pair it was claimed with, under its reference.
        const before = account.state.requests.length;
        const done = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { rateId: second.rateId, shipmentId: second.shipmentId }, 201);
        assert.equal(done.label.id, pending.id);
        assert.equal(done.label.reference, `out:${order.id}:1`);
        assert.equal(done.label.costMinor, "610");
        assert.equal(account.state.purchases, 1);
        const purchase = account.state.requests.slice(before).find((r) => r.method === "POST" && /\/(labels\/rates\/|buy$)/.test(r.path))!;
        if (provider === "shipengine") {
          assert.equal(purchase.path, `/v1/labels/rates/${first.rateId}`);
          assert.equal(purchase.body.external_label_id, `out:${order.id}:1`);
        } else {
          assert.equal(purchase.path, `/v2/shipments/${first.shipmentId}/buy`);
          assert.equal(purchase.body.rate.id, first.rateId);
        }
      });

      test("bought but unreadable: kept as purchased_unreadable with its label id, then read back with getLabel and nothing bought again", async () => {
        const account = use(provider);
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const [rate] = (await quote(order.number)).rates;
        account.state.unreadableNext = true;
        const first = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { rateId: rate.rateId, shipmentId: rate.shipmentId, format: "png" }, 201);
        assert.equal(first.label.status, "purchased_unreadable");
        assert.ok(first.label.providerLabelId);
        assert.equal(first.label.costMinor, null);
        assert.equal(account.state.purchases, 1);
        const read = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { resumeLabelId: first.label.id }, 201);
        assert.equal(read.reused, true);
        assert.equal(read.label.id, first.label.id);
        assert.equal(read.label.status, "purchased");
        assert.equal(read.label.costMinor, "610");
        assert.equal(account.state.purchases, 1);
      });

      test("a label with no file is kept with no labelUrl and not bought again; a javascript: or data: file URL never reaches the database", async () => {
        const account = use(provider);
        for (const mode of ["none", "javascript", "data"] as const) {
          account.state.labelUrl = mode;
          const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
          const [rate] = (await quote(order.number)).rates;
          const body = { rateId: rate.rateId, shipmentId: rate.shipmentId, format: "png" };
          const bought = await w.ok("POST", `/orders/${order.number}/shipping-labels`, body, 201);
          assert.equal(bought.label.status, "purchased", mode);
          assert.equal(bought.label.labelUrl, null, mode);
          assert.equal((await row(bought.label.id)).label_url, null, mode);
          const purchases = account.state.purchases;
          assert.equal((await w.ok("POST", `/orders/${order.number}/shipping-labels`, body, 201)).reused, true, mode);
          assert.equal(account.state.purchases, purchases, mode);
        }
        const unsafe = await w.t.pool.query("select id from base.cm__shipping_labels where label_url !~ '^https://' or tracking_url !~ '^https://'");
        assert.deepEqual(unsafe.rows, []);
      });

      test("a purchase the provider refused charged nothing: failed (422), and the next one is bought under a new reference", async () => {
        const account = use(provider);
        const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        const [rate] = (await quote(order.number)).rates;
        account.state.nextPurchase = "refused";
        await refused("POST", `/orders/${order.number}/shipping-labels`, { rateId: rate.rateId, shipmentId: rate.shipmentId }, 422, "LABEL_REJECTED");
        const [failed] = (await w.t.pool.query("select status, reference from base.cm__shipping_labels where order_id = $1", [order.id])).rows;
        assert.deepEqual(failed, { status: "failed", reference: `out:${order.id}:1` });
        const next = await quote(order.number);
        assert.equal(next.reference, `out:${order.id}:2`);
        const bought = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { rateId: next.rates[0].rateId, shipmentId: next.rates[0].shipmentId }, 201);
        assert.equal(bought.label.reference, `out:${order.id}:2`);
        assert.equal(account.state.purchases, 1);
        await refused("POST", `/shipping-labels/${(await w.t.pool.query("select id from base.cm__shipping_labels where order_id = $1 and status = 'failed'", [order.id])).rows[0].id}/void`, {}, 409, "LABEL_NOT_VOIDABLE");
      });

      test("a prepaid return label for an open return: it ships from the customer back to the shop", async () => {
        const account = use(provider);
        const { order } = await fulfilled();
        const [line] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id])).rows;
        const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
        let body: Json;
        if (provider === "shipengine") {
          const quoted = await quote(order.number, { direction: "return", returnId: ret.id });
          assert.equal(quoted.reference, `ret:${ret.id}:1`);
          body = { rateId: quoted.rates[0].rateId, shipmentId: quoted.rates[0].shipmentId };
        } else {
          // An EasyPost return shipment is made a return when it is made (the adapter's contract): bought directly from a carrier service.
          body = { carrierCode: "usps", serviceCode: "Priority" };
        }
        const bought = await w.ok("POST", `/returns/${ret.id}/shipping-label`, body, 201);
        assert.equal(bought.label.direction, "return");
        assert.equal(bought.label.returnId, ret.id);
        await refused("POST", `/returns/${ret.id}/cancel`, {}, 409, "INVALID_STATE");
        assert.equal((await row(bought.label.id)).status, "purchased");
        assert.equal(bought.label.reference, `ret:${ret.id}:1`);
        await w.ok("POST", `/returns/${ret.id}/shipping-label`, body, 201);
        const events = await w.events("shipping_labels/return_purchased");
        assert.deepEqual(events.filter((p) => p.id === bought.label.id), [{ id: bought.label.id }]);
        assert.equal(bought.label.status, "purchased");
        await settleBackgroundEmails();
        await deliverEmails(w.db, w.email);
        const notices = w.mailbox.sent.filter(m => m.to === order.email && /Return label/.test(m.subject));
        assert.equal(notices.length, 1);
        assert.ok(notices[0].text.includes(bought.label.labelUrl));
        assert.ok(notices[0].text.includes(bought.label.trackingNumber));
        const sent = account.state.requests.find((r) => r.method === "POST" && (r.path.startsWith("/v1/labels/rates/") || r.path === "/v2/shipments" && r.body.shipment?.is_return))!;
        assert.ok(provider === "shipengine" ? sent.body.is_return_label === true : sent.body.shipment.is_return === true);
        if (provider === "easypost") {
          assert.equal(sent.body.shipment.from_address.city, "Toronto");
          assert.equal(sent.body.shipment.to_address.street1, "500 King St W", "the shop's location is where it goes back to");
        }
        // A return of another order is not this order's.
        const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
        await refused("POST", `/orders/${other.number}/shipping-labels`, { direction: "return", returnId: ret.id, ...body }, 400, "INVALID");
      });
    });
  }

  /** The provider's label purchase calls so far (made or refused), as opposed to quotes and reads. */
  const purchaseCalls = (account: { state: { requests: { method: string; path: string; body: Json }[] } }) =>
    account.state.requests.filter((r) => r.method === "POST" && (/^\/v1\/labels\/rates\//.test(r.path) || r.path === "/v1/labels" || /\/buy$/.test(r.path))).length;
  const buyFor = async (order: { number: number }, target: Json = {}) => {
    const [rate] = (await quote(order.number, target)).rates;
    return { ...target, rateId: rate.rateId, shipmentId: rate.shipmentId };
  };
  const tracking = async (fulfillmentId: string) =>
    (await w.t.pool.query("select tracking_number, tracking_company, tracking_url, version from base.cm__fulfillments where id = $1", [fulfillmentId])).rows[0] as Json;

  test("an order's outbound postage is bought for the whole order or per fulfillment, never both; each fulfillment of a split shipment gets its own", async () => {
    const account = use("shipengine");
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id])).rows;
    const ship = async () => (await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: false, lines: [{ orderLineId: line.id, quantity: 1 }] }, 201)).fulfillment;
    const [f1, f2] = [await ship(), await ship()];
    const buy = async (target: Json, status = 201) => (await w.ok("POST", `/orders/${order.number}/shipping-labels`, await buyFor(order, target), status)).label;
    const overlap = async (target: Json) => refused("POST", `/orders/${order.number}/shipping-labels`, await buyFor(order, target), 409, "LABEL_TARGET_OVERLAP");

    const l1 = await buy({ fulfillmentId: f1.id });
    const l2 = await buy({ fulfillmentId: f2.id });
    assert.deepEqual([l1.status, l2.status], ["purchased", "purchased"], "two fulfillments of one order each get a label");
    await overlap({});
    await w.ok("POST", `/shipping-labels/${l1.id}/void`, {});
    await overlap({}); // f2's label is still live
    await w.ok("POST", `/shipping-labels/${l2.id}/void`, {});
    assert.equal(purchaseCalls(account), 2);

    const whole = await buy({});
    assert.equal(whole.fulfillmentId, null);
    await overlap({ fulfillmentId: f1.id });
    await overlap({ fulfillmentId: f2.id });
    assert.equal(purchaseCalls(account), 3, "a refused overlap asks the provider nothing");
    await w.ok("POST", `/shipping-labels/${whole.id}/void`, {});
    assert.equal((await buy({ fulfillmentId: f1.id })).reference, `out:${f1.id}:2`, "after the void the fulfillment buys again");
    assert.equal(purchaseCalls(account), 4);
    const live = (await w.t.pool.query("select fulfillment_id from base.cm__shipping_labels where order_id = $1 and status in ('pending', 'purchased', 'purchased_unreadable')", [order.id])).rows;
    assert.deepEqual(live, [{ fulfillment_id: f1.id }]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a cancelled order, a cancelled fulfillment and a closed return get no label (409), and the provider is never asked to buy", async () => {
    const account = use("shipengine");
    // The order is cancelled after its rate was quoted: the purchase (an approval run late, or a retry) is refused under the order's lock.
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const body = await buyFor(order);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    await refused("POST", `/orders/${order.number}/shipping-labels`, body, 409, "ORDER_CANCELLED");
    await refused("POST", `/orders/${order.number}/shipping-labels/rates`, {}, 409, "ORDER_CANCELLED");
    await refused("POST", `/orders/${order.number}/shipping-labels`, { carrierCode: "usps", serviceCode: "usps_priority_mail" }, 409, "ORDER_CANCELLED");

    const { order: shipped, fulfillment } = await fulfilled();
    const toFulfillment = await buyFor(shipped, { fulfillmentId: fulfillment.id });
    await w.ok("POST", `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: fulfillment.version });
    await refused("POST", `/orders/${shipped.number}/shipping-labels`, toFulfillment, 409, "FULFILLMENT_NOT_ACTIVE");
    await refused("POST", `/orders/${shipped.number}/shipping-labels/rates`, { fulfillmentId: fulfillment.id }, 409, "FULFILLMENT_NOT_ACTIVE");

    const { order: returned } = await fulfilled();
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [returned.id])).rows;
    const { return: ret } = await w.ok("POST", `/orders/${returned.number}/returns/create`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
    await w.ok("POST", `/returns/${ret.id}/close`, {});
    await refused("POST", `/orders/${returned.number}/shipping-labels/rates`, { direction: "return", returnId: ret.id }, 409, "RETURN_NOT_OPEN");

    assert.equal(purchaseCalls(account), 0);
    assert.equal(account.state.purchases, 0);
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__shipping_labels where order_id = any($1)", [[order.id, shipped.id, returned.id]])).rows[0].n, 0);
  });

  test("a requested return can send a prepaid label, and removal stops a late retry", async () => {
    use("easypost");
    const { order } = await fulfilled();
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id])).rows;
    const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }],
    }, 201);
    assert.equal(ret.status, "REQUESTED");
    const { label } = await w.ok("POST", `/returns/${ret.id}/shipping-label`, { carrierCode: "usps", serviceCode: "Priority" }, 201);
    const notices = () => w.mailbox.sent.filter(m => m.to === order.email && /Return label/.test(m.subject));
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
    assert.equal(notices().length, 1);
    assert.ok(notices()[0].text.includes(label.labelUrl));
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    const result = await returnClient(() => w)(`mutation($id:ID!, $line:ID!) {
      removeFromReturn(returnId:$id,returnLineItems:[{returnLineItemId:$line,quantity:1}]) {
        return { status } userErrors { message }
      }
    }`, { id: ret.admin_graphql_api_id, line: "gid://shopify/ReturnLineItem/" + ret.returnLineItems[0].id }, "remove-after-label");
    assert.deepEqual(result.removeFromReturn.userErrors, []);
    assert.equal(result.removeFromReturn.return.status, "CLOSED");
    const late = await w.t.pool.query(`insert into base.cm__outbox (org_id,id,topic,payload)
      select org_id,gen_random_uuid(),topic,payload from base.cm__outbox
      where org_id=$1 and topic='shipping_labels/return_purchased' and payload->>'id'=$2`, [w.shop.orgId, label.id]);
    assert.equal(late.rowCount, 1);
    await deliverEmails(w.db, w.email);
    assert.equal(notices().length, 1);
  });

  test("a declined return gets no prepaid label (409 RETURN_NOT_OPEN), from a rate or a carrier service, and the provider is never asked to buy", async () => {
    const account = use("shipengine");
    const { order } = await fulfilled();
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id])).rows;
    const asked = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }] }, 201);
    const ret = asked.return;
    await w.ok("POST", `/returns/${ret.id}/decline`, { declineReason: "OTHER", expectedVersion: ret.version });
    assert.equal((await w.t.pool.query("select status from base.cm__returns where id = $1", [ret.id])).rows[0].status, "declined");
    await refused("POST", `/returns/${ret.id}/shipping-label`, { carrierCode: "usps", serviceCode: "usps_priority_mail" }, 409, "RETURN_NOT_OPEN");
    await refused("POST", `/returns/${ret.id}/shipping-label`, { rateId: "se-rate-stale", shipmentId: "se-shp-stale" }, 409, "RETURN_NOT_OPEN");
    assert.equal(purchaseCalls(account), 0);
    assert.equal(account.state.purchases, 0);
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__shipping_labels where return_id = $1", [ret.id])).rows[0].n, 0);
  });

  test("a label left pending (the provider may have charged) is settled after its order or fulfillment is cancelled, then voided; new postage there is still refused", async () => {
    const account = use("shipengine");
    // The whole order, from a quoted rate: the provider is down, the label stays pending with the error, and the order is cancelled.
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const body = await buyFor(order);
    account.state.nextPurchase = "down";
    await refused("POST", `/orders/${order.number}/shipping-labels`, body, 502, "LABEL_PROVIDER_ERROR");
    const [pending] = (await w.t.pool.query("select * from base.cm__shipping_labels where order_id = $1", [order.id])).rows;
    assert.equal(pending.status, "pending");
    assert.ok(pending.last_error);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });

    await refused("POST", `/orders/${order.number}/shipping-labels`, { resumeLabelId: randomUUID() }, 409, "LABEL_NOT_ACTIVE");
    // The retry settles that label under its own reference and rate pair: it is the label, not new postage.
    const settled = await w.ok("POST", `/orders/${order.number}/shipping-labels`, { resumeLabelId: pending.id }, 201);
    assert.deepEqual([settled.label.id, settled.label.status, settled.label.reference, settled.label.lastError], [pending.id, "purchased", pending.reference, null]);
    assert.equal(account.state.purchases, 1);
    assert.equal((await w.ok("POST", `/shipping-labels/${pending.id}/void`, {})).label.status, "voided");
    assert.equal(account.state.voids, 1);
    // With no live label left, the cancelled order gets no new postage: 409, and the provider is not asked.
    let calls = purchaseCalls(account);
    await refused("POST", `/orders/${order.number}/shipping-labels`, body, 409, "ORDER_CANCELLED");
    await refused("POST", `/orders/${order.number}/shipping-labels`, { carrierCode: "usps", serviceCode: "usps_priority_mail" }, 409, "ORDER_CANCELLED");
    assert.equal(purchaseCalls(account), calls);

    // A prepaid return label: pending, then the return is closed. The retry settles it through the return's own route, and it is voided.
    const { order: returned } = await fulfilled();
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [returned.id])).rows;
    const { return: ret } = await w.ok("POST", `/orders/${returned.number}/returns/create`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
    const [returnRate] = (await quote(returned.number, { direction: "return", returnId: ret.id })).rates;
    const returnBody = { rateId: returnRate.rateId, shipmentId: returnRate.shipmentId };
    account.state.nextPurchase = "down";
    await refused("POST", `/returns/${ret.id}/shipping-label`, returnBody, 502, "LABEL_PROVIDER_ERROR");
    await refused("POST", `/returns/${ret.id}/cancel`, {}, 409, "INVALID_STATE");
    await w.ok("POST", `/returns/${ret.id}/close`, {});
    const [owed] = (await w.t.pool.query("select * from base.cm__shipping_labels where return_id = $1", [ret.id])).rows;
    assert.equal(owed.status, "pending");
    const back = await w.ok("POST", `/returns/${ret.id}/shipping-label`, { resumeLabelId: owed.id }, 201);
    assert.deepEqual([back.label.id, back.label.status, back.label.reference], [owed.id, "purchased", `ret:${ret.id}:1`]);
    assert.equal((await w.ok("POST", `/shipping-labels/${owed.id}/void`, {})).label.status, "voided");
    calls = purchaseCalls(account);
    await refused("POST", `/returns/${ret.id}/shipping-label`, returnBody, 409, "RETURN_NOT_OPEN");
    assert.equal(purchaseCalls(account), calls);

    // A fulfillment's label bought directly from a carrier service at EasyPost (the shipment described afresh): pending, then the fulfillment is cancelled.
    const { order: shipped, fulfillment } = await fulfilled();
    const easypost = use("easypost");
    const direct = { fulfillmentId: fulfillment.id, carrierCode: "usps", serviceCode: "Priority" };
    easypost.state.nextPurchase = "down";
    await refused("POST", `/orders/${shipped.number}/shipping-labels`, direct, 502, "LABEL_PROVIDER_ERROR");
    const [held] = (await w.t.pool.query("select * from base.cm__shipping_labels where fulfillment_id = $1", [fulfillment.id])).rows;
    assert.deepEqual([held.status, held.provider_rate_id], ["pending", null]);
    const current = (await w.ok("GET", `/fulfillments/${fulfillment.id}`, undefined)).fulfillment;
    await w.ok("POST", `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: current.version });
    const purchases = easypost.state.purchases;
    const recovered = await w.ok("POST", `/orders/${shipped.number}/shipping-labels`, { fulfillmentId: fulfillment.id, resumeLabelId: held.id }, 201);
    assert.deepEqual([recovered.label.id, recovered.label.status, recovered.label.reference], [held.id, "purchased", held.reference]);
    assert.equal(easypost.state.purchases, purchases + 1);
    assert.equal((await tracking(fulfillment.id)).tracking_number, null, "a cancelled fulfillment is not given the label's tracking");
    assert.equal((await w.ok("POST", `/shipping-labels/${held.id}/void`, {})).label.status, "voided");
    calls = purchaseCalls(easypost);
    await refused("POST", `/orders/${shipped.number}/shipping-labels`, direct, 409, "FULFILLMENT_NOT_ACTIVE");
    assert.equal(purchaseCalls(easypost), calls);

    assert.deepEqual(await w.violations(), []);
  });

  test("voiding a fulfillment's label takes its tracking off, so the replacement's is synced; a number typed since is kept", async () => {
    use("shipengine");
    const { order, fulfillment } = await fulfilled();
    const first = (await w.ok("POST", `/orders/${order.number}/shipping-labels`, await buyFor(order, { fulfillmentId: fulfillment.id }), 201)).label;
    assert.equal((await tracking(fulfillment.id)).tracking_number, first.trackingNumber);

    await w.ok("POST", `/shipping-labels/${first.id}/void`, {});
    const cleared = await tracking(fulfillment.id);
    assert.deepEqual([cleared.tracking_number, cleared.tracking_company, cleared.tracking_url], [null, null, null]);
    assert.ok((await w.events("fulfillments/update")).some((p) => p.fulfillmentId === fulfillment.id && p.trackingChanged === true && p.tracking_number === null));

    const replacement = (await w.ok("POST", `/orders/${order.number}/shipping-labels`, await buyFor(order, { fulfillmentId: fulfillment.id }), 201)).label;
    assert.notEqual(replacement.trackingNumber, first.trackingNumber);
    assert.equal((await tracking(fulfillment.id)).tracking_number, replacement.trackingNumber, "the replacement's tracking reaches the fulfillment");

    // A person types another number on the fulfillment; voiding the label does not take theirs off.
    const before = await tracking(fulfillment.id);
    await w.ok("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: before.version, trackingNumber: "MANUAL-TRACK-123", trackingCompany: "Other" });
    await w.ok("POST", `/shipping-labels/${replacement.id}/void`, {});
    assert.equal((await tracking(fulfillment.id)).tracking_number, "MANUAL-TRACK-123");
  });

  test("a stale resume cannot buy fresh postage on an active order", async () => {
    const account = use("shipengine");
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await refused("POST", `/orders/${order.number}/shipping-labels`, { resumeLabelId: randomUUID() }, 409, "LABEL_NOT_ACTIVE");
    assert.equal(purchaseCalls(account), 0);
  });

  test("two purchases of one target at once: the provider is asked to buy once, and the other caller is told it is in progress or gets that same label", async () => {
    const account = use("shipengine");
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const input = buyInput({ orderId: order.id, ...(await buyFor(order)) });
    account.state.purchaseDelayMs = 300;
    const settings = settingsOf.get(w.shop.orgId)!;
    const results = await Promise.allSettled([
      buyShippingLabel(w.t.db, w.shop.orgId, input, settings, rateOptions),
      buyShippingLabel(w.t.db, w.shop.orgId, input, settings, rateOptions),
    ]);
    account.state.purchaseDelayMs = undefined;
    assert.equal(purchaseCalls(account), 1, "exactly one purchase call reached the provider");
    assert.equal(account.state.purchases, 1);
    const won = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    const lost = results.filter((r) => r.status === "rejected").map((r) => r.reason as { status: number; code?: string });
    assert.ok(won.length >= 1, JSON.stringify(results));
    const [label] = won.map((r) => r.label);
    assert.equal(label.status, "purchased");
    for (const other of won) assert.equal(other.label.id, label.id);
    for (const e of lost) assert.deepEqual([e.status, e.code], [409, "LABEL_PURCHASE_IN_PROGRESS"]);
    // Depending on timing, the second caller gets a 409 or reuses the purchased label.
    assert.equal(won.length + lost.length, 2);
    assert.ok(lost.length === 1 || won.filter((r) => r.reused).length === 1, JSON.stringify(results.map((r) => r.status === "fulfilled" ? { reused: r.value.reused } : { code: (r.reason as { code?: string }).code })));
    const rows = (await w.t.pool.query("select id, status from base.cm__shipping_labels where order_id = $1", [order.id])).rows;
    assert.deepEqual(rows, [{ id: label.id, status: "purchased" }]);
  });

  test("the API key never reaches the labels, the request ledger or the log", async () => {
    assert.ok(keys.length >= 2);
    assert.ok(logs.some((l) => l.includes("shipping.label_purchase")), "the log was captured");
    const dumps = [
      ...(await w.t.pool.query("select row_to_json(l)::text as t from base.cm__shipping_labels l")).rows.map((r) => r.t as string),
      ...(await w.t.pool.query("select row_to_json(r)::text as t from base.cm__gov_requests r")).rows.map((r) => r.t as string),
      ...logs,
    ];
    assert.ok(dumps.length > 10);
    for (const key of keys) assert.deepEqual(dumps.filter((d) => d.includes(key)), [], "a key leaked");
  });
});

test("RLS: under FORCE RLS a NOSUPERUSER NOBYPASSRLS role in one shop cannot see, change or void another shop's labels", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "ship_labels_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const orderId = randomUUIDv7();
  await admin.db.insert(orders).values({
    orgId: a, id: orderId, number: 4601, legacyId: 4601n, email: "buyer@example.test", placedAt: new Date(), currency: "CAD", subtotalMinor: 1000n, totalMinor: 1000n,
    stripeAmountTotalMinor: 1000n, capturedMinor: 1000n, financialStatus: "paid", stripeCheckoutSessionId: `cs_test_${orderId}`,
  });
  const labelId = randomUUID();
  await admin.db.insert(shippingLabels).values({
    orgId: a, id: labelId, orderId, direction: "outbound", reference: `out:${orderId}:1`, provider: "shipengine", providerLabelId: "se-lbl-1", status: "purchased",
    labelUrl: "https://labels.example/se-lbl-1.pdf", trackingNumber: "9400111899223197000001",
  });
  const [forced] = (await admin.pool.query("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'base.cm__shipping_labels'::regclass")).rows;
  assert.deepEqual(forced, { relrowsecurity: true, relforcerowsecurity: true });
  const settings = expandSettings({ "shipping.rateProvider": "shipengine", "shipping.shipengineApiKey": "unused", "shipping.rateCarrierIds": "se-usps" });

  await withTx(app.db, async (tx) => {
    assert.equal((await tx.execute<{ n: number }>(sql`select count(*)::int as n from base.cm__shipping_labels`)).rows[0].n, 0);
    assert.deepEqual(await listOrderLabels(tx, b, orderId), []);
    assert.equal((await tx.execute(sql`update base.cm__shipping_labels set status = 'voided', voided_at = now() where id = ${labelId}`)).rowCount, 0);
  }, { orgId: b });
  await assert.rejects(voidShippingLabel(app.db, b, labelId, settings, rateOptions), { status: 404 });
  await assert.rejects(withTx(app.db, (tx) => tx.insert(shippingLabels).values({ orgId: a, id: randomUUID(), orderId, direction: "outbound", reference: "out:x:9", provider: "shipengine" }), { orgId: b }),
    (e: unknown) => isPolicyViolation((e as Error).cause ?? e));
  assert.equal((await admin.pool.query("select status from base.cm__shipping_labels where id = $1", [labelId])).rows[0].status, "purchased");
  // A label names a fulfillment or a return, never both (the CHECK refuses the row before its foreign keys are looked at).
  await assert.rejects(admin.pool.query(
    "insert into base.cm__shipping_labels (org_id, id, order_id, fulfillment_id, return_id, direction, reference, provider) values ($1, $2, $3, $4, $5, 'return', 'ret:x:1', 'shipengine')",
    [a, randomUUID(), orderId, randomUUID(), randomUUID()]), { code: "23514", constraint: "cm__shipping_labels_exclusive_target" });
  // The owning shop sees its own label.
  assert.equal((await withTx(app.db, (tx) => listOrderLabels(tx, a, orderId), { orgId: a })).length, 1);
});
