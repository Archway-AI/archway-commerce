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
  return (
    <Page title="Create checkout link" breadcrumb={[{ label: "Checkout links", href: "/checkout-links" }]}>
      <LinkForm mode="create" />
    </Page>
  );
}
