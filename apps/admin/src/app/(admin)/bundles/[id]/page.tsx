import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { Card, StatusBadge, productStatusTone } from "../../../../components/ui.tsx";
import { bundleFormFrom } from "../../../../lib/bundle-form.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { BundleListResponse, BundleView, ProductDetail, ProductListResponse } from "../../../../lib/engine-types.ts";
import { formatInt, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { BundleForm } from "../bundle-form.tsx";

export const metadata: Metadata = { title: "Bundle" };
export const dynamic = "force-dynamic";

export default async function BundleDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const currency = session.principal.currency;

  const [bundleRes, productsRes, bundlesRes] = await Promise.all([
    engineOrgFetch<BundleView>(session, `/bundles/${encodeURIComponent(id)}`),
    engineOrgFetch<ProductListResponse>(session, "/products?first=100"),
    engineOrgFetch<BundleListResponse>(session, "/bundles"),
  ]);

  if (!bundleRes.ok && (bundleRes.status === 404 || bundleRes.status === 400)) notFound();
  if (!bundleRes.ok) {
    return (
      <Page title="Bundle" breadcrumb={[{ label: "Bundles", href: "/bundles" }]}>
        <div role="alert" className="banner banner-err">Could not load bundle: {bundleRes.error}</div>
      </Page>
    );
  }

  const bundle = bundleRes.data;
  const componentProductIds = [...new Set(bundle.variants.flatMap((v) => v.components.map((c) => c.productId)))];
  const detailResults = await Promise.all(
    componentProductIds.map((pid) => engineOrgFetch<ProductDetail>(session, `/products/${encodeURIComponent(pid)}`)),
  );
  const componentMap = new Map<string, ProductDetail>();
  const initialProductDetails: Record<string, ProductDetail> = {};
  for (const res of detailResults) {
    if (res.ok) {
      componentMap.set(res.data.id, res.data);
      initialProductDetails[res.data.id] = res.data;
    }
  }

  const initialState = bundleFormFrom(bundle, currency, componentMap);
  const products = productsRes.ok ? productsRes.data.products : [];
  const excludedProductIds = bundlesRes.ok ? bundlesRes.data.bundles.map((b) => b.product.id) : [bundle.product.id];

  return (
    <Page
      title={bundle.product.title}
      breadcrumb={[{ label: "Bundles", href: "/bundles" }]}
      badges={<StatusBadge label={bundle.product.status} tone={productStatusTone(bundle.product.status)} />}
      subtitle={`Handle: ${bundle.product.handle} · Version ${bundle.product.version}`}
      secondary={[
        { label: "View product", action: "cm.product.read", href: `/products/${bundle.product.id}`, variant: "outline" },
      ]}
    >
      <div className="space-y-5">
        <Card
          title={`Bundle variants (${bundle.variants.length})`}
          description="Sellable quantity is the minimum available across each variant's component stock."
        >
          <div className="min-w-0 max-w-full overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-line text-muted">
                <tr>
                  <th className="py-2 pr-3 font-medium">Variant</th>
                  <th className="py-2 pr-3 font-medium">Components</th>
                  <th className="py-2 pr-3 text-right font-medium">Price</th>
                  <th className="py-2 text-right font-medium">Available</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {bundle.variants.map((variant) => (
                  <tr key={variant.id}>
                    <td className="py-2.5 pr-3 font-medium text-fg">{variant.title}</td>
                    <td className="py-2.5 pr-3 text-muted">
                      <ul className="space-y-0.5">
                        {variant.components.map((c) => {
                          const prodTitle = componentMap.get(c.productId)?.title;
                          const label = prodTitle
                            ? c.title !== "Default Title" ? `${prodTitle} — ${c.title}` : prodTitle
                            : c.title;
                          return (
                            <li key={`${variant.id}-${c.productVariantId}`}>
                              <Link href={`/products/${c.productId}`} prefetch={false} className="text-fg hover:underline">
                                {label}
                              </Link>
                              <span className="tabular-nums"> × {c.quantity}</span>
                              {c.sku ? <span className="ml-1.5 font-mono text-muted">({c.sku})</span> : null}
                            </li>
                          );
                        })}
                      </ul>
                    </td>
                    <td className="py-2.5 pr-3 text-right tabular-nums text-fg">{formatMoney(variant.priceMinor, currency)}</td>
                    <td className="py-2.5 text-right tabular-nums text-fg">{formatInt(variant.availableQuantity)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <BundleForm
          mode="edit"
          currency={currency}
          products={products}
          excludedProductIds={excludedProductIds}
          bundle={bundle}
          initialState={initialState}
          initialProductDetails={initialProductDetails}
        />
      </div>
    </Page>
  );
}
