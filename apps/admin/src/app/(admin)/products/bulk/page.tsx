import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { loadList } from "../../../../lib/reads.ts";
import type { BulkProduct } from "./bulk-edit.ts";
import { BulkEditor } from "./bulk-editor.tsx";

export const metadata: Metadata = { title: "Bulk edit products" };
export const dynamic = "force-dynamic";

export default async function BulkProductsPage({ searchParams }: { searchParams: Promise<{ ids?: string | string[] }> }) {
  const session = await requireServerSession();
  const { ids } = await searchParams;
  const selection = typeof ids === "string" && ids ? ids.split(",") : [];
  const loaded = selection.length && selection.length <= 100
    ? await loadList<"products", BulkProduct>(session, "/products", "products", new URLSearchParams({ ids: selection.join(","), first: "100" }))
    : { items: [], error: "Select 1 to 100 products from the products list." };
  const error = loaded.error ?? (loaded.items.length !== selection.length
    ? "Some selected products are unavailable. Return to Products and select them again."
    : null);

  return (
    <Page title="Bulk edit products" breadcrumb={[{ label: "Products", href: "/products" }]}>
      {error ? <p role="alert" className="text-danger">{error}</p> : <BulkEditor products={loaded.items} />}
    </Page>
  );
}
