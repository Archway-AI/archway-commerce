"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { failureMessage, userErrorsOf } from "../../../../lib/customer-depth-helpers.ts";
import {
  MAX_BATCH, MAX_CODE_LENGTH, MAX_PREFIX_LENGTH, MIN_CODE_LENGTH, cryptoRandom, exportPath, generateCodes, parseCodes, readAddOutcome, readPage,
  seededRandom, settingsErrors, type AddOutcome, type RedeemCodePage, type RedeemCodeRow,
} from "../../../../lib/redeem-codes.ts";

const PAGE = 50;
const SAMPLE = 3;

const inputClass = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg placeholder:text-dim";
const primaryButton = "rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50";
const plainButton = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50";
const dangerButton = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-danger hover:bg-hover disabled:opacity-50";

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** One page of the discount's codes, or why it could not be read. */
async function fetchCodes(base: string, search: string, cursor: string | null): Promise<{ page: RedeemCodePage | null; error: string }> {
  const query = new URLSearchParams({ limit: String(PAGE) });
  if (search) query.set("search", search);
  if (cursor) query.set("cursor", cursor);
  const res = await callAdminApi(`${base}?${query}`);
  const page = res.ok ? readPage(res.data) : null;
  return { page, error: page ? "" : failureMessage(res.data, res.error, "The codes could not be loaded.") };
}

/** A code discount's unique codes: how many and how used, the codes themselves, and the ways to add, remove and export them. */
export function RedeemCodesCard({ discountId, primaryCode }: { discountId: string; primaryCode: string | null }) {
  const base = `/discounts/${encodeURIComponent(discountId)}/redeem-codes`;
  const [rows, setRows] = useState<RedeemCodeRow[]>([]);
  const [page, setPage] = useState<RedeemCodePage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState<"generate" | "import" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [deleteErrors, setDeleteErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<AddOutcome | null>(null);
  const requestSeq = useRef(0);

  // Search waits for a pause in typing, and a newer request makes an older answer void.
  useEffect(() => {
    const timer = setTimeout(() => { setLoading(true); setSearch(searchText.trim()); }, 300);
    return () => clearTimeout(timer);
  }, [searchText]);

  /** Shows one answer of the list, unless a newer request was made since. */
  const show = useCallback((seq: number, cursor: string | null, res: Awaited<ReturnType<typeof fetchCodes>>) => {
    if (seq !== requestSeq.current) return;
    setLoading(false);
    if (!res.page) { setLoadError(res.error); return; }
    const next = res.page;
    setLoadError(null);
    setPage(next);
    setRows((current) => (cursor ? [...current, ...next.codes] : next.codes));
    if (!cursor) setSelected(new Set());
  }, []);

  useEffect(() => {
    const seq = ++requestSeq.current;
    void fetchCodes(base, search, null).then((res) => show(seq, null, res));
  }, [base, search, reloadTick, show]);

  const loadMore = (cursor: string) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    void fetchCodes(base, search, cursor).then((res) => show(seq, cursor, res));
  };

  const taken = useMemo(() => new Set(rows.map((r) => r.code)), [rows]);
  const reload = () => { setLoading(true); setReloadTick((n) => n + 1); };
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  async function deleteSelected() {
    const ids = [...selected];
    setBusy(true);
    setDeleteErrors([]);
    const res = await callAdminApi(`${base}/delete`, { method: "POST", body: { ids }, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    setConfirmDelete(false);
    if (res.pending) {
      setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level !== undefined ? { level: res.pending.level } : {}) });
      return;
    }
    if (!res.ok) {
      const messages = userErrorsOf(res.data).map((e) => e.message);
      setDeleteErrors(messages.length ? messages : [res.error ?? "The codes could not be deleted."]);
      setFeedback({ kind: "error", message: res.status === 409 ? "Some codes could not be deleted. Nothing was deleted." : failureMessage(res.data, res.error, "The codes could not be deleted.") });
      return;
    }
    setFeedback({ kind: "ok", message: `Deleted ${plural(ids.length, "code")}.` });
    reload();
  }

  async function addCodes(codes: string[]): Promise<boolean> {
    setBusy(true);
    setOutcome(null);
    const res = await callAdminApi(base, { method: "POST", body: { codes }, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (res.pending) {
      setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level !== undefined ? { level: res.pending.level } : {}) });
      return true;
    }
    const result = res.ok ? readAddOutcome(res.data) : null;
    if (!result) {
      setFeedback({ kind: "error", message: failureMessage(res.data, res.error, "The codes could not be added.") });
      return false;
    }
    setOutcome(result);
    setFeedback(null);
    if (result.imported > 0) reload();
    return true;
  }

  return (
    <Card
      title="Unique codes"
      description="Extra codes that all give this discount. Each is used on its own, up to the discount's limits."
      actions={
        <>
          <button type="button" className={plainButton} onClick={() => { setOutcome(null); setAdding("import"); }}>Import codes</button>
          <button type="button" className={primaryButton} onClick={() => { setOutcome(null); setAdding("generate"); }}>Generate codes</button>
        </>
      }
    >
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />
        {outcome && <OutcomeNotice outcome={outcome} onClose={() => setOutcome(null)} />}

        <dl className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <dt className="text-xs font-medium text-muted">Unique codes</dt>
            <dd className="mt-1 text-xl font-semibold text-fg tabular-nums" data-testid="redeem-total">{page ? page.totalCount.toLocaleString("en-US") : "—"}</dd>
            <dd className="text-xs text-muted">{primaryCode ? `Includes ${primaryCode}` : "Includes the discount's first code"}</dd>
          </div>
          <div>
            <dt className="text-xs font-medium text-muted">Redemptions</dt>
            <dd className="mt-1 text-xl font-semibold text-fg tabular-nums" data-testid="redeem-used">{page ? page.totalUsed.toLocaleString("en-US") : "—"}</dd>
            <dd className="text-xs text-muted">Across every code</dd>
          </div>
        </dl>

        <div className="flex flex-wrap items-center gap-2">
          <label className="min-w-48 flex-1">
            <span className="sr-only">Search codes</span>
            <input type="search" value={searchText} onChange={(e) => setSearchText(e.target.value)} placeholder="Search codes" aria-label="Search codes" className={inputClass} />
          </label>
          <a href={exportPath(discountId)} download className={`${plainButton} inline-flex items-center`}>Export CSV</a>
          <button type="button" className={dangerButton} disabled={selected.size === 0 || busy} onClick={() => { setDeleteErrors([]); setConfirmDelete(true); }}>
            Delete selected{selected.size ? ` (${selected.size})` : ""}
          </button>
        </div>

        {deleteErrors.length > 0 && (
          <ul role="alert" className="banner banner-err list-disc space-y-1 pl-8 text-xs" data-testid="delete-errors">
            {deleteErrors.map((m, i) => <li key={`${i}-${m}`}>{m}</li>)}
          </ul>
        )}

        <div aria-live="polite">
          {loading && rows.length === 0 && !loadError && <p className="text-xs text-muted">Loading codes…</p>}
          {loadError && <p role="alert" className="text-xs text-danger">{loadError}</p>}
        </div>

        {page && rows.length === 0 && !loading && (
          <p className="text-xs text-muted">
            {search ? `No codes match “${search}”.` : "No unique codes yet. Generate a batch or import your own."}
          </p>
        )}

        {rows.length > 0 && (
          <div className="min-w-0 max-w-full overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="w-8 py-2 pr-2">
                    <input type="checkbox" aria-label="Select all codes shown" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))} />
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">Code</th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">Used</th>
                  <th scope="col" className="py-2 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2 pr-2"><input type="checkbox" aria-label={`Select ${r.code}`} checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>
                    <td className="py-2 pr-3 font-mono text-xs text-fg">{r.code}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{r.usedCount}</td>
                    <td className="py-2 text-xs text-muted">{new Date(r.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {page && (
          <div className="flex items-center justify-between text-xs text-muted">
            <span>{search ? `${plural(page.matchCount, "match", "matches")}` : `Showing ${rows.length.toLocaleString("en-US")} of ${Math.max(0, page.totalCount - 1).toLocaleString("en-US")}`}</span>
            {page.pageInfo.hasNextPage && (
              <button type="button" className={plainButton} disabled={loading} onClick={() => { if (page.pageInfo.nextCursor) loadMore(page.pageInfo.nextCursor); }}>{loading ? "Loading…" : "Load more"}</button>
            )}
          </div>
        )}
      </div>

      <AddDialog
        mode={adding}
        onMode={setAdding}
        busy={busy}
        taken={taken}
        onSubmit={addCodes}
      />

      <ModalDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} title={`Delete ${plural(selected.size, "code")}?`}>
        <p className="text-sm text-muted">Shoppers can no longer use these codes. A code that an open checkout or an order still uses can&apos;t be deleted, and then none are.</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={plainButton} onClick={() => setConfirmDelete(false)}>Cancel</button>
          <button type="button" className={dangerButton} disabled={busy} onClick={() => void deleteSelected()}>{busy ? "Deleting…" : "Delete codes"}</button>
        </div>
      </ModalDialog>
    </Card>
  );
}

function OutcomeNotice({ outcome, onClose }: { outcome: AddOutcome; onClose: () => void }) {
  const shown = outcome.failures.slice(0, 20);
  return (
    <div role="status" className={`banner ${outcome.failed > 0 ? "banner-warn" : "banner-ok"}`} data-testid="add-outcome">
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium text-fg">Added {plural(outcome.imported, "code")}{outcome.failed > 0 ? `. ${plural(outcome.failed, "code")} could not be added.` : "."}</p>
        <button type="button" className="text-xs underline underline-offset-4" onClick={onClose}>Dismiss</button>
      </div>
      {shown.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted">
          {shown.map((f) => <li key={f.code}><span className="font-mono">{f.code}</span>: {f.message}</li>)}
          {outcome.failures.length > shown.length && <li>and {outcome.failures.length - shown.length} more</li>}
        </ul>
      )}
    </div>
  );
}

function AddDialog({ mode, onMode, busy, taken, onSubmit }: {
  mode: "generate" | "import" | null;
  onMode: (m: "generate" | "import" | null) => void;
  busy: boolean;
  taken: ReadonlySet<string>;
  onSubmit: (codes: string[]) => Promise<boolean>;
}) {
  const [prefix, setPrefix] = useState("");
  const [count, setCount] = useState("50");
  const [length, setLength] = useState("8");
  const [seed, setSeed] = useState(() => Date.now());
  const [text, setText] = useState("");
  const [fromFile, setFromFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const settings = { prefix, count: Number(count), length: Number(length) };
  const errors = settingsErrors(settings);
  const errorOf = (field: string) => errors.find((e) => e.field === field)?.message;
  const prefixKey = prefix.trim().toUpperCase();
  const lengthNumber = Number(length);

  // The examples come from a seeded source, so the same settings and seed show the same ones; "New examples" changes the seed.
  const sample = useMemo(
    () => (mode === "generate" && !settingsErrors({ prefix, count: 1, length: lengthNumber }).length ? generateCodes({ prefix, count: SAMPLE, length: lengthNumber }, seededRandom(seed)) : []),
    [mode, prefix, lengthNumber, seed],
  );

  const parsed = useMemo(() => parseCodes(text, { file: fromFile }), [text, fromFile]);
  const alreadyThere = parsed.codes.filter((c) => taken.has(c));

  async function readFile(file: File | undefined) {
    setFileError(null);
    if (!file) return;
    if (!/\.(csv|txt)$/i.test(file.name)) { setFileError("Choose a .csv or .txt file."); return; }
    if (file.size > 1_000_000) { setFileError("That file is too large. Use 250 codes or fewer per batch."); return; }
    setText(await file.text());
    setFromFile(true);
  }

  async function submit() {
    let codes: string[];
    if (mode === "generate") {
      if (errors.length) return;
      try { codes = generateCodes(settings, cryptoRandom(), taken); } catch (e) { setFileError(e instanceof Error ? e.message : "The codes could not be made."); return; }
    } else {
      // parseCodes keeps invalid codes out of `codes`; they are only listed.
      codes = parsed.codes;
      if (!codes.length) return;
    }
    if (await onSubmit(codes)) { setText(""); setFromFile(false); onMode(null); }
  }

  const tab = (id: "generate" | "import", label: string) => (
    <button type="button" role="tab" aria-selected={mode === id} onClick={() => onMode(id)}
      className={`border-b-2 px-3 py-1.5 text-xs font-medium ${mode === id ? "border-primary text-fg" : "border-transparent text-muted hover:text-fg"}`}>{label}</button>
  );

  return (
    <ModalDialog open={mode !== null} onClose={() => onMode(null)} title="Add unique codes">
      <div role="tablist" aria-label="How to add codes" className="mb-4 flex border-b border-line">
        {tab("generate", "Generate")}
        {tab("import", "Import or paste")}
      </div>

      {mode === "generate" && (
        <div className="space-y-3">
          <label className="block text-xs font-medium text-muted">Prefix (optional)
            <input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="VIP-" maxLength={MAX_PREFIX_LENGTH + 8} className={`${inputClass} mt-1`} aria-invalid={errorOf("prefix") ? true : undefined} />
            {errorOf("prefix") && <span role="alert" className="mt-1 block text-xs text-danger">{errorOf("prefix")}</span>}
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-muted">How many (1–{MAX_BATCH})
              <input type="number" min={1} max={MAX_BATCH} value={count} onChange={(e) => setCount(e.target.value)} className={`${inputClass} mt-1`} aria-invalid={errorOf("count") ? true : undefined} />
              {errorOf("count") && <span role="alert" className="mt-1 block text-xs text-danger">{errorOf("count")}</span>}
            </label>
            <label className="block text-xs font-medium text-muted">Random characters ({MIN_CODE_LENGTH}–{MAX_CODE_LENGTH})
              <input type="number" min={MIN_CODE_LENGTH} max={MAX_CODE_LENGTH} value={length} onChange={(e) => setLength(e.target.value)} className={`${inputClass} mt-1`} aria-invalid={errorOf("length") ? true : undefined} />
              {errorOf("length") && <span role="alert" className="mt-1 block text-xs text-danger">{errorOf("length")}</span>}
            </label>
          </div>
          <div className="rounded-[var(--radius-sm)] border border-line bg-bg p-3">
            <div className="flex items-center justify-between"><p className="text-xs font-medium text-muted">Examples</p><button type="button" className="text-xs underline underline-offset-4" onClick={() => setSeed((n) => n + 1)}>New examples</button></div>
            <ul className="mt-1 space-y-0.5 font-mono text-xs text-fg" data-testid="code-sample">
              {sample.length ? sample.map((c) => <li key={c}>{c}</li>) : <li className="text-muted">{prefixKey || "—"}</li>}
            </ul>
            <p className="mt-2 text-xs text-muted">Codes use capital letters and numbers, without 0, O, 1, I or L, so they are easy to read out.</p>
          </div>
          {fileError && <p role="alert" className="text-xs text-danger">{fileError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className={plainButton} onClick={() => onMode(null)}>Cancel</button>
            <button type="button" className={primaryButton} disabled={busy || errors.length > 0} onClick={() => void submit()}>{busy ? "Adding…" : `Add ${Number.isInteger(settings.count) && settings.count > 0 ? plural(Math.min(settings.count, MAX_BATCH), "code") : "codes"}`}</button>
          </div>
        </div>
      )}

      {mode === "import" && (
        <div className="space-y-3">
          <label className="block text-xs font-medium text-muted">Codes, one per line or separated by commas
            <textarea value={text} onChange={(e) => { setText(e.target.value); setFromFile(false); }} rows={6} className={`${inputClass} mt-1 font-mono`} placeholder={"SPRING-AAA1\nSPRING-BBB2"} />
          </label>
          <label className="block text-xs font-medium text-muted">Or upload a .csv or .txt file
            <input type="file" accept=".csv,.txt,text/csv,text/plain" onChange={(e) => void readFile(e.target.files?.[0])} className="mt-1 block text-xs" />
          </label>
          {fileError && <p role="alert" className="text-xs text-danger">{fileError}</p>}
          <div className="space-y-1 text-xs" aria-live="polite" data-testid="import-preview">
            <p className="text-fg">{plural(parsed.codes.length, "code")} ready to add{parsed.codes.length ? `, starting with ${parsed.codes.slice(0, 3).join(", ")}` : ""}.</p>
            {parsed.duplicates.length > 0 && <p className="text-warning">{plural(parsed.duplicates.length, "code")} appear more than once and will be added once.</p>}
            {alreadyThere.length > 0 && <p className="text-warning">{plural(alreadyThere.length, "code")} already on this discount and will be refused.</p>}
            {parsed.invalid.length > 0 && <p role="alert" className="text-danger">{parsed.invalid.length} can&apos;t be added: {parsed.invalid.slice(0, 3).map((i) => `${i.code.slice(0, 24)} (${i.reason})`).join("; ")}</p>}
            {parsed.overflow > 0 && <p role="alert" className="text-danger">{plural(parsed.overflow, "code")} over the {MAX_BATCH} a batch takes. Add them in another batch.</p>}
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className={plainButton} onClick={() => onMode(null)}>Cancel</button>
            <button type="button" className={primaryButton} disabled={busy || parsed.codes.length === 0} onClick={() => void submit()}>{busy ? "Adding…" : "Add codes"}</button>
          </div>
        </div>
      )}
    </ModalDialog>
  );
}
