import type { Metadata } from "next";
import Link from "next/link";
import { PlainBadge } from "../../../components/badges.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Page } from "../../../components/page.tsx";
import {
  checkoutStatusMeta,
  emailStatusMeta,
  recoveryStatusMeta,
} from "../../../lib/abandoned-checkouts.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { AbandonedCheckoutListResponse } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { flat, RowLink } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { relativeDate } from "../../../lib/relative.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Abandoned checkouts" };
export const dynamic = "force-dynamic";

export default async function AbandonedCheckoutsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const now = new Date();

  const query = new URLSearchParams({ limit: "20" });
  for (const k of ["recovery_status", "email_status", "checkout_status", "archived", "blocked", "q", "cursor"] as const) {
    if (params[k]) query.set(k, params[k]);
  }

  const [res, views, timeZone] = await Promise.all([
    engineOrgFetch<AbandonedCheckoutListResponse>(session, `/abandoned-checkouts?${query.toString()}`),
    savedViewsFor(session, "abandoned_checkouts"),
    getShopTimezone(session),
  ]);

  const list = res.ok ? res.data.abandonedCheckouts : [];
  const counts = res.ok
    ? {
        all: res.data.counts.all,
        notRecovered: res.data.counts.notRecovered,
        recovered: res.data.counts.recovered,
        blocked: res.data.counts.blocked ?? 0,
        archived: res.data.counts.archived ?? 0,
      }
    : { all: 0, notRecovered: 0, recovered: 0, blocked: 0, archived: 0 };

  const rows: IndexRow[] = list.map((item) => {
    const recovery = recoveryStatusMeta(item.recoveryStatus, item.recoveredVia);
    const email = emailStatusMeta(item.emailStatus);
    const checkout = checkoutStatusMeta(item.checkoutStatus);
    const customerLabel = item.customerRedacted
      ? "Redacted customer"
      : item.customerName ?? item.buyerEmail ?? "No email provided";

    return {
      id: item.id,
      label: `abandoned checkout ${item.checkoutNumber}`,
      sort: {
        checkout: item.checkoutNumber,
        date: item.lastActivityAt,
        customer: customerLabel,
        total: Number(item.totalMinor),
      },
      cells: {
        checkout: (
          <RowLink href={`/abandoned-checkouts/${item.id}`}>{item.checkoutNumber}</RowLink>
        ),
        date: <span className="whitespace-nowrap">{relativeDate(item.lastActivityAt, now, timeZone)}</span>,
        customer: (
          <div className="min-w-0">
            <span className="block max-w-[220px] truncate" title={customerLabel}>{customerLabel}</span>
            {item.customerName && item.buyerEmail && !item.customerRedacted && (
              <span className="block max-w-[220px] truncate text-xs text-muted">{item.buyerEmail}</span>
            )}
          </div>
        ),
        emailStatus: <PlainBadge label={email.label} tone={email.tone} />,
        recoveryStatus: (
          <span className="inline-flex flex-wrap items-center gap-1.5 whitespace-nowrap">
            <PlainBadge label={recovery.label} tone={recovery.tone} />
            {item.blocked && (
              <span title={item.blockedReason ?? "Delivery or recovery blocked"}>
                <PlainBadge label="Blocked" tone="critical" />
              </span>
            )}
            {item.archived && <PlainBadge label="Archived" tone="neutral" />}
            {item.recoveredOrder && (
              <Link
                href={`/orders/${item.recoveredOrder.number}`}
                prefetch={false}
                className="text-xs font-medium text-fg underline-offset-2 hover:underline"
              >
                Order #{item.recoveredOrder.number}
              </Link>
            )}
          </span>
        ),
        checkoutStatus: <PlainBadge label={checkout.label} tone={checkout.tone} />,
        items: (
          <span className="whitespace-nowrap">
            {item.itemCount} {item.itemCount === 1 ? "item" : "items"}
          </span>
        ),
        total: <span className="whitespace-nowrap">{formatMoney(item.totalMinor, item.currency)}</span>,
      },
    };
  });

  const { prevHref, nextHref } = pageHrefs(
    "/abandoned-checkouts",
    params,
    res.ok ? res.data.pageInfo.nextCursor : null,
  );

  return (
    <Page
      title="Abandoned checkouts"
      secondary={[
        {
          label: "Recovery email template",
          action: "notifications.view",
          href: "/settings/notifications/abandoned_checkout",
        },
      ]}
    >
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="abandoned-summary">
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Total tracked</div>
          <div className="mt-1 text-lg font-semibold text-fg">{counts.all}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Not recovered</div>
          <div className="mt-1 text-lg font-semibold text-fg">{counts.notRecovered}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Recovered</div>
          <div className="mt-1 text-lg font-semibold text-fg">{counts.recovered}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Blocked</div>
          <div className="mt-1 text-lg font-semibold text-fg">{counts.blocked}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Archived</div>
          <div className="mt-1 text-lg font-semibold text-fg">{counts.archived}</div>
        </div>
      </div>

      <IndexTable
        resource="abandoned_checkouts"
        staffId={session.principal.id}
        columns={[
          { key: "checkout", label: "Checkout", sortable: true },
          { key: "date", label: "Last activity", sortable: true },
          { key: "customer", label: "Customer", sortable: true },
          { key: "emailStatus", label: "Email status" },
          { key: "recoveryStatus", label: "Recovery status" },
          { key: "checkoutStatus", label: "Session" },
          { key: "items", label: "Items" },
          { key: "total", label: "Total", align: "right", sortable: true },
        ]}
        rows={rows}
        tabs={[
          { key: "not_recovered", label: "Not recovered", query: "recovery_status=not_recovered" },
          { key: "recovered", label: "Recovered", query: "recovery_status=recovered" },
          { key: "blocked", label: "Blocked", query: "blocked=true" },
          { key: "archived", label: "Archived", query: "archived=true" },
        ]}
        bulkActions={[
          {
            label: "Archive checkouts",
            action: "abandoned_checkouts.archive",
            kind: "batch",
            method: "POST",
            path: "/abandoned-checkouts/bulk-archive",
            body: { archived: true },
          },
          {
            label: "Unarchive checkouts",
            action: "abandoned_checkouts.unarchive",
            kind: "batch",
            method: "POST",
            path: "/abandoned-checkouts/bulk-archive",
            body: { archived: false },
          },
        ]}
        filters={[
          {
            key: "recovery_status",
            label: "Recovery status",
            type: "select",
            options: [
              { value: "not_recovered", label: "Not recovered" },
              { value: "recovered", label: "Recovered" },
            ],
          },
          {
            key: "email_status",
            label: "Email status",
            type: "select",
            options: [
              { value: "not_sent", label: "Not sent" },
              { value: "scheduled", label: "Scheduled" },
              { value: "sent", label: "Sent" },
              { value: "failed", label: "Delivery failed" },
            ],
          },
          {
            key: "checkout_status",
            label: "Session status",
            type: "select",
            options: [
              { value: "open", label: "Open" },
              { value: "expired", label: "Expired" },
              { value: "completed", label: "Completed" },
            ],
          },
          {
            key: "blocked",
            label: "Blocked",
            type: "select",
            options: [
              { value: "true", label: "Blocked only" },
              { value: "false", label: "Not blocked" },
            ],
          },
          {
            key: "archived",
            label: "Archive state",
            type: "select",
            options: [
              { value: "false", label: "Active" },
              { value: "true", label: "Archived" },
              { value: "all", label: "Active and archived" },
            ],
          },
        ]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        searchPlaceholder="Search by checkout, email, customer, or product"
        empty={{
          icon: "orders",
          text: "Abandoned checkouts will appear here when customers start checkout and leave before completing payment.",
          actionLabel: "Configure recovery email",
          actionHref: "/settings/notifications/abandoned_checkout",
        }}
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
