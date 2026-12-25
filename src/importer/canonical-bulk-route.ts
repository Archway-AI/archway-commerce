// Server-side bulk `archway.migration.v1` canonical NDJSON importer route:
//   POST /admin/v1/orgs/:orgId/import/canonical-ndjson
//
// Executes up to 1,000 validated customer and historical order records in ONE PostgreSQL transaction using
// set-based prefetches, a single atomic counter reservation, and chunked multi-row inserts/updates while
// preserving 100% of Archway Commerce's governance, tenant RLS, PII redaction, money invariants, and
// silent import guarantees (`liveEvents: false`, zero outbox/email/webhook emissions).
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { ONE_GROUP } from "../cart/delivery-groups.ts";
import { isReferenceType, normalizeValue } from "../content/values.ts";
import { MAX_ADDRESSES, validateAddress } from "../customer/addresses.ts";
import { HoldersBusy, lockHolders, lockWaitFailed } from "../customer/holders.ts";
import { emailHash } from "../customer/privacy.ts";
import { canImportSmsConsent } from "../customer/sms-consent.ts";
import { withTx, type Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  carts, checkouts, customerAddresses, customerConsents, customers, discountCodes,
  fulfillmentLines, fulfillments, locations, metafields, orderDiscounts, orderLines,
  orderShippingLines, orders, paymentTransactions, redactedEmails, refundLines, refunds,
  shops, variants,
} from "../db/schema.ts";
import { lockOrderNumberInTx } from "../db/shop-counters.ts";
import type { ActionName } from "../governance/actions.ts";
import { requirePersonalDataCredential } from "../governance/actor-pii.ts";
import { credentialOf } from "../governance/auth.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { actorFor } from "../governance/http.ts";
import { recordDenied } from "../governance/ledger.ts";
import { GovernanceError } from "../governance/port.ts";
import type { GovRuntime } from "../governance/run.ts";
import { requireStaffScopes } from "../governance/staff-scopes.ts";
import { assertShopNotHeldByBase } from "../governance/standalone.ts";
import { respondError, unauthorizedBody } from "../http/errors.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import { allocateByWeight } from "../money/allocate.ts";
import { positiveMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import { mailingAddress } from "../orders/address.ts";
import {
  canonicalCustomerToDraft, canonicalOrderToDraft, parseCanonicalNdjsonLine,
  parseCanonicalRecordValue, parseEpochMs, redactCanonicalErrorPii,
  type CanonicalCustomerRecord, type CanonicalImportError, type CanonicalImportSummary,
  type CanonicalOrderRecord, type CanonicalRecord,
} from "./canonical-ndjson.ts";
import { customerInput, orderImportInput, type CustomerPatch, type OrderImport } from "./input.ts";
import type { MetafieldDraft } from "./model.ts";
import { guestEmail, planImportedOrder } from "./writes.ts";

export const MAX_CANONICAL_BULK_RECORDS = 1000;
const MAX_BIND_PARAMS = 50_000;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const METAFIELD_KEY_PART = /^[A-Za-z0-9_-]{2,64}$/;
const NEEDS_PERSON = "This bulk import needs a person's approval, and a bulk import batch cannot wait for one: run it with an owner credential or update the org's governance policy.";

const ADDRESS_FIELDS = ["address1", "address2", "city", "company", "countryCode", "firstName", "lastName", "phoneNumber", "zip", "zoneCode"] as const;
type AddressFields = Record<(typeof ADDRESS_FIELDS)[number], string | null>;

type ParsedInputItem = { line: number; record: CanonicalRecord };

type BulkImportResult = CanonicalImportSummary & { dryRun: boolean };

const blank = (v: string | null | undefined): string | null => (v == null || v.trim() === "" ? null : v.trim());
const sameStr = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? null) === (b ?? null);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDryRunParam(raw: string | undefined): boolean {
  if (raw === undefined || raw === "" || raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  throw new WriteError(400, "dryRun query parameter must be 1, 0, true, or false");
}

function parseDefaultCurrencyParam(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const code = raw.trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(code)) throw new WriteError(400, "defaultCurrency must be a 3-letter ISO currency code");
  return code;
}

function parseRequestPayload(
  rawText: string,
  contentTypeHeader: string,
): { items: ParsedInputItem[]; errors: CanonicalImportError[]; rejected: number } {
  const mediaType = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  const items: ParsedInputItem[] = [];
  const errors: CanonicalImportError[] = [];
  let rejected = 0;

  if (mediaType === "application/json") {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText || "{}");
    } catch {
      throw new WriteError(400, "body must be valid JSON");
    }
    if (!isPlainObject(parsedBody) || !Array.isArray(parsedBody.records)) {
      throw new WriteError(400, "JSON body must be an object with a records array");
    }
    if (parsedBody.records.length > MAX_CANONICAL_BULK_RECORDS) {
      throw new WriteError(400, `batch exceeds the maximum of ${MAX_CANONICAL_BULK_RECORDS} records per request`);
    }
    for (let i = 0; i < parsedBody.records.length; i++) {
      const entry = parsedBody.records[i];
      const line = i + 1;
      const result = typeof entry === "string"
        ? parseCanonicalNdjsonLine(entry, line)
        : parseCanonicalRecordValue(entry, line);
      if (result.ok) items.push({ line, record: result.record });
      else {
        rejected++;
        errors.push({ ...result.error, message: redactCanonicalErrorPii(result.error.message) });
      }
    }
    return { items, errors, rejected };
  }

  if (
    mediaType !== ""
    && mediaType !== "application/x-ndjson"
    && mediaType !== "application/ndjson"
    && mediaType !== "text/plain"
  ) {
    throw new WriteError(400, "Content-Type must be application/x-ndjson, text/plain, or application/json");
  }

  const rawLines = rawText.split(/\r?\n/);
  let recordCount = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    if (!rawLine.trim()) continue;
    recordCount++;
    if (recordCount > MAX_CANONICAL_BULK_RECORDS) {
      throw new WriteError(400, `batch exceeds the maximum of ${MAX_CANONICAL_BULK_RECORDS} records per request`);
    }
    const line = i + 1;
    const result = parseCanonicalNdjsonLine(rawLine, line);
    if (result.ok) items.push({ line, record: result.record });
    else {
      rejected++;
      errors.push({ ...result.error, message: redactCanonicalErrorPii(result.error.message) });
    }
  }
  return { items, errors, rejected };
}

function addressFieldsFromDraft(a: NonNullable<CustomerPatch["addresses"]>[number]): AddressFields {
  return {
    address1: blank(a.address1),
    address2: blank(a.address2),
    city: blank(a.city),
    company: blank(a.company),
    countryCode: blank(a.countryCode),
    firstName: blank(a.firstName),
    lastName: blank(a.lastName),
    phoneNumber: blank(a.phone),
    zip: blank(a.zip),
    zoneCode: blank(a.provinceCode),
  };
}

function addressFieldsFromRow(row: typeof customerAddresses.$inferSelect): AddressFields {
  return {
    address1: row.address1,
    address2: row.address2,
    city: row.city,
    company: row.company,
    countryCode: row.countryCode,
    firstName: row.firstName,
    lastName: row.lastName,
    phoneNumber: row.phone,
    zip: row.zip,
    zoneCode: row.zoneCode,
  };
}

function addressFingerprint(a: AddressFields): string {
  return JSON.stringify(ADDRESS_FIELDS.map((f) => a[f] ?? null));
}

function sameSortedTags(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
  return true;
}

function incomingTimestampDate(record: CanonicalRecord): Date | null {
  const ms = parseEpochMs(record.source_updated_at) ?? parseEpochMs(record.source_created_at);
  return ms !== null ? new Date(ms) : null;
}

function maxMs(dates: readonly (Date | null | undefined)[]): number | null {
  let max: number | null = null;
  for (const d of dates) {
    if (!d) continue;
    const ms = d.getTime();
    if (Number.isFinite(ms) && (max === null || ms > max)) max = ms;
  }
  return max;
}

async function batchInsert<T>(rows: readonly T[], columnsPerRow: number, insertChunk: (chunk: T[]) => Promise<unknown>): Promise<void> {
  if (!rows.length) return;
  const chunkSize = Math.max(1, Math.floor(MAX_BIND_PARAMS / columnsPerRow));
  for (let i = 0; i < rows.length; i += chunkSize) {
    await insertChunk(rows.slice(i, i + chunkSize) as T[]);
  }
}

type ValidatedCustomerItem = {
  line: number;
  ref: string;
  record: CanonicalCustomerRecord;
  patch: CustomerPatch;
  validatedAddresses: AddressFields[];
  metafields: MetafieldDraft[];
  incomingDate: Date | null;
  createdDate: Date | null;
};

type ValidatedOrderItem = {
  line: number;
  ref: string;
  record: CanonicalOrderRecord;
  orderInput: OrderImport;
  metafields: MetafieldDraft[];
  incomingDate: Date | null;
};

type WorkingCustomer = {
  id: string;
  isNew: boolean;
  dirty: boolean;
  redacted: boolean;
  email: string;
  shopifyId: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  locale: string | null;
  tags: string[];
  note: string | null;
  taxExempt: boolean;
  taxExemptions: string[];
  acceptsMarketing: boolean;
  marketingConsentSource: string | null;
  marketingConsentAt: Date | null;
  smsMarketingState: "not_subscribed" | "pending" | "subscribed" | "unsubscribed";
  smsOptInLevel: string | null;
  smsConsentSource: string | null;
  smsConsentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  addressKeys: Set<string>;
  addressCount: number;
  hasDefaultAddress: boolean;
};

type PlannedAddressInsert = {
  customerId: string;
  fields: AddressFields;
  isDefault: boolean;
  createdAt: Date;
};

type PlannedConsentInsert = {
  customerId: string;
  channel: "email" | "sms";
  state: "subscribed" | "unsubscribed" | "pending";
  source: "import";
  optInLevel: string | null;
  consentedAt: Date;
};

type PlannedMetafieldUpsert = {
  ownerType: "CUSTOMER" | "ORDER";
  ownerId: string;
  namespace: string;
  key: string;
  type: string;
  value: string;
  updatedAt: Date;
};

type PlannedOrderCreate = {
  line: number;
  ref: string;
  orderId: string;
  cartId: string;
  checkoutId: string;
  customerId: string;
  orderInput: OrderImport;
  plan: ReturnType<typeof planImportedOrder>;
  wantedNumber: number | null;
  assignedNumber: number;
  updatedAt: Date;
  metafields: MetafieldDraft[];
};

function normalizeNonRefMetafields(list: readonly MetafieldDraft[]): Array<{ namespace: string; key: string; type: string; value: string }> {
  const out: Array<{ namespace: string; key: string; type: string; value: string }> = [];
  for (const m of list) {
    if (!METAFIELD_KEY_PART.test(m.namespace) || !METAFIELD_KEY_PART.test(m.key)) continue;
    if (isReferenceType(m.type)) continue;
    try {
      const value = normalizeValue(m.type, m.value, "metafield");
      out.push({ namespace: m.namespace, key: m.key, type: m.type, value });
    } catch {
      // Skip unparseable optional metafields rather than aborting core customer/order history.
    }
  }
  return out;
}

function buildOrderShippingLineRows(
  orgId: string,
  orderId: string,
  o: OrderImport,
  shippingMinor: bigint,
  shippingTaxMinor: bigint | null,
): Array<typeof orderShippingLines.$inferInsert> {
  const tax = positiveMinor(shippingTaxMinor ?? 0n);
  const lines = o.shippingLines ?? [];
  if (lines.length === 1) {
    return [{
      orgId,
      id: randomUUIDv7(),
      orderId,
      groupKey: ONE_GROUP,
      title: blank(lines[0]!.title) ?? blank(o.shippingTitle) ?? "Shipping",
      rateId: null,
      kind: "shipping",
      priceMinor: shippingMinor,
      taxMinor: tax,
      currency: o.currency,
      locationId: null,
      profileId: null,
      createdAt: o.processedAt,
    }];
  }
  if (lines.length > 1) {
    const listed = lines.map((s) => positiveMinor(s.discountedPriceMinor ?? s.priceMinor));
    const weights = listed.some((w) => w > 0n) ? listed : listed.map(() => 1n);
    const prices = allocateByWeight(shippingMinor, weights);
    const taxes = allocateByWeight(tax, weights);
    return lines.map((s, idx) => ({
      orgId,
      id: randomUUIDv7(),
      orderId,
      groupKey: idx === 0 ? ONE_GROUP : `shipping:${idx}`,
      title: blank(s.title) ?? "Shipping",
      rateId: null,
      kind: "shipping",
      priceMinor: prices[idx]!,
      taxMinor: taxes[idx]!,
      currency: o.currency,
      locationId: null,
      profileId: null,
      createdAt: o.processedAt,
    }));
  }
  const fallbackTitle = blank(o.shippingTitle) ?? (shippingMinor > 0n ? "Shipping" : null);
  if (!fallbackTitle) return [];
  return [{
    orgId,
    id: randomUUIDv7(),
    orderId,
    groupKey: ONE_GROUP,
    title: fallbackTitle,
    rateId: null,
    kind: "shipping",
    priceMinor: shippingMinor,
    taxMinor: tax,
    currency: o.currency,
    locationId: null,
    profileId: null,
    createdAt: o.processedAt,
  }];
}

async function executeCanonicalBulkTx(
  tx: Tx,
  orgId: string,
  items: readonly ParsedInputItem[],
  initialErrors: readonly CanonicalImportError[],
  initialRejected: number,
  options: { dryRun: boolean; defaultCurrency?: string; now: Date },
): Promise<BulkImportResult> {
  if (options.dryRun) {
    await tx.execute(sql`set local transaction read only`);
  }

  const summary: BulkImportResult = {
    dryRun: options.dryRun,
    accepted: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skippedStale: 0,
    skippedDeleted: 0,
    rejected: initialRejected,
    errors: [...initialErrors],
  };

  // Resolve shop currency once only when at least one non-deleted order omits currency and no defaultCurrency was provided.
  let effectiveCurrency = options.defaultCurrency;
  const needsShopCurrency = !effectiveCurrency && items.some(
    (it) => it.record.entity_type === "order" && !it.record.is_deleted && !it.record.currency?.trim(),
  );
  if (needsShopCurrency) {
    const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
    if (shop?.currency) effectiveCurrency = shop.currency.toUpperCase();
  }

  // Stage 1: Validate every record individually against Commerce's exact draft + input contracts.
  const validCustomers: ValidatedCustomerItem[] = [];
  const validOrders: ValidatedOrderItem[] = [];

  for (const { line, record } of items) {
    if (record.is_deleted) {
      summary.accepted++;
      summary.skippedDeleted++;
      continue;
    }

    if (record.entity_type === "customer") {
      try {
        const draft = canonicalCustomerToDraft(record);
        const body: Record<string, unknown> = {
          email: draft.email,
          firstName: draft.firstName,
          lastName: draft.lastName,
          phone: draft.phone,
          ...(draft.sourceId ? { shopifyId: draft.sourceId } : {}),
          ...(draft.addresses.length > 0 ? { addresses: draft.addresses } : {}),
          source: "import",
          liveEvents: false,
          ...(draft.tags !== undefined ? { tags: draft.tags } : {}),
          ...(draft.note !== undefined ? { note: draft.note } : {}),
          ...(draft.taxExempt !== undefined ? { taxExempt: draft.taxExempt } : {}),
          ...(draft.consent ? { emailMarketingConsent: draft.consent } : {}),
          ...(draft.smsConsent ? { smsMarketingConsent: draft.smsConsent } : {}),
        };
        const patch = customerInput(body);
        const validatedAddresses: AddressFields[] = [];
        const addrSeen = new Set<string>();
        for (const a of patch.addresses ?? []) {
          const fields = addressFieldsFromDraft(a);
          const addrErrors = validateAddress(fields);
          if (addrErrors.length > 0) {
            throw new WriteError(400, `addresses: ${addrErrors.map((e) => e.message).join("; ")}`);
          }
          const fp = addressFingerprint(fields);
          if (!addrSeen.has(fp)) {
            addrSeen.add(fp);
            validatedAddresses.push(fields);
          }
        }
        const createdMs = parseEpochMs(record.source_created_at);
        validCustomers.push({
          line,
          ref: draft.ref,
          record,
          patch,
          validatedAddresses,
          metafields: draft.metafields ?? [],
          incomingDate: incomingTimestampDate(record),
          createdDate: createdMs !== null ? new Date(createdMs) : null,
        });
        summary.accepted++;
      } catch (error) {
        summary.rejected++;
        summary.errors.push({
          line,
          kind: "customer",
          ref: `${record.source_system}:${record.external_id}`,
          message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
        });
      }
    } else {
      try {
        const draft = canonicalOrderToDraft(record, effectiveCurrency);
        const parsedOrder = orderImportInput({ ...draft.body, liveEvents: false });
        validOrders.push({
          line,
          ref: draft.ref,
          record,
          orderInput: parsedOrder,
          metafields: draft.metafields ?? [],
          incomingDate: incomingTimestampDate(record),
        });
        summary.accepted++;
      } catch (error) {
        summary.rejected++;
        summary.errors.push({
          line,
          kind: "order",
          ref: `${record.source_system}:${record.external_id}`,
          message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }

  if (validCustomers.length === 0 && validOrders.length === 0) {
    return summary;
  }

  // Stage 2: Set-based prefetches (redacted emails, customers, customer addresses, existing orders).
  const allEmails = new Set<string>();
  const allShopifyCustomerIds = new Set<string>();
  for (const c of validCustomers) {
    if (c.patch.email) allEmails.add(c.patch.email);
    if (c.patch.shopifyId) allShopifyCustomerIds.add(c.patch.shopifyId);
  }
  for (const o of validOrders) {
    allEmails.add(o.orderInput.email ?? guestEmail(o.orderInput.sourceIdentifier));
  }

  const emailList = [...allEmails];
  const emailHashToEmail = new Map<string, string>();
  for (const e of emailList) emailHashToEmail.set(emailHash(e), e);
  const redactedSet = new Set<string>();
  if (emailHashToEmail.size > 0) {
    const hashes = [...emailHashToEmail.keys()];
    const redRows = await tx
      .select({ h: redactedEmails.emailSha256 })
      .from(redactedEmails)
      .where(and(eq(redactedEmails.orgId, orgId), inArray(redactedEmails.emailSha256, hashes)));
    for (const r of redRows) {
      const e = emailHashToEmail.get(r.h);
      if (e) redactedSet.add(e);
    }
  }

  // Lock order: customer holder locks BEFORE cm__shop_counters (src/customer/holders.ts).
  if (!options.dryRun && emailList.length > 0) {
    await lockHolders(tx, orgId, { emails: emailList });
  }

  const shopifyIdList = [...allShopifyCustomerIds];
  const customerPredicates = [
    ...(emailList.length > 0 ? [inArray(customers.email, emailList)] : []),
    ...(shopifyIdList.length > 0 ? [inArray(customers.shopifyId, shopifyIdList)] : []),
  ];
  let existingCustomerRows: Array<typeof customers.$inferSelect> = [];
  if (customerPredicates.length > 0) {
    const baseQuery = tx
      .select()
      .from(customers)
      .where(and(eq(customers.orgId, orgId), customerPredicates.length === 1 ? customerPredicates[0]! : or(...customerPredicates)))
      .orderBy(asc(customers.id));
    existingCustomerRows = options.dryRun
      ? await baseQuery
      : await baseQuery.for("update").catch((error: unknown) => {
        if (lockWaitFailed(error)) throw new HoldersBusy();
        throw error;
      });
  }

  const existingCustomerIdsWithAddressesToCheck = validCustomers.length > 0
    ? existingCustomerRows.filter((c) => c.redactedAt === null).map((c) => c.id)
    : [];
  const existingAddressesByCustomer = new Map<string, Array<typeof customerAddresses.$inferSelect>>();
  if (existingCustomerIdsWithAddressesToCheck.length > 0) {
    const addrRows = await tx
      .select()
      .from(customerAddresses)
      .where(and(eq(customerAddresses.orgId, orgId), inArray(customerAddresses.customerId, existingCustomerIdsWithAddressesToCheck)));
    for (const row of addrRows) {
      const list = existingAddressesByCustomer.get(row.customerId);
      if (list) list.push(row);
      else existingAddressesByCustomer.set(row.customerId, [row]);
    }
  }

  const byId = new Map<string, WorkingCustomer>();
  const byEmail = new Map<string, WorkingCustomer>();
  const byShopifyId = new Map<string, WorkingCustomer>();

  for (const row of existingCustomerRows) {
    const addrs = existingAddressesByCustomer.get(row.id) ?? [];
    const wc: WorkingCustomer = {
      id: row.id,
      isNew: false,
      dirty: false,
      redacted: row.redactedAt !== null,
      email: row.email,
      shopifyId: row.shopifyId,
      firstName: row.firstName,
      lastName: row.lastName,
      phone: row.phone,
      locale: row.locale,
      tags: [...row.tags],
      note: row.note,
      taxExempt: row.taxExempt,
      taxExemptions: [...row.taxExemptions],
      acceptsMarketing: row.acceptsMarketing,
      marketingConsentSource: row.marketingConsentSource,
      marketingConsentAt: row.marketingConsentAt,
      smsMarketingState: row.smsMarketingState,
      smsOptInLevel: row.smsOptInLevel,
      smsConsentSource: row.smsConsentSource,
      smsConsentAt: row.smsConsentAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      addressKeys: new Set(addrs.map((a) => addressFingerprint(addressFieldsFromRow(a)))),
      addressCount: addrs.length,
      hasDefaultAddress: addrs.some((a) => a.isDefault),
    };
    byId.set(wc.id, wc);
    byEmail.set(wc.email, wc);
    if (wc.shopifyId) byShopifyId.set(wc.shopifyId, wc);
  }

  // Stage 3: Plan set-based customer creates, updates, addresses, consents, and metafields.
  const newCustomers: WorkingCustomer[] = [];
  const plannedAddresses: PlannedAddressInsert[] = [];
  const plannedConsents: PlannedConsentInsert[] = [];
  const plannedMetafields = new Map<string, PlannedMetafieldUpsert>();

  const queueMetafields = (ownerType: "CUSTOMER" | "ORDER", ownerId: string, list: readonly MetafieldDraft[], updatedAt: Date) => {
    for (const m of normalizeNonRefMetafields(list)) {
      plannedMetafields.set(`${ownerType}:${ownerId}:${m.namespace}:${m.key}`, {
        ownerType,
        ownerId,
        namespace: m.namespace,
        key: m.key,
        type: m.type,
        value: m.value,
        updatedAt,
      });
    }
  };

  for (const item of validCustomers) {
    const email = item.patch.email!;
    const shopifyId = item.patch.shopifyId ?? null;
    const incomingDate = item.incomingDate;
    const incomingMs = incomingDate?.getTime() ?? null;

    if (redactedSet.has(email)) {
      summary.skippedDeleted++;
      continue;
    }

    const matchByShopify = shopifyId ? byShopifyId.get(shopifyId) : undefined;
    const matchByEmail = byEmail.get(email);

    if (matchByEmail?.redacted || matchByShopify?.redacted) {
      summary.skippedDeleted++;
      continue;
    }

    // Refuse conflicting merge where shopifyId belongs to one customer and email belongs to a different customer.
    if (matchByShopify && matchByEmail && matchByShopify.id !== matchByEmail.id) {
      summary.rejected++;
      summary.accepted--;
      summary.errors.push({
        line: item.line,
        kind: "customer",
        ref: item.ref,
        message: "customer email and shopify external_id match two different existing customers",
      });
      continue;
    }

    const target = matchByShopify ?? matchByEmail;
    if (!target) {
      const id = randomUUIDv7();
      const effectiveUpdatedAt = incomingDate ?? options.now;
      const effectiveCreatedAt = item.createdDate ?? effectiveUpdatedAt;
      const wc: WorkingCustomer = {
        id,
        isNew: true,
        dirty: true,
        redacted: false,
        email,
        shopifyId,
        firstName: blank(item.patch.firstName),
        lastName: blank(item.patch.lastName),
        phone: blank(item.patch.phone),
        locale: blank(item.patch.locale),
        tags: item.patch.tags ?? [],
        note: blank(item.patch.note),
        taxExempt: item.patch.taxExempt ?? false,
        taxExemptions: item.patch.taxExemptions ?? [],
        acceptsMarketing: false,
        marketingConsentSource: null,
        marketingConsentAt: null,
        smsMarketingState: "not_subscribed",
        smsOptInLevel: null,
        smsConsentSource: null,
        smsConsentAt: null,
        createdAt: effectiveCreatedAt,
        updatedAt: effectiveUpdatedAt,
        addressKeys: new Set(),
        addressCount: 0,
        hasDefaultAddress: false,
      };

      const emailConsent = item.patch.emailMarketingConsent;
      if (emailConsent && (emailConsent.marketingState === "SUBSCRIBED" || emailConsent.marketingState === "UNSUBSCRIBED")) {
        const state = emailConsent.marketingState === "SUBSCRIBED" ? "subscribed" : "unsubscribed";
        const at = emailConsent.consentUpdatedAt ?? effectiveUpdatedAt;
        wc.acceptsMarketing = state === "subscribed";
        wc.marketingConsentSource = "import";
        wc.marketingConsentAt = at;
        plannedConsents.push({ customerId: id, channel: "email", state, source: "import", optInLevel: null, consentedAt: at });
      }

      const smsConsent = item.patch.smsMarketingConsent;
      if (smsConsent) {
        const state = smsConsent.state.toLowerCase() as "subscribed" | "unsubscribed" | "pending";
        const at = smsConsent.consentUpdatedAt ?? effectiveUpdatedAt;
        wc.smsMarketingState = state;
        wc.smsOptInLevel = smsConsent.optInLevel;
        wc.smsConsentSource = "import";
        wc.smsConsentAt = at;
        plannedConsents.push({ customerId: id, channel: "sms", state, source: "import", optInLevel: smsConsent.optInLevel, consentedAt: at });
      }

      if (item.validatedAddresses.length > MAX_ADDRESSES) {
        summary.rejected++;
        summary.accepted--;
        summary.errors.push({
          line: item.line,
          kind: "customer",
          ref: item.ref,
          message: `addresses: You can save at most ${MAX_ADDRESSES} addresses`,
        });
        continue;
      }

      for (const fields of item.validatedAddresses) {
        const fp = addressFingerprint(fields);
        if (wc.addressKeys.has(fp)) continue;
        wc.addressKeys.add(fp);
        const isDefault = !wc.hasDefaultAddress;
        if (isDefault) wc.hasDefaultAddress = true;
        wc.addressCount++;
        plannedAddresses.push({ customerId: id, fields, isDefault, createdAt: effectiveUpdatedAt });
      }

      if (item.metafields.length > 0) {
        queueMetafields("CUSTOMER", id, item.metafields, effectiveUpdatedAt);
      }

      byId.set(id, wc);
      byEmail.set(email, wc);
      if (shopifyId) byShopifyId.set(shopifyId, wc);
      newCustomers.push(wc);
      summary.created++;
      continue;
    }

    // Existing (or earlier-in-batch) customer: enforce monotonic watermark (`existing updated_at >= incoming` -> skippedStale).
    const existingWatermarkMs = maxMs([target.updatedAt, target.marketingConsentAt, target.smsConsentAt]);
    if (incomingMs !== null && existingWatermarkMs !== null && existingWatermarkMs >= incomingMs) {
      summary.skippedStale++;
      continue;
    }

    // Compute what actually changes on this customer.
    let changed = false;
    const effectiveAt = incomingDate ?? options.now;

    if (item.patch.email !== undefined && item.patch.email !== target.email) {
      byEmail.delete(target.email);
      target.email = item.patch.email;
      byEmail.set(target.email, target);
      changed = true;
    }
    if (item.patch.shopifyId !== undefined && item.patch.shopifyId !== target.shopifyId) {
      if (target.shopifyId) byShopifyId.delete(target.shopifyId);
      target.shopifyId = item.patch.shopifyId;
      if (target.shopifyId) byShopifyId.set(target.shopifyId, target);
      changed = true;
    }
    if (item.patch.firstName !== undefined && !sameStr(blank(item.patch.firstName), target.firstName)) {
      target.firstName = blank(item.patch.firstName);
      changed = true;
    }
    if (item.patch.lastName !== undefined && !sameStr(blank(item.patch.lastName), target.lastName)) {
      target.lastName = blank(item.patch.lastName);
      changed = true;
    }
    const phoneChanged = item.patch.phone !== undefined && !sameStr(blank(item.patch.phone), target.phone);
    if (phoneChanged) {
      target.phone = blank(item.patch.phone);
      changed = true;
    }
    if (item.patch.locale !== undefined && !sameStr(blank(item.patch.locale), target.locale)) {
      target.locale = blank(item.patch.locale);
      changed = true;
    }
    if (item.patch.tags !== undefined && !sameSortedTags(item.patch.tags, target.tags)) {
      target.tags = item.patch.tags;
      changed = true;
    }
    if (item.patch.note !== undefined && !sameStr(blank(item.patch.note), target.note)) {
      target.note = blank(item.patch.note);
      changed = true;
    }
    if (item.patch.taxExempt !== undefined && item.patch.taxExempt !== target.taxExempt) {
      target.taxExempt = item.patch.taxExempt;
      changed = true;
    }
    if (item.patch.taxExemptions !== undefined && item.patch.taxExemptions.join() !== target.taxExemptions.join()) {
      target.taxExemptions = item.patch.taxExemptions;
      changed = true;
    }

    // Email marketing consent (only when absent or incoming consent timestamp is strictly newer).
    const emailConsent = item.patch.emailMarketingConsent;
    if (emailConsent && (emailConsent.marketingState === "SUBSCRIBED" || emailConsent.marketingState === "UNSUBSCRIBED")) {
      const at = emailConsent.consentUpdatedAt ?? null;
      const canApply = !target.marketingConsentAt || (at !== null && at > target.marketingConsentAt);
      const subscribed = emailConsent.marketingState === "SUBSCRIBED";
      if (canApply && !(target.acceptsMarketing === subscribed && target.marketingConsentAt)) {
        const state = subscribed ? "subscribed" : "unsubscribed";
        const recordedAt = at ?? effectiveAt;
        target.acceptsMarketing = subscribed;
        target.marketingConsentSource = "import";
        target.marketingConsentAt = recordedAt;
        plannedConsents.push({ customerId: target.id, channel: "email", state, source: "import", optInLevel: null, consentedAt: recordedAt });
        changed = true;
      }
    }

    // SMS marketing consent (or ending SMS consent when phone changed without a new SMS decision).
    const smsConsent = item.patch.smsMarketingConsent;
    const hasSmsDecision = Boolean(smsConsent && canImportSmsConsent(smsConsent, target.smsConsentAt));
    if (phoneChanged && !hasSmsDecision && (target.smsMarketingState === "subscribed" || target.smsMarketingState === "pending")) {
      target.smsMarketingState = "unsubscribed";
      target.smsConsentSource = "import";
      target.smsConsentAt = effectiveAt;
      plannedConsents.push({
        customerId: target.id,
        channel: "sms",
        state: "unsubscribed",
        source: "import",
        optInLevel: target.smsOptInLevel,
        consentedAt: effectiveAt,
      });
      changed = true;
    } else if (hasSmsDecision && smsConsent) {
      const nextState = smsConsent.state.toLowerCase() as "subscribed" | "unsubscribed" | "pending";
      const at = smsConsent.consentUpdatedAt ?? effectiveAt;
      if (!(target.smsConsentAt && target.smsMarketingState === nextState && target.smsOptInLevel === smsConsent.optInLevel)) {
        target.smsMarketingState = nextState;
        target.smsOptInLevel = smsConsent.optInLevel;
        target.smsConsentSource = "import";
        target.smsConsentAt = at;
        plannedConsents.push({
          customerId: target.id,
          channel: "sms",
          state: nextState,
          source: "import",
          optInLevel: smsConsent.optInLevel,
          consentedAt: at,
        });
        changed = true;
      }
    }

    // New addresses for existing customer (deduplicated against existing addresses, bounded by MAX_ADDRESSES).
    const freshAddresses = item.validatedAddresses.filter((f) => !target.addressKeys.has(addressFingerprint(f)));
    if (freshAddresses.length > 0) {
      if (target.addressCount + freshAddresses.length > MAX_ADDRESSES) {
        summary.rejected++;
        summary.accepted--;
        summary.errors.push({
          line: item.line,
          kind: "customer",
          ref: item.ref,
          message: `addresses: You can save at most ${MAX_ADDRESSES} addresses`,
        });
        continue;
      }
      for (const fields of freshAddresses) {
        target.addressKeys.add(addressFingerprint(fields));
        const isDefault = !target.hasDefaultAddress;
        if (isDefault) target.hasDefaultAddress = true;
        target.addressCount++;
        plannedAddresses.push({ customerId: target.id, fields, isDefault, createdAt: effectiveAt });
      }
      changed = true;
    }

    const normalizedMf = normalizeNonRefMetafields(item.metafields);
    if (normalizedMf.length > 0 && incomingDate !== null) {
      queueMetafields("CUSTOMER", target.id, item.metafields, effectiveAt);
      changed = true;
    }

    if (changed) {
      if (incomingDate && incomingDate > target.updatedAt) target.updatedAt = incomingDate;
      else if (!incomingDate) target.updatedAt = options.now;
      target.dirty = true;
      summary.updated++;
    } else if (incomingMs === null) {
      // Timestamp-less replay with identical fields: count as skippedStale so exact replays always converge to 0 writes.
      summary.skippedStale++;
    } else {
      summary.unchanged++;
    }
  }

  // Stage 4: Prefetch existing orders by source_id (and stripe_checkout_session_id) in ONE query.
  const orderSourceIds = [...new Set(validOrders.map((o) => o.orderInput.sourceIdentifier))];
  const existingOrdersBySource = new Map<string, { id: string; number: number; updatedAt: Date; placedAt: Date }>();
  if (orderSourceIds.length > 0) {
    const sessionIds = orderSourceIds.map((sid) => `shopify:${sid}`);
    const existingOrderRows = await tx
      .select({
        id: orders.id,
        sourceId: orders.sourceId,
        stripeCheckoutSessionId: orders.stripeCheckoutSessionId,
        number: orders.number,
        updatedAt: orders.updatedAt,
        placedAt: orders.placedAt,
      })
      .from(orders)
      .where(and(
        eq(orders.orgId, orgId),
        or(
          and(eq(orders.source, "shopify"), inArray(orders.sourceId, orderSourceIds)),
          inArray(orders.stripeCheckoutSessionId, sessionIds),
        ),
      ));
    for (const row of existingOrderRows) {
      const key = row.sourceId ?? (row.stripeCheckoutSessionId?.startsWith("shopify:") ? row.stripeCheckoutSessionId.slice("shopify:".length) : null);
      if (key) existingOrdersBySource.set(key, { id: row.id, number: row.number, updatedAt: row.updatedAt, placedAt: row.placedAt });
    }
  }

  // Stage 5: Plan every new order using the shared pure `planImportedOrder` engine (preserving 100% of money invariants).
  const seenBatchOrderSourceIds = new Set<string>();
  const candidateOrders: PlannedOrderCreate[] = [];
  const allRefundStripeIds = new Set<string>();
  const allSkus = new Set<string>();
  const allDiscountCodes = new Set<string>();
  let anyOrderHasFulfillments = false;

  for (const item of validOrders) {
    const o = item.orderInput;
    const sourceId = o.sourceIdentifier;

    if (o.email && (redactedSet.has(o.email) || byEmail.get(o.email)?.redacted)) {
      summary.skippedDeleted++;
      continue;
    }

    const existingOrder = existingOrdersBySource.get(sourceId);
    if (existingOrder || seenBatchOrderSourceIds.has(sourceId)) {
      if (existingOrder && item.incomingDate) {
        const existingMs = maxMs([existingOrder.updatedAt, existingOrder.placedAt]);
        const normalizedMf = normalizeNonRefMetafields(item.metafields);
        if (normalizedMf.length > 0 && existingMs !== null && item.incomingDate.getTime() > existingMs) {
          queueMetafields("ORDER", existingOrder.id, item.metafields, item.incomingDate);
          summary.updated++;
          continue;
        }
      }
      summary.skippedStale++;
      continue;
    }

    const orderId = randomUUIDv7();
    let plan: ReturnType<typeof planImportedOrder>;
    try {
      plan = planImportedOrder(orgId, orderId, o);
    } catch (error) {
      summary.rejected++;
      summary.accepted--;
      summary.errors.push({
        line: item.line,
        kind: "order",
        ref: item.ref,
        message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
      });
      continue;
    }

    // Resolve or auto-create the customer row for this order (matching writes.ts).
    const orderEmail = o.email ?? guestEmail(sourceId);
    let customer = byEmail.get(orderEmail);
    if (!customer) {
      const addr = o.billingAddress ?? o.shippingAddress;
      const autoId = randomUUIDv7();
      customer = {
        id: autoId,
        isNew: true,
        dirty: true,
        redacted: false,
        email: orderEmail,
        shopifyId: null,
        firstName: blank(addr?.firstName),
        lastName: blank(addr?.lastName),
        phone: blank(o.phone),
        locale: null,
        tags: [],
        note: null,
        taxExempt: false,
        taxExemptions: [],
        acceptsMarketing: false,
        marketingConsentSource: null,
        marketingConsentAt: null,
        smsMarketingState: "not_subscribed",
        smsOptInLevel: null,
        smsConsentSource: null,
        smsConsentAt: null,
        createdAt: o.processedAt,
        updatedAt: o.processedAt,
        addressKeys: new Set(),
        addressCount: 0,
        hasDefaultAddress: false,
      };
      byId.set(autoId, customer);
      byEmail.set(orderEmail, customer);
      newCustomers.push(customer);
    }

    const wantedRaw = o.number ?? Number(/\d+/.exec(o.name ?? "")?.[0]);
    const wantedNumber = Number.isInteger(wantedRaw) && wantedRaw > 0 && wantedRaw <= 2_147_483_647 ? wantedRaw : null;

    if (plan.fulfillmentPlans.length > 0) anyOrderHasFulfillments = true;
    for (const p of plan.refundPlan) allRefundStripeIds.add(`shopify:refund:${p.r.sourceId}`);
    for (const l of o.lineItems) if (l.sku) allSkus.add(l.sku);
    if (plan.stored.discount > 0n || plan.stored.shippingDiscount > 0n) {
      const codes = o.discountCodes?.length ? o.discountCodes : ["IMPORTED"];
      for (const code of codes) allDiscountCodes.add(code.toUpperCase());
    }

    seenBatchOrderSourceIds.add(sourceId);
    candidateOrders.push({
      line: item.line,
      ref: item.ref,
      orderId,
      cartId: randomUUIDv7(),
      checkoutId: randomUUIDv7(),
      customerId: customer.id,
      orderInput: o,
      plan,
      wantedNumber,
      assignedNumber: 0,
      updatedAt: item.incomingDate ?? o.processedAt,
      metafields: item.metafields,
    });
  }

  // Prefetch default active location (when any order has fulfillments) and colliding refund IDs in 1 query each.
  let defaultLocationId: string | null = null;
  if (anyOrderHasFulfillments) {
    const [loc] = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(and(eq(locations.orgId, orgId), eq(locations.active, true)))
      .orderBy(sql`${locations.isDefault} desc`, asc(locations.id))
      .limit(1);
    defaultLocationId = loc?.id ?? null;
  }

  const takenRefundIds = new Set<string>();
  if (allRefundStripeIds.size > 0) {
    const existingRefunds = await tx
      .select({ stripeRefundId: refunds.stripeRefundId })
      .from(refunds)
      .where(and(eq(refunds.orgId, orgId), inArray(refunds.stripeRefundId, [...allRefundStripeIds])));
    for (const r of existingRefunds) if (r.stripeRefundId) takenRefundIds.add(r.stripeRefundId);
  }

  const ordersToCreate: PlannedOrderCreate[] = [];
  for (const cand of candidateOrders) {
    if (cand.plan.fulfillmentPlans.length > 0 && !defaultLocationId) {
      summary.rejected++;
      summary.accepted--;
      summary.errors.push({
        line: cand.line,
        kind: "order",
        ref: cand.ref,
        message: "The shop has no active location to attach fulfillments to",
      });
      continue;
    }
    const orderRefundIds = cand.plan.refundPlan.map((p) => `shopify:refund:${p.r.sourceId}`);
    const dupRefund = orderRefundIds.find((rid) => takenRefundIds.has(rid))
      ?? (new Set(orderRefundIds).size !== orderRefundIds.length ? orderRefundIds[0] : undefined);
    if (dupRefund) {
      summary.rejected++;
      summary.accepted--;
      summary.errors.push({
        line: cand.line,
        kind: "order",
        ref: cand.ref,
        message: `duplicate refund identifier ${dupRefund}`,
      });
      continue;
    }
    for (const rid of orderRefundIds) takenRefundIds.add(rid);
    if (cand.metafields.length > 0) {
      queueMetafields("ORDER", cand.orderId, cand.metafields, cand.updatedAt);
    }
    ordersToCreate.push(cand);
    summary.created++;
  }

  // Dry-run ends here: PG enforced READ ONLY transaction and we predicted exact counts with zero mutations.
  if (options.dryRun) {
    return summary;
  }

  // Stage 6: Prefetch SKU -> (variantId, productId) and discount codes in ONE query each.
  const variantBySku = new Map<string, { variantId: string; productId: string }>();
  if (allSkus.size > 0 && ordersToCreate.length > 0) {
    const skuRows = await tx
      .select({ sku: variants.sku, id: variants.id, productId: variants.productId })
      .from(variants)
      .where(and(eq(variants.orgId, orgId), inArray(variants.sku, [...allSkus])));
    for (const v of skuRows) {
      if (v.sku && !variantBySku.has(v.sku)) variantBySku.set(v.sku, { variantId: v.id, productId: v.productId });
    }
  }

  const discountCodeIdByUpper = new Map<string, string>();
  if (allDiscountCodes.size > 0 && ordersToCreate.length > 0) {
    const dcRows = await tx
      .select({ id: discountCodes.id, code: discountCodes.code })
      .from(discountCodes)
      .where(and(eq(discountCodes.orgId, orgId), inArray(discountCodes.code, [...allDiscountCodes])));
    for (const d of dcRows) {
      if (d.code) discountCodeIdByUpper.set(d.code.toUpperCase(), d.id);
    }
  }

  // Stage 7: Reserve order numbers AND the contiguous legacyId block in ONE atomic counter UPDATE.
  const metafieldUpsertList = [...plannedMetafields.values()];
  const legacyIdsNeeded = newCustomers.length + plannedAddresses.length + ordersToCreate.length + metafieldUpsertList.length;

  let firstLegacyIdNum = 0;
  if (ordersToCreate.length > 0 || legacyIdsNeeded > 0) {
    const lockedNext = await lockOrderNumberInTx(tx, orgId);
    if (lockedNext === null) throw new WriteError(404, "Shop not found");

    let minNextOrderNumber = lockedNext;
    if (ordersToCreate.length > 0) {
      const wantedList = [...new Set(ordersToCreate.map((o) => o.wantedNumber).filter((n): n is number => n !== null))];
      const takenNumbers = new Set<number>();
      if (wantedList.length > 0) {
        const takenRows = await tx
          .select({ number: orders.number })
          .from(orders)
          .where(and(eq(orders.orgId, orgId), inArray(orders.number, wantedList)));
        for (const row of takenRows) takenNumbers.add(row.number);
      }

      let seqCursor = lockedNext;
      let maxAssigned = lockedNext - 1;
      for (const orderPlan of ordersToCreate) {
        let assigned: number;
        if (orderPlan.wantedNumber !== null && !takenNumbers.has(orderPlan.wantedNumber)) {
          assigned = orderPlan.wantedNumber;
        } else {
          while (takenNumbers.has(seqCursor)) seqCursor++;
          assigned = seqCursor++;
        }
        takenNumbers.add(assigned);
        orderPlan.assignedNumber = assigned;
        if (assigned > maxAssigned) maxAssigned = assigned;
      }
      minNextOrderNumber = Math.max(lockedNext, maxAssigned + 1);
    }

    const reserved = await tx.execute<{ firstLegacyId: string }>(sql`
      update base.cm__shop_counters
      set next_order_number = greatest(next_order_number, ${minNextOrderNumber}::int),
          next_legacy_id = next_legacy_id + ${legacyIdsNeeded}::bigint
      where org_id = ${orgId}::uuid
      returning (next_legacy_id - ${legacyIdsNeeded}::bigint)::text as "firstLegacyId"
    `);
    const firstRow = reserved.rows[0];
    if (!firstRow) throw new WriteError(404, "Shop not found");
    firstLegacyIdNum = Number(firstRow.firstLegacyId);
  }

  let legacyOffset = 0;
  const takeLegacyId = (): bigint => BigInt(firstLegacyIdNum + legacyOffset++);

  // Stage 8: Set-based batch writes (ZERO outbox/email/webhook inserts!).
  if (newCustomers.length > 0) {
    const customerInsertRows: Array<typeof customers.$inferInsert> = newCustomers.map((c) => ({
      orgId,
      id: c.id,
      legacyId: takeLegacyId(),
      email: c.email,
      shopifyId: c.shopifyId,
      firstName: c.firstName,
      lastName: c.lastName,
      phone: c.phone,
      locale: c.locale,
      tags: c.tags,
      note: c.note,
      taxExempt: c.taxExempt,
      taxExemptions: c.taxExemptions,
      acceptsMarketing: c.acceptsMarketing,
      marketingConsentSource: c.marketingConsentSource,
      marketingConsentAt: c.marketingConsentAt,
      smsMarketingState: c.smsMarketingState,
      smsOptInLevel: c.smsOptInLevel,
      smsConsentSource: c.smsConsentSource,
      smsConsentAt: c.smsConsentAt,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
    await batchInsert(customerInsertRows, 22, (chunk) => tx.insert(customers).values(chunk));
  }

  const updatedCustomers = [...byId.values()].filter((c) => !c.isNew && c.dirty);
  if (updatedCustomers.length > 0) {
    const updatePayload = updatedCustomers.map((c) => ({
      id: c.id,
      email: c.email,
      first_name: c.firstName,
      last_name: c.lastName,
      phone: c.phone,
      shopify_id: c.shopifyId,
      locale: c.locale,
      tags: c.tags,
      note: c.note,
      tax_exempt: c.taxExempt,
      tax_exemptions: c.taxExemptions,
      accepts_marketing: c.acceptsMarketing,
      marketing_consent_source: c.marketingConsentSource,
      marketing_consent_at: c.marketingConsentAt ? c.marketingConsentAt.toISOString() : null,
      sms_marketing_state: c.smsMarketingState,
      sms_opt_in_level: c.smsOptInLevel,
      sms_consent_source: c.smsConsentSource,
      sms_consent_at: c.smsConsentAt ? c.smsConsentAt.toISOString() : null,
      updated_at: c.updatedAt.toISOString(),
    }));
    await tx.execute(sql`
      update base.cm__customers as c
      set
        email = u.email,
        first_name = u.first_name,
        last_name = u.last_name,
        phone = u.phone,
        shopify_id = u.shopify_id,
        locale = u.locale,
        tags = array(select jsonb_array_elements_text(u.tags)),
        note = u.note,
        tax_exempt = u.tax_exempt,
        tax_exemptions = array(select jsonb_array_elements_text(u.tax_exemptions)),
        accepts_marketing = u.accepts_marketing,
        marketing_consent_source = u.marketing_consent_source,
        marketing_consent_at = u.marketing_consent_at,
        sms_marketing_state = u.sms_marketing_state,
        sms_opt_in_level = u.sms_opt_in_level,
        sms_consent_source = u.sms_consent_source,
        sms_consent_at = u.sms_consent_at,
        updated_at = u.updated_at,
        version = c.version + 1
      from jsonb_to_recordset(${JSON.stringify(updatePayload)}::jsonb) as u(
        id uuid,
        email text,
        first_name text,
        last_name text,
        phone text,
        shopify_id text,
        locale text,
        tags jsonb,
        note text,
        tax_exempt boolean,
        tax_exemptions jsonb,
        accepts_marketing boolean,
        marketing_consent_source text,
        marketing_consent_at timestamptz,
        sms_marketing_state text,
        sms_opt_in_level text,
        sms_consent_source text,
        sms_consent_at timestamptz,
        updated_at timestamptz
      )
      where c.org_id = ${orgId}::uuid and c.id = u.id
    `);
  }

  if (plannedAddresses.length > 0) {
    const addrInsertRows: Array<typeof customerAddresses.$inferInsert> = plannedAddresses.map((a) => ({
      orgId,
      id: randomUUIDv7(),
      legacyId: takeLegacyId(),
      customerId: a.customerId,
      firstName: a.fields.firstName,
      lastName: a.fields.lastName,
      company: a.fields.company,
      address1: a.fields.address1 ?? "",
      address2: a.fields.address2,
      city: a.fields.city,
      zoneCode: a.fields.zoneCode,
      countryCode: a.fields.countryCode ?? "",
      zip: a.fields.zip,
      phone: a.fields.phoneNumber,
      isDefault: a.isDefault,
      createdAt: a.createdAt,
      updatedAt: a.createdAt,
    }));
    await batchInsert(addrInsertRows, 17, (chunk) => tx.insert(customerAddresses).values(chunk));
  }

  if (plannedConsents.length > 0) {
    const consentInsertRows: Array<typeof customerConsents.$inferInsert> = plannedConsents.map((c) => ({
      orgId,
      id: randomUUIDv7(),
      customerId: c.customerId,
      channel: c.channel,
      state: c.state,
      source: c.source,
      optInLevel: c.optInLevel,
      consentedAt: c.consentedAt,
    }));
    await batchInsert(consentInsertRows, 8, (chunk) => tx.insert(customerConsents).values(chunk));
  }

  if (ordersToCreate.length > 0) {
    const cartRows: Array<typeof carts.$inferInsert> = [];
    const checkoutRows: Array<typeof checkouts.$inferInsert> = [];
    const orderRows: Array<typeof orders.$inferInsert> = [];
    const orderLineRows: Array<typeof orderLines.$inferInsert> = [];
    const shippingLineRows: Array<typeof orderShippingLines.$inferInsert> = [];
    const discountRows: Array<typeof orderDiscounts.$inferInsert> = [];
    const paymentRows: Array<typeof paymentTransactions.$inferInsert> = [];
    const refundRowsToInsert: Array<typeof refunds.$inferInsert> = [];
    const refundLineRowsToInsert: Array<typeof refundLines.$inferInsert> = [];
    const fulfillmentRowsToInsert: Array<typeof fulfillments.$inferInsert> = [];
    const fulfillmentLineRowsToInsert: Array<typeof fulfillmentLines.$inferInsert> = [];

    for (const item of ordersToCreate) {
      const { orderId, cartId, checkoutId, customerId, orderInput: o, plan, assignedNumber, wantedNumber, updatedAt } = item;
      const { stored, captured, refunded, financial, fulfillmentStatus, lineRows, refundPlan, refundRows, snapshot, fulfillmentPlans } = plan;
      const { gross, discount, shipping, tax, shippingTax, taxesIncluded, taxInside, total } = stored;
      const displayName = o.name ?? `#${wantedNumber ?? assignedNumber}`;
      const orderLegacyId = takeLegacyId();

      cartRows.push({
        orgId,
        id: cartId,
        token: `shopify-import-${randomUUIDv7()}`,
        keySha256: "imported",
        currency: o.currency,
        buyerEmail: o.email ?? null,
        status: "completed",
        createdAt: o.processedAt,
        updatedAt: o.processedAt,
      });

      checkoutRows.push({
        orgId,
        id: checkoutId,
        cartId,
        cartVersion: 1,
        status: "completed",
        currency: o.currency,
        subtotalMinor: gross,
        discountMinor: discount,
        shippingMinor: shipping,
        taxMinor: tax,
        totalMinor: total,
        taxesIncluded: taxInside,
        lines: [],
        expiresAt: o.processedAt,
        createdAt: o.processedAt,
        mode: "payment",
      });

      orderRows.push({
        orgId,
        id: orderId,
        legacyId: orderLegacyId,
        number: assignedNumber,
        displayName,
        checkoutId,
        customerId,
        email: o.email ?? "",
        phone: blank(o.phone),
        currency: o.currency,
        subtotalMinor: gross,
        discountMinor: discount,
        shippingMinor: shipping,
        shippingTaxMinor: shippingTax,
        taxMinor: tax,
        totalMinor: total,
        stripeAmountTotalMinor: total,
        capturedMinor: captured,
        refundedMinor: refunded,
        financialStatus: financial,
        fulfillmentStatus,
        taxesIncluded: taxInside,
        status: o.cancelledAt ? "cancelled" : o.closedAt ? "closed" : "open",
        cancelledAt: o.cancelledAt,
        shippingAddress: mailingAddress(o.shippingAddress),
        billingAddress: mailingAddress(o.billingAddress),
        shippingMethod: o.shippingTitle ? { title: o.shippingTitle, amountMinor: shipping.toString() } : null,
        note: blank(o.note),
        tags: o.tags ?? [],
        shopifyHistory: snapshot,
        attributes: [
          { key: "shopify_order_name", value: displayName },
          ...(o.tags?.length ? [{ key: "shopify_tags", value: o.tags.join(", ") }] : []),
          ...(taxesIncluded ? [{ key: "taxes_included", value: "true" }] : []),
        ],
        stripeCheckoutSessionId: `shopify:${o.sourceIdentifier}`,
        placedAt: o.processedAt,
        createdAt: o.processedAt,
        updatedAt,
        source: "shopify",
        sourceId: o.sourceIdentifier,
      });

      for (const lr of lineRows) {
        const matched = lr.l.sku ? variantBySku.get(lr.l.sku) : undefined;
        orderLineRows.push({
          orgId,
          id: lr.id,
          orderId,
          shopifyLinePosition: lr.position,
          variantId: matched?.variantId ?? null,
          productId: matched?.productId ?? null,
          productTitle: lr.l.title,
          variantTitle: lr.l.variantTitle ?? "",
          sku: blank(lr.l.sku),
          quantity: lr.quantity,
          unitPriceMinor: lr.unitPrice,
          discountMinor: lr.discount,
          taxMinor: lr.tax,
          requiresShipping: lr.l.requiresShipping ?? true,
          isGiftCard: lr.l.isGiftCard ?? null,
          attributes: [],
        });
      }

      shippingLineRows.push(...buildOrderShippingLineRows(orgId, orderId, o, shipping, shippingTax));

      if (discount > 0n || stored.shippingDiscount > 0n) {
        const codes = o.discountCodes?.length ? o.discountCodes : ["IMPORTED"];
        const [first] = codes;
        for (let i = 0; i < codes.length; i++) {
          const code = codes[i]!;
          discountRows.push({
            orgId,
            id: randomUUIDv7(),
            orderId,
            discountCodeId: discountCodeIdByUpper.get(code.toUpperCase()) ?? null,
            code: i === 0 ? first! : code,
            kind: "fixed_amount",
            amountMinor: i === 0 ? discount : 0n,
          });
        }
      }

      const eventId = `import:shopify:${o.sourceIdentifier}`;
      if (captured > 0n) {
        paymentRows.push({
          orgId,
          id: randomUUIDv7(),
          orderId,
          kind: "sale",
          status: "succeeded",
          amountMinor: captured,
          currency: o.currency,
          stripeObjectId: `shopify:${o.sourceIdentifier}:sale`,
          providerEventId: eventId,
          createdAt: o.processedAt,
        });
      }

      for (let n = 0; n < refundPlan.length; n++) {
        const { r, at, split } = refundPlan[n]!;
        const refundId = randomUUIDv7();
        const stripeRefundId = `shopify:refund:${r.sourceId}`;
        refundRowsToInsert.push({
          orgId,
          id: refundId,
          orderId,
          amountMinor: r.amountMinor,
          shippingMinor: split.shippingMinor,
          taxMinor: split.taxMinor,
          reason: blank(r.note),
          stripeRefundId,
          status: "succeeded",
          createdAt: at,
        });
        if (split.lines.length > 0) {
          for (const rl of refundRows[n]!) {
            refundLineRowsToInsert.push({ ...rl, refundId });
          }
        }
        if (r.amountMinor > 0n) {
          paymentRows.push({
            orgId,
            id: randomUUIDv7(),
            orderId,
            kind: "refund",
            status: "succeeded",
            amountMinor: r.amountMinor,
            currency: o.currency,
            stripeObjectId: stripeRefundId,
            providerEventId: eventId,
            createdAt: at,
          });
        }
      }

      for (const { fulfillmentId, f, lines: shipped } of fulfillmentPlans) {
        fulfillmentRowsToInsert.push({
          orgId,
          id: fulfillmentId,
          orderId,
          locationId: defaultLocationId!,
          stockVariantIds: [],
          status: f.status ?? "success",
          trackingCompany: blank(f.trackingCompany),
          trackingNumber: blank(f.trackingNumber),
          trackingUrl: blank(f.trackingUrl),
          createdAt: f.createdAt ?? o.processedAt,
        });
        for (const fl of shipped) {
          fulfillmentLineRowsToInsert.push(fl);
        }
      }
    }

    await batchInsert(cartRows, 9, (chunk) => tx.insert(carts).values(chunk));
    await batchInsert(checkoutRows, 16, (chunk) => tx.insert(checkouts).values(chunk));
    await batchInsert(orderRows, 38, (chunk) => tx.insert(orders).values(chunk));
    await batchInsert(orderLineRows, 16, (chunk) => tx.insert(orderLines).values(chunk));
    await batchInsert(shippingLineRows, 13, (chunk) => tx.insert(orderShippingLines).values(chunk));
    await batchInsert(discountRows, 7, (chunk) => tx.insert(orderDiscounts).values(chunk));
    await batchInsert(paymentRows, 10, (chunk) => tx.insert(paymentTransactions).values(chunk));
    await batchInsert(refundRowsToInsert, 11, (chunk) => tx.insert(refunds).values(chunk));
    await batchInsert(refundLineRowsToInsert, 10, (chunk) => tx.insert(refundLines).values(chunk));
    await batchInsert(fulfillmentRowsToInsert, 10, (chunk) => tx.insert(fulfillments).values(chunk));
    await batchInsert(fulfillmentLineRowsToInsert, 5, (chunk) => tx.insert(fulfillmentLines).values(chunk));
  }

  if (metafieldUpsertList.length > 0) {
    const mfRows: Array<typeof metafields.$inferInsert> = metafieldUpsertList.map((m) => ({
      orgId,
      id: randomUUIDv7(),
      legacyId: takeLegacyId(),
      ownerType: m.ownerType,
      ownerId: m.ownerId,
      namespace: m.namespace,
      key: m.key,
      type: m.type,
      value: m.value,
      createdAt: m.updatedAt,
      updatedAt: m.updatedAt,
    }));
    await batchInsert(mfRows, 11, (chunk) =>
      tx.insert(metafields).values(chunk).onConflictDoUpdate({
        target: [metafields.orgId, metafields.ownerType, metafields.ownerId, metafields.namespace, metafields.key],
        set: {
          type: sql`excluded.type`,
          value: sql`excluded.value`,
          updatedAt: sql`excluded.updated_at`,
          version: sql`${metafields.version} + 1`,
        },
      }),
    );
  }

  return summary;
}

export function registerCanonicalBulkImportRoute(app: Hono, kit: AdminKit, rt: GovRuntime): void {
  const { db, org } = kit;

  app.post(`${org}/import/canonical-ndjson`, async (c) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const credential = credentialOf(c);
      if (!credential || credential.actor.orgId !== orgId) {
        return c.json(unauthorizedBody(), 401, { "www-authenticate": "Bearer" });
      }
      // Customers and historical orders carry personal data; fail closed before reading or writing anything.
      requirePersonalDataCredential(credential);
      const actor = { ...actorFor(rt, c), orgId };

      const dryRun = parseDryRunParam(c.req.query("dryRun"));
      const defaultCurrency = parseDefaultCurrencyParam(c.req.query("defaultCurrency"));

      const rawText = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
      if (rawText === null) {
        throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
      }

      const parsed = parseRequestPayload(rawText, c.req.header("content-type") ?? "");

      const hasCustomers = parsed.items.some((it) => it.record.entity_type === "customer");
      const hasOrders = parsed.items.some((it) => it.record.entity_type === "order");
      const actionsToCheck: ActionName[] = [];
      if (hasCustomers) actionsToCheck.push("cm.customer.create", "cm.customer.update");
      if (hasOrders) actionsToCheck.push("cm.order.import");
      if (actionsToCheck.length === 0) actionsToCheck.push("cm.customer.create");

      // Governance & scoped staff authorization BEFORE any database read or mutation.
      for (const action of actionsToCheck) {
        requireStaffScopes(actor, action, {});
        const previewParams = { body: { bulk: true, dryRun, count: parsed.items.length } };
        const decision = await rt.gov.preview(action, previewParams, actor);
        if (decision.decision === "deny") {
          if (decision.code === "decider_unavailable") throw new GovernanceError(503, decision.code, decision.reason);
          if (!dryRun) {
            await withOrg(orgId, () =>
              recordDenied(rt.db, rt.gov.mode, orgId, action, actor, paramsDigest(previewParams), decision.reason, decision.code),
            );
          }
          throw new GovernanceError(403, decision.code ?? "denied", decision.reason);
        }
        if (decision.decision !== "allow") {
          throw new WriteError(409, NEEDS_PERSON);
        }
      }

      if (!dryRun) {
        await assertShopNotHeldByBase(db, orgId);
      }

      const result = await withTx(
        db,
        (tx) => executeCanonicalBulkTx(tx, orgId, parsed.items, parsed.errors, parsed.rejected, { dryRun, defaultCurrency, now: new Date() }),
        { orgId },
      );

      logger.info("importer.canonical_ndjson_bulk", {
        orgId,
        actorId: actor.id,
        dryRun,
        accepted: result.accepted,
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
        skippedStale: result.skippedStale,
        skippedDeleted: result.skippedDeleted,
        rejected: result.rejected,
      });

      return c.json(result, 200);
    } catch (error) {
      if (error instanceof HoldersBusy) {
        return respondError(c, new WriteError(503, "Another customer erasure is running on this shop; retry the batch"))!;
      }
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
}
