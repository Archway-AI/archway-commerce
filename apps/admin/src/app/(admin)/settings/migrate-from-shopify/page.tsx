import type { Metadata } from "next";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { ImportForm } from "./import-form.tsx";
import type { ImportJob } from "./import-form.tsx";

export const metadata: Metadata = { title: "Import from Shopify" };

// Keep the import URL stable and link back to Archway Commerce > Data.
const DATA = { href: "/settings/archway/data", label: "Data" };
export const dynamic = "force-dynamic";

export default async function MigrateFromShopify({
  searchParams,
}: {
  searchParams: Promise<{ focus?: string }>;
}) {
  const [session, params] = await Promise.all([requireServerSession(), searchParams]);
  const frame = (children: React.ReactNode) => <SettingsFrame title="Import from Shopify" subtitle="Import Shopify data into your store." back={DATA}>{children}</SettingsFrame>;
  if (session.principal.role === "agent") {
    return frame(<div role="alert" className="banner banner-warn">Only shop staff can run or view an import.</div>);
  }

  const result = await engineOrgFetch<{ jobs: ImportJob[] }>(session, "/import-jobs");
  const focus = params.focus === "products" || params.focus === "customers" ? params.focus : undefined;
  return frame(
    <>
      {!result.ok && <div role="alert" className="banner banner-err">{result.error}</div>}
      <ImportForm initialJobs={result.ok ? result.data.jobs : []} focus={focus} />
    </>,
  );
}
