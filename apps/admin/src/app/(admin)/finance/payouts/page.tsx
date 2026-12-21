import type { Metadata } from "next";
import { flat } from "../../../../lib/list-page.tsx";
import { PayoutsSplitView } from "./split-view.tsx";

export const metadata: Metadata = { title: "Payouts" };
export const dynamic = "force-dynamic";

export default async function PayoutsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <PayoutsSplitView params={flat(await searchParams)} selectedId={null} />;
}
