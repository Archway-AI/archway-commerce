// Customer merge (Shopify's customerMerge, customerMergePreview and the merge request job). Two customers of one shop become one: the one that is
// kept takes over the other's orders, draft orders, subscriptions, addresses and consent history, and the other is deleted. The merge runs in one
// transaction, so a merge is either COMPLETED or did not happen.
//
// Which customer is kept follows Shopify (customerMerge's description): an email override names it; else an ENABLED account wins; else the one whose
// email consent is subscribed; else an INVITED account; else customerTwoId. The kept customer keeps its email and its consent as they are: consent
// was given for one email address, so it is never widened by a merge. The other customer's consent rows move across as history only.
//
// What blocks a merge (Shopify's CustomerMergeErrorFieldType values that Archway has): a redacted customer (REDACTED_AT), subscription contracts on
// both customers (SUBSCRIPTIONS), an open privacy request on either (PENDING_DATA_REQUEST) and a gift card email not yet sent to either
// (GIFT_CARDS; gift cards are not tied to a customer here, only their delivery mail is). COMPANY_CONTACT, CUSTOMER_PAYMENT_METHODS,
// MULTIPASS_IDENTIFIER and DELETED_AT cannot happen in this engine. Store credit never blocks: the merged-away customer's ledger rows become the kept
// customer's (store-credit.ts), so the balance is the sum of both.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import {
  authCodes, carts, checkouts, customerAddresses, customerConsents, customerInvites, customerMerges, customerTokens, customers, draftOrders, orders, outbox,
  privacyRequests, subscriptionContracts, customerComments, customerPaymentMethods,
} from "../db/schema.ts";
import { UserError, WriteError, object, uuid } from "../admin/input.ts";
import { inboundGid, gid } from "../format.ts";
import { accountState, customerPayload, queueCustomerEvent } from "./events.ts";
import { MAX_TAGS, MAX_TAG } from "./profile-input.ts";
import { addressView } from "./addresses.ts";
import { endSmsConsentForNewPhone } from "./sms-consent.ts";
import { moveCreditIn } from "./store-credit.ts";

type Customer = typeof customers.$inferSelect;
export type MergeOverrides = {
  customerIdOfDefaultAddressToKeep?: string; customerIdOfEmailToKeep?: string; customerIdOfFirstNameToKeep?: string; customerIdOfLastNameToKeep?: string;
  customerIdOfPhoneNumberToKeep?: string; note?: string; tags?: string[];
};
export type MergeError = { errorFields: string[]; message: string; code: string; field: string[] };
const OVERRIDE_IDS = ["customerIdOfDefaultAddressToKeep", "customerIdOfEmailToKeep", "customerIdOfFirstNameToKeep", "customerIdOfLastNameToKeep", "customerIdOfPhoneNumberToKeep"] as const;

/** `{ customerOneId, customerTwoId, overrideFields? }` as Shopify's customerMerge takes them (ids are Archway's customer ids). */
export function mergeInput(body: unknown): { one: string; two: string; overrides: MergeOverrides } {
  const input = object(body, "body");
  const field = (name: "customerOneId" | "customerTwoId") => {
    if (input[name] === undefined || input[name] === null) throw new UserError(400, `${name} is required`, { field: [name], code: "INVALID_CUSTOMER_ID" });
    try { return uuid(input[name], name); } catch { throw new UserError(400, `${name} must be a customer id`, { field: [name], code: "INVALID_CUSTOMER_ID" }); }
  };
  const one = field("customerOneId"), two = field("customerTwoId");
  const overrides: MergeOverrides = {};
  if (input.overrideFields !== undefined && input.overrideFields !== null) {
    const o = object(input.overrideFields, "overrideFields");
    const known = new Set<string>([...OVERRIDE_IDS, "note", "tags"]);
    for (const key of Object.keys(o)) if (!known.has(key)) throw new UserError(400, `overrideFields.${key} is not a merge override`, { field: ["overrideFields", key], code: "OVERRIDE_ATTRIBUTE_INVALID" });
    for (const key of OVERRIDE_IDS) {
      if (o[key] === undefined || o[key] === null) continue;
      let id: string;
      try { id = uuid(o[key], key); } catch { throw new UserError(400, `${key} must be a customer id`, { field: ["overrideFields", key], code: "OVERRIDE_ATTRIBUTE_INVALID" }); }
      if (id !== one && id !== two) throw new UserError(400, `${key} must be one of the two customers being merged`, { field: ["overrideFields", key], code: "OVERRIDE_ATTRIBUTE_INVALID" });
      overrides[key] = id;
    }
    if (o.note !== undefined && o.note !== null) {
      if (typeof o.note !== "string" || o.note.length > 5000) throw new UserError(400, "overrideFields.note must be text of up to 5000 characters", { field: ["overrideFields", "note"], code: "OVERRIDE_ATTRIBUTE_INVALID" });
      overrides.note = o.note;
    }
    if (o.tags !== undefined && o.tags !== null) {
      const tags = o.tags;
      if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || !t.trim() || t.length > MAX_TAG) || tags.length > MAX_TAGS)
        throw new UserError(400, `overrideFields.tags must be a list of up to ${MAX_TAGS} tags of up to ${MAX_TAG} characters`, { field: ["overrideFields", "tags"], code: "OVERRIDE_ATTRIBUTE_INVALID" });
      overrides.tags = [...new Set((tags as string[]).map((t) => t.trim()))];
    }
  }
  return { one, two, overrides };
}

/** Which customer is kept: the rule in the file header. `consented` says whether a customer's email consent is subscribed. */
export function pickKept(one: Customer, two: Customer, overrides: MergeOverrides): { kept: Customer; removed: Customer } {
  const pair = (kept: Customer) => ({ kept, removed: kept === one ? two : one });
  if (overrides.customerIdOfEmailToKeep) return pair(overrides.customerIdOfEmailToKeep === one.id ? one : two);
  const enabled = (c: Customer) => accountState(c) === "ENABLED";
  if (enabled(one) !== enabled(two)) return pair(enabled(one) ? one : two);
  if (one.acceptsMarketing !== two.acceptsMarketing) return pair(one.acceptsMarketing ? one : two);
  const invited = (c: Customer) => accountState(c) === "INVITED";
  if (invited(one) !== invited(two)) return pair(invited(one) ? one : two);
  return pair(two);
}

export type MergeFacts = { subscriptions: number; openPrivacy: number; giftMail: number };
export type MergePlan = {
  keptId: string; removedId: string; errors: MergeError[];
  fields: { firstName: string | null; lastName: string | null; phone: string | null; note: string | null; tags: string[]; locale: string | null; taxExemptions: string[]; taxExempt: boolean; defaultAddressFrom: string };
  /** What the other customer has that the result does not use: shown so a person can override it. */
  alternate: { firstName: string | null; lastName: string | null; phone: string | null; note: string | null; tags: string[]; taxExempt: boolean };
  blocking: { note: string | null; tags: string[] };
};

const blank = (v: string | null | undefined) => (v === null || v === undefined || v.trim() === "" ? null : v);

/** The merge's result and its blockers, from the two customers as they are now. Pure, so a preview and the merge cannot disagree. */
export function planMerge(one: Customer, two: Customer, facts: Record<string, MergeFacts>, overrides: MergeOverrides): MergePlan {
  const { kept, removed } = pickKept(one, two, overrides);
  const errors: MergeError[] = [];
  const block = (errorFields: string[], message: string, code = "INVALID_CUSTOMER", field: string[] = []) => errors.push({ errorFields, message, code, field });
  for (const [c, name] of [[one, "customerOneId"], [two, "customerTwoId"]] as const) {
    if (c.redactedAt) block(["REDACTED_AT"], "A redacted customer can't be merged", "INVALID_CUSTOMER", [name]);
    if (facts[c.id].openPrivacy) block(["PENDING_DATA_REQUEST"], "The customer has a privacy request that is not finished", "INVALID_CUSTOMER", [name]);
    if (facts[c.id].giftMail) block(["GIFT_CARDS"], "A gift card email to the customer has not been sent yet", "CUSTOMER_HAS_GIFT_CARDS", [name]);
  }
  if (facts[one.id].subscriptions && facts[two.id].subscriptions) block(["SUBSCRIPTIONS"], "Both customers have subscription contracts", "INVALID_CUSTOMER");

  const from = (key: "customerIdOfFirstNameToKeep" | "customerIdOfLastNameToKeep" | "customerIdOfPhoneNumberToKeep", pick: (c: Customer) => string | null) => {
    const chosen = overrides[key] ? (overrides[key] === one.id ? one : two) : undefined;
    return chosen ? pick(chosen) : blank(pick(kept)) ?? blank(pick(removed));
  };
  const keptNote = blank(kept.note), removedNote = blank(removed.note);
  const noteClash = keptNote !== null && removedNote !== null && keptNote !== removedNote;
  if (noteClash && overrides.note === undefined) block(["OVERRIDE_FIELDS"], "Both customers have a different note: choose which note to keep", "MISSING_OVERRIDE_ATTRIBUTE", ["overrideFields", "note"]);
  const unionTags = [...new Set([...kept.tags, ...removed.tags])];
  const tagsTooMany = unionTags.length > MAX_TAGS;
  if (tagsTooMany && overrides.tags === undefined) block(["OVERRIDE_FIELDS"], `The two customers have more than ${MAX_TAGS} tags together: choose the tags to keep`, "MISSING_OVERRIDE_ATTRIBUTE", ["overrideFields", "tags"]);
  const defaultFrom = overrides.customerIdOfDefaultAddressToKeep ?? kept.id;
  return {
    keptId: kept.id, removedId: removed.id, errors,
    fields: {
      firstName: from("customerIdOfFirstNameToKeep", (c) => c.firstName), lastName: from("customerIdOfLastNameToKeep", (c) => c.lastName), phone: from("customerIdOfPhoneNumberToKeep", (c) => c.phone),
      note: overrides.note !== undefined ? blank(overrides.note) : keptNote ?? removedNote, tags: overrides.tags ?? (tagsTooMany ? kept.tags : unionTags),
      locale: blank(kept.locale) ?? blank(removed.locale), taxExemptions: [...new Set([...kept.taxExemptions, ...removed.taxExemptions])], taxExempt: kept.taxExempt || removed.taxExempt, defaultAddressFrom: defaultFrom,
    },
    alternate: { firstName: removed.firstName, lastName: removed.lastName, phone: removed.phone, note: removedNote, tags: removed.tags, taxExempt: removed.taxExempt },
    blocking: { note: noteClash ? removedNote : null, tags: tagsTooMany ? unionTags : [] },
  };
}

async function factsOf(tx: Db | Tx, orgId: string, ids: string[]): Promise<Record<string, MergeFacts>> {
  const out: Record<string, MergeFacts> = Object.fromEntries(ids.map((id) => [id, { subscriptions: 0, openPrivacy: 0, giftMail: 0 }]));
  const subs = await tx.select({ id: subscriptionContracts.customerId, n: sql<number>`count(*)::int` }).from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, orgId), inArray(subscriptionContracts.customerId, ids), inArray(subscriptionContracts.status, ["active", "paused"]))).groupBy(subscriptionContracts.customerId);
  for (const r of subs) out[r.id].subscriptions = r.n;
  const priv = await tx.select({ id: privacyRequests.customerId, n: sql<number>`count(*)::int` }).from(privacyRequests)
    .where(and(eq(privacyRequests.orgId, orgId), inArray(privacyRequests.customerId, ids), isNull(privacyRequests.completedAt))).groupBy(privacyRequests.customerId);
  for (const r of priv) out[r.id].openPrivacy = r.n;
  const mail = await tx.select({ id: outbox.emailRecipient, n: sql<number>`count(*)::int` }).from(outbox)
    .where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "gift_cards/create"), isNull(outbox.deliveredAt), inArray(outbox.emailRecipient, ids))).groupBy(outbox.emailRecipient);
  for (const r of mail) if (r.id) out[r.id].giftMail = r.n;
  return out;
}

/** Loads both customers of this shop (locked when `lock`, in id order so two merges of the same pair cannot deadlock) and plans the merge. */
export async function loadPlan(tx: Db | Tx, orgId: string, input: ReturnType<typeof mergeInput>, lock: boolean) {
  if (input.one === input.two) throw new UserError(400, "A customer can't be merged with itself", { field: ["customerTwoId"], code: "INVALID_CUSTOMER" });
  const q = tx.select().from(customers).where(and(eq(customers.orgId, orgId), inArray(customers.id, [input.one, input.two]))).orderBy(customers.id);
  const rows = lock ? await q.for("update") : await q;
  const one = rows.find((r) => r.id === input.one), two = rows.find((r) => r.id === input.two);
  if (!one) throw new UserError(404, "Customer not found", { field: ["customerOneId"], code: "INVALID_CUSTOMER_ID" });
  if (!two) throw new UserError(404, "Customer not found", { field: ["customerTwoId"], code: "INVALID_CUSTOMER_ID" });
  const facts = await factsOf(tx, orgId, [one.id, two.id]);
  return { one, two, plan: planMerge(one, two, facts, input.overrides) };
}

const emailOf = (email: string | null) => (email ? { emailAddress: email } : null);
const phoneOf = (phone: string | null) => (phone ? { phoneNumber: phone } : null);
const addressOf = (a: typeof customerAddresses.$inferSelect | undefined) => (a ? addressView(a) : null);

/**
 * The preview a person sees before merging, in the shape of Shopify's CustomerMergePreview (shopify.dev, Admin GraphQL 2026-10, read 2026-12-07):
 * `resultingCustomerId`, `customerMergeErrors [{errorFields, message}]`, `defaultFields` (what the merged customer gets), `alternateFields` (what the
 * other customer has, to override with) and `blockingFields` (a note or tags that are over the limit). Lists of orders, draft orders, discounts and
 * gift cards are counts here (`orderCount` and so on), and there is no `metafieldCount` above 0 because customers have no metafields.
 */
export async function previewMerge(db: Db, orgId: string, input: ReturnType<typeof mergeInput>) {
  const { one, two, plan } = await loadPlan(db, orgId, input, false);
  const kept = plan.keptId === one.id ? one : two, removed = plan.keptId === one.id ? two : one;
  const scope = (t: { orgId: any }) => eq(t.orgId, orgId);
  const addressRows = (id: string) => db.select().from(customerAddresses).where(and(scope(customerAddresses), eq(customerAddresses.customerId, id))).orderBy(customerAddresses.createdAt, customerAddresses.id);
  const [keptAddresses, removedAddresses] = [await addressRows(kept.id), await addressRows(removed.id)];
  const have = new Set(keptAddresses.map(addressKey));
  const addresses = [...keptAddresses, ...removedAddresses.filter((a) => !have.has(addressKey(a)))];
  const from = plan.fields.defaultAddressFrom === kept.id ? keptAddresses : removedAddresses;
  const defaultAddress = from.find((a) => a.isDefault) ?? keptAddresses.find((a) => a.isDefault) ?? removedAddresses.find((a) => a.isDefault);
  const count = async (table: any, column: any) => (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(and(scope(table), inArray(column, [one.id, two.id]))))[0].n;
  const [discounts] = (await db.execute<{ n: number }>(sql`select count(*)::int n from base.cm__discount_codes where org_id = ${orgId} and (${one.id}::uuid = any(customer_ids) or ${two.id}::uuid = any(customer_ids))`)).rows;
  const f = plan.fields;
  const name = [f.firstName, f.lastName].filter(Boolean).join(" ");
  return {
    resultingCustomerId: plan.keptId,
    customerMergeErrors: plan.errors.map((e) => ({ errorFields: e.errorFields, message: e.message })),
    defaultFields: {
      addresses: addresses.map(addressView), defaultAddress: addressOf(defaultAddress),
      discountNodeCount: discounts?.n ?? 0, displayName: name || kept.email, draftOrderCount: await count(draftOrders, draftOrders.customerId),
      email: emailOf(kept.email), firstName: f.firstName, giftCardCount: 0, lastName: f.lastName, metafieldCount: 0, note: f.note,
      orderCount: await count(orders, orders.customerId), phoneNumber: phoneOf(f.phone), tags: f.tags,
    },
    alternateFields: {
      defaultAddress: addressOf(removedAddresses.find((a) => a.isDefault)), email: emailOf(removed.email),
      firstName: removed.firstName, lastName: removed.lastName, phoneNumber: phoneOf(removed.phone),
    },
    blockingFields: plan.blocking,
  };
}

const addressKey = (a: typeof customerAddresses.$inferSelect) =>
  [a.firstName, a.lastName, a.company, a.address1, a.address2, a.city, a.zoneCode, a.countryCode, a.zip, a.phone].map((v) => (v ?? "").trim().toLowerCase()).join("|");

export const jobGid = (id: string) => gid("Job", id);
/** Shopify's `Job` of customerMerge: the merge runs inside the request, so it is already done. */
const jobOf = (id: string) => ({ id: jobGid(id), done: true });

/** Runs the merge inside the caller's transaction. */
export async function mergeIn(tx: Tx, orgId: string, input: ReturnType<typeof mergeInput>, requestId: string, now: Date) {
  const [seen] = await tx.select().from(customerMerges).where(and(eq(customerMerges.orgId, orgId), eq(customerMerges.requestId, requestId)));
  if (seen) return { job: jobOf(seen.id), resultingCustomerId: seen.keptCustomerId };
  const { one, two, plan } = await loadPlan(tx, orgId, input, true);
  if (plan.errors.length) {
    const status = plan.errors.some((e) => e.code === "MISSING_OVERRIDE_ATTRIBUTE") ? 400 : 409;
    throw new WriteError(status, plan.errors[0].message, plan.errors.map((e) => ({ field: e.field.length ? e.field : ["customerOneId"], message: e.message, code: e.code })));
  }
  const kept = plan.keptId === one.id ? one : two, removed = plan.keptId === one.id ? two : one;
  const keptId = kept.id, removedId = removed.id, scope = (t: { orgId: any }) => eq(t.orgId, orgId);
  const moved: Record<string, number> = {};

  moved.orders = (await tx.update(orders).set({ customerId: keptId }).where(and(scope(orders), eq(orders.customerId, removedId))).returning({ id: orders.id })).length;
  moved.draftOrders = (await tx.update(draftOrders).set({ customerId: keptId }).where(and(scope(draftOrders), eq(draftOrders.customerId, removedId))).returning({ id: draftOrders.id })).length;
  moved.subscriptions = (await tx.update(subscriptionContracts).set({ customerId: keptId }).where(and(scope(subscriptionContracts), eq(subscriptionContracts.customerId, removedId))).returning({ id: subscriptionContracts.id })).length;
  // The saved cards pay for those contracts and go with them.
  await tx.update(customerPaymentMethods).set({ customerId: keptId }).where(and(scope(customerPaymentMethods), eq(customerPaymentMethods.customerId, removedId)));
  await tx.update(checkouts).set({ taxExemptCustomerId: keptId }).where(and(scope(checkouts), eq(checkouts.taxExemptCustomerId, removedId)));
  await tx.update(privacyRequests).set({ customerId: keptId }).where(and(scope(privacyRequests), eq(privacyRequests.customerId, removedId)));
  moved.comments = (await tx.update(customerComments).set({ customerId: keptId }).where(and(scope(customerComments), eq(customerComments.customerId, removedId))).returning({ id: customerComments.id })).length;
  moved.consents = (await tx.update(customerConsents).set({ customerId: keptId }).where(and(scope(customerConsents), eq(customerConsents.customerId, removedId))).returning({ id: customerConsents.id })).length;
  // The removed customer's sign-ins end with it, and a cart it had verified becomes a guest cart: nothing proves the kept customer made it.
  await tx.update(carts).set({
    verifiedCustomerId: null, verifiedSessionId: null, billingAddress: null, useStoreCredit: false,
    updatedAt: now, version: sql`${carts.version} + 1`,
  }).where(and(scope(carts), eq(carts.verifiedCustomerId, removedId)));
  await tx.delete(authCodes).where(and(scope(authCodes), eq(authCodes.customerId, removedId)));
  await tx.delete(customerTokens).where(and(scope(customerTokens), eq(customerTokens.customerId, removedId)));
  // An invitation email still waiting to go out for the removed customer is cancelled with them.
  await tx.update(outbox).set({ deliveredAt: now, lastError: "customer merged" })
    .where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "customer_invites/create"), isNull(outbox.deliveredAt), sql`payload ->> 'customer_id' = ${removed.legacyId.toString()}`));
  await tx.delete(customerInvites).where(and(scope(customerInvites), eq(customerInvites.customerId, removedId)));
  await tx.execute(sql`update base.cm__discount_codes set version = version + 1,
    customer_ids = (select coalesce(array_agg(distinct x), '{}') from unnest(array_replace(customer_ids, ${removedId}::uuid, ${keptId}::uuid)) x)
    where org_id = ${orgId} and ${removedId}::uuid = any(customer_ids)`);
  moved.storeCredit = await moveCreditIn(tx, orgId, removedId, keptId, now);

  // Addresses: an address the kept customer already has is dropped, the others move; one default is chosen afterwards.
  const keptAddresses = await tx.select().from(customerAddresses).where(and(scope(customerAddresses), eq(customerAddresses.customerId, keptId)));
  const removedAddresses = await tx.select().from(customerAddresses).where(and(scope(customerAddresses), eq(customerAddresses.customerId, removedId)));
  const have = new Set(keptAddresses.map(addressKey));
  const defaultRow = (plan.fields.defaultAddressFrom === keptId ? keptAddresses : removedAddresses).find((a) => a.isDefault) ?? keptAddresses.find((a) => a.isDefault) ?? removedAddresses.find((a) => a.isDefault);
  const defaultKey = defaultRow ? addressKey(defaultRow) : undefined;
  moved.addresses = 0;
  await tx.update(customerAddresses).set({ isDefault: false }).where(and(scope(customerAddresses), inArray(customerAddresses.customerId, [keptId, removedId]), eq(customerAddresses.isDefault, true)));
  for (const a of removedAddresses) {
    if (have.has(addressKey(a))) { await tx.delete(customerAddresses).where(and(scope(customerAddresses), eq(customerAddresses.id, a.id))); continue; }
    have.add(addressKey(a));
    await tx.update(customerAddresses).set({ customerId: keptId, updatedAt: now, version: sql`${customerAddresses.version} + 1` }).where(and(scope(customerAddresses), eq(customerAddresses.id, a.id)));
    moved.addresses++;
  }
  if (defaultKey) {
    const all = await tx.select().from(customerAddresses).where(and(scope(customerAddresses), eq(customerAddresses.customerId, keptId))).orderBy(customerAddresses.createdAt, customerAddresses.id);
    const pick = all.find((a) => addressKey(a) === defaultKey);
    if (pick) await tx.update(customerAddresses).set({ isDefault: true }).where(and(scope(customerAddresses), eq(customerAddresses.id, pick.id)));
  }

  // A customer that was kept by an earlier merge and is now merged away hands its merge records to the customer that survives.
  await tx.update(customerMerges).set({ keptCustomerId: keptId }).where(and(scope(customerMerges), eq(customerMerges.keptCustomerId, removedId)));
  const jobId = randomUUIDv7();
  await tx.insert(customerMerges).values({
    orgId, id: jobId, requestId, keptCustomerId: keptId, removedCustomerId: removedId, removedLegacyId: removed.legacyId, removedEmail: removed.email, status: "completed", createdAt: now,
    summary: { moved, taken: { firstName: plan.fields.firstName !== kept.firstName, lastName: plan.fields.lastName !== kept.lastName, phone: plan.fields.phone !== kept.phone, note: plan.fields.note !== kept.note } },
  });
  await tx.delete(customers).where(and(scope(customers), eq(customers.id, removedId)));
  const f = plan.fields;
  // Consent to texts was given for the kept customer's own number: when the number changes, the consent ends before the update event says so.
  const ended = f.phone !== kept.phone && await endSmsConsentForNewPhone(tx, orgId, keptId, now);
  // A STOP the removed customer sent after the kept customer's last decision is the person's latest word: it wins (its history row moved above).
  const stopWins = !ended && removedOptOutWins(kept, removed);
  const [row] = await tx.update(customers).set({
    firstName: f.firstName, lastName: f.lastName, phone: f.phone, note: f.note, tags: f.tags, locale: f.locale, taxExemptions: f.taxExemptions, taxExempt: f.taxExempt, updatedAt: now, version: sql`${customers.version} + 1`,
    ...(stopWins ? { smsMarketingState: "unsubscribed" as const, smsOptInLevel: removed.smsOptInLevel, smsConsentSource: removed.smsConsentSource, smsConsentAt: removed.smsConsentAt } : {}),
  }).where(and(scope(customers), eq(customers.id, keptId))).returning();
  await queueCustomerEvent(tx, orgId, "customers/update", customerPayload(row));
  if (stopWins) {
    await queueCustomerEvent(tx, orgId, "customers/sms_marketing_consent_update", {
      ...customerPayload(row), marketing_consent: { channel: "sms", state: "unsubscribed", source: removed.smsConsentSource, consented_at: removed.smsConsentAt!.toISOString(), opt_in_level: removed.smsOptInLevel },
    });
  }
  await queueCustomerEvent(tx, orgId, "customers/merge", {
    admin_graphql_api_customer_kept_id: gid("Customer", kept.legacyId), admin_graphql_api_customer_deleted_id: gid("Customer", removed.legacyId),
    admin_graphql_api_job_id: jobGid(jobId), status: "completed", errors: [],
  });
  await queueCustomerEvent(tx, orgId, "customers/delete", { id: Number(removed.legacyId), admin_graphql_api_id: gid("Customer", removed.legacyId) });
  return { job: jobOf(jobId), resultingCustomerId: keptId, customer: { id: row.id, version: row.version }, moved };
}

/** The removed customer opted out of texts, and did so after the kept customer's last SMS decision (or the kept one never decided). */
function removedOptOutWins(kept: Customer, removed: Customer): boolean {
  if (removed.smsMarketingState !== "unsubscribed" || !removed.smsConsentAt || kept.smsMarketingState === "unsubscribed") return false;
  return !kept.smsConsentAt || removed.smsConsentAt > kept.smsConsentAt;
}

export async function mergeRequestStatus(db: Db, orgId: string, jobIdIn: string) {
  // Shopify's jobId is the Job ID: accept the gid the merge answered with, or the bare id.
  const jobId = inboundGid(jobIdIn).replace(/^gid:\/\/shopify\/Job\//, "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) throw new WriteError(404, "Merge request not found", [{ field: ["jobId"], message: "Merge request not found", code: "NOT_FOUND" }]);
  const [m] = await db.select().from(customerMerges).where(and(eq(customerMerges.orgId, orgId), eq(customerMerges.id, jobId)));
  if (!m) throw new WriteError(404, "Merge request not found", [{ field: ["jobId"], message: "Merge request not found", code: "NOT_FOUND" }]);
  return { jobId: m.id, status: "COMPLETED", resultingCustomerId: m.keptCustomerId, customerMergeErrors: [], summary: m.summary, requestedAt: m.createdAt };
}
