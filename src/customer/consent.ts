// Marketing consent: every decision is a row in cm__customer_consents with its source and time, and the latest one is copied onto the
// customer for reads. Asking for the state a customer is already in changes nothing and writes nothing.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { customerConsents, customers } from "../db/schema.ts";
import { queueNotice } from "../email/notice-queue.ts";
import { customerPayload, queueCustomerEvent } from "./events.ts";

export type ConsentState = "subscribed" | "unsubscribed";
/** Where a decision was taken. A closed list, so a report by source stays meaningful. */
export const CONSENT_SOURCES = ["account", "checkout", "admin", "import", "storefront_form"] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

/** Records the decision inside the caller's transaction. Null when there is no such customer, or it was redacted. */
export async function recordConsentIn(tx: Tx, orgId: string, customerId: string, state: ConsentState, source: ConsentSource, now: Date) {
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("no key update");
  if (!customer || customer.redactedAt) return null;
  const subscribed = state === "subscribed";
  // Same answer as before and already on record: nothing to add.
  if (customer.acceptsMarketing === subscribed && customer.marketingConsentAt) return customer;
  await tx.insert(customerConsents).values({ orgId, id: randomUUIDv7(), customerId, channel: "email", state, source, consentedAt: now });
  const [updated] = await tx.update(customers).set({
    acceptsMarketing: subscribed, marketingConsentSource: source, marketingConsentAt: now, updatedAt: now, version: sql`${customers.version} + 1`,
  }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
  await queueCustomerEvent(tx, orgId, "customers/marketing_consent_update", {
    ...customerPayload(updated), marketing_consent: { channel: "email", state, source, consented_at: now.toISOString() },
  });
  // A new subscription is confirmed to the subscriber. An import is another shop's record of a consent given long ago, so it mails nobody.
  if (subscribed && source !== "import") await queueNotice(tx, orgId, "customers/marketing_confirmed", { id: String(updated.legacyId) });
  return updated;
}

export const recordEmailConsent = (db: Db, orgId: string, customerId: string, state: ConsentState, source: ConsentSource, now: Date) =>
  withTx(db, (tx) => recordConsentIn(tx, orgId, customerId, state, source, now), { orgId });
