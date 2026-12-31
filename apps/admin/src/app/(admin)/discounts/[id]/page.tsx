import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { DiscountStatusBadge } from "../../../../components/badges.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { DiscountView } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { DiscountForm } from "../discount-form.tsx";
import { RedeemCodesCard } from "./redeem-codes-card.tsx";
import { statusOf, typeLabel, typeOf } from "../discount-info.ts";

export const metadata: Metadata = { title: "Discount" };
export const dynamic = "force-dynamic";

export default async function DiscountDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;

  const [res, domainsRes] = await Promise.all([
    engineOrgFetch<DiscountView>(session, `/discounts/${encodeURIComponent(id)}`),
    engineOrgFetch<{ primary: string | null }>(session, "/domains?view=summary"),
  ]);
  if (!res.ok && res.status === 404) notFound();
  const back = [{ label: "Discounts", href: "/discounts" }];
  if (!res.ok) {
    return (
      <Page title="Discount" breadcrumb={back}>
        <div role="alert" className="banner banner-err">We couldn&rsquo;t load this discount. Reload the page to try again.</div>
      </Page>
    );
  }

  const discount = res.data;
  const storefrontDomain = domainsRes.ok ? domainsRes.data.primary : null;
  return (
    <Page
      title={discount.code || discount.title || "Discount"}
      breadcrumb={back}
      badges={<DiscountStatusBadge status={statusOf(discount)} />}
    >
      <p className="-mt-1 mb-3 text-xs text-muted">{typeLabel(typeOf(discount))} · {discount.method === "code" ? "Primary code used" : "Used"} {discount.usedCount} {discount.usedCount === 1 ? "time" : "times"}</p>
      <DiscountForm mode="edit" type={typeOf(discount)} discount={discount} storefrontDomain={storefrontDomain} currency={session.principal.currency}>
      {discount.method === "code" && (
        <RedeemCodesCard discountId={discount.id} primaryCode={discount.code} />
      )}
      </DiscountForm>
    </Page>
  );
}
