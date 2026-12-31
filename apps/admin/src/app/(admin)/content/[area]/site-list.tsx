import Link from "next/link";
import { FileText } from "lucide-react";
import { Page } from "../../../../components/page.tsx";
import { IndexTable, type EmptyIcon, type IndexColumn, type IndexRow } from "../../../../components/index-table.tsx";

import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { MenuRecord, RedirectRecord } from "../../../../lib/engine-types.ts";
import { relativeDate } from "../../../../lib/relative.ts";
import { pageHrefs } from "../../../../lib/index-query.ts";
import { flat } from "../../../../lib/list-page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { matchesNeedle, slicePage } from "../../../../lib/reads.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../../lib/views.ts";
import { ContentWriteForms, DeleteRedirectButton } from "../content-actions.tsx";

/** These tabs share /content/[area] with the CMS lists in src/lib/cms.ts. */
export const SITE_TABS = ["menus", "files", "redirects"] as const;
export type SiteTab = (typeof SITE_TABS)[number];
type Tab = SiteTab;
export const isSiteTab = (value: string): value is SiteTab => (SITE_TABS as readonly string[]).includes(value);

const TITLES: Record<Tab, string> = { menus: "Menus", files: "Files", redirects: "Redirects" };
const SEARCH: Record<Tab, string> = { menus: "Search title or handle", files: "Search alt text, URL or file type", redirects: "Search path or target" };
const NEW_TITLE: Record<Tab, string> = { menus: "New menu", files: "", redirects: "New URL redirect" };
const ICON: Record<Tab, EmptyIcon> = { menus: "menus", files: "pages", redirects: "redirects" };

export async function SiteList({ tab, searchParams }: { tab: SiteTab; searchParams: Record<string, string | string[] | undefined> }) {
  const session = await requireServerSession();
  const params = flat(searchParams);
  const q = (params.q ?? "").trim();
  const path = `/content/${tab}`;
  const [views, timeZone] = await Promise.all([savedViewsFor(session, `content-${tab}`), getShopTimezone(session)]);

  let columns: IndexColumn[] = [];
  let rows: IndexRow[] = [];
  const filters: Parameters<typeof IndexTable>[0]["filters"] = [];
  let nextCursor: string | null = null;
  let error: string | undefined;
  let bulk: Parameters<typeof IndexTable>[0]["bulkActions"] = [];

  if (tab === "menus") {
    const res = await engineOrgFetch<{ menus: MenuRecord[] }>(session, "/menus");
    error = res.ok ? undefined : res.error;
    const items = (res.ok ? res.data.menus : []).filter((m) => !q || matchesNeedle(q, m.title, m.handle));
    const paged = slicePage(items, params, 15);
    nextCursor = paged.nextCursor;
    columns = [{ key: "title", label: "Menu" }, { key: "links", label: "Items" }, { key: "items", label: "Item count", align: "right", defaultHidden: true }];
    rows = paged.items.map((m) => ({
      id: m.id,
      label: m.title,
      version: m.version,
      cells: {
        title: <><Link className="font-medium hover:underline" href={`/content/menus/${m.id}`}>{m.title}</Link>
          <span className="block text-xs text-muted">{m.handle}</span></>,
        links: <span className="line-clamp-2">{m.items?.map(item => item.title).join(", ") || (m.itemCount == null ? "—" : `${m.itemCount} items`)}</span>,
        items: <span className="tabular-nums text-xs text-muted">{m.itemCount}</span>,
      },
    }));
  } else if (tab === "redirects") {
    const res = await engineOrgFetch<{ redirects: RedirectRecord[] }>(session, "/redirects");
    error = res.ok ? undefined : res.error;
    const items = (res.ok ? res.data.redirects : []).filter((r) => !q || matchesNeedle(q, r.path, r.target));
    const paged = slicePage(items, params, 15);
    nextCursor = paged.nextCursor;
    columns = [{ key: "path", label: "Redirect from" }, { key: "target", label: "To" }, { key: "action", label: "", align: "right" }];
    rows = paged.items.map((r) => ({
      id: r.id,
      label: `redirect ${r.path}`,
      version: r.version,
      cells: {
        path: <span className="font-mono text-xs">{r.path}</span>,
        target: <span className="font-mono text-xs text-muted">{r.target}</span>,
        action: <DeleteRedirectButton id={r.id} version={r.version} path={r.path} target={r.target} />,
      },
    }));
    bulk = [{ label: "Delete redirects", action: "cm.redirect.delete", method: "DELETE", path: "/redirects/{id}?expectedVersion={version}", tone: "danger", confirm: "Delete {n} redirect(s)?" }];
  } else if (tab === "files") {
    const res = await engineOrgFetch<{ files: { id: string; kind: string; url: string; alt: string | null; mimeType: string | null; sizeBytes: number | null; createdAt: string }[] }>(session, "/files");
    error = res.ok ? undefined : res.error;
    const items = (res.ok ? res.data.files : []).filter((f) => !q || matchesNeedle(q, f.alt, f.url, f.mimeType));
    const paged = slicePage(items, params, 15);
    nextCursor = paged.nextCursor;
    columns = [
      { key: "file", label: "File" },
      { key: "alt", label: "Alt text" },
      { key: "mime", label: "Type" },
      { key: "size", label: "Size", align: "right" },
      { key: "created", label: "Date added" },
    ];
    rows = paged.items.map((f) => {
      const name = f.url.split("/").pop() ?? f.url;
      const previewSrc = f.url.includes("/media/") ? `/api/media/${f.url.split("/media/")[1]}` : f.url;
      return {
        id: f.id,
        label: f.alt || name,
        cells: {
          file: (
            <span className="flex items-center gap-2.5">
              {f.kind === "image" ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previewSrc} alt={f.alt ?? ""} className="size-8 rounded-[var(--radius-sm)] border border-line object-cover" />
              ) : (
                <span className="flex size-8 items-center justify-center rounded-[var(--radius-sm)] border border-line text-muted">
                  <FileText className="size-4" aria-hidden />
                </span>
              )}
              <span className="font-mono text-xs text-fg">{name}</span>
            </span>
          ),
          alt: f.alt || <span className="text-muted">No alt text</span>,
          mime: <span className="font-mono text-xs text-muted">{f.mimeType ?? "image"}</span>,
          size: <span className="tabular-nums text-xs text-muted">{f.sizeBytes ? `${(f.sizeBytes / 1024).toFixed(1)} KB` : "Unknown"}</span>,
          created: relativeDate(f.createdAt, new Date(), timeZone),
        },
      };
    });
    bulk = [{ label: "Delete files", action: "cm.file.delete", method: "DELETE", path: "/files/{id}", tone: "danger", confirm: "Delete {n} file(s)?" }];
  }

  const { prevHref, nextHref } = pageHrefs(path, params, nextCursor);

  return (
    <Page title={TITLES[tab]} primary={NEW_TITLE[tab] ? <ContentWriteForms tab={tab as "menus" | "redirects"} /> : null}
      secondary={tab === "menus" ? [<Link key="redirects" className="cms-button text-[13px]!" href="/content/redirects">Manage redirects</Link>] : []}>
      <IndexTable
        resource={`content-${tab}`}
        staffId={session.principal.id}
        columns={columns}
        rows={rows}
        filters={filters}
        params={params}
        views={views}
        bulkActions={bulk}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: ICON[tab], text: `No ${TITLES[tab].toLowerCase()} yet.` }}
        searchPlaceholder={SEARCH[tab]}
        error={error}
      />
    </Page>
  );
}
