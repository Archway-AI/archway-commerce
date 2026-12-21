// How the server builds its governance: the mode from the environment, once, and the executors that run what is approved.
import type { Db } from "../db/client.ts";
import { logger } from "../ops/log.ts";
import { baseGovernance } from "./base.ts";
import { buildExecutors } from "./executors.ts";
import type { ExecutorDeps } from "./executors.ts";
import type { Governance } from "./port.ts";
import type { GovRuntime } from "./run.ts";
import { standaloneGovernance } from "./standalone.ts";

/**
 * ARCHWAY_GOVERNANCE is `standalone` (the default) or `base`. Read once, when the server starts, and logged. `base` needs BASE_API_URL and
 * BASE_AGENT_KEY and refuses to start without them: a server that was meant to take Base's decisions must not quietly decide for itself.
 * An unknown value is an error for the same reason.
 */
export function governanceFromEnv(env: NodeJS.ProcessEnv, db: Db): Governance {
  const mode = (env.ARCHWAY_GOVERNANCE ?? "standalone").trim() || "standalone";
  if (mode === "standalone") {
    logger.info("governance.mode", { mode });
    return standaloneGovernance(db);
  }
  if (mode !== "base") throw new Error(`ARCHWAY_GOVERNANCE must be standalone or base, not ${JSON.stringify(mode)}`);
  const url = env.BASE_API_URL?.trim();
  const key = env.BASE_AGENT_KEY?.trim();
  if (!url || !key) throw new Error("ARCHWAY_GOVERNANCE=base needs BASE_API_URL and BASE_AGENT_KEY");
  new URL(url); // refuses a value that is not a URL, before the first request does
  logger.info("governance.mode", { mode, baseHost: new URL(url).host });
  return baseGovernance(db, { url, key });
}

export const runtimeFor = (db: Db, gov: Governance, deps: ExecutorDeps): GovRuntime => ({ db, gov, executors: buildExecutors(deps) });
