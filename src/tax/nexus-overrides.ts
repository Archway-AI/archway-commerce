import { and, asc, eq, sql } from "drizzle-orm";
import { randomUUIDv7 } from "node:crypto";
import { requireVersion } from "../admin/catalog.ts";
import { UserError, WriteError, object, readers, uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { collections, outbox, taxOverrides } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { minorAsNumber, numberAsMinor, shareMinor } from "../money/money.ts";

export type UsNexusRule = {
  stateCode: string;
  stateName: string;
  salesThresholdMinor: number | null;
  orderThreshold: number | null;
  noSalesTax?: boolean;
};

const M100K = 10_000_000;
const M250K = 25_000_000;
const M500K = 50_000_000;

export const US_NEXUS_RULES: readonly UsNexusRule[] = [
  { stateCode: "AL", stateName: "Alabama", salesThresholdMinor: M250K, orderThreshold: null },
  { stateCode: "AK", stateName: "Alaska", salesThresholdMinor: M100K, orderThreshold: 200, noSalesTax: true },
  { stateCode: "AZ", stateName: "Arizona", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "AR", stateName: "Arkansas", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "CA", stateName: "California", salesThresholdMinor: M500K, orderThreshold: null },
  { stateCode: "CO", stateName: "Colorado", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "CT", stateName: "Connecticut", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "DE", stateName: "Delaware", salesThresholdMinor: null, orderThreshold: null, noSalesTax: true },
  { stateCode: "DC", stateName: "District of Columbia", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "FL", stateName: "Florida", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "GA", stateName: "Georgia", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "HI", stateName: "Hawaii", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "ID", stateName: "Idaho", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "IL", stateName: "Illinois", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "IN", stateName: "Indiana", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "IA", stateName: "Iowa", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "KS", stateName: "Kansas", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "KY", stateName: "Kentucky", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "LA", stateName: "Louisiana", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "ME", stateName: "Maine", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "MD", stateName: "Maryland", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "MA", stateName: "Massachusetts", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "MI", stateName: "Michigan", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "MN", stateName: "Minnesota", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "MS", stateName: "Mississippi", salesThresholdMinor: M250K, orderThreshold: null },
  { stateCode: "MO", stateName: "Missouri", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "MT", stateName: "Montana", salesThresholdMinor: null, orderThreshold: null, noSalesTax: true },
  { stateCode: "NE", stateName: "Nebraska", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "NV", stateName: "Nevada", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "NH", stateName: "New Hampshire", salesThresholdMinor: null, orderThreshold: null, noSalesTax: true },
  { stateCode: "NJ", stateName: "New Jersey", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "NM", stateName: "New Mexico", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "NY", stateName: "New York", salesThresholdMinor: M500K, orderThreshold: 100 },
  { stateCode: "NC", stateName: "North Carolina", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "ND", stateName: "North Dakota", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "OH", stateName: "Ohio", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "OK", stateName: "Oklahoma", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "OR", stateName: "Oregon", salesThresholdMinor: null, orderThreshold: null, noSalesTax: true },
  { stateCode: "PA", stateName: "Pennsylvania", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "RI", stateName: "Rhode Island", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "SC", stateName: "South Carolina", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "SD", stateName: "South Dakota", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "TN", stateName: "Tennessee", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "TX", stateName: "Texas", salesThresholdMinor: M500K, orderThreshold: null },
  { stateCode: "UT", stateName: "Utah", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "VT", stateName: "Vermont", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "VA", stateName: "Virginia", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "WA", stateName: "Washington", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "WV", stateName: "West Virginia", salesThresholdMinor: M100K, orderThreshold: 200 },
  { stateCode: "WI", stateName: "Wisconsin", salesThresholdMinor: M100K, orderThreshold: null },
  { stateCode: "WY", stateName: "Wyoming", salesThresholdMinor: M100K, orderThreshold: null },
];

export type NexusStateSummary = {
  stateCode: string;
  stateName: string;
  salesMinor: string;
  orderCount: number;
  salesThresholdMinor: number | null;
  orderThreshold: number | null;
  pctOfThreshold: number;
  status: "exceeded" | "approaching" | "below" | "no_sales_tax";
  noSalesTax: boolean;
};

type StateOrderAgg = {
  state_code: string;
  sales_minor: string;
  order_count: number;
};

export async function readUsNexusThresholds(db: Queryable, orgId: string) {
  const { rows } = await db.execute<StateOrderAgg>(sql`
    SELECT
      upper(coalesce(
        nullif(btrim(shipping_address ->> 'provinceCode'), ''),
        nullif(btrim(shipping_address ->> 'province_code'), ''),
        nullif(btrim(shipping_address ->> 'state'), '')
      )) AS state_code,
      coalesce(sum(total_minor), 0)::text AS sales_minor,
      count(*)::int AS order_count
    FROM base.cm__orders
    WHERE org_id = ${orgId}
      AND status <> 'cancelled'
      AND placed_at >= now() - interval '365 days'
      AND upper(coalesce(
        nullif(btrim(shipping_address ->> 'countryCode'), ''),
        nullif(btrim(shipping_address ->> 'country_code'), ''),
        nullif(btrim(shipping_address ->> 'country'), '')
      )) IN ('US', 'UNITED STATES')
    GROUP BY 1
  `);

  const byState = new Map<string, { salesMinor: bigint; orderCount: number }>();
  for (const row of rows) {
    if (!row.state_code) continue;
    byState.set(row.state_code.trim().toUpperCase(), {
      salesMinor: BigInt(row.sales_minor || "0"),
      orderCount: Number(row.order_count || 0),
    });
  }

  let exceeded = 0;
  let approaching = 0;
  let activeSalesStates = 0;

  const states: NexusStateSummary[] = US_NEXUS_RULES.map((rule) => {
    const agg = byState.get(rule.stateCode) ?? { salesMinor: 0n, orderCount: 0 };
    if (agg.orderCount > 0) activeSalesStates += 1;
    if (rule.noSalesTax) {
      return {
        stateCode: rule.stateCode,
        stateName: rule.stateName,
        salesMinor: agg.salesMinor.toString(),
        orderCount: agg.orderCount,
        salesThresholdMinor: rule.salesThresholdMinor,
        orderThreshold: rule.orderThreshold,
        pctOfThreshold: 0,
        status: "no_sales_tax",
        noSalesTax: true,
      };
    }
    const salesPct = rule.salesThresholdMinor
      ? minorAsNumber(shareMinor(agg.salesMinor, 100n, numberAsMinor(rule.salesThresholdMinor)))
      : 0;
    const orderPct = rule.orderThreshold ? Math.floor((agg.orderCount * 100) / rule.orderThreshold) : 0;
    const pct = Math.max(salesPct, orderPct);
    const hitSales = rule.salesThresholdMinor !== null && agg.salesMinor >= numberAsMinor(rule.salesThresholdMinor);
    const hitOrders = rule.orderThreshold !== null && agg.orderCount >= rule.orderThreshold;
    const status: NexusStateSummary["status"] = hitSales || hitOrders ? "exceeded" : pct >= 80 ? "approaching" : "below";
    if (status === "exceeded") exceeded += 1;
    else if (status === "approaching") approaching += 1;
    return {
      stateCode: rule.stateCode,
      stateName: rule.stateName,
      salesMinor: agg.salesMinor.toString(),
      orderCount: agg.orderCount,
      salesThresholdMinor: rule.salesThresholdMinor,
      orderThreshold: rule.orderThreshold,
      pctOfThreshold: Math.min(999, pct),
      status,
      noSalesTax: false,
    };
  });

  const rank = (s: NexusStateSummary["status"]) => (s === "exceeded" ? 0 : s === "approaching" ? 1 : s === "below" ? 2 : 3);
  const cmpSales = (a: string, b: string) => {
    const av = BigInt(a);
    const bv = BigInt(b);
    return bv > av ? 1 : bv < av ? -1 : 0;
  };
  states.sort((a, b) => rank(a.status) - rank(b.status) || b.pctOfThreshold - a.pctOfThreshold || cmpSales(a.salesMinor, b.salesMinor) || a.stateCode.localeCompare(b.stateCode));

  return {
    windowDays: 365,
    summary: { exceeded, approaching, activeSalesStates, monitored: US_NEXUS_RULES.length },
    states,
  };
}

const COUNTRY_RE = /^[A-Z]{2}$/;

function parseCountry(raw: unknown): string {
  if (typeof raw !== "string" || !COUNTRY_RE.test(raw.trim().toUpperCase())) {
    throw new UserError(400, "countryCode must be a 2-letter ISO country code", { field: ["countryCode"] });
  }
  return raw.trim().toUpperCase();
}

function parseRegion(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new UserError(400, "regionCode must be text", { field: ["regionCode"] });
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  if (trimmed.length > 64 || !/^[A-Z0-9_-]+$/.test(trimmed)) {
    throw new UserError(400, "regionCode must be letters, digits, hyphens, or underscores", { field: ["regionCode"] });
  }
  return trimmed;
}

function parseRateBp(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 10000) {
    throw new UserError(400, "rateBp must be an integer between 0 and 10000 (0.00% to 100.00%)", { field: ["rateBp"] });
  }
  return raw;
}

function parseLabel(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new UserError(400, "label must be text", { field: ["label"] });
  const trimmed = raw.trim();
  if ([...trimmed].length > 120 || /[<>]/.test(trimmed)) {
    throw new UserError(400, "label must be at most 120 characters of plain text", { field: ["label"] });
  }
  return trimmed;
}

export type CreateTaxOverrideInput = {
  kind: "collection" | "shipping";
  countryCode: string;
  regionCode: string | null;
  collectionId: string | null;
  rateBp: number;
  label: string;
  active: boolean;
};

export function createTaxOverrideInput(raw: unknown): CreateTaxOverrideInput {
  const body = object(raw, "body");
  const kind = readers.oneOf("collection", "shipping")(body.kind, "kind");
  const countryCode = parseCountry(body.countryCode);
  const regionCode = parseRegion(body.regionCode);
  const collectionId = kind === "collection" ? uuid(body.collectionId, "collectionId") : null;
  if (kind === "shipping" && body.collectionId !== undefined && body.collectionId !== null && body.collectionId !== "") {
    throw new UserError(400, "Shipping overrides cannot specify collectionId", { field: ["collectionId"] });
  }
  const rateBp = parseRateBp(body.rateBp);
  const label = parseLabel(body.label);
  const active = body.active === undefined ? true : readers.bool(body.active, "active");
  return { kind, countryCode, regionCode, collectionId, rateBp, label, active };
}

export type UpdateTaxOverrideInput = {
  regionCode?: string | null;
  rateBp?: number;
  label?: string;
  active?: boolean;
};

export function updateTaxOverrideInput(raw: unknown): UpdateTaxOverrideInput {
  const body = object(raw, "body");
  const patch: UpdateTaxOverrideInput = {};
  if ("regionCode" in body) patch.regionCode = parseRegion(body.regionCode);
  if ("rateBp" in body) patch.rateBp = parseRateBp(body.rateBp);
  if ("label" in body) patch.label = parseLabel(body.label);
  if ("active" in body) patch.active = readers.bool(body.active, "active");
  if (!Object.keys(patch).length) throw new WriteError(400, "Provide at least one field to update");
  return patch;
}

export async function listTaxOverrides(db: Queryable, orgId: string) {
  const rows = await db
    .select({
      override: taxOverrides,
      collectionTitle: collections.title,
    })
    .from(taxOverrides)
    .leftJoin(collections, and(eq(collections.orgId, taxOverrides.orgId), eq(collections.id, taxOverrides.collectionId)))
    .where(eq(taxOverrides.orgId, orgId))
    .orderBy(asc(taxOverrides.countryCode), asc(taxOverrides.kind), asc(taxOverrides.createdAt));

  return {
    overrides: rows.map(({ override, collectionTitle }) => ({
      id: override.id,
      kind: override.kind,
      countryCode: override.countryCode,
      regionCode: override.regionCode,
      collectionId: override.collectionId,
      collectionTitle: collectionTitle ?? null,
      rateBp: override.rateBp,
      label: override.label,
      active: override.active,
      version: override.version,
      createdAt: override.createdAt.toISOString(),
      updatedAt: override.updatedAt.toISOString(),
    })),
  };
}

export async function createTaxOverride(tx: Tx, orgId: string, input: CreateTaxOverrideInput) {
  let collectionTitle: string | null = null;
  if (input.collectionId) {
    const [col] = await tx
      .select({ id: collections.id, title: collections.title })
      .from(collections)
      .where(and(eq(collections.orgId, orgId), eq(collections.id, input.collectionId)));
    if (!col) throw new UserError(404, "Collection not found", { field: ["collectionId"], code: "NOT_FOUND" });
    collectionTitle = col.title;
  }
  const now = new Date();
  const [row] = await tx
    .insert(taxOverrides)
    .values({
      orgId,
      id: randomUUIDv7(),
      kind: input.kind,
      countryCode: input.countryCode,
      regionCode: input.regionCode,
      collectionId: input.collectionId,
      rateBp: input.rateBp,
      label: input.label,
      active: input.active,
      version: 1,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "shop/update",
    payload: { taxAction: "create_override", overrideId: row.id, kind: row.kind, countryCode: row.countryCode },
  });
  return {
    override: {
      id: row.id,
      kind: row.kind,
      countryCode: row.countryCode,
      regionCode: row.regionCode,
      collectionId: row.collectionId,
      collectionTitle,
      rateBp: row.rateBp,
      label: row.label,
      active: row.active,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}

export async function updateTaxOverride(tx: Tx, orgId: string, id: string, expectedVersion: number, patch: UpdateTaxOverrideInput) {
  const [current] = await tx.select().from(taxOverrides).where(and(eq(taxOverrides.orgId, orgId), eq(taxOverrides.id, id))).for("update");
  if (!current) throw new WriteError(404, "Tax override not found");
  requireVersion(expectedVersion, current.version);
  const now = new Date();
  const [row] = await tx
    .update(taxOverrides)
    .set({
      ...(patch.regionCode !== undefined ? { regionCode: patch.regionCode } : {}),
      ...(patch.rateBp !== undefined ? { rateBp: patch.rateBp } : {}),
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.active !== undefined ? { active: patch.active } : {}),
      version: current.version + 1,
      updatedAt: now,
    })
    .where(and(eq(taxOverrides.orgId, orgId), eq(taxOverrides.id, id)))
    .returning();
  let collectionTitle: string | null = null;
  if (row.collectionId) {
    const [col] = await tx.select({ title: collections.title }).from(collections).where(and(eq(collections.orgId, orgId), eq(collections.id, row.collectionId)));
    collectionTitle = col?.title ?? null;
  }
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "shop/update",
    payload: { taxAction: "update_override", overrideId: row.id, kind: row.kind, countryCode: row.countryCode },
  });
  return {
    override: {
      id: row.id,
      kind: row.kind,
      countryCode: row.countryCode,
      regionCode: row.regionCode,
      collectionId: row.collectionId,
      collectionTitle,
      rateBp: row.rateBp,
      label: row.label,
      active: row.active,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}

export async function deleteTaxOverride(tx: Tx, orgId: string, id: string, expectedVersion: number) {
  const [current] = await tx.select().from(taxOverrides).where(and(eq(taxOverrides.orgId, orgId), eq(taxOverrides.id, id))).for("update");
  if (!current) throw new WriteError(404, "Tax override not found");
  requireVersion(expectedVersion, current.version);
  await tx.delete(taxOverrides).where(and(eq(taxOverrides.orgId, orgId), eq(taxOverrides.id, id)));
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "shop/update",
    payload: { taxAction: "delete_override", overrideId: current.id, kind: current.kind, countryCode: current.countryCode },
  });
  return { deleted: true, id: current.id };
}

export function taxOverrideExecutors(write: Write): Executors {
  return {
    "cm.tax.create_override": write(201, (tx, orgId, p: Params) =>
      createTaxOverride(tx, orgId, createTaxOverrideInput(p.body)),
    ),
    "cm.tax.update_override": write(200, (tx, orgId, p: Params) =>
      updateTaxOverride(tx, orgId, uuid(p.id, "id"), p.expectedVersion as number, updateTaxOverrideInput(p.body)),
    ),
    "cm.tax.delete_override": write(200, (tx, orgId, p: Params) =>
      deleteTaxOverride(tx, orgId, uuid(p.id, "id"), p.expectedVersion as number),
    ),
  };
}
