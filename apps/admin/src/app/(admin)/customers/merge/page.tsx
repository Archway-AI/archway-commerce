import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { PageHeader } from "../../../../components/ui.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { MergeClient } from "./merge-client.tsx";

export const metadata: Metadata = { title: "Merge customers" };
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function MergeCustomersPage({ searchParams }: { searchParams: Promise<{ one?: string; ids?: string }> }) {
  await requireServerSession();
  const { one, ids } = await searchParams;
  const fromIds = (ids ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => UUID.test(v));
  const initialOneId = one && UUID.test(one) ? one : fromIds[0];
  const initialTwoId = fromIds.find((id) => id !== initialOneId);

  return (
    <div>
      <Link
        href="/customers"
        className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-muted hover:text-fg"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Customers
      </Link>
      <PageHeader
        title="Merge customers"
        description="Combine two customer records into one. The customer you keep takes over the other one's history."
      />
      <MergeClient initialOneId={initialOneId} initialTwoId={initialTwoId} />
    </div>
  );
}
