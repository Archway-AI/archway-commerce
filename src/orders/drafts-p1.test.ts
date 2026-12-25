// Draft orders REST P1 capabilities:
//   - GET /admin/v1/orgs/:orgId/draft-orders?tag=<exact> server-side exact tag filter (finds matches past page 1)
//   - Per-line attributes on POST/PATCH draft-orders (variant lines, custom lines, and Shopify lineItems[].customAttributes)
//   - Verbatim copy of draft line attributes into cm__order_lines.attributes on /complete
//   - Emission as line_items[].properties in draft_orders/* Shopify webhooks
//   - PII redaction of draft line attributes for agents without customer_pii
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { customers, draftOrders, govKeys, orderLines } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("draft orders ?tag= filter and per-line attributes", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("draftsp1", { stockA: 20 }); });
  after(async () => { await w.done(); });

  test("GET /draft-orders?tag=<exact> filters server-side by exact tag membership beyond page 1", async () => {
    const targetTag = "reconcile-key:cycle-101";
    const target = (await w.ok("POST", "/draft-orders", {
      email: "tagged@example.com",
      lines: [{ title: "Cycle Item", quantity: 1, priceMinor: 0 }],
      tags: [targetTag, "batch-alpha"],
    }, 201)).draftOrder;

    // Insert 55 newer drafts (including one with a prefix-overlapping tag) so the target falls past the default limit=50 page.
    const newerTime = new Date(Date.now() + 60_000);
    for (let i = 0; i < 55; i++) {
      const legacyId = BigInt(9_000_000 + i);
      await w.t.db.insert(draftOrders).values({
        orgId: w.shop.orgId,
        id: crypto.randomUUID(),
        legacyId,
        number: 5000 + i,
        status: "open",
        email: `other${i}@example.com`,
        currency: "CAD",
        lines: [{ variantId: null, productId: null, title: `Other ${i}`, variantTitle: "", sku: null, quantity: 1, unitPriceMinor: "0", discountMinor: "0", requiresShipping: false }],
        subtotalMinor: 0n,
        discountMinor: 0n,
        shippingMinor: 0n,
        taxMinor: 0n,
        totalMinor: 0n,
        tags: i === 0 ? [`${targetTag}-extra`] : [`noise-${i}`],
        createdAt: new Date(newerTime.getTime() + i * 1000),
        updatedAt: new Date(newerTime.getTime() + i * 1000),
      });
    }

    // Default unfiltered list does not reach the older target draft.
    const page1 = await w.admin("GET", "/draft-orders");
    assert.equal(page1.status, 200);
    assert.equal(page1.json.draftOrders.length, 50);
    assert.equal(page1.json.draftOrders.some((d: any) => d.id === target.id), false);

    // Exact ?tag= filter finds the older draft server-side and excludes prefix-overlapping tags.
    const filtered = await w.admin("GET", `/draft-orders?tag=${encodeURIComponent(targetTag)}`);
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.draftOrders.length, 1);
    assert.equal(filtered.json.draftOrders[0].id, target.id);

    // Substring/prefix tag matches nothing.
    const partial = await w.admin("GET", "/draft-orders?tag=reconcile-key:cycle");
    assert.equal(partial.status, 200);
    assert.deepEqual(partial.json.draftOrders, []);
  });

  test("persists line attributes on create/update, copies verbatim to order_lines on /complete, and emits line_items[].properties in webhooks", async () => {
    const variantAttrs = [{ key: "dedication", value: "To Alex" }, { key: "binding", value: "linen" }];
    const customAttrs = [{ key: "gift_note", value: "Wrap carefully" }];

    const created = (await w.ok("POST", "/draft-orders", {
      email: "attrs@example.com",
      lines: [
        { variantId: w.shop.B.id, quantity: 1, priceMinor: 0, attributes: variantAttrs },
        { title: "Gift Note Card", quantity: 1, priceMinor: 0, requiresShipping: false, attributes: customAttrs },
      ],
      tags: ["zero-dollar-fulfillment"],
    }, 201)).draftOrder;

    assert.deepEqual(created.lines[0].attributes, variantAttrs);
    assert.deepEqual(created.lines[1].attributes, customAttrs);

    // Reads return the attributes.
    const detail = (await w.admin("GET", `/draft-orders/${created.id}`)).json.draftOrder;
    assert.deepEqual(detail.lines[0].attributes, variantAttrs);
    assert.deepEqual(detail.lines[1].attributes, customAttrs);

    // PATCH updates line attributes.
    const updatedAttrs = [{ key: "dedication", value: "To Sam" }, { key: "binding", value: "hardcover" }];
    const patched = (await w.ok("PATCH", `/draft-orders/${created.id}`, {
      expectedVersion: created.version,
      lines: [
        { variantId: w.shop.B.id, quantity: 1, priceMinor: 0, attributes: updatedAttrs },
        { title: "Gift Note Card", quantity: 1, priceMinor: 0, requiresShipping: false, attributes: customAttrs },
      ],
    })).draftOrder;
    assert.deepEqual(patched.lines[0].attributes, updatedAttrs);

    // Shopify DraftOrderInput lineItems[].customAttributes also maps to line attributes.
    const shopifyDraft = (await w.ok("POST", "/draft-orders", {
      email: "shopify-attrs@example.com",
      lineItems: [
        { title: "Personalized Card", quantity: 1, originalUnitPrice: "0.00", customAttributes: [{ key: "monogram", value: "J.D." }] },
      ],
    }, 201)).draftOrder;
    assert.deepEqual(shopifyDraft.lines[0].attributes, [{ key: "monogram", value: "J.D." }]);

    // Draft webhook renderer emits properties: [{ name, value }] on line_items[].
    const rendered = await renderPayload(
      { db: w.t.db, orgId: w.shop.orgId, topic: "draft_orders/update", shopDomain: "shop.example", metafieldNamespaces: [], at: new Date(), memo: new Map() },
      { id: Number(patched.legacyId) },
    ) as { line_items: { properties: { name: string; value: string }[] }[] };
    assert.deepEqual(rendered.line_items[0].properties, [
      { name: "dedication", value: "To Sam" },
      { name: "binding", value: "hardcover" },
    ]);
    assert.deepEqual(rendered.line_items[1].properties, [
      { name: "gift_note", value: "Wrap carefully" },
    ]);

    // Completing the $0 draft copies line attributes verbatim into cm__order_lines.attributes.
    const completed = await w.ok("POST", `/draft-orders/${patched.id}/complete`, { expectedVersion: patched.version }, 201);
    const lines = await w.t.db.select().from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, completed.order.id)));
    const variantOrderLine = lines.find((l) => l.variantId === w.shop.B.id)!;
    const customOrderLine = lines.find((l) => l.variantId === null)!;
    assert.deepEqual(variantOrderLine.attributes, updatedAttrs);
    assert.deepEqual(customOrderLine.attributes, customAttrs);

    // Invalid & duplicate line attributes are refused with 400.
    const badAttr = await w.admin("POST", "/draft-orders", {
      lines: [{ variantId: w.shop.B.id, quantity: 1, attributes: [{ key: "", value: "x" }] }],
    });
    assert.equal(badAttr.status, 400);
    const dupAttr = await w.admin("POST", "/draft-orders", {
      lines: [{ variantId: w.shop.B.id, quantity: 1, attributes: [{ key: "dup", value: "a" }, { key: "dup", value: "b" }] }],
    });
    assert.equal(dupAttr.status, 400);

    // Agent without customer_pii reading the draft order gets line attributes redacted.
    const [ownerKey] = await w.t.db.select({ id: govKeys.id }).from(govKeys).where(and(eq(govKeys.orgId, w.shop.orgId), eq(govKeys.role, "owner"))).limit(1);
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "No PII Agent", onBehalfOf: ownerKey.id });
    const agentRead = await w.admin("GET", `/draft-orders/${patched.id}`, undefined, agent.key);
    assert.equal(agentRead.status, 200);
    assert.equal(JSON.stringify(agentRead.json).includes("To Sam"), false, "agent without customer_pii must not see draft line attributes");

    // GDPR erasure (`cm.customers.redact`) strips `attributes` across ALL draftOrders.lines (variant + custom).
    const redactCust = await w.ok("POST", "/customers", { email: "erase-draft-attrs@example.com", firstName: "Morgan", lastName: "Lee" }, 201);
    const redactCustId = redactCust.id ?? redactCust.customer?.id;
    const draftToErase = (await w.ok("POST", "/draft-orders", {
      customerId: redactCustId,
      email: "erase-draft-attrs@example.com",
      lines: [
        { variantId: w.shop.B.id, quantity: 1, priceMinor: 1000, attributes: [{ key: "engraving", value: "Morgan Private" }] },
        { title: "Personal Custom Item", quantity: 1, priceMinor: 500, attributes: [{ key: "secret_note", value: "Call Morgan at 555" }] },
      ],
    }, 201)).draftOrder;
    await w.ok("POST", `/customers/${redactCustId}/privacy/redact`, { by: "privacy-officer", reason: "erasure request" });
    const [erasedDraft] = await w.t.db.select().from(draftOrders)
      .where(and(eq(draftOrders.orgId, w.shop.orgId), eq(draftOrders.id, draftToErase.id)));
    assert.ok(erasedDraft);
    assert.deepEqual(erasedDraft.lines[0].attributes, []);
    assert.deepEqual(erasedDraft.lines[1].attributes, []);
    assert.equal(erasedDraft.lines[1].title, "[redacted]");
    assert.equal(JSON.stringify(erasedDraft.lines).includes("Morgan Private"), false);
    assert.equal(JSON.stringify(erasedDraft.lines).includes("Call Morgan"), false);
    void customers;
  });
});
