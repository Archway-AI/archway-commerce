// One error model across every write and route family: all 14 *Error classes map to `{ error, userErrors: [{ field, message, code }] }` with its HTTP status.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { UserError, WriteError } from "../admin/input.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { CheckoutRefused } from "../checkout/start.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { BatchError } from "../collect/validate.ts";
import { govPolicy, orders } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { EmailSendError } from "../email/transport.ts";
import { FulfillmentPortError } from "../fulfillment/port.ts";
import { baseGovernance } from "../governance/base.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { createKey, KeyError } from "../governance/keys.ts";
import { PolicyError } from "../governance/policy.ts";
import { GovernanceError } from "../governance/port.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { setLogSink } from "../ops/log.ts";
import { RecoverError } from "../ops/recover.ts";
import { orderApiRoutes } from "../orders/api.ts";
import { HoldError, parseHoldBody } from "../orders/holds.ts";
import { OrderQueryError } from "../orders/queries.ts";
import { RefundError } from "../orders/refund.ts";
import { PricingError } from "../pricing/engine.ts";
import { createApp } from "../server.ts";
import { TaxStatusError } from "../tax/status.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { mapError } from "./errors.ts";

type Json = Record<string, any>;

function assertUserErrors(res: { status: number; json: Json }, expectedStatus: number, label: string, expectedCode?: string) {
  assert.equal(res.status, expectedStatus, `${label}: got ${res.status} ${JSON.stringify(res.json)}`);
  assert.equal(typeof res.json.error, "string", `${label}: error string`);
  assert.ok(Array.isArray(res.json.userErrors) && res.json.userErrors.length >= 1, `${label}: userErrors non-empty array in ${JSON.stringify(res.json)}`);
  for (const e of res.json.userErrors) {
    assert.deepEqual(Object.keys(e).sort(), ["code", "field", "message"], `${label}: exact userError keys`);
    assert.ok(e.field === null || (Array.isArray(e.field) && e.field.every((s: unknown) => typeof s === "string")), `${label}: field is string[] | null`);
    assert.equal(typeof e.message, "string", `${label}: message is string`);
    assert.equal(typeof e.code, "string", `${label}: code is string`);
  }
  if (expectedCode) assert.equal(res.json.userErrors[0].code, expectedCode, `${label}: code`);
}

describe("unified error mapping", () => {
  test("maps all 14 *Error classes, CheckoutRefused and Postgres errors into one { error, userErrors } shape", () => {
    const refundWithOnce = new RefundError(409, "Stripe rejected");
    refundWithOnce.once = { giftCardCode: "ABCD-1234" };

    const cases: [string, unknown, number, string, string[] | null][] = [
      ["WriteError 400", new WriteError(400, "bad input"), 400, "INVALID", null],
      ["WriteError 404", new WriteError(404, "missing"), 404, "NOT_FOUND", null],
      ["UserError with field", new UserError(400, "bad qty", { field: "lines[0].quantity" }), 400, "INVALID", ["lines", "0", "quantity"]],
      ["GovernanceError 403", new GovernanceError(403, "observe_only", "blocked"), 403, "OBSERVE_ONLY", null],
      ["RefundError 409 + once", refundWithOnce, 409, "INVALID", null],
      ["HoldError 409", new HoldError(409, "not held"), 409, "INVALID", null],
      ["OrderQueryError 404", new OrderQueryError(404, "order not found"), 404, "NOT_FOUND", null],
      ["RecoverError 503", new RecoverError(503, "no stripe"), 503, "SERVICE_UNAVAILABLE", null],
      ["BatchError 413", new BatchError(413, "too large"), 413, "PAYLOAD_TOO_LARGE", null],
      ["TaxStatusError 502", new TaxStatusError("bad key"), 502, "UPSTREAM_ERROR", null],
      ["FulfillmentPortError shipped", new FulfillmentPortError("shipped", "left warehouse"), 409, "SHIPPED", null],
      ["FulfillmentPortError not_found", new FulfillmentPortError("not_found", "unknown"), 404, "NOT_FOUND", null],
      ["FulfillmentPortError rejected", new FulfillmentPortError("rejected", "no lines"), 400, "REJECTED", null],
      ["FulfillmentPortError unavailable", new FulfillmentPortError("unavailable", "down"), 502, "UNAVAILABLE", null],
      ["KeyError", new KeyError("bad key"), 400, "INVALID", null],
      ["PolicyError", new PolicyError("bad policy"), 400, "POLICY_INVALID", null],
      ["EmailSendError", new EmailSendError("smtp failed"), 502, "UPSTREAM_ERROR", null],
      ["PricingError", new PricingError("invalid_money", "negative"), 400, "INVALID_MONEY", null],
      ["CheckoutRefused", new CheckoutRefused("out_of_stock", "sold out"), 409, "OUT_OF_STOCK", null],
      ["pg 23505", Object.assign(new Error("dup"), { code: "23505" }), 409, "TAKEN", null],
      ["pg 23503 category", Object.assign(new Error("fk"), { code: "23503", constraint: "cm__products_category_fk" }), 400, "INVALID", ["categoryId"]],
      ["pg 23001", Object.assign(new Error("restrict"), { code: "23001" }), 409, "INVALID", null],
      ["pg 23514", Object.assign(new Error("check"), { code: "23514" }), 409, "INVALID", null],
    ];

    for (const [label, err, status, code, field] of cases) {
      const mapped = mapError(err);
      assert.ok(mapped, label);
      assert.equal(mapped.status, status, label);
      assert.equal(typeof mapped.body.error, "string", label);
      assert.equal(mapped.body.userErrors.length, 1, label);
      assert.deepEqual(mapped.body.userErrors[0].field, field, label);
      assert.equal(mapped.body.userErrors[0].code, code, label);
    }

    const onceMapped = mapError(refundWithOnce)!;
    assert.equal(onceMapped.body.giftCardCode, "ABCD-1234");
    const govMapped = mapError(new GovernanceError(403, "observe_only", "blocked"))!;
    assert.equal(govMapped.body.code, "observe_only");
    assert.equal(mapError(new Error("unexpected")), undefined);
  });

  test("a RefundError keeps #63's body: no userErrors on 5xx, ACCESS_DENIED on 403, #35's field userErrors on 4xx (REFUNDUI1)", () => {
    const timeout = new RefundError(502, "Stripe did not confirm the refund.", true);
    assert.deepEqual(mapError(timeout), { status: 502, body: { error: "Stripe did not confirm the refund." } });
    timeout.once = { giftCardCode: "ABCD-1234" };
    assert.deepEqual(mapError(timeout), { status: 502, body: { error: "Stripe did not confirm the refund.", giftCardCode: "ABCD-1234" } });

    const denied = mapError(new RefundError(403, "Not yours to refund"))!;
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.body.userErrors, [{ field: null, message: "Not yours to refund", code: "ACCESS_DENIED" }]);

    const fieldError = new RefundError(400, "bad quantity", false, [{ field: ["refundLineItems", "0", "quantity"], message: "bad quantity", code: "INVALID" }]);
    assert.deepEqual(mapError(fieldError), { status: 400, body: { error: "bad quantity", userErrors: fieldError.userErrors } });
  });
});

describe("every route family returns the same { error, userErrors } error shape", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Hono;
  let ownerKey: string;
  let staffKey: string;
  let agentKey: string;
  let restoreLog: () => void;

  const req = async (method: string, path: string, body?: unknown, key: string | null = ownerKey, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const admin = (method: string, path: string, body?: unknown, key: string | null = ownerKey, headers: Record<string, string> = {}) =>
    req(method, `/admin/v1/orgs/${shop.orgId}${path}`, body, key, headers);

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("errs");
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
    const failingTax = { read: async () => { throw new TaxStatusError("Invalid API Key"); } };
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: { ...adminDepsFromEnv({}), taxStatus: failingTax },
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });
    ownerKey = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive" })).key;
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam" });
    staffKey = staff.key;
    agentKey = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
  });

  after(async () => { restoreLog(); await t.drop(); });

  test("auth, catalog, pricing, tax, content, bundles, inventory, gift cards, returns, subscriptions, importer, ops and collect all answer with userErrors", async () => {
    // Auth 401
    assertUserErrors(await admin("GET", "/orders", undefined, null), 401, "auth 401", "UNAUTHORIZED");

    // Catalog
    const badProd = await admin("POST", "/products", { title: "" });
    assertUserErrors(badProd, 400, "catalog product 400", "INVALID");
    assert.deepEqual(badProd.json.userErrors[0].field, ["title"]);
    const dupProd = await admin("POST", "/products", { title: "Dup", handle: "tee" });
    assertUserErrors(dupProd, 409, "catalog duplicate handle 409", "TAKEN");

    // Pricing & Tax
    assertUserErrors(await admin("POST", "/discounts", { kind: "bogus" }), 400, "pricing discount 400", "INVALID");
    assertUserErrors(await admin("GET", "/tax/stripe-status"), 502, "tax status 502", "UPSTREAM_ERROR");

    // Content & Blogs
    assertUserErrors(await admin("POST", "/blogs", { title: "" }), 400, "content blog 400", "INVALID");
    assertUserErrors(await admin("POST", "/redirects", { path: "no-slash", target: "/a" }), 400, "content redirect 400", "INVALID");

    // Bundles & Inventory
    assertUserErrors(await admin("POST", "/bundles", { title: "B", components: [] }), 400, "bundles 400", "INVALID");
    assertUserErrors(await admin("POST", "/inventory/adjustments", { reason: "bogus", name: "available", changes: [] }), 400, "inventory 400", "INVALID");

    // Gift cards & Returns
    assertUserErrors(await admin("POST", "/gift-cards", { initialValue: "-5" }), 400, "gift-cards 400", "INVALID");
    assertUserErrors(await admin("POST", `/returns/${randomUUID()}/approve`, {}), 404, "returns 404", "NOT_FOUND");

    // Subscriptions
    assertUserErrors(await admin("POST", "/selling-plan-groups", { name: "G", plans: [] }), 400, "subscriptions 400", "INVALID");

    // Importer
    assertUserErrors(await admin("POST", "/orders/import", {}), 400, "importer 400", "INVALID");

    // Ops recover
    assertUserErrors(await admin("POST", "/checkouts/not-a-ref/recover"), 400, "ops recover 400", "INVALID");
    assertUserErrors(await admin("POST", `/checkouts/${randomUUID()}/recover`), 404, "ops recover 404", "NOT_FOUND");

    // Collect pixel ingest & Hydrogen FEC
    assertUserErrors(await req("POST", "/api/collect", "{bad json", null), 400, "collect 400", "INVALID");
    assertUserErrors(await req("POST", "/.well-known/shopify/fec/produce", "{bad json", null), 400, "hydrogen fec 400", "INVALID");
    assertUserErrors(
      await req("POST", "/.well-known/shopify/fec/produce", { event_name: "page_view", analytics_allowed: false }, null),
      // m1/v1's multi-shop resolution answers before consent is read: with no shop named, this request is a 401.
      401,
      "hydrogen fec 401 no shop",
      "UNAUTHORIZED",
    );

    // PII guard 403 on customer CSV export for agent without customer_pii scope
    const piiExport = await admin("GET", "/customers/export.csv", undefined, agentKey);
    assertUserErrors(piiExport, 403, "pii export 403", "FORBIDDEN");
    assert.equal(piiExport.json.userErrors[0].field, null);
  });

  test("orders, cancel, holds, refunds and governance answer the same { error, userErrors } shape", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "err@example.com");
    const pi = "pi_err_model_1";
    const ev = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi }));
    assert.equal((await deliver(app, shop.orgId, ev)).status, 200);
    const [order] = await t.db.select().from(orders).where(orders.stripePaymentIntentId ? undefined : undefined).then((rows) => rows.filter((r) => r.stripePaymentIntentId === pi));

    // Orders reads
    assertUserErrors(await admin("GET", "/orders?limit=0"), 400, "orders list 400", "INVALID");
    assertUserErrors(await admin("GET", "/orders/999999"), 404, "orders get 404", "NOT_FOUND");

    // Order cancel, edit, fulfillment, draft
    assertUserErrors(await admin("POST", `/orders/${order.number}/cancel`, { reason: "nope", restock: true }), 400, "cancel 400", "INVALID");
    assertUserErrors(await admin("POST", `/orders/${order.number}/edits`, { by: "x", changes: [] }), 400, "edit 400", "INVALID");
    assertUserErrors(await admin("POST", `/orders/${order.number}/fulfillments`, { lines: [] }), 400, "fulfillment 400", "INVALID");
    assertUserErrors(await admin("POST", "/draft-orders", { lines: [] }), 400, "draft 400", "INVALID");

    // Holds (including NUL-byte rejection in note and by)
    assertUserErrors(await admin("POST", `/orders/${order.number}/hold`, { resolution: "nope", note: "x" }), 400, "hold 400", "INVALID");
    const holdNulNote = await admin("POST", `/orders/${order.number}/hold`, { resolution: "released", note: "bad\0note" });
    assertUserErrors(holdNulNote, 400, "hold 400 nul note", "INVALID");
    assert.deepEqual(holdNulNote.json.userErrors[0].field, ["note"]);
    assert.throws(
      () => parseHoldBody({ resolution: "released", note: "ok", by: "admin\0name" }),
      (e: unknown) => e instanceof HoldError && e.status === 400 && e.userErrors?.[0]?.code === "INVALID" && e.userErrors[0].field?.[0] === "by",
    );
    assertUserErrors(await admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: "x", note: "y" }), 409, "hold 409 not held", "INVALID");
    assertUserErrors(await admin("POST", "/orders/999999/hold", { resolution: "released", by: "x", note: "y" }), 404, "hold 404", "NOT_FOUND");

    // Invalid orgId on orderApiRoutes preserves field: ["orgId"] in userErrors
    const orderApp = orderApiRoutes(t.db, runtimeFor(t.db, standaloneGovernance(t.db), {}));
    const badOrgRes = await orderApp.request("/admin/v1/orgs/not-a-uuid/orders");
    const badOrg = { status: badOrgRes.status, json: (await badOrgRes.json()) as Json };
    assertUserErrors(badOrg, 400, "orderApiRoutes bad orgId", "INVALID");
    assert.deepEqual(badOrg.json.userErrors[0].field, ["orgId"]);

    // Refunds
    assertUserErrors(await admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 0, reason: "x" }), 400, "refund 400", "INVALID");
    assertUserErrors(await admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 999999, reason: "x" }), 409, "refund 409 over", "INVALID");
    assertUserErrors(await admin("POST", "/orders/999999/refunds", { amountMinor: 100, reason: "x" }), 404, "refund 404", "NOT_FOUND");
    stripe.failCreateRefund = true;
    const refund502 = await admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "down" });
    stripe.failCreateRefund = false;
    // #63's refund body: a 5xx refund answers with its message alone, no userErrors (REFUNDUI1).
    assert.equal(refund502.status, 502, JSON.stringify(refund502.json));
    assert.equal(typeof refund502.json.error, "string");
    assert.equal(refund502.json.userErrors, undefined, JSON.stringify(refund502.json));

    // Governance (approvals, self-approval, bad header, observe-only)
    assertUserErrors(await admin("GET", "/approvals?status=bogus"), 400, "approvals bad status", "BAD_STATUS");
    assertUserErrors(await admin("GET", `/approvals/${randomUUID()}`), 404, "approvals not found", "NOT_FOUND");
    const pending = await admin("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "staff" }, staffKey);
    assert.equal(pending.status, 202);
    const selfApprove = await admin("POST", `/approvals/${pending.json.requestId}/approve`, {}, staffKey);
    assertUserErrors(selfApprove, 403, "governance self_approval", "SELF_APPROVAL");
    assert.equal(selfApprove.json.code, "self_approval");
    assertUserErrors(await admin("POST", "/products", { title: "X", handle: "x" }, staffKey, { "x-archway-approval": "maybe" }), 400, "governance bad header", "BAD_APPROVAL_HEADER");

    // Governance observe-only
    await t.db.insert(govPolicy).values({ orgId: shop.orgId, rules: { "cm.product.create": { level: 0 } } });
    const denied = await admin("POST", "/products", { title: "X", handle: "x-obs" }, ownerKey);
    assertUserErrors(denied, 403, "governance observe_only", "OBSERVE_ONLY");
    assert.equal(denied.json.code, "observe_only");

    // Governance Base mode 409 executed_by_base
    const fake = await new FakeBase().start();
    try {
      fake.setRule(shop.orgId, "cm.payment.refund", { level: 2 });
      const baseApp = await createApp(t.db, fakeDeps(stripe), {
        admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
        governance: baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 500 }),
      });
      const r = await baseApp.request(`/admin/v1/orgs/${shop.orgId}/orders/${order.number}/refunds`, {
        method: "POST",
        headers: { authorization: `Bearer ${agentKey}`, "content-type": "application/json" },
        body: JSON.stringify({ amountMinor: 100, reason: "base" }),
      });
      const body = (await r.json()) as Json;
      assertUserErrors({ status: r.status, json: body }, 409, "base executed_by_base", "EXECUTED_BY_BASE");
      assert.equal(body.error, "executed_by_base");
    } finally {
      await fake.stop();
    }
  });
});
