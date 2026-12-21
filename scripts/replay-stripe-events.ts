// Runs the Stripe events the webhook kept but could not process (cm__provider_events with processed_at null) through the webhook's own
// handler, oldest first, and prints one line per event. Safe to repeat and to run beside live webhooks: an event that is already processed is skipped.
// Usage (with DATABASE_URL in env): node scripts/replay-stripe-events.ts [--dry-run] [--org <orgId>] [--limit <n>] [--event <evt_id>]... [--cooldown-minutes <n>] [--max-attempts <n>]
//   --dry-run           list the events that would be replayed; change nothing (needs only DATABASE_URL)
//   --org               only this org's events
//   --limit             at most this many events, oldest first (default 100); run again for the rest
//   --event             run exactly this event (repeatable). It ignores --limit, the cooldown and the attempt limit; an id that is not waiting is listed as skipped
//   --cooldown-minutes  skip an event that failed a replay less than this long ago (default 15; 0 turns the wait off)
//   --max-attempts      skip an event that has failed this many replays (default 5) until it is named with --event
// Skipped events are printed ("skipped"), with the reason. They do not count toward --limit, so events that keep failing cannot keep the ones behind them from running.
// A recovery's record (evt_recover_cs_...) is not applied from what it holds: replay recovers the session again from what Stripe says now.
// DATABASE_URL required. STRIPE_SECRET_KEY required unless --dry-run: refund events need Stripe to list their refunds, and a payment closes the
// cart's other sessions through it. Exit code 1 when any event failed again (its reason is on the line and in cm__provider_events.last_error).
import { parseArgs } from "node:util";
import { runShopJobs } from "./lib/shop-jobs.ts";
import { createDb } from "../src/db/client.ts";
import { DEFAULT_COOLDOWN_MINUTES, DEFAULT_MAX_ATTEMPTS, DEFAULT_REPLAY_LIMIT, replayStripeEvents } from "../src/ops/replay.ts";
import { withShopPayments } from "./lib/stripe-env.ts";

const { values } = parseArgs({
  options: { "dry-run": { type: "boolean" }, org: { type: "string" }, limit: { type: "string" }, event: { type: "string", multiple: true }, "cooldown-minutes": { type: "string" }, "max-attempts": { type: "string" } },
});
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const dryRun = values["dry-run"] === true;
const limit = values.limit === undefined ? DEFAULT_REPLAY_LIMIT : Number(values.limit);
if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive whole number");
const cooldownMinutes = values["cooldown-minutes"] === undefined ? DEFAULT_COOLDOWN_MINUTES : Number(values["cooldown-minutes"]);
if (!Number.isInteger(cooldownMinutes) || cooldownMinutes < 0) throw new Error("--cooldown-minutes must be a whole number, 0 or more");
const maxAttempts = values["max-attempts"] === undefined ? DEFAULT_MAX_ATTEMPTS : Number(values["max-attempts"]);
if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("--max-attempts must be a positive whole number");
const eventIds = values.event;

const { pool, db } = createDb(url, 2);
try {
  await runShopJobs(db, values.org, async orgId => {
    await withShopPayments(db, orgId, async ({ stripe }) => {
      if (!dryRun && !stripe) throw new Error("Shop has no Stripe key");
      const outcomes = await replayStripeEvents(db, { stripe, paymentsShop: orgId }, {
        orgId, limit, dryRun, eventIds, cooldownMinutes, maxAttempts,
        onOutcome: (o) => console.log(`${o.result.padEnd(13)} ${o.receivedAt?.toISOString() ?? "-".padEnd(24)}  ${o.eventId}  ${o.type ?? "-"}  org ${o.orgId ?? "-"}${o.error ? `  ERROR ${o.error}` : o.reason ? `  (${o.reason})` : o.previousError ? `  (was: ${o.previousError.slice(0, 120)})` : ""}`),
      });
      const count = (result: string) => outcomes.filter((o) => o.result === result).length;
      const ran = outcomes.length - count("skipped");
      const skipped = count("skipped") ? `, ${count("skipped")} skipped` : "";
      console.log(dryRun ? `${count("would_process")} event(s) would be replayed${skipped}${ran === limit && !eventIds ? ` (limit ${limit}; more may wait)` : ""}`
        : `${count("processed")} processed, ${count("duplicate")} already processed, ${count("failed")} failed${skipped}${ran === limit && !eventIds ? ` (limit ${limit}; run again for more)` : ""}`);
      if (count("failed")) process.exitCode = 1;
    });
  });
} finally {
  await pool.end();
}
