import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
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
      <Page title="Merge customers" breadcrumb={[{ label: "Customers", href: "/customers" }]} />
      <MergeClient initialOneId={initialOneId} initialTwoId={initialTwoId} />
    </div>
  );
}
