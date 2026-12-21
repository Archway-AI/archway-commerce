// The anonymizer's lists come from what the importer reads (PR #91 round 3 review P2-4): every field name, type name and enum value
// src/importer/bulk.ts reads must be on the anonymizer's lists, and the importer's own reader must parse the anonymized canary export into the
// same business objects as the raw one. The facts check cannot see this: it judges input and output with the same keep-list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { readBulkJsonl } from "../../../src/importer/bulk.ts";
import { emptyDrafts, type Drafts } from "../../../src/importer/model.ts";
import { anonymizeExport, enumValuesOf, isSchemaKey, isTypeName, serialize, type ExportFile } from "./anonymize.ts";
import { canaryExport } from "./canary.ts";

const READER = new URL("../../../src/importer/bulk.ts", import.meta.url);
const source = readFileSync(READER, "utf8").replace(/\/\/.*$/gm, "");

/** JavaScript's own members, read on strings, arrays, maps and the importer's drafts; never a field of a Shopify record. */
const NOT_FIELDS = new Set(("map filter reduce length push trim toUpperCase toLowerCase replace slice includes some find findIndex flatMap startsWith endsWith split get set has " +
  "entries values keys fromEntries exec test sort join concat isArray parse stringify round max min floor ceil toFixed padStart forEach add delete size from " +
  "products customers discounts orders extra skips errors kind lineIndex amountMinor lineItems id ts sourceId").split(" "));

describe("the anonymizer's lists cover what the importer reads (src/importer/bulk.ts)", () => {
  test("every field name the reader reads is a schema key", () => {
    const fields = new Set([...source.matchAll(/(?:\?\.|[\w\])]\.)([A-Za-z_]\w*)/g)].map((m) => m[1]).filter((f) => !NOT_FIELDS.has(f) && !/^[A-Z]/.test(f)));
    const missing = [...fields].filter((f) => !isSchemaKey(f)).sort();
    assert.deepEqual(missing, [], "fields the importer reads that the anonymizer would rename to KEY_ tokens");
  });
  test("every type name the reader compares is kept as a __typename", () => {
    const literals = [...source.matchAll(/"([A-Z][a-z]+[A-Za-z0-9]*)"/g)].map((m) => m[1]);
    const objectKeys = [...source.matchAll(/\b(Discount(?:Code|Automatic)[A-Za-z]+):/g)].map((m) => m[1]);
    const types = new Set([...literals, ...objectKeys].filter((t) => !["Title", "Default", "DiscountAutomatic", "Inventory", "Archway", "Stripe", "Subscription", "Shopify", "Gift", "Order", "Product", "Customer", "Article", "Collection"].includes(t) || isTypeName(t)));
    const missing = [...types].filter((t) => !isTypeName(t)).sort();
    assert.deepEqual(missing, [], "type names the importer reads that the anonymizer would tokenize");
  });
  test("every upper-case value the reader compares against is in an enum set", () => {
    const all = enumValuesOf();
    const literals = new Set([...source.matchAll(/["']([A-Z][A-Z_]{2,})["']/g)].map((m) => m[1]));
    for (const m of source.matchAll(/\{\s*((?:[A-Z][A-Z_]+:\s*[^,}]+,?\s*)+)\}/g)) for (const k of m[1].matchAll(/([A-Z][A-Z_]+):/g)) literals.add(k[1]);
    const missing = [...literals].filter((v) => !all.has(v)).sort();
    assert.deepEqual(missing, [], "enum values the importer compares that the anonymizer would tokenize");
  });
});

test("every Shopify sort order accepted by the collection importer survives anonymization", () => {
  const content = readFileSync(new URL("../../../src/importer/records-content.ts", import.meta.url), "utf8");
  const map = content.match(/\bconst sorts\b[^=]*=\s*\{([^}]+)\}/)?.[1];
  assert.ok(map, "collection importer sort order map");
  const sorts = map.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const key = entry.match(/^(?:([A-Z_][A-Z_0-9]*)|"([^"]+)"|'([^']+)')\s*:/);
    assert.ok(key, `unrecognized collection sort order entry: ${entry}`);
    return key[1] ?? key[2] ?? key[3];
  });
  const records = sorts.map((sortOrder, i) => ({ id: `gid://shopify/Collection/${i + 1}`, sortOrder }));
  const { files } = anonymizeExport([{ name: "bulk.jsonl", format: "jsonl", records }], { salt: Buffer.alloc(32, 4) });
  assert.deepEqual(files[0].records.map((record) => record.sortOrder), sorts);
});

/** The engine's patterns: a handle (src/content/input.ts) and a metaobject type (src/content/data.ts). */
const HANDLE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const META_TYPE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
/** What kind of link the engine sees: a relative path, an absolute http(s) URL, or something it refuses. */
const linkKind = (v: unknown) => (v === null || v === undefined || v === "" ? "none" : /^\/[^/]/.test(String(v)) ? "relative" : /^https?:\/\/[^/\s]+/.test(String(v)) ? "absolute" : "invalid");

/** The business fields of the importer's drafts: what must be identical before and after anonymization. Names, emails, notes and free text are left out. */
function facts(d: Drafts, tokenGateway: (g: string | null) => string | null) {
  const p = d.products.map((x) => ({ status: x.status, tags: x.tags.length, category: x.category, isGiftCard: x.isGiftCard, media: x.media.length,
    variants: x.variants.map((v) => ({ sku: v.sku, options: v.options, priceMinor: v.priceMinor, compareAtMinor: v.compareAtMinor, weightGrams: v.weightGrams, inventoryPolicy: v.inventoryPolicy,
      onHand: v.onHand, tracked: v.inventoryTracked, requiresShipping: v.requiresShipping, taxable: v.taxable })),
    metafields: x.metafields.map((m) => ({ namespace: m.namespace, key: m.key, type: m.type })) }));
  const c = d.customers.map((x) => ({ sourceId: x.sourceId, consent: x.consent?.marketingState, sms: x.smsConsent?.marketingState, taxExempt: x.taxExempt, addresses: x.addresses.length }));
  const o = d.orders.map((x) => {
    const b = x.body as Record<string, any>;
    return { number: b.number, financialStatus: b.financialStatus, fulfillmentStatus: b.fulfillmentStatus, currency: b.currency, processedAt: b.processedAt, cancelledAt: b.cancelledAt,
      totalMinor: b.totalMinor, taxMinor: b.taxMinor, shippingMinor: b.shippingMinor, discountMinor: b.discountMinor, outstandingMinor: b.outstandingMinor, tags: b.tags.length,
      lines: b.lineItems.map((l: any) => ({ quantity: l.quantity, priceMinor: l.priceMinor, discountMinor: l.discountMinor, taxMinor: l.taxMinor })), // a line's SKU not in the catalog is tokenized by design
      fulfillments: b.fulfillments.map((f: any) => ({ status: f.status, lineItems: f.lineItems })), refunds: b.refunds.map((r: any) => r.amountMinor),
      transactions: b.transactions.map((t: any) => ({ sourceId: t.sourceId, kind: t.kind, status: t.status, amountMinor: t.amountMinor, processedAt: t.processedAt, parentSourceId: t.parentSourceId, gateway: tokenGateway(t.gateway) })),
      discountApplications: b.discountApplications.map((a: any) => ({ type: a.type, valueType: a.valueType, value: a.value, targetType: a.targetType, allocationMethod: a.allocationMethod })),
      shippingLines: b.shippingLines.map((s: any) => s.priceMinor), discountCodes: b.discountCodes.length };
  });
  const disc = d.discounts.map((x) => ({ method: x.method, kind: x.kind, class: x.class, percentOff: x.percentOff, amountOffMinor: x.amountOffMinor, minSubtotalMinor: x.minSubtotalMinor,
    minQuantity: x.minQuantity, usageLimit: x.usageLimit, status: x.status, active: x.active, buyQuantity: x.buyQuantity, getQuantity: x.getQuantity, combinesWith: x.combinesWith,
    startsAt: x.startsAt, productRefs: x.productRefs, collectionRefs: x.collectionRefs, getProductRefs: x.getProductRefs, maxShippingMinor: x.maxShippingMinor }));
  const extra = d.extra.map((x) => {
    const data = x.data as Record<string, any>;
    switch (x.kind) {
      // A TAG rule's condition is a tag, tokenized like the tag itself: it must still name a tag some product has.
      case "collection": return { kind: x.kind, sortOrder: data.sortOrder, productRefs: data.productRefs, ruleSet: data.ruleSet && { ...data.ruleSet,
        rules: data.ruleSet.rules.map((r: any) => r.column === "TAG" ? { ...r, condition: d.products.some((p) => p.tags.includes(r.condition)) ? "a product's tag" : "no tag" } : r) } };
      case "redirect": return { kind: x.kind, path: String(data.path).startsWith("/") && !String(data.path).includes("#"), target: linkKind(data.target) };
      case "menu": { const items = (i: any[]): any[] => i.map((m) => ({ type: m.type, resourceId: m.resourceId, url: linkKind(m.url), items: items(m.items) })); return { kind: x.kind, handle: HANDLE.test(data.handle), items: items(data.items) }; }
      case "page": return { kind: x.kind, handle: HANDLE.test(data.handle), title: data.title !== "", isPublished: data.isPublished };
      case "blog": return { kind: x.kind, handle: HANDLE.test(data.handle), title: data.title !== "" };
      case "article": return { kind: x.kind, handle: HANDLE.test(data.handle), blogRef: HANDLE.test(data.blogRef), isPublished: data.isPublished, publishedAt: data.publishedAt, tags: data.tags.length };
      case "metaobjectDefinition": return { kind: x.kind, type: META_TYPE.test(data.type), storefrontAccess: data.storefrontAccess,
        displayNameKey: data.fieldDefinitions.some((f: any) => f.key === data.displayNameKey), fields: data.fieldDefinitions.map((f: any) => ({ type: f.type, required: f.required, key: /^[A-Za-z0-9_-]+$/.test(f.key) })) };
      case "sellingPlanGroup": return { kind: x.kind, productRefs: data.productRefs, plans: data.sellingPlans.map((s: any) => ({ ...s, name: undefined, description: undefined, options: s.options.length })) };
      case "inventory": return { kind: x.kind, sku: data.sku, onHand: data.onHand, locationId: data.locationId, locationActive: data.locationActive };
      case "giftCard": return { kind: x.kind, balanceMinor: data.balanceMinor, initialValueMinor: data.initialValueMinor, expiresOn: data.expiresOn, enabled: data.enabled };
      case "metaobject": return { kind: x.kind, status: data.status, type: META_TYPE.test(data.type), handle: HANDLE.test(data.handle), fields: Object.keys(data.fields).length };
      default: return { kind: (x as { kind: string }).kind };
    }
  });
  return { products: p, customers: c, orders: o, discounts: disc, extra, skips: d.skips.map((s) => `${/qx\d+z|^TEXT_/.test(s.kind) ? "<unknown type>" : s.kind}: ${s.reason}`).sort(), errors: d.errors.length };
}

describe("the importer's own reader parses the anonymized canary export into the same business objects", () => {
  const k = canaryExport();
  const r = anonymizeExport(k.files, { salt: Buffer.alloc(32, 9) });
  const bulkOf = (files: ExportFile[]) => serialize(files.find((f) => f.name === "bulk.jsonl")!);
  const read = (text: string) => { const d = emptyDrafts(); const counts = readBulkJsonl(text, "USD", d); return { d, counts }; };
  const before = read(bulkOf(k.files)), after = read(bulkOf(r.files));
  // Shopify's built-in gateways stay as they are; any other gateway becomes the same token every time (the oracle compares by token).
  const gateways = new Map<string, string>();
  const raw = facts(before.d, (g) => g), anon = facts(after.d, (g) => g);
  test("record counts per type are equal (an unknown type name is not counted under its raw name)", () => {
    const counts = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).filter(([t]) => t !== "Widget" && !/^TEXT_|qx\d+z/.test(t)));
    assert.deepEqual(counts(after.counts), counts(before.counts));
  });
  test("products: status (UNLISTED), category, variant weight, options and metafield keys are equal", () => assert.deepEqual(anon.products, raw.products));
  test("orders: money, statuses, lines, transactions (parent transaction), discount applications are equal; an unknown gateway becomes one stable token", () => {
    const strip = (o: typeof raw.orders) => o.map((x) => ({ ...x, transactions: x.transactions.map((t: any) => ({ ...t, gateway: undefined })) }));
    assert.deepEqual(strip(anon.orders), strip(raw.orders));
    const pairs = raw.orders.flatMap((o, i) => o.transactions.map((t: any, j: number) => [t.gateway, anon.orders[i].transactions[j].gateway] as const));
    for (const [from, to] of pairs) {
      if (["shopify_payments", "manual", "Cash on Delivery (COD)"].includes(String(from))) assert.equal(to, from);
      else { assert.match(String(to), /^[A-Z]{2,7}_[0-9a-f]{16}$/); assert.equal(gateways.get(String(from)) ?? to, to); gateways.set(String(from), String(to)); }
    }
  });
  test("discounts: DiscountNode records, amounts, minimums, quantities, combinations and scopes are equal", () => {
    assert.ok(raw.discounts.length >= 3, "the canary export has discounts the importer accepts");
    assert.deepEqual(anon.discounts, raw.discounts);
  });
  test("collections (rules, sort order), redirects, menus, selling plans, inventory, gift cards and metaobjects are equal", () => {
    for (const kind of ["collection", "redirect", "menu", "sellingPlanGroup", "inventory", "metaobject", "page", "blog", "article", "metaobjectDefinition"]) assert.ok(raw.extra.some((x) => x.kind === kind), `the canary export has a ${kind}`);
    assert.deepEqual(anon.extra, raw.extra);
  });
  test("customers, skips and errors are equal", () => {
    assert.deepEqual(anon.customers, raw.customers);
    assert.deepEqual(anon.skips, raw.skips);
    assert.equal(anon.errors, raw.errors);
  });
});
