// Numbers the money-timeline rows an old writer stored with no number after db/0732 ran (base.cm__money_timeline_number, repair mode), or, with
// --list, lists the orders db/0732 refuses (LEGACY MONEY HISTORY, docs/migrations.md "0732") on the database as it is now.
// Usage: DATABASE_URL_UNPOOLED=<direct connection> node scripts/number-money-timeline.ts [--list]
// It connects as the migration runner does (scripts/lib/database-url.ts: DATABASE_URL_UNPOOLED, else DATABASE_URL; an invalid URL or a -pooler
// host is refused; no value read from the URL is printed), so it checks the runner's role.
// --list is one plain SELECT in a READ ONLY transaction (scripts/sql/money-timeline-legacy.sql, the text db/0732's own check runs): it creates
// nothing, so it runs on a read replica or a read-only role, before db/0732 is applied too. The role must see every row: where row-level security
// applies to it on any of the nine tables the chain 0724-0732 reads (scripts/sql/tax-chain-hidden.sql, the SELECT of
// scripts/sql/tax-chain-visibility.sql), the list warns that it covers only the visible orders and exits 1, and the numbering stops before it reads
// a row (the procedure's check, scripts/sql/money-timeline-hidden.sql): run both as a superuser or a role with BYPASSRLS.
// The numbering takes each order's lock as a money writer does, 20 orders per transaction; an order it could not lock is left for the next run (it
// then exits 1: run it again). A historic refund with no number (checkout/backfill-refunds.ts stores it so) is not numbered and stops nothing;
// after db/0732 finished, --list names its order HISTORIC, apart from the legacy count.
import { readFileSync } from "node:fs";
import pg from "pg";
import { migrationTarget, openTarget } from "./lib/database-url.ts";
import { chainEvidence, loadMigrations } from "./lib/migrate.ts";

let url: string, variable: string;
try {
  ({ url, variable } = migrationTarget());
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

// Each wait for an order's lock is bounded as in db/0732 (TAXREV4 P3): a held order is skipped, and the run ends with an error naming how many.
let client: pg.Client;
try {
  client = await openTarget(() => new pg.Client({ connectionString: url, options: "-c lock_timeout=5s" }), variable);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
try {
  if (process.argv.includes("--list")) {
    const legacy = readFileSync(new URL("./sql/money-timeline-legacy.sql", import.meta.url), "utf8");
    await client.query("BEGIN READ ONLY");
    try {
      // Row-level security that applies to this role (forced tenant policies, a role that does not bypass them) hides rows from the SELECT,
      // so its count is not the database's (Codex TAXREV6 P3 1): say so, and fail.
      // The SELECT db/0724, db/0727 and db/0728 run before they change anything (scripts/sql/tax-chain-hidden.sql): the nine tables the chain and
      // the skipped-line listing below read, of which db/0732 and the repair check five (Codex TAXREV9 P3). db/0724, db/0727 and db/0728 stop where this warns.
      const { rows: [{ hidden }] } = await client.query(readFileSync(new URL("./sql/tax-chain-hidden.sql", import.meta.url), "utf8"));
      const { rows: [who] } = await client.query("select current_user as role, current_database() as database");
      if (hidden) {
        console.log(`connected to database ${who.database} as role ${who.role}: row-level security hides rows from it`);
        console.error(`Row-level security is active for role ${who.role} on ${hidden}: this result covers only orders visible to this role. Run --list as a superuser or a role with BYPASSRLS, the role the migrations (db/0724 to db/0732) and the repair need.`);
        process.exitCode = 1;
      } else {
        console.log(`connected to database ${who.database} as role ${who.role}: it sees every row`);
      }
      const { rows } = await client.query(legacy, [null, null]);
      // After db/0732 finished, a refund with no number is a historic refund checkout/backfill-refunds.ts wrote so by design (db/0732 numbered every
      // older one): the engine counts it after the placement payments and before every other row (orders/edit-balance.ts timelineMoney) and the repair accepts it, so an order whose only rows with no number are such refunds is HISTORIC,
      // not legacy money history (Codex TAXREV11 P1b). Before db/0732 finished, db/0732 stops on it like any other.
      // Which rows have no number is read from the stored rows, the order's placement payments included (the kinds string leaves them out): an
      // order is HISTORIC only when every row it has with no number is a refund (Codex TAXREV12 P2, a 0732 interrupted at its last numbering call
      // left a placement sale with no number, which the engine refuses). Completion is established only by the ledger's 0732 entry: a database
      // with the procedure installed and no ledger may hold an interrupted run (the procedure is installed before db/0732's last statement).
      const { rows: [state] } = await client.query(`select to_regprocedure('base.cm__money_timeline_number(integer, boolean)') is not null as installed,
          to_regprocedure('base.cm__money_timeline_rows(uuid, uuid)') is not null as rows, to_regclass('base.cm__schema_migrations') is not null as ledger`);
      // The procedure without its row function is a db/0732 install this checkout does not know: fixed words, exit 1.
      if (state.installed && !state.rows) throw new Error("the 0732 numbering helpers are not installed: run the migration runner's dry run.");
      const finished = state.installed && state.ledger
        && (await client.query("select 1 from base.cm__schema_migrations where name = '0732_money_timeline_seq.sql'")).rowCount === 1;
      const unproven = state.installed && !state.ledger;
      const stored = new Map<string, string[]>(state.installed ? (await client.query(`select order_id,
          array_agg(DISTINCT CASE WHEN first THEN 'placement payment' ELSE kind END) AS kinds
        FROM base.cm__money_timeline_rows(NULL, NULL) WHERE seq IS NULL GROUP BY order_id`)).rows.map((r) => [r.order_id, r.kinds]) : []);
      const unnumbered = (r: { order_id: string }) => stored.get(r.order_id) ?? [];
      const historic = rows.filter((r) => (finished || unproven) && unnumbered(r).length > 0 && unnumbered(r).every((k) => k === "refund"));
      for (const r of rows) if (unnumbered(r).includes("placement payment")) r.kinds += "; placement payment (no number)";
      const listed = rows.filter((r) => !historic.includes(r));
      console.log("Orders db/0732 would refuse on a database that has not applied it (legacy money history). After db/0732 ran, an order whose only rows with no number are historic refunds (written by checkout/backfill-refunds.ts) is listed HISTORIC instead: the engine counts such a refund after the order's placement payments and before every other row, and the repair accepts it.");
      for (const r of listed) console.log(`LEGACY  org ${r.org_id} order #${r.number}: ${r.kinds}`);
      for (const r of historic) console.log(`HISTORIC  org ${r.org_id} order #${r.number}: ${r.kinds}`);
      console.log(`${listed.length} ${listed.length === 1 ? "order carries" : "orders carry"} legacy money history.`);
      if (historic.length && finished) console.log(`${historic.length} ${historic.length === 1 ? "order has" : "orders have"} a historic refund with no number, as designed: nothing to do.`);
      // A refund transaction with no refund row (the backfill not run yet) is invisible to the lines above, which read refund rows (Codex TAXREV13
      // P1): count them, by the backfill's own rule (scripts/sql/refund-backfill-pending.sql), without values.
      const { rows: [{ pending }] } = await client.query(readFileSync(new URL("./sql/refund-backfill-pending.sql", import.meta.url), "utf8"));
      console.log(Number(pending) === 0 ? "0 refund transactions have no refund record."
        : `${pending} refund ${Number(pending) === 1 ? "transaction has" : "transactions have"} no refund record: run the refund backfill after the chain (node scripts/backfill-refund-records.ts --apply).`);
      if (unproven) console.log("This database has no migration ledger, so this list cannot establish that db/0732 finished: an interrupted run leaves the procedure installed. Do not take this list as an all-clear: run the migration runner's dry run, run this repair again (node scripts/number-money-timeline.ts), and if either names an order, stop and ask the database's owner.");
      // A role under row-level security that ran an earlier text of db/0727 saw no line, and the runner recorded the file (Codex TAXREV8 P1). A
      // line in 0727's shape with no state is evidence of that only where the ledger records such a text of db/0727 or db/0728
      // (scripts/lib/obsolete-lane-revisions.ts): on a current ledger the chain ran with its visibility check, and the line is a legitimate row,
      // an imported order's exempt line for one (Codex TAXREV10 P1). An unknown checksum proves neither, and earns no advice to delete data.
      const ledger = (await client.query("select to_regclass('base.cm__schema_migrations') is not null as exists")).rows[0].exists
        ? (await client.query("select name, checksum, applied_at from base.cm__schema_migrations where name in ('0727_tax_snapshot_recovery.sql', '0728_renewal_tax_recovery.sql') order by name")).rows
        : [];
      const files = new Map(loadMigrations(new URL("../db/", import.meta.url)).map((m) => [m.name, m.checksum]));
      const evidence = ledger.map((r) => ({ ...r, is: chainEvidence(r.name, r.checksum, files.get(r.name) ?? "") }));
      const unknown = evidence.filter((r) => r.is === "unknown");
      const obsolete = evidence.filter((r) => r.is === "obsolete");
      for (const r of unknown) console.error(`db/${r.name}: the recorded checksum does not match this file; verify the checkout and the migration ledger; do not delete data on this evidence.`);
      if (unknown.length) process.exitCode = 1;
      else if (obsolete.length) {
        for (const r of obsolete) console.error(`db/${r.name} is recorded with an earlier lane text (sha256 ${r.checksum.slice(0, 12)}), which ran only on lane and CI databases: re-seed this lane database (docs/migrations.md "Deploy contract for 0724-0732").`);
        const recorded = evidence.find((r) => r.name === "0727_tax_snapshot_recovery.sql")?.applied_at;
        const { rows: skipped } = recorded ? await client.query(readFileSync(new URL("./sql/tax-recovery-skipped.sql", import.meta.url), "utf8"), [recorded]) : { rows: [] };
        if (skipped.length) console.error(`${skipped.length} ${skipped.length === 1 ? "order has" : "orders have"} line tax that text may not have recovered:`);
        for (const r of skipped) console.error(`SKIPPED  org ${r.org_id} order #${r.number}: ${r.lines} ${r.lines === "1" ? "line" : "lines"}`);
        process.exitCode = 1;
      }
    } finally {
      await client.query("ROLLBACK");
    }
  } else {
    const { rows: [installed] } = await client.query("select to_regprocedure('base.cm__money_timeline_number(integer, boolean)') is not null as ok");
    if (!installed.ok) throw new Error("db/0732 has not been applied to this database: run the migrations (docs/migrations.md \"0732\"), not this repair.");
    // The procedure is installed before db/0732's last statement: a run interrupted after it has no ledger entry (Codex TAXREV6 P3 2). A database
    // with no ledger at all was not built by the runners (scripts/lib/migrate.ts), and has nothing to say.
    const { rows: [ledger] } = await client.query("select to_regclass('base.cm__schema_migrations') is not null as exists");
    const finished = !ledger.exists || (await client.query("select 1 from base.cm__schema_migrations where name = '0732_money_timeline_seq.sql'")).rowCount === 1;
    if (!finished) throw new Error("db/0732 has not finished: rerun the migration (docs/migrations.md \"0732\"), not this repair. Nothing was changed.");
    await client.query("CALL base.cm__money_timeline_number()");
    console.log("Numbered.");
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
