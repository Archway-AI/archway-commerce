import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { fulfillmentHolds, landedCostAccounts, shopSecrets, shops } from "../db/schema.ts";
import { openSecret } from "../shop/secrets.ts";
import { expandSettings, shopRouteDeps } from "../shop/settings.ts";
import { shopDeksFor } from "../shop/shop-keys.ts";
import { zonosAccountRef } from "./zonos-adapter.ts";

export async function conflictingGateHolds(tx: Tx, orgId: string) {
  const { RESERVED_HOLD_PREFIXES } = await import("../fulfillment/holds.ts");
  return tx.select({ id: fulfillmentHolds.id, handle: fulfillmentHolds.handle }).from(fulfillmentHolds).where(and(
    eq(fulfillmentHolds.orgId, orgId), isNull(fulfillmentHolds.releasedAt), ne(fulfillmentHolds.heldBy, "archway:gate"),
    or(...RESERVED_HOLD_PREFIXES.map(prefix => sql`starts_with(lower(regexp_replace(${fulfillmentHolds.handle}, '^[[:space:]]+', '')), ${prefix})`)),
  ));
}

export async function bindLandedCostAccount(tx: Tx, orgId: string, fields: Record<string, string>) {
  const { zonos, landedCost } = expandSettings(fields);
  if (landedCost.provider === "none") {
    await tx.update(shops).set({ landedCostProvider: null, landedCostAccountId: null }).where(eq(shops.orgId, orgId));
    return;
  }
  if ((await conflictingGateHolds(tx, orgId)).length) {
    throw new UserError(409, "Resolve existing holds with reserved handles before enabling duties", { code: "GATE_HANDLE_CONFLICT" });
  }
  const registrations = shopRouteDeps()?.admin.taxRegistrations;
  if (registrations) {
    const active = await registrations.listRegistrations({ status: "active" }, { timeoutMs: 2500, retries: 0 }).catch(() => null);
    if (!active || active.hasMore || active.registrations.some(registration => !landedCost.ddpCountries || landedCost.ddpCountries.includes(registration.country))) {
      throw new UserError(409, "Cannot exclude an active tax registration in a DDP country", { field: "landedCost.ddpCountries" });
    }
  }
  const [sealed] = await tx.select().from(shopSecrets).where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, "zonos.apiToken")));
  if (!sealed || !zonos.environment || !zonos.accountNumber) {
    const [shop] = await tx.select({ provider: shops.landedCostProvider }).from(shops).where(eq(shops.orgId, orgId));
    if (shop?.provider) throw new UserError(409, "Disable duties before removing Zonos account settings");
    return;
  }
  const accountRef = zonosAccountRef(openSecret(orgId, sealed, await shopDeksFor(tx, orgId, [sealed])));
  const live = zonos.environment === "production";
  const matches = await tx.select().from(landedCostAccounts).where(and(
    eq(landedCostAccounts.orgId, orgId), eq(landedCostAccounts.accountRef, accountRef),
  )).limit(2);
  const account = matches[0];
  if (matches.length > 1 || account && (!account.active || account.retiredAt || account.live !== live)) {
    throw new UserError(409, "Zonos credential does not identify one active account in this environment");
  }
  const id = account?.id ?? randomUUIDv7();
  if (!account) await tx.insert(landedCostAccounts).values({ orgId, id, landedCostProvider: "zonos", accountRef, live });
  await tx.update(shops).set({ landedCostProvider: "zonos", landedCostAccountId: id }).where(eq(shops.orgId, orgId));
}
