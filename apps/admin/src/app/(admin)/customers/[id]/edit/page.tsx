import type { Metadata } from "next";
import Link from "next/link";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { CustomerRecord } from "../../../../../lib/customer-form-helpers.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { CustomerForm } from "../../customer-form.tsx";
import { FramePage } from "../../../../../components/frame-page.tsx";

export const metadata: Metadata = { title: "Edit customer" };
export const dynamic = "force-dynamic";

type CustomerAnswer = CustomerRecord | { id: string; redacted: true };

export default async function EditCustomerPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const res = await engineOrgFetch<CustomerAnswer>(session, `/customers/${encodeURIComponent(id)}`);

  const customer = res.ok && !("redacted" in res.data) ? res.data : null;
  const problem = customer
    ? null
    : res.ok
      ? "This customer's personal details were erased at their request, so they can't be edited."
      : res.status === 404
        ? "We couldn't find this customer. They may have been deleted or merged into another customer."
        : "We couldn't load this customer. Try again in a moment.";
  const name = customer ? [customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.email : null;

  return (
    <div>
      <FramePage title="Edit customer" back={{ label: name ?? "Customers", href: customer ? `/customers/${encodeURIComponent(id)}` : "/customers" }} />
      {customer ? (
        <CustomerForm mode="edit" customer={customer} />
      ) : (
        <div role="alert" className="banner banner-warn">
          <p className="font-medium text-fg">{problem}</p>
          <Link href="/customers" className="mt-2 inline-block text-xs font-medium text-fg underline underline-offset-4">
            Back to customers
          </Link>
        </div>
      )}
    </div>
  );
}
