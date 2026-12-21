// TAXREC15 item 2 (Codex TAXREV13 P1): the refund backfill connects as the migration runner does (scripts/lib/database-url.ts: the direct URL
// first) and refuses a role whose row-level security hides the rows it reads. The documented two-URL setup: DATABASE_URL is the application role
// under forced tenant policies, DATABASE_URL_UNPOOLED the privileged role, both the same database. Before the fix the backfill read DATABASE_URL,
// saw no transaction, wrote nothing and exited 0, and the list could not see the missing row. Archived money: a CAD 2 refund transaction with no
// refund row, as the writer before refund records stored it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { eq } from "drizzle-orm";
import { orders, paymentTransactions } from "../db/schema.ts";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

const ROLE = `taxrec15_app_${process.pid}`;
const root = new URL("../../", import.meta.url);

describe("the refund backfill reads the rows the chain read, as the role the chain ran as", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string, orderId: string;
  before(async () => {
    t = await testDatabase("bftarget");
    const shop = await seedShop(t.db, { stockA: 3 });
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    [orgId, orderId] = [shop.orgId, order.id];
    await t.db.insert(paymentTransactions).values({ orgId, id: randomUUIDv7(), orderId, kind: "refund", status: "succeeded", amountMinor: 200n,
      currency: order.currency, stripeObjectId: "ch_archived_1", providerEventId: "evt_archived_1" });
    await t.db.update(orders).set({ refundedMinor: 200n, financialStatus: "partially_refunded" }).where(eq(orders.id, orderId));
    // The application role: no superuser, no BYPASSRLS, table grants, forced tenant policies (db/activation/tenant_rls.sql's shape).
    await t.pool.query(`create role ${ROLE} nologin nosuperuser nobypassrls`);
    await t.pool.query(`grant usage on schema base to ${ROLE}; grant select, insert, update on all tables in schema base to ${ROLE}`);
    for (const table of ["cm__orders", "cm__payment_transactions", "cm__refunds"]) {
      await t.pool.query(`alter table base.${table} enable row level security, force row level security;
        create policy taxrec15_tenant on base.${table} using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)`);
    }
  });
  after(async () => {
    await t.drop();
    const admin = new pg.Client({ connectionString: new URL("/postgres", t.url).href });
    await admin.connect();
    try { await admin.query(`drop role if exists ${ROLE}`); } finally { await admin.end(); }
  });

  const appUrl = () => { const u = new URL(t.url); u.searchParams.set("options", `-c role=${ROLE}`); return u.href; };
  async function cli(args: string[], env: Record<string, string>) {
    const { DATABASE_URL: _u, DATABASE_URL_UNPOOLED: _p, ...rest } = process.env;
    return promisify(execFile)(process.execPath, args, { cwd: root, env: { ...rest, ...env } })
      .then((r) => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
  }
  const rows = async () => (await t.pool.query("select amount_minor::text as amount, stripe_refund_id as id from base.cm__refunds where org_id = $1 and order_id = $2", [orgId, orderId])).rows;

  test("the list as the direct role counts the refund transaction with no refund row", async () => {
    const out = await cli(["scripts/number-money-timeline.ts", "--list"], { DATABASE_URL_UNPOOLED: t.url });
    assert.match(out.stdout, /^1 refund transaction has no refund record: run the refund backfill after the chain \(node scripts\/backfill-refund-records\.ts --apply\)\.$/m);
    assert.doesNotMatch(out.stdout + out.stderr, /ch_archived_1|postgres:\/\//);
  });

  test("with only the application role the backfill refuses, writes nothing and exits 1", async () => {
    const out = await cli(["scripts/backfill-refund-records.ts", "--apply"], { DATABASE_URL: appUrl() });
    assert.equal(out.code, 1);
    assert.match(out.stderr, new RegExp(`^The refund backfill must run as a role that sees every row \\(superuser or BYPASSRLS\\), the role the chain ran as; role ${ROLE} is subject to row-level security on [^:]+: nothing was written\\.$`, "m"));
    assert.doesNotMatch(out.stdout + out.stderr, /postgres:|dev@/);
    assert.deepEqual(await rows(), []);
  });

  test("Codex TAXREV13 two-URL setup: the backfill takes the direct URL, writes the row, and a replay writes none", async () => {
    const env = { DATABASE_URL: appUrl(), DATABASE_URL_UNPOOLED: t.url };
    const first = await cli(["scripts/backfill-refund-records.ts", "--apply"], env);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^1 refund row\(s\) written, 0 already existed$/m);
    assert.deepEqual(await rows(), [{ amount: "200", id: "ch_archived_1" }]);
    const again = await cli(["scripts/backfill-refund-records.ts", "--apply"], env);
    assert.match(again.stdout, /^0 refund row\(s\) written, 0 already existed$/m);
    const list = await cli(["scripts/number-money-timeline.ts", "--list"], { DATABASE_URL_UNPOOLED: t.url });
    assert.match(list.stdout, /^0 refund transactions have no refund record\.$/m);
  });
});
