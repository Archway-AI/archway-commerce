// The customer's own name, changed through `customerUpdate`.
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { customers } from "../db/schema.ts";
import { customerPayload, queueCustomerEvent } from "./events.ts";
import type { UserError } from "./addresses.ts";
import { normalizePhone } from "./profile-input.ts";
import { endSmsConsentForNewPhone } from "./sms-consent.ts";

/** `phone` is the hosted account portal's (account-portal.ts): E.164 as people write it, or blank to clear it. */
export type ProfileInput = { firstName?: string | null; lastName?: string | null; phone?: string | null };

export async function updateProfile(db: Db, orgId: string, customerId: string, input: ProfileInput, now: Date): Promise<{ errors: UserError[] }> {
  const errors: UserError[] = [];
  for (const name of ["firstName", "lastName"] as const) {
    const value = input[name];
    if (value == null) continue;
    if (value.length > 255) errors.push({ code: "TOO_LONG", field: ["input", name], message: `${name} is too long (maximum is 255 characters)` });
    if (/<[^>]*>/.test(value)) errors.push({ code: "CONTAINS_HTML_TAGS", field: ["input", name], message: `${name} cannot contain HTML tags` });
  }
  const phone = input.phone?.trim() ? normalizePhone(input.phone) : null;
  if (input.phone?.trim() && !phone) errors.push({ code: "INVALID", field: ["input", "phone"], message: "Phone is invalid" });
  if (errors.length) return { errors };
  return withTx(db, async (tx) => {
    const [current] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
    if (!current || current.redactedAt) return { errors: [{ code: "INVALID", field: [], message: "Customer does not exist" }] };
    const next = (key: "firstName" | "lastName") => (key in input ? (input[key]?.trim() || null) : current[key]);
    const firstName = next("firstName");
    const lastName = next("lastName");
    const nextPhone = "phone" in input ? phone : current.phone;
    if (firstName === current.firstName && lastName === current.lastName && nextPhone === current.phone) return { errors: [] };
    // Consent to texts covered the old number only: it ends before the update, so `customers/update` carries the ended state.
    if (nextPhone !== current.phone) await endSmsConsentForNewPhone(tx, orgId, customerId, now, "account");
    const [updated] = await tx.update(customers).set({ firstName, lastName, phone: nextPhone, updatedAt: now, version: sql`${customers.version} + 1` })
      .where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
    await queueCustomerEvent(tx, orgId, "customers/update", customerPayload(updated));
    return { errors: [] };
  }, { orgId });
}
