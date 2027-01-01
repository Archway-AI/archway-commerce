import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { IndexTable, type IndexRow } from "@/components/index-table.tsx";
import { Page } from "@/components/page.tsx";
import { Card } from "@/components/ui.tsx";
import { engineOrgFetch } from "@/lib/engine.ts";
import type { RedirectRecord } from "@/lib/engine-types.ts";
import { pageHrefs, type RawParams } from "@/lib/index-query.ts";
import { flat } from "@/lib/list-page.tsx";
import { requireServerSession } from "@/lib/principal.ts";
import { savedViewsFor } from "@/lib/views.ts";
import { ContentWriteForms, DeleteRedirectButton } from "../content-actions.tsx";
import { EditRedirect } from "./edit-redirect.tsx";
import { RedirectCsv } from "./redirect-csv.tsx";

export const metadata: Metadata = { title: "URL redirects" };
export const dynamic = "force-dynamic";

type RedirectListResult = {
  redirects: (RedirectRecord & { createdAt: string; warning: string | null })[];
  nextCursor: string | null;
};

export default async function RedirectsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const filters = {
    q: (params.q ?? "").trim(),
    createdFrom: params.createdFrom ?? "",
    createdTo: params.createdTo ?? "",
  };
  const query = new URLSearchParams({ limit: "25" });
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
  if (params.cursor) query.set("after", params.cursor);

  const [response, views] = await Promise.all([
    engineOrgFetch<RedirectListResult>(session, `/redirects?${query}`),
    savedViewsFor(session, "content-redirects"),
  ]);
  const rows: IndexRow[] = (response.ok ? response.data.redirects : []).map((redirect) => ({
    id: redirect.id,
    version: redirect.version,
    label: `redirect ${redirect.path}`,
    cells: {
      path: <>
        <span className="break-all font-mono text-[13px]">{redirect.path}</span>
        {redirect.warning && <p className="my-1 text-[13px] text-warning">{redirect.warning}</p>}
      </>,
      target: <span className="break-all font-mono text-[13px] text-muted">{redirect.target}</span>,
      created: <time dateTime={redirect.createdAt} className="whitespace-nowrap tabular-nums">{redirect.createdAt.slice(0, 10)}</time>,
      action: <div className="flex items-start justify-end gap-1.5">
        <EditRedirect redirect={redirect} />
        <DeleteRedirectButton id={redirect.id} version={redirect.version} path={redirect.path} />
      </div>,
    },
  }));
  const paging = pageHrefs("/content/redirects", params, response.ok ? response.data.nextCursor : null);
  if (response.ok && rows.length === 0 && paging.prevHref) redirect(paging.prevHref);

  return (
    <Page title="URL redirects" breadcrumb={[{ label: "Menus", href: "/content/menus" }]} primary={<RedirectCsv filters={filters} />}>
      <Card title="New URL redirect" className="mb-4">
        <ContentWriteForms tab="redirects" />
      </Card>
      <IndexTable
        key={query.toString()}
        resource="content-redirects"
        staffId={session.principal.id}
        columns={[
          { key: "path", label: "Redirect from" },
          { key: "target", label: "Redirect to" },
          { key: "created", label: "Date created (UTC)" },
          { key: "action", label: "Actions", align: "right" },
        ]}
        rows={rows}
        filters={[
          { key: "createdFrom", type: "date", label: "Created on or after (UTC)" },
          { key: "createdTo", type: "date", label: "Created on or before (UTC)" },
        ]}
        params={params}
        views={views}
        bulkActions={[{
          label: "Delete redirects", action: "cm.redirect.delete", method: "DELETE", path: "/redirects/{id}?expectedVersion={version}",
          tone: "danger", confirm: "Delete the selected redirects ({n})? You cannot undo this.",
        }]}
        {...paging}
        empty={{ icon: "redirects", text: "No URL redirects yet." }}
        searchPlaceholder="Search path or target"
        error={response.ok ? undefined : response.error}
      />
    </Page>
  );
}
