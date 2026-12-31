import type { Metadata } from "next";
import { PlainBadge } from "../../../components/badges.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { PaymentsCheckResponse, ShopSettingsView } from "../../../lib/engine-types.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { emptyText, findingSentence } from "../../../lib/payments-check.ts";
import { pagingQuery } from "../../../lib/reads.ts";
import { clockTime, shortDateTime, relativeDate } from "../../../lib/relative.ts";
import { DismissFinding } from "./dismiss-finding.tsx";
import { RunCheckButton } from "./run-check-button.tsx";

export const metadata: Metadata = { title: "Payments check" };
export const dynamic = "force-dynamic";

function findingAmount(value: string | null, currency: string | null, kind: string) {
  if (!value) return "—";
  if (!currency || !/^[A-Za-z]{3}$/.test(currency) || !Number.isFinite(Number(value))) return value;
  const amount = new Intl.NumberFormat("en-US", { style: "currency", currency }).format(Number(value));
  if (kind === "refund_not_in_commerce" || kind === "refund_not_at_stripe") return `${amount} refunded`;
  return kind === "captured_differs" ? `Paid ${amount}` : amount;
}

export default async function PaymentsCheckPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [res, shop] = await Promise.all([
    engineOrgFetch<PaymentsCheckResponse>(session, `/payments-check?${pagingQuery(params).toString()}`),
    engineOrgFetch<ShopSettingsView>(session, "/shop"),
  ]);
  const settings = shop.ok ? shop.data : null;
  const timeZone = settings?.ianaTimezone || session.principal.timezone || "UTC";
  const data = res.ok ? res.data : null;
  const isOwner = session.principal.role === "owner";
  const rows: IndexRow[] = (data?.findings ?? []).map((f) => ({
    id: f.id,
    label: findingSentence(f.message, settings?.currencyCode),
    cells: {
      order: f.orderNumber === null ? <span className="text-muted">No order</span> : <RowLink href={`/orders/${f.orderNumber}`}>{f.orderNumber}</RowLink>,
      difference: f.kind === "refund_not_in_commerce" ? (
        <span>Stripe has a refund that Commerce does not show
          <span className="block text-xs text-muted">{findingSentence(f.message, settings?.currencyCode)}</span>
        </span>
      ) : findingSentence(f.message, settings?.currencyCode),
      commerce: <><span className="md:hidden">Commerce · </span>{findingAmount(f.commerceAmount, f.currency, f.kind)}</>,
      stripe: <><span className="md:hidden">Stripe · </span>{findingAmount(f.stripeAmount, f.currency, f.kind)}</>,
      seen: <span className="text-[13px] text-muted">{[relativeDate(f.firstSeenAt, new Date(), timeZone), clockTime(f.firstSeenAt, timeZone)].filter(Boolean).join(", ") || "—"}</span>,
      action: isOwner ? <DismissFinding key={f.id} id={f.id} orderNumber={f.orderNumber} difference={`${findingSentence(f.message, settings?.currencyCode)} Commerce: ${findingAmount(f.commerceAmount, f.currency, f.kind)}. Stripe: ${findingAmount(f.stripeAmount, f.currency, f.kind)}.`} /> : "",
    },
  }));
  const { prevHref, nextHref } = pageHrefs("/payments-check", params, data?.pageInfo?.nextCursor ?? null);
  const latest = data?.lastCheck.latestStatus;

  return (
    <Page
      title="Orders"
      primary={isOwner ? <RunCheckButton /> : undefined}
      badges={latest === "running" ? <PlainBadge label="Check in progress" tone="warning" /> : latest === "failed" ? <PlainBadge label="Last check could not finish" tone="critical" /> : undefined}
    >
      <IndexTable
        controls={data && (
          <div className="order-first flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
            <p>
              {data.lastCheck.finishedAt ? `Last checked ${shortDateTime(data.lastCheck.finishedAt, timeZone)}` : "No check has finished yet"}.
              {" "}Next scheduled check at 17 minutes past the hour (UTC).
            </p>
            <div className="text-xs">
              <p>{data.openCount} open across the store. Commerce schedules Stripe comparisons every hour for the last two days of payments.
                Stores checked in the past 20 hours are skipped unless a check is unfinished.
                Each difference stays here until a later check finds both sides equal or an owner dismisses it with a reason. Only owners can dismiss a difference. Dismissal is final.</p>
            </div>
          </div>
        )}
        resource="payments-check"
        staffId={session.principal.id}
        columns={[
          { key: "order", label: "Order" },
          { key: "difference", label: "What differs" },
          { key: "commerce", label: "Commerce" },
          { key: "stripe", label: "Stripe" },
          { key: "seen", label: "First seen" },
          ...(isOwner ? [{ key: "action", label: "" }] : []),
        ]}
        searchable={false}
        rows={rows}
        params={params}
        views={[]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "returns", text: emptyText(data?.lastCheck ?? null, timeZone) }}
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
