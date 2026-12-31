"use client";

import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowDownUp, ChevronLeft, ChevronRight, Columns3, Search } from "lucide-react";
import { CONTENT_AREAS, contentStatus, relativeUpdate, type ContentArea, type ContentRecord } from "@/lib/cms.ts";
import { paginate } from "@/lib/format.ts";
import { callAdminApi } from "@/components/governed-notice.tsx";
import { NativeSelect } from "../../../components/ui/native-select.tsx";
import { FramePage } from "../../../components/frame-page.tsx";

export function ContentList({ area, records, now }: { area: ContentArea; records: ContentRecord[]; now: number }) {
  const { title, singular, resource } = CONTENT_AREAS[area];
  const base = `/content/${area}`;
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [view, setView] = useState("All");
  const [sort, setSort] = useState("Updated");
  const [page, setPage] = useState(1);
  const [showDate, setShowDate] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const query = search.trim().toLowerCase();
  const matches = records.filter(item =>
    (view === "All" || contentStatus(item, now) === view) &&
    [item.title, item.handle, item.blog?.title, ...(item.tags ?? [])].some(value => value?.toLowerCase().includes(query)));
  matches.sort((a, b) => sort === "Title" ? a.title.localeCompare(b.title) : (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const paged = paginate(matches, page, 20);

  async function changeVisibility(publish: boolean) {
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
    } finally { setBusy(false); setConfirmDelete(false); }
  }

  return <div className="cms">
    <ConfirmDialog
      open={confirmDelete}
      onOpenChange={setConfirmDelete}
      title={`Delete ${selected.length} ${selected.length === 1 ? singular : title.toLowerCase()}?`}
      description="This cannot be undone."
      confirmLabel="Delete"
      danger
      busy={busy}
      onConfirm={deleteSelected}
    />
    <FramePage title={title} /><header className="cms-header"><div className="flex items-center gap-2">
      {area === "blog-posts" && <Link className="cms-button" href="/content/blogs">Manage blogs</Link>}
      <Link className="cms-primary" href={base + "/new"}>Add {singular}</Link>
    </div></header>
    {message && <p role="status" className="banner banner-info mb-3">{message}</p>}
    <section className="cms-card overflow-visible">
      <div className="cms-tools">
        {selected.length > 0 ? <>
          <span className="font-medium">{selected.length} selected</span>
          <button disabled={busy} onClick={() => changeVisibility(true)}>Publish</button>
          <button disabled={busy} onClick={() => changeVisibility(false)}>Unpublish</button>
          <button disabled={busy} data-archway-action={deleteAction} onClick={() => setConfirmDelete(true)}>Delete</button>
          <button disabled={busy} onClick={() => setSelected([])}>Clear</button>
        </> : <>
          <NativeSelect aria-label="Visibility view" value={view} onChange={e => { setView(e.target.value); setPage(1); }}>
            {["All", "Published", "Draft", "Scheduled"].map(v => <option key={v}>{v}</option>)}
          </NativeSelect>
          <label className="cms-search"><Search size={16} /><input type="search" aria-label={`Search ${title.toLowerCase()}`} placeholder={`Search ${title.toLowerCase()}`} value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} /></label>
          <button aria-label="Show updated column" title="Show updated column" aria-pressed={showDate} onClick={() => setShowDate(!showDate)}><Columns3 size={16} /></button>
          <button aria-label={`Sorted by ${sort}. Change sort`} title={`Sorted by ${sort}`} onClick={() => { setSort(sort === "Updated" ? "Title" : "Updated"); setPage(1); }}><ArrowDownUp size={16} /></button>
        </>}
      </div>
      {view !== "All" && <button className="mx-3 my-2 text-xs" onClick={() => setView("All")}>{view} ×</button>}
      {paged.total === 0 ? <div className="p-9 text-center"><h2 className="font-semibold">{query || view !== "All" ? "No matching results" : `No ${title.toLowerCase()} yet`}</h2>
        {!records.length && <Link className="cms-button mt-3" href={base + "/new"}>Add {singular}</Link>}</div> :
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]"><table className="cms-table"><thead><tr>
        <th><input type="checkbox" aria-label="Select all on this page" checked={paged.items.every(item => selected.includes(item.id))} disabled={busy}
          onChange={e => setSelected(e.target.checked ? [...new Set([...selected, ...paged.items.map(item => item.id)])] : selected.filter(id => !paged.items.some(item => item.id === id)))} /></th>
        <th><button onClick={() => setSort("Title")}>Title</button></th><th>Visibility</th>
        {area === "blog-posts" && <th>Blog</th>}{showDate && <th><button onClick={() => setSort("Updated")}>Updated</button></th>}
      </tr></thead><tbody>{paged.items.map(row => {
        const status = contentStatus(row, now);
        return <tr key={row.id}><td><input type="checkbox" aria-label={`Select ${row.title}`} checked={selected.includes(row.id)} disabled={busy}
          onChange={e => setSelected(e.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id))} /></td>
          <td><Link className="font-medium hover:underline" href={`${base}/${row.id}`}>{row.title}</Link></td>
          <td className="whitespace-nowrap"><span className={`cms-status cms-status-${status.toLowerCase()}`}>{status}</span></td>
          {area === "blog-posts" && <td>{row.blog?.title}</td>}{showDate && <td className="whitespace-nowrap">{relativeUpdate(row.updatedAt, now)}</td>}
        </tr>;
      })}</tbody></table></div>}
      {paged.total > 0 && <nav aria-label="Pagination" className="flex items-center justify-center gap-2 border-t border-line p-2">
        <button className="cms-button" aria-label="Previous page" disabled={!paged.hasPrev} onClick={() => setPage(paged.page - 1)}><ChevronLeft size={16}/></button>
        <span className="text-xs text-muted">{paged.page} / {paged.totalPages}</span>
        <button className="cms-button" aria-label="Next page" disabled={!paged.hasNext} onClick={() => setPage(paged.page + 1)}><ChevronRight size={16}/></button>
      </nav>}
    </section>
  </div>;
}
