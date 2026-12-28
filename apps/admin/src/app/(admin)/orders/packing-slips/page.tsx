import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { OrderListResponse, OrderPeriodSummaryResponse } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { PrintPicker } from "./print-picker.tsx";

export const metadata: Metadata = { title: "Print packing slips" };
export const dynamic = "force-dynamic";

export default async function PrintPackingSlipsPage({
  searchParams,
}: {
  searchParams: Promise<{ orders?: string }>;
}) {
  const session = await requireServerSession();
  const { orders: initialParam } = await searchParams;
  const initialSelected = (initialParam ?? "")
    .split(",")
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const [res, summary] = await Promise.all([
    engineOrgFetch<OrderListResponse>(session, "/orders?limit=50&status=open&fulfillment_status=unfulfilled"),
    engineOrgFetch<Pick<OrderPeriodSummaryResponse, "openUnfulfilledCount">>(session, "/orders/summary?fields=open_unfulfilled"),
  ]);
  return (
    <div className="space-y-2">
      <Page
        title="Print packing slips"
        breadcrumb={[{ label: "Orders", href: "/orders" }]}
      />
      {!res.ok ? (
        <div role="alert" className="banner banner-err">
          Could not load orders: {res.error}
        </div>
      ) : (
        <PrintPicker
          orders={res.data.orders.map((o) => ({ number: o.number, customerName: o.customerName, email: o.email, itemCount: o.itemCount, created: o.created, lineCount: o.lineCount, paymentStatus: o.financialStatus }))}
          total={summary.ok ? summary.data.openUnfulfilledCount : undefined}
          hasNextPage={res.data.pageInfo.hasNextPage}
          initialSelected={initialSelected}
        />
      )}
    </div>
  );
}
