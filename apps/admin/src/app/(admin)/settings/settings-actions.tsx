"use client";

import { ArrowDown, ArrowUp, MoreHorizontal } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BUTTON_SECONDARY } from "../../../components/page.tsx";
import { SaveBar } from "../../../components/save-bar.tsx";
import { RadioGroup, SaveNotice, saveSettingsWithAnswer, useSettingsForm } from "../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../components/settings-patterns.tsx";
import { NoticeBanner, SectionCard } from "../../../components/settings-screen.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Switch } from "../../../components/ui/switch.tsx";
import { useSettingsWrite } from "../../../components/use-settings-write.ts";
import { INPUT } from "../../../components/form-styles.ts";
import type { SettingsRetry } from "../../../lib/settings-write.ts";

type TaxMode = "none" | "stripe_tax";

/**
 * Manage opens the tax service dialog. Selecting a service saves it immediately.
 * `status` says in words where the service stands; the page works it out from the tax mode and what Stripe reports.
 */
export function TaxServiceRow({ mode, status, detail }: { mode: TaxMode; status: string; detail?: string | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <SummaryList>
        <SummaryRow label="Stripe Tax" value={<>Automatically calculates tax at checkout{detail ? <><br />{detail}</> : null}</>} aside={status} onClick={() => setOpen(true)} />
      </SummaryList>
      {open && <TaxServiceDialog mode={mode} close={() => setOpen(false)} />}
    </>
  );
}

function TaxServiceDialog({ mode, close }: { mode: TaxMode; close: () => void }) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice } = useSettingsWrite(retry);
  const [choice, setChoice] = useState<TaxMode>(mode);
  const pending = notice?.kind === "pending";
  return (
    <Dialog open onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>Tax service</DialogTitle></DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (!busy) void run("/tax", { method: "PUT", body: { mode: choice } }).then((r) => { if (r.kind === "ok") close(); }); }}>
          <div className="space-y-3 p-4">
            {notice && <NoticeBanner notice={notice} />}
            {!pending && (
              <RadioGroup<TaxMode> name="tax-service" legend="Calculate tax at checkout with" value={choice} onChange={setChoice} options={[
                { value: "none", label: "None", help: "No automatic tax is added at checkout." },
                { value: "stripe_tax", label: "Stripe Tax", help: "Tax is calculated at checkout from your Stripe Tax settings and registrations." },
              ]} />
            )}
          </div>
          <DialogFooter>
            {pending ? <Button type="button" onClick={close}>Done</Button> : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
                <Button type="submit" data-archway-action="cm.tax.set_mode" disabled={busy || choice === mode}>{busy ? "Saving…" : "Save"}</Button>
              </>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type FilterRow = { key: string; label: string; enabled: boolean };
type FilterValues = { filters: FilterRow[] };

/** What a filter lists, from its key. The key itself is never shown. */
export function filterSource(key: string): string {
  if (key === "availability") return "Whether products are in stock";
  if (key === "price") return "Product price range";
  if (key === "product_type") return "Product type";
  if (key === "vendor") return "Product vendor";
  if (key === "tag") return "Product tags";
  if (key === "category") return "Product category";
  if (key.startsWith("option:")) return `Product option: ${key.slice("option:".length)}`;
  if (key.startsWith("variant_metafield:")) return "Variant metafield";
  if (key.startsWith("metafield:")) return "Product metafield";
  return "Product filter";
}

/**
 * PUT /filters/settings replaces the whole list: the array order is the display order. A cleared label goes back to the default.
 * The write carries `expectedDigest`, the digest of the list this page last saw. The engine compares it inside the write, so a list that someone else
 * changed since (or that was changed while this request waited for approval) is refused with a 409 and the page shows the conflict notice.
 */
function filtersBody(current: FilterValues, digest: string | undefined) {
  return { filters: current.filters.map((f) => ({ key: f.key, label: f.label.trim() || null, enabled: f.enabled })), ...(digest ? { expectedDigest: digest } : {}) };
}

/** The digest in an engine answer to a write, or undefined. */
const digestOf = (data: unknown): string | undefined => {
  const digest = (data as { digest?: unknown } | null | undefined)?.digest;
  return typeof digest === "string" ? digest : undefined;
};

/**
 * What the filter screens share: whether the list has edits that are not saved ("Add default filters" sits in the page header, outside the list, and
 * reads this), and the digest of the list this tab last saw. The digest starts as the server's, follows it when the page is refreshed, and moves on
 * with every write of this tab at once, so a second write made before the refresh lands is not a false conflict.
 */
const FilterEdits = createContext<{ dirty: boolean; setDirty: (dirty: boolean) => void; digest: string | undefined; setDigest: (digest: string) => void }>({
  dirty: false, setDirty: () => {}, digest: undefined, setDigest: () => {},
});

export function FilterEditsProvider({ digest: serverDigest, children }: { digest?: string | undefined; children: ReactNode }) {
  const [dirty, setDirty] = useState(false);
  const [digest, setDigest] = useState(serverDigest);
  const [seen, setSeen] = useState(serverDigest);
  if (serverDigest !== seen) { setSeen(serverDigest); setDigest(serverDigest); }
  const value = useMemo(() => ({ dirty, setDirty, digest, setDigest: (next: string) => setDigest(next) }), [dirty, digest]);
  return <FilterEdits.Provider value={value}>{children}</FilterEdits.Provider>;
}

/** The filter list: label, what it lists, an Enabled switch and move up and down. The page's save bar saves the order, the labels and the switches. */
export function FilterList({ filters }: { filters: FilterRow[] }) {
  const { setDirty, digest, setDigest } = useContext(FilterEdits);
  const form = useSettingsForm<FilterValues>({ filters }, async (current) => {
    const { outcome, answer } = await saveSettingsWithAnswer("/filters/settings", "PUT", filtersBody(current, digest));
    if (outcome.kind === "saved") { const next = digestOf(answer); if (next) setDigest(next); }
    return outcome;
  });
  useEffect(() => {
    setDirty(form.dirty);
    return () => setDirty(false);
  }, [form.dirty, setDirty]);
  const list = form.values.filters;
  const update = (next: FilterRow[]) => form.set("filters", next);
  const move = (from: number, to: number) => {
    const next = [...list];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item!);
    update(next);
  };
  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.filter.configure" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <SectionCard id="filters" title="Collection and search filters" description="Choose which filters shoppers see on collection and search pages, and in what order.">
      <ul className="divide-y divide-line overflow-hidden rounded-[var(--radius-md)] border border-line">
        {list.map((f, i) => (
          <li key={f.key} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            <div className="min-w-0 basis-full space-y-1 sm:flex-1 sm:basis-48">
              <input aria-label={`Label for ${filterSource(f.key)}`} className={INPUT} value={f.label} maxLength={100}
                onChange={(e) => update(list.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
              <p className="text-xs text-muted">{filterSource(f.key)}</p>
            </div>
            <label className="flex items-center gap-2 text-xs text-muted">
              <Switch checked={f.enabled} aria-label={`${f.label} enabled`} onCheckedChange={(on) => update(list.map((x, j) => (j === i ? { ...x, enabled: on } : x)))} />
              Enabled
            </label>
            <div className="flex items-center">
              <button type="button" aria-label={`Move ${f.label} up`} disabled={i === 0} onClick={() => move(i, i - 1)} className="inline-flex size-9 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-40"><ArrowUp className="size-4" aria-hidden /></button>
              <button type="button" aria-label={`Move ${f.label} down`} disabled={i === list.length - 1} onClick={() => move(i, i + 1)} className="inline-flex size-9 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-40"><ArrowDown className="size-4" aria-hidden /></button>
            </div>
          </li>
        ))}
      </ul>
      </SectionCard>
    </div>
  );
}

/** "Add default filters": adds availability, price, type, vendor, tag and the most used options that are not set yet. */
export function AddDefaultFilters({ primary }: { primary?: boolean }) {
  const retry = useRef<SettingsRetry["current"]>(null);
  const { run, busy, notice } = useSettingsWrite(retry);
  // Adding the defaults refreshes the page, and the list starts again from what is saved. Unsaved edits in it would be lost, so it waits for them.
  const { dirty, digest, setDigest } = useContext(FilterEdits);
  const add = () => void run<{ digest?: string }>("/filters/defaults", { method: "POST", ...(digest ? { body: { expectedDigest: digest } } : {}) }).then((result) => {
    if (result.kind === "ok") { const next = digestOf(result.data); if (next) setDigest(next); }
  });
  return (
    <div className="space-y-2">
      {notice && <NoticeBanner notice={notice} />}
      {primary ? (
        <Button type="button" data-archway-action="cm.filter.configure" disabled={busy} onClick={add}>{busy ? "Adding…" : "Add default filters"}</Button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={BUTTON_SECONDARY} disabled={busy}>More actions <MoreHorizontal className="size-3.5" aria-hidden /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={add} disabled={dirty} data-archway-action="cm.filter.configure">Add default filters</DropdownMenuItem>
            {dirty && <p className="px-2.5 pb-1.5 text-xs text-muted">Save or discard your changes first.</p>}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
