import Link from "next/link";
import { Pill, SectionCard } from "../../../../components/settings-screen.tsx";
import type { TaxModeResponse } from "../../../../lib/engine-types.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";
import {
  PROVIDER_CAPABILITY_ROWS,
  SUPPORTED_CHECKOUT_CURRENCIES,
  paymentCapabilityNotices,
  validatePaymentsViewConfiguration,
  type CapabilityCell,
  type PaymentCompatibilityIssue,
} from "./capabilities.ts";
import type { RoutingSettings } from "./routing.ts";

export function CompatibilityIssueList({
  issues,
  testId = "payment-compatibility-alerts",
}: {
  issues: readonly PaymentCompatibilityIssue[];
  testId?: string;
}) {
  if (issues.length === 0) return null;
  return (
    <div className="space-y-2" data-testid={testId}>
      {issues.map((issue) => (
        <div
          key={`${issue.code}-${issue.severity}`}
          role={issue.severity === "block" ? "alert" : "status"}
          data-testid={`compatibility-issue-${issue.code}`}
          data-severity={issue.severity}
          className={issue.severity === "block" ? "banner banner-err space-y-1" : "banner banner-warn space-y-1"}
        >
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-semibold text-fg">{issue.title}</p>
            <Pill tone={issue.severity === "block" ? "danger" : "warning"}>
              {issue.severity === "block" ? "Incompatible" : "Requires review"}
            </Pill>
          </div>
          <p className="text-xs text-fg">{issue.message}</p>
          <p className="text-xs text-muted">{issue.remediation}</p>
        </div>
      ))}
    </div>
  );
}

function CapabilityBadge({ cell }: { cell: CapabilityCell }) {
  return (
    <div className="space-y-1">
      <Pill tone={cell.tone}>{cell.label}</Pill>
      {cell.detail ? <p className="text-xs text-muted">{cell.detail}</p> : null}
    </div>
  );
}

export function ProviderCapabilities({
  payments,
  routingTargets = [],
  taxMode = null,
}: {
  payments: PaymentsView;
  routingTargets?: readonly RoutingSettings["targets"][number][];
  taxMode?: TaxModeResponse["taxMode"] | null;
}) {
  const notices = paymentCapabilityNotices({ payments, routingTargets, taxMode });
  const validation = validatePaymentsViewConfiguration({
    payments,
    routingTargets,
    taxMode,
    shopCountry: payments.shopCountry ?? null,
  });
  const blockingIssues = validation.issues.filter((i) => i.severity === "block");

  return (
    <SectionCard
      id="provider-capabilities"
      title="Provider capabilities"
      description="Checkout features supported by each built-in payment provider."
    >
      {blockingIssues.length > 0 && (
        <div className="space-y-2" data-testid="provider-compatibility-conflicts">
          <CompatibilityIssueList issues={blockingIssues} testId="provider-blocking-conflicts" />
          <div className="flex flex-wrap gap-3 text-xs">
            <Link href="/settings/taxes" className="font-medium text-fg underline underline-offset-4">
              Review automatic tax settings
            </Link>
            <Link href="/settings/archway/payment-provider" className="font-medium text-fg underline underline-offset-4">
              Change payment provider routing
            </Link>
          </div>
        </div>
      )}

      {notices.length > 0 && (
        <div className="space-y-2" data-testid="provider-capability-notices">
          {notices.map((notice) => (
            <div
              key={notice.id}
              role={notice.tone === "warning" ? "alert" : "status"}
              data-testid={`capability-notice-${notice.id}`}
              className={notice.tone === "warning" ? "banner banner-warn" : "banner banner-info"}
            >
              <p className="text-xs font-semibold text-fg">{notice.title}</p>
              <p className="mt-0.5 text-xs text-fg">{notice.message}</p>
            </div>
          ))}
        </div>
      )}

      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-line text-muted">
              <th className="min-w-44 pb-2 pr-4 font-medium">Capability</th>
              <th className="min-w-36 pb-2 pr-4 font-medium">Stripe</th>
              <th className="min-w-36 pb-2 pr-4 font-medium">PayPal Complete Payments</th>
              <th className="min-w-36 pb-2 font-medium">Braintree</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {PROVIDER_CAPABILITY_ROWS.map((row) => (
              <tr key={row.id} className="align-top">
                <th scope="row" className="py-2.5 pr-4 font-medium text-fg">
                  {row.feature}
                </th>
                <td className="py-2.5 pr-4">
                  <CapabilityBadge cell={row.stripe} />
                </td>
                <td className="py-2.5 pr-4">
                  <CapabilityBadge cell={row.paypal} />
                </td>
                <td className="py-2.5">
                  <CapabilityBadge cell={row.braintree} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="border-t border-line pt-3 text-xs">
        <p className="font-medium text-fg">
          Supported checkout currencies ({SUPPORTED_CHECKOUT_CURRENCIES.length})
        </p>
        <p className="mt-1 font-mono text-muted" data-testid="supported-checkout-currencies">
          {SUPPORTED_CHECKOUT_CURRENCIES.join(", ")}
        </p>
      </div>
    </SectionCard>
  );
}
