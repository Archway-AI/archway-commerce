import type { Metadata } from "next";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { CustomerSegment } from "../../../lib/segments.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { SegmentsWorkspace } from "./segments-workspace.tsx";

export const metadata: Metadata = { title: "Groups" };
export const dynamic = "force-dynamic";

export default async function SegmentsPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; new?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;

  const result = await engineOrgFetch<{ segments: CustomerSegment[] }>(session, "/customer-segments");

  const selected = result.ok && result.data.segments.find(group => group.id === params.id);
  const editing = params.id !== undefined || params.new !== undefined;
  return (
    <Page
      title={selected ? selected.name : params.new !== undefined ? "New group" : "Groups"}
      breadcrumb={editing ? [{ label: "Groups", href: "/segments" }] : [{ label: "Customers", href: "/customers" }]}
    >
      {!result.ok ? (
        <div role="alert" className="banner banner-err">
          Could not load groups. {result.error}
        </div>
      ) : params.id !== undefined && !selected ? (
        <p role="alert">This group is unavailable.</p>
      ) : (
        <SegmentsWorkspace key={editing ? "editor" : "list"} template={params.new}
          segments={result.data.segments}
          initialSelectedId={params.id ?? null}
          shopCurrency={session.principal.currency ?? "USD"}
        />
      )}
    </Page>
  );
}
