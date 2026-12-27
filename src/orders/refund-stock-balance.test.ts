import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { checkInvariants } from '../checkout/invariants.ts';
import { deliver, stripeEvent } from '../checkout/test-support.ts';
import { settleBackgroundEmails } from '../email/deliver.ts';
import { orderWorld, type OrderWorld } from '../orders/test-support.ts';

let world: OrderWorld;
before(async () => {
  world = await orderWorld('lifecycle', { stockA: 10 });
});
after(async () => {
  await settleBackgroundEmails();
  if (world) await world.done();
});

async function orderLine(quantity: number) {
  const order = await world.place([{ variant: world.shop.A, quantity }]);
  const line = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2', [world.shop.orgId, order.id]);
  return { orderPath: `/orders/${order.number}`, id: line.rows[0].id };
}

test('reversing a fulfillment preserves physical stock already received through a RETURN refund', async () => {
  const { orderPath, id } = await orderLine(1);
  const balance = await world.level(world.shop.A.id);
  const { fulfillment } = await world.ok('POST', `${orderPath}/fulfillments`, {}, 201);
  await world.ok('POST', `${orderPath}/refunds`, { refundLineItems: [{ lineItemId: id, quantity: 1, restockType: 'RETURN' }] }, 201);
  assert.equal((await world.level(world.shop.A.id)).on_hand, balance.on_hand);
  const response = await world.admin('POST', `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: fulfillment.version });
  assert.equal(response.status, 409);
  assert.equal((await world.level(world.shop.A.id)).on_hand, balance.on_hand, `fulfillment cancellation HTTP ${response.status}`);
});

test('a partially shipped line cannot put more units back than left the shelf', async () => {
  const { orderPath, id } = await orderLine(2);
  const balance = await world.level(world.shop.A.id);
  await world.ok('POST', `${orderPath}/fulfillments`, { lines: [{ orderLineId: id, quantity: 1 }] }, 201);
  const { return: shipmentReturn } = await world.ok('POST', `${orderPath}/returns`, { returnLineItems: [{ lineItemId: id, quantity: 1 }] }, 201);
  const items = { returnLineItems: [{ returnLineItemId: shipmentReturn.returnLineItems[0].id, quantity: 1 }] };
  await world.ok('POST', `/returns/${shipmentReturn.id}/approve`, {});
  await world.ok('POST', `/returns/${shipmentReturn.id}/receive`, { ...items, expectedVersion: 2 });
  await world.ok('POST', `${orderPath}/refunds`, { refundLineItems: [{ lineItemId: id, quantity: 1, restockType: 'RETURN' }] }, 201);
  assert.equal((await world.level(world.shop.A.id)).on_hand, balance.on_hand);
  const response = await world.admin('POST', `/returns/${shipmentReturn.id}/restock`, { ...items, expectedVersion: 3 });
  assert.equal(response.status, 409);
  assert.equal((await world.level(world.shop.A.id)).on_hand, balance.on_hand);
});

test('two warehouse restocks for the final shipped unit record one refund and one movement', async () => {
  const { orderPath, id } = await orderLine(1);
  await world.ok('POST', `${orderPath}/fulfillments`, {}, 201);
  const destination = await world.t.pool.query(`insert into base.cm__locations (org_id, id, name, is_default, active)
    values ($1, gen_random_uuid(), 'Receiving', false, true) returning id`, [world.shop.orgId]);
  const destinations = [world.shop.locationId, destination.rows[0].id];
  const totals = async () => Number((await world.t.pool.query('select sum(on_hand) as units from base.cm__inventory_levels where org_id = $1 and variant_id = $2', [world.shop.orgId, world.shop.A.id])).rows[0].units);
  const before = await totals();
  const results = await Promise.all(destinations.map(locationId => world.admin('POST', `${orderPath}/refunds`, {
    refundLineItems: [{ lineItemId: id, quantity: 1, restockType: 'RETURN', locationId }],
  })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const winner = results.findIndex(r => r.status === 201);
  assert.equal(results[winner].json.refundLineItems[0].locationId, destinations[winner]);
  assert.equal(await totals(), before + 1);
  const movements = await world.t.pool.query(`select m.location_id, m.on_hand_delta from base.cm__inventory_adjustments m
    where m.org_id = $1 and m.variant_id = $2 and m.ref_type = 'refund_line' order by m.created_at desc limit 1`, [world.shop.orgId, world.shop.A.id]);
  assert.equal(movements.rows[0].location_id, destinations[winner]);
  assert.equal(movements.rows[0].on_hand_delta, 1);
});

test('the return detail reflects a settled direct refund for the received item', async () => {
  const order = await world.place([{ variant: world.shop.A, quantity: 1 }, { variant: world.shop.B, quantity: 1 }]);
  const path = `/orders/${order.number}`;
  const line = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3', [world.shop.orgId, order.id, world.shop.B.id]);
  const id = line.rows[0].id;
  await world.ok('POST', `${path}/fulfillments`, {}, 201);
  const { return: received } = await world.ok('POST', `${path}/returns`, { returnLineItems: [{ lineItemId: id, quantity: 1 }] }, 201);
  await world.ok('POST', `/returns/${received.id}/approve`, {});
  await world.ok('POST', `/returns/${received.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: received.returnLineItems[0].id, quantity: 1 }] });
  const refund = await world.ok('POST', `${path}/refunds`, { refundLineItems: [{ lineItemId: id, quantity: 1, restockType: 'NO_RESTOCK' }] }, 201);
  assert.equal(refund.refund.status, 'succeeded');
  assert.equal(refund.refund.amountMinor, 1000);
  const detail = await world.ok('GET', `/returns/${received.id}`, undefined);
  assert.equal(detail.refund.receivedValueMinor, '1000');
  assert.equal(detail.refund.refundableMinor, '0');
});

test('a bank reversal reopens the monetary refund without reopening physical restock', async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const line = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2', [world.shop.orgId, order.id]);
  const path = `/orders/${order.number}`;
  const request = { refundLineItems: [{ lineItemId: line.rows[0].id, quantity: 1, restockType: 'RETURN' }] };
  await world.ok('POST', `${path}/fulfillments`, {}, 201);
  const before = await world.level(world.shop.B.id);
  const response = await world.ok('POST', `${path}/refunds`, request, 201);
  assert.equal(response.refund.status, 'succeeded');
  assert.equal((await world.level(world.shop.B.id)).on_hand, before.on_hand + 1);
  assert.equal((await world.admin('POST', `${path}/refunds/suggest`, request)).status, 409);
  const event = stripeEvent('refund.failed', { id: response.refund.id, payment_intent: order.stripePaymentIntentId, status: 'failed', amount: 1000, currency: 'cad' });
  assert.equal((await deliver(world.app, world.shop.orgId, event)).status, 200);
  assert.equal((await world.level(world.shop.B.id)).on_hand, before.on_hand + 1);
  const suggestion = await world.admin('POST', `${path}/refunds/suggest`, request);
  assert.equal(suggestion.status, 409, `the preview offered ${suggestion.json.suggestedRefund?.refundLineItems?.[0]?.quantity} physically returned unit`);
  assert.deepEqual(await checkInvariants(world.t.pool), []);
});

test('a settled CANCEL stays released after the bank returns the payout', async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 2 }]);
  const path = `/orders/${order.number}`;
  const { rows: [line] } = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2', [world.shop.orgId, order.id]);
  await world.ok('POST', `${path}/fulfillments`, { lines: [{ orderLineId: line.id, quantity: 1 }] }, 201);
  const request = { refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: 'CANCEL' }] };
  const { refund } = await world.ok('POST', `${path}/refunds`, request, 201);
  const before = await world.level(world.shop.B.id);
  const event = stripeEvent('refund.failed', { id: refund.id, payment_intent: order.stripePaymentIntentId, status: 'failed', amount: 1000, currency: 'cad' });
  assert.equal((await deliver(world.app, world.shop.orgId, event)).status, 200);
  assert.equal((await world.admin('POST', `${path}/refunds/suggest`, request)).status, 409);
  assert.deepEqual(await world.level(world.shop.B.id), before);
  assert.deepEqual(await checkInvariants(world.t.pool), []);
});

test('ending a hold after a full CANCEL refund releases only what the held order still holds', async () => {
  const held = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  await world.place([{ variant: world.shop.B, quantity: 1 }]);
  await world.t.pool.query("update base.cm__orders set hold_reason = 'checking the payment' where org_id = $1 and id = $2", [world.shop.orgId, held.id]);
  const { rows: [line] } = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2', [world.shop.orgId, held.id]);
  const before = await world.level(world.shop.B.id);
  const { refund } = await world.ok('POST', `/orders/${held.number}/refunds`, {
    refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: 'CANCEL' }], shipping: { fullRefund: true },
  }, 201);
  assert.equal(refund.status, 'succeeded');
  assert.equal((await world.level(world.shop.B.id)).committed, before.committed - 1, 'the refund released the held unit');
  await world.ok('POST', `/orders/${held.number}/hold`, { resolution: 'refunded', note: 'refunded in full' });
  assert.equal((await world.level(world.shop.B.id)).committed, before.committed - 1, "the other order's unit stays committed");
  assert.deepEqual(await checkInvariants(world.t.pool), []);
});

test('a return refund with no amount asks for what the return shows as refundable, after an amount-only refund', async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 2 }]);
  const path = `/orders/${order.number}`;
  const { rows: [line] } = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2', [world.shop.orgId, order.id]);
  await world.ok('POST', `${path}/fulfillments`, {}, 201);
  const { return: ret } = await world.ok('POST', `${path}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 2 }] }, 201);
  await world.ok('POST', `/returns/${ret.id}/approve`, {});
  await world.ok('POST', `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 2 }] });
  await world.ok('POST', `${path}/refunds`, { amountMinor: Number(order.capturedMinor) - 1000, reason: 'goodwill' }, 201);
  const detail = await world.ok('GET', `/returns/${ret.id}`, undefined);
  assert.equal(detail.refund.refundableMinor, '1000');
  const refunded = await world.ok('POST', `/returns/${ret.id}/refund`, {}, 201);
  assert.equal(refunded.refund.amountMinor, 1000);
  assert.deepEqual(await checkInvariants(world.t.pool), []);
});

test('a stock write failure cannot roll back a successful Stripe refund', async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const path = `/orders/${order.number}`;
  const { rows: [line] } = await world.t.pool.query('select id from base.cm__order_lines where org_id = $1 and order_id = $2', [world.shop.orgId, order.id]);
  const before = await world.level(world.shop.B.id);
  const bookedRefund = async () => (await world.t.pool.query(`select o.refunded_minor, r.status, p.restocked, o.attention_reason
    from base.cm__orders o join base.cm__refunds r on (r.org_id, r.order_id) = (o.org_id, o.id)
    join base.cm__refund_plans p on (p.org_id, p.request_id) = (r.org_id, r.id)
    where o.org_id = $1 and o.id = $2`, [world.shop.orgId, order.id])).rows[0];
  let refundId: string;
  await world.t.pool.query(`create function base.test_refund_stock_failure() returns trigger language plpgsql as $$
    begin raise exception 'stock write failed'; end $$;
    create trigger test_refund_stock_failure before insert on base.cm__inventory_adjustments
      for each row when (new.ref_type = 'refund_line') execute function base.test_refund_stock_failure()`);
  try {
    const { refund } = await world.ok('POST', `${path}/refunds`, {
      refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: 'CANCEL' }],
    }, 201);
    refundId = refund.id;
    assert.equal(refund.status, 'succeeded');
    assert.equal(world.stripe.refundCalls.filter((call) => call.params.payment_intent === order.stripePaymentIntentId).length, 1);
    const book = await bookedRefund();
    assert.equal(book.refunded_minor, '1000');
    assert.equal(book.status, 'succeeded');
    assert.equal(book.restocked, false);
    assert.match(book.attention_reason, /restock/i);
    assert.deepEqual(await world.level(world.shop.B.id), before);
  } finally {
    await world.t.pool.query('drop trigger test_refund_stock_failure on base.cm__inventory_adjustments');
  }
  const succeeded = { id: refundId, payment_intent: order.stripePaymentIntentId, status: 'succeeded', amount: 1000, currency: 'cad' };
  for (let i = 0; i < 2; i++) {
    assert.equal((await deliver(world.app, world.shop.orgId, stripeEvent('refund.updated', succeeded))).status, 200);
  }
  assert.deepEqual(await bookedRefund(), { refunded_minor: '1000', status: 'succeeded', restocked: true, attention_reason: null });
  assert.equal((await world.level(world.shop.B.id)).committed, before.committed - 1);
  assert.deepEqual(await checkInvariants(world.t.pool), []);
});
