// Marketing consent: every decision is a row in cm__customer_consents with its source and time, and the latest one is copied onto the
// customer for reads. Asking for the state a customer is already in changes nothing and writes nothing.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { customerConsents, customers, locations } from "../db/schema.ts";
import { UserError } from "../admin/input.ts";
import { profileErrors } from "./profile-input.ts";
import type { MarketingDecision } from "./sms-consent.ts";
import { queueNotice } from "../email/notice-queue.ts";
import { customerPayload, queueCustomerEvent } from "./events.ts";

export type ConsentState = "subscribed" | "unsubscribed";
export type EmailMarketingState = ConsentState | "not_subscribed" | "pending" | "redacted";

// A merge can rehome newer history without changing the active decision.
// The customer timestamp identifies the current email consent.
export const emailState = sql<EmailMarketingState>`case
  when ${customers.redactedAt} is not null then 'redacted'
  when ${customers.acceptsMarketing} then 'subscribed'
  when ${customers.marketingConsentAt} is null then 'not_subscribed'
  when (select decision.state from ${customerConsents} as decision
        where decision.org_id = ${customers}.org_id
          and decision.customer_id = ${customers}.id
          and decision.channel = 'email'
          and decision.consented_at = ${customers}.marketing_consent_at
        order by decision.id desc limit 1) = 'pending' then 'pending'
  else 'unsubscribed' end`;

/** Where a decision was taken. A closed list, so a report by source stays meaningful. */
export const CONSENT_SOURCES = ["account", "checkout", "admin", "import", "storefront_form"] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

export type ConsentTarget = { expectedVersion: number; sourceLocationId: string | null };

/** Recheck an approved write under the customer lock. A changed email or phone needs a new decision. */
export async function checkConsentTarget(tx: Tx, orgId: string, version: number, target: ConsentTarget, key: string) {
  if (version !== target.expectedVersion) {
    throw new UserError(409, "Customer changed before consent was recorded.", { field: ["input", "customerId"] });
  }
  if (!target.sourceLocationId) return;
  const [location] = await tx.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.id, target.sourceLocationId))).for("key share");
  if (!location) throw new UserError(404, "Location not found.", { field: ["input", key, "sourceLocationId"] });
}

export async function consentAt(db: Db, orgId: string, customerId: string, channel: "email" | "sms", at: Date) {
  const [current] = await db.select().from(customerConsents).where(and(
    eq(customerConsents.orgId, orgId), eq(customerConsents.customerId, customerId),
    eq(customerConsents.channel, channel), eq(customerConsents.consentedAt, at),
  )).orderBy(desc(customerConsents.id)).limit(1);
  return current;
}

/** Records the decision inside the caller's transaction. Null when there is no such customer, or it was redacted. */
export async function recordConsentIn(
  tx: Tx, orgId: string, customerId: string, state: ConsentState | "pending", source: ConsentSource, now: Date,
  details?: ConsentTarget & { decision: MarketingDecision },
) {
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("no key update");
  if (!customer || customer.redactedAt) return null;
  if (details) {
    await checkConsentTarget(tx, orgId, customer.version, details, "emailMarketingConsent");
    if (profileErrors({ email: customer.email }).length) {
      throw new UserError(400, "Email marketing consent requires a valid email address.", { field: ["input", "customerId"] });
    }
  }
  const subscribed = state === "subscribed";
  const explicit = details?.decision.consentUpdatedAt;
  const at = explicit ?? now;
  const optInLevel = details?.decision.optInLevel;
  if (customer.marketingConsentAt) {
    const field = ["input", "emailMarketingConsent", "consentUpdatedAt"];
    if (details && at < customer.marketingConsentAt) {
      throw new UserError(400, "consentUpdatedAt is older than the email consent already on record.", { field });
    }
    const sameTime = at.getTime() === customer.marketingConsentAt.getTime();
    if (customer.acceptsMarketing === subscribed && (!explicit || sameTime)) {
      if (!details && subscribed) return customer;
      const current = await consentAt(tx, orgId, customerId, "email", customer.marketingConsentAt);
      const currentState = current?.state ?? (customer.acceptsMarketing ? "subscribed" : "unsubscribed");
      const sameLocation = !details?.sourceLocationId || details.sourceLocationId === current?.sourceLocationId;
      const sameLevel = !details || (current?.optInLevel ?? "UNKNOWN") === optInLevel;
      if (currentState === state && sameLevel && sameLocation) return customer;
    }
    if (explicit && sameTime) throw new UserError(400, "A different email consent is already recorded at this time.", { field });
  }
  await tx.insert(customerConsents).values({ orgId, id: randomUUIDv7(), customerId, channel: "email", state, source,
    consentedAt: at, optInLevel, sourceLocationId: details?.sourceLocationId });
  const [updated] = await tx.update(customers).set({
    acceptsMarketing: subscribed, marketingConsentSource: source, marketingConsentAt: at, updatedAt: now, version: sql`${customers.version} + 1`,
  }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
  await queueCustomerEvent(tx, orgId, "customers/marketing_consent_update", {
    ...customerPayload(updated), marketing_consent: { channel: "email", state, source, consented_at: at.toISOString(), ...(optInLevel && { opt_in_level: optInLevel }) },
  });
  // Metadata corrections must not queue a second subscription confirmation.
  if (subscribed && !customer.acceptsMarketing && source !== "import") {
    await queueNotice(tx, orgId, "customers/marketing_confirmed", { id: String(updated.legacyId) });
  }
  return updated;
}

export const recordEmailConsent = (db: Db, orgId: string, customerId: string, state: ConsentState, source: ConsentSource, now: Date) =>
  withTx(db, (tx) => recordConsentIn(tx, orgId, customerId, state, source, now), { orgId });
