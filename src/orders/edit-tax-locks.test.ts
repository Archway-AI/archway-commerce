// The tax sweep flags a historical edit it cannot reconcile while an edit commit or db/0732's numbering holds the order and then writes the
// same edit. Each test takes the order first, starts the sweep, waits until the sweep is blocked, then writes the edit: with one lock order
// (the order, then the edit) the sweep waits and nothing deadlocks.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { orderEdits } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { lockOrder } from "./common.ts";
import { sweepEditTax } from "./edit-tax.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("edit_tax_locks");
});
after(async () => { await settleBackgroundEmails(); if (w) await w.done(); });

/** An order with an edit from before the collection calculations: a taxed increase half paid, which the sweep can only flag. */
async function historicalEdit() {
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
  const { rows: [edit] } = await w.t.pool.query(`insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor, tax_difference_minor, paid_minor)
    values ($1, uuidv7(), $2, 'staff', '[]', 108, 8, 54) returning id`, [w.shop.orgId, order.id]);
  return { order, editId: edit.id as string };
}

const deadlocks = async () => {
  await w.t.pool.query("select pg_stat_clear_snapshot()");
  return Number((await w.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
};

async function sweepBlocked() {
  for (let i = 0; i < 200; i++) {
    const { rows: [r] } = await w.t.pool.query("select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
    if (r.n > 0) return;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  throw new Error("the sweep never waited on a lock");
}

async function assertFlagged(editId: string, sweep: { recorded: number; failed: number }, before: number) {
  assert.equal(await deadlocks(), before, "Postgres saw no deadlock");
  assert.deepEqual(sweep, { recorded: 0, failed: 0 });
  const [edit] = await w.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, editId)));
  assert.match(edit.taxReconciliationError ?? "", /needs tax reconciliation/);
}

test("the sweep flags a historical edit beside an edit commit that holds the order and writes the edit", async () => {
  const { order, editId } = await historicalEdit();
  const before = await deadlocks();
  let sweep!: Promise<{ recorded: number; failed: number }>;
  await withTx(w.db, async (tx) => {
    await lockOrder(tx, w.shop.orgId, order.id);
    sweep = sweepEditTax(w.db, w.stripe, w.shop.orgId);
    await sweepBlocked();
    // What the edit payment webhook writes on an edit it pays (applyEditPayment).
    await tx.update(orderEdits).set({ allocatedPaidMinor: 54n, paidAt: new Date(), paidBy: "stripe" })
      .where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, editId)));
  });
  await assertFlagged(editId, await sweep, before);
});

test("the sweep flags a historical edit beside db/0732's numbering of the same order", async () => {
  const { order, editId } = await historicalEdit();
  const before = await deadlocks();
  const client = await w.t.pool.connect();
  let sweep!: Promise<{ recorded: number; failed: number }>;
  try {
    await client.query("begin");
    // The function's own first statement, taken before the sweep starts so the sweep meets it.
    await client.query("select 1 from base.cm__orders where org_id = $1 and id = $2 for update", [w.shop.orgId, order.id]);
    sweep = sweepEditTax(w.db, w.stripe, w.shop.orgId);
    await sweepBlocked();
    await client.query("select base.cm__money_timeline_number_order($1, $2)", [w.shop.orgId, order.id]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await assertFlagged(editId, await sweep, before);
});

// When the sweep is the one Postgres aborts (a deadlock, a lock timeout) part way through its transaction, nothing it wrote stays, and the next
// sweep does the whole write once. A test-only trigger aborts the sweep's last write as Postgres would.
async function abortWrites(table: string, code: string, id: string) {
  const fn = `base.test_abort_${table}`;
  await w.t.pool.query(`create or replace function ${fn}() returns trigger language plpgsql as $$ begin
    raise exception 'test: aborted' using errcode = '${code}'; end $$;
    create trigger test_abort before update on base.cm__${table} for each row when (new.id = '${id}') execute function ${fn}();`);
  return () => w.t.pool.query(`drop trigger test_abort on base.cm__${table}`);
}

test("a sweep aborted by a deadlock after it flagged the edit leaves neither the edit nor the order flagged, and the next sweep flags both once", async () => {
  const { order, editId } = await historicalEdit();
  const lift = await abortWrites("orders", "40P01", order.id);
  assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 0, failed: 1 });
  const read = async () => (await w.t.pool.query(`select e.tax_reconciliation_error, o.attention_reason from base.cm__order_edits e
    join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id where e.org_id = $1 and e.id = $2`, [w.shop.orgId, editId])).rows[0];
  assert.deepEqual(await read(), { tax_reconciliation_error: null, attention_reason: null });
  await lift();
  assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 0, failed: 0 });
  const after = await read();
  assert.match(after.tax_reconciliation_error, /needs tax reconciliation/);
  assert.equal(after.attention_reason, after.tax_reconciliation_error);
  assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 0, failed: 0 });
  assert.equal((await read()).attention_reason, after.tax_reconciliation_error);
});

test("a sweep aborted by a lock timeout after it booked a payment's tax sale books neither the payment nor the edit, and the next sweep books both once", async () => {
  const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
  const { rows: [edit] } = await w.t.pool.query(`insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor, tax_difference_minor,
    paid_minor, allocated_paid_minor, allocated_tax_minor) values ($1, uuidv7(), $2, 'staff', '[]', 108, 8, 108, 108, 8) returning id`, [w.shop.orgId, order.id]);
  const { rows: [payment] } = await w.t.pool.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, currency, amount_minor, stripe_object_id, provider_event_id)
    values ($1, uuidv7(), $2, 'sale', 'succeeded', 'CAD', 108, 'pi_locks_' || $3, 'evt_locks_' || $3) returning id`, [w.shop.orgId, order.id, edit.id]);
  await w.t.pool.query(`insert into base.cm__order_edit_tax_payments (org_id, edit_id, payment_id, amount_minor, tax_minor, reference, calculation_id)
    values ($1, $2, $3, 108, 8, $4, 'taxcalc_locks')`, [w.shop.orgId, edit.id, payment.id, `tax-collect-${edit.id}`]);
  const read = async () => (await w.t.pool.query(`select p.tax_transaction_id paid, e.tax_transaction_id edited, e.tax_recorded_minor::int recorded
    from base.cm__order_edit_tax_payments p join base.cm__order_edits e on e.org_id = p.org_id and e.id = p.edit_id where p.org_id = $1 and p.edit_id = $2`, [w.shop.orgId, edit.id])).rows[0];
  const lift = await abortWrites("order_edits", "55P03", edit.id);
  assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 0, failed: 1 });
  assert.deepEqual(await read(), { paid: null, edited: null, recorded: 0 });
  await lift();
  assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 1, failed: 0 });
  const sale = `tax_sale_tax-collect-${edit.id}`;
  assert.deepEqual(await read(), { paid: sale, edited: sale, recorded: 108 });
  assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 0, failed: 0 });
  assert.deepEqual(await read(), { paid: sale, edited: sale, recorded: 108 });
});
