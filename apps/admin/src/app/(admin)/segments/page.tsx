import type { Metadata } from "next";
import { Users } from "lucide-react";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { CustomerListResponse } from "../../../lib/engine-types.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import {
  EMPTY_CRITERIA,
  loadSegmentCustomers,
  parseSegments,
  segmentCustomerQuery,
  SEGMENTS_PREFERENCE_KEY,
} from "../../../lib/segments.ts";
import { SegmentsWorkspace } from "./segments-workspace.tsx";

export const metadata: Metadata = { title: "Segments" };
export const dynamic = "force-dynamic";

type StoredPreference = { key: string; value: unknown; version: number };

export default async function SegmentsPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string }>;
}) {
  const session = await requireServerSession();
  const params = await searchParams;

  const [prefRes, pool] = await Promise.all([
    engineOrgFetch<StoredPreference>(session, `/preferences/${SEGMENTS_PREFERENCE_KEY}`),
    loadSegmentCustomers(
      (query) => engineOrgFetch<CustomerListResponse>(session, `/customers?${query}`),
      segmentCustomerQuery(EMPTY_CRITERIA),
    ),
  ]);

  const initialSegments = prefRes.ok ? parseSegments(prefRes.data.value) : [];
  const initialVersion = prefRes.ok ? prefRes.data.version : 0;
  const canSave = !session.principal.sharedToken;

  return (
    <Page
      title="Segments"
      icon={Users}
      breadcrumb={[{ label: "Customers", href: "/customers" }]}
    >
      {pool.error && pool.customers.length === 0 && (
        <div role="alert" className="banner banner-err mb-4">
          Could not load customers for segment evaluation. {pool.error}
        </div>
      )}

      <SegmentsWorkspace
        initialSegments={initialSegments}
        initialVersion={initialVersion}
        initialPool={pool}
        initialSelectedId={params.id ?? null}
        shopCurrency={session.principal.currency ?? "USD"}
        canSave={canSave}
      />
    </Page>
  );
}
