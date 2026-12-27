// SMS marketing consent (Shopify's customerSmsMarketingConsentUpdate). Like email consent, every decision is a row in cm__customer_consents
// (channel `sms`) with its source, time and opt-in level, and the latest decision is copied onto the customer for reads. Asking for the state a
// customer is already in changes nothing and writes nothing. The customer needs a phone number in E.164 form: a text goes to that number.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { customerConsents, customers } from "../db/schema.ts";
import { UserError, WriteError } from "../admin/input.ts";
import { readers, object } from "../admin/input.ts";
import type { Fields } from "../admin/input.ts";
import { checkConsentTarget, consentAt, type ConsentSource, type ConsentTarget } from "./consent.ts";
import { customerPayload, queueCustomerEvent } from "./events.ts";
import { E164 } from "./profile-input.ts";

/** Shopify's CustomerSmsMarketingState values a request may set (NOT_SUBSCRIBED and REDACTED are states, not decisions). */
export const SMS_STATES = ["SUBSCRIBED", "UNSUBSCRIBED", "PENDING"] as const;
export const OPT_IN_LEVELS = ["SINGLE_OPT_IN", "CONFIRMED_OPT_IN", "UNKNOWN"] as const;
export type MarketingDecision = { state: (typeof SMS_STATES)[number]; optInLevel: (typeof OPT_IN_LEVELS)[number]; consentUpdatedAt: Date | undefined };
export type SmsDecision = MarketingDecision;

export function canImportSmsConsent(decision: SmsDecision, recordedAt: Date | null): boolean {
  return recordedAt === null || (decision.consentUpdatedAt !== undefined && decision.consentUpdatedAt > recordedAt);
}

const { oneOf, optional } = readers;
const bad = (field: string, message: string) => new UserError(400, message, { field: ["input", "smsMarketingConsent", field], code: "INVALID" });

export function checkSmsConsentTime(at: Date, recordedAt: Date | null) {
  if (recordedAt && at < recordedAt) throw bad("consentUpdatedAt", "consentUpdatedAt is older than the SMS consent already on record");
}

export const noSmsConsent = {
  smsMarketingState: "not_subscribed", smsOptInLevel: null, smsConsentSource: null, smsConsentAt: null,
} as const;

/** CustomerSmsMarketingConsentInput: marketingState (required), marketingOptInLevel, consentUpdatedAt (ISO 8601, not in the future). */
export function smsConsentInput(value: unknown, now = new Date()): SmsDecision {
  return consentInput(value, "sms", now);
}

export function consentInput(value: unknown, channel: "sms" | "email", now = new Date()): MarketingDecision {
  const key = channel === "sms" ? "smsMarketingConsent" : "emailMarketingConsent";
  const path = ["input", key];
  if (value === undefined || value === null) throw new UserError(400, `${key} is required`, { field: path, code: "MISSING_ARGUMENT" });
  const input: Fields = object(value, key);
  const stateText = typeof input.marketingState === "string" ? input.marketingState : undefined;
  if (!stateText) throw new UserError(400, "marketingState is required", { field: [...path, "marketingState"], code: "MISSING_ARGUMENT" });
  let state: MarketingDecision["state"], optInLevel: MarketingDecision["optInLevel"];
  try {
    state = oneOf(...SMS_STATES)(input.marketingState, "marketingState");
    optInLevel = optional(oneOf(...OPT_IN_LEVELS))(input.marketingOptInLevel, "marketingOptInLevel") ?? "UNKNOWN";
  } catch (error) {
    if (error instanceof WriteError) throw new UserError(400, error.message, { field: [...path, error.message.split(" ")[0]], code: "INCLUSION" });
    throw error;
  }
  let consentUpdatedAt: Date | undefined;
  if (input.consentUpdatedAt !== undefined && input.consentUpdatedAt !== null) {
    const field = [...path, "consentUpdatedAt"];
    try {
      const text = typeof input.consentUpdatedAt === "string" ? input.consentUpdatedAt : "";
      consentUpdatedAt = new Date(Temporal.Instant.from(text).epochMilliseconds);
    } catch {
      throw new UserError(400, "consentUpdatedAt must be an ISO 8601 date and time with an offset", { field });
    }
    if (consentUpdatedAt > now) throw new UserError(400, "consentUpdatedAt can't be in the future", { field });
  }
  return { state, optInLevel, consentUpdatedAt };
}

/** Records the decision inside the caller's transaction; returns the customer (changed or not). */
export async function recordSmsConsentIn(tx: Tx, orgId: string, customerId: string, d: SmsDecision, source: ConsentSource, now: Date, target?: ConsentTarget) {
  // A Shopify import carries the consent of customers whose export has no phone (or one that is not in E.164 form): history is kept as it was.
  const needsPhone = source !== "import";
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  if (!customer || customer.redactedAt) throw new UserError(404, "Customer not found", { field: ["input", "customerId"], code: "INVALID" });
  if (target) await checkConsentTarget(tx, orgId, customer.version, target, "smsMarketingConsent");
  if (source === "import" && !canImportSmsConsent(d, customer.smsConsentAt)) return { customer, changed: false };
  if (needsPhone && !customer.phone) throw new UserError(400, "The customer needs a phone number before SMS marketing consent can be recorded", { field: ["input", "customerId"], code: "INVALID" });
  if (needsPhone && !E164.test(customer.phone ?? "")) throw new UserError(400, "The customer's phone number must be in E.164 form (for example +14155550123)", { field: ["input", "customerId"], code: "INVALID" });
  const at = d.consentUpdatedAt ?? now;
  const next = d.state.toLowerCase() as "subscribed" | "unsubscribed" | "pending";
  if (customer.smsConsentAt) {
    checkSmsConsentTime(at, customer.smsConsentAt);
    const same = customer.smsMarketingState === next && customer.smsOptInLevel === d.optInLevel;
    if (!target && same) return { customer, changed: false };
    if (same && (!d.consentUpdatedAt || at.getTime() === customer.smsConsentAt.getTime())) {
      if (!target?.sourceLocationId) return { customer, changed: false };
      const current = await consentAt(tx, orgId, customerId, "sms", customer.smsConsentAt);
      if (current?.sourceLocationId === target.sourceLocationId) return { customer, changed: false };
    }
    if (target && d.consentUpdatedAt && at.getTime() === customer.smsConsentAt.getTime()) {
      throw bad("consentUpdatedAt", "A different SMS consent is already recorded at this time.");
    }
  }
  await tx.insert(customerConsents).values({ orgId, id: randomUUIDv7(), customerId, channel: "sms", state: next, source, optInLevel: d.optInLevel, consentedAt: at, sourceLocationId: target?.sourceLocationId });
  const [updated] = await tx.update(customers).set({
    smsMarketingState: next, smsOptInLevel: d.optInLevel, smsConsentSource: source, smsConsentAt: at, updatedAt: now, version: sql`${customers.version} + 1`,
  }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
  await queueCustomerEvent(tx, orgId, "customers/sms_marketing_consent_update", {
    ...customerPayload(updated), marketing_consent: { channel: "sms", state: next, source, consented_at: at.toISOString(), opt_in_level: d.optInLevel },
  });
  return { customer: updated, changed: true };
}

/** SMS consent as Shopify's Customer.smsMarketingConsent shows it. */
export const smsConsentView = (c: typeof customers.$inferSelect) => ({
  marketingState: c.smsMarketingState.toUpperCase(), marketingOptInLevel: c.smsOptInLevel, consentUpdatedAt: c.smsConsentAt, source: c.smsConsentSource,
});

/**
 * Consent to texts was given for one phone number. When the customer's number changes or is removed, a standing SUBSCRIBED or PENDING decision no longer
 * covers the new number, so it is ended: an UNSUBSCRIBED history row (source `admin`) is written and the customer shows UNSUBSCRIBED. The new number needs its own consent.
 */
export async function endSmsConsentForNewPhone(tx: Tx, orgId: string, customerId: string, now: Date, source: ConsentSource = "admin") {
  const [c] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  if (c?.smsMarketingState === "unsubscribed") {
    // Leave the previous phone's opt-out in history. The new phone has no decision.
    await tx.update(customers).set(noSmsConsent).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
    return false;
  }
  if (!c || (c.smsMarketingState !== "subscribed" && c.smsMarketingState !== "pending")) return false;
  await tx.insert(customerConsents).values({ orgId, id: randomUUIDv7(), customerId, channel: "sms", state: "unsubscribed", source, optInLevel: c.smsOptInLevel, consentedAt: now });
  const [row] = await tx.update(customers).set({ smsMarketingState: "unsubscribed", smsConsentSource: source, smsConsentAt: now, updatedAt: now, version: sql`${customers.version} + 1` })
    .where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).returning();
  await queueCustomerEvent(tx, orgId, "customers/sms_marketing_consent_update", {
    ...customerPayload(row), marketing_consent: { channel: "sms", state: "unsubscribed", source, consented_at: now.toISOString(), opt_in_level: c.smsOptInLevel },
  });
  return true;
}
