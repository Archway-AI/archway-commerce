import { inboundGid, parseGid } from "../format.ts";
import { variantSourceId } from "./inventory-source.ts";
import type { AddressDraft, CustomerDraft, Drafts, DiscountDraft, MetafieldDraft, OrderDraft, ProductDraft, VariantDraft, SourceImage, MenuItemDraft, PlanDraft } from "./model.ts";
import { addExtra, parseMinor } from "./model.ts";
import { addUniqueWarning, normalizeImportedPhone } from "./phone.ts";
import { minorAsNumber, numberAsMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";

type J = Record<string, any>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const moneyOf = (set: J | null | undefined): string | null => {
  const value = set?.shopMoney?.amount ?? set?.amount;
  return typeof value === "number" ? String(value) : str(value);
};
function presentment(set: J | null | undefined) {
  const presentmentCurrency = str(set?.presentmentMoney?.currencyCode)?.toUpperCase();
  const amount = moneyOf(set?.presentmentMoney);
  return presentmentCurrency && amount !== null ? { presentmentCurrency, presentmentAmountMinor: parseMinor(amount, presentmentCurrency) } : {};
}
const bulkKey = (id: unknown) => typeof id === "string" ? inboundGid(id) : id;
const idOf = (gidValue: unknown): string | null => { const g = typeof gidValue === "string" ? parseGid(gidValue) : null; return g ? g.id : null; };

const typeOf = (node: J) => str(node.__typename) ?? (typeof node.id === "string" ? parseGid(node.id)?.type : undefined);
const asRecords = (v: unknown): J[] => Array.isArray(v) ? v.filter((item): item is J => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
const connection = (v: J | null | undefined): J[] => asRecords(v?.nodes ?? v?.edges?.map((edge: J) => edge.node) ?? v);
const text = (v: unknown) => typeof v === "string" ? v : "";
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
const refOf = (node: J) => idOf(node.id) ?? str(node.id);
type Kids = (node: J, type: string) => J[];
const childrenOf = (node: J, kids: Kids, type: string, field: string) => [...kids(node, type), ...connection(node[field])];
const readMetafields = (node: J, kids: Kids): MetafieldDraft[] =>
  childrenOf(node, kids, "Metafield", "metafields").map((m) => ({
    namespace: String(m.namespace),
    key: String(m.key),
    type: String(m.type ?? "single_line_text_field"),
    value: String(m.value),
  }));

function address(a: J | null | undefined): AddressDraft | null {
  if (!a) return null;
  const address1 = str(a.address1), countryCode = str(a.countryCodeV2 ?? a.countryCode ?? a.country_code);
  if (!address1 || !countryCode) return null;
  return {
    address1, address2: str(a.address2), city: str(a.city), company: str(a.company), countryCode: countryCode.toUpperCase(), firstName: str(a.firstName), lastName: str(a.lastName),
    phone: str(a.phone), provinceCode: str(a.provinceCode ?? a.province_code), zip: str(a.zip),
  };
}

function customerAddress(a: J | null | undefined, warnings: string[]): AddressDraft | null {
  const draft = address(a);
  if (!draft) return null;
  const { phone, dropped } = normalizeImportedPhone(draft.phone, draft.countryCode);
  if (dropped) addUniqueWarning(warnings, "omitted invalid address phone number");
  return { ...draft, phone };
}


/** Shopify's product status. A value this engine does not know (a status Shopify adds later) is imported as a draft, never as the most visible state. */
const productStatusOf = (status: unknown): ProductDraft["status"] =>
  ({ ACTIVE: "active", DRAFT: "draft", ARCHIVED: "archived", UNLISTED: "unlisted" } as const)[String(status ?? "ACTIVE").toUpperCase() as "ACTIVE"] ?? "draft";
export type BulkCounts = Record<string, number>;

export function readBulkJsonl(text: string, currency: string, into: Drafts, attachedPlans = false): BulkCounts {
  return readBulkLines(text.split(/\r?\n/), currency, into, attachedPlans);
}

// https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries
function readBulkLines(lines: Iterable<string>, currency: string, into: Drafts, attachedPlans: boolean): BulkCounts {
  const nodes: J[] = [];
  const counts: BulkCounts = {};
  let i = 0;
  for (const raw of lines) {
    i++;
    if (!raw.trim()) continue;
    try {
      const node = JSON.parse(raw);
      if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error("invalid node");
      nodes.push(node);
    } catch { into.errors.push({ kind: "source", ref: `bulk line ${i}`, message: "not a JSON object" }); }
  }
  const children = new Map<unknown, J[]>();
  for (const n of nodes) if (typeof n.__parentId === "string") {
    const parent = inboundGid(n.__parentId);
    (children.get(parent) ?? children.set(parent, []).get(parent)!).push(n);
  }
  const kids = (n: J, type: string) => (children.get(bulkKey(n.id)) ?? []).filter((c) => typeOf(c) === type);
  const planIds = new Set(into.extra.flatMap((draft) => draft.kind === "sellingPlanGroup" && draft.sourceId ? [draft.sourceId] : []));
  for (const n of nodes) {
    const type = typeOf(n);
    if (attachedPlans ? type !== "SellingPlanGroup" : typeof n.__parentId === "string") continue;
    if (type === "SellingPlanGroup") {
      const id = refOf(n);
      if (id && planIds.has(id)) continue;
      if (id) planIds.add(id);
    }
    counts[type ?? "unknown"] = (counts[type ?? "unknown"] ?? 0) + 1;
    try {
      if (type === "Product") into.products.push(product(n, kids, currency));
      else if (type === "Customer") {
        const draft = customer(n, kids);
        if (draft) into.customers.push(draft);
        else into.skips.push({ kind: "customer", ref: idOf(n.id) ?? "unknown customer", reason: "Shopify provides no email and Archway requires one" });
      }
      else if (type === "Order") into.orders.push(order(n, kids));
      else if (type === "DiscountCodeNode" || type === "DiscountAutomaticNode" || type === "DiscountNode") readDiscount(n, kids, currency, into);
      else if (!readExtra(n, kids, currency, into)) {
        into.skips.push({ kind: type ?? "unknown", ref: refOf(n) ?? "unknown", reason: "this bulk record type is not supported" });
      }
    } catch (e) {
      into.errors.push(type === "Customer"
        ? { kind: "customer", ref: idOf(n.id) ?? "unknown customer", message: "invalid Shopify customer record" }
        : { kind: type ? type[0].toLowerCase() + type.slice(1) : "unknown", ref: String(n.handle ?? n.name ?? n.id ?? "unknown"), message: (e as Error).message });
    }
  }
  return counts;
}

// https://shopify.dev/docs/api/admin-graphql/latest/objects/Product
function product(n: J, kids: Kids, currency: string): ProductDraft {
  const handle = str(n.handle)?.toLowerCase(), title = str(n.title);
  if (!handle || !title) throw new Error("Product has no handle or title");
  const warnings: string[] = [];
  const variants: VariantDraft[] = childrenOf(n, kids, "ProductVariant", "variants").map((v) => {
    const opts = (v.selectedOptions ?? []).map((o: J) => ({ name: String(o.name), value: String(o.value) }));
    const weight = v.inventoryItem?.measurement?.weight ?? v.weight;
    const grams = weight && typeof weight.value === "number" ? Math.round(weight.value * ({ GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.3495, POUNDS: 453.592 } as Record<string, number>)[String(weight.unit ?? "GRAMS")]) : null;
    return {
      sourceId: refOf(v), sku: str(v.sku), options: opts.length ? opts : [{ name: "Title", value: "Default Title" }], priceMinor: parseMinor(v.price ?? "0", currency),
      compareAtMinor: v.compareAtPrice != null ? parseMinor(v.compareAtPrice, currency) : null, barcode: str(v.barcode), weightGrams: grams,
      taxable: v.taxable !== false, requiresShipping: v.inventoryItem?.requiresShipping ?? v.requiresShipping ?? true,
      inventoryPolicy: String(v.inventoryPolicy ?? "DENY").toUpperCase() === "CONTINUE" ? "continue" : "deny", inventoryTracked: v.inventoryItem?.tracked ?? true,
      onHand: typeof v.inventoryQuantity === "number" ? Math.max(0, v.inventoryQuantity) : null, imageSrc: str(v.image?.url ?? v.image?.src),
    };
  });
  if (!variants.length) warnings.push("the file gives this product no ProductVariant lines; it is imported without variants");
  const media = [...kids(n, "MediaImage"), ...childrenOf(n, kids, "ProductImage", "images"), ...connection(n.media).filter((item) => item.image)].map((m) => ({ src: str(m.image?.url ?? m.originalSource?.url ?? m.url ?? m.src), alt: str(m.alt ?? m.image?.altText) }))
    .filter((m): m is { src: string; alt: string | null } => m.src !== null);
  const category = n.category ? { id: str(n.category.id), name: str(n.category.fullName ?? n.category.name) ?? "" } : undefined;
  return {
    ref: handle, sourceId: idOf(n.id), handle, title, descriptionHtml: typeof n.descriptionHtml === "string" ? n.descriptionHtml : "", vendor: str(n.vendor) ?? "", productType: str(n.productType) ?? "",
    tags: Array.isArray(n.tags) ? n.tags.map(String) : [], status: productStatusOf(n.status),
    seoTitle: str(n.seo?.title), seoDescription: str(n.seo?.description), category, variants, media,
    isGiftCard: typeof n.isGiftCard === "boolean" ? n.isGiftCard : undefined,
    metafields: readMetafields(n, kids), warnings,
  };
}

// https://shopify.dev/docs/api/admin-graphql/latest/objects/Customer
function customer(n: J, kids: Kids): CustomerDraft | null {
  const email = str(n.defaultEmailAddress?.emailAddress ?? n.email)?.toLowerCase();
  if (!email) return null;
  const warnings: string[] = [];
  const list = [n.defaultAddress, ...connection(n.addresses), ...childrenOf(n, kids, "MailingAddress", "addressesV2")].map((entry) => customerAddress(entry, warnings));
  const addresses = list.filter((a, i): a is AddressDraft => a !== null && list.findIndex((b) => b && JSON.stringify(b) === JSON.stringify(a)) === i);
  const defaultCountry = str(n.defaultAddress?.countryCodeV2 ?? n.defaultAddress?.countryCode ?? n.defaultAddress?.country_code)?.toUpperCase() ?? addresses[0]?.countryCode ?? null;
  const { phone, dropped } = normalizeImportedPhone(str(n.defaultPhoneNumber?.phoneNumber ?? n.phone), defaultCountry);
  if (dropped) addUniqueWarning(warnings, "omitted invalid customer phone number");
  const c = n.defaultEmailAddress ?? n.emailMarketingConsent ?? null;
  const state = c ? String(c.marketingState ?? "").toUpperCase() : "";
  const sms = n.defaultPhoneNumber?.smsMarketingConsent ?? n.smsMarketingConsent;
  const smsState = str(sms?.state ?? sms?.marketingState)?.toUpperCase();
  const metafields = readMetafields(n, kids);
  return {
    ref: idOf(n.id) ?? "unknown customer", sourceId: idOf(n.id), email, firstName: str(n.firstName), lastName: str(n.lastName), phone, addresses, warnings,
    tags: n.tags === undefined ? undefined : strings(n.tags), note: n.note === undefined ? undefined : str(n.note),
    taxExempt: typeof n.taxExempt === "boolean" ? n.taxExempt : undefined,
    smsConsent: smsState ? { marketingState: smsState, consentUpdatedAt: str(sms?.updatedAt ?? sms?.consentUpdatedAt) } : null,
    consent: state === "SUBSCRIBED" || state === "UNSUBSCRIBED" ? { marketingState: state, consentUpdatedAt: str(c.marketingUpdatedAt ?? c.consentUpdatedAt) } : null,
    ...(metafields.length ? { metafields } : {}),
  };
}

// https://shopify.dev/docs/api/admin-graphql/latest/objects/Order
function order(n: J, kids: Kids): OrderDraft {
  const sourceId = refOf(n)!;
  const currency = String(n.currencyCode ?? n.totalPriceSet?.shopMoney?.currencyCode ?? "").toUpperCase();
  if (!currency) throw new Error("Order has no currencyCode");
  const m = (set: J | null | undefined, fallback?: string) => { const v = moneyOf(set) ?? fallback; return v === undefined ? undefined : parseMinor(v, currency); };
  const total = m(n.totalPriceSet);
  const { presentmentCurrency, presentmentAmountMinor: presentmentTotalMinor } = presentment(n.totalPriceSet);
  const email = str(n.email ?? n.customer?.defaultEmailAddress?.emailAddress ?? n.customer?.email)?.toLowerCase() ?? null;
  if (total === undefined) throw new Error("Order has no totalPriceSet");
  const warnings: string[] = [];
  const taxLines = (source: unknown) => asRecords(source).map((tax) => ({
    title: text(tax.title), rate: typeof tax.rate === "number" ? tax.rate : null, amountMinor: m(tax.priceSet, "0")!,
  }));
  const lineNodes = childrenOf(n, kids, "LineItem", "lineItems");
  const lineItems = lineNodes.map((l) => {
    const taxes = taxLines(l.taxLines);
    const allocations = asRecords(l.discountAllocations);
    // A line's discountAllocations are all its discounts, the order's share included; an empty list says it had none.
    const discount = Array.isArray(l.discountAllocations) && (allocations.length || l.totalDiscountSet === undefined)
      ? allocations.reduce((sum, allocation) => sum + m(allocation.allocatedAmountSet, "0")!, 0) : m(l.totalDiscountSet);
    return {
      title: String(l.title ?? l.name), variantTitle: str(l.variantTitle), sku: str(l.sku), quantity: Number(l.quantity),
      priceMinor: m(l.originalUnitPriceSet ?? l.discountedUnitPriceSet, l.originalUnitPrice ?? "0")!,
      ...(discount !== undefined ? { discountMinor: discount } : {}),
      ...(taxes.length ? { taxLines: taxes, taxMinor: taxes.reduce((sum, tax) => sum + tax.amountMinor, 0) } : {}),
      requiresShipping: l.requiresShipping !== false, sourceId: refOf(l) ?? undefined,
      ...(typeof l.isGiftCard === "boolean" ? { isGiftCard: l.isGiftCard } : {}),
    };
  });
  const indexOfLine = new Map(lineNodes.map((l, i) => [bulkKey(l.id), i]));
  const fulfillmentNodes = childrenOf(n, kids, "Fulfillment", "fulfillments");
  const fulfillments = fulfillmentNodes.map((f) => {
    const items = childrenOf(f, kids, "FulfillmentLineItem", "fulfillmentLineItems");
    const track = Array.isArray(f.trackingInfo) ? f.trackingInfo[0] : null;
    const status = String(f.status ?? "SUCCESS").toUpperCase();
    return {
      sourceId: idOf(f.id)!, status: status === "CANCELLED" ? "cancelled" : status === "FAILURE" || status === "ERROR" ? "failure" : "success", trackingCompany: str(track?.company),
      trackingNumber: str(track?.number), trackingUrl: str(track?.url), createdAt: str(f.createdAt) ?? undefined,
      lineItems: items.map((it) => ({ lineIndex: indexOfLine.get(bulkKey(it.lineItem?.id)) ?? -1, quantity: Number(it.quantity) })),
    };
  });
  if (fulfillments.some((f) => f.lineItems.some((x) => x.lineIndex < 0))) throw new Error("a FulfillmentLineItem points at a line the order does not have");
  if (fulfillments.some((fulfillment) => !fulfillment.lineItems.length)) warnings.push("Shopify did not list the fulfilled items for at least one fulfillment");
  const refunds = childrenOf(n, kids, "Refund", "refunds").map((r) => ({
    sourceId: idOf(r.id)!, amountMinor: m(r.totalRefundedSet, "0")!, note: str(r.note), createdAt: str(r.createdAt) ?? undefined,
    ...presentment(r.totalRefundedSet), ...refundDetail(r, kids, indexOfLine, m),
  }));
  const status = String(n.displayFinancialStatus ?? "PENDING").toUpperCase().replace(/ /g, "_");
  const known = ["PENDING", "AUTHORIZED", "PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED", "VOIDED", "EXPIRED"];
  if (!known.includes(status)) throw new Error(`displayFinancialStatus ${status} is not one Archway keeps`);
  // A file may give the order's freight in Shopify's singular shippingLine field only (Codex IMPREV2 #2): it is read as one shipping line, its price
  // and tax lines as a plural shipping line's are. Plural lines, when the file has them, are the order's shipping lines.
  const plural = childrenOf(n, kids, "ShippingLine", "shippingLines");
  const singular = n.shippingLine && typeof n.shippingLine === "object" && (n.shippingLine.originalPriceSet || n.shippingLine.taxLines) ? [n.shippingLine] : [];
  // A shipping line's price after its discounts is its discountedPriceSet, or its price less its discountAllocations when the file has only those
  // (an empty list took nothing off).
  const shippingLines = (plural.length ? plural : singular).map((shipping: J) => {
    const priceMinor = m(shipping.originalPriceSet, "0")!;
    const allocations = asRecords(shipping.discountAllocations);
    const allocated = sumMinor(allocations.map((allocation) => BigInt(m(allocation.allocatedAmountSet, "0")!)));
    return {
      title: text(shipping.title), priceMinor,
      discountedPriceMinor: m(shipping.discountedPriceSet)
        ?? (Array.isArray(shipping.discountAllocations) ? minorAsNumber(positiveMinor(subtractMinor(BigInt(priceMinor), allocated))) : undefined),
      taxLines: taxLines(shipping.taxLines),
    };
  });
  const transactions = childrenOf(n, kids, "OrderTransaction", "transactions").map((transaction) => {
    const transactionCurrency = str(transaction.amountSet?.shopMoney?.currencyCode) ?? currency;
    return {
      sourceId: refOf(transaction), kind: text(transaction.kind), gateway: str(transaction.gateway), status: text(transaction.status),
      amountMinor: parseMinor(moneyOf(transaction.amountSet) ?? "0", transactionCurrency), currency: transactionCurrency,
      ...presentment(transaction.amountSet), processedAt: str(transaction.processedAt ?? transaction.createdAt) ?? undefined,
      parentSourceId: transaction.parentTransaction ? refOf(transaction.parentTransaction) : null, paymentId: str(transaction.paymentId),
    };
  });
  const discountApplications = [
    ...connection(n.discountApplications), ...["AutomaticDiscountApplication", "DiscountCodeApplication", "ManualDiscountApplication", "ScriptDiscountApplication"]
      .flatMap((type) => kids(n, type)),
  ].map((application) => ({
    type: String(typeOf(application) ?? "DiscountApplication"), title: text(application.title ?? application.code),
    valueType: String(typeOf(application.value ?? {}) ?? (application.value?.percentage !== undefined ? "PricingPercentageValue" : "MoneyV2")),
    value: String(application.value?.percentage ?? application.value?.amount ?? ""), targetType: str(application.targetType), allocationMethod: str(application.allocationMethod),
  }));
  const rawOutstanding = m(n.totalOutstandingSet);
  const body: Record<string, unknown> = {
    sourceIdentifier: sourceId, name: str(n.name) ?? undefined, email, phone: str(n.phone), currency, processedAt: str(n.processedAt ?? n.createdAt),
    financialStatus: status, ...(typeof n.taxesIncluded === "boolean" ? { taxesIncluded: n.taxesIncluded } : {}), fulfillmentStatus: str(n.displayFulfillmentStatus) ?? undefined, cancelledAt: str(n.cancelledAt), closedAt: str(n.closedAt), note: str(n.note), tags: Array.isArray(n.tags) ? n.tags.map(String) : [],
    lineItems, fulfillments, refunds, totalMinor: total,
    // Shopify returns negative totalOutstandingSet when a paid order is edited downward before issuing a refund; clamp to 0 owed.
    outstandingMinor: rawOutstanding === undefined ? undefined : minorAsNumber(positiveMinor(numberAsMinor(rawOutstanding))),
    currentTotalMinor: m(n.currentTotalPriceSet), presentmentCurrency, presentmentTotalMinor,
    // Shopify's subtotal (the line items after their own discounts), when the file has it: writes.ts keeps it when the order's figures constrain it.
    ...(m(n.subtotalPriceSet) !== undefined ? { subtotalMinor: m(n.subtotalPriceSet) } : {}), shippingMinor: m(n.totalShippingPriceSet, "0"), taxMinor: m(n.totalTaxSet, "0"), discountMinor: m(n.totalDiscountsSet, "0"),
    shippingTitle: str(n.shippingLine?.title) ?? shippingLines[0]?.title, shippingLines, transactions, discountApplications, taxLines: taxLines(n.taxLines), discountCodes: Array.isArray(n.discountCodes) ? n.discountCodes.map(String) : [],
    shippingAddress: address(n.shippingAddress), billingAddress: address(n.billingAddress),
    ...(str(n.sourceName) ? { sourceName: str(n.sourceName) } : {}),
  };
  const nameDigits = /\d+/.exec(String(n.name ?? ""));
  if (typeof n.number === "number") body.number = n.number;
  else if (nameDigits) body.number = Number(nameDigits[0]);
  const metafields = readMetafields(n, kids);
  return { ref: String(n.name ?? sourceId), body, ...(metafields.length ? { metafields } : {}), warnings };
}

/**
 * What one Shopify refund gave back for each line and for the shipping: its RefundLineItems (units, subtotalSet, totalTaxSet, restockType) and
 * RefundShippingLines (subtotalAmountSet, taxAmountSet). A bulk export lists them as child lines of the refund; a GraphQL read nests them.
 * https://shopify.dev/docs/api/admin-graphql/latest/objects/Refund
 */
export function refundDetail(r: J, kids: Kids, indexOfLine: Map<unknown, number>, m: (set: J | null | undefined, fallback?: string) => number | undefined) {
  const lineItems = childrenOf(r, kids, "RefundLineItem", "refundLineItems").map((item) => {
    const lineIndex = indexOfLine.get(bulkKey(item.lineItem?.id));
    if (lineIndex === undefined) throw new Error("a RefundLineItem points at a line the order does not have");
    const restock = String(item.restockType ?? "NO_RESTOCK").toUpperCase();
    return {
      lineIndex, quantity: Number(item.quantity), subtotalMinor: m(item.subtotalSet, "0")!, taxMinor: m(item.totalTaxSet, "0")!,
      restockType: restock === "RETURN" || restock === "CANCEL" ? restock : "NO_RESTOCK",
    };
  });
  const shipping = childrenOf(r, kids, "RefundShippingLine", "refundShippingLines");
  return {
    ...(lineItems.length ? { lineItems } : {}),
    ...(shipping.length ? {
      shippingMinor: shipping.reduce((sum, s) => sum + m(s.subtotalAmountSet, "0")!, 0),
      shippingTaxMinor: shipping.reduce((sum, s) => sum + m(s.taxAmountSet, "0")!, 0),
    } : {}),
  };
}

const discountTypes = {
  DiscountCodeBasic: "basic", DiscountAutomaticBasic: "basic",
  DiscountCodeFreeShipping: "free_shipping", DiscountAutomaticFreeShipping: "free_shipping",
  DiscountCodeBxgy: "buy_x_get_y", DiscountAutomaticBxgy: "buy_x_get_y",
} as const;

function discountTarget(items: J | null | undefined) {
  return {
    products: connection(items?.products).map((p) => str(p.handle) ?? refOf(p)).filter((p): p is string => p !== null),
    collections: connection(items?.collections).map((c) => str(c.handle) ?? refOf(c)).filter((c): c is string => c !== null),
    variants: connection(items?.productVariants).length,
  };
}

// https://shopify.dev/docs/api/admin-graphql/latest/objects/DiscountNode
// https://shopify.dev/docs/api/admin-graphql/latest/objects/DiscountCodeBxgy
// https://shopify.dev/docs/api/admin-graphql/latest/objects/DiscountAutomaticFreeShipping
function readDiscount(n: J, kids: Kids, currency: string, into: Drafts): void {
  const discount = n.discount ?? n.codeDiscount ?? n.automaticDiscount;
  const type = discount?.__typename;
  const subtype = type ? discountTypes[type as keyof typeof discountTypes] : "basic";
  const sourceId = refOf(n);
  const title = str(discount?.title);
  const ref = title ?? sourceId ?? "unknown";
  const method = n.automaticDiscount || (typeof type === "string" && type.startsWith("DiscountAutomatic")) ? "automatic" : "code";
  const skip = (reason: string) => into.skips.push({ kind: "discount", ref, reason });
  if (!discount || !subtype) {
    skip(`${type ?? "discount without a body"} is not supported by the importer`);
    return;
  }
  const context = discount.context?.__typename;
  if (context && context !== "DiscountBuyerSelectionAll" && context !== "DiscountCustomerAll") {
    skip("discount has customer eligibility rules that the importer cannot carry over");
    return;
  }
  if (discount.appliesOnOneTimePurchase === false || discount.customerGets?.appliesOnOneTimePurchase === false || discount.customerBuys?.isOneTimePurchase === false) {
    skip("subscription-only discounts require subscription migration");
    return;
  }
  const gets = discountTarget(discount.customerGets?.items);
  const buys = discountTarget(discount.customerBuys?.items);
  if (gets.variants || buys.variants || kids(n, "ProductVariant").length) {
    skip("variant-scoped discounts would be broader in Archway");
    return;
  }
  if (subtype === "free_shipping" && discount.destinationSelection?.__typename !== "DiscountCountryAll") {
    skip("Archway does not support destination restrictions on free shipping");
    return;
  }
  const value = discount.customerGets?.value;
  const percent = subtype === "buy_x_get_y" ? value?.effect?.percentage : value?.percentage;
  const amount = subtype === "basic" ? value?.amount?.amount ?? value?.amount : undefined;
  if (subtype === "basic" && percent === undefined && amount === undefined) {
    skip("discount does not specify a percentage or fixed amount");
    return;
  }
  if (value?.appliesOnEachItem) {
    skip("fixed discount applies to every unit and Archway uses a single fixed amount");
    return;
  }
  const buyQuantity = subtype === "buy_x_get_y" ? Number(discount.customerBuys?.value?.quantity) : null;
  const getQuantity = subtype === "buy_x_get_y" ? Number(value?.quantity?.quantity ?? value?.quantity) : null;
  if (subtype === "buy_x_get_y" && (
    percent === undefined || !buyQuantity || !getQuantity || Number(discount.usesPerOrderLimit) > 0
  )) {
    skip("Archway needs quantity-based purchase and percentage reward without a per-order limit");
    return;
  }
  if (subtype === "buy_x_get_y" && (buys.products.length || buys.collections.length) && !gets.products.length && !gets.collections.length) {
    skip("Archway treats an unrestricted reward as the same scope as the restricted purchase");
    return;
  }
  const kind = subtype === "basic" ? percent !== undefined ? "percentage" : "fixed_amount" : subtype;
  const discountClass = kind === "free_shipping" ? "shipping" : kind === "buy_x_get_y" || discount.discountClasses?.includes("PRODUCT") ? "product" : undefined;
  const productRefs = subtype === "buy_x_get_y" ? buys.products : gets.products;
  const collectionRefs = subtype === "buy_x_get_y" ? buys.collections : gets.collections;
  const amountCurrency = str(value?.amount?.currencyCode ?? discount.maximumShippingPrice?.currencyCode);
  const minimum = discount.minimumRequirement?.greaterThanOrEqualToSubtotal?.amount ?? discount.minimumRequirement?.greaterThanOrEqualToSubtotal;
  const minimumCurrency = str(discount.minimumRequirement?.greaterThanOrEqualToSubtotal?.currencyCode);
  if (amountCurrency && minimumCurrency && amountCurrency !== minimumCurrency) {
    skip("discount uses different currencies for the benefit and the minimum");
    return;
  }
  const moneyCurrency = amountCurrency ?? minimumCurrency ?? currency;
  const status = String(discount.status ?? "ACTIVE").toUpperCase();
  const redeemCodes = [...childrenOf(n, kids, "DiscountRedeemCode", "codes"), ...connection(discount.codes)];
  const codes = method === "automatic" ? [{ code: title ?? sourceId, id: n.id }] : redeemCodes.length ? redeemCodes : [{ code: discount.code, id: n.id }];
  for (const redeem of codes) {
    const raw = str(redeem.code);
    if (!raw) {
      skip("discount has no redeemable code or automatic discount title");
      continue;
    }
    const code = method === "code" ? raw.toUpperCase() : raw;
    const combines = discount.combinesWith;
    const draft: DiscountDraft = {
      ref: code, code, sourceId: refOf(redeem) ?? sourceId, title, method, kind, class: discountClass,
      percentOff: percent !== undefined ? (Number(percent) * 100).toFixed(2) : null, amountOffMinor: amount !== undefined ? parseMinor(amount, moneyCurrency) : null,
      currency: amount !== undefined || discount.maximumShippingPrice ? moneyCurrency : null, minSubtotalMinor: minimum ? parseMinor(minimum, moneyCurrency) : 0,
      minQuantity: Number(discount.minimumRequirement?.greaterThanOrEqualToQuantity ?? 0), productRefs, collectionRefs,
      buyQuantity, getQuantity, getProductRefs: subtype === "buy_x_get_y" ? gets.products : undefined,
      getCollectionRefs: subtype === "buy_x_get_y" ? gets.collections : undefined,
      maxShippingMinor: discount.maximumShippingPrice ? parseMinor(discount.maximumShippingPrice.amount, moneyCurrency) : null,
      combinesWith: combines ? { product: combines.productDiscounts, order: combines.orderDiscounts, shipping: combines.shippingDiscounts } : undefined,
      usageLimit: typeof discount.usageLimit === "number" ? discount.usageLimit : null, oncePerCustomer: discount.appliesOncePerCustomer === true,
      startsAt: str(discount.startsAt), endsAt: str(discount.endsAt), status, active: status !== "EXPIRED",
      warnings: discount.appliesOnSubscription === true || discount.customerGets?.appliesOnSubscription === true ? ["Subscription discount migration is a follow-up"] : [],
    };
    into.discounts.push(draft);
  }
}

function imageOf(value: J | null | undefined): SourceImage | null {
  const url = str(value?.url ?? value?.src);
  return url ? { url, alt: str(value?.altText ?? value?.alt), width: Number(value?.width) || null, height: Number(value?.height) || null } : null;
}

function menuItems(input: unknown): MenuItemDraft[] {
  return asRecords(input).map((item) => ({
    title: text(item.title), type: String(item.type ?? "HTTP"), resourceId: str(item.resourceId),
    url: str(item.url), tags: strings(item.tags), items: menuItems(item.items),
  }));
}

function planOf(node: J, currency: string): PlanDraft | null {
  const billingInterval = str(node.billingPolicy?.interval);
  const deliveryInterval = str(node.deliveryPolicy?.interval);
  if (!billingInterval || !deliveryInterval || !["DAY", "WEEK", "MONTH", "YEAR"].includes(billingInterval) || !["DAY", "WEEK", "MONTH", "YEAR"].includes(deliveryInterval)) return null;
  const policies = asRecords(node.pricingPolicies);
  if (policies.length > 1 || (policies[0]?.afterCycle ?? 0) > 0) return null;
  const policy = policies[0];
  const adjustmentType = ({
    PERCENTAGE: "percentage", FIXED_AMOUNT: "fixed_amount", PRICE: "price",
  } as const)[policy?.adjustmentType as "PERCENTAGE"] ?? "none";
  const adjustment = policy?.adjustmentValue;
  return {
    sourceId: refOf(node), name: text(node.name), description: str(node.description), options: strings(node.options),
    billingInterval, billingIntervalCount: Number(node.billingPolicy.intervalCount), deliveryInterval, deliveryIntervalCount: Number(node.deliveryPolicy.intervalCount),
    adjustmentType, adjustmentValue: adjustmentType === "percentage" ? Number(adjustment?.percentage)
      : adjustmentType === "none" ? 0 : parseMinor(adjustment?.amount ?? "0", str(adjustment?.currencyCode) ?? currency),
  };
}

function readExtra(node: J, kids: Kids, currency: string, into: Drafts): boolean {
  const sourceId = refOf(node);
  const handle = text(node.handle);
  const title = text(node.title);
  const ref = handle || sourceId || "unknown";
  const type = typeOf(node);
  switch (type) {
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/Collection
    case "Collection":
      addExtra(into, { kind: "collection", ref, sourceId, data: {
        handle, title, descriptionHtml: text(node.descriptionHtml), sortOrder: str(node.sortOrder) ?? "MANUAL",
        image: imageOf(node.image), seoTitle: str(node.seo?.title), seoDescription: str(node.seo?.description),
        productRefs: childrenOf(node, kids, "Product", "products").map((product) => str(product.handle) ?? refOf(product) ?? "").filter(Boolean),
        ruleSet: node.ruleSet ? {
          appliedDisjunctively: node.ruleSet.appliedDisjunctively === true,
          rules: asRecords(node.ruleSet.rules).map((rule) => ({ column: text(rule.column), relation: text(rule.relation), condition: text(rule.condition) })),
        } : null,
      } });
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/Page
    case "Page":
      into.extra.push({ kind: "page", ref, sourceId, data: { handle, title, body: text(node.body), isPublished: node.isPublished === true } });
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/Blog
    case "Blog":
      into.extra.push({ kind: "blog", ref, sourceId, data: { handle, title } });
      for (const article of childrenOf(node, kids, "Article", "articles")) readExtra({ ...article, blog: { id: node.id, handle } }, kids, currency, into);
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/Article
    case "Article": {
      const blogRef = str(node.blog?.handle) ?? (node.blog && refOf(node.blog));
      if (!blogRef) throw new Error("Article has no blog reference");
      into.extra.push({ kind: "article", ref: `${blogRef}/${ref}`, sourceId, data: {
        blogRef, handle, title, body: text(node.body), summary: text(node.summary), isPublished: node.isPublished === true,
        publishedAt: str(node.publishedAt), tags: strings(node.tags), author: text(node.author?.name ?? node.author?.email), image: imageOf(node.image),
      } });
      return true;
    }
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/Menu
    case "Menu":
      into.extra.push({ kind: "menu", ref, sourceId, data: { handle, title, items: menuItems(node.items),
        ...(node.isDefault != null && { isDefault: node.isDefault }), ...(node.createdAt != null && { createdAt: node.createdAt }),
      } });
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/UrlRedirect
    case "UrlRedirect":
      into.extra.push({ kind: "redirect", ref: text(node.path), sourceId, data: { path: text(node.path), target: text(node.target) } });
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/GiftCard
    case "GiftCard": {
      const lastCharacters = str(node.lastCharacters) ?? str(node.maskedCode)?.slice(-4);
      if (!lastCharacters || lastCharacters.length !== 4) throw new Error("Gift card has no four-character suffix");
      const cardCurrency = str(node.balance?.currencyCode ?? node.initialValue?.currencyCode) ?? currency;
      into.extra.push({ kind: "giftCard", ref: sourceId ?? "unknown", sourceId, data: {
        code: null, lastCharacters, currency: cardCurrency, enabled: node.enabled !== false,
        initialValueMinor: parseMinor(moneyOf(node.initialValue) ?? "0", cardCurrency), balanceMinor: parseMinor(moneyOf(node.balance) ?? "0", cardCurrency),
        expiresOn: str(node.expiresOn), note: str(node.note),
      } });
      return true;
    }
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/MetaobjectDefinition
    case "MetaobjectDefinition":
      into.extra.push({ kind: "metaobjectDefinition", ref: text(node.type), sourceId, data: {
        type: text(node.type), name: text(node.name), description: str(node.description), displayNameKey: str(node.displayNameKey),
        storefrontAccess: node.access?.storefront === "PUBLIC_READ",
        fieldDefinitions: asRecords(node.fieldDefinitions).map((field) => ({
          key: text(field.key), name: text(field.name), type: text(field.type?.name ?? field.type), required: field.required === true, description: str(field.description),
        })),
      } });
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/Metaobject
    case "Metaobject":
      into.extra.push({ kind: "metaobject", ref: `${node.type}/${handle}`, sourceId, data: {
        type: text(node.type), handle, status: node.capabilities?.publishable?.status === "DRAFT" ? "draft" : "active",
        fields: Object.fromEntries(asRecords(node.fields).flatMap((field) => typeof field.value === "string" ? [[text(field.key), field.value]] : [])),
      } });
      return true;
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/InventoryItem
    case "InventoryItem": {
      const variants = childrenOf(node, kids, "ProductVariant", "variants");
      if (node.variant) variants.push(node.variant);
      for (const level of childrenOf(node, kids, "InventoryLevel", "inventoryLevels")) {
        const location = str(level.location?.name);
        const onHand = asRecords(level.quantities).find((q) => q.name === "on_hand")?.quantity;
        if (!location || typeof onHand !== "number") continue;
        for (const variant of variants) {
          const ref = str(variant.id);
          const variantRef = ref && variantSourceId(ref);
          if (ref && !variantRef) {
            into.skips.push({ kind: "inventory", ref, reason: "Inventory requires a ProductVariant ID" });
            continue;
          }
          const invRef = `${variantRef ?? node.sku}/${location}`;
          if (onHand < 0) into.skips.push({ kind: "inventory", ref: invRef, reason: "negative inventory is recorded as zero in Archway" });
          into.extra.push({ kind: "inventory", ref: invRef, sourceId: refOf(level), data: {
            variantRef, productHandle: str(variant.product?.handle), sku: str(variant.sku ?? node.sku),
            options: asRecords(variant.selectedOptions).map((option) => ({ name: text(option.name), value: text(option.value) })),
            location, locationId: refOf(level.location), locationActive: level.location.isActive !== false, onHand: Math.max(0, onHand),
          } });
        }
      }
      return true;
    }
    // https://shopify.dev/docs/api/admin-graphql/latest/objects/SellingPlanGroup
    case "SellingPlanGroup": {
      const plans = [...new Map(childrenOf(node, kids, "SellingPlan", "sellingPlans").map((plan) => [plan.id, plan])).values()];
      plans.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
      const sellingPlans = plans.flatMap((plan) => {
        const draft = planOf(plan, currency);
        if (draft) return [draft];
        into.skips.push({ kind: "sellingPlan", ref: refOf(plan) ?? text(plan.name), reason: "Archway requires recurring billing and delivery with a single pricing policy" });
        return [];
      });
      if (!sellingPlans.length) return true;
      into.extra.push({ kind: "sellingPlanGroup", ref, sourceId, data: {
        merchantCode: str(node.merchantCode), name: text(node.name), appName: str(node.appName ?? node.appId), options: strings(node.options), sellingPlans,
        productRefs: [...new Set(childrenOf(node, kids, "Product", "products").map((product) => str(product.handle) ?? refOf(product) ?? "").filter(Boolean))],
        variantRefs: [...new Set(childrenOf(node, kids, "ProductVariant", "productVariants").map((variant) => refOf(variant) ?? "").filter(Boolean))],
      } });
      return true;
    }
    case "SubscriptionContract":
      into.skips.push({ kind: "subscription", ref, reason: "Stripe Billing subscription migration is a follow-up" });
      return true;
    default:
      return false;
  }
}
