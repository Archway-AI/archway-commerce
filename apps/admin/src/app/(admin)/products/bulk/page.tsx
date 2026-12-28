import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { loadList } from "../../../../lib/reads.ts";
import type { BulkCategoryOption, BulkProduct } from "./bulk-edit.ts";
import { BulkEditor } from "./bulk-editor.tsx";

export const metadata: Metadata = { title: "Bulk edit products" };
export const dynamic = "force-dynamic";

export default async function BulkProductsPage({ searchParams }: { searchParams: Promise<{ ids?: string | string[] }> }) {
  const session = await requireServerSession();
  const { ids } = await searchParams;
  const selection = typeof ids === "string" && ids ? ids.split(",") : [];
  const [loaded, taxRes] = await Promise.all([
    selection.length && selection.length <= 100
      ? loadList<"products", BulkProduct>(session, "/products", "products", new URLSearchParams({ ids: selection.join(","), first: "100" }))
      : Promise.resolve({ items: [] as BulkProduct[], nextCursor: null, error: "Select 1 to 100 products from the products list." }),
    engineOrgFetch<{ categories: BulkCategoryOption[] }>(session, "/taxonomy/categories?limit=100"),
  ]);
  const categories = taxRes.ok ? taxRes.data.categories : [];
  const error = loaded.error ?? (loaded.items.length !== selection.length
    ? "Some selected products are unavailable. Return to Products and select them again."
    : null);

  return (
    <Page title={error ? "Edit products" : `Edit ${loaded.items.length} product${loaded.items.length === 1 ? "" : "s"}`} breadcrumb={[{ label: "Products", href: "/products" }]} fullWidth>
      {error ? <p role="alert" className="text-danger">{error}</p> : <BulkEditor products={loaded.items} categories={categories} />}
    </Page>
  );
}
