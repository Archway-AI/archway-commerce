// How the server builds its governance: the mode from the environment, once, and the executors that run what is approved.
import type { Db } from "../db/client.ts";
import { logger } from "../ops/log.ts";
import {
  actionLedgerGovernance,
  DEFAULT_ACTION_LEDGER_TIMEOUT_MS,
  MAX_ACTION_LEDGER_TIMEOUT_MS,
  MIN_ACTION_LEDGER_TIMEOUT_MS,
  parsePreviousWarrantSecrets,
} from "./action-ledger.ts";
import { baseGovernance } from "./base.ts";
import { buildExecutors } from "./executors.ts";
import type { ExecutorDeps } from "./executors.ts";
import type { Governance } from "./port.ts";
import type { GovRuntime } from "./run.ts";
import { standaloneGovernance } from "./standalone.ts";

function parseTimeoutMs(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`ACTION_LEDGER_TIMEOUT_MS must be an integer between ${MIN_ACTION_LEDGER_TIMEOUT_MS} and ${MAX_ACTION_LEDGER_TIMEOUT_MS}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < MIN_ACTION_LEDGER_TIMEOUT_MS || value > MAX_ACTION_LEDGER_TIMEOUT_MS) {
    throw new Error(`ACTION_LEDGER_TIMEOUT_MS must be an integer between ${MIN_ACTION_LEDGER_TIMEOUT_MS} and ${MAX_ACTION_LEDGER_TIMEOUT_MS}`);
  }
  return value;
}

/**
 * ARCHWAY_GOVERNANCE is `standalone` (the default), `base`, or `action_ledger`. Read once, when the server starts, and logged.
 * External modes refuse to start without their required URL and credential: a server configured for external governance must never
 * quietly fall back to standalone decisions. An unknown value is an error for the same reason.
 */
export function governanceFromEnv(env: NodeJS.ProcessEnv, db: Db): Governance {
  const mode = (env.ARCHWAY_GOVERNANCE ?? "standalone").trim() || "standalone";
  if (mode === "standalone") {
    logger.info("governance.mode", { mode });
    return standaloneGovernance(db);
  }
  if (mode === "base") {
    const url = env.BASE_API_URL?.trim();
    const key = env.BASE_AGENT_KEY?.trim();
    if (!url || !key) throw new Error("ARCHWAY_GOVERNANCE=base needs BASE_API_URL and BASE_AGENT_KEY");
    new URL(url); // refuses a value that is not a URL, before the first request does
    logger.info("governance.mode", { mode, baseHost: new URL(url).host });
    return baseGovernance(db, { url, key });
  }
  if (mode === "action_ledger") {
    const url = env.ACTION_LEDGER_URL?.trim();
    const apiKey = env.ACTION_LEDGER_API_KEY?.trim();
    if (!url || !apiKey) throw new Error("ARCHWAY_GOVERNANCE=action_ledger needs ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY");
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("ACTION_LEDGER_URL must use http or https");
    }
    const warrantSecret = env.ACTION_LEDGER_WARRANT_SECRET?.trim() || undefined;
    const allowUnverifiedWarrants = env.ACTION_LEDGER_ALLOW_UNVERIFIED_WARRANTS?.trim() === "1";
    if (allowUnverifiedWarrants && env.NODE_ENV?.trim() === "production") {
      throw new Error("ACTION_LEDGER_ALLOW_UNVERIFIED_WARRANTS=1 is forbidden in production");
    }
    const warrantPreviousSecrets = parsePreviousWarrantSecrets(env.ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS);
    const expectedOrgId = env.ACTION_LEDGER_ORG_ID?.trim() || undefined;
    const expectedAgentId = env.ACTION_LEDGER_AGENT_ID?.trim() || undefined;
    const commerceOrgId = env.ACTION_LEDGER_COMMERCE_ORG_ID?.trim() || undefined;
    const timeoutMs = parseTimeoutMs(env.ACTION_LEDGER_TIMEOUT_MS);
    const gov = actionLedgerGovernance(db, {
      url,
      apiKey,
      ...(warrantSecret ? { warrantSecret } : {}),
      ...(warrantPreviousSecrets.length ? { warrantPreviousSecrets } : {}),
      ...(allowUnverifiedWarrants ? { allowUnverifiedWarrants: true } : {}),
      ...(expectedOrgId ? { expectedOrgId } : {}),
      ...(expectedAgentId ? { expectedAgentId } : {}),
      ...(commerceOrgId ? { commerceOrgId } : {}),
      timeoutMs: timeoutMs ?? DEFAULT_ACTION_LEDGER_TIMEOUT_MS,
    });
    if (!warrantSecret && allowUnverifiedWarrants) {
      logger.warn("governance.action_ledger_unverified_warrants_enabled", {
        mode,
        actionLedgerHost: parsedUrl.host,
        reason: "ACTION_LEDGER_ALLOW_UNVERIFIED_WARRANTS=1 skips offline HMAC verification; do not use in production",
      });
    }
    logger.info("governance.mode", {
      mode,
      actionLedgerHost: parsedUrl.host,
      warrantVerification: Boolean(warrantSecret),
      warrantRotationKeys: warrantPreviousSecrets.length,
      pinnedOrg: Boolean(expectedOrgId),
      pinnedAgent: Boolean(expectedAgentId),
      pinnedCommerceOrg: Boolean(commerceOrgId),
    });
    return gov;
  }
  throw new Error(`ARCHWAY_GOVERNANCE must be standalone, base, or action_ledger, not ${JSON.stringify(mode)}`);
}

export const runtimeFor = (db: Db, gov: Governance, deps: ExecutorDeps): GovRuntime => ({ db, gov, executors: buildExecutors(deps) });
