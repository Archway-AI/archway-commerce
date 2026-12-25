import { categoryIdOf } from "../catalog/taxonomy.ts";
import { inboundGid } from "../format.ts";
import { parseCsvRecords } from "./csv.ts";
import type { AddressDraft, CustomerDraft, Drafts, DiscountDraft, MetafieldDraft, ProductDraft, VariantDraft } from "./model.ts";
import { addExtra, parseMinor } from "./model.ts";
import { addUniqueWarning, normalizeImportedPhone } from "./phone.ts";

const yes = (v: string | undefined) => /^(true|yes|y|1)$/i.test((v ?? "").trim());
export const splitTags = (v: string | undefined) => (v ?? "").split(",").map((t) => t.trim()).filter(Boolean);
const orNull = (v: string | undefined) => (v === undefined || v.trim() === "" ? null : v.trim());
const handleOf = (v: string) => v.trim().toLowerCase();
export const csvValue = (row: Record<string, string>, ...keys: string[]) => keys.map((key) => row[key.toLowerCase()]).find((v) => v !== undefined);
export function csvRows(text: string) {
  const { headers, records } = parseCsvRecords(text);
  return { originalHeaders: headers, headers: headers.map((h) => h.toLowerCase()), records: records.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]))) };
}

const METAFIELD_HEADER = /\(product\.metafields\.([a-z0-9_-]+)\.([a-z0-9_-]+)\)\s*$/i;

// https://help.shopify.com/en/manual/products/import-export/using-csv
/** Shopify's Products export: the first row of a handle has the product, every row may carry a variant, extra rows may carry only an image. */
export function readProductsCsv(text: string, currency: string, into: Drafts): void {
  const { headers, records } = csvRows(text);
  if (records.length && !headers.includes("title")) { into.errors.push({ kind: "product", ref: "products.csv", message: 'not a Shopify product export: no "Title" column' }); return; }
  const metaColumns = headers.map((h) => ({ h, m: METAFIELD_HEADER.exec(h) })).filter((x) => x.m);
  const imagePositions = new Map<string, Map<string, number>>();
  const byHandle = new Map<string, ProductDraft>();
  const line = (i: number) => `products.csv line ${i + 2}`;
  for (const [i, r] of records.entries()) {
    const col = (...keys: string[]) => csvValue(r, ...keys);
    const title = col("Title");
    const handle = handleOf(col("URL handle", "Handle") || title?.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "");
    if (!handle) { into.errors.push({ kind: "product", ref: line(i), message: "row has no Handle" }); continue; }
    let p = byHandle.get(handle);
    if (!p) {
      if (!title?.trim()) { into.errors.push({ kind: "product", ref: line(i), message: `the first row of ${handle} has no Title` }); continue; }
      const status = (col("Status") ?? "").trim().toLowerCase();
      p = {
        ref: handle, sourceId: null, handle, title: title.trim(), descriptionHtml: col("Description", "Body (HTML)") ?? "", vendor: (col("Vendor") ?? "").trim(), productType: (col("Type") ?? "").trim(),
        tags: (col("Tags") ?? "").split(",").map((t) => t.trim()).filter(Boolean),
        // Older exports have only Published; newer ones have Status. A Status this engine does not know is imported as a draft, never as active.
        status: status === "draft" || status === "archived" || status === "unlisted" || status === "active" ? status : status ? "draft" : /^false$/i.test((col("Published") ?? "").trim()) ? "draft" : "active",
        seoTitle: orNull(col("SEO Title")), seoDescription: orNull(col("SEO Description")), variants: [], media: [], metafields: [], warnings: [],
      };
      const category = orNull(col("Product category"));
      if (category) {
        const name = inboundGid(category);
        const id = /^(?:[a-z]{2,3}(?:-\d+)*|import-[a-f0-9]{20})$/i.test(categoryIdOf(name)) ? name : null;
        if (!id && /^gid:/i.test(name)) {
          into.errors.push({ kind: "product", ref: line(i), message: "Invalid taxonomy category GID" });
          continue;
        }
        p.category = { id, name };
      }
      if (col("Gift card") !== undefined) p.isGiftCard = yes(col("Gift card"));
      // Our export writes Tax Code; Shopify's own export names it Variant Tax Code. Either column sets the code, the populated one first.
      if (col("Tax Code", "Variant Tax Code") !== undefined) p.taxCode = orNull(col("Tax Code")) ?? orNull(col("Variant Tax Code"));
      const meta: MetafieldDraft[] = [];
      for (const { h, m } of metaColumns) { const v = r[h]; if (v !== undefined && v !== "") meta.push({ namespace: m![1], key: m![2], type: "single_line_text_field", value: v }); }
      p.metafields = meta;
      byHandle.set(handle, p);
      into.products.push(p);
    }
    const collection = orNull(col("Collection"));
    if (collection) {
      const collectionHandle = handleOf(collection.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, ""));
      if (collectionHandle) addExtra(into, { kind: "collection", ref: collectionHandle, sourceId: null, data: {
        handle: collectionHandle, title: collection, descriptionHtml: "", sortOrder: "MANUAL", productRefs: [handle], addProductsOnly: true, ruleSet: null,
      } });
    }
    const src = orNull(col("Product image URL", "Image Src"));
    if (src && !p.media.some((m) => m.src === src)) {
      p.media.push({ src, alt: orNull(col("Image alt text")) });
      if (!imagePositions.has(handle)) imagePositions.set(handle, new Map());
      imagePositions.get(handle)!.set(src, Number(col("Image position")) || p.media.length);
    }
    const price = orNull(col("Price", "Variant Price"));
    const hasVariant = price !== null || orNull(col("SKU", "Variant SKU")) !== null || orNull(col("Option1 Value")) !== null;
    if (!hasVariant) continue;
    try {
      const options: VariantDraft["options"] = [];
      for (const n of [1, 2, 3]) {
        const name = orNull(col(`Option${n} Name`)) ?? (p.variants[0]?.options[n - 1]?.name ?? null), value = orNull(col(`Option${n} Value`));
        if (name && value) options.push({ name, value });
      }
      const fallback = options.length ? options : [{ name: "Title", value: "Default Title" }];
      const compare = orNull(col("Compare-at price", "Variant Compare At Price", "Variant Compare-at Price"));
      const qty = orNull(col("Inventory quantity", "Variant Inventory Qty"));
      const grams = orNull(col("Weight value (grams)", "Variant Grams"));
      p.variants.push({
        sku: orNull(col("SKU", "Variant SKU")), options: fallback, priceMinor: parseMinor(price ?? "0", currency), compareAtMinor: compare ? parseMinor(compare, currency) : null,
        barcode: orNull(col("Barcode", "Variant Barcode")), weightGrams: grams ? Math.round(Number(grams)) : null, taxable: col("Charge tax", "Variant Taxable") === undefined || col("Charge tax", "Variant Taxable") === "" ? true : yes(col("Charge tax", "Variant Taxable")),
        requiresShipping: col("Requires shipping", "Variant Requires Shipping") === undefined || col("Requires shipping", "Variant Requires Shipping") === "" ? true : yes(col("Requires shipping", "Variant Requires Shipping")),
        inventoryPolicy: (col("Continue selling when out of stock", "Variant Inventory Policy") ?? "").trim().toLowerCase() === "continue" ? "continue" : "deny",
        inventoryTracked: orNull(col("Inventory tracker", "Variant Inventory Tracker")) !== null, onHand: qty !== null && /^-?\d+$/.test(qty) ? Math.max(0, Number(qty)) : null,
        imageSrc: orNull(col("Variant image URL", "Variant Image")),
      });
      if (qty !== null && Number(qty) < 0) p.warnings.push(`variant ${orNull(col("SKU", "Variant SKU")) ?? i}: negative stock ${qty} imported as 0`);
    } catch (e) {
      into.errors.push({ kind: "product", ref: line(i), message: (e as Error).message });
    }
  }
  for (const p of byHandle.values()) {
    const positions = imagePositions.get(p.handle);
    if (positions) p.media.sort((a, b) => positions.get(a.src)! - positions.get(b.src)!);
    if (!p.variants.length) { p.warnings.push("the file gives this product no variant row; it is imported without variants"); continue; }
    const names = p.variants[0].options.map((o) => o.name).join("\u0000");
    if (p.variants.some((v) => v.options.map((o) => o.name).join("\u0000") !== names)) { into.errors.push({ kind: "product", ref: p.ref, message: "the variants do not all use the same option names" }); into.products.splice(into.products.indexOf(p), 1); }
  }
}

const ADDRESS_FIELDS: [keyof AddressDraft, string][] = [
  ["company", "Company"], ["address1", "Address1"], ["address2", "Address2"], ["city", "City"], ["provinceCode", "Province Code"], ["countryCode", "Country Code"], ["zip", "Zip"], ["phone", "Phone"],
];

// https://help.shopify.com/en/manual/customers/import-export-customers
/** Shopify's Customers export. Consent: only an explicit "yes" subscribes; anything else records nothing, so nobody is subscribed by import who did not say so. */
export function readCustomersCsv(text: string, into: Drafts): void {
  const { headers, records } = csvRows(text);
  if (records.length && !headers.includes("email")) { into.errors.push({ kind: "customer", ref: "customers.csv", message: 'not a Shopify customer export: no "Email" column' }); return; }
  for (const [i, r] of records.entries()) {
    const col = (...keys: string[]) => csvValue(r, ...keys);
    const email = (col("Email") ?? "").trim().toLowerCase();
    if (!email) { into.errors.push({ kind: "customer", ref: `customers.csv line ${i + 2}`, message: "row has no Email (Archway customers are keyed by email)" }); continue; }
    const warnings: string[] = [];
    const address: Record<string, string | null> = {};
    for (const [k, label] of ADDRESS_FIELDS) address[k] = orNull(col(`Default Address ${label}`));
    const defaultCountry = address.countryCode?.toUpperCase() ?? null;
    const addresses: AddressDraft[] = [];
    if (address.address1 && address.countryCode) {
      const addrPhone = normalizeImportedPhone(address.phone, defaultCountry);
      if (addrPhone.dropped) addUniqueWarning(warnings, "omitted invalid address phone number");
      addresses.push({
        ...(address as unknown as AddressDraft),
        countryCode: address.countryCode.toUpperCase(),
        phone: addrPhone.phone,
        firstName: orNull(col("First Name")),
        lastName: orNull(col("Last Name")),
      });
    } else if (Object.values(address).some(Boolean)) warnings.push("default address skipped: it needs Address1 and Country Code");
    const explicitPhone = orNull(col("Phone"));
    const customerPhone = normalizeImportedPhone(explicitPhone ?? address.phone, defaultCountry);
    if ((explicitPhone || !addresses.length) && customerPhone.dropped) addUniqueWarning(warnings, "omitted invalid customer phone number");
    const marketing = (col("Accepts Email Marketing") ?? "").trim().toLowerCase();
    const consent = marketing === "yes" || marketing === "true" ? { marketingState: "SUBSCRIBED" as const, consentUpdatedAt: null }
      : marketing === "unsubscribed" ? { marketingState: "UNSUBSCRIBED" as const, consentUpdatedAt: null } : null;
    const smsConsent = yes(col("Accepts SMS Marketing")) ? { marketingState: "SUBSCRIBED", consentUpdatedAt: null } : undefined;
    into.customers.push({
      ref: `customers.csv line ${i + 2}`, sourceId: orNull(col("Customer ID")), email, firstName: orNull(col("First Name")), lastName: orNull(col("Last Name")), phone: customerPhone.phone,
      addresses, consent, smsConsent, warnings,
      tags: col("Tags") === undefined ? undefined : splitTags(col("Tags")),
      note: col("Note") === undefined ? undefined : orNull(col("Note")),
      taxExempt: col("Tax Exempt") === undefined ? undefined : yes(col("Tax Exempt")),
    });
  }
}

// https://help.shopify.com/en/manual/discounts/export-discount-codes
// Archway Rules carries optional rule details for Archway's own CSV round trip.
export function readDiscountsCsv(text: string, currency: string, into: Drafts): void {
  const { headers, records } = csvRows(text);
  if (records.length && !["code", "discount code", "name", "discount name", "method", "discount method"].some((header) => headers.includes(header))) {
    into.errors.push({ kind: "discount", ref: "discounts.csv", message: 'no "Code" or "Method" column' });
    return;
  }
  for (const [i, r] of records.entries()) {
    const col = (...keys: string[]) => csvValue(r, ...keys);
    const lineRef = `discounts.csv line ${i + 2}`;
    const method = (col("Method", "Discount method") ?? col("Discount type"))?.trim().toLowerCase().startsWith("automatic") ? "automatic" : "code";
    const title = orNull(col("Title", "Discount title", "Automatic discount title", "Name", "Discount name"));
    const code = orNull(col("Code", "Discount Code", "Name", "Discount name"))?.toUpperCase() ?? (method === "automatic" ? title : null);
    const ref = code ?? lineRef;
    try {
      if (!code) throw new Error("row has no code or automatic discount title");
      const type = (col("Value Type", "Discount Value Type", "Type", "Discount Type") || "percentage").trim().toLowerCase().replace(/[ -]+/g, "_");
      const value = (col("Value", "Discount Value", "Discount Amount") ?? "").trim().replace(/^-/, "");
      const pct = type.startsWith("percent");
      const kind = pct ? "percentage" : type.startsWith("fixed") ? "fixed_amount" : type === "buy_x_get_y" || type === "free_shipping" ? type : null;
      if (!kind) {
        into.skips.push({ kind: "discount", ref, reason: `Value Type "${type}" is not supported` });
        continue;
      }
      const rules = readDiscountRules(col("Archway Rules") || "{}");
      const eligibility = orNull(col("Eligibility Type"));
      if (rules.customerTargeted || (eligibility && !["all", "all customers", "all buyers"].includes(eligibility.toLowerCase()))) {
        into.skips.push({ kind: "discount", ref, reason: "the CSV customer target cannot be resolved in this shop" });
        continue;
      }
      const hasPercent = kind === "percentage" || kind === "buy_x_get_y";
      if (hasPercent && !/^\d+(?:\.\d+)?%?$/.test(value)) throw new Error("row has no valid Value");
      if (kind === "fixed_amount" && !value) throw new Error("row has no valid Value");
      const min = orNull(col("Minimum Subtotal", "Minimum Purchase Amount"));
      const limit = orNull(col("Usage Limit", "Limit Total Times"));
      const status = (col("Status") || "active").trim().toLowerCase();
      const exportCurrency = orNull(col("Currency", "Value Currency"));
      const moneyCurrency = (exportCurrency ?? currency).toUpperCase();
      into.discounts.push({
        ref, code, title, method, sourceId: orNull(col("Id", "Discount ID")), kind, percentOff: hasPercent ? Number(value.replace("%", "")).toFixed(2) : null,
        amountOffMinor: kind === "fixed_amount" ? parseMinor(value, moneyCurrency) : null, currency: exportCurrency?.toUpperCase() ?? (kind === "fixed_amount" ? moneyCurrency : null),
        minSubtotalMinor: min ? parseMinor(min, moneyCurrency) : 0,
        usageLimit: limit ? Number(limit) : null, oncePerCustomer: yes(col("Once Per Customer", "Limit One Use Per Customer")), startsAt: orNull(col("Starts At", "Start")), endsAt: orNull(col("Ends At", "End")),
        status, active: status === "active" || status === "enabled" || status === "scheduled", warnings: [],
        class: rules.class, minQuantity: rules.minQuantity, combinesWith: rules.combinesWith,
        productRefs: rules.productRefs, collectionRefs: rules.collectionRefs, getProductRefs: rules.getProductRefs, getCollectionRefs: rules.getCollectionRefs,
        buyQuantity: rules.buyQuantity, getQuantity: rules.getQuantity, maxShippingMinor: rules.maxShippingMinor,
      });
    } catch (e) {
      into.errors.push({ kind: "discount", ref, message: (e as Error).message });
    }
  }
}

function readDiscountRules(input: string) {
  const value: unknown = JSON.parse(input);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Archway Rules must be an object");
  const row = value as Record<string, unknown>;
  const strList = (input: unknown) => Array.isArray(input) ? input.filter((value): value is string => typeof value === "string") : undefined;
  const int = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const discountClass = row.discountClass;
  const combinesWith = row.combinesWith as Record<string, unknown> | undefined;
  const shipping = typeof row.maxShippingMinor === "string" && /^\d+$/.test(row.maxShippingMinor) ? Number(row.maxShippingMinor) : row.maxShippingMinor;
  return {
    class: discountClass === "order" || discountClass === "product" || discountClass === "shipping" ? discountClass : undefined,
    productRefs: strList(row.productRefs ?? row.productIds), collectionRefs: strList(row.collectionRefs ?? row.collectionIds),
    getProductRefs: strList(row.getProductRefs ?? row.getProductIds), getCollectionRefs: strList(row.getCollectionRefs ?? row.getCollectionIds),
    customerTargeted: Boolean(strList(row.customerIds)?.length),
    combinesWith: combinesWith && typeof combinesWith.product === "boolean" && typeof combinesWith.order === "boolean" && typeof combinesWith.shipping === "boolean"
      ? { product: combinesWith.product, order: combinesWith.order, shipping: combinesWith.shipping } : undefined,
    minQuantity: int(row.minQuantity), buyQuantity: int(row.buyQuantity), getQuantity: int(row.getQuantity), maxShippingMinor: int(shipping),
  } satisfies Partial<DiscountDraft> & { customerTargeted: boolean };
}
