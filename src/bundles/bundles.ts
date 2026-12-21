// Fixed bundles (Shopify's bundle model): a bundle product whose variants are made of component variants with quantities. A bundle holds no stock;
// selling one reserves, commits and releases its components' stock in the inventory ledger (src/checkout/start.ts expands it), and its
// availability is the minimum over its components (base.cm__variant_sellable). The bundle's own variants are created through the same code as any
// product's (createProduct, createVariant), so the storefront sees an ordinary product with `requiresComponents` and `components`.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { createProduct, deleteProduct, lockProduct, requireVersion, updateProduct } from "../admin/catalog.ts";
import { userError, WriteError } from "../admin/input.ts";
import { createVariant } from "../admin/variants.ts";
import type { Db, Tx } from "../db/client.ts";
import { bundleComponents, orderLines, outbox, productOptions, productOptionValues, products, variantOptionValues, variants } from "../db/schema.ts";
import { gid } from "../format.ts";
import type { ComponentInput, bundleCreateInput, bundleUpdateInput } from "./input.ts";

const MAX_VARIANTS = 100;
const DEFAULT_TITLE = "Default Title";

type Part = { variantId: string; quantity: number; priceMinor: bigint };
type Row = { options: { name: string; value: string }[]; title: string; parts: Part[] };

/** The product, its options and its variants' picks, for each component product. */
async function loadComponentProducts(tx: Tx, orgId: string, ids: string[]) {
  const prods = await tx.select().from(products).where(and(eq(products.orgId, orgId), inArray(products.id, ids)));
  const options = await tx.select().from(productOptions).where(and(eq(productOptions.orgId, orgId), inArray(productOptions.productId, ids))).orderBy(asc(productOptions.position));
  const optionIds = options.map((o) => o.id);
  const values = optionIds.length ? await tx.select().from(productOptionValues).where(and(eq(productOptionValues.orgId, orgId), inArray(productOptionValues.optionId, optionIds))) : [];
  const vs = await tx.select().from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.productId, ids)));
  const picks = vs.length ? await tx.select().from(variantOptionValues).where(and(eq(variantOptionValues.orgId, orgId), inArray(variantOptionValues.variantId, vs.map((v) => v.id)))) : [];
  const nested = vs.length ? new Set((await tx.selectDistinct({ id: bundleComponents.bundleVariantId }).from(bundleComponents)
    .where(and(eq(bundleComponents.orgId, orgId), inArray(bundleComponents.bundleVariantId, vs.map((v) => v.id))))).map((r) => r.id)) : new Set<string>();
  const valueName = new Map(values.map((v) => [v.id, v.name]));
  return new Map(prods.map((p) => {
    const own = options.filter((o) => o.productId === p.id).map((o) => ({ ...o, values: [...new Set(values.filter((v) => v.optionId === o.id).map((v) => v.name))] }));
    const pvs = vs.filter((v) => v.productId === p.id).map((v) => ({
      ...v, nested: nested.has(v.id),
      pick: new Map(picks.filter((k) => k.variantId === v.id).map((k) => [k.optionId, valueName.get(k.optionValueId)!])),
    }));
    return [p.id, { product: p, options: own, variants: pvs }] as const;
  }));
}

/** Works out the bundle's own options and the variants they make, each with the component variants it is made of. */
export async function planBundle(tx: Tx, orgId: string, comps: ComponentInput[]): Promise<{ optionNames: string[]; rows: Row[] }> {
  const loaded = await loadComponentProducts(tx, orgId, [...new Set(comps.map((c) => c.productId))]);
  const bundleOptions = new Map<string, string[]>();
  type Mapped = { optionId: string; name: string };
  const perComponent = comps.map((c, i) => {
    const entry = loaded.get(c.productId);
    const at = (...rest: (string | number)[]) => ["components", i, ...rest];
    if (!entry) throw userError(404, at("productId"), "The component product was not found", "PRODUCT_NOT_FOUND");
    if (entry.variants.some((v) => v.nested)) throw userError(409, at("productId"), "A bundle cannot contain another bundle", "INVALID");
    if (!entry.variants.length) throw userError(409, at("productId"), "The component product has no variants", "INVALID");
    const mapped: Mapped[] = [];
    const fixed = new Map<string, string>();
    for (const [j, s] of c.optionSelections.entries()) {
      const option = entry.options.find((o) => o.id === s.componentOptionId);
      if (!option) throw userError(400, at("optionSelections", j, "componentOptionId"), "The option does not belong to the component product", "INVALID");
      const unknown = s.values.find((v) => !option.values.includes(v));
      if (unknown !== undefined) throw userError(400, at("optionSelections", j, "values"), `${option.name} has no value "${unknown}"`, "INVALID");
      const shared = bundleOptions.get(s.name);
      if (shared && (shared.length !== s.values.length || shared.some((v) => !s.values.includes(v)))) {
        throw userError(400, at("optionSelections", j, "values"), `The bundle option "${s.name}" must list the same values for every component`, "INVALID");
      }
      bundleOptions.set(s.name, shared ?? [...new Set(s.values)]);
      mapped.push({ optionId: option.id, name: s.name });
    }
    for (const option of entry.options) {
      if (mapped.some((m) => m.optionId === option.id)) continue;
      if (option.values.length > 1) throw userError(400, at("optionSelections"), `Map the option "${option.name}" of ${entry.product.title} to a bundle option`, "INVALID");
      fixed.set(option.id, option.values[0]);
    }
    return { c, entry, mapped, fixed };
  });

  const names = [...bundleOptions.keys()];
  const tuples = names.reduce<Map<string, string>[]>((acc, name) => acc.flatMap((t) => bundleOptions.get(name)!.map((v) => new Map(t).set(name, v))), [new Map()]);
  if (tuples.length > MAX_VARIANTS) throw userError(400, ["components"], `A bundle may have at most ${MAX_VARIANTS} variants; these options make ${tuples.length}`, "INVALID");

  const rows: Row[] = tuples.map((t) => {
    const parts = new Map<string, Part>();
    for (const { c, entry, mapped, fixed } of perComponent) {
      const wanted = new Map(fixed);
      for (const m of mapped) wanted.set(m.optionId, t.get(m.name)!);
      const hits = entry.variants.filter((v) => [...wanted].every(([optionId, value]) => v.pick.get(optionId) === value));
      const [hit] = hits;
      if (hits.length !== 1) {
        throw userError(400, ["components"], hits.length ? `${entry.product.title} has ${hits.length} variants for this; map its options to the bundle's` : `${entry.product.title} has no variant for ${[...t].map(([n, v]) => `${n}: ${v}`).join(", ")}`, "INVALID");
      }
      const before = parts.get(hit.id);
      parts.set(hit.id, { variantId: hit.id, quantity: (before?.quantity ?? 0) + c.quantity, priceMinor: hit.priceMinor });
    }
    const options = names.map((name) => ({ name, value: t.get(name)! }));
    return { options, title: options.length ? options.map((o) => o.value).join(" / ") : DEFAULT_TITLE, parts: [...parts.values()] };
  });
  return { optionNames: names, rows };
}

const worth = (parts: Part[]) => parts.reduce((sum, p) => sum + p.priceMinor * BigInt(p.quantity), 0n);

async function storeParts(tx: Tx, orgId: string, bundleVariantId: string, parts: Part[]) {
  await tx.delete(bundleComponents).where(and(eq(bundleComponents.orgId, orgId), eq(bundleComponents.bundleVariantId, bundleVariantId)));
  await tx.insert(bundleComponents).values(parts.map((p, position) => ({ orgId, bundleVariantId, componentVariantId: p.variantId, quantity: p.quantity, position })));
}

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "bundle";

async function queueBundle(tx: Tx, orgId: string, verb: "create" | "update" | "delete", product: { id: string; legacyId: bigint; handle: string; title: string }, variantIds: string[]) {
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic: `bundles/${verb}`,
    payload: { id: Number(product.legacyId), handle: product.handle, title: product.title, admin_graphql_api_id: gid("Product", product.legacyId), variant_ids: variantIds },
  });
}

/** The bundle product with its variants, each with its components and what can be sold of it now. */
export async function readBundle(db: Db | Tx, orgId: string, productId: string) {
  const [product] = await db.select().from(products).where(and(eq(products.orgId, orgId), eq(products.id, productId)));
  if (!product) throw new WriteError(404, "Bundle not found");
  const vs = await db.select().from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId))).orderBy(asc(variants.position));
  const comps = vs.length ? await db.select({
    bundleVariantId: bundleComponents.bundleVariantId, variantId: bundleComponents.componentVariantId, quantity: bundleComponents.quantity, position: bundleComponents.position,
    title: variants.title, sku: variants.sku, legacyId: variants.legacyId, productId: variants.productId,
  }).from(bundleComponents).innerJoin(variants, and(eq(variants.orgId, bundleComponents.orgId), eq(variants.id, bundleComponents.componentVariantId)))
    .where(and(eq(bundleComponents.orgId, orgId), inArray(bundleComponents.bundleVariantId, vs.map((v) => v.id)))).orderBy(asc(bundleComponents.position)) : [];
  if (!comps.length) throw new WriteError(404, "Bundle not found");
  const { rows } = await db.execute<{ id: string; available: string }>(sql`
    select v.id, base.cm__variant_sellable(v.org_id, v.id)::text as available from base.cm__variants v where v.org_id = ${orgId} and v.product_id = ${productId}`);
  const available = new Map(rows.map((r) => [r.id, Number(r.available)]));
  return {
    product: { id: product.id, legacyId: Number(product.legacyId), handle: product.handle, title: product.title, status: product.status, version: product.version },
    variants: vs.map((v) => ({
      id: v.id, legacyId: Number(v.legacyId), title: v.title, priceMinor: Number(v.priceMinor), requiresComponents: true, availableQuantity: available.get(v.id) ?? 0,
      components: comps.filter((c) => c.bundleVariantId === v.id).map((c) => ({
        productVariantId: c.variantId, productVariantLegacyId: Number(c.legacyId), productId: c.productId, title: c.title, sku: c.sku, quantity: c.quantity,
      })),
    })),
  };
}

export async function listBundles(db: Db, orgId: string) {
  const { rows } = await db.execute<{ id: string }>(sql`
    select distinct v.product_id as id from base.cm__bundle_components b join base.cm__variants v on v.org_id = b.org_id and v.id = b.bundle_variant_id where b.org_id = ${orgId}`);
  const out = [];
  for (const { id } of rows) out.push(await readBundle(db, orgId, id));
  return { bundles: out.sort((a, b) => a.product.legacyId - b.product.legacyId) };
}

export async function createBundle(tx: Tx, orgId: string, input: ReturnType<typeof bundleCreateInput>) {
  const plan = await planBundle(tx, orgId, input.components);
  const handle = input.product.handle ?? slug(input.product.title!);
  const created = await createProduct(tx, orgId, { ...input.product, handle });
  for (const row of plan.rows) {
    const made = await createVariant(tx, orgId, created.id, { priceMinor: input.priceMinor ?? worth(row.parts), compareAtMinor: undefined, sku: undefined, options: plan.optionNames.length ? row.options : undefined });
    await storeParts(tx, orgId, made.id, row.parts);
  }
  const bundle = await readBundle(tx, orgId, created.id);
  await queueBundle(tx, orgId, "create", { id: created.id, legacyId: BigInt(created.legacyId), handle, title: input.product.title! }, bundle.variants.map((v) => v.id));
  return { ...bundle, userErrors: [] };
}

export async function updateBundle(tx: Tx, orgId: string, productId: string, expected: number, input: ReturnType<typeof bundleUpdateInput>) {
  const current = await lockProduct(tx, orgId, productId);
  requireVersion(expected, current.version);
  const existing = await tx.select().from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)));
  const comps = existing.length ? await tx.select({ id: bundleComponents.bundleVariantId }).from(bundleComponents)
    .where(and(eq(bundleComponents.orgId, orgId), inArray(bundleComponents.bundleVariantId, existing.map((v) => v.id)))) : [];
  if (!comps.length) throw new WriteError(404, "Bundle not found");

  if (input.components) {
    const plan = await planBundle(tx, orgId, input.components);
    const options = await tx.select().from(productOptions).where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, productId))).orderBy(asc(productOptions.position));
    const had = options.map((o) => o.name);
    const wants = plan.optionNames.length ? plan.optionNames : ["Title"];
    if (had.length !== wants.length || had.some((n, i) => n !== wants[i])) {
      throw userError(409, ["components"], `The bundle's options are ${had.join(", ")}; they cannot change. Create a new bundle instead`, "INVALID");
    }
    const byTitle = new Map(existing.map((v) => [v.title, v]));
    const kept = new Set<string>();
    for (const row of plan.rows) {
      const match = byTitle.get(row.title);
      if (match) {
        kept.add(match.id);
        await storeParts(tx, orgId, match.id, row.parts);
        if (input.priceMinor !== undefined) await tx.update(variants).set({ priceMinor: input.priceMinor, version: match.version + 1 }).where(and(eq(variants.orgId, orgId), eq(variants.id, match.id)));
      } else {
        const made = await createVariant(tx, orgId, productId, { priceMinor: input.priceMinor ?? worth(row.parts), compareAtMinor: undefined, sku: undefined, options: plan.optionNames.length ? row.options : undefined });
        await storeParts(tx, orgId, made.id, row.parts);
      }
    }
    const dropped = existing.filter((v) => !kept.has(v.id)).map((v) => v.id);
    if (dropped.length) await removeVariants(tx, orgId, dropped);
  } else if (input.priceMinor !== undefined) {
    await tx.update(variants).set({ priceMinor: input.priceMinor, version: sql`${variants.version} + 1` }).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)));
  }
  await updateProduct(tx, orgId, productId, current.version, input.product);
  const bundle = await readBundle(tx, orgId, productId);
  await queueBundle(tx, orgId, "update", { id: productId, legacyId: current.legacyId, handle: bundle.product.handle, title: bundle.product.title }, bundle.variants.map((v) => v.id));
  return { ...bundle, userErrors: [] };
}

async function removeVariants(tx: Tx, orgId: string, ids: string[]) {
  const [ordered] = await tx.select({ id: orderLines.variantId }).from(orderLines).where(and(eq(orderLines.orgId, orgId), inArray(orderLines.variantId, ids))).limit(1);
  if (ordered) throw userError(409, ["components"], "A variant of this bundle has been ordered; archive the bundle instead", "INVALID");
  await tx.delete(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, ids)));
}

/** Refused with 409 once a variant has been ordered or sits in a cart (archive the bundle instead), as for any product. */
export async function deleteBundle(tx: Tx, orgId: string, productId: string, expected: number) {
  const row = await lockProduct(tx, orgId, productId);
  requireVersion(expected, row.version);
  const existing = await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)));
  const [isBundle] = existing.length ? await tx.select({ id: bundleComponents.bundleVariantId }).from(bundleComponents)
    .where(and(eq(bundleComponents.orgId, orgId), inArray(bundleComponents.bundleVariantId, existing.map((v) => v.id)))).limit(1) : [];
  if (!isBundle) throw new WriteError(404, "Bundle not found");
  await removeVariants(tx, orgId, existing.map((v) => v.id));
  await deleteProduct(tx, orgId, productId, expected);
  await queueBundle(tx, orgId, "delete", row, existing.map((v) => v.id));
  return { deletedProductId: productId, userErrors: [] };
}
