import type { Metadata } from "next";
import { Users } from "lucide-react";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { CustomerSegment } from "../../../lib/segments.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { SegmentsWorkspace } from "./segments-workspace.tsx";

export const metadata: Metadata = { title: "Segments" };
export const dynamic = "force-dynamic";

export default async function SegmentsPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;

  const result = await engineOrgFetch<{ segments: CustomerSegment[] }>(session, "/customer-segments");

  return (
    <Page
      title="Segments"
      icon={Users}
      breadcrumb={[{ label: "Customers", href: "/customers" }]}
    >
      {!result.ok ? (
        <div role="alert" className="banner banner-err">
          Could not load segments. {result.error}
        </div>
      ) : (
        <SegmentsWorkspace
          segments={result.data.segments}
          initialSelectedId={params.id ?? null}
          shopCurrency={session.principal.currency ?? "USD"}
        />
      )}
    </Page>
  );
}
