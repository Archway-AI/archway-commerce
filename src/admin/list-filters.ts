import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { customers, discountCodes, giftCards, products, variants } from "../db/schema.ts";
import { personalFilter } from "../governance/pii.ts";
import { WriteError } from "./input.ts";

export type Query = (name: string) => string | undefined;

/** A tag matched whole and case-blind, as Shopify's tag filter does. */
export function hasTag(tag: string | undefined, column: SQLWrapper) {
  const wanted = tag?.trim().toLowerCase();
  return wanted ? sql`exists (select 1 from unnest(${column}) as t(tag) where lower(t.tag) = ${wanted})` : undefined;
}

export function containsSearch(q: string | undefined, ...fields: SQLWrapper[]) {
  const needle = q?.trim().toLowerCase();
  return needle ? or(...fields.map((field) => sql`strpos(lower(${field}::text), ${needle}) > 0`)) : undefined;
}

export function productFilters(q: Query) {
  const status = q("status");
  // MQ5 added `unlisted` (db/0280): sold by link, kept out of the storefront's lists.
  if (status !== undefined && status !== "active" && status !== "draft" && status !== "archived" && status !== "unlisted") {
    throw new WriteError(400, "status must be one of active, draft, archived, unlisted");
  }
  return and(
    containsSearch(q("q"), products.title, products.handle, products.id), status ? eq(products.status, status) : undefined,
    containsSearch(q("vendor"), products.vendor), containsSearch(q("type"), products.productType), hasTag(q("tag"), products.tags),
  );
}

/** `canReadPii` is `mayReadPersonalData(credential)`: for a reader without it the search drops the email and the name and keeps the id (governance/pii.ts personalFilter). */
export function customerFilters(q: Query, canReadPii: boolean) {
  const marketing = q("marketing");
  const search = q("q")?.trim().toLowerCase();
  return and(
    q("redacted") === "false" ? isNull(customers.redactedAt) : undefined,
    search ? or(
      personalFilter(canReadPii, containsSearch(search, customers.email, sql`concat_ws(' ', ${customers.firstName}, ${customers.lastName})`)),
      containsSearch(search, customers.id),
    ) : undefined,
    marketing === "subscribed" || marketing === "unsubscribed" ? eq(customers.acceptsMarketing, marketing === "subscribed") : undefined,
    hasTag(q("tag"), customers.tags),
  );
}

const DISCOUNT_STATUSES = ["active", "scheduled", "expired"] as const;

export function discountFilters(q: Query) {
  const rawMethod = q("method"), active = q("active"), status = q("status");
  const method = rawMethod === "code" || rawMethod === "automatic" ? rawMethod : undefined;
  if (rawMethod && !method) throw new WriteError(400, "method must be code or automatic");
  if (status !== undefined && !(DISCOUNT_STATUSES as readonly string[]).includes(status)) throw new WriteError(400, `status must be one of ${DISCOUNT_STATUSES.join(", ")}`);
  // The admin list's status (apps/admin discount-info.ts statusOf): switched off counts as expired, a future start is scheduled.
  const started = sql`${discountCodes.startsAt} <= now()`;
  const byStatus = status === "scheduled" ? sql`${discountCodes.active} and not ${started}`
    : status === "expired" ? sql`(not ${discountCodes.active} or (${started} and ${discountCodes.endsAt} < now()))`
    : status === "active" ? sql`${discountCodes.active} and ${started} and (${discountCodes.endsAt} is null or ${discountCodes.endsAt} >= now())`
    : undefined;
  return and(
    containsSearch(q("q"), discountCodes.code, discountCodes.title, discountCodes.id),
    method ? eq(discountCodes.method, method) : undefined,
    active === "true" || active === "false" ? eq(discountCodes.active, active === "true") : undefined,
    byStatus,
  );
}

export function inventoryFilters(q: Query) {
  return containsSearch(q("q"), products.title, variants.title, variants.sku, variants.id);
}

export function giftCardFilters(q: Query) {
  const status = q("status");
  if (status !== undefined && status !== "active" && status !== "disabled" && status !== "expired") {
    throw new WriteError(400, "status must be active, disabled, or expired");
  }
  const byStatus =
    status === "disabled"
      ? eq(giftCards.status, "disabled")
      : status === "expired"
        ? and(eq(giftCards.status, "active"), sql`${giftCards.expiresAt} is not null and ${giftCards.expiresAt} <= now()`)
        : status === "active"
          ? and(eq(giftCards.status, "active"), sql`(${giftCards.expiresAt} is null or ${giftCards.expiresAt} > now())`)
          : undefined;
  return and(byStatus, containsSearch(q("q"), giftCards.lastCharacters));
}
