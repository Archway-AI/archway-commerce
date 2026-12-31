// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// The plain-return halves of the two portal tests below run (no exchange); the exchange halves stay skipped.
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// Customer Returns Portal & Customer Account GraphQL return tests:
// Verifies order-number+email portal (HTML + JSON), signed order-status link flow, signed-in Customer Account
// REST + GraphQL (Order.returns, Order.returnInformation, Mutation.orderRequestReturn), return policy enforcement,
// admin approval/decline/close visibility on order status page, outbox topics, and zero DB invariant violations.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { oversizedPost } from "../http/test-support.ts";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import {
  FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase,
} from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders, products } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { seedKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { startLabelProviders } from "../fulfillment/label-test-support.ts";
import { expandSettings, useSettingsSource } from "../shop/settings.ts";
import { orderStatusLink } from "./crypto.ts";
import { ADMIN_TOKEN, SECRET, SHOP_ID, customerApp, form, hidden, newClient, query, signIn } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };

describe("customer returns portal, status page, and GraphQL API", () => {
  let dbCtx: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let cApp: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let seq = 0;

  const adminCall = async (method: string, path: string, body?: unknown) => {
    const res = await cApp.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  async function placeOrder(email: string, opts: { a?: number; b?: number } = { b: 2 }) {
    const i = ++seq;
    const lines = [
      ...(opts.a ? [{ variant: shop.A, quantity: opts.a }] : []),
      ...(opts.b ? [{ variant: shop.B, quantity: opts.b }] : []),
    ];
    const c = await beginCheckout(cApp.app, shop, stripe, lines, [], email);
    const pi = `pi_portal_${i}`;
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi, email,
    }));
    assert.equal((await deliver(cApp.app, shop.orgId, ev)).status, 200);
    const [order] = await dbCtx.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    const { rows: items } = await dbCtx.pool.query<{ id: string; variant_id: string }>("select id, variant_id from base.cm__order_lines where order_id = $1", [order.id]);
    const byVariant = new Map(items.map((l) => [l.variant_id, l.id]));
    return { order, lineA: byVariant.get(shop.A.id), lineB: byVariant.get(shop.B.id) };
  }

  before(async () => {
    restoreLog = setLogSink(() => {});
    dbCtx = await testDatabase("ret_portal");
    shop = await seedShop(dbCtx.db, { stockA: 50, stockB: 50 });
    await seedKey(dbCtx.db, shop.orgId, ADMIN_TOKEN);
    stripe = new FakeStripe();
    cApp = customerApp(dbCtx.db, stripe);
    client = await newClient(dbCtx.db, shop.orgId);
  });
  after(async () => { restoreLog(); await dbCtx.drop(); });

  test("cross-site form posts cannot consume the returns lookup quota", async () => {
    const lookup = (origin: string) => cApp.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, {
      method: "POST", headers: { origin, "content-type": FORM_HEADERS["content-type"], "x-real-ip": "192.0.2.1" },
      body: form({ orderNumber: "1", email: "missing@example.test" }),
    }, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
    for (let i = 0; i < 20; i++) assert.equal((await lookup("https://foreign.test")).status, 403);
    assert.equal((await lookup("http://localhost")).status, 404);
  });

  test("return forms and APIs cancel oversized streams and distinguish invalid JSON", async () => {
    const { tokens } = await signIn(cApp, client, "limits@example.com");
    for (const path of [
      `/account/returns/api/lookup?orgId=${shop.orgId}`,
      "/account/returns/api/request",
      `/${SHOP_ID}/account/customer/api/returns`,
    ]) {
      const headers = { "content-type": "application/json", authorization: `Bearer ${tokens.access_token}` };
      const { req, canceled } = oversizedPost(path, 64 * 1024, "application/json", headers);
      const res = await cApp.app.request(req);
      assert.equal(res.status, 413, path);
      assert.ok(canceled(), path);
      assert.equal((await res.json()).error, "Request body too large");
      const malformed = await cApp.app.request(path, { method: "POST", headers, body: "{" });
      assert.equal(malformed.status, 400, path);
    }
    const { order } = await placeOrder("limits@example.com");
    const status = new URL(orderStatusLink(cApp.deps.publicUrl, SECRET, order, cApp.deps.now()));
    for (const path of [
      `/account/returns/lookup?orgId=${shop.orgId}`,
      "/account/returns/submit",
      `${status.pathname}/return${status.search}`,
    ]) {
      const { req, canceled } = oversizedPost(path, 64 * 1024, FORM_HEADERS["content-type"], FORM_HEADERS);
      assert.equal((await cApp.app.request(req)).status, 413, path);
      assert.ok(canceled(), path);
    }
  });

  test("a canceled return releases the item on the signed buyer status page", async () => {
    const { order, lineB } = await placeOrder("canceled-return@example.com", { b: 1 });
    assert.equal((await adminCall("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: false })).status, 201);
    const created = await adminCall("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: lineB, quantity: 1 }],
    });
    assert.equal(created.status, 201);
    const link = new URL(orderStatusLink(cApp.deps.publicUrl, SECRET, order, cApp.deps.now()));
    const formPath = `${link.pathname}/return${link.search}`;
    const before = await (await cApp.app.request(formPath)).text();
    assert.doesNotMatch(before, /name="select_0"/);
    const canceled = await adminCall("POST", `/returns/${created.json.return.id}/cancel`, {});
    assert.equal(canceled.status, 200, JSON.stringify(canceled.json));
    const status = await (await cApp.app.request(link.pathname + link.search)).text();
    assert.match(status, /Return canceled/);
    const history = async (email: string) => {
      const { tokens } = await signIn(cApp, client, email);
      const result = await query(cApp, tokens.access_token,
        "query($id: ID!) { return(id: $id) { status timelineEvents { title happenedAt } } }",
        { id: created.json.return.admin_graphql_api_id });
      assert.equal(result.json.errors, undefined);
      return result.json.data.return;
    };
    const record = await history("canceled-return@example.com");
    assert.equal(record.status, "CANCELED");
    assert.deepEqual(record.timelineEvents.at(-1), {
      title: `Return ${created.json.return.name} canceled`, happenedAt: canceled.json.return.updatedAt,
    });
    assert.equal(await history("unrelated@example.com"), null);
    const after = await (await cApp.app.request(formPath)).text();
    assert.match(after, /name="select_0"/);
    const submitted = await cApp.app.request(formPath, {
      method: "POST", headers: FORM_HEADERS,
      body: form({ lineCount: "1", select_0: "1", lineItemId_0: lineB!, quantity_0: "1", reason_0: "UNWANTED", resolution_0: "refund" }),
    });
    assert.equal(submitted.status, 201);
    assert.match(await submitted.text(), new RegExp(`#${order.number}-R2`));
  });

  test("guest portal, plain return (order number + email): HTML lookup, policy display, submit return request, admin approve & decline, status page visibility", async () => {
    // Configure shop return policy so shopper sees custom window and shipping fee.
    const pol = await adminCall("PUT", "/return-policy", { returnWindowDays: 21, restockingFeePercent: 5, freeReturnShipping: false, returnShippingFeeMinor: 400, allowExchanges: true });
    assert.equal(pol.status, 200);

    const { order, lineB } = await placeOrder("guest@example.com", { b: 2 });

    // 1. Lookup page loads
    const getForm = await cApp.app.request(`/account/returns?orgId=${shop.orgId}`);
    assert.equal(getForm.status, 200);
    const lookupPage = await getForm.text();
    assert.match(lookupPage, /Request a return[\s\S]*Find order/);
    assert.ok(lookupPage.includes(`action="/account/returns/lookup?orgId=${shop.orgId}"`), "the form names the shop it was opened for");

    // 2. Wrong email refused with 404
    const badLookup = await cApp.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, {
      method: "POST", headers: FORM_HEADERS, body: form({ orderNumber: `#${order.number}`, email: "wrong@example.com" }),
    });
    assert.equal(badLookup.status, 404);

    // 3. Valid lookup renders policy window, fees, Shopify reasons, and exchange options
    const lookupRes = await cApp.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, {
      method: "POST", headers: FORM_HEADERS, body: form({ orderNumber: String(order.number), email: "GUEST@EXAMPLE.COM" }),
    });
    assert.equal(lookupRes.status, 200);
    const html = await lookupRes.text();
    assert.match(html, /Which item(?:s)?[\s\S]*Return policy[\s\S]*does not issue a refund[\s\S]*Request return/);
    assert.match(html, /21 days/);
    assert.match(html, /5%/);
    assert.match(html, /SIZE_TOO_LARGE/);
    assert.match(html, /Exchange for another item/);
    const token = hidden(html, "token");

    // 4. Submit a return request for 1 unit of B (the exchange half is below, skipped while the fence refuses exchanges)
    const submitRes = await cApp.app.request("/account/returns/submit", {
      method: "POST",
      headers: FORM_HEADERS,
      body: form({
        token,
        lineCount: "1",
        select_0: "1",
        lineItemId_0: lineB!,
        quantity_0: "1",
        reason_0: "SIZE_TOO_SMALL",
        resolution_0: "refund",
        customerNote_0: "Too small",
      }),
    });
    assert.equal(submitRes.status, 201);
    const confirmHtml = await submitRes.text();
    assert.match(confirmHtml, new RegExp(`#${order.number}-R1`));
    assert.match(confirmHtml, /Requested/);

    // 5. Status page shows the requested return + link to request another return
    const statusUrl = orderStatusLink(cApp.deps.publicUrl, SECRET, order, cApp.deps.now());
    const statusPath = new URL(statusUrl).pathname + new URL(statusUrl).search;
    const statusBefore = await cApp.app.request(statusPath);
    assert.equal(statusBefore.status, 200);
    const statusBeforeHtml = await statusBefore.text();
    assert.match(statusBeforeHtml, /Return requested/);
    assert.match(statusBeforeHtml, /Request a return or exchange/);

    // 6. Merchant approves the portal request in admin -> status page updates to "Return approved"
    const list = await adminCall("GET", `/orders/${order.number}/returns`);
    assert.equal(list.json.returns[0].source, "customer_portal");
    const retId = list.json.returns[0].id;
    // An agent without customer_pii must not receive the shopper's email in returns or order detail.
    const staff = await createKey(dbCtx.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Portal Staff" });
    const agentKey = (await createKey(dbCtx.db, { orgId: shop.orgId, kind: "agent", display: "Portal Bot", onBehalfOf: staff.id })).key;
    for (const p of [`/returns`, `/returns/${retId}`, `/orders/${order.number}`]) {
      const botRes = await cApp.app.request(`/admin/v1/orgs/${shop.orgId}${p}`, { headers: { authorization: `Bearer ${agentKey}` } });
      assert.equal(botRes.status, 200);
      assert.equal((await botRes.text()).includes("guest@example.com"), false, `${p} must not leak customer email to agent without customer_pii`);
    }
    assert.equal((await adminCall("POST", `/returns/${retId}/approve`, {})).status, 200);

    const statusAfterApprove = await (await cApp.app.request(statusPath)).text();
    assert.match(statusAfterApprove, /Return approved/);

    // 7. Submit a second return via the signed order-status link, then merchant declines it -> status page shows declined reason
    const signedReturnPath = statusPath.replace("?", "/return?");
    assert.equal((await cApp.app.request(signedReturnPath)).status, 200);
    const secondRes = await cApp.app.request(signedReturnPath, {
      method: "POST",
      headers: FORM_HEADERS,
      body: form({
        lineCount: "1", select_0: "1", lineItemId_0: lineB!, quantity_0: "1", reason_0: "UNWANTED", resolution_0: "refund",
      }),
    });
    assert.equal(secondRes.status, 201);
    const list2 = await adminCall("GET", `/orders/${order.number}/returns`);
    const r2 = list2.json.returns.find((r: Record<string, any>) => r.name === `#${order.number}-R2`);
    assert.equal((await adminCall("POST", `/returns/${r2.id}/decline`, { declineReason: "OTHER", declineNote: "Item worn" })).status, 200);
    assert.equal((await adminCall("POST", `/returns/${retId}/close`, {})).status, 200);

    const statusFinal = await (await cApp.app.request(statusPath)).text();
    assert.match(statusFinal, /Return closed/);
    assert.match(statusFinal, /Return declined/);
    assert.match(statusFinal, /Item worn/);

    // Outbox topics emitted per Shopify webhook names
    const topics = (await dbCtx.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 and topic like 'returns/%' order by created_at, id", [shop.orgId])).rows.map((r) => r.topic);
    assert.ok(topics.includes("returns/request"));
    assert.ok(topics.includes("returns/approve"));
    assert.ok(topics.includes("returns/decline"));
    assert.ok(topics.includes("returns/close"));

    // Reset policy to defaults
    await adminCall("PUT", "/return-policy", { returnWindowDays: 30, restockingFeePercent: 0, freeReturnShipping: true, returnShippingFeeMinor: 0 });
    assert.equal(formatViolations(await checkInvariants(dbCtx.pool)), "");
  });

  test.skip("guest portal, exchange half (order number + email): HTML lookup, policy display, submit exchange request, admin approve & decline, status page visibility", async () => {
    // Configure shop return policy so shopper sees custom window and shipping fee.
    const pol = await adminCall("PUT", "/return-policy", { returnWindowDays: 21, restockingFeePercent: 5, freeReturnShipping: false, returnShippingFeeMinor: 400, allowExchanges: true });
    assert.equal(pol.status, 200);

    const { order, lineB } = await placeOrder("guest@example.com", { b: 2 });

    // 1. Lookup page loads
    const getForm = await cApp.app.request(`/account/returns?orgId=${shop.orgId}`);
    assert.equal(getForm.status, 200);
    const lookupPage = await getForm.text();
    assert.match(lookupPage, /Request a return[\s\S]*Find order/);
    assert.ok(lookupPage.includes(`action="/account/returns/lookup?orgId=${shop.orgId}"`), "the form names the shop it was opened for");

    // 2. Wrong email refused with 404
    const badLookup = await cApp.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, {
      method: "POST", headers: FORM_HEADERS, body: form({ orderNumber: `#${order.number}`, email: "wrong@example.com" }),
    });
    assert.equal(badLookup.status, 404);

    // 3. Valid lookup renders policy window, fees, Shopify reasons, and exchange options
    const lookupRes = await cApp.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, {
      method: "POST", headers: FORM_HEADERS, body: form({ orderNumber: String(order.number), email: "GUEST@EXAMPLE.COM" }),
    });
    assert.equal(lookupRes.status, 200);
    const html = await lookupRes.text();
    assert.match(html, /Which item(?:s)?[\s\S]*Return policy[\s\S]*does not issue a refund[\s\S]*Request return/);
    assert.match(html, /21 days/);
    assert.match(html, /5%/);
    assert.match(html, /SIZE_TOO_LARGE/);
    assert.match(html, /Exchange for another item/);
    const token = hidden(html, "token");

    // 4. Submit an exchange request for 1 unit of B -> 1 unit of A
    const submitRes = await cApp.app.request("/account/returns/submit", {
      method: "POST",
      headers: FORM_HEADERS,
      body: form({
        token,
        lineCount: "1",
        select_0: "1",
        lineItemId_0: lineB!,
        quantity_0: "1",
        reason_0: "SIZE_TOO_SMALL",
        resolution_0: "exchange",
        exchangeVariantId_0: shop.A.id,
        customerNote_0: "Please swap to Small",
      }),
    });
    assert.equal(submitRes.status, 201);
    const confirmHtml = await submitRes.text();
    assert.match(confirmHtml, new RegExp(`#${order.number}-R1`));
    assert.match(confirmHtml, /Requested/);

    // 5. Status page shows the requested exchange + link to request another return
    const statusUrl = orderStatusLink(cApp.deps.publicUrl, SECRET, order, cApp.deps.now());
    const statusPath = new URL(statusUrl).pathname + new URL(statusUrl).search;
    const statusBefore = await cApp.app.request(statusPath);
    assert.equal(statusBefore.status, 200);
    const statusBeforeHtml = await statusBefore.text();
    assert.match(statusBeforeHtml, /Return requested/);
    assert.match(statusBeforeHtml, /Exchange for 1 × Tee \(Small\)/);
    assert.match(statusBeforeHtml, /Request a return or exchange/);

    // 6. Merchant approves the portal request in admin -> status page updates to "Return approved"
    const list = await adminCall("GET", `/orders/${order.number}/returns`);
    assert.equal(list.json.returns[0].source, "customer_portal");
    const retId = list.json.returns[0].id;
    // An agent without customer_pii must not receive the shopper's email in returns or order detail.
    const staff = await createKey(dbCtx.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Portal Staff" });
    const agentKey = (await createKey(dbCtx.db, { orgId: shop.orgId, kind: "agent", display: "Portal Bot", onBehalfOf: staff.id })).key;
    for (const p of [`/returns`, `/returns/${retId}`, `/orders/${order.number}`]) {
      const botRes = await cApp.app.request(`/admin/v1/orgs/${shop.orgId}${p}`, { headers: { authorization: `Bearer ${agentKey}` } });
      assert.equal(botRes.status, 200);
      assert.equal((await botRes.text()).includes("guest@example.com"), false, `${p} must not leak customer email to agent without customer_pii`);
    }
    assert.equal((await adminCall("POST", `/returns/${retId}/approve`, {})).status, 200);

    const statusAfterApprove = await (await cApp.app.request(statusPath)).text();
    assert.match(statusAfterApprove, /Return approved/);

    // 7. Submit a second return via the signed order-status link, then merchant declines it -> status page shows declined reason
    const signedReturnPath = statusPath.replace("?", "/return?");
    assert.equal((await cApp.app.request(signedReturnPath)).status, 200);
    const secondRes = await cApp.app.request(signedReturnPath, {
      method: "POST",
      headers: FORM_HEADERS,
      body: form({
        lineCount: "1", select_0: "1", lineItemId_0: lineB!, quantity_0: "1", reason_0: "UNWANTED", resolution_0: "refund",
      }),
    });
    assert.equal(secondRes.status, 201);
    const list2 = await adminCall("GET", `/orders/${order.number}/returns`);
    const r2 = list2.json.returns.find((r: Record<string, any>) => r.name === `#${order.number}-R2`);
    assert.equal((await adminCall("POST", `/returns/${r2.id}/decline`, { declineReason: "OTHER", declineNote: "Item worn" })).status, 200);
    assert.equal((await adminCall("POST", `/returns/${retId}/close`, {})).status, 200);

    const statusFinal = await (await cApp.app.request(statusPath)).text();
    assert.match(statusFinal, /Return closed/);
    assert.match(statusFinal, /Return declined/);
    assert.match(statusFinal, /Item worn/);

    // Outbox topics emitted per Shopify webhook names
    const topics = (await dbCtx.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 and topic like 'returns/%' order by created_at, id", [shop.orgId])).rows.map((r) => r.topic);
    assert.ok(topics.includes("returns/request"));
    assert.ok(topics.includes("returns/approve"));
    assert.ok(topics.includes("returns/decline"));
    assert.ok(topics.includes("returns/close"));

    // Reset policy to defaults
    await adminCall("PUT", "/return-policy", { returnWindowDays: 30, restockingFeePercent: 0, freeReturnShipping: true, returnShippingFeeMinor: 0 });
    assert.equal(formatViolations(await checkInvariants(dbCtx.pool)), "");
  });

  test("returnCalculate uses fulfilled units and signed amounts, without creating a return", async () => {
    const { order, lineA, lineB } = await placeOrder("estimate@example.com", { a: 2, b: 1 });
    const { tokens } = await signIn(cApp, client, "estimate@example.com");
    const orderId = `gid://shopify/Order/${order.legacyId}`;
    const item = { lineItemId: `gid://shopify/LineItem/${lineA}`, quantity: 1 };
    const preview = `query($input: CalculateReturnInput!, $after: String) {
      returnCalculate(input: $input) {
        financialSummary {
          returnSubtotalSet { shopMoney { amount } } returnShippingFeeSubtotalSet { shopMoney { amount } }
          restockingFeeSubtotalSet { shopMoney { amount } } returnTotalTaxSet { shopMoney { amount } }
          returnTotalSet { presentmentMoney { amount currencyCode } }
        }
        returnLineItems(first: 1, after: $after) {
          nodes { quantity lineItem { id } subtotalSet { shopMoney { amount } } totalTaxSet { shopMoney { amount } } }
          pageInfo { endCursor hasNextPage }
        }
      }
    }`;
    const quote = async (items = [item], token = tokens.access_token, after?: string) =>
      (await query(cApp, token, preview, { input: { orderId, returnLineItems: items }, after })).json;
    const submit = async (quantity: number) => (await query(cApp, tokens.access_token, `
      mutation($id: ID!, $items: [RequestedLineItemInput!]!) {
        orderRequestReturn(orderId: $id, requestedLineItems: $items) { return { id } userErrors { code field message } }
      }`, { id: orderId, items: [{ ...item, quantity }] })).json.data.orderRequestReturn;
    assert.equal((await quote()).errors?.[0].extensions.code, "BAD_REQUEST");
    assert.equal((await submit(1)).return, null);
    const shipment = await adminCall("POST", `/orders/${order.number}/fulfillments`, {
      provider: "manual", lines: [{ orderLineId: lineA, quantity: 1 }, { orderLineId: lineB, quantity: 1 }],
    });
    assert.equal(shipment.status, 201, JSON.stringify(shipment.json));
    assert.equal((await quote([{ ...item, quantity: 2 }])).errors?.[0].extensions.code, "BAD_REQUEST");
    const refused = await submit(2);
    assert.equal(refused.return, null);
    assert.deepEqual(refused.userErrors[0].field, ["requestedLineItems", "0", "quantity"]);
    const info = await query(cApp, tokens.access_token, `query($id: ID!) { order(id: $id) { returnInformation {
      nonReturnableLineItems(first: 2) { nodes { quantity quantityDetails { quantity reasonCode } } }
    } } }`, { id: orderId });
    assert.deepEqual(info.json.data.order.returnInformation.nonReturnableLineItems.nodes,
      [{ quantity: 1, quantityDetails: [{ quantity: 1, reasonCode: "UNFULFILLED" }] }]);
    const other = await signIn(cApp, client, "other-buyer@example.com");
    assert.equal((await quote([item], other.tokens.access_token)).data.returnCalculate, null);
    const items = [item, { lineItemId: `gid://shopify/LineItem/${lineB}`, quantity: 1 }];
    const policy = await adminCall("PUT", "/return-policy", {
      returnWindowDays: 30, restockingFeePercent: 10, freeReturnShipping: false, returnShippingFeeMinor: 125,
    });
    assert.equal(policy.status, 200);
    try {
      const result = await quote(items);
      assert.equal(result.errors, undefined, JSON.stringify(result.errors));
      const { financialSummary: summary, returnLineItems: page } = result.data.returnCalculate;
      assert.equal(summary.returnSubtotalSet.shopMoney.amount, "-30.0");
      assert.equal(summary.restockingFeeSubtotalSet.shopMoney.amount, "3.0");
      assert.equal(summary.returnShippingFeeSubtotalSet.shopMoney.amount, "1.25");
      assert.equal(summary.returnTotalTaxSet.shopMoney.amount, "0.0");
      assert.deepEqual(summary.returnTotalSet.presentmentMoney, { amount: "-25.75", currencyCode: "CAD" });
      assert.equal(page.nodes[0].lineItem.id, item.lineItemId);
      assert.equal(page.nodes[0].subtotalSet.shopMoney.amount, "-20.0");
      assert.equal(page.pageInfo.hasNextPage, true);
      const next = (await quote(items, tokens.access_token, page.pageInfo.endCursor)).data.returnCalculate.returnLineItems;
      assert.equal(next.nodes[0].lineItem.id, items[1].lineItemId);
      assert.equal(next.pageInfo.hasNextPage, false);
      assert.equal((await dbCtx.pool.query("select 1 from base.cm__returns where order_id=$1", [order.id])).rowCount, 0);
      await adminCall("PUT", "/return-policy", { returnShippingFeeMinor: 3000 });
      assert.equal((await quote()).data.returnCalculate.financialSummary.returnTotalSet.presentmentMoney.amount, "0.0");
      assert.deepEqual((await submit(1)).userErrors, []);
      assert.equal((await quote()).errors?.[0].extensions.code, "BAD_REQUEST");
    } finally {
      await adminCall("PUT", "/return-policy", { returnWindowDays: 30, restockingFeePercent: 0, freeReturnShipping: true, returnShippingFeeMinor: 0 });
    }
  });

  test("a return spanning two shipments leaves the final fulfilled unit available", async () => {
    const { order, lineA } = await placeOrder("split@example.com", { a: 4 });
    const { tokens } = await signIn(cApp, client, "split@example.com");
    const shipments = [];
    for (let i = 0; i < 2; i++) {
      const result = await adminCall("POST", `/orders/${order.number}/fulfillments`, {
        provider: "manual", lines: [{ orderLineId: lineA, quantity: 2 }],
      });
      assert.equal(result.status, 201);
      shipments.push(result.json.fulfillment);
    }
    const id = `gid://shopify/Order/${order.legacyId}`;
    const request = async (quantity: number) => (await query(cApp, tokens.access_token, `
      mutation($id: ID!, $items: [RequestedLineItemInput!]!) {
        orderRequestReturn(orderId: $id, requestedLineItems: $items) { return { id } userErrors { code } }
      }`, { id, items: [{ lineItemId: `gid://shopify/LineItem/${lineA}`, quantity }] })).json.data.orderRequestReturn;
    assert.deepEqual((await request(3)).userErrors, []);
    const cancel = await adminCall("POST", `/fulfillments/${shipments[0].id}/cancel`, { expectedVersion: shipments[0].version });
    assert.equal(cancel.status, 409);
    const info = await query(cApp, tokens.access_token, `query($id: ID!) { order(id: $id) { returnInformation {
      returnableLineItems(first: 1) { nodes { quantity } }
      nonReturnableLineItems(first: 1) { nodes { quantityDetails { quantity reasonCode } } }
    } } }`, { id });
    const view = info.json.data.order.returnInformation;
    assert.deepEqual(view.returnableLineItems.nodes, [{ quantity: 1 }]);
    assert.deepEqual(view.nonReturnableLineItems.nodes[0].quantityDetails, [{ quantity: 3, reasonCode: "RETURNED" }]);
    assert.deepEqual((await request(1)).userErrors, []);
    assert.equal((await request(1)).return, null);
  });

  test("signed-in Customer Account REST + GraphQL API, plain returns: returnInformation, orderRequestReturn, and Order.returns", async () => {
    const { order, lineA } = await placeOrder("member@example.com", { a: 2 });
    assert.equal((await adminCall("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);
    const other = await placeOrder("other@example.com", { b: 1 });
    const { tokens } = await signIn(cApp, client, "member@example.com");

    // Signed-in REST API sees own order, refuses another customer's order
    const own = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns/orders/${order.number}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(own.status, 200);
    const ownJson = (await own.json()) as Record<string, any>;
    assert.equal(ownJson.eligibility.eligible, true);
    assert.equal(ownJson.reasons.length, 10);

    const foreign = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns/orders/${other.order.number}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(foreign.status, 404, "customer cannot view another customer's order in returns portal");

    // Signed-in REST POST creates a return request
    const restCreate = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({
        orderNumber: order.number,
        returnLineItems: [{ lineItemId: lineA, quantity: 1, returnReason: "DEFECTIVE", customerNote: "Seam torn" }],
      }),
    });
    assert.equal(restCreate.status, 201);
    const createdJson = (await restCreate.json()) as Record<string, any>;
    assert.equal(createdJson.return.isExchange, false);

    // Customer Account GraphQL: query Order.returnInformation + Order.returns
    const gqlRead = await query(cApp, tokens.access_token, `
      query ($orderId: ID!) {
        order(id: $orderId) {
          returnInformation {
            hasReturnPromise
            hasRestockingFee
            hasReturnShippingFee
            returnableLineItems(first: 10) { nodes { quantity } }
          }
          returns(first: 10) {
            nodes {
              name
              status
              timelineEvents { title }
            }
          }
        }
      }
    `, { orderId: `gid://shopify/Order/${order.legacyId}` });
    assert.equal(gqlRead.status, 200);
    assert.equal(gqlRead.json.errors, undefined, JSON.stringify(gqlRead.json.errors));
    const gqlOrder = gqlRead.json.data.order;
    assert.equal(gqlOrder.returnInformation.hasReturnPromise, true);
    assert.equal(gqlOrder.returnInformation.returnableLineItems.nodes[0].quantity, 1, "1 of 2 remaining");
    assert.equal(gqlOrder.returns.nodes[0].name, `#${order.number}-R1`);

    const anotherOrder = await placeOrder("member@example.com", { b: 1 });
    const returnId = createdJson.return.admin_graphql_api_id;
    const lookup = async (token: string, id: string) => {
      const result = await query(cApp, token, `query ($id: ID!, $own: ID!, $other: ID!) {
        return(id: $id) { id status returnLineItemsCount { count } }
        customer { return(id: $id) { id } }
        order(id: $own) { return(id: $id) { id } }
        other: order(id: $other) { return(id: $id) { id } }
      }`, { id, own: `gid://shopify/Order/${order.legacyId}`, other: `gid://shopify/Order/${anotherOrder.order.legacyId}` });
      assert.deepEqual(result.json.errors, undefined);
      return result.json.data;
    };
    const found = await lookup(tokens.access_token, encodeURIComponent(returnId));
    assert.deepEqual(found.return, { id: returnId, status: "REQUESTED", returnLineItemsCount: { count: 1 } });
    assert.equal(found.customer.return.id, returnId);
    assert.equal(found.order.return.id, returnId);
    assert.equal(found.other.return, null);
    for (const id of ["gid://shopify/Return/9999999999999999999", `gid://shopify/Order/${order.legacyId}`]) {
      assert.equal((await lookup(tokens.access_token, id)).return, null);
    }
    const otherShop = await seedShop(dbCtx.db);
    for (const viewer of [await signIn(cApp, client, "other@example.com"), await signIn(cApp, await newClient(dbCtx.db, otherShop.orgId), "member@example.com")]) {
      const denied = await lookup(viewer.tokens.access_token, returnId);
      assert.equal(denied.return, null);
      assert.equal(denied.customer.return, null);
    }

    // Customer Account GraphQL: Mutation.orderRequestReturn for the second unit
    const gqlMut = await query(cApp, tokens.access_token, `
      mutation ($orderId: ID!, $items: [RequestedLineItemInput!]!) {
        orderRequestReturn(orderId: $orderId, requestedLineItems: $items) {
          return { name status }
          userErrors { code message }
        }
      }
    `, {
      orderId: `gid://shopify/Order/${order.legacyId}`,
      items: [{ lineItemId: `gid://shopify/LineItem/${lineA}`, quantity: 1, customerNote: "Second unit" }],
    });
    assert.equal(gqlMut.status, 200);
    assert.equal(gqlMut.json.errors, undefined, JSON.stringify(gqlMut.json.errors));
    assert.deepEqual(gqlMut.json.data.orderRequestReturn.userErrors, []);
    assert.equal(gqlMut.json.data.orderRequestReturn.return.name, `#${order.number}-R2`);
    assert.equal(gqlMut.json.data.orderRequestReturn.return.status, "REQUESTED");

    // Final-sale product shows as non-returnable in JSON API lookup and refuses return submission
    await dbCtx.db.update(products).set({ isFinalSale: true }).where(eq(products.orgId, shop.orgId));
    const fsOrder = await placeOrder("finalsale@example.com", { b: 1 });
    const apiLookup = await cApp.app.request(`/account/returns/api/lookup?orgId=${shop.orgId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderNumber: fsOrder.order.number, email: "finalsale@example.com" }),
    });
    assert.equal(apiLookup.status, 200);
    const fsJson = (await apiLookup.json()) as Record<string, any>;
    assert.equal(fsJson.eligibility.eligible, false);
    assert.deepEqual(fsJson.eligibility.nonReturnableReasons, ["FINAL_SALE"]);
    const fsSubmit = await cApp.app.request("/account/returns/api/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        portalToken: fsJson.portalToken,
        returnLineItems: [{ lineItemId: fsOrder.lineB, quantity: 1, returnReason: "UNWANTED" }],
      }),
    });
    assert.equal(fsSubmit.status, 409);
    assert.equal(((await fsSubmit.json()) as Record<string, any>).userErrors?.[0].code, "FINAL_SALE");
    await dbCtx.db.update(products).set({ isFinalSale: false }).where(eq(products.orgId, shop.orgId));

    assert.equal(formatViolations(await checkInvariants(dbCtx.pool)), "");
  });

  test.skip("signed-in Customer Account REST + GraphQL API, exchange half: returnInformation, orderRequestReturn, and Order.returns", async () => {
    const { order, lineA } = await placeOrder("member@example.com", { a: 2 });
    const other = await placeOrder("other@example.com", { b: 1 });
    const { tokens } = await signIn(cApp, client, "member@example.com");

    // Signed-in REST API sees own order, refuses another customer's order
    const own = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns/orders/${order.number}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(own.status, 200);
    const ownJson = (await own.json()) as Record<string, any>;
    assert.equal(ownJson.eligibility.eligible, true);
    assert.equal(ownJson.reasons.length, 10);

    const foreign = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns/orders/${other.order.number}`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(foreign.status, 404, "customer cannot view another customer's order in returns portal");

    // Signed-in REST POST creates an exchange request
    const restCreate = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({
        orderNumber: order.number,
        returnLineItems: [{ lineItemId: lineA, quantity: 1, returnReason: "DEFECTIVE", customerNote: "Seam torn" }],
        exchangeLineItems: [{ variantId: shop.B.id, quantity: 1 }],
      }),
    });
    assert.equal(restCreate.status, 201);
    const createdJson = (await restCreate.json()) as Record<string, any>;
    assert.equal(createdJson.return.isExchange, true);

    // Customer Account GraphQL: query Order.returnInformation + Order.returns
    const gqlRead = await query(cApp, tokens.access_token, `
      query ($orderId: ID!) {
        order(id: $orderId) {
          returnInformation {
            hasReturnPromise
            hasRestockingFee
            hasReturnShippingFee
            returnableLineItems(first: 10) { nodes { quantity } }
          }
          returns(first: 10) {
            nodes {
              name
              status
              exchangeLineItems(first: 10) { nodes { title quantity } }
              timelineEvents { title }
            }
          }
        }
      }
    `, { orderId: `gid://shopify/Order/${order.legacyId}` });
    assert.equal(gqlRead.status, 200);
    assert.equal(gqlRead.json.errors, undefined, JSON.stringify(gqlRead.json.errors));
    const gqlOrder = gqlRead.json.data.order;
    assert.equal(gqlOrder.returnInformation.hasReturnPromise, true);
    assert.equal(gqlOrder.returnInformation.returnableLineItems.nodes[0].quantity, 1, "1 of 2 remaining");
    assert.equal(gqlOrder.returns.nodes[0].name, `#${order.number}-R1`);
    assert.equal(gqlOrder.returns.nodes[0].exchangeLineItems.nodes[0].title, "Tee");

    // Customer Account GraphQL: Mutation.orderRequestReturn for the second unit
    const gqlMut = await query(cApp, tokens.access_token, `
      mutation ($orderId: ID!, $items: [RequestedLineItemInput!]!) {
        orderRequestReturn(orderId: $orderId, requestedLineItems: $items) {
          return { name status }
          userErrors { code message }
        }
      }
    `, {
      orderId: `gid://shopify/Order/${order.legacyId}`,
      items: [{ lineItemId: `gid://shopify/LineItem/${lineA}`, quantity: 1, customerNote: "Second unit" }],
    });
    assert.equal(gqlMut.status, 200);
    assert.equal(gqlMut.json.errors, undefined, JSON.stringify(gqlMut.json.errors));
    assert.deepEqual(gqlMut.json.data.orderRequestReturn.userErrors, []);
    assert.equal(gqlMut.json.data.orderRequestReturn.return.name, `#${order.number}-R2`);
    assert.equal(gqlMut.json.data.orderRequestReturn.return.status, "REQUESTED");

    // Final-sale product shows as non-returnable in JSON API lookup and refuses return submission
    await dbCtx.db.update(products).set({ isFinalSale: true }).where(eq(products.orgId, shop.orgId));
    const fsOrder = await placeOrder("finalsale@example.com", { b: 1 });
    const apiLookup = await cApp.app.request(`/account/returns/api/lookup?orgId=${shop.orgId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderNumber: fsOrder.order.number, email: "finalsale@example.com" }),
    });
    assert.equal(apiLookup.status, 200);
    const fsJson = (await apiLookup.json()) as Record<string, any>;
    assert.equal(fsJson.eligibility.eligible, false);
    assert.deepEqual(fsJson.eligibility.nonReturnableReasons, ["FINAL_SALE"]);
    const fsSubmit = await cApp.app.request("/account/returns/api/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        portalToken: fsJson.portalToken,
        returnLineItems: [{ lineItemId: fsOrder.lineB, quantity: 1, returnReason: "UNWANTED" }],
      }),
    });
    assert.equal(fsSubmit.status, 409);
    assert.equal(((await fsSubmit.json()) as Record<string, any>).userErrors?.[0].code, "FINAL_SALE");
    await dbCtx.db.update(products).set({ isFinalSale: false }).where(eq(products.orgId, shop.orgId));

    assert.equal(formatViolations(await checkInvariants(dbCtx.pool)), "");
  });

  test("VRET LOW 9: orderRequestReturn keeps the reason the customer chose (returnReasonDefinitionId), and Return shows it back", async () => {
    const { order, lineA: a, lineB: b } = await placeOrder("reasons@example.com", { a: 1, b: 2 });
    const [lineA, lineB] = [a!, b!];
    const { tokens } = await signIn(cApp, client, "reasons@example.com");
    assert.equal((await adminCall("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);
    const mutation = `
      mutation ($orderId: ID!, $items: [RequestedLineItemInput!]!) {
        orderRequestReturn(orderId: $orderId, requestedLineItems: $items) {
          return { name returnLineItems(first: 5) { nodes { returnReason returnReasonDefinition { id handle name deleted } lineItem { id } } } }
          userErrors { code field message }
        }
      }`;
    const orderId = `gid://shopify/Order/${order.legacyId}`;
    // A storefront finds the ids to send on the line item.
    const suggested = await query(cApp, tokens.access_token, `query ($id: ID!) { order(id: $id) { lineItems(first: 5) { nodes { suggestedReturnReasonDefinitions(first: 20) { nodes { id handle name } } } } } }`, { id: orderId });
    assert.equal(suggested.json.errors, undefined, JSON.stringify(suggested.json.errors));
    const offered = suggested.json.data.order.lineItems.nodes[0].suggestedReturnReasonDefinitions.nodes as Record<string, any>[];
    assert.ok(offered.some((d) => d.id === "gid://shopify/ReturnReasonDefinition/size-too-large" && d.handle === "size-too-large" && d.name === "Size was too large"), JSON.stringify(offered));
    const made = await query(cApp, tokens.access_token, mutation, { orderId, items: [
      { lineItemId: `gid://shopify/LineItem/${lineA}`, quantity: 1, returnReasonDefinitionId: "gid://shopify/ReturnReasonDefinition/size-too-large" },
      { lineItemId: `gid://shopify/LineItem/${lineB}`, quantity: 1 },
    ] });
    assert.equal(made.json.errors, undefined, JSON.stringify(made.json.errors));
    assert.deepEqual(made.json.data.orderRequestReturn.userErrors, []);
    const nodes = made.json.data.orderRequestReturn.return.returnLineItems.nodes as Record<string, any>[];
    const byLine = (id: string) => nodes.find((n) => n.lineItem.id.endsWith(id))!;
    assert.equal(byLine(lineA).returnReason, "SIZE_TOO_LARGE");
    assert.deepEqual(byLine(lineA).returnReasonDefinition, { id: "gid://shopify/ReturnReasonDefinition/size-too-large", handle: "size-too-large", name: "Size was too large", deleted: false });
    assert.deepEqual([byLine(lineB).returnReason, byLine(lineB).returnReasonDefinition], ["UNKNOWN", null], "no reason given is unknown, not other");

    const bad = await query(cApp, tokens.access_token, mutation, { orderId, items: [
      { lineItemId: `gid://shopify/LineItem/${lineB}`, quantity: 1, returnReasonDefinitionId: "gid://shopify/ReturnReasonDefinition/nope" },
    ] });
    assert.equal(bad.json.data.orderRequestReturn.return, null);
    assert.deepEqual(bad.json.data.orderRequestReturn.userErrors.map((e: Record<string, any>) => [e.code, e.field]), [["INVALID", ["requestedLineItems", "0", "returnReasonDefinitionId"]]]);
    const stored = (await dbCtx.pool.query("select reason from base.cm__return_lines l join base.cm__returns r on r.id = l.return_id where r.order_id = $1 order by l.reason", [order.id])).rows.map((r) => r.reason);
    assert.deepEqual(stored, ["size_too_large", "unknown"]);
  });

  test("a customer cannot set the shop's money fields on a return, on either JSON route (VRET HIGH 2)", async () => {
    const pol = await adminCall("PUT", "/return-policy", { returnWindowDays: 30, restockingFeePercent: 10, freeReturnShipping: false, returnShippingFeeMinor: 300, allowExchanges: true });
    assert.equal(pol.status, 200);
    const { order, lineB } = await placeOrder("greedy@example.com", { b: 2 });
    const lookup = await cApp.app.request(`/account/returns/api/lookup?orgId=${shop.orgId}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderNumber: order.number, email: "greedy@example.com" }),
    });
    assert.equal(lookup.status, 200);
    const portalToken = ((await lookup.json()) as Record<string, any>).portalToken as string;
    const { tokens } = await signIn(cApp, client, "greedy@example.com");
    const line = { lineItemId: lineB, quantity: 1, returnReason: "UNWANTED" };
    const attempts: Record<string, unknown>[] = [
      { returnLineItems: [{ ...line, restockingFee: { percentage: 0 } }] },
      { returnLineItems: [line], returnShippingFee: null },
      { returnLineItems: [line], returnShippingFee: { amountMinor: 0 } },
      { returnLineItems: [line], requestedAt: "2020-01-01T00:00:00Z" },
      { returnLineItems: [line], exchangeLineItems: [{ variantId: shop.A.id, quantity: 1, appliedDiscount: { value: { percentage: 100 } } }] },
    ];
    for (const attempt of attempts) {
      const portal = await cApp.app.request("/account/returns/api/request", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ portalToken, ...attempt }),
      });
      assert.equal(portal.status, 400, JSON.stringify(attempt));
      assert.equal(((await portal.json()) as Record<string, any>).userErrors?.[0].code, "INVALID");
      const rest = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns`, {
        method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ orderNumber: order.number, ...attempt }),
      });
      assert.equal(rest.status, 400, JSON.stringify(attempt));
    }
    assert.deepEqual((await adminCall("GET", `/orders/${order.number}/returns`)).json.returns, [], "no refused request made a return");

    // The same request without the fields makes a return that carries the shop's fees.
    const plain = await cApp.app.request("/account/returns/api/request", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ portalToken, returnLineItems: [line] }),
    });
    assert.equal(plain.status, 201);
    const [made] = (await adminCall("GET", `/orders/${order.number}/returns`)).json.returns;
    assert.equal(made.fees.returnShippingFeeMinor, "300", "the policy's shipping fee");
    assert.equal(made.fees.restockingFeeMinor, "100", "10 percent of the $10 line");
  });

  test("a prepaid return label bought in the admin is offered on the return portal (HTML and JSON) until it is voided", async () => {
    const providers = await startLabelProviders();
    const account = providers.account("shipengine");
    const restoreSettings = useSettingsSource((orgId) => expandSettings(orgId === shop.orgId
      ? { "shipping.rateProvider": "shipengine", "shipping.shipengineApiKey": account.key, "shipping.rateCarrierIds": "se-usps" } : {}));
    try {
      await dbCtx.pool.query(`update base.cm__locations set address = '{"address1":"500 King St W","city":"Toronto","provinceCode":"ON","zip":"M5V 1L9","countryCode":"CA"}' where org_id = $1`, [shop.orgId]);
      await dbCtx.pool.query("update base.cm__variants set weight_grams = 250 where org_id = $1", [shop.orgId]);
      const labelled = customerApp(dbCtx.db, stripe, { rateOptions: { baseUrls: providers.baseUrls } });
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await labelled.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
          method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: (await res.json()) as Record<string, any> };
      };
      const email = "label@example.com";
      const { order, lineB } = await placeOrder(email, { b: 1 });
      assert.equal((await call("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);
      const created = await call("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: lineB, quantity: 1 }] });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const retId = created.json.return.id as string;
      const quoted = await call("POST", `/orders/${order.number}/shipping-labels/rates`, { direction: "return", returnId: retId });
      assert.equal(quoted.status, 200, JSON.stringify(quoted.json));
      const [rate] = quoted.json.rates;
      const bought = await call("POST", `/returns/${retId}/shipping-label`, { rateId: rate.rateId, shipmentId: rate.shipmentId, format: "pdf" });
      assert.equal(bought.status, 201, JSON.stringify(bought.json));
      const label = bought.json.label;
      assert.equal(label.direction, "return");

      const lookup = async () => {
        const json = await (await labelled.app.request(`/account/returns/api/lookup?orgId=${shop.orgId}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderNumber: order.number, email }),
        })).json() as Record<string, any>;
        const html = await (await labelled.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, {
          method: "POST", headers: FORM_HEADERS, body: form({ orderNumber: String(order.number), email }),
        })).text();
        return { prepaid: json.existingReturns.find((r: any) => r.id === retId).prepaidLabel, html };
      };
      const shown = await lookup();
      assert.deepEqual(shown.prepaid, {
        id: label.id, status: "purchased", format: "pdf", carrier: label.trackingCompany ?? label.carrierCode, serviceName: null,
        trackingNumber: label.trackingNumber, trackingUrl: label.trackingUrl, labelUrl: label.labelUrl,
      }, "the customer sees the label, never the provider's ids, reference or errors");
      assert.match(label.labelUrl, /^https:\/\/labels\.example\//);
      assert.ok(shown.html.includes(`<a href="${label.labelUrl}" rel="noopener noreferrer" target="_blank" data-testid="prepaid-return-label">Download prepaid return label (PDF)</a>`));
      assert.ok(shown.html.includes(label.trackingNumber));

      assert.equal((await call("POST", `/shipping-labels/${label.id}/void`, {})).status, 200);
      const gone = await lookup();
      assert.equal(gone.prepaid, null, "a voided label is not offered");
      assert.equal(gone.html.includes("Download prepaid return label"), false);
      assert.equal(gone.html.includes(label.trackingNumber), false);

      // A replacement label is offered again, until the return is closed: a closed (or declined) return's label is not the customer's to use.
      const [again] = (await call("POST", `/orders/${order.number}/shipping-labels/rates`, { direction: "return", returnId: retId })).json.rates;
      const replacement = await call("POST", `/returns/${retId}/shipping-label`, { rateId: again.rateId, shipmentId: again.shipmentId, format: "pdf" });
      assert.equal(replacement.status, 201, JSON.stringify(replacement.json));
      assert.equal((await lookup()).prepaid?.id, replacement.json.label.id);
      assert.equal((await call("POST", `/returns/${retId}/close`, {})).status, 200);
      const closed = await lookup();
      assert.equal(closed.prepaid, null, "a closed return's label is not offered");
      assert.equal(closed.html.includes("Download prepaid return label"), false);
      assert.equal(closed.html.includes(replacement.json.label.trackingNumber), false);
    } finally {
      restoreSettings();
      await providers.close();
    }
  });
});
