import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireServerSession } from "../../../../lib/principal.ts";
import { CustomerForm } from "../customer-form.tsx";

export const metadata: Metadata = { title: "Add customer" };
export const dynamic = "force-dynamic";

export default async function NewCustomerPage() {
  await requireServerSession();
  return (
    <div>
      <div className="mb-6 flex items-center gap-2">
        <Link
          href="/customers"
          aria-label="Back to customers"
          className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-1.5 py-1 text-sm font-medium text-muted hover:bg-hover hover:text-fg"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Customers
        </Link>
        <h1 className="text-xl font-semibold tracking-tight text-fg">
          <span aria-hidden="true" className="mr-2 text-dim">
            /
          </span>
          Add customer
        </h1>
      </div>
      <CustomerForm mode="create" />
    </div>
  );
}
