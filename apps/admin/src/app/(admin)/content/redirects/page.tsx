import { Disclosure } from "@archwayai/ui/ui";
import { ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { IndexTable, type IndexRow } from "@/components/index-table.tsx";
import { Page } from "@/components/page.tsx";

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
  const today = new Date();
  function createdHref(days?: number) {
    const next = new URLSearchParams(params);
    for (const key of ["createdFrom", "createdTo", "cursor", "before", "after"]) next.delete(key);
    if (days) {
      const start = new Date(today);
      start.setUTCDate(today.getUTCDate() - days + 1);
      next.set("createdFrom", start.toISOString().slice(0, 10));
      next.set("createdTo", today.toISOString().slice(0, 10));
    }
    return `/content/redirects?${next}`;
  }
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
    confirmationFacts: { From: redirect.path, To: redirect.target },
    label: `${redirect.path} → ${redirect.target}`,
    cells: {
      path: <div>
        <span className="break-all font-mono text-[13px]">{redirect.path}</span>
        {redirect.warning && <p className="my-1 text-xs text-warning">{redirect.warning}</p>}
      </div>,
      action: <Disclosure summary={<span className="font-medium text-muted">More</span>} openOnError className="text-[13px] text-muted [&>summary>svg]:order-last!">
        <div className="grid gap-1">
          <EditRedirect redirect={redirect} />
          <DeleteRedirectButton id={redirect.id} version={redirect.version} path={redirect.path} target={redirect.target} />
        </div>
      </Disclosure>,
      target: <span className="break-all font-mono text-[13px]">{redirect.target}</span>,
      created: <time dateTime={redirect.createdAt} className="whitespace-nowrap tabular-nums">{new Date(redirect.createdAt).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: new Date(redirect.createdAt).getUTCFullYear() === new Date().getUTCFullYear() ? undefined : "numeric" })}</time>,
    },
  }));
  const paging = pageHrefs("/content/redirects", params, response.ok ? response.data.nextCursor : null);
  if (response.ok && rows.length === 0 && paging.prevHref) redirect(paging.prevHref);

  return (
    <Page title="Redirects" primary={<ContentWriteForms tab="redirects" />} secondary={[<RedirectCsv key="csv" filters={filters} />]}>
      <IndexTable
        key={query.toString()}
        resource="content-redirects"
        staffId={session.principal.id}
        columns={[
          { key: "path", label: "Redirect from" },
          { key: "target", label: "To" },
          { key: "created", label: "Created", align: "right" },
          { key: "action", label: "" },
        ]}
        rows={rows}
        controls={
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="order-first inline-flex h-8 items-center gap-2 rounded-[var(--radius-sm)] border border-line-strong px-3 text-[13px]">
                <span className="text-dim">Created</span>
                <span className="font-medium">{filters.createdFrom || filters.createdTo ? "Date range" : "Any date"}</span>
                <ChevronDown className="size-3 text-muted" aria-hidden />
              </button>
            </PopoverTrigger>
            <PopoverContent className="grid gap-2 p-3 text-sm">
              <Link href={createdHref()}>Any date</Link>
              {[7, 30].map(days => <Link key={days} href={createdHref(days)}>Last {days} days (UTC)</Link>)}
            </PopoverContent>
          </Popover>
        }
        filters={[
          { key: "createdFrom", type: "date", label: "Created on or after (UTC)" },
          { key: "createdTo", type: "date", label: "Created on or before (UTC)" },
        ]}
        params={params}
        views={views}
        bulkActions={[{
          label: "Delete redirects", action: "cm.redirect.delete", method: "DELETE", path: "/redirects/{id}?expectedVersion={version}",
          tone: "danger", confirm: "Delete the selected redirects ({n})? When applied these addresses stop forwarding. You cannot undo this.",
        }]}
        {...paging}
        empty={{ icon: "redirects", text: "No URL redirects yet." }}
        searchPlaceholder="Search redirects"
        error={response.ok ? undefined : response.error}
      />
    </Page>
  );
}
