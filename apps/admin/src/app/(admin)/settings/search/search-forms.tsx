"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { BUTTON_PRIMARY as primaryButton, BUTTON_SECONDARY as secondaryButton } from "../../../../components/page.tsx";
import { Field, dangerButton, inputClass } from "../../../../components/fulfillment-ui.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@archwayai/ui/ui";
import { LeaveGuard, requestLeave } from "../../../../components/save-bar.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { EmptyState, StatusBadge } from "../../../../components/ui.tsx";
import { invRead } from "../../../../lib/inv/client.ts";
import type { PickerProduct } from "../../../../lib/inv/catalog.ts";
import {
  MAX_PINS, boostBody, boostProblem, createSynonymBody, moveItem, parseTerms, pinNote, termsProblem, updateSynonymBody,
  type BoostRule, type PinnedProduct, type SynonymGroup,
} from "../../../../lib/search-merchandising.ts";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";

const message = (res: Awaited<ReturnType<typeof callAdminApi>>) =>
  (res.data as { userErrors?: { message: string }[] } | null)?.userErrors?.[0]?.message ?? res.error ?? "That did not work.";

/** One governed write: the feedback to show, a busy name while it runs, and a refresh of the page's data once it worked. */
function useWrite() {
  const router = useRouter();
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const sending = useRef(false);
  async function run(name: string, path: string, method: string, body: unknown, success: string, after?: () => void) {
    if (sending.current) return;
    sending.current = true;
    setFeedback(null);
    setBusy(name);
    try {
      const res = await callAdminApi(path, { method, ...(body !== undefined ? { body } : {}) }).catch(() => null);
      if (!res) setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      else if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: message(res) });
      else {
        setFeedback({ kind: "ok", message: success });
        after?.();
        router.refresh();
      }
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }
  return { feedback, setFeedback, busy, run };
}

function DeleteRule({ label, busy, remove }: { label: string; busy: boolean; remove: () => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={`mr-auto ${dangerButton}`} disabled={busy} onClick={() => setOpen(true)}>Delete</button>
    <ConfirmDialog open={open} onOpenChange={setOpen} title={`Delete ${label}?`} description="This cannot be undone." confirmLabel="Delete"
      danger busy={busy} onConfirm={() => { setOpen(false); remove(); }} />
  </>;
}

// ---- synonym groups ----------------------------------------------------------------------------

function SynonymForm({ feedback, group, onDone, run, busy, setFeedback }: { group?: SynonymGroup; onDone: () => void } & Pick<ReturnType<typeof useWrite>, "feedback" | "run" | "busy" | "setFeedback">) {
  const [name, setName] = useState(group?.name ?? "");
  const [text, setText] = useState(group?.terms.join(", ") ?? "");
  const id = group?.id ?? "new";
  const problem = termsProblem(parseTerms(text));
  const error = text && problem;
  function submit(e: FormEvent) {
    e.preventDefault();
    const terms = parseTerms(text);
    const problem = termsProblem(terms);
    if (problem) return setFeedback({ kind: "error", message: problem });
    if (group) void run(`save-${id}`, `/search/synonyms/${group.id}`, "PATCH", updateSynonymBody(name, terms), "Synonym group saved.", onDone);
    else void run("create", "/search/synonyms", "POST", createSynonymBody(name, terms), "Synonym group added.", () => { setName(""); setText(""); onDone(); });
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) requestLeave(onDone); }}>
      <DialogContent className="max-w-[480px]">
        <DialogTitle>{group ? "Edit synonym group" : "Add synonym group"}</DialogTitle>
        <p className="my-3 text-sm text-muted">Terms are trimmed and matched without case.</p>
        <form id={`syn-form-${id}`} onSubmit={submit} className="space-y-3 [&_label]:mb-1.5 [&_label]:text-[13px]" aria-label={group ? `Edit ${group.name}` : "Add a synonym group"}>
          <LeaveGuard dirty={name !== (group?.name ?? "") || text !== (group?.terms.join(", ") ?? "")} />
          <Field id={`syn-terms-${id}`} label="Search terms">
            <input id={`syn-terms-${id}`} className={`${inputClass} aria-invalid:border-danger aria-invalid:focus:outline-offset-0 aria-invalid:focus:outline-1 aria-invalid:focus:outline-danger`}
              aria-invalid={!!error} aria-describedby={`syn-note-${id}`} value={text} onChange={e => setText(e.target.value)}
              onPaste={e => {
                const pasted = e.clipboardData.getData("text");
                if (!/[\r\n]/.test(pasted)) return;
                e.preventDefault();
                const { selectionStart, selectionEnd } = e.currentTarget;
                setText(text.slice(0, selectionStart ?? 0) + pasted.replace(/[\r\n]+/g, ", ") + text.slice(selectionEnd ?? text.length));
              }} placeholder="sneakers, trainers, running shoes" />
            <p id={`syn-note-${id}`} className={`mt-1 text-[13px] ${error ? "text-danger" : "text-muted"}`} aria-live="polite">{error || "Enter 2 to 20 terms, separated by commas."}</p>
          </Field>
          {(group || !problem || name) && <Field id={`syn-name-${id}`} label="Name" hint="optional">
            <input id={`syn-name-${id}`} className={inputClass} value={name} maxLength={120} onChange={e => setName(e.target.value)} placeholder="Footwear" />
          </Field>}
          <GovernedFeedback feedback={feedback} />
        </form>
        <DialogFooter>
          {group && <DeleteRule label={group.name} busy={busy !== null} remove={() => void run(`delete-${id}`, `/search/synonyms/${id}`, "DELETE", undefined, "Synonym group deleted.", onDone)} />}
          <button type="button" className={secondaryButton} disabled={busy !== null} onClick={onDone}>Cancel</button>
          <button type="submit" form={`syn-form-${id}`} className={problem ? secondaryButton : primaryButton} disabled={!!problem || busy !== null}>{busy === (group ? `save-${id}` : "create") ? "Saving…" : "Save"}</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SynonymSection({ groups, limit }: { groups: SynonymGroup[]; limit: number }) {
  const { feedback, setFeedback, busy, run } = useWrite();
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <SectionCard id="synonyms" title="Synonym groups"
      actions={groups.length < limit && editing === null && <button type="button" className={secondaryButton}
        disabled={busy !== null} onClick={() => { setFeedback(null); setEditing("new"); }}>Add group</button>}
    >
      <div className="settings-rows [&>form]:p-4 [&>p]:p-4 [&>div]:p-4" data-testid="synonym-groups">
        {editing === null && <GovernedFeedback feedback={feedback} />}
        {editing === "new" && <SynonymForm feedback={feedback} onDone={() => setEditing(null)} run={run} busy={busy} setFeedback={setFeedback} />}
        {groups.length === 0 ? <EmptyState title="No synonym groups" description="Add a group to make different words find the same products." /> : (
          <ul className="divide-y divide-line">
            <li aria-hidden className="hidden grid-cols-[11rem_1fr_9rem] px-4 py-2 text-xs text-dim sm:grid"><span>Group</span><span>Words that find each other</span></li>
            {groups.map((g) => (
              <li key={g.id} className="space-y-2 px-4 py-2">
                {editing === g.id ? (
                  <SynonymForm feedback={feedback} group={g} onDone={() => setEditing(null)} run={run} busy={busy} setFeedback={setFeedback} />
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1 break-words sm:grid sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-center sm:space-y-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">{g.name} {!g.enabled && <StatusBadge label="Off" tone="neutral" />}</p>
                      <ul className="flex flex-wrap gap-1" aria-label={`Terms of ${g.name}`}>
                        {g.terms.map((t) => <li key={t} className="text-sm after:content-[','] last:after:content-none">{t}</li>)}
                      </ul>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <button type="button" className={secondaryButton} disabled={busy !== null || editing !== null} onClick={() => { setFeedback(null); setEditing(g.id); }}>Edit</button>
                      <button type="button" disabled={busy !== null || editing !== null} className="text-[13px] font-medium text-muted" onClick={() => void run(`toggle-${g.id}`, `/search/synonyms/${g.id}`, "PATCH", { enabled: !g.enabled }, g.enabled ? "Synonym group turned off." : "Synonym group turned on.")}>{g.enabled ? "Turn off" : "Turn on"}</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {groups.length >= limit ? <p className="text-xs text-muted">A store can have {limit} synonym groups. Delete one to add another.</p> : null}
      </div>
    </SectionCard>
  );
}

// ---- product boosts ----------------------------------------------------------------------------

type Pin = PinnedProduct;
const fromPicker = (p: PickerProduct): Pin => ({ id: p.id, title: p.title, handle: p.handle, status: p.status });

function PinList({ pins, onChange, disabled }: { pins: Pin[]; onChange: (next: Pin[]) => void; disabled: boolean }) {
  if (pins.length === 0) return <p className="text-xs text-muted">No products pinned yet.</p>;
  return (
    <ol className="space-y-1" aria-label="Pinned products, in order">
      {pins.map((p, i) => (
        <li key={p.id} className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-line px-2 py-1 text-sm">
          <span className="w-5 text-right tabular-nums text-muted">{i + 1}</span>
          <span className="min-w-0 flex-1 truncate text-fg">{p.title ?? "Deleted product"}</span>
          {pinNote(p) ? <StatusBadge label={pinNote(p)!} tone="warning" /> : null}
          <button type="button" className={secondaryButton} disabled={disabled || i === 0} aria-label={`Move ${p.title ?? "product"} up`} onClick={() => onChange(moveItem(pins, i, i - 1))}>↑</button>
          <button type="button" className={secondaryButton} disabled={disabled || i === pins.length - 1} aria-label={`Move ${p.title ?? "product"} down`} onClick={() => onChange(moveItem(pins, i, i + 1))}>↓</button>
          <button type="button" className={dangerButton} disabled={disabled} aria-label={`Unpin ${p.title ?? "product"}`} onClick={() => onChange(pins.filter((x) => x.id !== p.id))}>Remove</button>
        </li>
      ))}
    </ol>
  );
}

function ProductSearch({ pinned, onPick, disabled }: { pinned: ReadonlySet<string>; onPick: (p: PickerProduct) => void; disabled: boolean }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PickerProduct[] | null>(null);
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(async () => {
      const res = await invRead<{ products: PickerProduct[] }>(`/catalog/product-search?q=${encodeURIComponent(q)}&limit=10`);
      if (alive) setResults(res?.products ?? []);
    }, q ? 250 : 0);
    return () => { alive = false; clearTimeout(timer); };
  }, [q]);
  return (
    <div className="space-y-2">
      <Field id="boost-product-search" label="Add a product" hint="search by title, handle or vendor">
        <input id="boost-product-search" type="search" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search products" disabled={disabled} />
      </Field>
      {results === null ? <p className="text-xs text-muted">Loading products…</p> : results.length === 0 ? <p className="text-xs text-muted">No products found.</p> : (
        <ul className="max-h-48 divide-y divide-line overflow-y-auto rounded-[var(--radius-sm)] border border-line" aria-label="Products found">
          {results.map((p) => (
            <li key={p.id} className="flex items-center gap-2 px-2 py-1 text-sm">
              <span className="min-w-0 flex-1 truncate text-fg">{p.title}</span>
              {p.status !== "active" ? <StatusBadge label={p.status} tone="neutral" /> : null}
              <button type="button" className={secondaryButton} disabled={disabled || pinned.has(p.id)} onClick={() => onPick(p)}>{pinned.has(p.id) ? "Pinned" : "Pin"}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BoostForm({ rule, onDone, run, busy, setFeedback }: { rule?: BoostRule; onDone: () => void } & Pick<ReturnType<typeof useWrite>, "run" | "busy" | "setFeedback">) {
  const [query, setQuery] = useState(rule?.query ?? "");
  const [pins, setPins] = useState<Pin[]>(rule?.products ?? []);
  function submit(e: FormEvent) {
    e.preventDefault();
    const problem = boostProblem(query, pins.map((p) => p.id));
    if (problem) return setFeedback({ kind: "error", message: problem });
    void run(rule ? `save-${rule.id}` : "create", "/search/boosts", "POST", boostBody(query, pins.map((p) => p.id), rule?.enabled ?? true),
      rule ? "Boost rule saved." : "Boost rule saved. Shoppers who search for that query now see these products first.",
      () => { if (!rule) { setQuery(""); setPins([]); } onDone(); });
  }
  return (
    <form onSubmit={submit} className="space-y-3" aria-label={rule ? `Edit boost for ${rule.query}` : "Add a boost rule"}>
      <LeaveGuard dirty={query !== (rule?.query ?? "") || JSON.stringify(pins.map(p => p.id)) !== JSON.stringify(rule?.productIds ?? [])} />
      <p className="text-xs text-muted">Only active, published products appear in storefront search. Pinning does not override a shopper’s sort order.</p>
      <Field id={`boost-query-${rule?.id ?? "new"}`} label="Search query" hint={rule ? "the query cannot be changed; delete this rule and add a new one" : "the whole query a shopper types; not case-sensitive"}>
        <input id={`boost-query-${rule?.id ?? "new"}`} className={inputClass} value={query} maxLength={128} readOnly={!!rule} onChange={(e) => setQuery(e.target.value)} placeholder="running" />
      </Field>
      <PinList pins={pins} onChange={setPins} disabled={busy !== null} />
      {pins.length < MAX_PINS ? <ProductSearch pinned={new Set(pins.map((p) => p.id))} onPick={(p) => setPins((cur) => [...cur, fromPicker(p)])} disabled={busy !== null} /> : <p className="text-xs text-muted">A rule pins at most {MAX_PINS} products.</p>}
      <div className="flex gap-2">
        {rule && <DeleteRule label={`the boost for ${rule.query}`} busy={busy !== null} remove={() => void run(`delete-${rule.id}`, `/search/boosts/${rule.id}`, "DELETE", undefined, "Boost rule deleted.", onDone)} />}
        <button type="submit" className={primaryButton} disabled={busy !== null}>{busy === (rule ? `save-${rule.id}` : "create") ? "Saving…" : rule ? "Save" : "Add boost"}</button>
        <button type="button" className={secondaryButton} disabled={busy !== null} onClick={onDone}>Discard</button>
      </div>
    </form>
  );
}

export function BoostSection({ rules, limit }: { rules: BoostRule[]; limit: number }) {
  const { feedback, setFeedback, busy, run } = useWrite();
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <SectionCard id="boosts" title="Product boosts"
      actions={rules.length < limit && editing === null && <button type="button" className={secondaryButton}
        disabled={busy !== null} onClick={() => { setFeedback(null); setEditing("new"); }}>Add rule</button>}
      description="Chosen products come first for a search">
      <div className="settings-rows [&>form]:p-4 [&>p]:p-4 [&>div]:p-4" data-testid="product-boosts">
        <GovernedFeedback feedback={feedback} />
        {editing === "new" && <BoostForm onDone={() => setEditing(null)} run={run} busy={busy} setFeedback={setFeedback} />}
        {rules.length === 0 ? <EmptyState title="No boost rules" description="Add a rule to put chosen products first for a search query." /> : (
          <ul className="divide-y divide-line">
            <li aria-hidden className="hidden grid-cols-[11rem_1fr_9rem] px-4 py-2 text-xs text-dim sm:grid"><span>Search</span><span>Pinned products, in order</span></li>
            {rules.map((r) => (
              <li key={r.id} className="space-y-2 px-4 py-2">
                {editing === r.id ? (
                  <BoostForm rule={r} onDone={() => setEditing(null)} run={run} busy={busy} setFeedback={setFeedback} />
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1 break-words sm:grid sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-center sm:space-y-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">{r.query} {!r.enabled && <StatusBadge label="Off" tone="neutral" />}</p>
                      <ol className="flex flex-wrap gap-1 text-sm" aria-label={`Products pinned for ${r.query}`}>
                        {r.products.map((p) => <li key={p.id} className="after:ml-1 after:content-['·'] last:after:content-none">{p.title ?? "Deleted product"}{pinNote(p) ? ` — ${pinNote(p)}` : ""}</li>)}
                      </ol>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <button type="button" className={secondaryButton} disabled={busy !== null || editing !== null} onClick={() => setEditing(r.id)}>Edit</button>
                      <button type="button" disabled={busy !== null || editing !== null} className="text-[13px] font-medium text-muted" onClick={() => void run(`toggle-${r.id}`, "/search/boosts", "POST", boostBody(r.query, r.productIds, !r.enabled), r.enabled ? "Boost rule turned off." : "Boost rule turned on.")}>{r.enabled ? "Turn off" : "Turn on"}</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {rules.length >= limit ? <p className="text-xs text-muted">A store can have {limit} boost rules. Delete one to add another.</p> : null}
      </div>
    </SectionCard>
  );
}
