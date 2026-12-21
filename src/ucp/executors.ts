// What the platform-registry actions do when governance lets them run (src/governance/executors.ts spreads this in with the other areas').
import type { Executors } from "../governance/run.ts";
import type { Params } from "../governance/port.ts";
import type { Write } from "../content/executors.ts";
import { planPlatform, registerPlatform, revokePlatform } from "./platforms.ts";

export function ucpExecutors(write: Write): Executors {
  return {
    // The plan is checked again here, so a stored request cannot carry what the route would have refused.
    "cm.ucp_platform.register": write(201, (tx, org, p: Params) => registerPlatform(tx, org, planPlatform(p.plan as Record<string, unknown>))),
    "cm.ucp_platform.revoke": write(200, (tx, org, p: Params) => revokePlatform(tx, org, p.id as string)),
  };
}
