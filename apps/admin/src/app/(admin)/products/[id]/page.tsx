import { notFound } from "next/navigation";
import { storefrontHost } from "../../checkout-links/link-info.tsx";
import type { Metadata } from "next";
import { RecordVersionProvider } from "../../../../components/record-version.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ProductDetail } from "../../../../lib/engine-types.ts";
import type { ProductView } from "../../../../lib/inv/catalog.ts";
import { neighbours } from "../../../../lib/format.ts";
import { canWrite } from "../../../../lib/staff-roles.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { loadProducts } from "../../../../lib/reads.ts";
import type { ProductChannelsResponse } from "../../../../lib/channels.ts";
import { productSettings } from "./product-inv-cards.tsx";
import { ProductEditor, type CollectionChoice, type InitialProductValues, type LocationChoice, type TaxonomyCategory } from "../product-editor.tsx";

export const metadata: Metadata = { title: "Product" };
export const dynamic = "force-dynamic";

const asStatus = (s: string | undefined): "active" | "draft" | "archived" | "unlisted" =>
  s === "draft" || s === "archived" || s === "unlisted" || s === "active" ? s : "active";

export default async function EditProductPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const [taxRes, detailRes, list, colRes, locRes, host, channelsRes] = await Promise.all([
    engineOrgFetch<{ categories: TaxonomyCategory[] }>(session, "/taxonomy/categories?limit=50&includePath=true"),
    engineOrgFetch<ProductDetail>(session, `/products/${encodeURIComponent(id)}`),
    loadProducts(session, {}),
    engineOrgFetch<{ collections: CollectionChoice[] }>(session, "/collections?first=100"),
    engineOrgFetch<{ locations: (LocationChoice & { active?: boolean; isDefault?: boolean })[] }>(session, "/locations"),
    storefrontHost(session),
    engineOrgFetch<ProductChannelsResponse>(session, `/products/${encodeURIComponent(id)}/channels`),
  ]);
  const locations = (locRes.ok ? locRes.data.locations : [])
    .filter((l) => l.active !== false)
    .sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false))
    .map((l) => ({ id: l.id, name: l.name }));
  const categories = taxRes.ok ? taxRes.data.categories : [];
  const allCollections = colRes.ok ? colRes.data.collections : [];
  const vendorSuggestions = [...new Set(list.items.map((p) => p.vendor).filter((v): v is string => Boolean(v)))];
  const typeSuggestions = [...new Set(list.items.map((p) => p.productType).filter((v): v is string => Boolean(v)))];

  if (!detailRes.ok && detailRes.status === 404) notFound();
  if (!detailRes.ok) throw new Error("Could not load this product.");
  const detail = detailRes.data;
  const initial: InitialProductValues = {
    id,
    title: detail.title,
    handle: detail.handle,
    status: asStatus(detail.status),
    vendor: detail.vendor ?? "",
    productType: detail.productType ?? "",
    tags: (detail.tags ?? []).join(", "),
    description: detail.description ?? "",
    descriptionHtml: detail.descriptionHtml ?? "",
    categoryId: detail.categoryId ?? "",
    seoTitle: detail.seoTitle ?? "",
    seoDescription: detail.seoDescription ?? "",
    version: detail.version,
    collections: detail.collections,
    imageUrl: detail.imageUrl ?? list.items.find((p) => p.id === id)?.imageUrl ?? undefined,
    media: detail.media,
    options: detail.options,
  };

  const near = neighbours(list.items, (p) => p.id === id);
  const href = (p: { id: string; title: string }) => `/products/${p.id}?title=${encodeURIComponent(p.title)}`;

  return (
    <RecordVersionProvider key={id} initialVersion={initial.version ?? 1} syncOnRefresh={false}>
      <div className="min-w-0 w-full [&_div:has(>table[data-testid=variant-grid])]:border-0">
        <ProductEditor
          mode="edit"
          storeHost={host}
          categories={categories}
          categoryEditable={canWrite(session.principal.role, session.principal.scopes, "write_products")}
          allCollections={allCollections}
          vendorSuggestions={vendorSuggestions}
          typeSuggestions={typeSuggestions}
          currency={session.principal.currency}
          initial={initial}
          initialVariants={detail.variants ?? []}
          locations={locations}
          prevHref={near.prev ? href(near.prev) : undefined}
          nextHref={near.next ? href(near.next) : undefined}
          settings={await productSettings(session, detail as unknown as ProductView)}
          channels={channelsRes.ok ? channelsRes.data.channels : undefined}
          canPublish={session.principal.role === "owner" || session.principal.role === "staff"}
        />
      </div>
    </RecordVersionProvider>
  );
}
