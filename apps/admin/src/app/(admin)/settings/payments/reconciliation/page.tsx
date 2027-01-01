import type { Metadata } from "next";
import { Page } from "../../../../../components/page.tsx";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { getShopTimezone } from "../../../../../lib/shop-timezone.ts";
import { normalizeReconciliationCounts, type ReconciliationQueueResponse } from "./reconciliation.ts";
import { ReconciliationQueue } from "./reconciliation-queue.tsx";

export const metadata: Metadata = { title: "Payment reconciliation" };
export const dynamic = "force-dynamic";

export default async function PaymentReconciliationPage() {
  const gate = await settingsSession("Payment reconciliation");
  if (gate.denied) return gate.denied;

  const [res, timeZone] = await Promise.all([
    engineOrgFetch<ReconciliationQueueResponse>(gate.session, "/payments/reconciliation"),
    getShopTimezone(gate.session),
  ]);

  return (
    <Page
      title="Payment reconciliation"
      breadcrumb={[{ label: "Payments", href: "/settings/payments" }]}
      subtitle="Review unresolved PayPal, Braintree, and Stripe payment operations and record audited manual resolutions."
    >
      {res.ok ? (
        <ReconciliationQueue
          initialItems={res.data.items}
          initialCounts={normalizeReconciliationCounts(res.data.items, res.data.counts)}
          initialWorkerHealth={res.data.workerHealth ?? null}
          initialNextCursor={res.data.nextCursor ?? null}
          timeZone={timeZone}
        />
      ) : (
        <LoadError what="Payment reconciliation queue" />
      )}
    </Page>
  );
}
