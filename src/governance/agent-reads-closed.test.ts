// The eight columns that agent-reads.test.ts first listed as dated exceptions (CORRECT2). Six stay hidden from an agent key without customer_pii: an order's attributes and
// imported history, the staff addresses, the two payment links, and the keys of a draft line or an edit change that nobody listed. Everyone else reads them as before.
// The other two, a draft's shipping title and the lines' titles, variant titles and SKUs, are the shop's own product and rate names and an agent reads them (coordinator, 8 Dec).
// The crawl in agent-reads.test.ts proves the agent side for every column; this file proves the other side, on rows made the way the product makes them, so that hiding a
// column cannot also hide it from a person or from an agent that holds the scope. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "./keys.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;
const GIFT = "Happy birthday Ada, from Bob";
const LINE_GIFT = "Engrave: for Ada with love";
const STAFF_MAIL = "ops.desk@shop.example";
const CUSTOM_TITLE = "Gift wrap";
const CUSTOM_SKU = "WRAP-1";
const EDIT_CUSTOM_TITLE = "Engraving";
const SHIPPING_TITLE = "Courier";
const HISTORY_WORDS = "Imported: Ada asked for a gift receipt";

describe("the columns that used to be dated exceptions", () => {
  let w: OrderWorld;
  let owner: string; let staff: string; let agent: string; let scoped: string; let scopedId: string;
  let orderNumber: number; let importedNumber: number; let draftId: string; let editId: string; let draftOrderNumber: number;
  let catalogueTitle = "";

  before(async () => {
    w = await orderWorld("agentclosed");
    const o = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
    const s = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    const a = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: s.id });
    const b = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Scoped Agent", onBehalfOf: s.id });
    [owner, staff, agent, scoped, scopedId] = [o.key, s.key, a.key, b.key, b.id];
    assert.equal((await w.admin("POST", `/keys/${scopedId}/scopes`, { scope: "customer_pii" })).status, 200);

    // An order with the buyer's cart attributes and a line property.
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    orderNumber = order.number;
    // Checkout copies them from the cart and the order never changes them, so the immutable-column triggers are off for this one write.
    const planter = await w.t.pool.connect();
    try {
      await planter.query("set session_replication_role = replica");
      await planter.query("update base.cm__orders set attributes = $2::jsonb where org_id = $1 and id = $3", [w.shop.orgId, JSON.stringify([{ key: "gift_message", value: GIFT }]), order.id]);
      await planter.query("update base.cm__order_lines set attributes = $2::jsonb where org_id = $1 and order_id = $3", [w.shop.orgId, JSON.stringify([{ key: "engraving", value: LINE_GIFT }]), order.id]);
      await planter.query("reset session_replication_role");
    } finally { planter.release(); }

    // An imported Shopify order: its history is stored on the order.
    const imported = await w.ok("POST", "/orders/import", {
      sourceIdentifier: "legacy shop 1", name: "#9911", email: "imported@example.com", currency: "CAD", processedAt: "2026-11-01T00:00:00Z", financialStatus: "PAID",
      note: HISTORY_WORDS, totalMinor: 1000, lineItems: [{ title: "old shop item", quantity: 1, priceMinor: 1000 }],
    }, 201);
    importedNumber = imported.order?.number ?? imported.number;

    // The shop's staff addresses.
    const listDigest = (await w.admin("GET", "/shop/details")).json.shop.staffNotificationDigest;
    await w.ok("PATCH", "/shop/details", { staffNotificationAddresses: [STAFF_MAIL], expectedDigest: listDigest }, 200);

    // A draft with a catalogue line and a custom line, a shipping line typed by the caller, completed into a payment link.
    const draft = await w.ok("POST", "/draft-orders", {
      email: "draft.buyer@example.com", lineItems: [{ variantId: w.shop.B.id, quantity: 1 }, { title: CUSTOM_TITLE, originalUnitPrice: "5.00", quantity: 1, sku: CUSTOM_SKU }],
      shippingLine: { title: SHIPPING_TITLE, price: "7.00" },
    }, 201);
    draftId = draft.draftOrder.id;
    catalogueTitle = draft.draftOrder.lines[0].title;
    assert.ok(catalogueTitle, "the catalogue line has its product's title");
    const completed = await w.ok("POST", `/draft-orders/${draftId}/complete`, { expectedVersion: draft.draftOrder.version }, 201);
    draftOrderNumber = completed.order?.number ?? completed.draftOrder?.orderNumber;
    assert.ok(draftOrderNumber, JSON.stringify(completed).slice(0, 300));

    // An order edit that adds a catalogue variant and a custom item, with a payment link for the balance.
    const start = await w.ok("POST", `/orders/${orderNumber}/edit-sessions`, {}, 201);
    const sessionId = start.calculatedOrder.id;
    await w.ok("POST", `/edit-sessions/${sessionId}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    await w.ok("POST", `/edit-sessions/${sessionId}/custom-items`, { title: EDIT_CUSTOM_TITLE, price: { amount: "5.00", currencyCode: "CAD" }, quantity: 1, requiresShipping: false, taxable: false }, 201);
    const edit = await w.ok("POST", `/edit-sessions/${sessionId}/commit`, { collectBalance: "payment_link" }, 201);
    editId = edit.orderEdit.id;
    assert.match(edit.paymentUrl, /^https:\/\//);
  });
  after(async () => { await w.done(); });

  const read = async (key: string, path: string): Promise<{ text: string; json: Json }> => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 200, path);
    const text = await res.text();
    return { text, json: JSON.parse(text) };
  };
  const PATHS = () => ["/shop/details", `/orders/${orderNumber}`, `/orders/${importedNumber}`, `/orders/${orderNumber}/edits`, "/draft-orders", `/draft-orders/${draftId}`];

  test("an agent without customer_pii reads none of the six hidden columns, and the rows they sit in are still listed", async () => {
    const all = (await Promise.all(PATHS().map((p) => read(agent, p)))).map((r) => r.text).join("\n");
    for (const words of [GIFT, LINE_GIFT, STAFF_MAIL, HISTORY_WORDS, "checkout.stripe"]) assert.equal(all.includes(words), false, `leaks: ${words}`);
    const details = (await read(agent, "/shop/details")).json.shop;
    assert.equal(details.staffNotificationAddresses, null);
    assert.ok(details.version >= 1, "the version an edit needs still shows");

    const order = (await read(agent, `/orders/${orderNumber}`)).json;
    assert.equal(order.order.attributes, null);
    assert.equal(order.lines[0].attributes, null);
    assert.equal(order.order.shopifyHistory ?? null, null);
    assert.ok(order.edits.length >= 1 && order.edits.every((e: Json) => e.paymentUrl === null), "the edit is listed, its payment link is not");
    const imported = (await read(agent, `/orders/${importedNumber}`)).json;
    assert.equal(imported.order.shopifyHistory, null, "an imported order's history key stays, emptied");

    const draft = (await read(agent, `/draft-orders/${draftId}`)).json.draftOrder;
    assert.equal(draft.paymentUrl, null);
    assert.equal(draft.status, "completed");
  });

  test("a draft line and an edit change keep what an agent needs to work with them: ids, quantities, prices, titles and SKUs, a custom item's included", async () => {
    const draft = (await read(agent, `/draft-orders/${draftId}`)).json.draftOrder;
    const [catalogue, custom] = draft.lines;
    assert.equal(catalogue.variantId, w.shop.B.id);
    assert.equal(catalogue.title, catalogueTitle);
    assert.equal(catalogue.quantity, 1);
    assert.match(catalogue.unitPriceMinor, /^\d+$/);
    assert.equal(custom.variantId, null);
    assert.deepEqual([custom.title, custom.sku], [CUSTOM_TITLE, CUSTOM_SKU], "a custom item's title and SKU are the shop's own names");
    assert.equal(custom.quantity, 1);
    assert.equal(custom.unitPriceMinor, "500");
    assert.equal(custom.requiresShipping, true);
    assert.equal(draft.shippingTitle, SHIPPING_TITLE);

    const edits = (await read(agent, `/orders/${orderNumber}/edits`)).json.edits ?? (await read(agent, `/orders/${orderNumber}/edits`)).json;
    const changes = (Array.isArray(edits) ? edits : edits.orderEdits ?? []).flatMap((e: Json) => e.changes);
    assert.equal(changes.length, 2);
    const withVariant = changes.find((c: Json) => c.variantId === w.shop.A.id);
    const customChange = changes.find((c: Json) => c.variantId === null);
    assert.ok(withVariant.title, "a catalogue add keeps its title");
    assert.equal(customChange.title, EDIT_CUSTOM_TITLE);
    assert.deepEqual([withVariant.op, withVariant.fromQuantity, withVariant.toQuantity], ["add", 0, 1]);
    assert.deepEqual([customChange.op, customChange.toQuantity, customChange.unitPriceMinor], ["add", 1, "500"]);
  });

  test("an agent without customer_pii reads a custom item's title and SKU, and the shipping title, on every route that shows them", async () => {
    const draft = (await read(agent, `/draft-orders/${draftId}`)).json.draftOrder;
    assert.deepEqual([draft.lines[1].title, draft.lines[1].sku, draft.shippingTitle], [CUSTOM_TITLE, CUSTOM_SKU, SHIPPING_TITLE], "the draft");
    const order = (await read(agent, `/orders/${draftOrderNumber}`)).json;
    for (const words of [CUSTOM_TITLE, CUSTOM_SKU, SHIPPING_TITLE]) assert.ok(JSON.stringify(order).includes(words), `the completed order: ${words}`);
    assert.equal(order.order.shippingMethod.title, SHIPPING_TITLE, "the shipping title on the order");
    assert.ok(order.lines.some((l: Json) => l.productTitle === CUSTOM_TITLE && l.sku === CUSTOM_SKU), "the completed order's lines");
    const fulfilment = (await read(agent, `/orders/${draftOrderNumber}/fulfillment-orders`)).text;
    for (const words of [CUSTOM_TITLE, CUSTOM_SKU]) assert.ok(fulfilment.includes(words), `the fulfilment orders: ${words}`);
    const start = await w.ok("POST", `/orders/${draftOrderNumber}/edit-sessions`, {}, 201);
    const session = (await read(agent, `/edit-sessions/${start.calculatedOrder.id}`)).text;
    for (const words of [CUSTOM_TITLE, CUSTOM_SKU]) assert.ok(session.includes(words), `an edit session: ${words}`);
    const edits = (await read(agent, `/orders/${orderNumber}/edits`)).text;
    assert.ok(edits.includes(EDIT_CUSTOM_TITLE), "the order's edits");
  });

  test("an agent's own draft create and update answer its custom line's title and SKU and its shipping title", async () => {
    const made = await w.admin("POST", "/draft-orders", { email: "agent.draft@example.com", lineItems: [{ title: "Agent wrap", originalUnitPrice: "3.00", quantity: 1, sku: "AGENT-1" }], shippingLine: { title: "Agent courier", price: "4.00" } }, agent);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const line = made.json.draftOrder.lines[0];
    assert.deepEqual([line.title, line.sku, made.json.draftOrder.shippingTitle], ["Agent wrap", "AGENT-1", "Agent courier"], "the create answer");
    const changed = await w.admin("PATCH", `/draft-orders/${made.json.draftOrder.id}`, { expectedVersion: made.json.draftOrder.version, lineItems: [{ title: "Agent wrap 2", originalUnitPrice: "3.00", quantity: 2, sku: "AGENT-2" }], shippingLine: { title: "Agent courier 2", price: "4.00" } }, agent);
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    const after = changed.json.draftOrder;
    assert.deepEqual([after.lines[0].title, after.lines[0].sku, after.shippingTitle], ["Agent wrap 2", "AGENT-2", "Agent courier 2"], "the update answer");
  });

  test("the owner, a staff key, the shared token and an agent that holds customer_pii read exactly what they read before", async () => {
    for (const path of PATHS()) {
      const owners = await read(owner, path);
      for (const [who, key] of [["staff", staff], ["shared token", ADMIN_TOKEN], ["scoped agent", scoped]] as const) assert.equal((await read(key, path)).text, owners.text, `${who} reads ${path} as the owner does`);
    }
    const all = (await Promise.all(PATHS().map((p) => read(owner, p)))).map((r) => r.text).join("\n");
    for (const words of [GIFT, LINE_GIFT, STAFF_MAIL, SHIPPING_TITLE, CUSTOM_TITLE, CUSTOM_SKU, EDIT_CUSTOM_TITLE, HISTORY_WORDS, "checkout.stripe"]) assert.ok(all.includes(words), `the owner no longer reads: ${words}`);
  });

  test("an open edit session still shows an agent the ids and quantities of its staged lines: only a line's own shape is hidden, not every line-like object", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const start = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const sessionId = start.calculatedOrder.id;
    await w.ok("POST", `/edit-sessions/${sessionId}/variants`, { variantId: w.shop.A.id, quantity: 2 }, 201);
    const asOwner = (await read(owner, `/edit-sessions/${sessionId}`)).json.calculatedOrder.lines;
    const asAgent = (await read(agent, `/edit-sessions/${sessionId}`)).json.calculatedOrder.lines;
    assert.equal(asOwner.length, 2);
    assert.deepEqual(asAgent, asOwner, "a staged line reads the same to an agent as to the owner");
    assert.ok(asAgent.every((l: Json) => l.id && l.kind && l.quantity >= 1 && l.unitPriceMinor !== null));
  });

  test("an agent without customer_pii can still ask to change the staff addresses; a person approves it and the list changes", async () => {
    // cm.shop.details_update is level 1: an agent's request waits for a person. The request is accepted without the agent reading the list, and the approval page does not echo it to the agent.
    // The agent reads the digest of the list (it names no address) and sends it back: the request guards the list it read.
    const digest = (await read(agent, "/shop/details")).json.shop.staffNotificationDigest;
    assert.match(digest, /^[0-9a-f]{64}$/, "an agent reads the digest");
    const asked = await w.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["agent.set@shop.example"], expectedDigest: digest }, agent);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const seen = await read(agent, `/approvals/${asked.json.requestId}`);
    assert.equal(seen.text.includes("agent.set@shop.example"), false, "the agent does not read the list it asked for");
    assert.equal((await read(owner, `/approvals/${asked.json.requestId}`)).text.includes("agent.set@shop.example"), true, "the approver reads it");
    const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, owner);
    assert.ok(approved.status < 300, JSON.stringify(approved.json));
    const { rows } = await w.t.pool.query("select staff_notification_addresses as list from base.cm__shops where org_id = $1", [w.shop.orgId]);
    assert.deepEqual(rows[0].list, ["agent.set@shop.example"]);
    assert.equal((await read(agent, "/shop/details")).json.shop.staffNotificationAddresses, null);
    assert.deepEqual((await read(owner, "/shop/details")).json.shop.staffNotificationAddresses, ["agent.set@shop.example"]);
  });
});
