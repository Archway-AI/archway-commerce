import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("adminedits", { stockA: 20 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500 where org_id=$1", [w.shop.orgId]);
});
after(async () => { await w?.done(); });

async function request(query: string, variables: Json, token = ADMIN_TOKEN, key: string = randomUUID()) {
  const response = await w.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
    body: JSON.stringify({ query, variables }),
  });
  return await response.json() as Json;
}

const begin = `mutation($id:ID!) {
  orderEditBegin(id:$id) {
    calculatedOrder {
      id shippingLines { id } originalOrder { id } totalPriceSet { shopMoney { amount } }
      lineItems(first:10) { nodes { id quantity } }
    }
    orderEditSession { id }
    userErrors { message code }
  }
}`;
const commit = `mutation($id:ID!, $note:String) {
  orderEditCommit(id:$id, staffNote:$note, notifyCustomer:false) {
    order { id currentTotalPriceSet { shopMoney { amount } } } userErrors { code field message }
  }
}`;
const add = `mutation($id:ID!, $variant:ID!) {
  orderEditAddVariant(id:$id,variantId:$variant,quantity:1) {
    calculatedLineItem { id quantity variant { id } }
    calculatedOrder { id lineItems(first:10) { nodes { id } } addedLineItems(first:10) { nodes { id } } }
    userErrors { code field message }
  }
}`;
async function ok(doc: string, variables: Json, token = ADMIN_TOKEN, key: string = randomUUID()) {
  const result = await request(doc, variables, token, key);
  assert.equal(result.errors, undefined, JSON.stringify(result.errors));
  const payload = Object.values(result.data)[0] as Json;
  assert.deepEqual(payload.userErrors, []);
  return payload;
}

test("staged quantities, discounts and shipping use one calculation, then commit once without collecting money", async () => {
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
  const orderGid = adminGid("Order", order.legacyId);
  const started = await ok(begin, { id: orderGid });
  const id = started.calculatedOrder.id;
  const session = started.orderEditSession.id;
  const original = started.calculatedOrder.lineItems.nodes[0].id;
  assert.equal(started.calculatedOrder.originalOrder.id, orderGid);
  assert.equal(Number(started.calculatedOrder.totalPriceSet.shopMoney.amount), 15);
  const invalid = await request(`mutation($id:ID!, $ship:ID!) {
    orderEditUpdateShippingLine(id:$id,shippingLineId:$ship,shippingLine:{title:"Changed"}) {
      calculatedOrder { id } userErrors { code field }
    }
  }`, { id, ship: started.calculatedOrder.shippingLines[0].id });
  assert.deepEqual(invalid.data.orderEditUpdateShippingLine, {
    calculatedOrder: null, userErrors: [{ code: "INVALID", field: ["shippingLineId"] }],
  });
  const stock = await w.level(w.shop.A.id);
  const linkCalls = w.stripe.sessionCalls.length;
  const added = await ok(add, { id: session, variant: adminGid("ProductVariant", w.shop.A.id) });
  const line = added.calculatedLineItem.id;
  assert.ok(added.calculatedLineItem.variant.id);
  assert.deepEqual(added.calculatedOrder.lineItems.nodes, [{ id: original }]);
  assert.deepEqual(added.calculatedOrder.addedLineItems.nodes, [{ id: line }]);
  const change = await ok(`mutation($id:ID!, $line:ID!) {
    orderEditSetQuantity(id:$id,lineItemId:$line,quantity:2) {
      calculatedLineItem { quantity } userErrors { message }
    }
  }`, { id, line });
  assert.equal(change.calculatedLineItem.quantity, 2);
  const discounted = await ok(`mutation($id:ID!, $line:ID!) {
    orderEditAddLineItemDiscount(id:$id,lineItemId:$line,discount:{description:"Loyalty",percentValue:10}) {
      calculatedLineItem { hasStagedLineItemDiscount }
      addedDiscountStagedChange { id description }
      calculatedOrder { addedDiscountApplications(first:1) { nodes { id description } } totalOutstandingSet { shopMoney { amount } } }
      userErrors { message }
    }
  }`, { id, line });
  assert.equal(discounted.calculatedLineItem.hasStagedLineItemDiscount, true);
  assert.equal(discounted.addedDiscountStagedChange.description, "Loyalty");
  assert.equal(Number(discounted.calculatedOrder.totalOutstandingSet.shopMoney.amount), 36);
  const discount = discounted.calculatedOrder.addedDiscountApplications.nodes[0].id;
  const updated = await ok(`mutation($id:ID!, $discount:ID!) {
    orderEditUpdateDiscount(id:$id,discountApplicationId:$discount,discount:{fixedValue:{amount:"3.00",currencyCode:CAD}}) {
      calculatedOrder { addedDiscountApplications(first:1) { nodes { id description } } subtotalPriceSet { shopMoney { amount } } }
      userErrors { message code }
    }
  }`, { id, discount });
  assert.deepEqual(updated.calculatedOrder.addedDiscountApplications.nodes, [{ id: discount, description: "Loyalty" }]);
  assert.equal(Number(updated.calculatedOrder.subtotalPriceSet.shopMoney.amount), 47);
  await ok(`mutation($id:ID!, $discount:ID!) {
    orderEditRemoveDiscount(id:$id,discountApplicationId:$discount) { userErrors { message code } }
  }`, { id, discount });
  const shipping = await ok(`mutation($id:ID!) {
    orderEditAddShippingLine(id:$id,shippingLine:{title:"Express",price:{amount:"8.00",currencyCode:CAD}}) {
      calculatedShippingLine { id stagedStatus } userErrors { message code }
    }
  }`, { id });
  assert.equal(shipping.calculatedShippingLine.stagedStatus, "ADDED");
  const ship = shipping.calculatedShippingLine.id;
  const changed = await ok(`mutation($id:ID!, $ship:ID!) {
    orderEditUpdateShippingLine(id:$id,shippingLineId:$ship,shippingLine:{price:{amount:"6.00",currencyCode:CAD}}) {
      calculatedOrder { totalPriceSet { shopMoney { amount } } } userErrors { message code }
    }
  }`, { id, ship });
  assert.equal(Number(changed.calculatedOrder.totalPriceSet.shopMoney.amount), 61);
  await ok(`mutation($id:ID!, $ship:ID!) {
    orderEditRemoveShippingLine(id:$id,shippingLineId:$ship) { userErrors { message code } }
  }`, { id, ship });
  const custom = await ok(`mutation($id:ID!) {
    orderEditAddCustomItem(id:$id,title:"Gift wrap",price:{amount:"2.50",currencyCode:CAD},quantity:1) {
      calculatedOrder { subtotalLineItemsQuantity totalPriceSet { shopMoney { amount } } } userErrors { message }
    }
  }`, { id });
  assert.equal(custom.calculatedOrder.subtotalLineItemsQuantity, 4);
  assert.equal(Number(custom.calculatedOrder.totalPriceSet.shopMoney.amount), 57.5);
  assert.deepEqual(await w.level(w.shop.A.id), stock);
  const preview = await request(`query($id:ID!, $session:ID!) {
    node(id:$id) { ... on CalculatedOrder { id originalOrder { currentTotalPriceSet { shopMoney { amount } } } } }
    orderEditSession(id:$session) { id }
  }`, { id, session });
  assert.equal(preview.errors, undefined, JSON.stringify(preview.errors));
  assert.equal(preview.data.orderEditSession.id, session);
  assert.equal(Number(preview.data.node.originalOrder.currentTotalPriceSet.shopMoney.amount), 15);
  const key = randomUUID();
  const done = await ok(commit, { id, note: "Gift wrap" }, ADMIN_TOKEN, key);
  assert.equal(Number(done.order.currentTotalPriceSet.shopMoney.amount), 57.5);
  assert.deepEqual(await ok(commit, { id, note: "Gift wrap" }, ADMIN_TOKEN, key), done);
  const conflict = await request(commit, { id, note: "Changed" }, ADMIN_TOKEN, key);
  assert.ok(conflict.data.orderEditCommit.userErrors.length);
  assert.equal((await w.t.pool.query("select id from base.cm__order_edits where order_id=$1", [order.id])).rowCount, 1);
  assert.equal(w.stripe.sessionCalls.length, linkCalls);
  assert.deepEqual(await w.violations(), []);
});

test("one app cannot read or change another editor's work and older orders stay out of scope", async () => {
  const orgId = w.shop.orgId;
  const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
  async function install(title: string, scopes: string[]) {
    return withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
  }
  const author = await install("Editor", ["write_order_edits", "read_orders"]);
  const peer = await install("Different editor", ["write_order_edits", "read_orders"]);
  const reader = await install("Observer", ["read_order_edits"]);
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
  const orderId = adminGid("Order", order.legacyId);
  const started = await ok(begin, { id: orderId }, author);
  const id = started.orderEditSession.id;
  const lookup = "query($id:ID!) { orderEditSession(id:$id) { id } }";
  const other = await seedShop(w.db);
  const otherStaff = await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" });
  for (const token of [peer, otherStaff.key]) {
    const response = await request(lookup, { id }, token);
    assert.deepEqual(response.data, { orderEditSession: null });
    const bad = await request(add, { id, variant: adminGid("ProductVariant", w.shop.A.id) }, token);
    assert.ok(bad.data.orderEditAddVariant.userErrors.length);
  }
  assert.ok((await request(begin, { id: orderId }, reader)).errors.length);
  const exempt = await request(`mutation($id:ID!) {
    orderEditAddCustomItem(id:$id,title:"Gift",price:{amount:"1",currencyCode:CAD},quantity:1,taxable:false) { userErrors { field } }
  }`, { id }, author);
  assert.deepEqual(exempt.data.orderEditAddCustomItem.userErrors[0].field, ["taxable"]);
  await w.t.pool.query("update base.cm__orders set created_at=now()-interval '75 days' where id=$1", [order.id]);
  assert.deepEqual((await request(lookup, { id }, author)).data, { orderEditSession: null });
  assert.equal((await w.t.pool.query("select version from base.cm__order_edit_sessions where order_id=$1", [order.id])).rows[0].version, 1);
});

test("changing a staged price after the commit request invalidates the approval", async () => {
  const orgId = w.shop.orgId;
  const staff = await createKey(w.db, { orgId, kind: "person", role: "staff", display: "Editor" });
  const token = (await createKey(w.db, { orgId, kind: "agent", display: "Assistant", onBehalfOf: staff.id })).key;
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
  const id = (await ok(begin, { id: adminGid("Order", order.id) }, token)).calculatedOrder.id;
  const added = await ok(add, { id, variant: adminGid("ProductVariant", w.shop.A.id) }, token);
  const key = randomUUID();
  const pending = await request(commit, { id }, token, key);
  assert.equal(pending.data.orderEditCommit.userErrors[0].code, "PENDING_APPROVAL");
  const [row] = (await w.t.pool.query(
    "select id, params from base.cm__gov_requests where org_id=$1 and action='cm.order_edit.commit' and idempotency_key=$2",
    [orgId, key],
  )).rows;
  assert.equal(row.params.approved.balanceMinor, "2000");
  await ok(`mutation($id:ID!, $line:ID!) {
    orderEditAddLineItemDiscount(id:$id, lineItemId:$line, discount:{percentValue:25}) { userErrors { message } }
  }`, { id, line: added.calculatedLineItem.id }, token);
  const approval = await w.admin("POST", `/approvals/${row.id}/approve`, {});
  assert.equal(approval.json.approval.outcome.code, "TERMS_CHANGED");
  assert.equal((await w.t.pool.query("select id from base.cm__order_edits where order_id=$1", [order.id])).rowCount, 0);
});

test("tax-inclusive prices on original and added lines reconcile with the payable amount", async () => {
  await w.t.pool.query("update base.cm__shops set prices_include_tax=true, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
  w.stripe.taxRateBps = 1000;
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 136, shippingTax: 45 });
  const { calculatedOrder } = await ok(begin, { id: adminGid("Order", order.id) });
  const result = await ok(`mutation($id:ID!,$variant:ID!) {
    orderEditAddVariant(id:$id,variantId:$variant,quantity:3) {
      calculatedOrder {
        lineItems(first:1) { nodes { originalUnitPriceSet { shopMoney { amount } } } }
        addedLineItems(first:1) { nodes { originalUnitPriceSet { shopMoney { amount } } } }
        shippingLines { price { shopMoney { amount } } }
        subtotalPriceSet { shopMoney { amount } }
        totalPriceSet { shopMoney { amount } }
        totalOutstandingSet { shopMoney { amount } }
      }
      userErrors { message }
    }
  }`, { id: calculatedOrder.id, variant: adminGid("ProductVariant", w.shop.A.id) });
  const view = result.calculatedOrder;
  const money = [view.lineItems.nodes[0].originalUnitPriceSet, view.addedLineItems.nodes[0].originalUnitPriceSet,
    view.shippingLines[0].price, view.subtotalPriceSet, view.totalPriceSet, view.totalOutstandingSet];
  assert.deepEqual(money.map(value => Number(value.shopMoney.amount)), [10, 20, 5, 70, 75, 60]);
});
