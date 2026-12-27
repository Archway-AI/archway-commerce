import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { fenceFacts } from "../orders/fence.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { outstandingPackages } from "../returns/packages.ts";
import { returnClient } from "./return-test-support.ts";

const fields = `id status totalQuantity closedAt
  returnShippingFees { amountSet { shopMoney { amount } } }
  returnLineItems(first:5) { nodes { id quantity processedQuantity processableQuantity
    ... on ReturnLineItem { restockingFee { amountSet { shopMoney { amount } } } }
  } }
  reverseFulfillmentOrders(first:5) { nodes {
    id lineItems(first:5) { nodes { id totalQuantity } } reverseDeliveries(first:5) { nodes { id } }
  } }
  order { returns(first:5) { nodes { id totalQuantity status } } }`;
const mutation = `mutation($id:ID!, $items:[ReturnLineItemRemoveFromReturnInput!], $exchanges:[ExchangeLineItemRemoveFromReturnInput!]) {
  removeFromReturn(returnId:$id, returnLineItems:$items, exchangeLineItems:$exchanges) {
    return { ${fields} } userErrors { code field message }
  }
}`;
const read = `query($id:ID!) { return(id:$id) { ${fields} } }`;
const pack = `mutation($id:ID!) {
  reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId:$id, reverseDeliveryLineItems:[],
    trackingInput:{number:"10001"}, notifyCustomer:false) {
    reverseDelivery { id reverseDeliveryLineItems(first:5) { nodes { id quantity } } reverseFulfillmentOrder { id lineItems(first:5) { nodes { id totalQuantity } } } }
    userErrors { message }
  }
}`;

describe("Removing missing goods through the Shopify Admin API client", () => {
  let w: OrderWorld;
  const gql = returnClient(() => w);
  before(async () => { w = await orderWorld("removefromreturn", { stockA: 60 }); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function open(twoLines = false, units?: number) {
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }, ...(twoLines ? [{ variant: w.shop.B, quantity: 1 }] : [])]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const orderId = gid("Order", order.legacyId);
    const { returnableFulfillments } = await gql(`query($orderId:ID!) {
      returnableFulfillments(orderId:$orderId,first:1) { nodes {
        returnableFulfillmentLineItems(first:5) { nodes { quantity fulfillmentLineItem { id } } }
      } }
    }`, { orderId });
    const items: Json[] = returnableFulfillments.nodes[0].returnableFulfillmentLineItems.nodes;
    const returnLineItems = items.map(item => ({
      fulfillmentLineItemId: item.fulfillmentLineItem.id, quantity: units ?? item.quantity, restockingFee: { percentage: 10 },
    }));
    const start = async (key: string) => (await gql(`mutation($input:ReturnInput!) {
      returnCreate(returnInput:$input) { return { ${fields} } userErrors { message } }
    }`, { input: { orderId, returnLineItems, returnShippingFee: { amount: { amount: "1.25", currencyCode: "CAD" } } } }, key)).returnCreate;
    const key = "start-" + order.id;
    const saved = await start(key);
    assert.deepEqual(saved.userErrors, []);
    const id: string = saved.return.id;
    const lines: Json[] = saved.return.returnLineItems.nodes;
    const group: Json = saved.return.reverseFulfillmentOrders.nodes[0];
    const reduce = async (quantity: number, key: string) => (await gql(mutation, {
      id, items: [{ returnLineItemId: lines[0].id, quantity }],
    }, key)).removeFromReturn;
    return { order, id, start, key, saved, lines, group, reduce };
  }

  test("a missing parcel releases only the removed units, then closes and frees the last unit without touching stock", async () => {
    const { order, id, group, saved, lines, reduce, start, key } = await open();
    const stock = await w.level(w.shop.A.id);
    const packed = async () => (await gql(pack, { id: group.id }, "packed")).reverseDeliveryCreateWithShipping;
    const shipment = await packed();
    assert.deepEqual(shipment.userErrors, []);
    const outstanding = () => outstandingPackages(w.db, w.shop.orgId, order.id);
    const live = async () => (await fenceFacts(w.db, order)).liveReturn;
    assert.equal((await outstanding())[0].quantity, 3);
    const partial = await reduce(2, "partial");
    assert.deepEqual(partial.userErrors, []);
    assert.equal(partial.return.status, "OPEN");
    assert.equal(partial.return.totalQuantity, 1);
    assert.equal(partial.return.returnLineItems.nodes[0].restockingFee.amountSet.shopMoney.amount, "2.0");
    assert.equal(partial.return.reverseFulfillmentOrders.nodes[0].lineItems.nodes[0].totalQuantity, 1);
    assert.equal((await outstanding())[0].shippable, 1);
    assert.equal(await live(), true);
    const last = await reduce(1, "last");
    assert.deepEqual(last.userErrors, []);
    assert.equal(last.return.status, "CLOSED");
    assert.ok(last.return.closedAt);
    assert.equal(last.return.totalQuantity, 0);
    assert.deepEqual(last.return.returnLineItems.nodes, []);
    assert.deepEqual(last.return.returnShippingFees, []);
    assert.deepEqual(last.return.reverseFulfillmentOrders.nodes, []);
    assert.deepEqual(await outstanding(), []);
    assert.equal(await live(), false);
    assert.deepEqual(await w.level(w.shop.A.id), stock);
    assert.deepEqual((await gql(read, { id })).return, last.return);
    const gone = await gql(`query($package:ID!, $line:ID!, $item:ID!) {
      reverseDelivery(id:$package) { id }
      packageLine: node(id:$line) { id }
      returnItem: node(id:$item) { id }
    }`, { package: shipment.reverseDelivery.id, line: shipment.reverseDelivery.reverseDeliveryLineItems.nodes[0].id, item: lines[0].id });
    assert.deepEqual(gone, { reverseDelivery: null, packageLine: null, returnItem: null });
    const replacement = await start("replacement");
    assert.deepEqual(replacement.userErrors, []);
    assert.equal(replacement.return.totalQuantity, 3);
    assert.deepEqual(await start(key), saved);
    assert.deepEqual(await packed(), shipment);
    assert.deepEqual(await reduce(2, "partial"), partial);
    assert.deepEqual(await reduce(1, "last"), last);
    const changes = (await w.events("returns/update")).filter(e => e.admin_graphql_api_id === id);
    assert.deepEqual(changes.map(e => e.return_line_items.removals), [2, 1].map(delta => [{ admin_graphql_api_id: lines[0].id, delta }]));
    assert.equal((await w.events("returns/close")).filter(e => e.admin_graphql_api_id === id).length, 1);
  });

  test("partial removal trims the latest package before the first, with both shipping receipts intact", async () => {
    const { group, reduce } = await open();
    const ship = async (quantity: number, key: string) => (await gql(`mutation($id:ID!, $items:[ReverseDeliveryLineItemInput!]!) {
      reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId:$id, reverseDeliveryLineItems:$items,
        trackingInput:{number:"20002"}, notifyCustomer:false) {
        reverseDelivery { id reverseDeliveryLineItems(first:5) { nodes { id quantity } } } userErrors { message }
      }
    }`, { id: group.id, items: [{ reverseFulfillmentOrderLineItemId: group.lineItems.nodes[0].id, quantity }] }, key)).reverseDeliveryCreateWithShipping;
    const first = await ship(1, "pack-first");
    const second = await ship(2, "pack-second");
    assert.deepEqual(first.userErrors, []);
    assert.deepEqual(second.userErrors, []);
    const inspect = async (id: string) => (await gql(`query($id:ID!) {
      reverseDelivery(id:$id) { reverseDeliveryLineItems(first:5) { nodes { quantity } } }
    }`, { id })).reverseDelivery;
    assert.deepEqual((await reduce(1, "trim-one")).userErrors, []);
    for (const parcel of [first, second]) {
      assert.deepEqual((await inspect(parcel.reverseDelivery.id)).reverseDeliveryLineItems.nodes, [{ quantity: 1 }]);
    }
    assert.deepEqual((await reduce(1, "trim-two")).userErrors, []);
    assert.equal(await inspect(second.reverseDelivery.id), null);
    assert.deepEqual((await inspect(first.reverseDelivery.id)).reverseDeliveryLineItems.nodes, [{ quantity: 1 }]);
    assert.deepEqual(await ship(2, "pack-second"), second);
  });

  test("a shipment keeps its ID after its first line disappears, and only retained units can be packed", async () => {
    const { group, lines, reduce } = await open(true);
    const result = await reduce(lines[0].quantity, "first-gone");
    assert.deepEqual(result.userErrors, []);
    const [retained] = result.return.reverseFulfillmentOrders.nodes;
    assert.equal(retained.id, group.id);
    assert.deepEqual(retained.lineItems.nodes, [group.lineItems.nodes[1]]);
    const shipment = (await gql(pack, { id: group.id }, "remaining")).reverseDeliveryCreateWithShipping;
    assert.deepEqual(shipment.userErrors, []);
    assert.deepEqual(shipment.reverseDelivery.reverseFulfillmentOrder.lineItems.nodes, retained.lineItems.nodes);
    const { reverseDelivery } = await gql(`query($id:ID!) {
      reverseDelivery(id:$id) { reverseDeliveryLineItems(first:5) { nodes { quantity } } }
    }`, { id: shipment.reverseDelivery.id });
    assert.deepEqual(reverseDelivery.reverseDeliveryLineItems.nodes, [{ quantity: lines[1].quantity }]);
  });

  test("another return on the same order keeps its earlier status and quantities during replay", async () => {
    const { id, start, reduce } = await open(false, 1);
    const other = (await start("another")).return;
    const original = await reduce(1, "remove-one");
    assert.deepEqual(original.userErrors, []);
    const before = original.return.order.returns.nodes;
    assert.equal(before.length, 2);
    assert.equal(before.find((row: Json) => row.id === other.id).totalQuantity, 1);
    const next = (await gql(mutation, { id: other.id,
      items: [{ returnLineItemId: other.returnLineItems.nodes[0].id, quantity: 1 }],
    }, "remove-another")).removeFromReturn;
    assert.deepEqual(next.userErrors, []);
    const current = (await gql(read, { id })).return.order.returns.nodes;
    assert.equal(current.find((row: Json) => row.id === other.id).totalQuantity, 0);
    assert.deepEqual(await reduce(1, "remove-one"), original);
  });

  test("the saved order excludes later inspections and label corrections on another return", async () => {
    const { id, lines, start } = await open(false, 1);
    const other = (await start("sibling-with-parcel")).return;
    const [group] = other.reverseFulfillmentOrders.nodes;
    const shipping = (await gql(pack, { id: group.id }, "parcel-before-change")).reverseDeliveryCreateWithShipping;
    assert.deepEqual(shipping.userErrors, []);
    const selection = mutation.replace("nodes { id totalQuantity status }", `nodes { id totalQuantity status
      reverseFulfillmentOrders(first:5) { nodes {
        lineItems(first:5) { nodes { dispositions { type quantity } } }
        reverseDeliveries(first:5) { nodes {
          deliverable { ... on ReverseDeliveryShippingDeliverable { tracking { number } } }
        } }
      } }
    }`);
    const remove = async () => (await gql(selection, { id, items: [{ returnLineItemId: lines[0].id, quantity: 1 }] },
      "sibling-before-change")).removeFromReturn;
    const original = await remove();
    assert.deepEqual(original.userErrors, []);
    const sibling = original.return.order.returns.nodes.find((row: Json) => row.id === other.id);
    const [prior] = sibling.reverseFulfillmentOrders.nodes;
    assert.deepEqual(prior.lineItems.nodes[0].dispositions, []);
    assert.equal(prior.reverseDeliveries.nodes[0].deliverable.tracking.number, "10001");
    const changed = await gql(`mutation($id:ID!) {
      reverseDeliveryShippingUpdate(reverseDeliveryId:$id,trackingInput:{number:"90009"},notifyCustomer:false) { userErrors { message } }
    }`, { id: shipping.reverseDelivery.id }, "sibling-label");
    assert.deepEqual(changed.reverseDeliveryShippingUpdate.userErrors, []);
    const inspected = await gql(`mutation($id:ID!) {
      reverseFulfillmentOrderDispose(dispositionInputs:[{ reverseFulfillmentOrderLineItemId:$id,
        quantity:1,dispositionType:NOT_RESTOCKED }]) { userErrors { message } }
    }`, { id: group.lineItems.nodes[0].id }, "sibling-check");
    assert.deepEqual(inspected.reverseFulfillmentOrderDispose.userErrors, []);
    assert.deepEqual(await remove(), original);
  });

  test("a delayed approval asks only for the missing balance and stops after final removal", async () => {
    const { order, reduce } = await open();
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
    const approvals = () => w.mailbox.sent.filter(m => m.to === order.email && /Return approved/.test(m.subject));
    const retry = async () => {
      await w.t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload)
        select org_id, gen_random_uuid(), topic, payload from base.cm__outbox
        where org_id=$1 and topic='returns/approve' and payload->>'order_id'=$2 order by created_at limit 1`,
      [w.shop.orgId, String(order.legacyId)]);
      await deliverEmails(w.db, w.email);
    };
    const count = approvals().length;
    assert.deepEqual((await reduce(2, "before-email")).userErrors, []);
    await retry();
    assert.equal(approvals().length, count + 1);
    assert.match(approvals().at(-1)!.html, /Quantity: 1/);
    assert.deepEqual((await reduce(1, "no-parcel")).userErrors, []);
    await retry();
    assert.equal(approvals().length, count + 1);
  });

  test("a processed unit stays on the return and its original receipt survives a later reduction", async () => {
    const { id, lines, reduce } = await open();
    const process = async () => (await gql(`mutation($input:ReturnProcessInput!) {
      returnProcess(input:$input) { return { ${fields} } userErrors { code message } }
    }`, { input: { returnId: id, returnLineItems: [{ id: lines[0].id, quantity: 1 }] } }, "process-one")).returnProcess;
    const receipt = await process();
    assert.deepEqual(receipt.userErrors, []);
    assert.equal(receipt.return.returnLineItems.nodes[0].processedQuantity, 1);
    assert.equal((await reduce(3, "too-many")).userErrors[0].code, "NOT_EDITABLE");
    const changed = await reduce(2, "missing-two");
    assert.deepEqual(changed.userErrors, []);
    assert.equal(changed.return.totalQuantity, 1);
    assert.equal(changed.return.returnLineItems.nodes[0].processableQuantity, 0);
    assert.deepEqual(await process(), receipt);
    assert.equal((await reduce(1, "missing-two")).return, null);
    assert.equal((await gql(read, { id })).return.totalQuantity, 1);
  });

  test("invalid, duplicate, foreign, and unsupported exchange changes leave the entire return untouched", async () => {
    const { id, lines, saved } = await open();
    const other = await open();
    const item = { returnLineItemId: lines[0].id, quantity: 1 };
    for (const variables of [
      {}, { items: [] }, { items: [item, item] }, { items: [{ ...item, quantity: 0 }] },
      { items: [{ ...item, quantity: 4 }] }, { items: [{ ...item, returnLineItemId: id }] },
      { items: [item, { ...item, returnLineItemId: other.lines[0].id }] },
      { items: [item], exchanges: [{ exchangeLineItemId: "gid://shopify/ExchangeLineItem/" + randomUUID(), quantity: 1 }] },
    ]) {
      const result = (await gql(mutation, { id, ...variables }, randomUUID())).removeFromReturn;
      assert.equal(result.return, null);
      assert.ok(result.userErrors[0].code, JSON.stringify(result));
    }
    assert.deepEqual((await gql(read, { id })).return, saved.return);
    assert.equal((await w.events("returns/update")).some(e => e.admin_graphql_api_id === id), false);
  });

  test("only a current approval with a live write grant can remove a unit", async () => {
    const { orgId } = w.shop;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const { appId, token } = await withTx(w.db, async tx => {
      const scopes = ["write_returns"];
      const app = await createApp(tx, orgId, { title: "Returns service", kind: "custom", scopes }, "test");
      const grant = await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
      return { appId: app.id, token: grant.token!.token };
    });
    const { id, lines, reduce } = await open();
    const variables = { id, items: [{ returnLineItemId: lines[0].id, quantity: 1 }] };
    for (const key of ["stale-removal", "lost-grant"]) {
      const pending = (await gql(mutation, variables, key, token, true)).removeFromReturn;
      assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
      if (key === "stale-removal") {
        assert.deepEqual((await reduce(1, "approved-removal")).userErrors, []);
      } else {
        await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_returns'] where org_id=$1 and app_id=$2", [orgId, appId]);
      }
      const [request] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [orgId, key])).rows;
      const decision = await w.admin("POST", `/approvals/${request.id}/approve`, {});
      assert.equal(decision.json.approval.status, "failed");
    }
    assert.equal((await gql(read, { id })).return.totalQuantity, 2);
    assert.equal((await w.events("returns/update")).filter(e => e.admin_graphql_api_id === id).length, 1);
  });
});
