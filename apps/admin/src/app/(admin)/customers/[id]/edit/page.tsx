import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { CustomerRecord } from "../../../../../lib/customer-form-helpers.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { CustomerForm } from "../../customer-form.tsx";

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
      <div className="mb-6 flex flex-wrap items-center gap-2">
        <Link
          href={customer ? `/customers/${encodeURIComponent(id)}` : "/customers"}
          aria-label={customer ? "Back to customer" : "Back to customers"}
          className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-1.5 py-1 text-sm font-medium text-muted hover:bg-hover hover:text-fg"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          {name ?? "Customers"}
        </Link>
        <h1 className="text-xl font-semibold tracking-tight text-fg">
          <span aria-hidden="true" className="mr-2 text-dim">
            /
          </span>
          Edit customer
        </h1>
      </div>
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
