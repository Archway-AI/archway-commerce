// stripe-sandbox: the L4 real-Stripe validation (COORDINATOR-SUMMARY of L4), against Stripe TEST mode only. The CLI refuses to start it without a
// sk_test_ key in STRIPE_SECRET_KEY, refuses any sk_live_/rk_live_ value anywhere in the environment, and passes ARCHWAY_VALIDATION=<runid> so every
// Stripe object a step makes carries metadata archway_validation=<runid>.
// Each item is one scenario of scripts/verify/stripe-sandbox-harness.ts, which tags every object it creates and refuses to send a write that would not be
// tagged. A run with a test key therefore runs all nine items: none is skipped.
import type { RunStep, Suite } from "../run.ts";
import { resetDatabase } from "./steps.ts";

const HARNESS = ["node", "scripts/verify/stripe-sandbox-harness.ts", "--scenario"];

/** The L4 items, in the summary's order. Every command attaches archway_validation metadata to what it makes. */
const ITEMS: { name: string; command: string[] }[] = [
  { name: "L4.1 checkout, Elements and Hosted; cards 4242, 3DS 3155, declines 0002 and 9995", command: [...HARNESS, "checkout"] },
  { name: "L4.2 Apple Pay domain file route", command: [...HARNESS, "apple-pay-domain"] },
  { name: "L4.3 webhooks: order, duplicates, replay, bad signature, old timestamp, unknown order", command: [...HARNESS, "webhooks"] },
  { name: "L4.4 edit link and multi-leg refund (PR #81 rules)", command: [...HARNESS, "edit-refund"] },
  { name: "L4.5 disputes: won, lost, inquiry", command: [...HARNESS, "disputes"] },
  { name: "L4.6 subscription renew, failed renewal, cancel", command: [...HARNESS, "subscriptions"] },
  { name: "L4.7 tax refund (also scripts/verify-tax-refund-stripe.ts against a shop)", command: [...HARNESS, "tax-refund"] },
  { name: "L4.8 lost-webhook recovery, then idempotence", command: [...HARNESS, "recover"] },
  { name: "L4.9 gift cards (also scripts/verify-giftcard-stripe.ts against a shop)", command: [...HARNESS, "giftcards"] },
];

export const stripeSandbox: Suite = {
  name: "stripe-sandbox",
  summary: "the nine L4 real-Stripe items in TEST mode (checkout, Apple Pay route, webhooks, edit and refund, disputes, subscriptions, tax refund, recovery, gift cards), each tagging its Stripe objects archway_validation=<runid>",
  estimate: "about 5-10 min",
  needs: ["database", "stripe-test-key", "network"],
  async plan(ctx) {
    const env = { DATABASE_URL: ctx.db().url, ARCHWAY_VALIDATION: ctx.runid, ARCHWAY_ALLOW_LIVE_STRIPE: undefined };
    const steps: RunStep[] = ITEMS.map((item) => ({ kind: "run", name: item.name, command: item.command, env, timeoutMs: 20 * 60_000 }));
    return [resetDatabase(ctx), ...steps];
  },
};

/** For the tests: every step that would run attaches archway_validation metadata. */
export const runnableItems = () => ITEMS.map((i) => i.name);
