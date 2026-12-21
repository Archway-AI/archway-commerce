import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, or } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { fraudAccounts, shops, shopSecrets } from "../db/schema.ts";
import { conflictingGateHolds } from "../landed-cost/accounts.ts";
import { openSecret } from "../shop/secrets.ts";
import { shopDeksFor } from "../shop/shop-keys.ts";
import { noFraudAccountRef } from "./nofraud-adapter.ts";
import type { ActiveFraudProviderId } from "./port.ts";
import { signifydAccountRef } from "./signifyd-adapter.ts";

export async function bindFraudAccount(tx: Tx, orgId: string, provider: ActiveFraudProviderId, fields: Record<string, string>) {
  const selected = fields["fraud.provider"] === provider;
  const environment = fields[provider + ".environment"];
  const [sealed] = await tx.select().from(shopSecrets).where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, provider + ".apiKey")));
  if (!sealed || (environment !== "sandbox" && environment !== "production")) {
    if (selected) {
      const [shop] = await tx.select({ provider: shops.fraudProvider }).from(shops).where(eq(shops.orgId, orgId));
      if (shop.provider) throw new UserError(409, "Complete the new fraud settings before switching providers.");
    }
    return;
  }
  const key = openSecret(orgId, sealed, await shopDeksFor(tx, orgId, [sealed]));
  const accountRef = provider === "signifyd" ? signifydAccountRef(key) : noFraudAccountRef(key);
  const live = environment === "production";
  const accounts = await tx.select().from(fraudAccounts).where(and(
    eq(fraudAccounts.orgId, orgId), eq(fraudAccounts.fraudProvider, provider),
    or(eq(fraudAccounts.accountRef, accountRef), and(eq(fraudAccounts.live, live), isNull(fraudAccounts.retiredAt))),
  )).for("update");
  if (accounts.some(a => a.accountRef === accountRef && a.live !== live)) {
    throw new UserError(409, "Use a different fraud API key for this environment.");
  }
  if (!selected) return;
  if ((await conflictingGateHolds(tx, orgId)).length) {
    throw new UserError(409, "Resolve existing holds with reserved handles before enabling fraud protection.", { code: "GATE_HANDLE_CONFLICT" });
  }
  const current = accounts.find(a => !a.retiredAt);
  if (current && !current.active) throw new UserError(409, "The fraud account is inactive.");
  const id = current?.accountRef === accountRef ? current.id : randomUUIDv7();
  if (id !== current?.id) {
    const now = new Date();
    if (current) {
      await tx.update(fraudAccounts).set({ active: false, retiredAt: now, updatedAt: now })
        .where(and(eq(fraudAccounts.orgId, orgId), eq(fraudAccounts.id, current.id)));
    }
    await tx.insert(fraudAccounts).values({ orgId, id, fraudProvider: provider, accountRef, live });
  }
  await tx.update(shops).set({ fraudProvider: provider, fraudAccountId: id }).where(eq(shops.orgId, orgId));
}
