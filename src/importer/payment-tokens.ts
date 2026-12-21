import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { customers, customerPaymentMethods as methods, outbox, subscriptionContracts as contracts } from "../db/schema.ts";
import { gid, inboundGid } from "../format.ts";
import { html } from "../http/html.ts";
import { parseCsv } from "./csv.ts";
import { importTx } from "./quiet.ts";

// Only fixed messages, CSV coordinates and allowlisted column names may reach the CLI.
export class PaymentTokenInputError extends Error {}

const required = ["customer_email", "gateway_customer_id", "gateway_payment_method_id", "brand", "last4", "exp_month", "exp_year"];
const allowed = new Set([...required, "cardholder_name", "contract_id", "provider"]);
const forbidden = new Set(["pan", "card_number", "cardnumber", "cc_number", "account_number", "cvv", "cvc", "cvv2",
  "security_code", "track_data", "secret_key", "api_key"]);
const brands = new Map(Object.entries({
  visa: "Visa", mastercard: "Mastercard", amex: "American Express", "american express": "American Express",
  discover: "Discover", jcb: "JCB", diners: "Diners Club", "diners club": "Diners Club", unionpay: "UnionPay",
}));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function singleEmail(value: string) {
  return value.length <= 320 && /^[^\s\p{Cc}@,;<>"]+@[^\s\p{Cc}@,;<>"]+$/u.test(value);
}

function invalid(row: number, column: string, reason = "Invalid value"): never {
  throw new PaymentTokenInputError(`Row ${row}, column ${column}: ${reason}`);
}

function contractKey(value: string, row: number) {
  if (!value) return null;
  const id = inboundGid(value).replace(/^gid:\/\/shopify\/SubscriptionContract\//, "");
  if (uuid.test(id)) return id.toLowerCase();
  if (!/^\d{1,19}$/.test(id) || BigInt(id) > 9223372036854775807n) invalid(row, "contract_id");
  return BigInt(id);
}

function parseMapping(fields: Record<string, string>, row: number) {
  const email = fields.customer_email.toLowerCase();
  const stripeCustomerId = fields.gateway_customer_id;
  const stripePaymentMethodId = fields.gateway_payment_method_id;
  const expMonth = Number(fields.exp_month);
  const expYear = Number(fields.exp_year);
  const brand = brands.get(fields.brand.toLowerCase()) ?? fields.brand;
  const cardholderName = fields.cardholder_name || null;
  if (fields.provider && fields.provider !== "stripe") invalid(row, "provider", "Only stripe is supported");
  if (!singleEmail(email)) invalid(row, "customer_email");
  if (!/^cus_[A-Za-z0-9]{4,128}$/.test(stripeCustomerId)) invalid(row, "gateway_customer_id");
  if (!/^(?:pm|card)_[A-Za-z0-9]{4,128}$/.test(stripePaymentMethodId)) invalid(row, "gateway_payment_method_id");
  if (!/^\d{4}$/.test(fields.last4)) invalid(row, "last4");
  if (!/^\d{1,2}$/.test(fields.exp_month) || expMonth < 1 || expMonth > 12) invalid(row, "exp_month");
  if (!/^\d{4}$/.test(fields.exp_year) || expYear < 2000 || expYear > 2150) invalid(row, "exp_year");
  if (!brands.has(fields.brand.toLowerCase()) && !/^[A-Za-z0-9]{1,40}$/.test(brand)) invalid(row, "brand");
  if (cardholderName && cardholderName.length > 160) invalid(row, "cardholder_name");
  return {
    email, stripeCustomerId, stripePaymentMethodId, contract: contractKey(fields.contract_id, row),
    summary: { brand, last4: fields.last4, expMonth, expYear, cardholderName },
  };
}

type Mapping = ReturnType<typeof parseMapping>;

export function parsePaymentTokenCsv(csv: string) {
  let parsed: string[][];
  try {
    parsed = parseCsv(csv, { keepBlankRows: true });
  } catch {
    throw new PaymentTokenInputError("Malformed CSV quoting");
  }
  const [header, ...rows] = parsed;
  const names = (header ?? []).map(name => name.trim().toLowerCase());
  if (names.some(name => forbidden.has(name))) throw new PaymentTokenInputError("Forbidden PCI or secret column");
  if (names.some(name => !allowed.has(name)) || new Set(names).size !== names.length)
    throw new PaymentTokenInputError("Unknown or duplicate CSV column");
  for (const name of required) if (!names.includes(name)) throw new PaymentTokenInputError(`Missing column ${name}`);

  // Inspect even surplus cells, before discarding blanks or interpreting any identifier.
  rows.forEach((cells, index) => cells.forEach((cell, i) => {
    const column = names[i] ?? String(i + 1);
    const compact = cell.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");
    if (/\p{Nd}{13,}/u.test(compact)) invalid(index + 2, column, "Possible PAN");
    if (column === "cardholder_name" && (compact.match(/\p{Nd}/gu)?.length ?? 0) > 6)
      invalid(index + 2, column, "Too many digits");
    if (column === "customer_email" && /[\r\n]/.test(cell)) invalid(index + 2, column);
    if (cell.includes("\0")) invalid(index + 2, column);
  }));

  const unique = new Map<string, Mapping & { row: number }>();
  rows.forEach((cells, index) => {
    if (!cells.length) return;
    const row = index + 2;
    if (cells.length !== names.length) throw new PaymentTokenInputError(`Row ${row}: incorrect column count`);
    const mapping = parseMapping(Object.fromEntries(names.map((name, i) => [name, cells[i].trim()])), row);
    const previous = unique.get(mapping.stripePaymentMethodId);
    if (!previous) unique.set(mapping.stripePaymentMethodId, { ...mapping, row });
    else if (previous.email !== mapping.email || previous.stripeCustomerId !== mapping.stripeCustomerId ||
      previous.contract !== mapping.contract || !sameSummary(previous.summary, mapping.summary))
      invalid(row, "gateway_payment_method_id", "Conflicting duplicate");
  });
  return [...unique.values()];
}

function sameSummary(a: Mapping["summary"], b: Mapping["summary"]) {
  return a.brand === b.brand && a.last4 === b.last4 && a.expMonth === b.expMonth &&
    a.expYear === b.expYear && a.cardholderName === b.cardholderName;
}

type Options = { asOf: Date; dryRun?: boolean; emitEvents?: boolean; linkContracts?: boolean; linkUnlinkedContracts?: boolean };
type Diagnostic = {
  row: number;
  reason: "unmatchedCustomer" | "ambiguousCustomer" | "skippedRevoked" | "conflict" | "contractConflict";
  detail?: "inactiveContract";
};

async function lockContracts(tx: Tx, orgId: string, customerId: string, contract: Mapping["contract"]) {
  const target = contract === null
    ? and(eq(contracts.customerId, customerId), inArray(contracts.status, ["active", "paused"]), isNull(contracts.stripePaymentMethodId))
    : typeof contract === "bigint" ? eq(contracts.legacyId, contract) : eq(contracts.id, contract);
  return tx.select({
    id: contracts.id, status: contracts.status, customerId: contracts.customerId, method: contracts.stripePaymentMethodId, payer: contracts.stripeCustomerId,
    syncedAt: contracts.stripePaymentMethodSyncedAt,
  }).from(contracts).where(and(eq(contracts.orgId, orgId), eq(contracts.billingEngine, "stripe_billing"), target)).orderBy(contracts.id).for("update");
}

export async function importVaultedPaymentTokens(db: Db, orgId: string, csv: string, options: Options) {
  const asOf = new Date(options?.asOf instanceof Date ? options.asOf.getTime() : NaN);
  if (!(asOf.getTime() > 0 && asOf.getTime() <= Date.now()))
    throw new PaymentTokenInputError("Expected a valid non-future export timestamp (--as-of)");
  const mappings = parsePaymentTokenCsv(csv);
  if (options.linkContracts && options.linkUnlinkedContracts) {
    const counts = new Map<string, number>();
    for (const { email } of mappings) counts.set(email, (counts.get(email) ?? 0) + 1);
    for (const { email, contract, row } of mappings) {
      if (contract === null && counts.get(email)! > 1)
        invalid(row, "contract_id", "Automatic linking requires one payment method per customer");
    }
  }
  orgId = orgId.toLowerCase();
  const result = {
    format: "archway.payment-token-import.v1" as const, processed: mappings.length,
    inserted: 0, updated: 0, unchanged: 0, skippedRevoked: 0, conflicts: 0, unmatchedCustomers: 0,
    contractsLinked: 0, contractConflicts: 0, diagnostics: [] as Diagnostic[],
  };
  // A later explicit target may refer to the same contract by UUID or legacy ID.
  const previewLinks = options.dryRun !== false ? new Set<string>() : undefined;
  async function applyRow(tx: Tx, mapping: typeof mappings[number]) {
    const { row, email, stripeCustomerId, stripePaymentMethodId } = mapping;
    const [customer, ambiguous] = await tx.select({ id: customers.id, legacyId: customers.legacyId })
      .from(customers).where(and(eq(customers.orgId, orgId), sql`lower(${customers.email}) = ${email}`)).limit(2);
    if (!customer || ambiguous) {
      if (ambiguous) result.conflicts++;
      else result.unmatchedCustomers++;
      result.diagnostics.push({ row, reason: ambiguous ? "ambiguousCustomer" : "unmatchedCustomer" });
      return;
    }
    const customerId = customer.id;
    // Match subscription webhooks: lock contracts in ID order before the method.
    const linking = options.linkContracts && (mapping.contract !== null || options.linkUnlinkedContracts);
    const matches = linking ? await lockContracts(tx, orgId, customerId, mapping.contract) : [];
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`payment-method:${orgId}:${stripePaymentMethodId}`}, 0))`);
    const [existing] = await tx.select().from(methods).where(and(
      eq(methods.orgId, orgId), eq(methods.stripePaymentMethodId, stripePaymentMethodId),
    )).for("update");
    if (existing?.revokedAt) {
      result.skippedRevoked++;
      result.diagnostics.push({ row, reason: "skippedRevoked" });
      return;
    }
    if (existing && (existing.customerId !== customerId || existing.stripeCustomerId !== stripeCustomerId)) {
      result.conflicts++;
      result.diagnostics.push({ row, reason: "conflict" });
      return;
    }
    if (existing) {
      result.unchanged++;
    } else {
      const id = randomUUIDv7();
      await tx.insert(methods).values({
        orgId, id, customerId, stripeCustomerId, stripePaymentMethodId, ...mapping.summary, createdAt: asOf, updatedAt: asOf,
      });
      result.inserted++;
      await tx.insert(outbox).values({
        orgId, id: randomUUIDv7(), topic: "customer_payment_methods/create",
        payload: { id, admin_graphql_api_id: gid("CustomerPaymentMethod", id),
          customer_id: Number(customer.legacyId), admin_graphql_api_customer_id: gid("Customer", customer.legacyId) },
      });
    }
    if (!linking) return;
    if (mapping.contract !== null && !matches.length) {
      result.contractConflicts++;
      result.diagnostics.push({ row, reason: "contractConflict" });
    }
    for (const c of matches) {
      const inactive = c.status !== "active" && c.status !== "paused";
      const alreadyLinked = c.method === stripePaymentMethodId && c.payer === stripeCustomerId;
      // A newer Stripe observation can explicitly clear the card.
      if (inactive || previewLinks?.has(c.id) || c.customerId !== customerId ||
          (!alreadyLinked && c.syncedAt && c.syncedAt > asOf) ||
          (c.method !== null && c.method !== stripePaymentMethodId) ||
          (c.payer !== null && c.payer !== stripeCustomerId)) {
        result.contractConflicts++;
        result.diagnostics.push({ row, reason: "contractConflict",
          detail: inactive ? "inactiveContract" : undefined });
        continue;
      }
      if (alreadyLinked) continue;
      // Like syncCard, leave lifecycle event ordering and the contract version alone.
      await tx.update(contracts).set({
        stripeCustomerId, stripePaymentMethodId, stripePaymentMethodSyncedAt: asOf,
        providerCustomerId: stripeCustomerId, providerPaymentMethodId: stripePaymentMethodId, providerPaymentMethodSyncedAt: asOf,
      }).where(and(eq(contracts.orgId, orgId), eq(contracts.id, c.id), eq(contracts.customerId, customerId)));
      previewLinks?.add(c.id);
      result.contractsLinked++;
    }
  }

  const preview = new Error("Roll back preview");
  await withOrg(orgId, async () => {
    for (const mapping of mappings) {
      try {
        await withTx(db, async tx => {
          await applyRow(importTx(tx, options.emitEvents), mapping);
          if (previewLinks) throw preview;
        });
      } catch (error) {
        if (error !== preview) throw error;
      }
    }
  });
  return result;
}

type RecoveryCustomer = { customerId: string; email: string; firstName: string | null; contractIds: string[] };

export function findCustomersNeedingPaymentMethodUpdate(db: Db, orgId: string) {
  return withOrg(orgId, async () => {
    const rows = await db.select({
      customerId: customers.id, email: customers.email, firstName: customers.firstName, contractId: contracts.id,
    }).from(contracts).innerJoin(customers, and(eq(customers.orgId, contracts.orgId), eq(customers.id, contracts.customerId)))
      .leftJoin(methods, and(eq(methods.orgId, contracts.orgId), eq(methods.customerId, contracts.customerId),
        eq(methods.stripePaymentMethodId, contracts.stripePaymentMethodId), isNull(methods.revokedAt)))
      .where(and(eq(contracts.orgId, orgId), eq(contracts.billingEngine, "stripe_billing"), inArray(contracts.status, ["active", "paused"]), isNull(methods.id)))
      .orderBy(customers.id, contracts.id);
    const grouped = new Map<string, RecoveryCustomer>();
    for (const { contractId, ...customer } of rows) {
      const record = grouped.get(customer.customerId) ?? { ...customer, contractIds: [] };
      record.contractIds.push(contractId);
      grouped.set(customer.customerId, record);
    }
    return [...grouped.values()];
  });
}

export function validatePortalUrl(value: string) {
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || /%(?![a-f0-9]{2})/i.test(value) || /[\s\\\p{Cc}]/u.test(value) || !URL.canParse(value))
    throw new PaymentTokenInputError("Expected an HTTPS portal URL without credentials");
  const url = new URL(value);
  if (url.username || url.password || !url.hostname) throw new PaymentTokenInputError("Invalid portal URL");
  return url.href;
}

export function buildUpdatePaymentMethodEmail(input: {
  shopName: string; customerEmail: string; customerName?: string | null; portalUrl: string; contractCount: number;
}) {
  const { shopName, customerEmail, customerName, contractCount } = input;
  const url = validatePortalUrl(input.portalUrl);
  if (!Number.isSafeInteger(contractCount) || contractCount < 1 || /[\r\n]/.test(shopName) || !singleEmail(customerEmail))
    throw new PaymentTokenInputError("Invalid recovery email details");
  const greeting = customerName?.trim() ? `Hi ${customerName.trim()},` : "Hello,";
  const message = `Please update your payment method to keep your ${contractCount === 1 ? "subscription" : contractCount + " subscriptions"} with ${shopName} active.`;
  const action = "Update Payment Method";
  return {
    to: customerEmail, subject: `${shopName}: Update your payment method`,
    html: html`<p>${greeting}</p><p>${message}</p><p><a href="${url}">${action}</a></p>`.value,
    text: `${greeting}\n\n${message}\n\n${action}: ${url}`,
  };
}
