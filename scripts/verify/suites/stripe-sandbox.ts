// stripe-sandbox: the L4 real-Stripe validation (COORDINATOR-SUMMARY of L4), against Stripe TEST mode only. The CLI refuses to start it without a
// sk_test_ key in STRIPE_SECRET_KEY, refuses any sk_live_/rk_live_ value anywhere in the environment, and passes ARCHWAY_VALIDATION=<runid> so every
// Stripe object a step makes carries metadata archway_validation=<runid>.
// A step runs for real only when its command attaches that metadata. Today none does: the L4 harness (harness/run.sh, env.sh, flow.sh, provision.ts)
// is not in this repository, and scripts/verify-giftcard-stripe.ts and scripts/verify-tax-refund-stripe.ts set no archway_validation metadata. Those
// steps are therefore skipped with the reason, so a real run reports incomplete, never pass. --dry-run prints the whole plan.
import type { RunStep, Suite } from "../run.ts";
import { resetDatabase } from "./steps.ts";

const HARNESS = "the L4 harness flow (harness/flow.sh and provision.ts) is not in this repository yet";
const UNTAGGED = "the script does not tag the Stripe objects it makes with metadata archway_validation=<runid>";

/** The L4 items, in the summary's order. `tagged` is true only for a command that attaches archway_validation metadata. */
const ITEMS: { name: string; command: string[]; tagged: boolean; missing?: string }[] = [
  { name: "L4.1 checkout, Elements and Hosted; cards 4242, 3DS 3155, declines 0002 and 9995", command: ["harness/flow.sh", "checkout"], tagged: false, missing: HARNESS },
  { name: "L4.2 Apple Pay domain file route", command: ["harness/flow.sh", "apple-pay-domain"], tagged: false, missing: HARNESS },
  { name: "L4.3 webhooks: order, duplicates, replay, bad signature, old timestamp, unknown order", command: ["harness/flow.sh", "webhooks"], tagged: false, missing: HARNESS },
  { name: "L4.4 edit link and multi-leg refund (PR #81 rules)", command: ["harness/flow.sh", "edit-refund"], tagged: false, missing: HARNESS },
  { name: "L4.5 disputes: won, lost, inquiry", command: ["harness/flow.sh", "disputes"], tagged: false, missing: HARNESS },
  { name: "L4.6 subscription renew, failed renewal, cancel", command: ["harness/flow.sh", "subscriptions"], tagged: false, missing: HARNESS },
  { name: "L4.7 tax refund (verify-tax-refund-stripe.ts)", command: ["node", "scripts/verify-tax-refund-stripe.ts"], tagged: false, missing: UNTAGGED },
  { name: "L4.8 lost-webhook recovery, then idempotence", command: ["harness/flow.sh", "recover"], tagged: false, missing: HARNESS },
  { name: "L4.9 gift cards (verify-giftcard-stripe.ts)", command: ["node", "scripts/verify-giftcard-stripe.ts"], tagged: false, missing: UNTAGGED },
];

export const stripeSandbox: Suite = {
  name: "stripe-sandbox",
  summary: "the nine L4 real-Stripe items in TEST mode (checkout, Apple Pay route, webhooks, edit and refund, disputes, subscriptions, tax refund, recovery, gift cards); a step runs only if it tags its Stripe objects archway_validation=<runid>",
  estimate: "about 30-45 min once the harness is in the repo",
  needs: ["database", "stripe-test-key", "network"],
  async plan(ctx) {
    const env = { DATABASE_URL: ctx.db().url, ARCHWAY_VALIDATION: ctx.runid, ARCHWAY_ALLOW_LIVE_STRIPE: undefined };
    const steps: RunStep[] = ITEMS.map((item) => ({
      kind: "run", name: item.name, command: item.command, env, timeoutMs: 20 * 60_000,
      ...(item.tagged ? {} : { skip: `not run: ${item.missing}` }),
    }));
    return [resetDatabase(ctx), ...steps];
  },
};

/** For the tests: every step that would run attaches archway_validation metadata. */
export const runnableItems = () => ITEMS.filter((i) => i.tagged).map((i) => i.name);
