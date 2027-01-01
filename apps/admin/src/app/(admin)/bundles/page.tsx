import type { Metadata } from "next";
import Link from "next/link";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Page } from "../../../components/page.tsx";
import { StatusBadge, productStatusTone } from "../../../components/ui.tsx";
import { summarizeBundle } from "../../../lib/bundle-form.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { BundleListResponse } from "../../../lib/engine-types.ts";
import { formatInt, formatMoney } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { matchesNeedle, slicePage } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Bundles" };
export const dynamic = "force-dynamic";

export default async function BundlesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const currency = session.principal.currency;

  const [res, views] = await Promise.all([
    engineOrgFetch<BundleListResponse>(session, "/bundles"),
    savedViewsFor(session, "bundles"),
  ]);

  let bundles = res.ok ? res.data.bundles : [];
  if (params.status) bundles = bundles.filter((b) => b.product.status === params.status);
  if (params.q) {
    const needle = params.q.trim();
    bundles = bundles.filter((b) =>
      matchesNeedle(
        needle,
        b.product.title,
        b.product.handle,
        ...b.variants.flatMap((v) => [v.title, ...v.components.map((c) => c.title), ...v.components.map((c) => c.sku)]),
      ),
    );
  }

  const paged = slicePage(bundles, params, 20);
  const { prevHref, nextHref } = pageHrefs("/bundles", params, paged.nextCursor);

  const rows: IndexRow[] = paged.items.map((bundle) => {
    const summary = summarizeBundle(bundle);
    const priceLabel =
      summary.minPriceMinor === null
        ? "—"
        : summary.minPriceMinor === summary.maxPriceMinor
          ? formatMoney(summary.minPriceMinor, currency)
          : `${formatMoney(summary.minPriceMinor, currency)} – ${formatMoney(summary.maxPriceMinor, currency)}`;

    return {
      id: bundle.product.id,
      label: `bundle ${bundle.product.title}`,
      version: bundle.product.version,
      cells: {
        bundle: (
          <span className="block min-w-0">
            <Link href={`/bundles/${bundle.product.id}`} prefetch={false} className="font-medium text-fg hover:underline">
              {bundle.product.title}
            </Link>
            <span className="block font-mono text-xs text-muted">{bundle.product.handle}</span>
          </span>
        ),
        status: <StatusBadge label={bundle.product.status} tone={productStatusTone(bundle.product.status)} />,
        components: (
          <span className="tabular-nums text-xs text-fg">
            {formatInt(summary.componentCount)} {summary.componentCount === 1 ? "product" : "products"}
          </span>
        ),
        variants: <span className="tabular-nums text-xs text-muted">{formatInt(summary.variantCount)}</span>,
        available: <span className="tabular-nums text-xs text-fg">{formatInt(summary.totalAvailable)}</span>,
        price: <span className="tabular-nums text-xs text-fg">{priceLabel}</span>,
      },
      sort: {
        bundle: bundle.product.title.toLowerCase(),
        variants: summary.variantCount,
        available: summary.totalAvailable,
        price: summary.minPriceMinor ?? 0,
      },
    };
  });

  return (
    <Page
      title="Bundles"
      primary={{ label: "Create bundle", action: "cm.bundle.create", href: "/bundles/new" }}
    >
      <IndexTable
        resource="bundles"
        staffId={session.principal.id}
        columns={[
          { key: "bundle", label: "Bundle", sortable: true },
          { key: "status", label: "Status" },
          { key: "components", label: "Components" },
          { key: "variants", label: "Variants", align: "right", sortable: true },
          { key: "available", label: "Available", align: "right", sortable: true },
          { key: "price", label: "Price", align: "right", sortable: true },
        ]}
        rows={rows}
        filters={[
          {
            key: "status",
            label: "Status",
            type: "select",
            options: [
              { value: "active", label: "Active" },
              { value: "draft", label: "Draft" },
              { value: "archived", label: "Archived" },
              { value: "unlisted", label: "Unlisted" },
            ],
          },
        ]}
        params={params}
        views={views}
        bulkActions={[
          {
            label: "Delete bundles",
            action: "cm.bundle.delete",
            method: "DELETE",
            path: "/bundles/{id}?expectedVersion={version}",
            tone: "danger",
            confirm: "Delete {n} bundle(s)? Bundles that have already been ordered cannot be deleted.",
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{
          icon: "products",
          text: "Group existing products into fixed bundles whose stock is tracked automatically from their components.",
          actionLabel: "Create bundle",
          actionHref: "/bundles/new",
          actionName: "cm.bundle.create",
        }}
        searchPlaceholder="Search bundles"
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
