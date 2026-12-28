import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { DiscountView } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { DiscountForm } from "../discount-form.tsx";
import { parseType, typeLabel, typeOf } from "../discount-info.ts";

export const metadata: Metadata = { title: "Create discount" };
export const dynamic = "force-dynamic";

export default async function NewDiscountPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string; from?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;
  const sourceRes = params.from
    ? await engineOrgFetch<DiscountView>(session, `/discounts/${encodeURIComponent(params.from)}`)
    : null;
  const duplicateFrom = sourceRes?.ok ? sourceRes.data : undefined;
  const type = duplicateFrom && !params.type ? typeOf(duplicateFrom) : parseType(params.type);

  return (
    <Page title={duplicateFrom ? `Duplicate ${typeLabel(type).toLowerCase()}` : "New discount"} breadcrumb={[{ label: "Discounts", href: "/discounts" }]}>
      {sourceRes && !sourceRes.ok ? (
        <div role="alert" className="banner banner-err">We couldn’t load the discount you wanted to duplicate. Go back to Discounts and try again.</div>
      ) : <div className="contents [&_[data-slot=card-header]]:border-0 [&_[data-slot=card-header]]:pb-0 [&_div:has(>button[aria-label='Applies_to'])]:w-full! [&_button[aria-label='Applies_to']]:w-full!">
        <DiscountForm key={duplicateFrom?.id ?? type}
          mode="create"
          type={type}
          duplicateFrom={duplicateFrom}
          currency={session.principal.currency}
        />
      </div>}
    </Page>
  );
}
