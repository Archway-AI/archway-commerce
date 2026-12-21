// Compares Stripe Checkout sessions and charges with the order tables and prints every difference.
// Usage (with DATABASE_URL and Stripe credentials in env): node scripts/reconcile-stripe.ts --org <orgId> --since <ISO date or unix seconds> [--until <same>]
//          [--env <name> | --all-envs] [--host <host>]
// DATABASE_URL required. Only sessions and charges whose metadata names the org are compared, and of those only the ones tagged
// archway_env = this environment (ARCHWAY_ENV, else VERCEL_ENV, else `local`; see src/checkout/environment.ts), because local dev, a
// preview and production can share one Stripe account. `--env` compares another environment's objects, `--host` narrows to one
// archway_host, `--all-envs` compares everything, tagged or not. Exit code 1 when anything differs.
import { parseArgs } from "node:util";
import { environmentName } from "../src/checkout/environment.ts";
import { reconcileWindow } from "../src/checkout/reconcile-run.ts";
import { createDb } from "../src/db/client.ts";
import { withShopPayments } from "./lib/stripe-env.ts";

const { values: opts } = parseArgs({
  options: { org: { type: "string" }, since: { type: "string" }, until: { type: "string" }, env: { type: "string" }, host: { type: "string" }, "all-envs": { type: "boolean" } },
});
const args = new Map(Object.entries(opts).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as const] : [])));
const orgId = args.get("org");
const allEnvs = opts["all-envs"] === true;
if (allEnvs && (args.has("env") || args.has("host"))) throw new Error("--all-envs cannot be combined with --env or --host");
const env = args.get("env") ?? environmentName(process.env);
const host = args.get("host");
const url = process.env.DATABASE_URL;
// Refuses a live key (unless ARCHWAY_ALLOW_LIVE_STRIPE=1): reconciliation reads charges, customer emails and refunds.
if (!url || !orgId || !args.has("since")) throw new Error("Usage: reconcile-stripe.ts --org <orgId> --since <date> [--until <date>]; needs DATABASE_URL and a shop Stripe key");
const toUnix = (value: string) => (/^\d+$/.test(value) ? Number(value) : Math.floor(Date.parse(value) / 1000));
const since = toUnix(args.get("since")!);
const until = args.has("until") ? toUnix(args.get("until")!) : Math.floor(Date.now() / 1000);
if (!Number.isFinite(since) || !Number.isFinite(until)) throw new Error("--since and --until must be ISO dates or unix seconds");

const { pool, db } = createDb(url, 2);
try {
  await withShopPayments(db, orgId, async ({ stripe }) => {
    if (!stripe) throw new Error("Shop has no Stripe key");
    const { differences, sessions, charges, orders: orderCount, otherEnv } = await reconcileWindow(db, stripe, { orgId, since, until, env, host, allEnvs });
    console.log(allEnvs ? "environment: all (tagged or not)" : `environment: ${env}${host ? ` host ${host}` : ""}; ${otherEnv} session(s) and charge(s) of another environment or untagged were left out`);
    console.log(`window ${new Date(since * 1000).toISOString()} .. ${new Date(until * 1000).toISOString()}: ${sessions} Stripe session(s), ${charges} charge(s), ${orderCount} order(s)`);
    for (const d of differences) console.log(`DIFF ${d.kind}  ${d.ref}  ${d.detail}`);
    console.log(`${differences.length} difference(s)`);
    process.exitCode = differences.length ? 1 : 0;
  });
} finally {
  await pool.end();
}
