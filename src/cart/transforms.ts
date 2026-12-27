import { createHash } from "node:crypto";
import type { Queryable } from "../db/client.ts";
import type { Attribute, OrderLineComponent } from "../db/schema.ts";
import { applyCartTransforms, type CartTransformOperation, type PendingFunctionRun } from "../functions/apply.ts";
import { CART_TRANSFORM_TARGET } from "../functions/targets.ts";
import { presentLine } from "../markets/apply.ts";
import { readFixedPrices } from "../markets/store.ts";
import { allocateByWeight } from "../money/allocate.ts";
import { multiplyMinor, shareMinorRounded, sumMinor } from "../money/money.ts";
import { PricingError } from "../pricing/engine.ts";
import type { priceSnapshot } from "./cart.ts";
import { priceCart, type PriceLine } from "./pricing.ts";
import { readTransformItems, type Line, type PricingVariant, type TransformVariant } from "./store.ts";

type Snapshot<V extends PricingVariant = PricingVariant> = ReturnType<typeof priceSnapshot<V>>;
type Projected<V extends PricingVariant> = Snapshot<V | TransformVariant> & {
  transformRuns: PendingFunctionRun[];
  transformBlocked: boolean;
};

export function functionInputs(orgId: string, s: Snapshot) {
  return {
    orgId, cart: s.cart, entries: s.entries, priceLines: s.priceLines, basePricing: s.pricing,
    discounts: s.discounts, priceContext: s.priceContext,
    presentmentCurrencyRate: s.inputs.presentment?.rateText ?? "1.0",
    verifiedCustomer: s.inputs.verifiedCustomer, functions: s.inputs.functions, shopTimeZone: s.inputs.shopTimeZone, shopDomain: s.inputs.shopDomain,
  };
}

// Read all merchandise referenced by the guests in one tenant-scoped query. A merge
// needs the parent's catalog and tax data. An expansion needs current component
// prices (including market overrides and schedules) for the allocation weights.
async function merchandise(db: Queryable, orgId: string, s: Snapshot, operations: CartTransformOperation[]) {
  const ids = new Set(operations.flatMap(op => op.kind === "linesMerge" ? [op.parentVariantId]
    : op.kind === "lineExpand" ? op.items.map(i => i.variantId) : []));
  const catalog = new Map<string, { variant: TransformVariant; unitMinor: bigint }>();
  if (!ids.size) return catalog;
  const [{ variants }] = await readTransformItems(db, orgId, s.cart.id, [...ids]);
  const available = variants.filter(v => v.status === "active" && v.currency === s.inputs.shopCurrency && !v.isGiftCard && !v.hasComponents);
  if (!available.length) return catalog;
  const market = s.inputs.presentment;
  if (market) {
    const prices = await readFixedPrices(db, orgId, market.marketId, available.map(v => v.id));
    s.inputs = { ...s.inputs, presentment: { ...market, fixed: new Map([...market.fixed, ...prices]) } };
  }
  const lines = available.map(v => {
    const priceMinor = BigInt(v.priceMinor);
    const scheduled = v.scheduled.map(p => ({ ...p, priceMinor: BigInt(p.priceMinor) }));
    const p = s.inputs.presentment;
    const amount = p ? presentLine(p, v.id, { priceMinor, scheduled, compareAtMinor: null }) : { unitMinor: priceMinor, scheduled };
    return { id: v.id, quantity: 1, requiresShipping: false, ...amount };
  });
  const prices = priceCart(lines, [], s.cart.currency, { now: s.priceContext.now });
  available.forEach((variant, i) => catalog.set(variant.legacyId, { variant, unitMinor: prices.lines[i].unitMinor }));
  return catalog;
}

type Part = { variant: PricingVariant; unitMinor: bigint; quantity: number; attributes: Attribute[] };
type Entry<V extends PricingVariant> = Snapshot<V>["entries"][number];
type Row<V extends PricingVariant> = { entry: Entry<V>; price: PriceLine; unitMinor: bigint; parts?: Part[] };

function display<V extends PricingVariant>(variant: V, op: CartTransformOperation) {
  return {
    ...variant,
    ...(op.title ? { title: op.title, product: { ...variant.product, title: op.title } } : {}),
    ...(op.imageUrl ? { image: { id: null, imageLegacyId: null, url: op.imageUrl, altText: null, width: null, height: null } } : {}),
  };
}

const limit = 9_223_372_036_854_775_807n;
const validAmount = (unit: bigint, quantity: number) => unit >= 0n && multiplyMinor(unit, BigInt(quantity)) <= limit;

function bundle<V extends PricingVariant>(line: Line, parent: V, parts: Part[], base: bigint,
  op: Exclude<CartTransformOperation, { kind: "lineUpdate" }>): Row<V> | null {
  if (!parts.length || parts.some(p => p.variant.isGiftCard ||
      p.quantity * line.quantity > 2_147_483_647)) return null;
  const requiresShipping = parts.some(p => p.variant.requiresShipping);
  const weightGrams = parts.reduce((sum, p) => sum + (p.variant.requiresShipping ? p.quantity * p.variant.weightGrams : 0), 0);
  if (weightGrams > 2_147_483_647) return null;
  const unitMinor = shareMinorRounded(base, BigInt(10_000 - (op.percentageDecreaseBps ?? 0)), 10_000n);
  if (!validAmount(unitMinor, line.quantity)) return null;
  const needs = new Map<string, number>();
  for (const { variant, quantity } of parts) needs.set(variant.id, (needs.get(variant.id) ?? 0) + quantity);
  const available = (v: PricingVariant) => !v.inventoryTracked || v.inventoryPolicy === "continue" ||
    !("available" in v) || Number(v.available) >= needs.get(v.id)!;
  const components: OrderLineComponent[] = parts.map(({ variant: v, quantity, attributes }) => ({
    variantId: v.id, productId: v.productId, productTitle: v.product.title, variantTitle: v.title,
    sku: v.sku, quantity, tracked: v.inventoryTracked, requiresShipping: v.requiresShipping,
    ...(attributes.length ? { attributes } : {}),
  }));
  const projected: Line = { ...line, transform: { title: op.title, imageUrl: op.imageUrl, components,
    ...(op.kind === "linesMerge" ? { mergedFrom: op.lines } : {}) } };
  const discountable = parent.discountable && line.discountable !== false && parts.every(p => p.variant.discountable);
  const variant = { ...display(parent, op), requiresShipping, weightGrams, discountable,
    inventoryTracked: true, inventoryPolicy: "deny" as const, available: parts.every(p => available(p.variant)) ? "1" : "0",
    components: parts.map(p => ({ quantity: p.quantity, variant: p.variant, weightMinor: p.unitMinor, attributes: p.attributes,
      requiresShipping: p.variant.requiresShipping, availableForSale: available(p.variant) })) };
  return { entry: { line: projected, variant, plan: null }, unitMinor, parts,
    price: { id: line.id, quantity: line.quantity, unitMinor, productId: parent.productId, collectionIds: parent.collectionIds,
      requiresShipping, weightGrams, discountable, giftCard: false } };
}

// A merge can consume part of a line. Give the derived parent a stable, separate
// key so removing the bundle never removes the unconsumed units of a source.
function mergeId(op: Extract<CartTransformOperation, { kind: "linesMerge" }>) {
  const hex = createHash("sha256").update(JSON.stringify([op.functionId, op.parentVariantId, op.lines])).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "8" + hex.slice(13, 16), "a" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

function project<V extends PricingVariant>(op: CartTransformOperation, rows: Map<string, Row<V>>,
  catalog: Awaited<ReturnType<typeof merchandise>>): Row<V | TransformVariant> | null {
  if (op.kind === "linesMerge") {
    const target = catalog.get(op.parentVariantId);
    if (!target) return null;
    const parts: Part[] = [];
    for (const { lineId, quantity } of op.lines) {
      const row = rows.get(lineId);
      if (!row || row.entry.line.quantity < quantity || row.entry.line.discountable === false || isBundle(row.entry.variant)) return null;
      parts.push({ variant: row.entry.variant, quantity, attributes: row.entry.line.attributes, unitMinor: row.unitMinor });
    }
    const line = { ...rows.get(op.lines[0].lineId)!.entry.line, id: mergeId(op), quantity: 1,
      variantId: target.variant.id, attributes: op.attributes };
    return bundle(line, target.variant, parts, partSum(parts), op);
  }
  const row = rows.get(op.lineId);
  if (!row || row.entry.variant.isGiftCard || !row.entry.line.quantity) return null;
  const { line, variant } = row.entry;
  if (op.kind === "lineUpdate") {
    const unitMinor = op.unitMinor ?? row.unitMinor;
    if (!validAmount(unitMinor, line.quantity)) return null;
    return { entry: { ...row.entry, line: { ...line, transform: { title: op.title, imageUrl: op.imageUrl } }, variant: display(variant, op) },
      unitMinor, price: op.unitMinor === undefined ? row.price : { ...row.price, unitMinor, scheduled: [] } };
  }
  if (isBundle(variant)) return null;
  const parts: Part[] = [];
  for (const item of op.items) {
    const target = catalog.get(item.variantId);
    if (!target) return null;
    parts.push({ ...item, variant: target.variant, unitMinor: item.unitMinor ?? target.unitMinor });
  }
  return bundle(line, variant, parts, op.items[0]?.unitMinor == null ? row.unitMinor : partSum(parts), op);
}

function isBundle(v: PricingVariant) {
  return ("hasComponents" in v && v.hasComponents) || ("components" in v && Array.isArray(v.components) && v.components.length);
}

function partSum(parts: Part[]) {
  return sumMinor(parts.map(p => multiplyMinor(p.unitMinor, BigInt(p.quantity))));
}

// A bundle can span several shipping profiles. Keep a single price and discount
// target, but rate each profile on its own components, exactly once per parent.
function rateParts(line: Line, unitMinor: bigint, parts: Part[], profiles: Record<string, string> | undefined) {
  const weights = parts.map(p => multiplyMinor(p.unitMinor, BigInt(p.quantity)));
  const amounts = allocateByWeight(unitMinor, weights.some(w => w > 0n) ? weights : weights.map(() => 1n));
  const groups = new Map<string, PriceLine>();
  parts.forEach(({ variant, quantity }, i) => {
    if (!variant.requiresShipping) return;
    const profile = profiles?.[variant.productId] ?? "";
    const previous = groups.get(profile);
    groups.set(profile, {
      id: line.id, productId: variant.productId, quantity: line.quantity, requiresShipping: true,
      weightGrams: (previous?.weightGrams ?? 0) + variant.weightGrams * quantity,
      unitMinor: sumMinor([previous?.unitMinor ?? 0n, amounts[i]]),
    });
  });
  return [...groups.values()];
}

// Every guest sees the same pre-discount snapshot. Operations have already been
// ordered and deconflicted by the runtime. If a referenced product was withdrawn,
// reject the whole result of that guest, retaining other apps' independent work.
export async function transformSnapshot<V extends PricingVariant>(db: Queryable, orgId: string, s: Snapshot<V>): Promise<Projected<V>> {
  const unchanged: Projected<V> = { ...s, transformRuns: [], transformBlocked: false };
  if (!s.inputs.functions.some(f => f.target === CART_TRANSFORM_TARGET)) return unchanged;
  const { operations, runs, blocked } = await applyCartTransforms(functionInputs(orgId, s));
  unchanged.transformRuns = runs;
  unchanged.transformBlocked = blocked;
  if (!operations.length) return unchanged;
  const catalog = await merchandise(db, orgId, s, operations);
  const rows = new Map(s.entries.map((entry, i) => [entry.line.id, { entry, price: s.priceLines[i], unitMinor: s.pricing.lines[i].unitMinor }]));
  const projected = operations.map(op => ({ op, row: project(op, rows, catalog) }));
  const rejected = new Set(projected.filter(p => !p.row).map(p => p.op.functionId));
  const fail = (op: CartTransformOperation) => {
    const run = runs.find(r => r.functionId === op.functionId);
    if (run) {
      run.status = "failure";
      run.errorCode = "INVALID_OUTPUT";
      run.errorMessage = "The transformation contains invalid or unavailable merchandise, quantities or amounts.";
    }
    if (op.blockOnFailure) unchanged.transformBlocked = true;
  };
  const replacements = new Map<string, Row<V | TransformVariant>>();
  const merged = new Map<string, Row<V | TransformVariant>>();
  const used = new Map<string, number>();
  for (const { op, row } of projected) {
    if (!row || rejected.has(op.functionId)) {
      fail(op);
    } else if (op.kind === "linesMerge") {
      merged.set(op.lines[0].lineId, row);
      for (const part of op.lines) used.set(part.lineId, part.quantity);
    } else replacements.set(op.lineId, row);
  }
  if (!replacements.size && !merged.size) return unchanged;
  const shipping = s.priceContext.shipping;
  const profiles = { ...shipping?.productProfiles };
  for (const { variant } of catalog.values()) {
    if (variant.shippingProfileId) profiles[variant.productId] = variant.shippingProfileId;
  }
  const shippingParts = new Map<string, PriceLine[]>();
  const entries: Projected<V>["entries"] = [];
  const priceLines: PriceLine[] = [];
  const add = ({ entry, price, parts }: Row<V | TransformVariant>) => {
    if (parts) shippingParts.set(entry.line.id, rateParts(entry.line, price.unitMinor, parts, profiles));
    entries.push(entry);
    priceLines.push(price);
  };
  for (const [id, row] of rows) {
    const parent = merged.get(id);
    if (parent) add(parent);
    const consumed = used.get(id);
    if (!consumed) add(replacements.get(id) ?? row);
    else {
      const quantity = row.entry.line.quantity - consumed;
      if (quantity > 0) add({ entry: { ...row.entry, line: { ...row.entry.line, quantity } }, price: { ...row.price, quantity }, unitMinor: row.unitMinor });
    }
  }
  try {
    const priceContext = shipping && shippingParts.size
      ? { ...s.priceContext, shipping: { ...shipping, productProfiles: profiles }, shippingParts } : s.priceContext;
    // Title and image changes preserve every engine input, including scheduled prices.
    const pricing = !merged.size && priceLines.every((line, i) => line === s.priceLines[i])
      ? s.pricing : priceCart(priceLines, s.discounts, s.cart.currency, priceContext);
    return { ...unchanged, inputs: s.inputs, entries, priceLines, pricing, priceContext };
  } catch (error) {
    if (!(error instanceof PricingError)) throw error;
    for (const op of operations) fail(op);
    return unchanged;
  }
}
