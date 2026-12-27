import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { canWrite } from "../../../../lib/staff-roles.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { loadProducts } from "../../../../lib/reads.ts";
import { ProductEditor, type CollectionChoice, type LocationChoice, type TaxonomyCategory } from "../product-editor.tsx";

export const metadata: Metadata = { title: "New product" };
export const dynamic = "force-dynamic";

export default async function NewProductPage() {
  const session = await requireServerSession();
  const [taxRes, list, colRes, locRes] = await Promise.all([
    engineOrgFetch<{ categories: TaxonomyCategory[] }>(session, "/taxonomy/categories?limit=50&includePath=true"),
    loadProducts(session, {}),
    engineOrgFetch<{ collections: CollectionChoice[] }>(session, "/collections?first=100"),
    engineOrgFetch<{ locations: (LocationChoice & { active?: boolean; isDefault?: boolean })[] }>(session, "/locations"),
  ]);
  // Active locations, the default one first: the Add product page stocks each.
  const locations = (locRes.ok ? locRes.data.locations : []).filter((l) => l.active !== false).sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false)).map((l) => ({ id: l.id, name: l.name }));
  const categories = taxRes.ok ? taxRes.data.categories : [];
  const allCollections = colRes.ok ? colRes.data.collections : [];
  const vendorSuggestions = [...new Set(list.items.map((p) => p.vendor).filter((v): v is string => Boolean(v)))];
  const typeSuggestions = [...new Set(list.items.map((p) => p.productType).filter((v): v is string => Boolean(v)))];

  return (
    <Page title="Add product" breadcrumb={[{ label: "Products", href: "/products" }]}>
      <ProductEditor
        mode="create"
        categories={categories}
        categoryEditable={canWrite(session.principal.role, session.principal.scopes, "write_products")}
        allCollections={allCollections}
        vendorSuggestions={vendorSuggestions}
        typeSuggestions={typeSuggestions}
        currency={session.principal.currency}
        locations={locations}
      />
    </Page>
  );
}
