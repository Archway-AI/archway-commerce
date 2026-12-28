import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ProductListResponse } from "../../../../lib/engine-types.ts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { LinkForm } from "../link-form.tsx";

export const metadata: Metadata = { title: "Create checkout link" };
export const dynamic = "force-dynamic";

export default async function NewCheckoutLinkPage() {
  const session = await requireServerSession();
  if (session.principal.role === "agent") notFound();
  const catalog = await engineOrgFetch<ProductListResponse>(session, "/products?first=100");
  return (
    <Page title="New checkout link" breadcrumb={[{ label: "Checkout links", href: "/checkout-links" }]}>
      <div className="max-w-3xl"><LinkForm products={catalog.ok ? catalog.data.products : []} next={catalog.ok ? catalog.data.pageInfo.nextCursor : null} unavailable={!catalog.ok} mode="create" /></div>
    </Page>
  );
}
