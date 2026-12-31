import type { Metadata } from "next";
import { Suspense } from "react";
import { CardSkeleton } from "../../../../components/card-skeleton.tsx";
import { RecordVersionProvider } from "../../../../components/record-version.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ProductDetail, SellingPlanGroupView } from "../../../../lib/engine-types.ts";
import type { ProductView } from "../../../../lib/inv/catalog.ts";
import { neighbours } from "../../../../lib/format.ts";
import { canWrite } from "../../../../lib/staff-roles.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { loadProducts } from "../../../../lib/reads.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import type { ProductChannelsResponse } from "../../../../lib/channels.ts";
import { ProductInvCards } from "./product-inv-cards.tsx";
import { PublishingCard } from "./publishing-card.tsx";
import { PurchaseOptionsCard } from "./purchase-options-card.tsx";
import { ProductEditor, type CollectionChoice, type InitialProductValues, type LocationChoice, type TaxonomyCategory } from "../product-editor.tsx";

export const metadata: Metadata = { title: "Product" };
export const dynamic = "force-dynamic";

type Query = { title?: string; handle?: string; status?: string; vendor?: string; productType?: string; tags?: string; description?: string; version?: string };

const asStatus = (s: string | undefined): "active" | "draft" | "archived" | "unlisted" =>
  s === "draft" || s === "archived" || s === "unlisted" || s === "active" ? s : "active";

export default async function EditProductPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Query> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const sp = await searchParams;
  const [taxRes, detailRes, list, colRes, locRes, channelsRes, planGroupsRes, timeZone] = await Promise.all([
    engineOrgFetch<{ categories: TaxonomyCategory[] }>(session, "/taxonomy/categories?limit=50&includePath=true"),
    engineOrgFetch<ProductDetail>(session, `/products/${encodeURIComponent(id)}`),
    loadProducts(session, {}),
    engineOrgFetch<{ collections: CollectionChoice[] }>(session, "/collections?first=100"),
    engineOrgFetch<{ locations: (LocationChoice & { active?: boolean; isDefault?: boolean })[] }>(session, "/locations"),
    engineOrgFetch<ProductChannelsResponse>(session, `/products/${encodeURIComponent(id)}/channels`),
    engineOrgFetch<{ groups: SellingPlanGroupView[] }>(session, "/selling-plan-groups"),
    getShopTimezone(session),
  ]);
  const sellingPlanGroups = planGroupsRes.ok ? planGroupsRes.data.groups : [];
  const locations = (locRes.ok ? locRes.data.locations : [])
    .filter((l) => l.active !== false)
    .sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false))
    .map((l) => ({ id: l.id, name: l.name }));
  const categories = taxRes.ok ? taxRes.data.categories : [];
  const allCollections = colRes.ok ? colRes.data.collections : [];
  const vendorSuggestions = [...new Set(list.items.map((p) => p.vendor).filter((v): v is string => Boolean(v)))];
  const typeSuggestions = [...new Set(list.items.map((p) => p.productType).filter((v): v is string => Boolean(v)))];

  const detail = detailRes.ok ? detailRes.data : null;
  const initial: InitialProductValues = detail
    ? {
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
      }
    : {
        id,
        title: sp.title ?? "",
        handle: sp.handle ?? "",
        status: asStatus(sp.status),
        vendor: sp.vendor ?? "",
        productType: sp.productType ?? "",
        tags: sp.tags ?? "",
        description: sp.description ?? "",
        version: Number(sp.version ?? "1") || 1,
      };

  const near = neighbours(list.items, (p) => p.id === id);
  const href = (p: { id: string; title: string }) => `/products/${p.id}?title=${encodeURIComponent(p.title)}`;

  return (
    <RecordVersionProvider key={id} initialVersion={initial.version ?? 1} syncOnRefresh={false}>
      <ProductEditor
        mode="edit"
        categories={categories}
        categoryEditable={canWrite(session.principal.role, session.principal.scopes, "write_products")}
        allCollections={allCollections}
        vendorSuggestions={vendorSuggestions}
        typeSuggestions={typeSuggestions}
        currency={session.principal.currency}
        initial={initial}
        initialVariants={detail?.variants ?? []}
        locations={locations}
        prevHref={near.prev ? href(near.prev) : undefined}
        nextHref={near.next ? href(near.next) : undefined}
      />
      <div className="mx-auto mt-4 w-full max-w-[1000px] space-y-4">
        {channelsRes.ok && detail ? (
          <PublishingCard productId={id} channels={channelsRes.data.channels} canEdit={session.principal.role === "owner" || session.principal.role === "staff"} />
        ) : null}
        <PurchaseOptionsCard
          productId={id}
          variantIds={(detail?.variants ?? []).map((v) => v.id)}
          groups={sellingPlanGroups}
          currency={session.principal.currency}
          timeZone={timeZone}
        />
        <Suspense fallback={<CardSkeleton label="Loading inventory and metafields" height="h-48" />}>
          <ProductInvCards productId={id} initialProduct={detail as unknown as ProductView | null} />
        </Suspense>
      </div>
    </RecordVersionProvider>
  );
}
