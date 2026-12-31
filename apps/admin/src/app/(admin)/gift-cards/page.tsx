import type { Metadata } from "next";
import Link from "next/link";
import { Page } from "../../../components/page.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { StatusBadge } from "../../../components/ui.tsx";
import type { GiftCardSummary } from "../../../lib/engine-types.ts";
import { formatMoneyV2 } from "../../../lib/finance.ts";
import { formatDateShort } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { effectiveGiftCardStatus, giftCardStatusBadge, giftCardStatusQueryParam } from "../../../lib/gift-cards.ts";

export const metadata: Metadata = { title: "Gift cards" };
export const dynamic = "force-dynamic";

export default async function GiftCardsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const statusParam = giftCardStatusQueryParam(params.enabled);
  const [loaded, views, timeZone] = await Promise.all([
    loadList<"giftCards", GiftCardSummary>(session, "/gift-cards", "giftCards", pagingQuery(params, { q: params.q ?? "", status: statusParam })),
    savedViewsFor(session, "gift-cards"),
    getShopTimezone(session),
  ]);
  const now = new Date();
  const rows: IndexRow[] = loaded.items.map((g) => {
    const badge = giftCardStatusBadge(effectiveGiftCardStatus(g, now));
    const balance = formatMoneyV2(g.balance);
    const balanceFact = balance === "—" ? "Not known" : balance;
    const ending = g.lastCharacters ? `Ending ${g.lastCharacters}` : "Not known";
    return {
      id: g.id,
      version: g.version,
      confirmationFacts: { "Gift card": ending, Balance: balanceFact },
      label: `${ending} · Balance ${balanceFact}`,
      cells: {
        code: <Link href={`/gift-cards/${g.id}`} className="font-medium hover:underline">{g.lastCharacters ? ending : "—"}</Link>,
        status: g.enabled === undefined ? "—" : <StatusBadge label={badge.label} tone={badge.label === "Expired" ? "neutral" : badge.tone} />,
        customer: g.customerEmail === null ? "No customer" : g.customerEmail ?? "—",
        balance,
        initial: formatMoneyV2(g.initialValue),
        expires: g.expiresOn ? formatDateShort(g.expiresOn, timeZone) : g.expiresOn === null ? "Never" : "—",
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/gift-cards", params, loaded.nextCursor);

  return (
    <Page
      title="Gift cards"
    >
      <IndexTable
        controls={
          <ExportDialogButton
            key="export"
            resource="gift-cards"
            entityPlural="gift cards"
            params={{ ...params, enabled: "", status: statusParam }}
            action="gift-cards.export"
          />
        }
        resource="gift-cards"
        searchPlaceholder="Search gift cards"
        tableTotal={!params.cursor && !loaded.nextCursor && !loaded.error ? rows.length : undefined}
        staffId={session.principal.id}
        columns={[
          { key: "code", label: "Gift card" },
          { key: "status", label: "Status" },
          { key: "customer", label: "Customer" },
          { key: "balance", label: "Balance", align: "right" },
          { key: "initial", label: "Initial value", align: "right" },
          { key: "expires", label: "Expires" },
        ]}
        rows={rows}
        tabs={[
          { key: "enabled", label: "Enabled", query: "enabled=true" },
          { key: "expired", label: "Expired", query: "enabled=expired" },
          { key: "disabled", label: "Disabled", query: "enabled=false" },
        ]}
        filters={[{
          key: "enabled",
          label: "Status",
          type: "select",
          options: [
            { value: "true", label: "Enabled" },
            { value: "expired", label: "Expired" },
            { value: "false", label: "Disabled" },
          ],
        }]}
        params={params}
        views={views}
        selectAllConfig={{
          listPath: "/gift-cards",
          responseKey: "giftCards",
          query: { q: params.q ?? "", status: statusParam },
        }}
        bulkActions={[
          {
            label: "Deactivate gift cards",
            action: "cm.gift_card.disable",
            method: "POST",
            path: "/gift-cards/{id}/disable?expectedVersion={version}",
            tone: "danger",
            confirm: "Deactivate {n} gift card(s)? The remaining balances stay on the cards and cannot be used for new purchases. This cannot be undone.",
          },
        ]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "gift-cards", text: "Gift cards you issue will show here." }}
        error={loaded.error}
      />
    </Page>
  );
}
