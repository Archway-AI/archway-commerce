import assert from "node:assert/strict";
import { randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { checkInvariants, formatViolations, type Violation } from "../checkout/invariants.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { grantAppRole, isPolicyViolation, makeAppRole } from "../db/rls-test-support.ts";

type Admin = Awaited<ReturnType<typeof testDatabase>>;

type Q = { query: pg.Pool["query"] };

const refusedBy = (constraint: string) => (error: unknown) => {
  const e = error as pg.DatabaseError;
  return (e.code === "23514" || e.code === "23503") && e.constraint === constraint;
};
const immutable = (column: string) => (error: unknown) =>
  (error as pg.DatabaseError).code === "23514" && (error as Error).message === `immutable_column: ${column}`;
const appendOnly = (error: unknown) =>
  (error as pg.DatabaseError).code === "23514" && (error as Error).message === "append_only: cm__landed_cost_operations.waive";

async function world(admin: Admin) {
  const { orgId } = await seedShop(admin.db);
  const accountId = randomUUID();
  let q: Q = admin.pool;
  await q.query("insert into base.cm__landed_cost_accounts (org_id, id, landed_cost_provider, account_ref) values ($1, $2, 'zonos', $3)", [orgId, accountId, `zonos_${accountId}`]);
  let seq = 0;

  type Mode = "ddp" | "dap" | null;
  type Amounts = { duty?: bigint; importTax?: bigint; fee?: bigint };
  const route = (mode: Mode) => (mode ? ["zonos", accountId] : [null, null]);

  async function checkout(o: { mode?: Mode; taxMinor?: bigint | null; taxMode?: "none" | "stripe_tax" } & Amounts = {}) {
    const cartId = randomUUIDv7(), id = randomUUIDv7();
    const mode = o.mode ?? null;
    await q.query("insert into base.cm__carts (org_id, id, token, key_sha256, currency) values ($1, $2, $3, $4, 'CAD')", [orgId, cartId, randomBytes(16).toString("hex"), randomBytes(32).toString("hex")]);
    await q.query(`insert into base.cm__checkouts (org_id, id, cart_id, cart_version, currency, subtotal_minor, shipping_minor, tax_minor, tax_mode, lines, expires_at,
        landed_cost_provider, landed_cost_account_id, landed_cost_mode, duty_minor, import_tax_minor, customs_fee_minor)
      values ($1, $2, $3, 1, 'CAD', 1000, 500, $4, $5, '[]', now() + interval '1 hour', $6, $7, $8, $9, $10, $11)`,
    [orgId, id, cartId, o.taxMinor === undefined ? 0n : o.taxMinor, o.taxMode ?? "none", ...route(mode), mode, o.duty ?? 0n, o.importTax ?? 0n, o.fee ?? 0n]);
    return id;
  }

  async function quote(checkoutId: string, a: Amounts = {}) {
    const id = randomUUIDv7();
    await q.query(`insert into base.cm__landed_cost_quotes (org_id, id, landed_cost_provider, landed_cost_account_id, checkout_id, incoterm, currency,
        duty_minor, import_tax_minor, customs_fee_minor, line_snapshot)
      values ($1, $2, 'zonos', $3, $4, 'DDP', 'CAD', $5, $6, $7, '{"lines":[]}')`, [orgId, id, accountId, checkoutId, a.duty ?? 300n, a.importTax ?? 200n, a.fee ?? 50n]);
    return id;
  }

  const pointAt = (checkoutId: string, quoteId: string, a: Amounts = {}) => q.query(`update base.cm__checkouts
      set landed_cost_quote_id = $3, duty_minor = $4, import_tax_minor = $5, customs_fee_minor = $6,
        total_minor = subtotal_minor - discount_minor + shipping_minor + coalesce(tax_minor, 0) + $4 + $5 + $6
      where org_id = $1 and id = $2`, [orgId, checkoutId, quoteId, a.duty ?? 300n, a.importTax ?? 200n, a.fee ?? 50n]);

  async function paidDdpCheckout(a: Amounts = {}) {
    const id = await checkout({ mode: "ddp" });
    const quoteId = await quote(id, a);
    await pointAt(id, quoteId, a);
    await q.query("update base.cm__checkouts set status = 'completed' where org_id = $1 and id = $2", [orgId, id]);
    return { checkoutId: id, quoteId };
  }

  async function order(o: { mode?: Mode; checkoutId?: string | null; quoteId?: string | null; taxMinor?: bigint; ref?: string | null; placedAgo?: string; status?: "open" | "cancelled" } & Amounts = {}) {
    const id = randomUUIDv7(), n = ++seq;
    const mode = o.mode ?? null;
    const duty = o.duty ?? (mode === "ddp" ? 300n : 0n), importTax = o.importTax ?? (mode === "ddp" ? 200n : 0n), fee = o.fee ?? (mode === "ddp" ? 50n : 0n);
    const tax = o.taxMinor ?? 0n;
    const total = 500n + tax + duty + importTax + fee;
    await q.query(`insert into base.cm__orders (org_id, id, legacy_id, number, currency, subtotal_minor, shipping_minor, tax_minor, total_minor, stripe_amount_total_minor,
        captured_minor, financial_status, stripe_checkout_session_id, stripe_payment_intent_id, placed_at, checkout_id, status,
        landed_cost_provider, landed_cost_account_id, landed_cost_quote_id, landed_cost_mode, duty_minor, import_tax_minor, customs_fee_minor, landed_cost_order_ref)
      values ($1, $2, $3, $4, 'CAD', 0, 500, $5, $6, $6, $6, 'paid', $7, $8, now() - $9::interval, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [orgId, id, 7_100_000_000_000 + n, 71_000 + n, tax, total, `cs_p7a1_${id}`, `pi_p7a1_${id}`, o.placedAgo ?? "2 hours", o.checkoutId ?? null, o.status ?? "open",
      ...route(mode), o.quoteId ?? null, mode, duty, importTax, fee, o.ref ?? null]);
    return { id, number: n + 71_000, duty, importTax, fee };
  }

  async function ddpOrder(o: { ref?: string | null; placedAgo?: string; status?: "open" | "cancelled" } = {}) {
    const { checkoutId, quoteId } = await paidDdpCheckout();
    return order({ mode: "ddp", checkoutId, quoteId, ...o });
  }

  const op = (orderId: string | null, operation: string, state: string, extra: Record<string, unknown> = {}) => {
    const cols = { org_id: orgId, landed_cost_provider: "zonos", landed_cost_account_id: accountId, operation_key: `${operation}:${randomUUID()}`, operation,
      request_digest: "digest", state, order_id: orderId, ...extra };
    const names = Object.keys(cols);
    return q.query(`insert into base.cm__landed_cost_operations (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")}) returning operation_key`, Object.values(cols))
      .then((r) => r.rows[0].operation_key as string);
  };

  async function refund(orderId: string, status: "succeeded" | "pending" | "failed", a: { duty: bigint; importTax: bigint; fee: bigint }) {
    const id = randomUUIDv7();
    await q.query(`insert into base.cm__refunds (org_id, id, order_id, amount_minor, duty_minor, import_tax_minor, customs_fee_minor, status)
      values ($1, $2, $3, $4, $5, $6, $7, $8)`, [orgId, id, orderId, a.duty + a.importTax + a.fee, a.duty, a.importTax, a.fee, status]);
    if (status !== "failed") {
      await q.query("update base.cm__orders set refunded_minor = refunded_minor + $3 where org_id = $1 and id = $2", [orgId, orderId, a.duty + a.importTax + a.fee]);
    }
    return id;
  }

  const waive = (orderId: string, refundId: string, at = "now()") =>
    op(orderId, "waive", "confirmed", { waived_by: "ops@example.test", waive_reason: "commit refused; buyer told duties are payable on delivery", waive_refund_id: refundId,
      dap_disclosed_at: new Date(), created_at: at === "now()" ? new Date() : new Date(at) });

  async function fulfillmentOrder(orderId: string, status = "open") {
    const id = randomUUIDv7(), at = randomUUIDv7();
    await q.query("insert into base.cm__locations (org_id, id, name) values ($1, $2, $3)", [orgId, at, `Warehouse ${++seq}`]);
    await q.query("insert into base.cm__fulfillment_orders (org_id, id, legacy_id, order_id, location_id, status) values ($1, $2, $3, $4, $5, $6)",
      [orgId, id, 7_200_000_000_000 + ++seq, orderId, at, status]);
    return id;
  }

  const hold = (orderId: string, foId: string, handle = "landed_cost:zonos", released = false) => q.query(`insert into base.cm__fulfillment_holds
      (org_id, id, legacy_id, order_id, fulfillment_order_id, handle, reason, held_by, released_at) values ($1, $2, $3, $4, $5, $6, 'other', 'archway:gate', $7)`,
  [orgId, randomUUIDv7(), 7_300_000_000_000 + ++seq, orderId, foId, handle, released ? new Date() : null]);

  async function fulfillment(orderId: string, foId: string, at = new Date()) {
    const id = randomUUIDv7();
    await q.query(`insert into base.cm__fulfillments (org_id, id, order_id, location_id, status, fulfillment_order_id, created_at)
      select org_id, $2, order_id, location_id, 'success', id, $3 from base.cm__fulfillment_orders where org_id = $1 and id = $4`, [orgId, id, at, foId]);
    return id;
  }

  return { orgId, accountId, get q() { return q; }, use(next: Q) { const previous = q; q = next; return previous; }, checkout, quote, pointAt, paidDdpCheckout, order, ddpOrder, op, refund, waive, fulfillmentOrder, hold, fulfillment };
}

describe("landed-cost tables under forced row-level security", () => {
  test("unset, wrong and matching app.org_id for reads and writes on all three tables", async (t) => {
    const admin = await testDatabase("p7a1_rls");
    const { role, roleDb } = await makeAppRole(t, admin);
    const a = await world(admin);
    const b = await world(admin);
    await grantAppRole(admin.pool, role);
    const checkoutA = await a.checkout({ mode: "ddp" });
    const checkoutB = await b.checkout({ mode: "ddp" });
    const id = randomUUID();
    const rows = (w: typeof a, checkoutId: string) => ({
      cm__landed_cost_accounts: [`(org_id, id, landed_cost_provider, account_ref) values ($1, $2, 'zonos', $3)`, [w.orgId, id, `acct_${w.orgId}`]],
      cm__landed_cost_quotes: [`(org_id, id, landed_cost_provider, landed_cost_account_id, checkout_id, incoterm, currency, duty_minor, import_tax_minor, customs_fee_minor, line_snapshot)
        values ($1, $2, 'zonos', $3, $4, 'DDP', 'CAD', 1, 2, 3, '{}')`, [w.orgId, id, w.accountId, checkoutId]],
      cm__landed_cost_operations: [`(org_id, landed_cost_provider, landed_cost_account_id, operation_key, operation, request_digest, state)
        values ($1, 'zonos', $2, $3, 'quote', 'digest', 'prepared')`, [w.orgId, w.accountId, `quote:${id}`]],
    }) as Record<string, [string, unknown[]]>;
    const as = async <T>(orgId: string | null, fn: (c: pg.PoolClient) => Promise<T>) => {
      const c = await roleDb.pool.connect();
      try {
        await c.query("begin");
        if (orgId) await c.query("select set_config('app.org_id', $1, true)", [orgId]);
        const result = await fn(c);
        await c.query("commit");
        return result;
      } catch (error) {
        await c.query("rollback");
        throw error;
      } finally {
        c.release();
      }
    };
    for (const table of ["cm__landed_cost_accounts", "cm__landed_cost_quotes", "cm__landed_cost_operations"]) {
      const [values, params] = rows(a, checkoutA)[table]!;
      const [valuesB, paramsB] = rows(b, checkoutB)[table]!;
      const insert = (c: pg.PoolClient) => c.query(`insert into base.${table} ${values}`, params);
      await assert.rejects(as(null, insert), isPolicyViolation, `${table}: unset app.org_id writes nothing`);
      await assert.rejects(as(b.orgId, insert), isPolicyViolation, `${table}: another shop's app.org_id writes nothing`);
      await as(a.orgId, async (c) => assert.equal((await insert(c)).rowCount, 1, `${table}: the shop's own app.org_id writes`));
      await as(b.orgId, (c) => c.query(`insert into base.${table} ${valuesB}`, paramsB));

      const orgsSeen = (c: pg.PoolClient) => c.query(`select distinct org_id from base.${table}`).then((r) => r.rows.map((x) => x.org_id).sort());
      assert.deepEqual(await as(null, orgsSeen), [], `${table}: unset app.org_id reads nothing`);
      assert.deepEqual(await as(b.orgId, orgsSeen), [b.orgId], `${table}: another shop reads only its own rows`);
      assert.deepEqual(await as(a.orgId, orgsSeen), [a.orgId], `${table}: the shop reads its rows`);
      const touch = (c: pg.PoolClient) => c.query(`update base.${table} set org_id = org_id where org_id = $1`, [a.orgId]).then((r) => r.rowCount);
      assert.equal(await as(null, touch), 0, `${table}: unset app.org_id updates nothing`);
      assert.equal(await as(b.orgId, touch), 0, `${table}: another shop updates nothing`);
      assert.ok((await as(a.orgId, touch))! >= 1, `${table}: the shop updates its rows`);
      await assert.rejects(as(a.orgId, (c) => c.query(`update base.${table} set org_id = $2 where org_id = $1`, [a.orgId, b.orgId])), isPolicyViolation,
        `${table}: a row cannot be moved to another shop`);
      const remove = (c: pg.PoolClient) => c.query(`delete from base.${table} where org_id = $1 and ${table === "cm__landed_cost_operations" ? "operation_key" : "id::text"} = $2`,
        [a.orgId, table === "cm__landed_cost_operations" ? `quote:${id}` : id]).then((r) => r.rowCount);
      if (table !== "cm__landed_cost_accounts") {
        assert.equal(await as(b.orgId, remove), 0, `${table}: another shop deletes nothing`);
      }
    }
    const { rows: flags } = await admin.pool.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class
      where relnamespace = 'base'::regnamespace and relname like 'cm\\_\\_landed\\_cost\\_%' and relkind = 'r' order by relname`);
    assert.deepEqual(flags, ["cm__landed_cost_accounts", "cm__landed_cost_operations", "cm__landed_cost_quotes"]
      .map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
  });
});

describe("I-B2 landed-cost totals", () => {
  let admin: Admin;
  before(async () => { admin = await testDatabase("p7a1_total"); });
  after(() => admin.drop());

  test("validated checkout and order checks replace both pre-DDP checks", async () => {
    const { rows } = await admin.pool.query(`select conname, convalidated from pg_constraint
      where conrelid in ('base.cm__checkouts'::regclass, 'base.cm__orders'::regclass)
        and conname in ('cm__checkouts_check1', 'cm__orders_check1', 'cm_checkout_total_check', 'cm_order_total_check')
      order by conname`);
    assert.deepEqual(rows, [
      { conname: "cm_checkout_total_check", convalidated: true },
      { conname: "cm_order_total_check", convalidated: true },
    ]);
  });

  test("DDP totals include duty, import tax and customs fee and reject omissions and one-unit errors", async () => {
    const w = await world(admin);
    const checkoutId = await w.checkout({ mode: "ddp" });
    const quoteId = await w.quote(checkoutId);
    await w.pointAt(checkoutId, quoteId);
    const order = await w.order({ mode: "ddp", checkoutId, quoteId });

    for (const total of [1500, 2051]) {
      await assert.rejects(w.q.query("update base.cm__checkouts set total_minor = $2 where id = $1", [checkoutId, total]),
        { code: "23514", constraint: "cm_checkout_total_check" });
    }
    for (const total of [500, 1051]) {
      await assert.rejects(w.q.query("update base.cm__orders set total_minor = $2, stripe_amount_total_minor = $2, captured_minor = $2 where id = $1", [order.id, total]),
        { code: "23514", constraint: "cm_order_total_check" });
    }
  });
});

describe("landed-cost CHECKs, binding and immutability", () => {
  let admin: Admin;
  let w: Awaited<ReturnType<typeof world>>;
  before(async () => { admin = await testDatabase("p7a1_ddl"); w = await world(admin); });
  after(() => admin.drop());

  test("I-B1 on checkouts: DDP takes no engine tax, and only DDP carries duties", async () => {
    await assert.rejects(w.checkout({ mode: "ddp", taxMinor: 5n }), refusedBy("cm_checkout_landed_cost_partition"));
    await assert.rejects(w.checkout({ mode: "ddp", taxMode: "stripe_tax", taxMinor: null }), refusedBy("cm_checkout_landed_cost_partition"));
    await assert.rejects(w.checkout({ mode: null, duty: 1n }), refusedBy("cm_checkout_landed_cost_zero_unless_ddp"));
    await assert.rejects(w.checkout({ mode: "dap", importTax: 1n }), refusedBy("cm_checkout_landed_cost_zero_unless_ddp"));
    await assert.rejects(w.checkout({ mode: "ddp", fee: -1n }), refusedBy("cm_checkout_landed_cost_nonneg"));
    await w.checkout({ mode: "dap", taxMode: "stripe_tax", taxMinor: 130n });
    await w.checkout({ mode: "ddp", taxMinor: null, duty: 1n });
    const id = await w.checkout();
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_mode = 'ddu' where id = $1", [id]), refusedBy("cm_checkout_landed_cost_mode"));
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_provider = 'zonos' where id = $1", [id]), refusedBy("cm_checkout_landed_cost_pair"));
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_provider = 'zonos', landed_cost_account_id = $2 where id = $1", [id, randomUUID()]),
      refusedBy("cm_checkout_landed_cost_fk"));
  });

  test("I-B1 on orders: DDP has no tax, and only DDP carries duties", async () => {
    await assert.rejects(w.order({ mode: "ddp", taxMinor: 5n }), refusedBy("cm_order_landed_cost_partition"));
    await assert.rejects(w.order({ mode: null, duty: 1n }), refusedBy("cm_order_landed_cost_zero_unless_ddp"));
    await assert.rejects(w.order({ mode: "dap", fee: 1n }), refusedBy("cm_order_landed_cost_zero_unless_ddp"));
    await assert.rejects(w.order({ mode: "ddp", duty: -1n }), refusedBy("cm_order_landed_cost_nonneg"));
    await w.order({ mode: "dap", taxMinor: 40n });
    const { id } = await w.order();
    await assert.rejects(w.q.query("update base.cm__orders set landed_cost_provider = 'zonos' where id = $1", [id]), refusedBy("cm_order_landed_cost_pair"));
    await assert.rejects(w.q.query("update base.cm__orders set landed_cost_provider = 'zonos', landed_cost_account_id = $2 where id = $1", [id, randomUUID()]),
      refusedBy("cm_order_landed_cost_fk"));
    await assert.rejects(w.q.query("update base.cm__orders set landed_cost_mode = 'ddu' where id = $1", [id]), refusedBy("cm_order_landed_cost_mode"));
    await assert.rejects(w.q.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, duty_minor, status) values ($1, $2, $3, 0, -1, 'pending')",
      [w.orgId, randomUUID(), id]), refusedBy("cm_refund_landed_cost_nonneg"));
  });

  test("a checkout references only a quote made for it", async () => {
    const mine = await w.checkout({ mode: "ddp" });
    const other = await w.checkout({ mode: "ddp" });
    const othersQuote = await w.quote(other);
    await assert.rejects(w.pointAt(mine, othersQuote), refusedBy("cm_checkout_landed_cost_quote_fk"));
    await assert.rejects(w.pointAt(mine, randomUUID()), refusedBy("cm_checkout_landed_cost_quote_fk"));
    await w.pointAt(mine, await w.quote(mine));
  });

  test("an open DDP checkout may be unquoted and requoted; completed it needs a quote, and its quote and amounts freeze", async () => {
    const id = await w.checkout({ mode: "ddp" });
    await assert.rejects(w.q.query("update base.cm__checkouts set status = 'completed' where id = $1", [id]), refusedBy("cm_checkout_ddp_quoted"));
    const first = await w.quote(id, { duty: 100n });
    await w.pointAt(id, first, { duty: 100n });
    const second = await w.quote(id, { duty: 120n, importTax: 80n, fee: 0n });
    await w.pointAt(id, second, { duty: 120n, importTax: 80n, fee: 0n });
    await w.q.query("update base.cm__checkouts set status = 'completed' where id = $1", [id]);
    await assert.rejects(w.pointAt(id, first, { duty: 100n }), immutable("cm__checkouts.landed_cost_quote_id"));
    await assert.rejects(w.q.query("update base.cm__checkouts set duty_minor = 0, total_minor = total_minor - 120 where id = $1", [id]), immutable("cm__checkouts.duty_minor"));
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_quote_id = null where id = $1", [id]), immutable("cm__checkouts.landed_cost_quote_id"));
    const expired = await w.checkout({ mode: "ddp" });
    await w.pointAt(expired, await w.quote(expired));
    await w.q.query("update base.cm__checkouts set status = 'expired' where id = $1", [expired]);
    await assert.rejects(w.q.query("update base.cm__checkouts set customs_fee_minor = 0, total_minor = total_minor - 50 where id = $1", [expired]),
      immutable("cm__checkouts.customs_fee_minor"));
    const domestic = await w.checkout();
    await w.q.query("update base.cm__checkouts set status = 'completed' where id = $1", [domestic]);
  });

  test("a checkout's landed-cost route and mode freeze once the mode is chosen", async () => {
    const unrouted = await w.checkout();
    await w.q.query("update base.cm__checkouts set landed_cost_provider = 'zonos', landed_cost_account_id = $2, landed_cost_mode = 'dap' where id = $1", [unrouted, w.accountId]);
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_mode = 'ddp' where id = $1", [unrouted]), immutable("cm__checkouts.landed_cost_mode"));
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_mode = null where id = $1", [unrouted]), immutable("cm__checkouts.landed_cost_mode"));
    await assert.rejects(w.q.query("update base.cm__checkouts set landed_cost_provider = null, landed_cost_account_id = null where id = $1", [unrouted]),
      immutable("cm__checkouts.landed_cost_provider"));
  });

  test("an order's landed-cost columns freeze once its mode is set; its provider order reference is set once", async () => {
    const o = await w.ddpOrder({ ref: null });
    for (const [set, column] of [
      ["duty_minor = duty_minor + 1, total_minor = total_minor + 1", "duty_minor"],
      ["import_tax_minor = 0, total_minor = total_minor - 200", "import_tax_minor"],
      ["customs_fee_minor = 0, total_minor = total_minor - 50", "customs_fee_minor"],
      ["landed_cost_quote_id = null", "landed_cost_quote_id"],
      ["landed_cost_mode = 'dap', duty_minor = 0, import_tax_minor = 0, customs_fee_minor = 0, total_minor = 500", "landed_cost_mode"],
      ["landed_cost_provider = null, landed_cost_account_id = null", "landed_cost_provider"],
    ] as const) {
      await assert.rejects(w.q.query(`update base.cm__orders set ${set} where id = $1`, [o.id]), immutable(`cm__orders.${column}`), column);
    }
    await w.q.query("update base.cm__orders set landed_cost_guaranteed = true where id = $1", [o.id]);
    await w.q.query("update base.cm__orders set landed_cost_guaranteed = false where id = $1", [o.id]);
    await w.q.query("update base.cm__orders set landed_cost_order_ref = 'zonos_order_1' where id = $1", [o.id]);
    await w.q.query("update base.cm__orders set landed_cost_order_ref = 'zonos_order_1' where id = $1", [o.id]);
    await assert.rejects(w.q.query("update base.cm__orders set landed_cost_order_ref = 'zonos_order_2' where id = $1", [o.id]), immutable("cm__orders.landed_cost_order_ref"));
    await assert.rejects(w.q.query("update base.cm__orders set landed_cost_order_ref = null where id = $1", [o.id]), immutable("cm__orders.landed_cost_order_ref"));
    const domestic = await w.order();
    await w.q.query("update base.cm__orders set note = 'fine' where id = $1", [domestic.id]);
  });

  test("a waive is audited, one per order, append-only, and no row becomes one", async () => {
    const o = await w.ddpOrder({ ref: null });
    const refundId = await w.refund(o.id, "succeeded", o);
    const commit = await w.op(o.id, "commit", "refused");
    const audit = { waived_by: "ops@example.test", waive_reason: "commit refused", waive_refund_id: refundId, dap_disclosed_at: new Date() };
    for (const [patch, why] of [
      [{ waived_by: "" }, "empty actor"], [{ waived_by: "   " }, "blank actor"], [{ waive_reason: "" }, "empty reason"], [{ waive_reason: "\t " }, "blank reason"],
      [{ waived_by: "\n\r\f" }, "newlines for an actor"],
      [{ waived_by: null }, "no actor"], [{ waive_refund_id: null }, "no refund"], [{ dap_disclosed_at: null }, "no disclosure"],
    ] as const) {
      await assert.rejects(w.op(o.id, "waive", "confirmed", { ...audit, ...patch }), refusedBy("cm_landed_cost_op_waive_audit"), why);
    }
    for (const [patch, why] of [[{ waived_by: "ops" }, "actor"], [{ waived_by: "  " }, "blank actor"], [{ waive_reason: "" }, "empty reason"],
      [{ waive_refund_id: refundId }, "refund"], [{ dap_disclosed_at: new Date() }, "disclosure"]] as const) {
      await assert.rejects(w.op(o.id, "commit", "prepared", patch), refusedBy("cm_landed_cost_op_waive_audit"), `a commit carries no waive ${why}`);
    }
    await assert.rejects(w.op(o.id, "waive", "prepared", audit), refusedBy("cm_landed_cost_op_waive_local"));
    await assert.rejects(w.op(o.id, "waive", "confirmed", { ...audit, remote_id: "zonos" }), refusedBy("cm_landed_cost_op_waive_local"));
    const other = await w.ddpOrder({ ref: null });
    await assert.rejects(w.op(o.id, "waive", "confirmed", { ...audit, waive_refund_id: await w.refund(other.id, "succeeded", other) }),
      refusedBy("cm_landed_cost_op_waive_refund_fk"), "the refund is the same order's");

    const key = await w.op(o.id, "waive", "confirmed", audit);
    await assert.rejects(w.op(o.id, "waive", "confirmed", audit), (e: unknown) => (e as pg.DatabaseError).code === "23505"
      && (e as pg.DatabaseError).constraint === "cm_landed_cost_op_waive_once");
    for (const set of ["waive_reason = 'changed'", "updated_at = now()", "operation = 'commit', waived_by = null, waive_reason = null, waive_refund_id = null, dap_disclosed_at = null"]) {
      await assert.rejects(w.q.query(`update base.cm__landed_cost_operations set ${set} where operation_key = $1`, [key]), appendOnly, set);
    }
    await assert.rejects(w.q.query("delete from base.cm__landed_cost_operations where operation_key = $1", [key]), appendOnly);
    const third = await w.ddpOrder({ ref: null });
    const thirdRefund = await w.refund(third.id, "succeeded", third);
    const commitKey = await w.op(third.id, "commit", "confirmed");
    await assert.rejects(w.q.query(`update base.cm__landed_cost_operations set operation = 'waive', waived_by = 'ops', waive_reason = 'r', waive_refund_id = $2,
      dap_disclosed_at = now() where operation_key = $1`, [commitKey, thirdRefund]), appendOnly);
    await w.q.query("update base.cm__landed_cost_operations set state = 'unknown', updated_at = now() where operation_key = $1", [commit]);
    await w.q.query("delete from base.cm__landed_cost_operations where operation_key = $1", [commit]);
  });
});

describe("landed-cost invariants (scripts/check-invariants.sql)", () => {
  let admin: Admin;
  let w: Awaited<ReturnType<typeof world>>;
  before(async () => { admin = await testDatabase("p7a1_inv"); w = await world(admin); });
  after(() => admin.drop());

  const RULES = ["landed_cost_partition", "landed_cost_refund_within_collected", "landed_cost_order_committed", "landed_cost_unconfirmed_not_shipped",
    "landed_cost_gate_holds_present", "landed_cost_waive_refunded", "order_total_adds_up", "checkout_total_adds_up"];
  const named = (rows: Violation[], rule: string, ref: string) => rows.filter((v) => v.invariant === rule && (v.ref === ref || v.ref.startsWith(`${ref} `)));
  async function within(scenario: (q: pg.PoolClient) => Promise<void>) {
    const c = await admin.pool.connect();
    try {
      await c.query("begin");
      const previous = w.use(c);
      try { await scenario(c); } finally { w.use(previous); }
    } finally {
      await c.query("rollback");
      c.release();
    }
  }

  test("domestic, DAP and DDP totals pass the full invariant query", async () => {
    await within(async (c) => {
      for (const mode of [null, "dap", "ddp"] as const) {
        const checkoutId = await w.checkout({ mode });
        await c.query("update base.cm__checkouts set subtotal_minor = 0, total_minor = 500 where id = $1", [checkoutId]);
        const quoteId = mode === "ddp" ? await w.quote(checkoutId) : null;
        if (quoteId) await w.pointAt(checkoutId, quoteId);
        await c.query("update base.cm__checkouts set status = 'completed' where id = $1", [checkoutId]);
        const order = await w.order({ mode, checkoutId, quoteId, ref: quoteId ? "zonos_paid" : null });
        if (quoteId) await w.op(order.id, "commit", "confirmed", { remote_id: "zonos_paid" });
        await c.query("update base.cm__shop_counters set next_order_number = $2 where org_id = $1", [w.orgId, order.number + 1]);
      }
      await c.query(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id)
        select org_id, gen_random_uuid(), id, 'sale', 'succeeded', captured_minor, currency, stripe_payment_intent_id, 'evt_' || id
        from base.cm__orders where org_id = $1`, [w.orgId]);
      const rows = await checkInvariants(c);
      assert.deepEqual(rows, [], formatViolations(rows));
    });
  });

  test("clean domestic, DAP, committed DDP, in-flight DDP and waived DDP orders break no landed-cost or total rule", async () => {
    const domestic = await w.checkout();
    await w.q.query("update base.cm__checkouts set total_minor = 1500 where id = $1", [domestic]);
    await w.order({ checkoutId: domestic });
    const dapCheckout = await w.checkout({ mode: "dap", taxMinor: 40n, taxMode: "stripe_tax" });
    await w.q.query("update base.cm__checkouts set total_minor = 1540 where id = $1", [dapCheckout]);
    const dap = await w.order({ mode: "dap", checkoutId: dapCheckout, taxMinor: 40n });
    await w.fulfillment(dap.id, await w.fulfillmentOrder(dap.id, "closed"));
    const committed = await w.ddpOrder({ ref: "zonos_order_ok" });
    await w.op(committed.id, "commit", "confirmed", { remote_id: "zonos_order_ok" });
    await w.fulfillment(committed.id, await w.fulfillmentOrder(committed.id, "closed"));
    const inflight = await w.ddpOrder({ ref: null });
    await w.op(inflight.id, "commit", "unknown");
    const held = await w.fulfillmentOrder(inflight.id, "on_hold");
    await w.hold(inflight.id, held);
    const waived = await w.ddpOrder({ ref: null });
    await w.op(waived.id, "commit", "refused");
    const refundId = await w.refund(waived.id, "succeeded", waived);
    await w.waive(waived.id, refundId, new Date(Date.now() - 60_000).toISOString());
    const fo = await w.fulfillmentOrder(waived.id, "closed");
    await w.hold(waived.id, fo, "landed_cost:zonos", true);
    await w.fulfillment(waived.id, fo);
    await w.ddpOrder({ ref: null, placedAgo: "5 minutes" });
    await w.ddpOrder({ ref: null, status: "cancelled" });

    const violations = (await checkInvariants(admin.pool)).filter((v) => RULES.includes(v.invariant));
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("landed_cost_partition reports a DDP order without a DDP checkout", async () => {
    await within(async () => {
      const noCheckout = await w.order({ mode: "ddp", checkoutId: null, ref: "r1" });
      const domesticCheckout = await w.order({ mode: "ddp", checkoutId: await w.checkout(), ref: "r2" });
      const dapCheckout = await w.order({ mode: "ddp", checkoutId: await w.checkout({ mode: "dap" }), ref: "r3" });
      const rows = await checkInvariants(w.q as pg.PoolClient);
      for (const o of [noCheckout, domesticCheckout, dapCheckout]) assert.equal(named(rows, "landed_cost_partition", `#${o.number}`).length, 1, formatViolations(rows));
    });
  });

  test("landed_cost_refund_within_collected reports live refunds taking more of a part than was collected", async () => {
    await within(async () => {
      const o = await w.ddpOrder({ ref: "r6" });
      await w.op(o.id, "commit", "confirmed");
      await w.refund(o.id, "succeeded", { duty: 200n, importTax: 0n, fee: 0n });
      const failed = await w.ddpOrder({ ref: "r7" });
      await w.op(failed.id, "commit", "confirmed");
      await w.refund(failed.id, "failed", { duty: 300n, importTax: 200n, fee: 50n });
      await w.refund(failed.id, "failed", { duty: 300n, importTax: 200n, fee: 50n });
      assert.deepEqual(named(await checkInvariants(w.q as pg.PoolClient), "landed_cost_refund_within_collected", `#${o.number}`), [], "within: 200 of 300");
      assert.deepEqual(named(await checkInvariants(w.q as pg.PoolClient), "landed_cost_refund_within_collected", `#${failed.number}`), [], "failed refunds count for nothing");
      await w.refund(o.id, "pending", { duty: 101n, importTax: 0n, fee: 0n });
      const rows = await checkInvariants(w.q as pg.PoolClient);
      assert.equal(named(rows, "landed_cost_refund_within_collected", `#${o.number}`).length, 1, formatViolations(rows));
    });
  });

  test("landed_cost_order_committed reports a paid DDP order past the hour with no reference, open commit or waive", async () => {
    await within(async () => {
      const refused = await w.ddpOrder({ ref: null });
      await w.op(refused.id, "commit", "refused");
      const nothing = await w.ddpOrder({ ref: null });
      const rows = await checkInvariants(w.q as pg.PoolClient);
      assert.equal(named(rows, "landed_cost_order_committed", `#${refused.number}`).length, 1, formatViolations(rows));
      assert.equal(named(rows, "landed_cost_order_committed", `#${nothing.number}`).length, 1, formatViolations(rows));
    });
  });

  test("landed_cost_unconfirmed_not_shipped reports a DDP fulfilment without a confirmed commit or an earlier refunded waive", async () => {
    await within(async () => {
      const unknown = await w.ddpOrder({ ref: null });
      await w.op(unknown.id, "commit", "unknown");
      const shipped = await w.fulfillment(unknown.id, await w.fulfillmentOrder(unknown.id, "closed"));
      const late = await w.ddpOrder({ ref: null });
      const lateFo = await w.fulfillmentOrder(late.id, "closed");
      const lateShipped = await w.fulfillment(late.id, lateFo, new Date(Date.now() - 3_600_000));
      await w.waive(late.id, await w.refund(late.id, "succeeded", late));
      const pending = await w.ddpOrder({ ref: null });
      await w.waive(pending.id, await w.refund(pending.id, "pending", pending), new Date(Date.now() - 60_000).toISOString());
      const pendingShipped = await w.fulfillment(pending.id, await w.fulfillmentOrder(pending.id, "closed"));
      const rows = await checkInvariants(w.q as pg.PoolClient);
      assert.equal(named(rows, "landed_cost_unconfirmed_not_shipped", `#${unknown.number} fulfilment ${shipped}`).length, 1, formatViolations(rows));
      assert.equal(named(rows, "landed_cost_unconfirmed_not_shipped", `#${late.number} fulfilment ${lateShipped}`).length, 1, formatViolations(rows));
      assert.equal(named(rows, "landed_cost_unconfirmed_not_shipped", `#${pending.number} fulfilment ${pendingShipped}`).length, 1, formatViolations(rows));
    });
  });

  test("landed_cost_gate_holds_present reports an open fulfilment order of a gated DDP order without its live hold", async () => {
    await within(async () => {
      const o = await w.ddpOrder({ ref: null });
      await w.op(o.id, "commit", "sent");
      const bare = await w.fulfillmentOrder(o.id, "open");
      const released = await w.fulfillmentOrder(o.id, "on_hold");
      await w.hold(o.id, released, "landed_cost:zonos", true);
      await w.hold(o.id, released, "merchant:other");
      const fraudOnly = await w.fulfillmentOrder(o.id, "on_hold");
      await w.hold(o.id, fraudOnly, "fraud:signifyd");
      const covered = await w.fulfillmentOrder(o.id, "on_hold");
      await w.hold(o.id, covered);
      await w.fulfillmentOrder(o.id, "closed");
      const rows = await checkInvariants(w.q as pg.PoolClient);
      for (const fo of [bare, released, fraudOnly]) assert.equal(named(rows, "landed_cost_gate_holds_present", `#${o.number} fulfilment order ${fo}`).length, 1, formatViolations(rows));
      assert.equal(named(rows, "landed_cost_gate_holds_present", `#${o.number}`).length, 3, formatViolations(rows));
    });
  });

  test("landed_cost_waive_refunded reports a waive whose succeeded refunds do not return every landed-cost part", async () => {
    await within(async () => {
      const o = await w.ddpOrder({ ref: null });
      await w.op(o.id, "commit", "refused");
      const partial = await w.refund(o.id, "succeeded", { duty: 300n, importTax: 200n, fee: 0n });
      await w.waive(o.id, partial);
      const rows = await checkInvariants(w.q as pg.PoolClient);
      assert.equal(named(rows, "landed_cost_waive_refunded", `#${o.number}`).length, 1, formatViolations(rows));
    });
  });

  test("every landed-cost rule this file names exists in scripts/check-invariants.sql", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
    for (const rule of RULES) assert.ok(text.includes(`'${rule}'`), rule);
  });
});
