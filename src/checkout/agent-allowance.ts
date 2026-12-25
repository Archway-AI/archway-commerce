// What a shop lets shopping agents do (Settings > Agentic commerce): ACP on or off, and the largest order total an agent may complete.
// Both are read per request from the shop's stored settings, so a merchant's change applies to the next agent call.
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { shops } from "../db/schema.ts";
import { loadShopSettings } from "../shop/settings.ts";

/** `currency` is the shop's: the cap is a number of its minor units. */
export type AgentAllowance = { acpEnabled: boolean; maxOrderMinor: bigint | null; currency: string };

/** The shop's agent switches: ACP is on unless the shop set it to "false"; the cap is a positive whole number of minor units, or null. */
export async function agentAllowance(db: Db, orgId: string): Promise<AgentAllowance> {
  const { agentic } = await loadShopSettings(db, orgId);
  const [shop] = await withOrg(orgId, () => db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId)));
  return {
    acpEnabled: agentic.acpEnabled !== "false",
    maxOrderMinor: agentic.maxOrderMinor && /^[1-9][0-9]{0,17}$/.test(agentic.maxOrderMinor) ? BigInt(agentic.maxOrderMinor) : null,
    currency: (shop?.currency ?? "").toUpperCase(),
  };
}

/**
 * Whether an order total is over the shop's cap. Minor units compared as bigint, never as a float. The cap is in the shop's currency: a total in another
 * currency (a market's) cannot be compared with it unit for unit, so it is over the cap (the buyer finishes it), never let through.
 */
export const overAllowance = (totalMinor: bigint, currency: string, allowance: Pick<AgentAllowance, "maxOrderMinor" | "currency">): boolean =>
  allowance.maxOrderMinor !== null && (currency.toUpperCase() !== allowance.currency || totalMinor > allowance.maxOrderMinor);

/** The message an agent is shown when its order is over the cap. It names no amount: the cap is the merchant's. */
export const OVER_ALLOWANCE_MESSAGE = "This order is over the amount this shop allows an agent to complete. Ask the buyer to finish it at the checkout URL.";
