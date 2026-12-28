"use client";

import { Input as SharedInput, Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { ConfirmDialog } from "@/components/ui/dialog.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowDownUp, ChevronLeft, ChevronRight, Columns3, Search } from "lucide-react";
import { CONTENT_AREAS, contentStatus, updatedOn, type ContentArea, type ContentRecord } from "@/lib/cms.ts";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.tsx";
import { paginate } from "@/lib/format.ts";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { Badge, FilterChips } from "@archwayai/ui/ui";
import { FramePage, TitleSlot } from "../../../components/frame-page.tsx";

export function ContentList({ area, records, now }: { area: ContentArea; records: ContentRecord[]; now: number }) {
  const { title, singular, resource } = CONTENT_AREAS[area];
  const base = `/content/${area}`;
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [view, setView] = useState("All");
  const [sort, setSort] = useState("Updated");
  const [page, setPage] = useState(1);
  const [updated, setUpdated] = useState("");
  const [showDate, setShowDate] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [decision, setDecision] = useState<"Publish" | "Unpublish" | "Delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const query = search.trim().toLowerCase();
  const matches = records.filter(item =>
    updatedOn(item.updatedAt, updated) && (view === "All" || contentStatus(item, now) === view) &&
    [item.title, item.handle, item.blog?.title, ...(item.tags ?? [])].some(value => value?.toLowerCase().includes(query)));
  matches.sort((a, b) => sort === "Title" ? a.title.localeCompare(b.title) : (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const paged = paginate(matches, page, 20);

  async function changeVisibility(publish: boolean) {
    if (busy) return;
    setBusy(true);
    const failed: string[] = [];
    let pending = 0;
    try {
      for (const row of records.filter(item => selected.includes(item.id))) {
        try {
          const response = await callAdminApi(`/${resource}/${row.id}/${publish ? "publish" : "unpublish"}`, {
            method: "POST", body: { expectedVersion: row.version },
          });
          if (response.pending) pending++;
          else if (!response.ok) failed.push(row.title);
        } catch { failed.push(row.title); }
      }
      setMessage([pending ? "Needs approval from an owner." : "", failed.length ? `Could not update ${failed.join(", ")}. Reload and try again.` : "", !failed.length && !pending ? "Visibility updated." : ""].filter(Boolean).join(" "));
      setSelected([]);
      router.refresh();
    } finally { setBusy(false); }
  }

  // All content areas support bulk deletion (cm.page/article/blog.delete).
  const deleteAction = `cm.${resource === "articles" ? "article" : resource === "blogs" ? "blog" : "page"}.delete`;
  async function deleteSelected() {
    if (busy) return;
    setBusy(true);
    const failed: string[] = [];
    let pending = 0;
    try {
      for (const row of records.filter(item => selected.includes(item.id))) {
        try {
          const response = await callAdminApi(`/${resource}/${row.id}`, { method: "DELETE", body: { expectedVersion: row.version } });
          if (response.pending) pending++;
          else if (!response.ok) failed.push(row.title);
        } catch { failed.push(row.title); }
      }
      setMessage([pending ? "Needs approval from an owner." : "", failed.length ? `Could not delete ${failed.join(", ")}. Reload and try again.` : "", !failed.length && !pending ? "Deleted." : ""].filter(Boolean).join(" "));
      setSelected([]);
      router.refresh();
    } finally { setBusy(false); }
  }

  return <div className="cms">
    <FramePage title={title} /><TitleSlot><div className="flex items-center gap-2">
      {area === "blog-posts" && <Link className="cms-button text-[13px]!" href="/content/blogs">Manage blogs</Link>}
      <Link className="cms-primary text-[13px]!" href={base + "/new"}>New {area === "blog-posts" ? "post" : singular}</Link>
    </div></TitleSlot>
    {decision && <ConfirmDialog open onOpenChange={open => { if (!open) setDecision(null); }}
      title={`${decision} ${selected.length === 1 ? records.find(row => selected.includes(row.id))?.title : `${selected.length} ${title.toLowerCase()}`}?`}
      description={decision === "Publish" && selected.length === 1 ? `Publishing makes this ${singular} visible in the store.` : decision === "Delete" ? "This cannot be undone." : `When applied, the selection will ${decision === "Publish" ? "be public" : "no longer be visible"} in the store.`}
      confirmLabel={decision === "Publish" && selected.length === 1 ? `Publish ${singular}` : decision} danger={decision === "Delete"} busy={busy} onConfirm={() => {
        setDecision(null);
        if (decision === "Delete") void deleteSelected();
        else void changeVisibility(decision === "Publish");
      }} />}
    {message && <p role="status" className="banner banner-info mb-3">{message}</p>}
    <section className="min-w-0">
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        {selected.length > 0 ? <>
          <SharedCheckbox aria-label="Select all on this page" checked={paged.items.every(item => selected.includes(item.id))} disabled={busy}
          onCheckedChange={selectedValue => setSelected(selectedValue === true ? [...new Set([...selected, ...paged.items.map(item => item.id)])] : selected.filter(id => !paged.items.some(item => item.id === id)))} />
          <span className="font-medium">{selected.length} selected</span>
          <button disabled={busy} onClick={() => setDecision("Publish")}>Publish</button>
          <button disabled={busy} onClick={() => setDecision("Unpublish")}>Unpublish</button>
          <button disabled={busy} className="text-danger" data-archway-action={deleteAction} onClick={() => setDecision("Delete")}>Delete</button>
          <button disabled={busy} onClick={() => setSelected([])}>Clear</button>
        </> : <>
          <FilterChips label="Visibility view" value={view} onValueChange={v => { setView(v); setPage(1); }}
            options={["All", "Published", "Draft", "Scheduled"].map(value => ({ value, label: value }))} />
          <label className="cms-search min-w-36 max-w-60! border-line! ml-auto! text-[13px]!"><Search size={16} /><input type="search" aria-label={`Search ${title.toLowerCase()}`} placeholder={`Search ${title.toLowerCase()}`} value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} /></label>
          <Popover>
            <PopoverTrigger asChild><button className="cms-button" type="button">More</button></PopoverTrigger>
            <PopoverContent align="end">
              <label className="block text-sm">Updated on (UTC)
                <SharedInput className="cms-input mt-1" type="date" value={updated} onChange={e => { setUpdated(e.target.value); setPage(1); }} />
              </label>
          <button className="mt-3 flex items-center gap-2 text-sm" aria-label="Show updated column" title="Show updated column" aria-pressed={showDate} onClick={() => setShowDate(!showDate)}><Columns3 size={16} /> {showDate ? "Hide" : "Show"} Updated</button>
          <button className="mt-3 flex items-center gap-2 text-sm" aria-label={`Sorted by ${sort}. Change sort`} title={`Sorted by ${sort}`} onClick={() => { setSort(sort === "Updated" ? "Title" : "Updated"); setPage(1); }}><ArrowDownUp size={16} /> Sort by {sort === "Updated" ? "title" : "updated date"}</button>
            </PopoverContent>
          </Popover>
        </>}
      </div>
      {updated && <button className="mb-2 text-xs" onClick={() => { setUpdated(""); setPage(1); }}>Updated {updated} UTC ×</button>}
      {view !== "All" && <button className="mx-3 my-2 text-xs" onClick={() => setView("All")}>{view} ×</button>}
      {paged.total === 0 ? <div className="p-9 text-center"><h2 className="font-semibold">{query || updated || view !== "All" ? "No matching results" : `No ${title.toLowerCase()} yet`}</h2>
        {!records.length && <Link className="cms-button mt-3" href={base + "/new"}>New {area === "blog-posts" ? "post" : singular}</Link>}</div> :
      <div className="cms-card relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]"><table className={`cms-table ${area === "blog-posts" ? "max-sm:[&_td]:px-1! max-sm:[&_th]:px-1!" : ""} [&_th]:font-normal! [&_th]:border-t-0! [&_td]:py-2.5!`}><thead><tr>
        <th aria-label="Selection" />
        <th><button onClick={() => setSort("Title")}>Title</button></th>
        {area === "blog-posts" && <th>Blog</th>}<th>Visibility</th>{showDate && <th className="text-right"><button title="Updated (UTC)" onClick={() => setSort("Updated")}>Updated</button></th>}
      </tr></thead><tbody>{paged.items.map(row => {
        const status = contentStatus(row, now);
        return <tr key={row.id}><td><SharedCheckbox aria-label={`Select ${row.title}`} checked={selected.includes(row.id)} disabled={busy}
          onCheckedChange={selectedValue => setSelected(selectedValue === true ? [...selected, row.id] : selected.filter(id => id !== row.id))} /></td>
          <td className={area === "blog-posts" ? "w-[46%] max-sm:w-auto max-sm:[overflow-wrap:anywhere]" : "w-[62%]"}><Link className="hover:underline" href={`${base}/${row.id}`}>{row.title}</Link>
            <div className="text-[13px] text-muted">{area === "blog-posts" ? row.author?.name : area === "blogs" ? row.handle : "/pages/" + row.handle}</div></td>
          {area === "blog-posts" && <td>{row.blog?.title}</td>}
          <td className="whitespace-nowrap"><Badge className="text-[13px] font-normal text-muted" tone={status === "Published" ? "ok" : status === "Scheduled" ? "warn" : "idle"}>{status}</Badge></td>
          {showDate && <td className="whitespace-nowrap text-right">{row.updatedAt ? new Date(row.updatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: new Date(row.updatedAt).getUTCFullYear() === new Date(now).getUTCFullYear() ? undefined : "numeric", timeZone: "UTC" }) : "—"}</td>}
        </tr>;
      })}</tbody></table>
        <p className="border-t border-line px-4 py-3 text-[13px] text-muted">{paged.items.length} of {paged.total} {area === "blog-posts" ? "posts" : title.toLowerCase()}</p>
      </div>}
      {paged.totalPages > 1 && <nav aria-label="Pagination" className="flex items-center justify-center gap-2 border-t border-line p-2">
        <button className="cms-button" aria-label="Previous page" disabled={!paged.hasPrev} onClick={() => setPage(paged.page - 1)}><ChevronLeft size={16}/></button>
        <span className="text-xs text-muted">{paged.page} / {paged.totalPages}</span>
        <button className="cms-button" aria-label="Next page" disabled={!paged.hasNext} onClick={() => setPage(paged.page + 1)}><ChevronRight size={16}/></button>
      </nav>}
    </section>
  </div>;
}
