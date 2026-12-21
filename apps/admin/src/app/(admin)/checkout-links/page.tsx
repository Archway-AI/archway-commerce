import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Link2 } from "lucide-react";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { BUTTON_PRIMARY, Page } from "../../../components/page.tsx";
import { CopyButton } from "../../../components/shown-once.tsx";
import { buyUrl, linkStatus, usesLabel, type CheckoutLinkView } from "../../../lib/checkout-links.ts";
import { formatDateShort } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, dash, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { loadList, matchesNeedle, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { LinkStatusBadge, storefrontHost } from "./link-info.tsx";

export const metadata: Metadata = { title: "Checkout links" };
export const dynamic = "force-dynamic";

export default async function CheckoutLinksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  if (session.principal.role === "agent") notFound();
  const params = flat(await searchParams);
  const enabled = params.enabled === "true" || params.enabled === "false" ? params.enabled : "";
  const [list, host, views] = await Promise.all([
    loadList<"checkoutLinks", CheckoutLinkView>(session, "/checkout-links", "checkoutLinks", pagingQuery(params, { enabled })),
    storefrontHost(session),
    savedViewsFor(session, "checkout-links"),
  ]);
  const now = new Date();
  // The engine finds a link by its exact slug; the search box also matches titles, codes and tags on the page shown.
  const items = params.q ? list.items.filter((l) => matchesNeedle(params.q!, l.title, l.slug, l.discountCode, ...l.tags)) : list.items;
  const { prevHref, nextHref } = pageHrefs("/checkout-links", params, list.nextCursor);

  const rows: IndexRow[] = items.map((l) => {
    const url = buyUrl(l.slug, host);
    return {
      id: l.id,
      label: l.title,
      version: l.version,
      sort: { title: l.title, uses: l.usesCount, created: l.createdAt },
      cells: {
        title: <span className="block min-w-[200px]"><RowLink href={`/checkout-links/${l.id}`}>{l.title}</RowLink></span>,
        url: (
          <span className="flex items-center gap-2">
            <span className="max-w-[260px] truncate font-mono text-xs text-muted" title={url}>/buy/{l.slug}</span>
            <CopyButton value={url} label="Copy link" />
          </span>
        ),
        status: <LinkStatusBadge status={linkStatus(l, now)} />,
        uses: <span className="tabular-nums text-muted">{usesLabel(l)}</span>,
        discount: l.discountCode ? <span className="font-mono text-xs">{l.discountCode}</span> : dash,
        tags: l.tags.length ? <span className="block max-w-[200px] truncate text-xs text-muted">{l.tags.join(", ")}</span> : dash,
        created: <span className="whitespace-nowrap text-muted">{formatDateShort(l.createdAt, session.principal.timezone ?? undefined)}</span>,
      },
    };
  });

  return (
    <Page
      title="Checkout links"
      icon={Link2}
      subtitle="Share a link that fills a cart with set products, applies a discount and opens checkout."
      primary={<Link href="/checkout-links/new" data-archway-action="cm.checkout_link.create" className={BUTTON_PRIMARY}>Create checkout link</Link>}
    >
      <IndexTable
        resource="checkout-links"
        staffId={session.principal.id}
        columns={[
          { key: "title", label: "Title", sortable: true },
          { key: "url", label: "Link" },
          { key: "status", label: "Status" },
          { key: "uses", label: "Uses", align: "right", sortable: true },
          { key: "discount", label: "Discount code" },
          { key: "tags", label: "Tags" },
          { key: "created", label: "Created", sortable: true },
        ]}
        rows={rows}
        tabs={[
          { key: "enabled", label: "Enabled", query: "enabled=true" },
          { key: "paused", label: "Paused", query: "enabled=false" },
        ]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "discounts", text: "Create a link that sends shoppers straight to checkout with the products and discount you choose.", actionLabel: "Create checkout link", actionHref: "/checkout-links/new", actionName: "cm.checkout_link.create" }}
        searchPlaceholder="Search checkout links"
        error={list.error}
      />
    </Page>
  );
}
