import { ApprovalReview } from "./[id]/approval-review.tsx";
import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { StatusBadge, approvalTone } from "../../../components/ui.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { ApprovalsListResponse } from "../../../lib/engine-types.ts";
import { actionLabel } from "../../../lib/action-label.ts";
import { canDecideApproval, canExecuteApproval } from "../../../lib/format.ts";
import { clockTime, relativeDate } from "../../../lib/relative.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { matchesNeedle, slicePage } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";

export const metadata: Metadata = { title: "Approvals" };
export const dynamic = "force-dynamic";

const STATUSES = ["pending", "approved", "rejected", "executed", "failed", "expired", "outcome_unknown", "closed"] as const;

const statusLabel = (s: string) => s === "rejected" ? "Declined" : s[0]!.toUpperCase() + s.slice(1).replaceAll("_", " ");

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const { review, ...params } = flat(await searchParams);
  const query = new URLSearchParams(params);
  const closeHref = query.size ? `/approvals?${query}` : "/approvals";
  const reviewHref = (id: string) => `/approvals?${new URLSearchParams({ ...params, review: id })}`;
  const status = (STATUSES as readonly string[]).includes(params.status ?? "") ? params.status! : "all";
  const [res, views, timeZone] = await Promise.all([
    engineOrgFetch<ApprovalsListResponse>(session, `/approvals?status=${encodeURIComponent(status)}`),
    savedViewsFor(session, "approvals"),
    getShopTimezone(session),
  ]);
  let items = res.ok ? res.data.approvals : [];
  const requesters = new Map(items.map(item => [item.requester.id, item.requester.display]));
  if (params.requester) items = items.filter(item => item.requester.id === params.requester);
  if (params.q) items = items.filter((i) => matchesNeedle(params.q!, actionLabel(i.action), i.requester.display, i.reason));
  const paged = slicePage(items, params, 15);
  const { prevHref, nextHref } = pageHrefs("/approvals", params, paged.nextCursor);

  const rows: IndexRow[] = paged.items.map((item) => {
    const failedRun = item.status === "failed" && item.approverId != null;
    const check = canDecideApproval(session.principal, item);
    const finishCheck = canExecuteApproval(session.principal, item);
    return {
      id: item.id,
      label: actionLabel(item.action),
      cells: {
        action: (
          <span className="block">
            <RowLink strong={false} href={reviewHref(item.id)}>{actionLabel(item.action)}</RowLink>
          </span>
        ),
        requester: (
          <span className="block wrap-anywhere">
            {item.requester.display}

          </span>
        ),
        money: item.movesMoney ? "Moves money" : "",
        status: failedRun ? (
          <span className="grid gap-1">
            <StatusBadge label="Approved" tone={approvalTone("approved")} />
            <span className="text-[13px] text-danger">{item.action === "cm.payment.refund" ? "Refund failed" : "Execution failed"}</span>
          </span>
        ) : <StatusBadge label={statusLabel(item.status)} tone={item.status === "rejected" ? "neutral" : approvalTone(item.status)} />,
        created: <span className="text-[13px] text-muted">{[relativeDate(item.createdAt, new Date(), timeZone), clockTime(item.createdAt, timeZone)].filter(Boolean).join(", ") || "—"}</span>,
        review: (
          <RowLink href={reviewHref(item.id)} strong={false}>
            <span className="text-[13px] text-muted">{item.status === "pending" ? (check.allowed ? "Review" : "View") : finishCheck.allowed ? "Finish" : "View"}</span>
          </RowLink>
        ),
      },
    };
  });

  return (
    <Page fullWidth title="Approvals" breadcrumb={[{ label: "Home", href: "/" }]}>
      <IndexTable
        resource="approvals"
        resultCount={items.length}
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
        filters={[{ key: "requester", label: "Requested by", type: "select", options: Array.from(requesters, ([value, label]) => ({ value, label })) },
          { key: "status", label: "Status", type: "select", options: STATUSES.map((s) => ({ value: s, label: statusLabel(s) })) }]}
        params={params}
        tabs={[
          { key: "pending", label: "Pending", query: "status=pending" },
          { key: "approved", label: "Approved", query: "status=approved" },
          { key: "rejected", label: "Declined", query: "status=rejected" },
        ]}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "approvals", text: "Requests waiting for a second person will show here." }}
        searchPlaceholder="Search approvals"
        error={res.ok ? undefined : res.error}
      />
      {review && <ApprovalReview key={review} id={review} closeHref={closeHref} />}
    </Page>
  );
}
