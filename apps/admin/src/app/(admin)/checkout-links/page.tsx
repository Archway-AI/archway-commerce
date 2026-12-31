import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { BUTTON_PRIMARY, Page } from "../../../components/page.tsx";
import { CopyButton } from "../../../components/shown-once.tsx";
import { buyUrl, linkStatus, usesLabel, type CheckoutLinkView } from "../../../lib/checkout-links.ts";
import { calendarLabel as formatDateShort } from "../../../lib/calendar-label.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { dash, flat } from "../../../lib/list-page.tsx";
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
    const link = (
      <span className="inline-flex items-center gap-1">
        <span className="block max-w-48 truncate font-mono text-xs text-muted" title={url}>/buy/{l.slug}</span>
        <CopyButton value={url} label={`Copy link for ${l.title}`} iconOnly />
      </span>
    );
    return {
      id: l.id,
      label: l.title,
      version: l.version,
      sort: { title: l.title, uses: l.usesCount, created: l.createdAt },
      cells: {
        title: (
          <>
            <Link href={`/checkout-links/${l.id}`} className="block truncate font-normal hover:underline" title={l.title}>{l.title}</Link>
            <span className="stock-phone">{link}</span>
          </>
        ),
        url: link,
        status: (
          <span className="flex flex-col items-end gap-1 lg:items-start">
            <LinkStatusBadge status={linkStatus(l, now)} />
            <span className="stock-phone tabular-nums">Uses {usesLabel(l)}</span>
          </span>
        ),
        uses: <span className="tabular-nums text-fg">{usesLabel(l)}</span>,
        discount: l.discountCode ? <span className="text-[13px]">{l.discountCode}</span> : dash,
        tags: l.tags.length ? <span className="block max-w-[200px] truncate text-sm text-fg">{l.tags.join(", ")}</span> : dash,
        created: <span className="whitespace-nowrap text-[13px] text-muted">{formatDateShort(l.createdAt, session.principal.timezone ?? undefined)}</span>,
      },
    };
  });

  return (
    <Page
      title="Checkout links"
      primary={<Link href="/checkout-links/new" data-archway-action="cm.checkout_link.create" className={BUTTON_PRIMARY}>Create checkout link</Link>}
    >
      <IndexTable
        toolsInFilter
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
        filters={[{ key: "enabled", type: "select", label: "Availability", options: [
          { value: "true", label: "Enabled" }, { value: "false", label: "Paused" },
        ] }]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "discounts", text: "Create a link that sends shoppers straight to checkout with the products and discount you choose.", actionLabel: "Create checkout link", actionHref: "/checkout-links/new", actionName: "cm.checkout_link.create" }}
        searchPlaceholder="Search checkout links"
        tableTotal={!params.cursor && !list.nextCursor && !list.error ? rows.length : undefined}
        error={list.error}
      />
    </Page>
  );
}
