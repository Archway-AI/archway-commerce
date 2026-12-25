"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Field, dangerButton, inputClass, primaryButton, secondaryButton } from "../../../../components/fulfillment-ui.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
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
  async function run(name: string, path: string, method: string, body: unknown, success: string, after?: () => void) {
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
      setBusy(null);
    }
  }
  return { feedback, setFeedback, busy, run };
}

// ---- synonym groups ----------------------------------------------------------------------------

function SynonymForm({ group, onDone, run, busy, setFeedback }: { group?: SynonymGroup; onDone: () => void } & Pick<ReturnType<typeof useWrite>, "run" | "busy" | "setFeedback">) {
  const [name, setName] = useState(group?.name ?? "");
  const [text, setText] = useState(group?.terms.join("\n") ?? "");
  const id = group?.id ?? "new";
  function submit(e: FormEvent) {
    e.preventDefault();
    const terms = parseTerms(text);
    const problem = termsProblem(terms);
    if (problem) return setFeedback({ kind: "error", message: problem });
    if (group) void run(`save-${id}`, `/search/synonyms/${group.id}`, "PATCH", updateSynonymBody(name, terms), "Synonym group saved.", onDone);
    else void run("create", "/search/synonyms", "POST", createSynonymBody(name, terms), "Synonym group added.", () => { setName(""); setText(""); onDone(); });
  }
  return (
    <form onSubmit={submit} className="space-y-3" aria-label={group ? `Edit ${group.name}` : "Add a synonym group"}>
      <Field id={`syn-name-${id}`} label="Name" hint="optional">
        <input id={`syn-name-${id}`} className={inputClass} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Footwear" />
      </Field>
      <Field id={`syn-terms-${id}`} label="Terms" hint="2 to 20, one per line or separated by commas">
        <textarea id={`syn-terms-${id}`} className={inputClass} rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={"sneakers\ntrainers\nrunning shoes"} />
      </Field>
      <div className="flex gap-2">
        <button type="submit" className={primaryButton} disabled={busy !== null}>{busy === (group ? `save-${id}` : "create") ? "Saving…" : group ? "Save" : "Add group"}</button>
        {group ? <button type="button" className={secondaryButton} onClick={onDone}>Cancel</button> : null}
      </div>
    </form>
  );
}

export function SynonymSection({ groups, limit }: { groups: SynonymGroup[]; limit: number }) {
  const { feedback, setFeedback, busy, run } = useWrite();
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <SectionCard id="synonyms" title="Synonym groups"
      description="Terms in a group find each other's products: with sneakers and trainers grouped, a search for either finds both. Terms are not case-sensitive.">
      <div className="space-y-4" data-testid="synonym-groups">
        <GovernedFeedback feedback={feedback} />
        {groups.length === 0 ? <EmptyState title="No synonym groups" description="Add a group to make different words find the same products." /> : (
          <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
            {groups.map((g) => (
              <li key={g.id} className="space-y-2 p-3">
                {editing === g.id ? (
                  <SynonymForm group={g} onDone={() => setEditing(null)} run={run} busy={busy} setFeedback={setFeedback} />
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <p className="flex items-center gap-2 text-sm font-medium text-fg">{g.name} <StatusBadge label={g.enabled ? "On" : "Off"} tone={g.enabled ? "success" : "neutral"} /></p>
                      <ul className="flex flex-wrap gap-1" aria-label={`Terms of ${g.name}`}>
                        {g.terms.map((t) => <li key={t} className="rounded-full border border-line bg-hover px-2 py-0.5 text-xs text-fg">{t}</li>)}
                      </ul>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button type="button" className={secondaryButton} disabled={busy !== null}
                        onClick={() => void run(`toggle-${g.id}`, `/search/synonyms/${g.id}`, "PATCH", { enabled: !g.enabled }, g.enabled ? "Synonym group turned off." : "Synonym group turned on.")}>
                        {g.enabled ? "Turn off" : "Turn on"}
                      </button>
                      <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => setEditing(g.id)}>Edit</button>
                      <button type="button" className={dangerButton} disabled={busy !== null} aria-label={`Delete ${g.name}`}
                        onClick={() => void run(`delete-${g.id}`, `/search/synonyms/${g.id}`, "DELETE", undefined, "Synonym group deleted.")}>Delete</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {groups.length >= limit ? <p className="text-xs text-muted">A store can have {limit} synonym groups. Delete one to add another.</p> : (
          <div className="rounded-[var(--radius-md)] border border-line p-3"><SynonymForm onDone={() => undefined} run={run} busy={busy} setFeedback={setFeedback} /></div>
        )}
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
      <Field id={`boost-query-${rule?.id ?? "new"}`} label="Search query" hint={rule ? "the query cannot be changed; delete this rule and add a new one" : "the whole query a shopper types; not case-sensitive"}>
        <input id={`boost-query-${rule?.id ?? "new"}`} className={inputClass} value={query} maxLength={128} readOnly={!!rule} onChange={(e) => setQuery(e.target.value)} placeholder="running" />
      </Field>
      <PinList pins={pins} onChange={setPins} disabled={busy !== null} />
      {pins.length < MAX_PINS ? <ProductSearch pinned={new Set(pins.map((p) => p.id))} onPick={(p) => setPins((cur) => [...cur, fromPicker(p)])} disabled={busy !== null} /> : <p className="text-xs text-muted">A rule pins at most {MAX_PINS} products.</p>}
      <div className="flex gap-2">
        <button type="submit" className={primaryButton} disabled={busy !== null}>{busy === (rule ? `save-${rule.id}` : "create") ? "Saving…" : rule ? "Save" : "Add boost"}</button>
        {rule ? <button type="button" className={secondaryButton} onClick={onDone}>Cancel</button> : null}
      </div>
    </form>
  );
}

export function BoostSection({ rules, limit }: { rules: BoostRule[]; limit: number }) {
  const { feedback, setFeedback, busy, run } = useWrite();
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <SectionCard id="boosts" title="Product boosts"
      description="Pin products to the top of the results for one search query, in the order you set. A product that is not active and published is never shown, and sorting by price, title or date is left as the shopper chose it.">
      <div className="space-y-4" data-testid="product-boosts">
        <GovernedFeedback feedback={feedback} />
        {rules.length === 0 ? <EmptyState title="No boost rules" description="Add a rule to put chosen products first for a search query." /> : (
          <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
            {rules.map((r) => (
              <li key={r.id} className="space-y-2 p-3">
                {editing === r.id ? (
                  <BoostForm rule={r} onDone={() => setEditing(null)} run={run} busy={busy} setFeedback={setFeedback} />
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <p className="flex items-center gap-2 text-sm font-medium text-fg">“{r.query}” <StatusBadge label={r.enabled ? "On" : "Off"} tone={r.enabled ? "success" : "neutral"} /></p>
                      <ol className="list-decimal pl-5 text-xs text-muted" aria-label={`Products pinned for ${r.query}`}>
                        {r.products.map((p) => <li key={p.id}>{p.title ?? "Deleted product"}{pinNote(p) ? ` — ${pinNote(p)}` : ""}</li>)}
                      </ol>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button type="button" className={secondaryButton} disabled={busy !== null}
                        onClick={() => void run(`toggle-${r.id}`, "/search/boosts", "POST", boostBody(r.query, r.productIds, !r.enabled), r.enabled ? "Boost rule turned off." : "Boost rule turned on.")}>
                        {r.enabled ? "Turn off" : "Turn on"}
                      </button>
                      <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => setEditing(r.id)}>Edit</button>
                      <button type="button" className={dangerButton} disabled={busy !== null} aria-label={`Delete boost for ${r.query}`}
                        onClick={() => void run(`delete-${r.id}`, `/search/boosts/${r.id}`, "DELETE", undefined, "Boost rule deleted.")}>Delete</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {rules.length >= limit ? <p className="text-xs text-muted">A store can have {limit} boost rules. Delete one to add another.</p> : (
          <div className="rounded-[var(--radius-md)] border border-line p-3"><BoostForm onDone={() => undefined} run={run} busy={busy} setFeedback={setFeedback} /></div>
        )}
      </div>
    </SectionCard>
  );
}
