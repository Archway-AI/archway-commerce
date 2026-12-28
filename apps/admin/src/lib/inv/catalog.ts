// The catalog shapes the collection page and the product cards read, and the server reads that fetch them. A missing or refused read returns null,
// so the screen shows its "not found" state instead of a developer message. Ids are used for links and requests only; screens never print them.
import type { SessionData } from "../session.ts";
import type { RuleSet } from "./collection-rules.ts";
import { invFetch } from "./engine.ts";

export type CollectionProduct = { id: string; title: string; handle: string; status: string; imageUrl: string | null; position: number };

export type CollectionSortOrder = "manual" | "best_selling" | "title" | "price" | "created";

export type CollectionView = {
  id: string;
  handle: string;
  title: string;
  descriptionHtml: string;
  kind: "manual" | "smart";
  sortOrder: CollectionSortOrder;
  ruleSet: RuleSet | null;
  image: { url: string; altText: string | null; width: number | null; height: number | null } | null;
  seo: { title: string | null; description: string | null };
  publishedAt: string | null;
  products: CollectionProduct[];
  productsCount: number;
  version: number;
};

export type PickerProduct = { id: string; title: string; handle: string; status: string; imageUrl: string | null; vendor: string; productType: string };

export type ProductVariantView = {
  id: string;
  title: string;
  sku: string | null;
  barcode: string | null;
  hsCode?: string | null;
  countryOfOrigin?: string | null;
  taxable: boolean;
  requiresShipping: boolean;
  inventoryPolicy: "deny" | "continue";
  inventoryTracked: boolean;
  version: number;
};

export type ProductView = {
  categoryId?: string | null;
  id: string;
  title: string;
  handle: string;
  status: string;
  vendor: string;
  productType: string;
  tags: string[];
  isGiftCard: boolean;
  taxCode: string | null;
  version: number;
  variants: ProductVariantView[];
};

export type MetafieldRow = { id: string; ownerType: string; ownerId: string; namespace: string; key: string; type: string; value: string };
export type MetafieldDefinition = { validations?: { name: string; value: string }[]; id: string; appId?: string | null; categoryIds?: string[]; ownerType: string; namespace: string; key: string; name: string; type: string };

export async function getCollection(session: SessionData, id: string): Promise<CollectionView | null> {
  const res = await invFetch<CollectionView>(session, `/collections/${encodeURIComponent(id)}`);
  return res.ok ? res.data : null;
}

export async function getProduct(session: SessionData, id: string): Promise<ProductView | null> {
  const res = await invFetch<ProductView>(session, `/products/${encodeURIComponent(id)}`);
  return res.ok ? res.data : null;
}

export async function getMetafields(session: SessionData, ownerType: "PRODUCT" | "PRODUCTVARIANT", ownerId: string): Promise<MetafieldRow[]> {
  const res = await invFetch<{ metafields: MetafieldRow[] }>(session, `/metafields?ownerType=${ownerType}&ownerId=${encodeURIComponent(ownerId)}`);
  return res.ok ? res.data.metafields : [];
}

export async function getAllMetafieldDefinitions(session: SessionData): Promise<MetafieldDefinition[] | null> {
  const res = await invFetch<{ definitions: MetafieldDefinition[] }>(session, "/metafield-definitions");
  return res.ok ? res.data.definitions : null;
}

export async function getMetafieldDefinitions(session: SessionData, ownerType: "PRODUCT" | "PRODUCTVARIANT"): Promise<MetafieldDefinition[]> {
  return (await getAllMetafieldDefinitions(session) ?? []).filter((d) => d.ownerType === ownerType);
}
