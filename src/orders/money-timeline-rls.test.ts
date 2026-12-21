// db/0732 and its repair read every order's money rows through the running role's row visibility. With the optional forced tenant policies
// (db/activation/tenant_rls.sql) the schema owner, the documented migration account, sees no order without a tenant context: the numbering saw
// nothing, 0732 recorded itself as applied and the order's unnumbered payment then made the engine answer 409 (Codex TAXREV7 P1). Both must stop,
// with nothing changed, unless the role sees every row: a superuser, a role with BYPASSRLS, an owner of tables whose row-level security is not
// forced, or a database where no row-level security is enabled.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import pg from "pg";
import { runMigrationFile } from "../db/migration-sql.ts";
import { orders } from "../db/schema.ts";
import { outstanding } from "./edit-balance.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";
import { readFileSync } from "node:fs";

const run = promisify(execFile);
const HIDDEN = /db\/0732 and its repair must run as a role that sees every row \(superuser or BYPASSRLS\); role \S+ is subject to row-level security on base\.cm__orders[^\n]*: nothing was changed/;
const TABLES = ["cm__orders", "cm__order_edits", "cm__refunds", "cm__payment_transactions", "cm__gov_requests"];

describe("db/0732 and its repair stop when row-level security hides rows from the running role", () => {
  let w: OrderWorld;
  const owner = `cm_tl_owner_${process.pid}`;
  before(async () => {
    w = await orderWorld("tlrls", { stockA: 50 });
    await w.t.pool.query("update base.cm__shops set tax_mode='none', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    w.stripe.taxRateBps = 0;
    // The documented migration account: owns the schema and every object in it, not a superuser, no BYPASSRLS.
    await w.t.pool.query(`create role ${owner} nologin`);
    await w.t.pool.query(`do $own$ declare r record; begin
      alter schema base owner to ${owner};
      for r in select c.oid::regclass as n from pg_class c where c.relnamespace = 'base'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') loop
        execute format('alter table %s owner to ${owner}', r.n); end loop;
      for r in select c.oid::regclass as n from pg_class c where c.relnamespace = 'base'::regnamespace and c.relkind = 'S'
          and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a', 'i')) loop
        execute format('alter sequence %s owner to ${owner}', r.n); end loop;
      for r in select p.oid::regprocedure as n from pg_proc p where p.pronamespace = 'base'::regnamespace loop
        execute format('alter routine %s owner to ${owner}', r.n); end loop;
      for r in select t.oid::regtype as n from pg_type t where t.typnamespace = 'base'::regnamespace and t.typtype in ('e', 'd') loop
        execute format('alter type %s owner to ${owner}', r.n); end loop;
    end $own$`);
  });
  after(async () => {
    await settleBackgroundEmails();
    await w.done();
    const admin = new pg.Client({ connectionString: new URL("/postgres", w.t.url).href });
    await admin.connect();
    try { await admin.query(`drop role if exists ${owner}`); } finally { await admin.end(); }
  });

  /** The tenant policy the activation SQL creates, on the tables the numbering reads and writes: forced, enabled only, or none. */
  const rowSecurity = async (mode: "forced" | "enabled" | "off") => {
    for (const t of TABLES) {
      await w.t.pool.query(`alter table base.${t} ${mode === "off" ? "disable" : "enable"} row level security;
        alter table base.${t} ${mode === "forced" ? "" : "no"} force row level security; drop policy if exists tenant_org on base.${t}`);
      if (mode !== "off") await w.t.pool.query(`create policy tenant_org on base.${t}
        using (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))
        with check (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))`);
    }
  };
  /** db/0732 as the owner (`bypass`: given BYPASSRLS), or as the superuser the test connects as. */
  const migrate = async (as: "owner" | "bypass" | "superuser") => {
    await w.t.pool.query(`alter role ${owner} ${as === "bypass" ? "bypassrls" : "nobypassrls"}`);
    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    try {
      if (as !== "superuser") await client.query(`set role ${owner}`);
      await runMigrationFile(client, readFileSync(new URL("../../db/0732_money_timeline_seq.sql", import.meta.url), "utf8"));
    } finally {
      await client.end();
    }
  };
  /** The repair command (scripts/number-money-timeline.ts) as the owner. */
  const repair = async () => {
    await w.t.pool.query(`alter role ${owner} nobypassrls`);
    const url = new URL(w.t.url);
    url.searchParams.set("options", `-c role=${owner}`);
    return run(process.execPath, ["scripts/number-money-timeline.ts"], { env: { ...process.env, DATABASE_URL: url.href } })
      .then(r => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
  };
  /** An order paid CAD 40.00, then an edit adding one A (CAD 20.00) to be paid later, its checkout payment stored with no number (m1/v1). */
  const owing = async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 4 }], {});
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "later" }, 201);
    await w.t.pool.query("update base.cm__payment_transactions set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    return order;
  };
  const paymentSeqs = async (orderId: string) =>
    (await w.t.pool.query("select write_seq from base.cm__payment_transactions where org_id = $1 and order_id = $2", [w.shop.orgId, orderId])).rows.map(r => r.write_seq);
  const snapshot = async () => (await w.t.pool.query(`select
      (select string_agg(id || ':' || coalesce(write_seq::text, '-'), ',' order by id) from base.cm__order_edits) as edits,
      (select string_agg(id || ':' || coalesce(write_seq::text, '-'), ',' order by id) from base.cm__payment_transactions) as payments,
      (select string_agg(id || ':' || version || ':' || coalesce(attention_reason, '-'), ',' order by id) from base.cm__orders) as orders`)).rows[0];
  const owed = async (orderId: string) => outstanding(w.db, (await w.db.select().from(orders).where(eq(orders.id, orderId)))[0]);

  test("the owner under forced row-level security: db/0732 and the repair stop with the role named, nothing changed; BYPASSRLS then numbers", async () => {
    const order = await owing();
    await rowSecurity("forced");
    try {
      const before = await snapshot();
      const error = await migrate("owner").then(() => null, (e: Error) => e);
      assert.ok(error, "db/0732 stops");
      assert.match(error.message, HIDDEN);
      assert.match(error.message, new RegExp(`role ${owner} `));
      assert.deepEqual(await snapshot(), before, "no row changed");
      const out = await repair();
      assert.equal(out.code, 1);
      assert.equal(out.stdout, "");
      assert.match(out.stderr, HIDDEN);
      assert.deepEqual(await snapshot(), before, "the repair changed no row");
      await migrate("bypass");
      assert.ok((await paymentSeqs(order.id)).every(s => s !== null), "a role with BYPASSRLS numbers the payment");
    } finally {
      await rowSecurity("off");
    }
    assert.equal(await owed(order.id), 2000n, "the edit's CAD 20.00 is owed, read by the engine");
  });

  for (const [name, mode, as] of [
    ["a superuser under forced row-level security", "forced", "superuser"],
    ["the owner with row-level security enabled but not forced (the owner bypasses it)", "enabled", "owner"],
    ["the owner on a database with no row-level security (hosted)", "off", "owner"],
  ] as const) {
    test(`${name}: db/0732 passes and numbers`, async () => {
      const order = await owing();
      await rowSecurity(mode);
      try {
        await migrate(as);
      } finally {
        await rowSecurity("off");
      }
      assert.ok((await paymentSeqs(order.id)).every(s => s !== null));
      assert.equal(await owed(order.id), 2000n);
    });
  }
});
