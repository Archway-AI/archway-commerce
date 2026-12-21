import type { Metadata } from "next";
import { flat } from "../../../../../lib/list-page.tsx";
import { PayoutsSplitView } from "../split-view.tsx";

export const metadata: Metadata = { title: "Payout" };
export const dynamic = "force-dynamic";

/** The same split view with this payout selected, so a payout can be linked to. */
export default async function PayoutPage({ params, searchParams }: { params: Promise<{ payoutId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { payoutId } = await params;
  return <PayoutsSplitView params={flat(await searchParams)} selectedId={payoutId} />;
}
