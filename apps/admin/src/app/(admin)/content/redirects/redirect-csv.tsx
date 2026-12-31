"use client";

import { FileField } from "../../../../components/file-field.tsx";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { callAdminApi } from "../../../../components/governed-notice.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "../../../../components/ui/dialog.tsx";
import { classify, type Answer, type OpenTry } from "../../../../lib/action-outcome.ts";
import { exportHref } from "../../../../lib/export.ts";
import { REDIRECT_BATCH_SIZE, type RedirectImportRow } from "../../../../lib/redirect-import.ts";

type PreviewRow = RedirectImportRow & { error: string | null; warning: string | null };
type Result = { kind: "created" | "failed" | "unconfirmed" | "pending"; message: string; requestId?: string };
type Row = PreviewRow & { result?: Result };
type Filters = { q?: string; createdFrom?: string; createdTo?: string };

function rowResult(answer: Answer | null, open: OpenTry | null): Result {
  const outcome = classify(answer, open);
  switch (outcome.kind) {
    case "done": return { kind: "created", message: "Created" };
    case "pending": return { kind: "pending", message: "Awaiting approval", requestId: outcome.pending.requestId };
    case "unknown": return { kind: "unconfirmed", message: "Outcome unknown. Check the redirect before trying again." };
    case "stale": return { kind: "failed", message: "The redirect changed after preview." };
    case "refused": return { kind: "failed", message: outcome.message };
  }
}

async function createBatch(rows: Row[]): Promise<Result[]> {
  const idempotencyKey = crypto.randomUUID();
  async function send(batch: Row[]) {
    const body = { rows: batch.map(({ number, path, target }) => ({ number, path, target })) };
    const res = await callAdminApi<{ results: Answer[] }>("/redirects/import", { method: "POST", body, idempotencyKey }).catch(() => null);
    return batch.map((_, index) => res?.ok ? res.data?.results?.[index] ?? null : res);
  }
  const first = await send(rows);
  const results = first.map(answer => rowResult(answer, null));
  const unresolved = results.flatMap((result, index) => result.kind === "unconfirmed" ? [index] : []);
  if (unresolved.length) {
    const retry = await send(unresolved.map(index => rows[index]!));
    unresolved.forEach((index, offset) => {
      results[index] = rowResult(retry[offset] ?? null, { requestId: first[index]?.requestId ?? null });
    });
  }
  return results;
}

function ImportRedirects() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const importing = useRef(false);
  const [phase, setPhase] = useState<"choose" | "reading" | "preview" | "writing" | "complete">("choose");
  const [error, setError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [page, setPage] = useState(0);
  const [issuesOnly, setIssuesOnly] = useState(false);
  const busy = phase === "reading" || phase === "writing";
  const skipped = rows.filter(row => row.error).length;
  const valid = rows.length - skipped;
  const visible = issuesOnly ? rows.filter(row => row.error || row.warning || (row.result && row.result.kind !== "created")) : rows;
  const pageSize = 25;
  const count = (kind: Result["kind"]) => rows.filter(row => row.result?.kind === kind).length;

  async function preview(file: File | undefined) {
    setRows([]);
    setPage(0);
    setIssuesOnly(false);
    setError("");
    if (!file) { setPhase("choose"); return; }
    setPhase("reading");
    try {
      const res = await callAdminApi<{ rows: PreviewRow[] }>("/redirects/preview", {
        method: "POST", body: { csv: await file.text() },
      });
      if (!res.ok || !res.data?.rows) throw new Error(res.error ?? "Could not preview the CSV.");
      if (res.data.rows.length === 0) throw new Error("The CSV has a header but no redirects.");
      setRows(res.data.rows);
      setPhase("preview");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read the CSV.");
      setPhase("choose");
    }
  }

  async function confirm() {
    if (importing.current || phase !== "preview") return;
    importing.current = true;
    setPhase("writing");
    const updated = rows.slice();
    const ready = updated.flatMap((row, index) => row.error ? [] : [index]);
    for (let i = 0; i < ready.length; i += REDIRECT_BATCH_SIZE) {
      const batch = ready.slice(i, i + REDIRECT_BATCH_SIZE);
      const results = await createBatch(batch.map(index => updated[index]!));
      batch.forEach((index, offset) => { updated[index] = { ...updated[index]!, result: results[offset]! }; });
      setRows(updated.slice());
    }
    setPhase("complete");
    importing.current = false;
    router.refresh();
  }

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (busy) return;
      setOpen(next);
      if (next) { setRows([]); setError(""); setPhase("choose"); }
    }}>
      <DialogTrigger asChild><Button variant="outline">Import</Button></DialogTrigger>
      <DialogContent className="max-w-3xl" showClose={!busy}>
        <DialogHeader>
          <DialogTitle>Import redirects</DialogTitle>
          {phase !== "complete" && <DialogDescription>Choose a CSV with the columns “Redirect from” and “Redirect to”. Review the rows before importing.</DialogDescription>}
        </DialogHeader>
        <div className="space-y-3 pt-3 text-sm">
          {phase !== "complete" && <FileField label="CSV file" accept=".csv,text/csv" disabled={busy} onChange={e => void preview(e.target.files?.[0])} />}
          {error && <p role="alert" className="banner banner-err">{error}</p>}
          {phase === "reading" && <p role="status">Reading CSV…</p>}
          {rows.length > 0 && <>
            {phase === "preview" && <p role="status">When applied, visitors will be forwarded to the destinations below. {valid} ready to import. {skipped} will be skipped.</p>}
            {phase === "writing" && <p role="status">Processed {rows.filter(row => row.result).length} of {valid} valid rows.</p>}
            {phase === "complete" && <p role="status" className="text-sm text-muted">
              {count("created")} created, {skipped} skipped, {count("failed")} failed.
              {count("pending") > 0 && ` ${count("pending")} awaiting approval.`}
              {count("unconfirmed") > 0 && ` ${count("unconfirmed")} unconfirmed.`}
            </p>}
            <label className="inline-flex items-center gap-2 text-sm">
              <SharedCheckbox checked={issuesOnly} onCheckedChange={selectedValue => { setIssuesOnly(selectedValue === true); setPage(0); }} />
              Show only rows with issues
            </label>
            <div className="relative max-h-[45vh] min-w-0 max-w-full overflow-auto rounded-md border border-line [contain:inline-size]">
              <table className="w-full min-w-md table-fixed text-left text-[13px] [&_td:last-child]:text-muted">
                <thead className="sticky top-0 bg-surface text-muted [&_th]:font-normal">
                  <tr><th className="w-12 p-2">Row</th><th className="p-2">Redirect from</th><th className="p-2">Redirect to</th><th className="p-2">Status</th></tr>
                </thead>
                <tbody>{visible.slice(page * pageSize, (page + 1) * pageSize).map(row => (
                  <tr key={row.number} className="border-t border-line align-top">
                    <td className="p-2 text-sm">{row.number}</td><td className="break-all p-2">{row.path}</td>
                    <td className="break-all p-2">{row.target}</td>
                    <td className="break-words p-2">
                      {phase === "complete" && <span aria-hidden className={row.result?.kind === "created" ? "mr-1 text-success" : row.result?.kind === "failed" ? "mr-1 text-danger" : "mr-1 text-warning"}>●</span>}
                      {phase === "complete" && row.result?.requestId
                      ? <a className="hover:underline" href={`/approvals/${row.result.requestId}`}>{row.result.message}</a>
                      : phase === "complete" && row.result?.kind === "unconfirmed" ? "Unconfirmed"
                      : phase === "complete" && (row.error || row.result?.kind === "failed")
                        ? <>{row.error ? "Skipped" : "Failed"}<p className="text-muted">{row.error ?? row.result?.message}</p></>
                        : row.error ?? row.result?.message ?? "Ready"}
                      {!row.error && row.warning && <p className="mt-1 text-warning">{row.warning}</p>}</td>
                  </tr>
                ))}</tbody>
              </table>
              {visible.length === 0 && <p className="p-2">No rows with issues.</p>}
            </div>
            {phase === "complete" && count("unconfirmed") > 0 && <p className="text-[13px] text-muted">
              {count("unconfirmed") === 1 ? "Check the unconfirmed redirect before trying again." : "Check unconfirmed redirects before trying again."}
            </p>}
            {visible.length > pageSize && <div className="flex items-center justify-end gap-2 text-xs">
              <span>Page {page + 1} of {Math.ceil(visible.length / pageSize)}</span>
              <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
              <Button size="sm" variant="secondary" disabled={(page + 1) * pageSize >= visible.length} onClick={() => setPage(page + 1)}>Next</Button>
            </div>}
          </>}
        </div>
        <DialogFooter>
          <DialogClose asChild><Button variant={phase === "complete" ? "default" : "secondary"} disabled={busy}>{phase === "complete" ? "Done" : "Cancel"}</Button></DialogClose>
          {phase !== "complete" && <Button data-archway-action="cm.redirect.create" disabled={phase !== "preview" || valid === 0} onClick={confirm}>
            {phase === "writing" ? "Importing…" : "Import valid rows"}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RedirectCsv({ filters }: { filters: Filters }) {
  const [all, setAll] = useState(false);
  return (
    <span className="inline-flex gap-2">
      <Dialog>
        <DialogTrigger asChild><Button variant="outline">Export</Button></DialogTrigger>
        <DialogContent>
          <DialogHeader><DialogTitle>Export redirects</DialogTitle><DialogDescription>Download redirects as a Shopify CSV.</DialogDescription></DialogHeader>
          <fieldset className="space-y-2 px-4 py-3 text-sm">
            <legend className="sr-only">Redirects to export</legend>
            <label className="flex gap-2"><input type="radio" name="redirect-export" checked={!all} onChange={() => setAll(false)} />Current filter</label>
            <label className="flex gap-2"><input type="radio" name="redirect-export" checked={all} onChange={() => setAll(true)} />All redirects</label>
          </fieldset>
          <DialogFooter>
            <DialogClose asChild><Button variant="secondary">Cancel</Button></DialogClose>
            <DialogClose asChild><a href={exportHref("redirects", all ? {} : filters)} download className="inline-flex items-center rounded-[var(--radius-sm)] bg-primary px-3 text-sm font-medium text-on-primary">Export CSV</a></DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ImportRedirects />
    </span>
  );
}
