// What the readers (CSV and bulk JSONL) produce and the runner consumes: one draft per record, already in Archway's units (minor units,
// lowercase emails, Admin input-type field names). A draft carries `warnings` for what the source had that Archway has no place for.
export type VariantDraft = {
  sourceId?: string | null;
  sku: string | null; options: { name: string; value: string }[]; priceMinor: number; compareAtMinor: number | null; barcode: string | null;
  weightGrams: number | null; taxable: boolean; requiresShipping: boolean; inventoryPolicy: "deny" | "continue"; inventoryTracked: boolean;
  onHand: number | null; imageSrc: string | null;
};
export type MetafieldDraft = { namespace: string; key: string; type: string; value: string };
export type ProductDraft = {
  ref: string; sourceId: string | null; handle: string; title: string; descriptionHtml: string; vendor: string; productType: string; tags: string[];
  status: "active" | "draft" | "archived" | "unlisted"; seoTitle: string | null; seoDescription: string | null;
  category?: { id: string | null; name: string } | null; isGiftCard?: boolean;
  /** The product's provider tax code (db/0883). Undefined when the source has no such column: the product keeps its own. */
  taxCode?: string | null;
  variants: VariantDraft[]; media: { src: string; alt: string | null }[]; metafields: MetafieldDraft[]; warnings: string[];
};
export type AddressDraft = {
  address1: string; address2?: string | null; city?: string | null; company?: string | null; countryCode: string; firstName?: string | null;
  lastName?: string | null; phone?: string | null; provinceCode?: string | null; zip?: string | null;
};
export type CustomerDraft = {
  ref: string; sourceId: string | null; email: string; firstName: string | null; lastName: string | null; phone: string | null; addresses: AddressDraft[];
  tags?: string[]; note?: string | null; taxExempt?: boolean;
  smsConsent?: { marketingState: string; consentUpdatedAt: string | null } | null;
  consent: { marketingState: "SUBSCRIBED" | "UNSUBSCRIBED" | "NOT_SUBSCRIBED"; consentUpdatedAt: string | null } | null;
  metafields?: MetafieldDraft[]; warnings: string[];
};
export type DiscountDraft = {
  sourceId?: string | null; method?: "code" | "automatic";
  ref: string; code: string; title: string | null; kind: "percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping"; percentOff: string | null; amountOffMinor: number | null;
  currency: string | null; minSubtotalMinor: number; usageLimit: number | null; oncePerCustomer: boolean; startsAt: string | null; endsAt: string | null;
  class?: "product" | "order" | "shipping"; buyQuantity?: number | null; getQuantity?: number | null;
  getProductRefs?: string[]; getCollectionRefs?: string[]; maxShippingMinor?: number | null;
  minQuantity?: number; status?: string; productRefs?: string[]; collectionRefs?: string[];
  combinesWith?: { product: boolean; order: boolean; shipping: boolean };
  active: boolean; warnings: string[];
};
/** The body of POST /orders/import (OrderCreateOrderInput's names; money in minor units). */
export type OrderDraft = { ref: string; body: Record<string, unknown>; metafields?: MetafieldDraft[]; warnings: string[] };

export type SourceImage = { url: string; alt: string | null; width: number | null; height: number | null };
export type MenuItemDraft = { title: string; type: string; resourceId: string | null; url: string | null; tags: string[]; items: MenuItemDraft[] };
export type PlanDraft = {
  sourceId: string | null; name: string; description: string | null; options: string[];
  billingInterval: string; billingIntervalCount: number; deliveryInterval: string; deliveryIntervalCount: number;
  adjustmentType: "none" | "percentage" | "fixed_amount" | "price"; adjustmentValue: number;
};

type ExtraData = {
  collection: {
    handle: string; title: string; descriptionHtml: string; sortOrder: string; image?: SourceImage | null;
    seoTitle?: string | null; seoDescription?: string | null; productRefs: string[]; addProductsOnly?: true;
    ruleSet: { appliedDisjunctively: boolean; rules: { column: string; relation: string; condition: string }[] } | null;
  };
  page: { handle: string; title: string; body: string; isPublished: boolean };
  blog: { handle: string; title: string };
  article: {
    blogRef: string; handle: string; title: string; body: string; summary: string; isPublished: boolean; publishedAt: string | null;
    tags: string[]; author: string; image: SourceImage | null;
  };
  menu: { handle: string; title: string; items: MenuItemDraft[]; isDefault?: boolean; createdAt?: string };
  redirect: { path: string; target: string };
  inventory: {
    productHandle: string | null; variantRef: string | null; sku: string | null;
    options: { name: string; value: string }[]; location: string; locationId?: string | null; onHand: number;
    locationActive?: boolean; locationDefault?: boolean;
  };
  giftCard: {
    code: string | null; lastCharacters: string; initialValueMinor: number; balanceMinor: number; currency: string;
    expiresOn: string | null; enabled: boolean; note: string | null;
  };
  metaobjectDefinition: {
    type: string; name: string; description: string | null; displayNameKey: string | null;
    fieldDefinitions: { key: string; name: string; type: string; required: boolean; description?: string | null }[]; storefrontAccess: boolean;
  };
  metaobject: { type: string; handle: string; fields: Record<string, string>; status: "active" | "draft" };
  sellingPlanGroup: {
    merchantCode: string | null; name: string; appName: string | null; options: string[]; productRefs: string[]; variantRefs: string[]; sellingPlans: PlanDraft[];
  };
};
export type ExtraDraft = { [K in keyof ExtraData]: { kind: K; ref: string; sourceId: string | null; data: ExtraData[K] } }[keyof ExtraData];
export type ImportSkip = { kind: string; ref: string; reason: string };
/**
 * A row or record the import could not take. `kind` says what it is about ("customer", "product", "order", ..., or "source" for a file or line that is
 * no record yet), as an item's does: erasure takes a customer's id in `ref` to name a person only on a customer's error (src/customer/privacy.ts). Reports
 * stored before errors had a kind hold errors without one.
 */
export type ImportError = { kind: string; ref: string; message: string };
export type Drafts = {
  products: ProductDraft[]; customers: CustomerDraft[]; discounts: DiscountDraft[]; orders: OrderDraft[];
  extra: ExtraDraft[]; skips: ImportSkip[]; errors: ImportError[];
};
export const emptyDrafts = (): Drafts => ({ products: [], customers: [], discounts: [], orders: [], extra: [], skips: [], errors: [] });

/** Sum the same CSV collection memberships when products arrive in separate export files. */
export function addExtra(into: Drafts, draft: ExtraDraft): void {
  if (draft.kind === "collection" && draft.data.addProductsOnly) {
    const existing = into.extra.find((row) => row.kind === "collection" && row.data.addProductsOnly && row.ref === draft.ref);
    if (existing?.kind === "collection") {
      existing.data.productRefs = [...new Set([...existing.data.productRefs, ...draft.data.productRefs])];
      return;
    }
  }
  into.extra.push(draft);
}

const DIGITS = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"]);
export const digitsOf = (currency: string) => (DIGITS.has(currency) ? 0 : 2);

/** "12.5" -> 1250 for two digits. Exact string arithmetic, so 0.1 + 0.2 style float errors cannot reach money. Throws on anything that is not a decimal. */
export function parseMinor(value: string | number, currency: string): number {
  const s = String(value).trim().replace(/^\$/, "");
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`"${value}" is not an amount`);
  const digits = digitsOf(currency);
  const frac = (m[3] ?? "").padEnd(digits, "0");
  if (frac.length > digits && /[1-9]/.test(frac.slice(digits))) throw new Error(`"${value}" has more decimals than ${currency} allows`);
  const n = Number(`${m[2]}${frac.slice(0, digits)}`);
  if (!Number.isSafeInteger(n)) throw new Error(`"${value}" is too large`);
  return m[1] ? -n : n;
}
