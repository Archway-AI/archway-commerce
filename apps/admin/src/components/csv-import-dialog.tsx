"use client";

import { Disclosure, Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { callAdminApi } from "./governed-notice.tsx";
import { BUTTON_SECONDARY } from "./page.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import {
  MAX_CSV_BYTES,
  MAX_CSV_ROWS,
  parseCustomersCsv,
  parseProductsCsv,
  sampleCsvFor,
  type CsvImportResource,
  type ParsedCsvResult,
  type ParsedCustomerImport,
  type ParsedProductImport,
} from "../lib/csv-import.ts";

type ImportOutcome = {
  created: number;
  updated: number;
  skipped: number;
  pendingApproval: number;
  failures: string[];
};

export function CsvImportDialogButton({
  resource,
  entityPlural,
  shopCurrency = "USD",
  label = "Import",
  action = "cm.import.start",
}: {
  resource: CsvImportResource;
  entityPlural: string;
  shopCurrency?: string;
  label?: string;
  action?: string;
}) {
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [fileName, setFileName] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const submitted = useRef(new Set<number>());
  const [submittedCount, setSubmittedCount] = useState(0);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [parsedProducts, setParsedProducts] = useState<ParsedCsvResult<ParsedProductImport> | null>(null);
  const [parsedCustomers, setParsedCustomers] = useState<ParsedCsvResult<ParsedCustomerImport> | null>(null);

  const parsed = resource === "products" ? parsedProducts : parsedCustomers;
  const reviewingCustomers = resource === "customers" && Boolean(parsedCustomers?.items.length);
  const validCount = parsed?.items.length ?? 0;

  const reviewing = resource === "products" && validCount > 0 && !outcome;

  function resetState() {
    setFileName("");
    setFileError(null);
    setProgress(null);
    setOutcome(null);
    setParsedProducts(null);
    setParsedCustomers(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function handleOpenChange(next: boolean) {
    if (busy) return;
    setOpen(next);
    if (!next) resetState();
  }

  async function handleFile(file: File | null | undefined) {
    submitted.current.clear();
    setSubmittedCount(0);
    setOutcome(null);
    setProgress(null);
    setFileError(null);
    setParsedProducts(null);
    setParsedCustomers(null);
    if (!file) return;

    if (file.size > MAX_CSV_BYTES) {
      setFileName(file.name);
      setFileError("File is larger than 2 MB. Split large spreadsheets into smaller batches or use the Shopify migration tool.");
      return;
    }

    setFileName(file.name);
    const text = await file.text();
    if (resource === "products") {
      setParsedProducts(parseProductsCsv(text, shopCurrency));
    } else {
      setParsedCustomers(parseCustomersCsv(text));
    }
  }

  function downloadSample() {
    const csv = sampleCsvFor(resource);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${resource}-sample.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function runImport() {
    if (!parsed || validCount === 0 || busy) return;
    setBusy(true);
    setOutcome(null);
    const result: ImportOutcome = { created: 0, updated: 0, skipped: 0, pendingApproval: 0, failures: [] };

    try {
      if (resource === "products" && parsedProducts) {
        const total = parsedProducts.items.length;
        for (let i = 0; i < total; i += 1) {
          const item = parsedProducts.items[i]!;
          setProgress({ done: i, total });
          try {
            const lookup = await callAdminApi<{ product: { id: string; version: number } | null }>(
              `/products?handle=${encodeURIComponent(item.handle)}`,
            );
            if (!lookup.ok) {
              result.failures.push(`${item.handle}: ${lookup.error ?? "Lookup failed"}`);
              continue;
            }
            const existing = lookup.data?.product ?? null;
            if (existing) {
              if (!overwrite) {
                result.skipped += 1;
                continue;
              }
              const res = await callAdminApi(`/products/${encodeURIComponent(existing.id)}`, {
                method: "PATCH",
                body: { ...item.updateBody, expectedVersion: existing.version },
              });
              if (!res.ok) result.failures.push(`${item.handle}: ${res.error ?? "Update failed"}`);
              else if (res.pending) result.pendingApproval += 1;
              else result.updated += 1;
            } else {
              const res = await callAdminApi("/products", {
                method: "POST",
                body: item.createBody,
              });
              if (!res.ok) result.failures.push(`${item.handle}: ${res.error ?? "Create failed"}`);
              else if (res.pending) result.pendingApproval += 1;
              else result.created += 1;
            }
          } catch {
            result.failures.push(`${item.handle}: Network error while contacting the store.`);
          }
        }
        setProgress({ done: total, total });
      } else if (resource === "customers" && parsedCustomers) {
        const total = parsedCustomers.items.length;
        for (let i = 0; i < total; i += 1) {
          if (submitted.current.has(i)) continue;
          const item = parsedCustomers.items[i]!;
          setProgress({ done: i, total });
          try {
            const lookup = await callAdminApi<{ customer: { id?: string; version?: number; redacted?: boolean } | null }>(
              `/customers?email=${encodeURIComponent(item.email)}`,
            );
            if (!lookup.ok) {
              result.failures.push(`${item.email}: ${lookup.error ?? "Lookup failed"}`);
              continue;
            }
            const existing = lookup.data?.customer ?? null;
            if (existing?.redacted) {
              result.failures.push(`${item.email}: previously redacted; cannot be re-imported.`);
              continue;
            }
            if (existing?.id) {
              if (!overwrite) {
                result.skipped += 1;
                continue;
              }
              const res = await callAdminApi(`/customers/${encodeURIComponent(existing.id)}`, {
                method: "PATCH",
                body: { ...item.body, expectedVersion: existing.version ?? 0 },
              });
              if (res.ok) submitted.current.add(i);
              if (!res.ok) result.failures.push(`${item.email}: ${res.error ?? "Update failed"}`);
              else if (res.pending) result.pendingApproval += 1;
              else result.updated += 1;
            } else {
              const res = await callAdminApi("/customers", {
                method: "POST",
                body: item.body,
              });
              if (res.ok) submitted.current.add(i);
              if (!res.ok) result.failures.push(`${item.email}: ${res.error ?? "Create failed"}`);
              else if (res.pending) result.pendingApproval += 1;
              else result.created += 1;
            }
          } catch {
            result.failures.push(`${item.email}: Network error while contacting the store.`);
          }
        }
        setProgress({ done: total, total });
      }
    } finally {
      setSubmittedCount(submitted.current.size);
      setOutcome(result);
      if (result.created > 0 || result.updated > 0) {
        router.refresh();
      }
      setBusy(false);
    }
  }

  const upload = (
            <div className="rounded-[var(--radius-md)] border border-dashed border-line-strong bg-surface-strong/40 p-4 text-center">
              <input
                ref={fileInputRef}
                id={`csv-import-${resource}`}
                type="file"
                accept=".csv,text/csv"
                disabled={busy}
                onChange={(e) => void handleFile(e.target.files?.[0])}
                className="sr-only"
              />
              <div className="flex flex-col items-center gap-2">
                <label
                  htmlFor={`csv-import-${resource}`}
                  className={`${BUTTON_SECONDARY} cursor-pointer`}
                >
                  <Upload className="mr-1.5 size-3.5" aria-hidden />
                  {fileName ? "Choose another CSV file" : "Choose CSV file"}
                </label>
                {fileName ? (
                  <p className="text-xs font-medium text-fg">{fileName}</p>
                ) : (
                  <p className="text-xs text-muted">UTF-8 CSV up to 2 MB and {MAX_CSV_ROWS} rows</p>
                )}
                <button
                  type="button"
                  onClick={downloadSample}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted underline underline-offset-2 hover:text-fg"
                >
                  <Download className="size-3" aria-hidden />
                  Download sample CSV
                </button>
              </div>
            </div>
  );
  const migration = (
            <p className="border-t border-line pt-3 text-xs text-muted">
              Migrating an entire Shopify store?{" "}
              <Link
                href={`/settings/migrate-from-shopify?focus=${resource}`}
                className="font-medium text-fg underline underline-offset-2"
                onClick={() => setOpen(false)}
              >
                Open the Shopify migration tool
              </Link>
              .
            </p>
  );

  return (
    <>
      <button
        type="button"
        data-archway-action={action}
        onClick={() => setOpen(true)}
        className={BUTTON_SECONDARY}
      >
        {resource !== "products" && resource !== "customers" && <Upload className="mr-1.5 size-3.5" aria-hidden />}
        {label}
      </button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className={reviewing ? "max-w-2xl" : "max-w-xl"}>
          <DialogHeader>
            <DialogTitle>Import {entityPlural}{resource !== "products" && resource !== "customers" && " by CSV"}</DialogTitle>
            <DialogDescription>
              {reviewing ? "Review the products from your CSV before importing." : reviewingCustomers ? `Review ${fileName}. Email matches are checked during import.` :
                `Upload a CSV file matching Archway or Shopify ${entityPlural} columns (up to ${MAX_CSV_ROWS} rows per file).`}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 px-4 py-4 text-[13px]">
            {reviewingCustomers ? (
              <dl className="space-y-2 [&_div]:flex [&_div]:justify-between">
                <div><dt>New customers</dt><dd>Not known</dd></div>
                <div><dt>Existing customers</dt><dd>Not known</dd></div>
              </dl>
            ) : !reviewing && upload}
            <label className="flex items-start gap-2 text-fg">
              <SharedCheckbox
                checked={overwrite}
                disabled={busy}
                onCheckedChange={selectedValue => setOverwrite(selectedValue === true)}
                className="mt-0.5 size-4"
              />
              <span>
                {resource === "products"
                  ? "Overwrite existing products with matching handles"
                  : "Replace details for matching email addresses"}
                <span className="block text-xs text-muted">
                  {resource === "products"
                    ? "Updates title, status, description, vendor, type, tags, and SEO fields on matching products."
                    : "Updates profile details, tags, notes, and marketing consent on matching customers."}
                </span>
              </span>
            </label>

            {resource === "customers" && <p className="text-xs text-muted">Previously erased customers cannot be imported. Only valid rows will be submitted.</p>}
            {fileError && (
              <div role="alert" className="banner banner-err">
                {fileError}
              </div>
            )}

            {parsed && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className={reviewing && !parsed.errors.length && validCount <= 5 ? "sr-only" : "font-semibold text-fg"}>
                    Preview: {validCount} valid {validCount === 1 ? resource.slice(0, -1) : entityPlural}
                    {parsed.errors.length > 0 ? ` · ${parsed.errors.length} issue${parsed.errors.length === 1 ? "" : "s"}` : ""}
                  </span>
                  {parsed.truncated && (
                    <span className="text-warning">Only the first {MAX_CSV_ROWS} CSV rows will be imported.</span>
                  )}
                </div>

                {resource === "products" && parsedProducts && parsedProducts.items.length > 0 && (
                  <div className="min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-sm)] border border-line">
                    <table className="w-full border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-line text-muted [&_th]:font-normal">
                          <th className="px-2.5 py-1.5">Product</th>
                          <th className="px-2.5 py-1.5 text-left">Variants</th>
                          <th className="px-2.5 py-1.5 text-right">Price</th>
                          <th className="px-2.5 py-1.5">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {parsedProducts.items.slice(0, 5).map((p) => (
                          <tr key={p.handle}>
                            <td className="px-2.5 py-3.5 font-normal text-fg">{p.title}{overwrite && <span className="block text-xs text-muted">{p.handle}</span>}</td>
                            <td className="px-2.5 py-1.5 text-left tabular-nums">{p.variantCount}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{p.priceDisplay}</td>
                            <td className="px-2.5 py-3 capitalize"><span aria-hidden className={p.status === "active" ? "mr-1 text-success" : "mr-1 text-muted"}>●</span>{p.status}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {resource === "customers" && parsedCustomers && parsedCustomers.items.length > 0 && (
                  <Disclosure summary="More">
                    {upload}
                  <div className="min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-sm)] border border-line">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-line bg-surface-strong/50 text-muted">
                          <th className="px-2.5 py-1.5">Name</th>
                          <th className="px-2.5 py-1.5">Email</th>
                          <th className="px-2.5 py-1.5">Marketing</th>
                          <th className="px-2.5 py-1.5 text-right">Tags</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {parsedCustomers.items.slice(0, 5).map((c) => (
                          <tr key={c.email}>
                            <td className="px-2.5 py-1.5 font-medium text-fg">{c.displayName}</td>
                            <td className="px-2.5 py-1.5 text-muted">{c.email}</td>
                            <td className="px-2.5 py-1.5">
                              {c.marketingState === "SUBSCRIBED"
                                ? "Subscribed"
                                : c.marketingState === "UNSUBSCRIBED"
                                  ? "Unsubscribed"
                                  : c.marketingState === "NOT_SUBSCRIBED"
                                    ? "Not subscribed"
                                    : "Unchanged"}
                            </td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{c.tagsCount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                    {migration}
                  </Disclosure>
                )}

                {parsed.errors.length > 0 && (
                  <div role="alert" className="banner banner-warn space-y-1 text-xs">
                    <p className="font-semibold">Rows skipped due to validation issues:</p>
                    <ul className="max-h-40 list-disc space-y-0.5 overflow-auto pl-4 wrap-anywhere">
                      {parsed.errors.map((err, i) => (
                        <li key={`${err.row}-${i}`}>
                          Row {err.row} ({err.key}): {err.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {busy && progress && (
              <p role="status" className="text-xs font-medium text-muted">
                Importing {progress.done + 1} of {progress.total}…
              </p>
            )}

            {outcome && (
              <div
                role={outcome.failures.length > 0 ? "alert" : "status"}
                className={`banner space-y-1 text-xs ${outcome.failures.length > 0 ? "banner-warn" : "banner-ok"}`}
              >
                <p className="font-semibold text-fg">
                  Import complete: {outcome.created} created, {outcome.updated} updated, {outcome.skipped} skipped
                  {outcome.pendingApproval > 0 ? `, ${outcome.pendingApproval} awaiting approval` : ""}
                  {outcome.failures.length > 0 ? `, ${outcome.failures.length} failed` : ""}.
                </p>
                {outcome.failures.length > 0 && (
                  <ul className="max-h-40 list-disc space-y-0.5 overflow-auto pl-4 wrap-anywhere">
                    {outcome.failures.map((msg, i) => (
                      <li key={i}>{msg}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {!reviewingCustomers && !reviewing && migration}
          </div>

          <DialogFooter>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => reviewing ? resetState() : handleOpenChange(false)}>
              {reviewing ? "Back" : outcome ? "Close" : "Cancel"}
            </Button>
            <Button
              type="button"
              disabled={busy || validCount === 0 || (resource === "customers" && submittedCount === validCount)}
              onClick={() => void runImport()}
              data-testid="confirm-import-btn"
            >
              {busy
                ? "Importing…"
                : resource === "customers" && outcome && submittedCount ? "Import remaining rows"
                : resource === "customers" ? "Import customers"
                : validCount > 0 && !reviewing
                  ? `Import ${validCount} ${validCount === 1 ? resource.slice(0, -1) : entityPlural}`
                  : `Import ${entityPlural}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
