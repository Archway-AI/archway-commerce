import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { OrderDetailResponse } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { EditOrder } from "./edit-order.tsx";

export const metadata: Metadata = { title: "Edit order" };
export const dynamic = "force-dynamic";

export default async function EditOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const res = await engineOrgFetch<OrderDetailResponse>(session, `/orders/${encodeURIComponent(id)}`);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) return <div role="alert" className="banner banner-err">Could not load the order: {res.error}</div>;
  const { order } = res.data;
  const images = Object.fromEntries(res.data.lines.flatMap(line => line.imageUrl ? [[line.id, line.imageUrl]] : []));
  return <EditOrder images={images} orderId={order.id} orderNumber={order.number} currency={order.currency} email={order.email} cancelled={order.status === "cancelled"} />;
}
