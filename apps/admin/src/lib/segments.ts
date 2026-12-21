import type { CustomerSummary } from "./engine-types.ts";

export const FILTERS = {
  tag: { label: "Customer tag", ops: ["has", "not_has"] },
  email_marketing_state: { label: "Email marketing status", ops: ["eq", "in"] },
  sms_marketing_state: { label: "SMS marketing status", ops: ["eq"] },
  tax_exempt: { label: "Tax exempt", ops: ["eq"] },
  orders_count: { label: "Orders", ops: ["gte", "lte", "eq"] },
  amount_spent_minor: { label: "Amount spent (minor units)", ops: ["gte", "lte"] },
  last_order_days_ago: { label: "Days since last order", ops: ["lte", "gte"] },
  country_code: { label: "Country code", ops: ["eq"] },
  created_after: { label: "Created after", ops: ["eq"] },
  created_before: { label: "Created before", ops: ["eq"] },
  search: { label: "Name or email", ops: ["contains"] },
} as const;

export const OPERATORS = {
  has: "has", not_has: "does not have", eq: "is", in: "is one of", gte: "at least", lte: "at most", contains: "contains",
} as const;

export type Predicate = {
  field: keyof typeof FILTERS;
  op: keyof typeof OPERATORS;
  value: string | number | boolean | string[];
};

export type QueryAst = {
  combinator: "all" | "any";
  predicates: (Predicate | QueryAst)[];
};

export type SegmentDraft = { name: string; description: string | null; queryAst: QueryAst };
export type CustomerSegment = Omit<SegmentDraft, "queryAst"> & { id: string; version: number; queryAst: QueryAst | null };
export type SegmentPage = { customers: CustomerSummary[]; total: number };

export function group(predicate: Predicate): QueryAst {
  return { combinator: "all", predicates: [predicate] };
}

export const SEGMENT_TEMPLATES: SegmentDraft[] = [
  {
    name: "Email subscribers",
    description: "Customers who opted in to email marketing.",
    queryAst: group({ field: "email_marketing_state", op: "eq", value: "subscribed" }),
  },
  {
    name: "Repeat buyers",
    description: "Customers who placed at least two orders.",
    queryAst: group({ field: "orders_count", op: "gte", value: 2 }),
  },
  {
    name: "Unsubscribed customers",
    description: "Customers who opted out of email marketing.",
    queryAst: group({ field: "email_marketing_state", op: "eq", value: "unsubscribed" }),
  },
  {
    name: "VIP tagged customers",
    description: "Customers with the vip tag.",
    queryAst: group({ field: "tag", op: "has", value: "vip" }),
  },
];

export function summarizeQuery(query: QueryAst | null): string {
  if (!query) return "Definition hidden";
  return query.predicates.map((item) => {
    if ("predicates" in item) return `(${summarizeQuery(item)})`;
    const op = item.field.startsWith("created_") ? "" : ` ${OPERATORS[item.op]}`;
    const value = Array.isArray(item.value) ? item.value.join(", ") : String(item.value);
    return `${FILTERS[item.field].label}${op} ${item.field.endsWith("_state") ? value.replaceAll("_", " ") : value}`;
  }).join(query.combinator === "all" ? " AND " : " OR ");
}

const API = "/api/admin/customer-segments";
export const PAGE_SIZE = 25;

export async function loadMembers(
  target: { id: string } | { queryAst: QueryAst },
  offset: number,
  signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<SegmentPage> {
  const query = new URLSearchParams({ redacted: "false", first: String(PAGE_SIZE), offset: String(offset) });
  const response = "id" in target
    ? await send(`${API}/${encodeURIComponent(target.id)}/members?${query}`, { cache: "no-store", signal })
    : await send(`${API}/preview?${query}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(target), signal,
      });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Could not load matching customers.");
  return data;
}

type Change = { kind: "save"; draft: SegmentDraft; before: CustomerSegment | null } | { kind: "delete"; before: CustomerSegment };
type Result = { kind: "approval" } | { kind: "saved"; segment: CustomerSegment } | { kind: "deleted" };

export async function saveSegmentChange(change: Change, send: typeof fetch = fetch): Promise<Result> {
  const { before } = change;
  const response = await send(before ? `${API}/${encodeURIComponent(before.id)}` : API, {
    method: change.kind === "delete" ? "DELETE" : before ? "PATCH" : "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...(change.kind === "save" ? change.draft : {}),
      ...(before ? { expectedVersion: before.version } : {}),
    }),
  });
  if (response.status === 202) return { kind: "approval" };
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? "Could not save this segment.");
  if (change.kind === "delete") return { kind: "deleted" };
  if (!data?.segment) throw new Error("Refresh to check the saved segment.");
  return { kind: "saved", segment: data.segment };
}
