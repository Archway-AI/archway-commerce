import { createHash, randomUUIDv7 } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { createDiscount, updateDiscount } from "../admin/pricing.ts";
import { discountInput } from "../admin/pricing-input.ts";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError, WriteError, object } from "../admin/input.ts";
import { categoryIdOf } from "../catalog/taxonomy.ts";
import { queueContentEvent } from "../content/common.ts";
import { array, bool, int, str } from "../content/input.ts";
import * as cm from "../db/schema.ts";
import { gid } from "../format.ts";
import { codeHash, parseExpiresOn, parseNote, queueGiftCardEvent } from "../giftcards/store.ts";
import { lockLevels, move, queueLevelEvents, requireStocked } from "../inventory/ledger.ts";
import { termsOf } from "../subscriptions/deferred.ts";
import { createGroup, groupInput, present, readGroups, updateGroup } from "../subscriptions/plans.ts";
import { findRecord, mappedId, saveRecord, type Handler } from "./records.ts";
import { listOfText, resolveProducts } from "./records-content.ts";
import { sameInventoryOptions, variantSourceId } from "./inventory-source.ts";

/** The importer writes a group's own fields only, never which app owns it (plans.ts groupOwner). */
const IMPORTER = { owner: false } as const;

export const importCategory: Handler = async (c, body) => {
  const t = cm.taxonomyCategories;
  const supplied = body.id == null ? null : categoryIdOf(str(body.id, "category.id"));
  const path = str(body.name, "category.name", { max: 1000 }).split(/\s*>\s*/).filter(Boolean);
  const parts = supplied?.split("-") ?? [];
  if (supplied && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(supplied)) throw new UserError(400, "Invalid Shopify taxonomy category", { field: ["data", "id"] });
  let parentId: string | null = null;
  let id: string | undefined;
  let changed = false;
  for (const [i, name] of path.entries()) {
    const actualId = i === path.length - 1 ? supplied : parts.length === path.length ? parts.slice(0, i + 1).join("-") : null;
    const [existing] = await c.db.select().from(t).where(and(eq(t.orgId, c.orgId), actualId
      ? eq(t.id, actualId)
      : and(sql`lower(${t.name}) = lower(${name})`, parentId === null ? isNull(t.parentId) : eq(t.parentId, parentId))))
      .orderBy(t.id).limit(1);
    id = existing?.id ?? actualId ?? "import-" + createHash("sha256").update(path.slice(0, i + 1).join(" > ")).digest("hex").slice(0, 20);
    if (!existing) {
      changed = true;
      if (c.tx) {
        const [row] = await c.tx.insert(t).values({ orgId: c.orgId, id, name, parentId }).onConflictDoNothing().returning();
        if (row) await queueContentEvent(c.tx, c.orgId, "taxonomy_categories/create", { id, name, parentId });
      }
    }
    parentId = id;
  }
  if (!id) throw new UserError(400, "Category name is empty", { field: ["data", "name"] });
  return { action: changed ? "create" : "unchanged", id };
};

export const importInventory: Handler = async (c, body) => {
  const v = cm.variants, p = cm.products, t = cm.locations, l = cm.inventoryLevels;
  const name = str(body.location, "location", { max: 255 });
  const locationRef = body.locationId == null ? null : str(body.locationId, "locationId");
  const sku = body.sku == null ? null : str(body.sku, "sku");
  const ref = body.variantRef == null ? null : str(body.variantRef, "variantRef");
  const productHandle = body.productHandle == null ? null : str(body.productHandle, "productHandle");
  const options = (array(body.options, "options", 3) ?? []).map((x) => {
    const o = object(x, "options");
    return { name: str(o.name, "options.name", { empty: true }), value: str(o.value, "options.value") };
  });
  const onHand = body.onHand;
  if (typeof onHand !== "number" || !Number.isInteger(onHand) || onHand < -2_147_483_648 || onHand > 2_147_483_647) {
    throw new UserError(400, "onHand must be a signed 32-bit integer", { field: ["data", "onHand"] });
  }
  if (!sku && !ref && !productHandle) throw new UserError(400, "Send a variant ID, SKU or product handle");
  const base = () => c.db.select({ id: v.id, handle: p.handle, inventoryTracked: v.inventoryTracked }).from(v)
    .innerJoin(p, and(eq(p.orgId, v.orgId), eq(p.id, v.productId)));
  const unresolved = { action: "skip", detail: "The inventory row has no unique imported variant" } as const;
  const sourceId = ref && variantSourceId(ref);
  if (ref && !sourceId) return unresolved;
  const sourceMatches = sourceId ? await base().where(and(eq(v.orgId, c.orgId),
    inArray(v.shopifyId, [sourceId, gid("ProductVariant", sourceId)]))) : [];
  if (sourceMatches.length > 1 || (sourceMatches[0] && productHandle && sourceMatches[0].handle !== productHandle)) return unresolved;
  const plannedVariant = !c.tx && body.previewPlannedVariant === true;
  if (ref && !sourceMatches.length && !productHandle) return plannedVariant ? { action: "create" } : unresolved;
  const candidates = sourceMatches.length ? sourceMatches : await base().where(and(eq(v.orgId, c.orgId),
    productHandle ? eq(p.handle, productHandle) : undefined, sku ? eq(v.sku, sku) : undefined, ref ? isNull(v.shopifyId) : undefined));
  if (!productHandle && candidates.length > 1) return unresolved;
  let matches = candidates;
  if (!sourceMatches.length && options.length && candidates.length) {
    const vv = cm.variantOptionValues, po = cm.productOptions, ov = cm.productOptionValues;
    const values = await c.db.select({ id: vv.variantId, name: po.name, value: ov.name, position: po.position }).from(vv)
      .innerJoin(po, and(eq(po.orgId, vv.orgId), eq(po.id, vv.optionId)))
      .innerJoin(ov, and(eq(ov.orgId, vv.orgId), eq(ov.id, vv.optionValueId)))
      .where(and(eq(vv.orgId, c.orgId), inArray(vv.variantId, candidates.map((r) => r.id))));
    matches = candidates.filter((r) => {
      const pairs = values.filter((row) => row.id === r.id).sort((a, b) => a.position - b.position);
      return sameInventoryOptions(options, pairs);
    });
  }
  if (matches.length !== 1) return plannedVariant && !candidates.length ? { action: "create" } : unresolved;
  const variant = matches[0];
  if (!variant.inventoryTracked) return { action: "skip", detail: "Inventory tracking is disabled for the variant" };
  const locationId = locationRef ? await mappedId(c.db, c.orgId, "location", locationRef) : undefined;
  let [location] = await c.db.select().from(t).where(and(eq(t.orgId, c.orgId), locationId ? eq(t.id, locationId) : eq(t.name, name))).orderBy(t.id).limit(1);
  const [level] = location ? await c.db.select().from(l).where(and(eq(l.orgId, c.orgId), eq(l.locationId, location.id), eq(l.variantId, variant.id))) : [];
  const result = { action: !level ? "create" : level.onHand === onHand ? "unchanged" : "update" } as const;
  if (!c.tx) return result;
  const tx = c.tx;
  if (!location) {
    const [hasDefault] = await tx.select({ id: t.id }).from(t).where(and(eq(t.orgId, c.orgId), eq(t.isDefault, true)));
    const active = bool(body.locationActive, "locationActive") ?? true;
    [location] = await tx.insert(t).values({ orgId: c.orgId, id: randomUUIDv7(), name, active, isDefault: active && !hasDefault }).returning();
    // The same payload as a location staff create (src/locations/executors.ts): one topic, one shape.
    await queueContentEvent(tx, c.orgId, "locations/create", location);
  }
  if (locationRef && location.id !== locationId) {
    await tx.execute(sql`insert into base.cm__shopify_import_records (org_id, kind, source_id, record_id)
      values (${c.orgId}, 'location', ${locationRef}, ${location.id}) on conflict do nothing`);
  }
  const place = { variantId: variant.id, locationId: location.id };
  const stocked = await requireStocked(tx, c.orgId, [variant.id], ["data", "variantRef"]);
  const levels = await lockLevels(tx, c.orgId, [place], stocked);
  const key = `${place.variantId}|${place.locationId}`;
  const before = levels.get(key)!;
  const delta = onHand - before.onHand;
  if (delta) await move(tx, c.orgId, levels, { ...place, onHand: delta, reason: "correction" });
  if (!level || delta) await queueLevelEvents(tx, c.orgId, levels, [key]);
  return result;
};

// GiftCard exposes a masked code in normal Shopify exports and reads.
// https://shopify.dev/docs/api/admin-graphql/latest/objects/GiftCard
export const importGiftCard: Handler = async (c, body) => {
  const g = cm.giftCards, ledger = cm.giftCardLedger;
  const lastCharacters = str(body.lastCharacters, "lastCharacters", { max: 4 });
  if (!/^[a-z0-9]{4}$/i.test(lastCharacters)) throw new UserError(400, "A gift card needs four trailing letters or digits");
  const digest = body.codeSha256 == null ? null : str(body.codeSha256, "codeSha256", { max: 64 });
  const initial = int(body.initialValueMinor, "initialValueMinor", 1_000_000_000);
  const balance = int(body.balanceMinor, "balanceMinor", 1_000_000_000);
  if (!initial || balance === undefined || balance > initial) throw new UserError(400, "Gift card amounts are invalid");
  const currency = str(body.currency, "currency", { max: 3 });
  const [shop] = await c.db.select({ currency: cm.shops.currency }).from(cm.shops).where(eq(cm.shops.orgId, c.orgId));
  if (currency !== shop?.currency) return { action: "skip", detail: "The gift card currency differs from the shop currency" };
  const expiresAt = parseExpiresOn(body.expiresOn, "expiresOn");
  const enabled = bool(body.enabled, "enabled") ?? true;
  const note = parseNote(body.note, "note");
  if (!c.sourceId && !digest) throw new UserError(400, "A masked gift card needs its Shopify ID");
  const [existing] = c.id || digest ? await c.db.select().from(g).where(and(eq(g.orgId, c.orgId),
    or(c.id ? eq(g.id, c.id) : undefined, digest ? eq(g.codeSha256, digest) : undefined)))
    .orderBy(c.id ? sql`${g.id} = ${c.id} desc` : g.id).limit(1) : [];
  if (existing && existing.issuedBy !== "shopify-import") return { action: "skip", detail: "The code already belongs to a locally issued gift card" };
  if (existing && (existing.initialMinor !== BigInt(initial) || (enabled && existing.status === "disabled"))) {
    return { action: "skip", detail: "An imported gift card's face value and deactivation are permanent" };
  }
  const original = existing ? await c.db.select({ balanceAfterMinor: ledger.balanceAfterMinor }).from(ledger)
    .where(and(eq(ledger.orgId, c.orgId), eq(ledger.giftCardId, existing.id), eq(ledger.refType, "shopify_import")))
    .orderBy(sql`${ledger.kind} = 'redeem' desc`).limit(1) : [];
  if (existing && original[0]?.balanceAfterMinor !== BigInt(balance)) {
    return { action: "skip", detail: "The source balance changed after import. Review the live gift card balance before reconciling it" };
  }
  const changed = existing?.expiresAt?.getTime() !== expiresAt?.getTime() || existing?.note !== note ||
    (existing?.status === "active" && !enabled) || (!!digest && existing?.codeSha256 !== digest);
  return saveRecord(c, existing, changed, async (tx) => {
    const now = new Date();
    if (existing) {
      const [row] = await tx.update(g).set({ expiresAt, note, codeSha256: digest ?? undefined, lastCharacters,
        status: enabled ? existing.status : "disabled", disabledAt: enabled ? null : existing.disabledAt ?? now,
        updatedAt: now, version: sql`${g.version} + 1` }).where(and(eq(g.orgId, c.orgId), eq(g.id, existing.id))).returning();
      await queueGiftCardEvent(tx, existing.status !== row.status ? "gift_cards/disable" : "gift_cards/update", row);
      return row;
    }
    const [legacyId] = await allocateLegacyIds(tx, c.orgId);
    const [row] = await tx.insert(g).values({ orgId: c.orgId, id: randomUUIDv7(), legacyId, codeSha256: digest ?? codeHash(randomUUIDv7()),
      lastCharacters, currency, initialMinor: BigInt(initial), balanceMinor: BigInt(balance), status: enabled ? "active" : "disabled",
      note, expiresAt, disabledAt: enabled ? null : now, issuedBy: "shopify-import" }).returning();
    const ref = { orgId: c.orgId, giftCardId: row.id, refType: "shopify_import", refId: row.id };
    await tx.insert(ledger).values([
      { ...ref, id: randomUUIDv7(), kind: "issue", amountMinor: BigInt(initial), balanceAfterMinor: BigInt(initial), createdAt: new Date(now.getTime() - 1) },
      ...(balance < initial ? [{ ...ref, id: randomUUIDv7(), kind: "redeem" as const, amountMinor: BigInt(balance - initial), balanceAfterMinor: BigInt(balance), createdAt: now }] : []),
    ]);
    await queueGiftCardEvent(tx, "gift_cards/create", row);
    return row;
  });
};

// https://shopify.dev/docs/api/admin-graphql/latest/input-objects/SellingPlanGroupInput
export const importSellingPlanGroup: Handler = async (c, body) => {
  const t = cm.sellingPlanGroups, v = cm.variants;
  const name = str(body.name, "name");
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).orderBy(t.id).limit(2), t.id, eq(t.name, name));
  const [current] = existing ? await readGroups(c.db, c.orgId, { groupId: existing.id }) : [];
  const old = current ? present(current) : undefined;
  const productRefs = listOfText(body.productRefs, "products"), variantRefs = listOfText(body.variantRefs, "productVariants");
  const productIds = await resolveProducts(c, productRefs);
  const variantIds = variantRefs.length ? (await c.db.select({ id: v.id }).from(v)
    .where(and(eq(v.orgId, c.orgId), inArray(v.shopifyId, variantRefs)))).map(({ id }) => id).sort() : [];
  const missing = productIds.length < new Set(productRefs).size || variantIds.length < new Set(variantRefs).size;
  if (missing && c.tx) return { action: "skip", detail: "A product or variant offered by the selling plan was not imported" };
  try {
    const plans = (array(body.sellingPlans, "sellingPlans") ?? []).map((raw) => {
      const p = object(raw, "sellingPlans");
      const value = p.adjustmentType === "percentage"
        ? int(p.adjustmentValue, `Selling plan ${JSON.stringify(p.name)} percentage`, 100)
        : p.adjustmentValue;
      // Only SellingPlanInput's own fields: groupInput refuses the record's flat billing/delivery/adjustment names.
      return { name: p.name, description: p.description, options: p.options, trialDays: p.trialDays, id: old?.plans.find((x) => x.name === p.name)?.id,
        billing: { interval: typeof p.billingInterval === "string" ? p.billingInterval.toUpperCase() : p.billingInterval, intervalCount: p.billingIntervalCount },
        delivery: { interval: typeof p.deliveryInterval === "string" ? p.deliveryInterval.toUpperCase() : p.deliveryInterval, intervalCount: p.deliveryIntervalCount },
        adjustment: { type: p.adjustmentType, value } };
    });
    const patch = groupInput({ name: body.name, appName: body.appName, options: body.options, plans, productIds, variantIds }, true);
    const oldPlans = old?.plans.map(({ id, name, description, options, trialDays, billing, adjustment }, i) => {
      const terms = termsOf(current!.plans[i]!);
      return { id, name, description, options, position: i, trialDays, billing: terms ? null : billing, terms, adjustment };
    });
    const changed = !old || missing || old.name !== patch.name || old.appName !== patch.appName || !isDeepStrictEqual(old.options, patch.options) ||
      !isDeepStrictEqual(oldPlans, patch.plans) || !isDeepStrictEqual([...old.productIds].sort(), [...productIds].sort()) ||
      !isDeepStrictEqual([...old.variantIds].sort(), variantIds);
    return await saveRecord(c, existing, changed, (tx) => existing ? updateGroup(tx, c.orgId, existing.id, existing.version, patch, IMPORTER) : createGroup(tx, c.orgId, patch, IMPORTER));
  } catch (e) {
    if (!(e instanceof WriteError)) throw e;
    return { action: "skip", detail: e.message };
  }
};

async function discountCollections(c: Parameters<Handler>[0], refs: string[]) {
  const table = cm.collections;
  const ids = [];
  for (const ref of refs) {
    const mapped = await mappedId(c.db, c.orgId, "collection", ref);
    const [row] = await c.db.select({ id: table.id }).from(table).where(and(eq(table.orgId, c.orgId), mapped ? eq(table.id, mapped) : eq(table.handle, ref)));
    if (row) ids.push(row.id);
  }
  return ids;
}

export const importDiscount: Handler = async (c, body) => {
  const t = cm.discountCodes;
  const productRefs = listOfText(body.productRefs, "productRefs");
  const collectionRefs = listOfText(body.collectionRefs, "collectionRefs");
  const getProductRefs = listOfText(body.getProductRefs, "getProductRefs");
  const getCollectionRefs = listOfText(body.getCollectionRefs, "getCollectionRefs");
  if ((productRefs.length && collectionRefs.length) || (getProductRefs.length && getCollectionRefs.length)) {
    return { action: "skip", detail: "Archway supports one discount scope per rule" };
  }
  const productIds = await resolveProducts(c, productRefs);
  const collectionIds = await discountCollections(c, collectionRefs);
  const getProductIds = await resolveProducts(c, getProductRefs);
  const getCollectionIds = await discountCollections(c, getCollectionRefs);
  const missing = productIds.length < new Set(productRefs).size || collectionIds.length < new Set(collectionRefs).size ||
    getProductIds.length < new Set(getProductRefs).size || getCollectionIds.length < new Set(getCollectionRefs).size;
  if (missing && c.tx) return { action: "skip", detail: "A discount product or collection was not imported" };
  const scoped = productRefs.length || collectionRefs.length;
  const patch = discountInput({ ...body, productIds, collectionIds, getProductIds, getCollectionIds,
    appliesTo: productRefs.length ? "products" : collectionRefs.length ? "collections" : "all",
    getAppliesTo: getProductRefs.length ? "products" : getCollectionRefs.length ? "collections" : "all",
    class: body.class ?? (body.kind === "free_shipping" ? "shipping" : body.kind === "buy_x_get_y" || scoped ? "product" : "order") },
    // The references resolved above and the export's envelope stay on the record.
    { allow: ["ref", "sourceId", "status", "warnings", "productRefs", "collectionRefs", "getProductRefs", "getCollectionRefs"] });
  const natural = patch.method === "automatic"
    ? and(eq(t.method, "automatic"), eq(t.title, str(patch.title, "title")))!
    : eq(t.code, str(patch.code, "code"));
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).orderBy(t.id).limit(1), t.id, natural);
  if (existing && (existing.kind !== patch.kind || existing.code !== patch.code || existing.method !== patch.method)) {
    return { action: "skip", detail: "The discount method, code or type changed. Deactivate the previous discount before importing a replacement" };
  }
  const { combinesWith, ...columns } = patch;
  const changed = !existing || missing || Object.entries(columns).some(([key, value]) => {
    if (value === undefined || (key === "currency" && value === null && patch.minSubtotalMinor)) return false;
    const before = existing[key as keyof typeof existing];
    if (Array.isArray(value) && Array.isArray(before)) return !isDeepStrictEqual([...value].sort(), [...before].sort());
    if (key === "percentOff") return Number(value) !== Number(before);
    return !isDeepStrictEqual(value, before);
  }) || (combinesWith?.product !== undefined && combinesWith.product !== existing.combinesWithProduct) ||
    (combinesWith?.order !== undefined && combinesWith.order !== existing.combinesWithOrder) ||
    (combinesWith?.shipping !== undefined && combinesWith.shipping !== existing.combinesWithShipping);
  return saveRecord(c, existing, changed, (tx) => existing ? updateDiscount(tx, c.orgId, existing.id, existing.version, patch) : createDiscount(tx, c.orgId, patch));
};
