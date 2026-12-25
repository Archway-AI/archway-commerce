import type { Metadata } from "next";
import Link from "next/link";
import { Plus } from "lucide-react";
import { InventoryTabs } from "../../../../components/inv-ui/inventory-tabs.tsx";
import { ListToolbar } from "../../../../components/inv-ui/list-toolbar.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { btn, card } from "../../../../components/inv-ui/styles.ts";
import { relativeDate } from "../../../../lib/inv/dates.ts";
import { plural } from "../../../../lib/inv/format.ts";
import { getLocations, getShop, getTransfers } from "../../../../lib/inv/reads.ts";
import type { Transfer } from "../../../../lib/inv/types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { TransfersTable, type TransferTableRow } from "./transfers-table.tsx";

export const metadata: Metadata = { title: "Transfers" };
export const dynamic = "force-dynamic";

const VIEWS = [
  { key: "", label: "All", match: () => true },
  { key: "draft", label: "Draft", match: (t: Transfer) => t.status === "DRAFT" },
  { key: "in_transit", label: "In transit", match: (t: Transfer) => t.status === "IN_TRANSIT" || t.status === "IN_PROGRESS" },
  { key: "received", label: "Received", match: (t: Transfer) => t.status === "TRANSFERRED" },
  { key: "canceled", label: "Canceled", match: (t: Transfer) => t.status === "CANCELED" },
] as const;

export default async function TransfersPage({ searchParams }: { searchParams: Promise<{ view?: string; q?: string }> }) {
  const session = await requireServerSession();
  const params = await searchParams;
  const q = (params.q ?? "").trim();
  const view = VIEWS.find((v) => v.key === (params.view ?? "")) ?? VIEWS[0];

  const [transfers, locations, shop] = await Promise.all([getTransfers(session), getLocations(session, { includeInactive: true }), getShop(session)]);
  const place = new Map(locations.map((l) => [l.id, l.name]));
  const now = new Date();

  const needle = q.toLowerCase();
  const rows = transfers.filter(
    (t) =>
      view.match(t) &&
      (!needle ||
        t.name.toLowerCase().includes(needle) ||
        (t.referenceName ?? "").toLowerCase().includes(needle) ||
        (place.get(t.originLocationId) ?? "").toLowerCase().includes(needle) ||
        (place.get(t.destinationLocationId) ?? "").toLowerCase().includes(needle)),
  );

  const tableRows: TransferTableRow[] = rows.map((t) => ({
    id: t.id,
    name: t.name,
    referenceName: t.referenceName,
    status: t.status,
    version: t.version,
    dateLabel: relativeDate(t.dateCreated, now, shop.ianaTimezone),
    originName: place.get(t.originLocationId) ?? "—",
    destinationName: place.get(t.destinationLocationId) ?? "—",
    itemsLabel:
      t.status === "IN_PROGRESS" || (t.status === "IN_TRANSIT" && t.receivedQuantity > 0)
        ? `${t.receivedQuantity} of ${t.totalQuantity} received`
        : plural(t.totalQuantity, "item"),
  }));

  const href = (key: string) => (key ? `/inventory/transfers?view=${key}${q ? `&q=${encodeURIComponent(q)}` : ""}` : `/inventory/transfers${q ? `?q=${encodeURIComponent(q)}` : ""}`);

  return (
    <div>
      <InventoryTabs />
      <PageFrame
        title="Transfers"
        actions={
          <Link href="/inventory/transfers/new" className={btn.primary}>
            <Plus className="size-4" aria-hidden />
            Create transfer
          </Link>
        }
      >
        <section className={card}>
          <ListToolbar
            tabs={VIEWS.map((v) => ({ label: v.label, href: href(v.key), active: v.key === view.key }))}
            q={q}
            placeholder="Search transfers"
            hidden={{ view: view.key || undefined }}
          />
          {transfers.length >= 250 && (
            <p className="px-4 py-2 text-sm text-muted" role="status">
              Search and filters cover the most recent 250 transfers.
            </p>
          )}
          <TransfersTable rows={tableRows} hasAnyTransfers={transfers.length > 0} />
        </section>
      </PageFrame>
    </div>
  );
}
