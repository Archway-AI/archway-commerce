import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { BundleListResponse, ProductListResponse } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { BundleForm } from "../bundle-form.tsx";

export const metadata: Metadata = { title: "Create bundle" };
export const dynamic = "force-dynamic";

export default async function NewBundlePage() {
  const session = await requireServerSession();
  const [productsRes, bundlesRes] = await Promise.all([
    engineOrgFetch<ProductListResponse>(session, "/products?first=100"),
    engineOrgFetch<BundleListResponse>(session, "/bundles"),
  ]);
  const products = productsRes.ok ? productsRes.data.products : [];
  const bundleProductIds = bundlesRes.ok ? bundlesRes.data.bundles.map((b) => b.product.id) : [];

  return (
    <Page title="Create bundle" breadcrumb={[{ label: "Bundles", href: "/bundles" }]}>
      <BundleForm
        mode="create"
        currency={session.principal.currency}
        products={products}
        excludedProductIds={bundleProductIds}
      />
    </Page>
  );
}
