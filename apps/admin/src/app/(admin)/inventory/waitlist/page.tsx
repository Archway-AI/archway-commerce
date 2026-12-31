import { WaitlistTable } from "./waitlist-table.tsx";
import type { Metadata } from "next";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { plural } from "../../../../lib/inv/format.ts";
import { getWaitlist } from "../../../../lib/inv/reads.ts";
import { rankWaitlist, waitlistTotals } from "../../../../lib/inv/waitlist.ts";
import { requireServerSession } from "../../../../lib/principal.ts";

export const metadata: Metadata = { title: "Waitlist" };
export const dynamic = "force-dynamic";

/** Back-in-stock demand: the variants shoppers are waiting on, most wanted first. Shoppers are told automatically when stock is added. */
export default async function WaitlistPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const session = await requireServerSession();
  const q = ((await searchParams).q ?? "").trim();
  const all = await getWaitlist(session);
  const rows = rankWaitlist(all, q);
  const totals = waitlistTotals(all);

  return (
    <div>
      <PageFrame title="Waitlist">
        <ListToolbar q={q} placeholder="Search product, variant or SKU" />
        <p className="text-[13px] text-muted">{totals.waiting > 0
          ? `${plural(totals.waiting, "shopper")} ${totals.waiting === 1 ? "waits" : "wait"} to hear that an item is back. Most wanted first.`
          : "Shoppers who ask to be told when a sold-out item returns appear here, most wanted first."}</p>
        {rows.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted">{all.length === 0 ? "Nobody is on a waitlist yet." : "No waitlisted item matches your search."}</p>
        ) : <WaitlistTable rows={rows} />}
      </PageFrame>
    </div>
  );
}
