// Releases stock and discount uses held by checkouts whose Stripe session has ended (covers a missed `expired` webhook).
// Usage: node scripts/sweep-checkouts.ts   (DATABASE_URL required; STRIPE_SECRET_KEY needed for any checkout that has a Stripe session)
// Run it from a scheduler every few minutes. It is safe to run at any time and from several places at once.
// A checkout with a Stripe session is released only after Stripe says the session is not paid. Without STRIPE_SECRET_KEY, or when Stripe
// cannot be asked, or when the session is paid, the hold stays. The exit code is 1 then, so the scheduler shows it.
import { sweepExpiredCheckouts } from "../src/checkout/sweep.ts";
import { parseArgs } from "node:util";
import { runShopJobs } from "./lib/shop-jobs.ts";
import { createDb } from "../src/db/client.ts";
import { withShopPayments } from "./lib/stripe-env.ts";

const { values } = parseArgs({ options: { org: { type: "string" } } });
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
// Refuses a live key (unless ARCHWAY_ALLOW_LIVE_STRIPE=1): the sweep expires Stripe sessions.
const { pool, db } = createDb(url, 2);
try {
  await runShopJobs(db, values.org, async orgId => {
    await withShopPayments(db, orgId, async ({ stripe }) => {
      const { released, paid, unresolved, closed } = await sweepExpiredCheckouts(db, { stripe, paymentsShop: orgId, limit: 200, budgetMs: 50_000, callTimeoutMs: 10_000 });
      console.log(`released ${released} expired checkout(s); ended ${closed} session(s) marked for closure by a payment`);
      if (paid.length) console.log(`PAID WITHOUT AN ORDER, holds kept (${paid.length}): ${paid.join(", ")}`);
      if (unresolved.length) console.log(`STRIPE STATE UNKNOWN, holds kept (${unresolved.length}): ${unresolved.join(", ")}${stripe ? "" : " (set the shop Stripe key)"}`);
      if (paid.length || unresolved.length) process.exitCode = 1;
    });
  });
} finally {
  await pool.end();
}
