// The outbox rows customer-account changes queue, in the transaction that makes the change. Topics are Shopify's where Shopify has one
// (`customers/create`, `customers/update`, `customers/enable`, `customers/data_request`, `customers/redact`); the others are
// `<area>/<verb>`. Nothing delivers them yet (src/webhooks/outbox.ts and src/email/deliver.ts each claim only their own topics), so
// they wait in cm__outbox for the events catalogue and its subscriptions; an undelivered row with no attempts is not an alarm.
import { randomUUIDv7 } from "node:crypto";
import type { Tx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import type { customers } from "../db/schema.ts";
import { gid } from "../format.ts";

/** Shopify's CustomerState, from what is on record: a verified sign-in is ENABLED, an invitation INVITED, otherwise DISABLED (DECLINED is never produced). */
export const accountState = (c: Pick<Customer, "emailVerifiedAt" | "accountInvitedAt">): "DISABLED" | "INVITED" | "ENABLED" | "DECLINED" =>
  c.emailVerifiedAt ? "ENABLED" : c.accountInvitedAt ? "INVITED" : "DISABLED";

export const CUSTOMER_TOPICS = [
  "customers/create", "customers/update", "customers/enable", "customers/marketing_consent_update", "customers/sms_marketing_consent_update",
  "customers/data_request", "customers/redact", "customers/merge", "customers/delete", "customers/comment_added", "store_credit/credit", "store_credit/debit",
  "customer_addresses/create", "customer_addresses/update", "customer_addresses/delete",
  "customer_sessions/create", "customer_sessions/delete", "customer_invites/create",
  // An OAuth client of a storefront was registered or changed. The payload names the client and never holds a secret.
  "customer_account_clients/create", "customer_account_clients/update",
] as const;
export type CustomerTopic = (typeof CUSTOMER_TOPICS)[number];

type Customer = typeof customers.$inferSelect;

/** A customer in the shape of Shopify's `customers/*` webhooks (the fields Archway has). */
export const customerPayload = (c: Customer) => ({
  id: Number(c.legacyId), admin_graphql_api_id: gid("Customer", c.legacyId), email: c.email, first_name: c.firstName, last_name: c.lastName,
  tags: c.tags.join(", "), note: c.note, tax_exempt: c.taxExempt, tax_exemptions: c.taxExemptions, state: accountState(c).toLowerCase(), phone: c.phone, accepts_marketing: c.acceptsMarketing, marketing_consent_source: c.marketingConsentSource,
  marketing_consent_updated_at: c.marketingConsentAt?.toISOString() ?? null, verified_email: c.emailVerifiedAt !== null,
  sms_marketing_consent: c.smsConsentAt ? { state: c.smsMarketingState.toUpperCase(), opt_in_level: c.smsOptInLevel, consent_updated_at: c.smsConsentAt.toISOString(), consent_collected_from: c.smsConsentSource } : null,
  created_at: c.createdAt.toISOString(), updated_at: c.updatedAt.toISOString(),
});

export async function queueCustomerEvent(tx: Tx, orgId: string, topic: CustomerTopic, payload: Record<string, unknown>) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });
}
