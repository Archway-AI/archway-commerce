import { AsyncLocalStorage } from "node:async_hooks";
import type { Queryable } from "../db/client.ts";
import { areExperimentalAdaptersEnabled, experimentalAdapterMessage } from "../payments/experimental.ts";
import { currentShopSettings } from "../shop/settings.ts";
import type { LandedCostPort } from "./port.ts";
import { zonosLandedCost } from "./zonos-adapter.ts";

const scopedPort = new AsyncLocalStorage<LandedCostPort>();
export const withLandedCostPort = <T>(port: LandedCostPort, run: () => T): T => scopedPort.run(port, run);

export async function getLandedCostPort(tx: Queryable, orgId: string, live: boolean, accountRef?: string, env?: NodeJS.ProcessEnv): Promise<LandedCostPort> {
  const injected = scopedPort.getStore();
  if (injected && !live && !injected.live) return injected;
  if (!areExperimentalAdaptersEnabled(env)) throw new Error(experimentalAdapterMessage("zonos"));
  const { zonos, landedCost } = await currentShopSettings(tx, orgId);
  const { apiToken, accountNumber, environment } = zonos;
  if (!apiToken || !accountNumber?.trim() || environment !== (live ? "production" : "sandbox")) {
    throw new Error("Zonos account configuration unavailable");
  }
  const port = zonosLandedCost({
    environment: live ? "production" : "sandbox", credentialToken: apiToken,
    allowProviderClassification: landedCost.allowProviderClassification,
  });
  if (accountRef !== undefined && port.accountRef !== accountRef) throw new Error("Zonos account mismatch");
  return port;
}
