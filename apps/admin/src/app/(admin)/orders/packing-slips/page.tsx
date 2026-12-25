import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { OrderListResponse } from "../../../../lib/engine-types.ts";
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
  const res = await engineOrgFetch<OrderListResponse>(session, "/orders?limit=50&status=open&fulfillment_status=unfulfilled");
  return (
    <div className="space-y-6">
      <PageHeader
        title="Print packing slips"
        description="Choose orders. One printable page opens with a slip for each order and location."
        actions={
          <Link href="/orders" className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-sm font-medium text-fg hover:bg-hover">
            Back to orders
          </Link>
        }
      />
      {!res.ok ? (
        <div role="alert" className="banner banner-err">
          Could not load orders: {res.error}
        </div>
      ) : (
        <PrintPicker
          orders={res.data.orders.map((o) => ({ number: o.number, email: o.email, created: o.created, lineCount: o.lineCount, paymentStatus: o.financialStatus }))}
          initialSelected={initialSelected}
        />
      )}
    </div>
  );
}
