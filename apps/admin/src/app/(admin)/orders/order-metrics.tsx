import Link from "next/link";
import { Disclosure, MetricStrip } from "@archwayai/ui/ui";
import type { OrderPeriodSummaryResponse } from "../../../lib/engine-types.ts";
import { formatInt } from "../../../lib/format.ts";

const count = (value: number | undefined | null) => value == null ? null : formatInt(value);

export function OrderMetrics({ summary, range, refunds, refundAmount, checks }: {
  summary: OrderPeriodSummaryResponse | null; range: string; refunds: number | null; refundAmount?: string | null; checks: number | null;
}) {
  return <MetricStrip label="Order tasks" data-testid="metrics-strip"
    className="max-sm:grid-cols-3 max-sm:[&>div]:p-2 wrap-anywhere [&_a]:underline [&_a]:underline-offset-2"
    items={[
      { label: "To pack", value: count(summary?.openUnfulfilledCount), caption: range },
      { label: "Refund waiting", value: count(refunds), caption: <Link href="/approvals?status=pending"><span className="sr-only">Review refunds: </span>{refundAmount ?? "Pending approvals"}</Link> },
      { label: "Payments to check", value: count(checks), caption: <Link href="/payments-check">Open findings<span className="sr-only"> for payments</span></Link> },
    ]} />;
}

export function OrderTotals({ summary, range }: { summary: OrderPeriodSummaryResponse | null; range: string }) {
  return <Disclosure className="mt-3 text-xs text-muted" summary={<>All orders · {range}</>}>
      <MetricStrip label={range} items={[
        { label: "Orders", value: count(summary?.ordersCount) },
        { label: "Items ordered", value: count(summary?.itemsOrdered) },
        { label: "Returns", value: count(summary?.returnsCount) },
        { label: "Orders fulfilled", value: count(summary?.fulfilledCount) },
      ]} />
    </Disclosure>;
}
