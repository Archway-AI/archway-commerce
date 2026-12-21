import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, lte } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { customerPaymentMethods as methods, customers, paymentConsents as consents } from "../db/schema.ts";
import { openSecret, sealSecret } from "../shop/secrets.ts";
import type { ContractRow } from "./contracts.ts";

type Consent = Pick<typeof consents.$inferInsert, "customerId" | "scope" | "version" | "textHash" | "acceptedAt">;

export async function requireActiveCustomer(tx: Tx, orgId: string, customerId: string) {
  const [customer] = await tx.select({ id: customers.id }).from(customers).where(and(
    eq(customers.orgId, orgId), eq(customers.id, customerId), isNull(customers.redactedAt),
  )).for("share");
  if (!customer) throw new WriteError(409, "Payment consent requires an active customer");
}

export async function recordPaymentConsent(tx: Tx, orgId: string, input: Consent) {
  const { customerId, scope, version, textHash, acceptedAt } = input;
  if (!scope.trim() || !version.trim() || !textHash.trim() || !Number.isFinite(acceptedAt.getTime())) {
    throw new WriteError(422, "Consent requires a scope, version, text hash and acceptance time");
  }
  await requireActiveCustomer(tx, orgId, customerId);
  const [row] = await tx.insert(consents).values({ orgId, id: randomUUIDv7(), customerId, scope, version, textHash, acceptedAt }).returning();
  return row;
}

export async function revokePaymentConsent(tx: Tx, orgId: string, consentId: string, revokedAt: Date) {
  await tx.update(consents).set({ revokedAt }).where(and(eq(consents.orgId, orgId), eq(consents.id, consentId), isNull(consents.revokedAt)));
}

export async function requireMitConsent(tx: Tx, orgId: string, customerId: string, id: string, at: Date, mode: "lock" | "preview" = "lock") {
  const query = tx.select({ id: consents.id }).from(consents).where(and(
    eq(consents.orgId, orgId), eq(consents.id, id), eq(consents.customerId, customerId),
    eq(consents.scope, "mit"), lte(consents.acceptedAt, at), isNull(consents.revokedAt),
  ));
  const [consent] = await (mode === "lock" ? query.for("share") : query);
  if (!consent) throw new WriteError(409, "Valid recurring payment consent is required");
}

type Card = Pick<typeof methods.$inferSelect, "brand" | "last4" | "expMonth" | "expYear">;

export function requireCurrentCard(card: Card, at: Date) {
  if (!card.brand?.trim() || !/^\d{4}$/.test(card.last4) || !Number.isInteger(card.expMonth) || card.expMonth < 1 || card.expMonth > 12
    || !Number.isInteger(card.expYear) || card.expYear > 9999 || !(Date.UTC(card.expYear, card.expMonth) > at.getTime())) {
    throw new WriteError(409, "A current, verified card is required");
  }
}

// Bind each encrypted reference to its method and field. A keyed lookup prefix lets
// the writer recognize a replay without sending a reusable token to PostgreSQL.
type Ref = "providerPaymentMethodId" | "providerMandateRef" | "networkTxId" | "schemeRef";
export function sealVaultRef(orgId: string, id: string, field: Ref, value?: string | null) {
  if (value == null) return null;
  if (!value.trim()) throw new WriteError(422, "Empty vault reference");
  const { keyId, ciphertext } = sealSecret(orgId, `vault:${id}:${field}`, value, id);
  return `${keyId}:${ciphertext}`;
}

function openVaultRef(orgId: string, id: string, field: Ref, value: string) {
  const [keyId, ciphertext] = value.split(":").slice(-2);
  return openSecret(orgId, { name: `vault:${id}:${field}`, keyId, ciphertext });
}

type Binding = Pick<ContractRow, "billingEngine" | "customerId" | "customerPaymentMethodId" | "paymentProvider" | "providerAccountId" | "merchantAccountId">;

/** Hold the method and consent through the transaction that activates or authorizes a send. */
export async function requireMitMethod(tx: Tx, orgId: string, contract: Binding, now = new Date(), mode: "lock" | "preview" = "lock") {
  const { customerId, customerPaymentMethodId: id, paymentProvider, providerAccountId, merchantAccountId } = contract;
  if (contract.billingEngine !== "archway_mit" || !id || !paymentProvider || !providerAccountId || !merchantAccountId) {
    throw new WriteError(409, "Missing recurring payment binding");
  }
  const query = tx.select().from(methods).where(and(
    eq(methods.orgId, orgId), eq(methods.id, id), eq(methods.customerId, customerId), eq(methods.mitEligible, true), isNull(methods.revokedAt),
    eq(methods.paymentProvider, paymentProvider), eq(methods.providerAccountId, providerAccountId), eq(methods.merchantAccountId, merchantAccountId),
    lte(methods.updatedAt, now),
  ));
  const [row] = await (mode === "lock" ? query.for("share") : query);
  if (!row?.consentId || !row.providerCustomerId || !row.providerPaymentMethodId) throw new WriteError(409, "Recurring payment method unavailable");
  requireCurrentCard(row, now);
  await requireMitConsent(tx, orgId, customerId, row.consentId, now, mode);
  return {
    ...row, consentId: row.consentId, providerCustomerId: row.providerCustomerId, sealedPaymentMethodId: row.providerPaymentMethodId,
    providerPaymentMethodId: openVaultRef(orgId, id, "providerPaymentMethodId", row.providerPaymentMethodId),
    providerMandateRef: row.providerMandateRef && openVaultRef(orgId, id, "providerMandateRef", row.providerMandateRef),
    networkTxId: row.networkTxId && openVaultRef(orgId, id, "networkTxId", row.networkTxId),
    schemeRef: row.schemeRef && openVaultRef(orgId, id, "schemeRef", row.schemeRef),
  };
}
