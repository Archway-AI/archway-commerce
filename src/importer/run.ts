// Runs drafts against Archway's admin API, one record at a time, through the governed routes. Every record is decided first (create, update,
// unchanged, skip) from what Archway holds, so a rerun of the same files writes nothing, and a dry run does the deciding and stops there.
import { inboundGid, parseGid } from "../format.ts";
import { codeHash, normalizeCode, validCode } from "../giftcards/store.ts";
import type { Api } from "./api.ts";
import { inventoryDraftMatches } from "./inventory-source.ts";
import type { CustomerDraft, Drafts, DiscountDraft, ExtraDraft, ImportError, MetafieldDraft, ProductDraft, VariantDraft } from "./model.ts";
import { addUniqueWarning, normalizeImportedPhone } from "./phone.ts";
import { LEGACY_METAFIELD_TYPES } from "./records-metafield-types.ts";

export type Action = "create" | "update" | "unchanged" | "skip" | "error" | "pending_approval";
export type Item = { kind: string; ref: string; action: Action; detail?: string; warnings?: string[] };
export type Report = {
  dryRun: boolean; items: Item[]; counts: Record<string, Partial<Record<Action, number>>>; errors: ImportError[]; runId: string | null;
};
export type RunOptions = { api: Api; dryRun: boolean; by: string; shopCurrency?: string; format?: "csv" | "bulk_jsonl" | "mixed"; record?: boolean;
  /** Ask for live side effects (webhooks, app events) for this run's orders and customers. Unset or false: the run is silent (quiet.ts). */
  liveEvents?: boolean; onProgress?: (item: Item, completed: number, total: number) => void | Promise<void> };

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
type Res = { status: number; json: any };
const said = (r: Res) => (r.json?.error as string | undefined) ?? `HTTP ${r.status}`;
/** A write: 2xx is done, 202 waits for a person, anything else is the record's error. */
async function send(api: Api, method: string, path: string, body?: unknown): Promise<{ json: any; pending: boolean }> {
  const r = await api.call(method, path, body);
  if (r.status === 202) return { json: r.json, pending: true };
  if (r.status < 200 || r.status >= 300) throw new Refused(r.status, `${method} ${path}: ${said(r)}`);
  return { json: r.json, pending: false };
}
async function get(api: Api, path: string): Promise<any> {
  const r = await api.call("GET", path);
  if (r.status !== 200) throw new Refused(r.status, `GET ${path}: ${said(r)}`);
  return r.json;
}

const nul = (v: string | null | undefined) => (v == null || v === "" ? null : v);
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

// ---- products ----------------------------------------------------------------------------------

const productBody = (d: ProductDraft, categoryId?: string | null) => ({
  shopifyId: d.sourceId ?? undefined, categoryId, isGiftCard: d.isGiftCard, taxCode: d.taxCode,
  title: d.title, handle: d.handle, descriptionHtml: d.descriptionHtml, vendor: d.vendor, productType: d.productType, tags: d.tags, status: d.status,
  seo: { title: d.seoTitle, description: d.seoDescription },
});
const variantBody = (v: VariantDraft) => ({
  shopifyId: v.sourceId ?? undefined, priceMinor: v.priceMinor, compareAtMinor: v.compareAtMinor, sku: v.sku, options: v.options, barcode: v.barcode, taxable: v.taxable, requiresShipping: v.requiresShipping,
  weightGrams: v.weightGrams, inventoryPolicy: v.inventoryPolicy, inventoryTracked: v.inventoryTracked,
});
const optionsKey = (o: { name: string; value: string }[]) => o.map((x) => `${x.name}=${x.value}`).join("|");
const metaKey = (m: MetafieldDraft) => `${m.namespace}.${m.key}`;
const normalizeMetafields = (fields: MetafieldDraft[]) =>
  fields
    .filter((m) => !m.type.endsWith("_reference"))
    .map((m) => ({ ...m, type: LEGACY_METAFIELD_TYPES.get(m.type, m.value) ?? m.type }));
const diffMetafields = (wanted: MetafieldDraft[], have: MetafieldDraft[]) =>
  wanted.filter((m) => !have.some((h) => metaKey(h) === metaKey(m) && h.type === m.type && h.value === m.value));

function matchVariant(existing: any[], v: VariantDraft, taken: Set<string>) {
  const free = existing.filter((e) => !taken.has(e.id));
  const hit = (v.sourceId && free.find((e) => e.shopifyId === v.sourceId))
    || free.find((e) => optionsKey(e.options) === optionsKey(v.options))
    || (v.sku && free.filter((e) => e.sku === v.sku).length === 1 ? free.find((e) => e.sku === v.sku) : undefined);
  if (hit) taken.add(hit.id);
  return hit;
}

function variantDiffers(e: any, v: VariantDraft) {
  return (!!v.sourceId && e.shopifyId !== v.sourceId) || e.priceMinor !== v.priceMinor || (e.compareAtMinor ?? null) !== v.compareAtMinor || nul(e.sku) !== nul(v.sku) || nul(e.barcode) !== nul(v.barcode)
    || e.taxable !== v.taxable || e.requiresShipping !== v.requiresShipping || (e.weightGrams ?? null) !== v.weightGrams || e.inventoryPolicy !== v.inventoryPolicy
    || e.inventoryTracked !== v.inventoryTracked || optionsKey(e.options) !== optionsKey(v.options);
}

async function doProduct(o: RunOptions, d: ProductDraft, categoryId?: string | null): Promise<Item> {
  const item: Item = { kind: "product", ref: d.ref, action: "unchanged", warnings: d.warnings };
  const bySource = d.sourceId ? (await get(o.api, `/imports/product?sourceId=${encodeURIComponent(d.sourceId)}`)).product : null;
  const found = bySource ?? (await get(o.api, `/products?handle=${encodeURIComponent(d.handle)}`)).product;
  let pending = false;
  const w = async (method: string, path: string, body?: unknown) => { const r = await send(o.api, method, path, body); pending ||= r.pending; return r.json; };
  let id: string | undefined = found?.id;
  let version: number | undefined = found?.version;
  const changes: string[] = [];

  if (!found) {
    changes.push("create product");
    if (!o.dryRun) { const r = await w("POST", "/products", productBody(d, categoryId)); if (pending) return { ...item, action: "pending_approval" }; id = r.id; version = r.version; }
  } else {
    const differs = found.handle !== d.handle || (!!d.sourceId && found.shopifyId !== d.sourceId)
      || (categoryId !== undefined && found.categoryId !== categoryId) || (d.isGiftCard !== undefined && found.isGiftCard !== d.isGiftCard) || (d.taxCode !== undefined && (found.taxCode ?? null) !== d.taxCode) || found.title !== d.title || found.descriptionHtml !== d.descriptionHtml || found.vendor !== d.vendor || found.productType !== d.productType
      || !sameSet(found.tags, d.tags) || found.status !== d.status || nul(found.seo?.title) !== d.seoTitle || nul(found.seo?.description) !== d.seoDescription;
    if (differs) { changes.push("update product"); if (!o.dryRun) { const r = await w("PATCH", `/products/${id}`, { ...productBody(d, categoryId), expectedVersion: version }); if (pending) return { ...item, action: "pending_approval" }; version = r.version; } }
  }

  const existing: any[] = found?.variants ?? [];
  const taken = new Set<string>();
  const variantMedia = new Map<string, string[]>();
  let linksDiffer = false;
  for (const v of d.variants) {
    const e = matchVariant(existing, v, taken);
    let variantId: string | undefined = e?.id;
    let variantVersion: number | undefined = e?.version;
    if (!e) {
      changes.push(`create variant ${v.sku ?? optionsKey(v.options)}`);
      if (!o.dryRun) { const r = await w("POST", `/products/${id}/variants`, variantBody(v)); if (pending) return { ...item, action: "pending_approval" }; variantId = r.id; variantVersion = r.version; }
    } else if (variantDiffers(e, v)) {
      changes.push(`update variant ${v.sku ?? optionsKey(v.options)}`);
      if (!o.dryRun) { const r = await w("PATCH", `/variants/${variantId}`, { ...variantBody(v), expectedVersion: variantVersion }); if (pending) return { ...item, action: "pending_approval" }; variantVersion = r.version; }
    }
    if (v.imageSrc) {
      linksDiffer ||= e?.image !== v.imageSrc;
      if (variantId) {
        const assigned = variantMedia.get(v.imageSrc) ?? [];
        assigned.push(variantId);
        variantMedia.set(v.imageSrc, assigned);
      }
    }
    const have = e?.onHandAtDefault ?? e?.onHand ?? 0; // the location the stock write goes to, not the sum over every location
    if (v.onHand !== null && v.inventoryTracked && v.onHand !== have) {
      changes.push(`set stock ${v.sku ?? optionsKey(v.options)} ${have} -> ${v.onHand}`);
      if (!o.dryRun && variantId) await w("PUT", `/variants/${variantId}/stock`, { onHand: v.onHand, reason: "correction", expectedVersion: variantVersion });
    }
  }

  const haveMedia: { url: string; alt: string | null; position: number }[] = found?.media ?? [];
  const media = [...d.media];
  const seenMedia = new Set(media.map((m) => m.src));
  for (const v of d.variants) if (v.imageSrc && !seenMedia.has(v.imageSrc)) {
    media.push({ src: v.imageSrc, alt: haveMedia.find((m) => m.url === v.imageSrc)?.alt ?? null });
    seenMedia.add(v.imageSrc);
  }
  if (linksDiffer || media.some((m, i) => !haveMedia.some((h) => h.url === m.src && h.position === i && nul(h.alt) === nul(m.alt)))) {
    changes.push("set media");
    if (!o.dryRun) await w("PUT", `/products/${id}/media`, { media: media.map((m) => ({
      originalSource: m.src, alt: m.alt, variantIds: variantMedia.get(m.src),
    })) });
  }

  const haveMeta: MetafieldDraft[] = found?.metafields ?? [];
  const metaTodo = diffMetafields(normalizeMetafields(d.metafields), haveMeta);
  if (metaTodo.length) {
    changes.push(`set ${metaTodo.length} metafield(s)`);
    if (!o.dryRun) for (let i = 0; i < metaTodo.length; i += 25) {
      await w("PUT", "/metafields", { metafields: metaTodo.slice(i, i + 25).map((m) => ({ ownerType: "PRODUCT", ownerId: id, namespace: m.namespace, key: m.key, type: m.type, value: m.value })) });
    }
  }

  item.action = pending ? "pending_approval" : !found ? "create" : changes.length ? "update" : "unchanged";
  if (changes.length) item.detail = changes.join("; ");
  return item;
}

// ---- customers ---------------------------------------------------------------------------------

const addressKey = (a: { address1: string; zip?: string | null; countryCode: string; city?: string | null }) => [a.address1, a.zip ?? "", a.countryCode, a.city ?? ""].map((s) => s.trim().toLowerCase()).join("|");
const customerBody = (d: CustomerDraft, liveEvents?: boolean) => ({
  source: "import", ...(liveEvents ? { liveEvents: true } : {}), shopifyId: d.sourceId ?? undefined, tags: d.tags, note: d.note, taxExempt: d.taxExempt, smsMarketingConsent: d.smsConsent ?? undefined,
  email: d.email, firstName: d.firstName, lastName: d.lastName, phone: d.phone, addresses: d.addresses.length ? d.addresses : undefined,
  emailMarketingConsent: d.consent ? { marketingState: d.consent.marketingState, consentUpdatedAt: d.consent.consentUpdatedAt } : undefined,
});

async function doCustomer(o: RunOptions, rawDraft: CustomerDraft): Promise<Item> {
  const warnings = [...rawDraft.warnings];
  const addresses = rawDraft.addresses.map((a) => {
    const normalized = normalizeImportedPhone(a.phone, a.countryCode);
    if (normalized.dropped) addUniqueWarning(warnings, "omitted invalid address phone number");
    return { ...a, phone: normalized.phone };
  });
  const phoneResult = normalizeImportedPhone(rawDraft.phone, addresses[0]?.countryCode ?? null);
  if (phoneResult.dropped) addUniqueWarning(warnings, "omitted invalid customer phone number");
  const d: CustomerDraft = { ...rawDraft, phone: phoneResult.phone, addresses, warnings };
  const item: Item = { kind: "customer", ref: d.ref, action: "unchanged", warnings: d.warnings };
  const bySource = d.sourceId ? (await get(o.api, `/imports/customer?sourceId=${encodeURIComponent(d.sourceId)}`)).customer : null;
  const byEmail = (await get(o.api, `/customers?email=${encodeURIComponent(d.email)}`)).customer;
  const found = byEmail?.redacted ? byEmail : bySource ?? byEmail;
  if (found?.redacted) return { ...item, action: "skip", detail: "this customer was redacted (privacy request); nothing is imported over it" };
  const wantedMeta = d.metafields?.length ? normalizeMetafields(d.metafields) : [];
  if (!found) {
    if (o.dryRun) return { ...item, action: "create" };
    const r = await send(o.api, "POST", "/customers", customerBody(d, o.liveEvents));
    if (r.pending) return { ...item, action: "pending_approval" };
    let pending = false;
    if (wantedMeta.length && r.json?.id) {
      for (let i = 0; i < wantedMeta.length; i += 25) {
        const res = await send(o.api, "PUT", "/metafields", {
          metafields: wantedMeta.slice(i, i + 25).map((m) => ({ ownerType: "CUSTOMER", ownerId: r.json.id, namespace: m.namespace, key: m.key, type: m.type, value: m.value })),
        });
        pending ||= res.pending;
      }
    }
    return { ...item, action: pending ? "pending_approval" : "create" };
  }
  const changes: string[] = [];
  const names = found.email !== d.email || (!!d.sourceId && found.shopifyId !== d.sourceId) || (d.tags !== undefined && !sameSet(found.tags, d.tags))
    || (d.note !== undefined && found.note !== d.note) || (d.taxExempt !== undefined && found.taxExempt !== d.taxExempt)
    || (d.firstName !== null && d.firstName !== found.firstName) || (d.lastName !== null && d.lastName !== found.lastName) || (d.phone !== null && d.phone !== found.phone);
  if (names) changes.push("update details");
  const smsAt = found.smsMarketingConsent?.consentUpdatedAt as string | null | undefined;
  const smsDecision = d.smsConsent && ["SUBSCRIBED", "UNSUBSCRIBED", "PENDING"].includes(d.smsConsent.marketingState)
    && (!smsAt || (d.smsConsent.consentUpdatedAt && Date.parse(d.smsConsent.consentUpdatedAt) > Date.parse(smsAt))) ? d.smsConsent : null;
  if (smsDecision) changes.push("record SMS consent");
  const missing = d.addresses.filter((a) => !found.addresses.some((h: any) => addressKey(h) === addressKey(a)));
  if (missing.length) changes.push(`add ${missing.length} address(es)`);
  const at = found.marketingConsentAt as string | null;
  const draftAt = d.consent?.consentUpdatedAt ?? null;
  const wanted = d.consent && (d.consent.marketingState === "SUBSCRIBED") !== found.acceptsMarketing;
  const consent = d.consent && (d.consent.marketingState === "SUBSCRIBED" || d.consent.marketingState === "UNSUBSCRIBED")
    && (at === null || (draftAt !== null && Date.parse(draftAt) > Date.parse(at) && wanted));
  if (consent) changes.push(`record consent ${d.consent!.marketingState}`);
  const hasCustomerFieldChanges = changes.length > 0;
  let metaTodo: MetafieldDraft[] = [];
  if (wantedMeta.length) {
    const haveMeta: MetafieldDraft[] = (await get(o.api, `/metafields?ownerType=CUSTOMER&ownerId=${encodeURIComponent(found.id)}`)).metafields ?? [];
    metaTodo = diffMetafields(wantedMeta, haveMeta);
    if (metaTodo.length) changes.push(`set ${metaTodo.length} metafield(s)`);
  }
  if (!changes.length) return item;
  item.detail = changes.join("; ");
  if (o.dryRun) return { ...item, action: "update" };
  let pending = false;
  if (hasCustomerFieldChanges) {
    const r = await send(o.api, "PATCH", `/customers/${found.id}`, {
      ...customerBody({ ...d, smsConsent: smsDecision, addresses: missing, firstName: d.firstName ?? found.firstName, lastName: d.lastName ?? found.lastName, phone: d.phone ?? found.phone }, o.liveEvents), expectedVersion: found.version,
      ...(consent ? {} : { emailMarketingConsent: undefined }),
    });
    pending ||= r.pending;
  }
  if (metaTodo.length) {
    for (let i = 0; i < metaTodo.length; i += 25) {
      const res = await send(o.api, "PUT", "/metafields", {
        metafields: metaTodo.slice(i, i + 25).map((m) => ({ ownerType: "CUSTOMER", ownerId: found.id, namespace: m.namespace, key: m.key, type: m.type, value: m.value })),
      });
      pending ||= res.pending;
    }
  }
  return { ...item, action: pending ? "pending_approval" : "update" };
}

// ---- discounts ---------------------------------------------------------------------------------

async function record(o: RunOptions, body: { kind: string; sourceId: string | null; data: unknown }) {
  const preview = await send(o.api, "POST", "/imports/records/preview", body);
  if (o.dryRun || preview.json.action === "skip" || (preview.json.action === "unchanged" && !preview.json.needsSourceLink)) return preview;
  return send(o.api, "POST", body.kind === "giftCard" ? "/imports/gift-cards" : "/imports/records", body);
}

async function doExtra(o: RunOptions, d: ExtraDraft, previewPlannedVariant = false): Promise<Item> {
  const item: Item = { kind: d.kind, ref: d.ref, action: "unchanged" };
  let data: unknown = d.data;
  if (previewPlannedVariant) data = { ...d.data, previewPlannedVariant };
  if (d.kind === "giftCard") {
    const { code, ...rest } = d.data;
    const normalized = code ? normalizeCode(code) : null;
    if (normalized && !validCode(normalized)) return { ...item, action: "skip", detail: "The Shopify gift card code format is unsupported" };
    if (!normalized) item.warnings = ["Shopify supplied a masked code. The original code cannot be redeemed in Archway"];
    data = { ...rest, codeSha256: normalized ? codeHash(normalized) : null };
  }
  const sourceId = d.kind === "giftCard" || (d.kind === "collection" && d.data.addProductsOnly) ? d.sourceId : d.sourceId || d.ref;
  const r = await record(o, { kind: d.kind, sourceId, data });
  return { ...item, action: r.pending ? "pending_approval" : r.json.action, detail: r.json.detail };
}

async function importProductReferences(o: RunOptions, d: ProductDraft, fields: MetafieldDraft[]): Promise<Item> {
  const item: Item = { kind: "productMetafield", ref: d.ref, action: "unchanged" };
  const { product } = await get(o.api, `/products?handle=${encodeURIComponent(d.handle)}`);
  if (!product) return { ...item, action: o.dryRun ? "create" : "skip", detail: "The metafield owner is not yet in the shop" };
  const { json } = await send(o.api, "POST", "/imports/resolve-metafields", { fields });
  const current: MetafieldDraft[] = product.metafields;
  const changes = (json.fields as MetafieldDraft[]).filter((m) => !current.some((h) => metaKey(h) === metaKey(m) && h.type === m.type && h.value === m.value));
  const warnings: string[] = json.skipped;
  let pending = false;
  if (!o.dryRun) for (let i = 0; i < changes.length; i += 25) {
    const response = await send(o.api, "PUT", "/metafields", { metafields: changes.slice(i, i + 25).map((m) => ({ ...m, ownerType: "PRODUCT", ownerId: product.id })) });
    pending ||= response.pending;
  }
  return { ...item, action: pending ? "pending_approval" : changes.length ? "update" : warnings.length && !o.dryRun ? "skip" : "unchanged", warnings };
}

async function importCustomerReferences(o: RunOptions, d: CustomerDraft, fields: MetafieldDraft[]): Promise<Item> {
  const item: Item = { kind: "customerMetafield", ref: d.ref, action: "unchanged" };
  const bySource = d.sourceId ? (await get(o.api, `/imports/customer?sourceId=${encodeURIComponent(d.sourceId)}`)).customer : null;
  const byEmail = (await get(o.api, `/customers?email=${encodeURIComponent(d.email)}`)).customer;
  const customer = byEmail?.redacted ? byEmail : bySource ?? byEmail;
  if (!customer || customer.redacted) return { ...item, action: o.dryRun ? "create" : "skip", detail: "The metafield owner is not yet in the shop" };
  const { json } = await send(o.api, "POST", "/imports/resolve-metafields", { fields });
  const current: MetafieldDraft[] = (await get(o.api, `/metafields?ownerType=CUSTOMER&ownerId=${encodeURIComponent(customer.id)}`)).metafields ?? [];
  const changes = diffMetafields(json.fields as MetafieldDraft[], current);
  const warnings: string[] = json.skipped;
  let pending = false;
  if (!o.dryRun) for (let i = 0; i < changes.length; i += 25) {
    const response = await send(o.api, "PUT", "/metafields", { metafields: changes.slice(i, i + 25).map((m) => ({ ...m, ownerType: "CUSTOMER", ownerId: customer.id })) });
    pending ||= response.pending;
  }
  return { ...item, action: pending ? "pending_approval" : changes.length ? "update" : warnings.length && !o.dryRun ? "skip" : "unchanged", warnings };
}

function orderedMetaobjects(entries: Extract<ExtraDraft, { kind: "metaobject" }>[]) {
  const byId = new Map(entries.flatMap((entry) => entry.sourceId ? [[inboundGid(entry.sourceId), entry] as const] : []));
  const needs = new Map(entries.map((entry) => [entry, new Set(Object.values(entry.data.fields)
    .flatMap((value) => [...value.matchAll(/(?:^|")(gid:[^"]+)(?="|$)/g)])
    .map(([, id]) => {
      const ref = parseGid(id);
      return ref?.type === "Metaobject" ? byId.get(inboundGid(id)) ?? byId.get(ref.id) : undefined;
    })
    .filter((x): x is typeof entry => !!x))]));
  const parents = new Map<typeof entries[number], typeof entries>();
  const ready = entries.filter((entry) => !needs.get(entry)!.size);
  for (const [entry, targets] of needs) for (const ref of targets) {
    const list = parents.get(ref) ?? [];
    list.push(entry);
    parents.set(ref, list);
  }
  for (let i = 0; i < ready.length; i++) for (const parent of parents.get(ready[i]) ?? []) {
    const targets = needs.get(parent)!;
    targets.delete(ready[i]);
    if (!targets.size) ready.push(parent);
  }
  const cycles = entries.filter((entry) => needs.get(entry)!.size);
  return [...ready, ...cycles];
}

/** The fields of a /discounts record that the import compares with its draft. */
type DiscountRecord = {
  id: string; version: number; code: string; title: string; kind: string; percentOff: string | null; amountOffMinor: string | number | null; minSubtotalMinor: string | number;
  minQuantity: number; usageLimit: number | null; oncePerCustomer: boolean; active: boolean; startsAt: string; endsAt: string | null; combinesWith: Record<string, boolean>;
};

async function doDiscount(o: RunOptions, d: DiscountDraft): Promise<Item> {
  const item: Item = { kind: "discount", ref: d.ref, action: "unchanged", warnings: d.warnings };
  const method = d.method ?? "code";
  if (method === "code" && !d.sourceId && !d.productRefs?.length && !d.collectionRefs?.length && ["percentage", "fixed_amount"].includes(d.kind)) {
    const body = {
      method, code: d.code, title: d.title ?? d.code, kind: d.kind, percentOff: d.percentOff, amountOffMinor: d.amountOffMinor, currency: d.currency,
      minSubtotalMinor: d.minSubtotalMinor, minQuantity: d.minQuantity, usageLimit: d.usageLimit, oncePerCustomer: d.oncePerCustomer,
      startsAt: d.startsAt ?? undefined, endsAt: d.endsAt, active: d.active, combinesWith: d.combinesWith,
    };
    const { discounts } = await get(o.api, "/discounts");
    const found = (discounts as DiscountRecord[]).find((x) => x.code === d.code);
    if (!found) {
      if (o.dryRun) return { ...item, action: "create" };
      const r = await send(o.api, "POST", "/discounts", body);
      return { ...item, action: r.pending ? "pending_approval" : "create" };
    }
    const equal = found.title === body.title && found.kind === body.kind && Number(found.percentOff) === Number(body.percentOff)
      && Number(found.amountOffMinor) === Number(body.amountOffMinor) && Number(found.minSubtotalMinor) === body.minSubtotalMinor
      && found.minQuantity === (body.minQuantity ?? 0) && found.usageLimit === body.usageLimit && found.oncePerCustomer === body.oncePerCustomer
      && found.active === body.active && (!body.startsAt || Date.parse(found.startsAt) === Date.parse(body.startsAt))
      && (found.endsAt ? Date.parse(found.endsAt) : null) === (body.endsAt ? Date.parse(body.endsAt) : null)
      && (!body.combinesWith || Object.entries(body.combinesWith).every(([key, value]) => found.combinesWith[key] === value));
    if (equal) return item;
    if (found.kind !== body.kind) return { ...item, action: "skip", detail: "The existing discount has a different type" };
    if (o.dryRun) return { ...item, action: "update" };
    const r = await send(o.api, "PATCH", `/discounts/${found.id}`, { ...body, expectedVersion: found.version });
    return { ...item, action: r.pending ? "pending_approval" : "update" };
  }
  const r = await record(o, { kind: "discount", sourceId: d.sourceId ?? null, data: {
    ...d, method, code: method === "code" ? d.code : null, title: d.title ?? d.code,
    ...(d.startsAt ? {} : { startsAt: undefined }),
  } });
  return { ...item, action: r.pending ? "pending_approval" : r.json.action, detail: r.json.detail };
}

// ---- the run -----------------------------------------------------------------------------------

export async function runImport(drafts: Drafts, o: RunOptions): Promise<Report> {
  const items: Item[] = [];
  const errors = [...drafts.errors];
  const extra = drafts.extra ?? [];
  const skips = drafts.skips ?? [];
  const categories = new Map(drafts.products.flatMap(({ category }) => category ? [[category.id ?? category.name, category] as const] : []));
  const categoryIds = new Map<string, string>();
  const productRefs = drafts.products.map((product) => ({ product, fields: product.metafields.filter(({ type }) => type.endsWith("_reference")) }))
    .filter(({ fields }) => fields.length);
  const customerRefs = drafts.customers.map((customer) => ({ customer, fields: (customer.metafields ?? []).filter(({ type }) => type.endsWith("_reference")) }))
    .filter(({ fields }) => fields.length);
  const total = drafts.customers.length + drafts.products.length + drafts.discounts.length + drafts.orders.length + extra.length + skips.length + errors.length + categories.size + productRefs.length + customerRefs.length;
  const add = async (item: Item) => {
    items.push(item);
    await o.onProgress?.(item, items.length, total);
  };
  const guarded = async (kind: Item["kind"], ref: string, warnings: string[], run: () => Promise<Item>) => {
    let item: Item;
    try { item = await run(); } catch (e) {
      if (!(e instanceof Refused)) throw e;
      const message = kind === "customer" ? `Customer request failed (HTTP ${e.status})` : e.message;
      item = { kind, ref, action: "error", detail: message, warnings };
      errors.push({ kind, ref, message });
    }
    await add(item);
  };
  for (const d of drafts.customers) await guarded("customer", d.ref, d.warnings, () => doCustomer(o, d));
  for (const [ref, category] of categories) await guarded("category", ref, [], async () => {
    const { pending, json } = await record(o, { kind: "category", sourceId: null, data: category });
    if (json.id) categoryIds.set(ref, json.id);
    return { kind: "category", ref, action: pending ? "pending_approval" : json.action, detail: json.detail };
  });
  for (const d of drafts.products) await guarded("product", d.ref, d.warnings, () =>
    doProduct(o, d, d.category ? categoryIds.get(d.category.id ?? d.category.name) : d.category));
  const phase: ExtraDraft["kind"][] = ["collection", "page", "blog", "article", "metaobjectDefinition", "metaobject", "menu", "redirect", "inventory", "giftCard", "sellingPlanGroup"];
  const plannedInventory = o.dryRun ? inventoryDraftMatches(drafts) : undefined;
  for (const kind of phase) {
    const entries = kind === "metaobject" ? orderedMetaobjects(extra.filter((entry) => entry.kind === "metaobject")) : extra.filter((entry) => entry.kind === kind);
    for (const d of entries) await guarded(d.kind, d.ref, [], () => doExtra(o, d, plannedInventory?.get(d)?.inventoryTracked));
  }
  for (const { product, fields } of productRefs) {
    await guarded("productMetafield", product.ref, [], () => importProductReferences(o, product, fields));
  }
  for (const { customer, fields } of customerRefs) {
    await guarded("customerMetafield", customer.ref, [], () => importCustomerReferences(o, customer, fields));
  }
  for (const d of drafts.discounts) await guarded("discount", d.ref, d.warnings, () => doDiscount(o, d));
  for (const d of drafts.orders) {
    const warnings = o.shopCurrency && d.body.currency !== o.shopCurrency
      ? [...d.warnings, "No historical exchange rate for the shop currency. Customer spend is unavailable for unconverted payments."]
      : [...d.warnings];
    await guarded("order", d.ref, warnings, async () => {
      const sourceId = String(d.body.sourceIdentifier);
      const { order } = await get(o.api, `/orders-by-source/${encodeURIComponent(sourceId)}`);
      const rawMetafields = d.metafields ?? [];
      let wantedMeta: MetafieldDraft[] = normalizeMetafields(rawMetafields);
      const refFields = rawMetafields.filter(({ type }) => type.endsWith("_reference"));
      if (refFields.length) {
        const resolved = await send(o.api, "POST", "/imports/resolve-metafields", { fields: refFields });
        wantedMeta = [...wantedMeta, ...(resolved.json.fields as MetafieldDraft[])];
        if (Array.isArray(resolved.json.skipped)) warnings.push(...(resolved.json.skipped as string[]));
      }
      if (order) {
        if (!wantedMeta.length) return { kind: "order", ref: d.ref, action: "unchanged", detail: `already in as #${order.number}`, warnings };
        const haveMeta: MetafieldDraft[] = (await get(o.api, `/metafields?ownerType=ORDER&ownerId=${encodeURIComponent(order.id)}`)).metafields ?? [];
        const metaTodo = diffMetafields(wantedMeta, haveMeta);
        if (!metaTodo.length) return { kind: "order", ref: d.ref, action: "unchanged", detail: `already in as #${order.number}`, warnings };
        if (o.dryRun) return { kind: "order", ref: d.ref, action: "update", detail: `set ${metaTodo.length} metafield(s)`, warnings };
        let pending = false;
        for (let i = 0; i < metaTodo.length; i += 25) {
          const res = await send(o.api, "PUT", "/imports/order-metafields", {
            metafields: metaTodo.slice(i, i + 25).map((m) => ({ ownerType: "ORDER", ownerId: order.id, namespace: m.namespace, key: m.key, type: m.type, value: m.value })),
          });
          pending ||= res.pending;
        }
        return { kind: "order", ref: d.ref, action: pending ? "pending_approval" : "update", detail: `set ${metaTodo.length} metafield(s)`, warnings };
      }
      if (o.dryRun) return { kind: "order", ref: d.ref, action: "create", warnings };
      const r = await send(o.api, "POST", "/orders/import", o.liveEvents ? { ...d.body, liveEvents: true } : d.body);
      if (r.pending) return { kind: "order", ref: d.ref, action: "pending_approval", warnings };
      let pending = false;
      if (wantedMeta.length && r.json?.id) {
        for (let i = 0; i < wantedMeta.length; i += 25) {
          const res = await send(o.api, "PUT", "/imports/order-metafields", {
            metafields: wantedMeta.slice(i, i + 25).map((m) => ({ ownerType: "ORDER", ownerId: r.json.id, namespace: m.namespace, key: m.key, type: m.type, value: m.value })),
          });
          pending ||= res.pending;
        }
      }
      return { kind: "order", ref: d.ref, action: pending ? "pending_approval" : "create", detail: pending ? undefined : `order #${r.json.number}`, warnings };
    });
  }
  for (const e of drafts.errors) await add({ kind: "source", ref: e.ref, action: "error", detail: e.message });
  for (const s of skips) await add({ kind: s.kind, ref: s.ref, action: "skip", detail: s.reason });
  const counts: Report["counts"] = {};
  for (const i of items) { const c = (counts[i.kind] ??= {}); c[i.action] = (c[i.action] ?? 0) + 1; }
  const report: Report = { dryRun: o.dryRun, items, counts, errors, runId: null };
  if (!o.dryRun && o.record !== false) {
    const r = await send(o.api, "POST", "/imports", { source: "shopify", format: o.format ?? "mixed", by: o.by, counts, report: { errors, warnings: items.flatMap((i) => (i.warnings ?? []).map((w) => `${i.ref}: ${w}`)) } });
    report.runId = r.json?.id ?? null;
  }
  return report;
}

export const SHOPIFY_HANDOFF = [
  "Arrange a PCI-compliant card transfer with the providers or keep existing subscriptions running on Shopify. Never copy card numbers.",
  "Invite customers to sign in with passwordless one-time codes. Shopify passwords do not transfer.",
  "Connect Stripe Tax and carrier keys in the destination shop and verify tax-inclusive pricing and shipping.",
  "Review external webhook destinations and reconnect Archway apps on both hosts before cutover.",
];

export function formatReport(r: Report): string {
  const lines = [`${r.dryRun ? "DRY RUN (nothing was written)" : "IMPORT"}${r.runId ? ` run ${r.runId}` : ""}`];
  for (const [kind, c] of Object.entries(r.counts)) lines.push(`${kind}: ${Object.entries(c).map(([a, n]) => `${n} ${a}`).join(", ")}`);
  for (const i of r.items) if (i.action !== "unchanged" || i.warnings?.length) lines.push(`  ${i.kind} ${i.ref}: ${i.action}${i.detail ? ` (${i.detail})` : ""}${i.warnings?.length ? ` [${i.warnings.join("; ")}]` : ""}`);
  lines.push("", "Before switching stores", ...SHOPIFY_HANDOFF.map((item, index) => `${index + 1}. ${item}`));
  return lines.join("\n");
}
