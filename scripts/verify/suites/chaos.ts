// chaos: real network faults on the real stack, through Toxiproxy (Shopify/toxiproxy v2.13.0, MIT, a pinned binary fetched by
// scripts/verify/chaos/fetch-toxiproxy.sh into the git-ignored .cache/). One step per scenario (scripts/verify/chaos/scenarios.ts), each in its own
// world: Toxiproxy, a local Stripe stand-in reached by the real stripe-node SDK, and the engine, all on 127.0.0.1. Nightly and pre-release, not per PR.
// docs/verification-chaos.md says what each scenario does and what a failure means.
import { join } from "node:path";
import type { Step, Suite } from "../run.ts";
import { SCENARIOS } from "../chaos/scenarios.ts";
import { resetDatabase } from "./steps.ts";

export const TOXIPROXY_BIN = ".cache/toxiproxy/2.13.0/toxiproxy-server";
/** scripts/verify/chaos/run.ts exits 3 when its scenario could not run (Toxiproxy, the engine or setup failed). */
export const CANNOT_RUN_EXIT = 3;

export const chaos: Suite = {
  name: "chaos",
  summary: `Toxiproxy fault injection on the engine's Stripe and Postgres connections and a shop's webhook receiver: ${SCENARIOS.map((s) => s.id).join(", ")}`,
  estimate: "about 5-8 min",
  needs: ["database", "toxiproxy"],
  async plan(ctx) {
    const { url } = ctx.db();
    const scenarios: Step[] = SCENARIOS.map((s) => ({
      kind: "run", name: `scenario ${s.id}`, command: ["node", "scripts/verify/chaos/run.ts", s.id, "--out", join(ctx.out, "chaos"), "--toxiproxy", join(ctx.repo, TOXIPROXY_BIN)],
      env: { DATABASE_URL: url }, timeoutMs: s.budgetMs + 60_000, skipExitCode: CANNOT_RUN_EXIT,
    }));
    return [resetDatabase(ctx), ...scenarios];
  },
};
