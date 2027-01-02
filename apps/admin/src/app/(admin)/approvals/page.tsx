import type { Metadata } from "next";
import { SettingsFrame } from "../../../components/settings-screen.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { StatusBadge, approvalTone } from "../../../components/ui.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { ApprovalsListResponse } from "../../../lib/engine-types.ts";
import { actionLabel } from "../../../lib/action-label.ts";
import { canDecideApproval, canExecuteApproval, formatApprovalAmount } from "../../../lib/format.ts";
import { relativeDate } from "../../../lib/relative.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { matchesNeedle, slicePage } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Approvals" };
export const dynamic = "force-dynamic";

const STATUSES = ["pending", "approved", "rejected", "executed", "failed", "expired", "outcome_unknown", "closed"] as const;

const statusLabel = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const status = (STATUSES as readonly string[]).includes(params.status ?? "") ? params.status! : "all";
  const [res, views, timeZone] = await Promise.all([
    engineOrgFetch<ApprovalsListResponse>(session, `/approvals?status=${encodeURIComponent(status)}`),
    savedViewsFor(session, "approvals"),
    getShopTimezone(session),
  ]);
  let items = res.ok ? res.data.approvals : [];
  if (params.q) items = items.filter((i) => matchesNeedle(params.q!, actionLabel(i.action), i.requester.display, i.reason));
  const paged = slicePage(items, params, 15);
  const { prevHref, nextHref } = pageHrefs("/approvals", params, paged.nextCursor);

  const rows: IndexRow[] = paged.items.map((item) => {
    const amount = item.movesMoney && item.action === "cm.payment.refund" ? formatApprovalAmount(item) ?? "Amount unavailable" : null;
    const check = canDecideApproval(session.principal, item);
    const finishCheck = canExecuteApproval(session.principal, item);
    return {
      id: item.id,
      label: actionLabel(item.action),
      cells: {
        action: (
          <span className="block">
            <RowLink href={`/approvals/${item.id}`}>{actionLabel(item.action)}</RowLink>
            {amount && <span className="block max-w-xs wrap-anywhere text-sm tabular-nums">{amount}</span>}
            <span className="block max-w-xs truncate text-xs text-muted">{item.reason}</span>
          </span>
        ),
        requester: (
          <span className="block whitespace-nowrap">
            {item.requester.display}
            <span className="block text-xs capitalize text-muted">{item.requester.kind}</span>
          </span>
        ),
        money: item.movesMoney ? <StatusBadge label="Involves money" tone="danger" /> : "",
        status: <StatusBadge label={statusLabel(item.status)} tone={approvalTone(item.status)} />,
        created: <span className="whitespace-nowrap">{relativeDate(item.createdAt, new Date(), timeZone)}</span>,
        review: (
          <RowLink href={`/approvals/${item.id}`} strong={false}>
            {item.status === "pending" ? (check.allowed ? "Review" : "View") : finishCheck.allowed ? "Finish" : "View"}
          </RowLink>
        ),
      },
    };
  });

  return (
    <SettingsFrame title="Approvals" subtitle="Requests that need a second person to approve.">
      <IndexTable
        resource="approvals"
        staffId={session.principal.id}
        columns={[
          { key: "action", label: "Action" },
          { key: "requester", label: "Requested by" },
          { key: "money", label: "Money" },
          { key: "status", label: "Status" },
          { key: "created", label: "Created" },
          { key: "review", label: "", align: "right" },
        ]}
        rows={rows}
        filters={[{ key: "status", label: "Status", type: "select", options: STATUSES.map((s) => ({ value: s, label: statusLabel(s) })) }]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "approvals", text: "Requests waiting for a second person will show here." }}
        searchPlaceholder="Search and filter"
        error={res.ok ? undefined : res.error}
      />
    </SettingsFrame>
  );
}
