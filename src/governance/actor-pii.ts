import { and, eq, isNull } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { appInstallations, govKeys } from "../db/schema.ts";
import { expand } from "../apps/scopes.ts";
import { WriteError } from "../admin/input.ts";
import { mayReadPersonalData, readsPersonalData } from "./pii.ts";
import type { Credential } from "./auth.ts";
import type { Actor } from "./port.ts";

/**
 * Whether the actor behind a governed request may read customers' personal data: the rule of `readsPersonalData` (pii.ts), with the scopes it holds now. An agent key holds them in its row; an
 * app holds them in its live installation's grant (read_customers, or a scope that implies it), the same grant its token's credential is built from (src/apps/credential.ts). An unknown key,
 * or an app that is no longer installed, may not.
 */
export async function actorReadsPersonalData(db: Queryable, actor: Actor): Promise<boolean> {
  if (actor.kind !== "agent") return true;
  if (actor.app) {
    const [installation] = await db.select({ granted: appInstallations.grantedScopes }).from(appInstallations)
      .where(and(eq(appInstallations.orgId, actor.orgId), eq(appInstallations.id, actor.app.installationId), isNull(appInstallations.uninstalledAt)));
    return installation ? readsPersonalData(actor, expand(installation.granted).has("read_customers") ? ["customer_pii"] : []) : false;
  }
  const [key] = await db.select({ scopes: govKeys.scopes }).from(govKeys).where(and(eq(govKeys.orgId, actor.orgId), eq(govKeys.id, actor.id)));
  return readsPersonalData(actor, key?.scopes ?? []);
}

/**
 * A write that names a customer's email (a new customer, a changed address, an imported order) answers differently for an address the shop holds ("already exists") or has erased ("redacted at their
 * request") than for one it does not, so for a reader who may not read customers' personal data it is itself a search of the customer list. It needs the same right the reads need. The refusal is
 * the same whatever the address is, and is made before the address is looked up. Routes call `requirePersonalDataCredential` before governance holds the request; the executors call
 * `requirePersonalData` with the requester when it runs (a request held before this check, and approved later, is stopped there).
 */
export const PERSONAL_DATA_REFUSAL = "Naming a customer's email needs the customer_pii scope on this key";
const refusal = () => new WriteError(403, PERSONAL_DATA_REFUSAL, [{ field: ["email"], message: PERSONAL_DATA_REFUSAL, code: "ACCESS_DENIED" }]);
export function requirePersonalDataCredential(credential: Credential): void {
  if (!mayReadPersonalData(credential)) throw refusal();
}
export async function requirePersonalData(db: Queryable, requester: Actor): Promise<void> {
  if (!(await actorReadsPersonalData(db, requester))) throw refusal();
}
