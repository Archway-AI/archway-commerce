// Stage 1, the catalogue. The products come in through the importer (the Shopify CSV path, governed writes, a rerun writes nothing). What a Shopify CSV cannot
// carry is then set through the admin API: the taxonomy category, the custom-field definitions, and stock at the second location.
import { runImport } from "../../src/importer/run.ts";
import { readInputs } from "../../src/importer/files.ts";
import type { Api } from "../../src/importer/api.ts";
import { LOCATIONS } from "./bootstrap.ts";
import { categoryOf, products, productsCsv } from "./catalogue.ts";
import type { Admin } from "./lib.ts";
import { log } from "./lib.ts";

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

/** The three custom fields every product carries (namespace custom). Definitions first, so the importer's values have a typed home and the storefront can read them. */
const FIELDS = [
  { key: "material", name: "Material" }, { key: "care", name: "Care" }, { key: "origin", name: "Origin" },
];

export async function defineCustomFields(admin: Admin): Promise<number> {
  const { definitions: metafieldDefinitions } = await admin.get("/metafield-definitions");
  let made = 0;
  for (const f of FIELDS) {
    if (metafieldDefinitions.some((d: any) => d.namespace === "custom" && d.key === f.key && d.ownerType === "PRODUCT")) continue;
    await admin.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key: f.key, name: f.name, type: "single_line_text_field", validations: [], storefrontAccess: true });
    made++;
  }
  return made;
}

export async function importCatalogue(admin: Admin, currency: string): Promise<{ created: number; updated: number; unchanged: number; errors: string[] }> {
  const csv = productsCsv();
  const { drafts } = readInputs({ products: ["pilot-products.csv"] }, currency, () => csv);
  if (drafts.errors.length) throw new Error(`the generated CSV has errors: ${JSON.stringify(drafts.errors.slice(0, 3))}`);
  const api: Api = { call: (m, p, b) => admin.call(m, p, b) };
  // `record: false`: the run is recorded below only when it changed something, so a second run leaves no trace.
  const report = await runImport(drafts, { api, dryRun: false, by: "pilot-store", format: "csv", record: false });
  const c = report.counts.product ?? {};
  if (!report.errors.length && (c.create || c.update)) {
    await admin.ok("POST", "/imports", { source: "shopify", format: "csv", by: "pilot-store", counts: report.counts, report: { errors: [], warnings: [] } });
  }
  log("catalogue", `products: ${c.create ?? 0} created, ${c.update ?? 0} updated, ${c.unchanged ?? 0} unchanged`);
  return { created: c.create ?? 0, updated: c.update ?? 0, unchanged: c.unchanged ?? 0, errors: report.errors.map((e) => `${e.ref}: ${e.message}`) };
}

/** The category of each product (a Shopify CSV's Product Category is not an Archway id), set through a product update. */
export async function setCategories(admin: Admin): Promise<number> {
  let changed = 0;
  for (const [handle, categoryId] of categoryOf()) {
    const { product } = await admin.get(`/products?handle=${handle}`);
    if (!product) throw new Error(`product ${handle} is not in the shop`);
    if (product.categoryId === categoryId) continue;
    await admin.ok("PATCH", `/products/${product.id}`, { categoryId, expectedVersion: product.version });
    changed++;
  }
  log("catalogue", `categories: ${changed} set`);
  return changed;
}

/** Stock at the Retail store: about two variants in three, a few units each. Read first, adjust only the difference, so a rerun adjusts nothing. */
export async function stockSecondLocation(admin: Admin): Promise<number> {
  const retail = LOCATIONS[1].id;
  const { inventoryLevels: levels } = await admin.get(`/inventory/levels?locationId=${retail}`);
  const have = new Map<string, number>(levels.map((l: any) => [l.inventoryItemId, l.onHand]));
  const changes: { delta: number; inventoryItemId: string; locationId: string }[] = [];
  for (const spec of products()) {
    if (spec.giftCard || spec.soldOut || spec.status === "draft") continue;
    const { product } = await admin.get(`/products?handle=${spec.handle}`);
    for (const v of product.variants) {
      const target = hash(v.sku ?? v.id) % 3 === 0 ? 0 : 2 + (hash(`${v.sku}:retail`) % 9);
      const delta = target - (have.get(v.id) ?? 0);
      if (delta !== 0) changes.push({ delta, inventoryItemId: v.id, locationId: retail });
    }
  }
  for (let i = 0; i < changes.length; i += 200) {
    await admin.ok("POST", "/inventory/adjustments", { reason: "received", name: "on_hand", referenceDocumentUri: "archway://pilot-store/retail-stock", changes: changes.slice(i, i + 200) });
  }
  log("catalogue", `stock at ${LOCATIONS[1].name}: ${changes.length} levels adjusted`);
  return changes.length;
}
