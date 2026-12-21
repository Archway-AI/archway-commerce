import { currencyDigits } from "./customer-depth-helpers.ts";
import type { CustomerListResponse, CustomerSummary } from "./engine-types.ts";

export const SEGMENTS_PREFERENCE_KEY = "segments.customers";

export type SegmentMarketingFilter = "all" | "subscribed" | "unsubscribed";

export type SegmentCriteria = {
  marketing: SegmentMarketingFilter;
  tag: string;
  q: string;
  minOrders: number | null;
  minSpentMajor: number | null;
};

export type CustomerSegment = {
  id: string;
  name: string;
  criteria: SegmentCriteria;
  updatedAt: string;
};

export type SegmentTemplate = {
  key: string;
  name: string;
  description: string;
  criteria: SegmentCriteria;
};

export const SEGMENT_TEMPLATES: readonly SegmentTemplate[] = [
  {
    key: "email-subscribers",
    name: "Email subscribers",
    description: "Customers who have opted in to email marketing.",
    criteria: { marketing: "subscribed", tag: "", q: "", minOrders: null, minSpentMajor: null },
  },
  {
    key: "repeat-buyers",
    name: "Repeat buyers",
    description: "Customers who have placed at least 2 orders.",
    criteria: { marketing: "all", tag: "", q: "", minOrders: 2, minSpentMajor: null },
  },
  {
    key: "not-subscribed",
    name: "Unsubscribed customers",
    description: "Customers who have not opted in to marketing emails.",
    criteria: { marketing: "unsubscribed", tag: "", q: "", minOrders: null, minSpentMajor: null },
  },
  {
    key: "vip-tagged",
    name: "VIP tagged customers",
    description: "Customers carrying the vip tag.",
    criteria: { marketing: "all", tag: "vip", q: "", minOrders: null, minSpentMajor: null },
  },
];

export const EMPTY_CRITERIA: SegmentCriteria = {
  marketing: "all",
  tag: "",
  q: "",
  minOrders: null,
  minSpentMajor: null,
};

function isMarketing(v: unknown): v is SegmentMarketingFilter {
  return v === "all" || v === "subscribed" || v === "unsubscribed";
}

export function parseSegments(value: unknown): CustomerSegment[] {
  if (!Array.isArray(value)) return [];
  const out: CustomerSegment[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    const raw = (rec.criteria && typeof rec.criteria === "object" ? rec.criteria : {}) as Record<string, unknown>;
    const criteria: SegmentCriteria = {
      marketing: isMarketing(raw.marketing) ? raw.marketing : "all",
      tag: typeof raw.tag === "string" ? raw.tag.trim() : "",
      q: typeof raw.q === "string" ? raw.q.trim() : "",
      minOrders: typeof raw.minOrders === "number" && Number.isFinite(raw.minOrders) && raw.minOrders >= 0 ? Math.floor(raw.minOrders) : null,
      minSpentMajor: typeof raw.minSpentMajor === "number" && Number.isFinite(raw.minSpentMajor) && raw.minSpentMajor >= 0 ? raw.minSpentMajor : null,
    };
    out.push({
      id: rec.id,
      name: rec.name.trim(),
      criteria,
      updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString(),
    });
  }
  return out;
}

/** The engine filters by marketing status, tag and search; order count and spend are filtered here, so the query asks for each customer's stats. */
export function segmentCustomerQuery(criteria: SegmentCriteria): URLSearchParams {
  const params = new URLSearchParams({ redacted: "false", includeStats: "true", first: "100" });
  if (criteria.marketing === "subscribed" || criteria.marketing === "unsubscribed") {
    params.set("marketing", criteria.marketing);
  }
  if (criteria.tag.trim()) params.set("tag", criteria.tag.trim());
  if (criteria.q.trim()) params.set("q", criteria.q.trim());
  return params;
}

export function segmentCustomersPageHref(criteria: SegmentCriteria): string {
  const params = new URLSearchParams();
  if (criteria.marketing === "subscribed" || criteria.marketing === "unsubscribed") {
    params.set("marketing", criteria.marketing);
  }
  if (criteria.tag.trim()) params.set("tag", criteria.tag.trim());
  if (criteria.q.trim()) params.set("q", criteria.q.trim());
  const qs = params.toString();
  return qs ? `/customers?${qs}` : "/customers";
}

/** The most customers a segment is counted against: 20 pages of the engine's customer list. */
export const SEGMENT_CUSTOMER_CAP = 2_000;

/** The customers read for segment counts. `complete` is false when the cap was reached or a page failed; `error` says which page failed. */
export type SegmentCustomerPool = { customers: CustomerSummary[]; complete: boolean; error: string | null };

type PageResult = { ok: true; data: CustomerListResponse } | { ok: false; error: string };

/** Reads the engine's customer list page by page (cursor order) until it ends or the cap is reached. */
export async function loadSegmentCustomers(
  getPage: (query: string) => Promise<PageResult>,
  params: URLSearchParams,
  cap = SEGMENT_CUSTOMER_CAP,
): Promise<SegmentCustomerPool> {
  const customers: CustomerSummary[] = [];
  let after: string | null = null;
  while (customers.length < cap) {
    const page = new URLSearchParams(params);
    page.set("first", String(Math.min(100, cap - customers.length)));
    if (after) page.set("after", after);
    const res = await getPage(page.toString());
    if (!res.ok) return { customers, complete: false, error: res.error };
    customers.push(...res.data.customers);
    if (!res.data.pageInfo.hasNextPage || !res.data.pageInfo.nextCursor) return { customers, complete: true, error: null };
    after = res.data.pageInfo.nextCursor;
  }
  return { customers, complete: false, error: null };
}

/** What the screen says when the counts do not cover every customer, or null when they do. */
export function segmentPoolNotice(pool: SegmentCustomerPool): string | null {
  if (pool.complete) return null;
  const n = pool.customers.length.toLocaleString("en-US");
  return pool.error
    ? `Counts cover the first ${n} customers: the rest could not be read (${pool.error}).`
    : `Counts cover the first ${n} customers.`;
}

export function evaluateSegmentMembers(
  customers: readonly CustomerSummary[],
  criteria: SegmentCriteria,
  shopCurrency: string,
): CustomerSummary[] {
  const wantedTag = criteria.tag.trim().toLowerCase();
  const needle = criteria.q.trim().toLowerCase();
  const minSpentMinor = criteria.minSpentMajor !== null ? Math.round(criteria.minSpentMajor * 10 ** currencyDigits(shopCurrency)) : null;

  return customers.filter((c) => {
    if (criteria.marketing === "subscribed" && !c.acceptsMarketing) return false;
    if (criteria.marketing === "unsubscribed" && c.acceptsMarketing) return false;
    if (wantedTag) {
      const tags = (c.tags ?? []).map((t) => t.toLowerCase());
      if (!tags.includes(wantedTag)) return false;
    }
    if (needle) {
      const hay = `${c.email ?? ""} ${c.firstName ?? ""} ${c.lastName ?? ""} ${c.id}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    if (criteria.minOrders !== null && (c.ordersCount ?? 0) < criteria.minOrders) return false;
    if (minSpentMinor !== null) {
      const spent = Number(c.totalSpentMinor ?? "0");
      if (!Number.isFinite(spent) || spent < minSpentMinor) return false;
    }
    return true;
  });
}

export function summarizeSegmentCriteria(criteria: SegmentCriteria): string[] {
  const parts: string[] = [];
  if (criteria.marketing === "subscribed") parts.push("Email marketing: Subscribed");
  else if (criteria.marketing === "unsubscribed") parts.push("Email marketing: Unsubscribed");
  if (criteria.tag.trim()) parts.push(`Tag: ${criteria.tag.trim()}`);
  if (criteria.q.trim()) parts.push(`Matches: ${criteria.q.trim()}`);
  if (criteria.minOrders !== null) parts.push(`Orders ≥ ${criteria.minOrders}`);
  if (criteria.minSpentMajor !== null) parts.push(`Total spent ≥ ${criteria.minSpentMajor}`);
  return parts.length > 0 ? parts : ["All active customers"];
}

export function formatSegmentQuery(criteria: SegmentCriteria): string {
  const clauses: string[] = [];
  if (criteria.marketing === "subscribed") clauses.push("email_subscription_status = 'SUBSCRIBED'");
  else if (criteria.marketing === "unsubscribed") clauses.push("email_subscription_status = 'NOT_SUBSCRIBED'");
  if (criteria.tag.trim()) clauses.push(`customer_tags CONTAINS '${criteria.tag.trim().replace(/'/g, "\\'")}'`);
  if (criteria.q.trim()) clauses.push(`query CONTAINS '${criteria.q.trim().replace(/'/g, "\\'")}'`);
  if (criteria.minOrders !== null) clauses.push(`number_of_orders >= ${criteria.minOrders}`);
  if (criteria.minSpentMajor !== null) clauses.push(`amount_spent >= ${criteria.minSpentMajor}`);
  return clauses.length > 0 ? clauses.join(" AND ") : "FROM customers SHOW all_active";
}

export function validateSegmentDraft(draft: {
  name: string;
  marketing: SegmentMarketingFilter;
  tag: string;
  q: string;
  minOrders: string;
  minSpentMajor: string;
}): { ok: true; name: string; criteria: SegmentCriteria } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: "Segment name is required." };
  if (name.length > 80) return { ok: false, error: "Segment name must be 80 characters or fewer." };

  let minOrders: number | null = null;
  if (draft.minOrders.trim() !== "") {
    const n = Number(draft.minOrders);
    if (!Number.isInteger(n) || n < 0) return { ok: false, error: "Minimum orders must be a whole number of 0 or more." };
    minOrders = n;
  }

  let minSpentMajor: number | null = null;
  if (draft.minSpentMajor.trim() !== "") {
    const n = Number(draft.minSpentMajor);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: "Minimum total spent must be a number of 0 or more." };
    minSpentMajor = n;
  }

  return {
    ok: true,
    name,
    criteria: {
      marketing: draft.marketing,
      tag: draft.tag.trim(),
      q: draft.q.trim(),
      minOrders,
      minSpentMajor,
    },
  };
}

/**
 * One tab's single change to the saved list. `before` is the segment as this tab last read it: a change is applied onto the stored list only
 * when the stored segment still matches it, so a newer write from another tab (or the person's agent, which shares the list) is never undone.
 */
export type SegmentChange =
  | { kind: "save"; segment: CustomerSegment; before: CustomerSegment | null }
  | { kind: "delete"; before: CustomerSegment };

const sameSegment = (a: CustomerSegment, b: CustomerSegment) =>
  a.name === b.name && a.updatedAt === b.updatedAt && JSON.stringify(a.criteria) === JSON.stringify(b.criteria);

export function applySegmentChange(
  list: readonly CustomerSegment[],
  change: SegmentChange,
): { ok: true; list: CustomerSegment[] } | { ok: false; message: string } {
  const before = change.before;
  const stored = before ? list.find((s) => s.id === before.id) : undefined;
  if (change.kind === "delete") {
    if (!stored) return { ok: true, list: [...list] };
    if (!sameSegment(stored, change.before)) {
      return { ok: false, message: `"${stored.name}" was changed in another tab or window, so it was not deleted. Review it and delete it again if you still want to.` };
    }
    return { ok: true, list: list.filter((s) => s.id !== stored.id) };
  }
  const { segment } = change;
  const clash = list.find((s) => s.id !== segment.id && s.name.toLowerCase() === segment.name.toLowerCase());
  if (clash) return { ok: false, message: `A segment named "${segment.name}" was saved in another tab or window. Choose another name.` };
  if (!before) return { ok: true, list: [segment, ...list] };
  if (!stored) return { ok: false, message: `"${before.name}" was deleted in another tab or window, so your changes were not saved.` };
  if (!sameSegment(stored, before)) {
    return { ok: false, message: `"${stored.name}" was changed in another tab or window. Their version is kept: review it and apply your changes again.` };
  }
  return { ok: true, list: list.map((s) => (s.id === segment.id ? segment : s)) };
}

export type SegmentSaveResult =
  | { kind: "saved"; list: CustomerSegment[]; version: number }
  | { kind: "approval" }
  | { kind: "conflict"; message: string; list: CustomerSegment[]; version: number }
  | { kind: "error"; message: string };

const PREFERENCE_URL = `/api/admin/preferences/${SEGMENTS_PREFERENCE_KEY}`;

/** Writes one change. On a version conflict it re-reads the stored list, applies the same change onto it and tries again. */
export async function saveSegmentChange(
  change: SegmentChange,
  known: { list: readonly CustomerSegment[]; version: number },
  send: typeof fetch = fetch,
): Promise<SegmentSaveResult> {
  let base = known;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const merged = applySegmentChange(base.list, change);
    if (!merged.ok) return { kind: "conflict", message: merged.message, list: [...base.list], version: base.version };
    const res = await send(PREFERENCE_URL, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: merged.list, expectedVersion: base.version }),
    });
    const json = (await res.json().catch(() => null)) as { version?: number; value?: unknown; error?: string } | null;
    if (res.status === 202) return { kind: "approval" };
    if (res.ok) {
      return { kind: "saved", list: json?.value ? parseSegments(json.value) : merged.list, version: json?.version ?? base.version + 1 };
    }
    if (res.status !== 409) return { kind: "error", message: json?.error ?? "Could not save segment." };
    const latestRes = await send(PREFERENCE_URL, { cache: "no-store" });
    if (latestRes.status === 404) {
      base = { list: [], version: 0 };
      continue;
    }
    if (!latestRes.ok) return { kind: "error", message: "Segments changed in another tab or window and could not be re-read. Refresh and try again." };
    const latest = (await latestRes.json()) as { version: number; value: unknown };
    base = { list: parseSegments(latest.value), version: latest.version };
  }
  return { kind: "error", message: "Segments kept changing in another tab or window. Refresh and try again." };
}
