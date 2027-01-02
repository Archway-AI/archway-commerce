import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { CustomerListResponse, ProductListResponse } from "../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopCountry } from "../../../../lib/shop-country.ts";
import { DraftOrderForm, type CustomerOption, type VariantOption } from "./draft-order-form.tsx";

export const metadata: Metadata = { title: "Create order" };
export const dynamic = "force-dynamic";

export default async function NewDraftPage() {
  const session = await requireServerSession();
  const [res, customersRes, defaultCountry] = await Promise.all([
    engineOrgFetch<ProductListResponse>(session, "/products?first=100&status=active"),
    engineOrgFetch<CustomerListResponse>(session, "/customers?limit=100"),
    getShopCountry(session),
  ]);
  const customers: CustomerOption[] = (customersRes.ok ? customersRes.data.customers : [])
    .filter((c) => typeof c.email === "string" && c.email.trim().length > 0)
    .map((c) => ({
      id: c.id, email: c.email, name: [c.firstName, c.lastName].filter(Boolean).join(" "),
    }));
  const options: VariantOption[] = (res.ok ? res.data.products : []).flatMap((p) =>
    (p.variants ?? []).map((v) => ({ id: v.id, label: `${p.title} / ${v.title ?? "Default"}`, priceMinor: Number(v.priceMinor ?? 0) })),
  );
  return (
    <Page title="Create order" breadcrumb={[{ label: "Orders", href: "/orders" }]}>
      <DraftOrderForm options={options} customers={customers} currency={session.principal.currency} defaultCountry={defaultCountry} />
    </Page>
  );
}
