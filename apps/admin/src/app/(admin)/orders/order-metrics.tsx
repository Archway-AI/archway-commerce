import Link from "next/link";
import { MetricStrip } from "@archwayai/ui/ui";
import type { EngineResult } from "../../../lib/engine.ts";
import type { ApprovalsListResponse, OrderPeriodSummaryResponse, PaymentsCheckResponse } from "../../../lib/engine-types.ts";
import { formatApprovalAmount, formatInt } from "../../../lib/format.ts";

const count = (value?: number) =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0 ? formatInt(value) : "Unavailable";
const restricted = ({ status }: { status: number }) => status === 401 || status === 403;
const taskLink = "inline-flex min-h-11 items-center sm:min-h-0";

export function OrderMetrics({ summary, range, approvals, approvalCount, payments }: {
  summary: OrderPeriodSummaryResponse | null;
  range: string;
  approvals: EngineResult<ApprovalsListResponse>;
  approvalCount: EngineResult<{ count: number }>;
  payments: EngineResult<PaymentsCheckResponse> | null;
}) {
  // The approvals list is capped. A partial page cannot establish the number or amount waiting.
  const pending = approvals.ok && approvalCount.ok && Array.isArray(approvals.data.approvals)
    && approvals.data.approvals.length === approvalCount.data.count
    && approvals.data.approvals.every(item => item?.status === "pending" && typeof item.action === "string")
    && new Set(approvals.data.approvals.map(item => item.id)).size === approvals.data.approvals.length
    ? approvals.data.approvals.filter(item => item.action === "cm.payment.refund")
    : null;
  const single = pending?.length === 1 ? pending[0] : null;
  const amount = single ? formatApprovalAmount(single) : null;
  const id = single?.id;
  const detail = typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)
    ? `/approvals/${id}` : null;
  const latest = payments?.ok ? payments.data.lastCheck : null;
  const checks = payments?.ok && latest?.finishedAt && latest.latestStatus === "complete" ? payments.data.openCount : undefined;
  return (
    <MetricStrip
      label="Order tasks"
      className="mb-3 max-sm:grid-cols-1 wrap-anywhere [&_a]:underline [&_a]:underline-offset-2"
      items={[
        { label: "To pack", value: count(summary?.openUnfulfilledCount), caption: range },
        ...(!restricted(approvals) && !restricted(approvalCount) ? [{
          label: "Pending refunds",
          value: count(pending?.length),
          caption: <Link href={detail ?? "/approvals?status=pending"} prefetch={false} className={taskLink}>
            {detail ? "View pending refund" : "View pending approvals"}
            {amount && ` · ${amount}`}
          </Link>,
        }] : []),
        ...(payments && !restricted(payments) ? [{
          label: "Payments to check",
          value: latest?.latestStatus === "running" ? "Checking…" : count(checks),
          caption: <Link href="/payments-check" className={taskLink}>Open payment checks</Link>,
        }] : []),
      ]}
    />
  );
}
