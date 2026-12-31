import type { Metadata } from "next";
import Link from "next/link";
import { Page } from "../../../components/page.tsx";
import { ExportDialogButton } from "../../../components/export-dialog.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { StatusBadge } from "../../../components/ui.tsx";
import type { GiftCardSummary } from "../../../lib/engine-types.ts";
import { formatDateShort, formatMoney, inputToMinor } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { loadList, pagingQuery } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { effectiveGiftCardStatus, giftCardStatusBadge, giftCardStatusQueryParam } from "../../../lib/gift-cards.ts";
import { IssueGiftCardButton } from "./issue-gift-card-modal.tsx";

export const metadata: Metadata = { title: "Gift cards" };
export const dynamic = "force-dynamic";

const moneyOf = (m: { amount: string; currencyCode: string } | undefined, fallback: string) => {
  if (!m) return "";
  const cur = m.currencyCode || fallback;
  return formatMoney(inputToMinor(m.amount, cur), cur);
};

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
    return {
      id: g.id,
      version: g.version ?? 1,
      label: `gift card ending ${g.lastCharacters ?? ""}`,
      cells: {
        code: <Link href={`/gift-cards/${g.id}`} className="font-medium hover:underline">Gift card ending {g.lastCharacters ?? "—"}</Link>,
        status: <StatusBadge label={badge.label} tone={badge.tone} />,
        customer: g.customerEmail ?? "",
        balance: moneyOf(g.balance, session.principal.currency),
        initial: moneyOf(g.initialValue, session.principal.currency),
        expires: g.expiresOn ? formatDateShort(g.expiresOn, timeZone) : "Never",
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/gift-cards", params, loaded.nextCursor);

  return (
    <Page
      title="Gift cards"
      primary={<IssueGiftCardButton currency={session.principal.currency} />}
      secondary={[
        <ExportDialogButton
          key="export"
          resource="gift-cards"
          entityPlural="gift cards"
          params={{ ...params, enabled: "", status: statusParam }}
          action="gift-cards.export"
        />,
      ]}
    >
      <IndexTable
        resource="gift-cards"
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
            confirm: "Deactivate {n} gift card(s)? This cannot be undone.",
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
