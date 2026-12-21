import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { DiscountForm } from "../discount-form.tsx";
import { parseType, typeLabel } from "../discount-info.ts";

export const metadata: Metadata = { title: "Create discount" };
export const dynamic = "force-dynamic";

export default async function NewDiscountPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  const session = await requireServerSession();
  const type = parseType((await searchParams).type);
  return (
    <Page title={typeLabel(type)} breadcrumb={[{ label: "Discounts", href: "/discounts" }]}>
      <DiscountForm mode="create" type={type} currency={session.principal.currency} />
    </Page>
  );
}
