import type { Metadata } from "next";
import { requireServerSession } from "../../../../lib/principal.ts";
import { CustomerForm } from "../customer-form.tsx";
import { FramePage } from "../../../../components/frame-page.tsx";

export const metadata: Metadata = { title: "Add customer" };
export const dynamic = "force-dynamic";

export default async function NewCustomerPage() {
  await requireServerSession();
  return (
    <div>
      <FramePage title="Add customer" back={{ label: "Customers", href: "/customers" }} />
      <CustomerForm mode="create" />
    </div>
  );
}
