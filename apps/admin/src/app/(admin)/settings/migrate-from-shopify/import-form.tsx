"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import type { ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

type Mode = "shopify" | "files";
export type ImportJob = {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "interrupted";
  mode: Mode;
  dryRun: boolean;
  stage: string;
  completed: number;
  total: number | null;
  createdAt: string;
  updatedAt: string;
};

const FILE_TYPES = [
  ["products", "Products"], ["customers", "Customers"], ["discounts", "Discounts"], ["orders", "Orders"],
  ["orderTransactions", "Order transactions"], ["giftCards", "Gift cards"], ["inventory", "Inventory"],
  ["redirects", "URL redirects"], ["bulk", "Shopify bulk JSONL"],
] as const;

const ACTIVE = new Set<ImportJob["status"]>(["queued", "running"]);
const fieldClass = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg";
const secondaryClass = "rounded-[var(--radius-sm)] border border-line-strong px-3 min-h-8 py-1 text-sm font-medium text-fg hover:bg-surface-strong";
type Report = { json: { counts: Record<string, Record<string, number>> }; text: string };

type ProfilePreview = {
  profile: Record<string, unknown>;
  plan: { method: string; path: string; fields: string[] }[];
  review: {
    currencyCode: string;
    taxesIncluded: boolean;
    definitions: { ownerType: string; namespace: string; key: string; type: string }[];
    segments: string[];
    webhooks: { topic: string; format: string }[];
  };
  skipped: string[];
  checklist: string[];
};

function downloadFile(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SettingsPreview({ preview }: { preview: ProfilePreview }) {
  const { profile, plan, review, checklist, skipped } = preview;
  return (
    <Card title="Store settings preview">
      <div className="space-y-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p role="status">{plan.length ? `${plan.length} proposed changes` : "Settings already match"}. No changes have been applied.</p>
          <button type="button" className={secondaryClass} onClick={() => downloadFile("store-profile.json", JSON.stringify(profile, null, 2), "application/json")}>
            Download store-profile.json
          </button>
        </div>
        <p className="text-muted">
          Keep this file private. It can include your shop address and contact details. Review the file with your administrator before applying it through the store profile CLI.
        </p>
        {plan.length > 0 && <details>
          <summary className="cursor-pointer font-medium">Proposed changes</summary>
          <ul className="divide-y divide-line">
            {plan.map((step, index) => <li key={index} className="break-words py-2">
              <code>{step.method} {step.path}</code>
              <p className="text-muted">{step.fields.join(", ")}</p>
            </li>)}
          </ul>
        </details>}
        <details>
          <summary className="cursor-pointer font-medium">Review separately</summary>
          <p className="mt-2">Source currency {review.currencyCode}. Prices {review.taxesIncluded ? "include" : "exclude"} tax.</p>
          <p>{review.definitions.length} metafield definitions, {review.segments.length} customer segments and {review.webhooks.length} webhooks.</p>
          <ul className="mt-2 list-disc space-y-1 break-words pl-5">
            {review.definitions.map((item, index) => <li key={`field-${index}`}>{item.ownerType} · {item.namespace}.{item.key} ({item.type})</li>)}
            {review.segments.map((name, index) => <li key={`segment-${index}`}>Segment · {name}</li>)}
            {review.webhooks.map((hook, index) => <li key={`hook-${index}`}>{hook.topic} ({hook.format}) · Verify destination</li>)}
          </ul>
        </details>
        {skipped.length > 0 && <div className="banner banner-warn">
          <p className="font-medium">Settings to check</p>
          <ul className="list-disc pl-5">{skipped.map((item) => <li key={item}>{item}</li>)}</ul>
        </div>}
        <div>
          <h3 className="font-medium">Before switching stores</h3>
          <ol className="mt-2 list-decimal space-y-1 pl-5">{checklist.map((item) => <li key={item}>{item}</li>)}</ol>
        </div>
      </div>
    </Card>
  );
}

async function loadJobs() {
  const result = await callAdminApi<{ jobs: ImportJob[] }>("/import-jobs");
  if (!result.ok || !result.data) throw new Error(result.error ?? "Could not load import progress.");
  return result.data.jobs;
}

export function ImportForm({ initialJobs, focus }: {
  initialJobs: ImportJob[];
  focus?: "products" | "customers" | undefined;
}) {
  const [mode, setMode] = useState<Mode>(focus ? "files" : "shopify");
  const [useClient, setUseClient] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [jobs, setJobs] = useState(initialJobs);
  const [preview, setPreview] = useState<ProfilePreview | null>(null);
  const [report, setReport] = useState<{ id: string; data: Report } | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);
  const retryKey = useRef<string | null>(null);
  const hasActive = jobs.some((job) => ACTIVE.has(job.status));

  useEffect(() => {
    if (!hasActive) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await loadJobs();
        if (!cancelled) {
          setJobs(next);
          setProgressError(null);
        }
      } catch {
        if (!cancelled) setProgressError("Could not refresh import progress. Retrying.");
      } finally {
        if (!cancelled) timer = setTimeout(() => void refresh(), 1500);
      }
    }
    timer = setTimeout(() => void refresh(), 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [hasActive]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const settings = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "profile";
    const values = new FormData(form);
    setPreview(null);
    const dryRun = values.has("dryRun");
    const idempotencyKey = retryKey.current ?? crypto.randomUUID();
    setBusy(true);
    setFeedback(null);
    try {
      let body: unknown;
      if (mode === "shopify") {
        const auth = useClient ? { clientId: values.get("clientId"), clientSecret: values.get("clientSecret") } : { accessToken: values.get("accessToken") };
        const connection = { shopDomain: values.get("shopDomain"), ...auth };
        if (settings) {
          const result = await callAdminApi<ProfilePreview>("/import-jobs/store-profile", { method: "POST", body: connection });
          if (result.ok && result.data?.profile) setPreview(result.data);
          else setFeedback({ kind: "error", message: result.error ?? "Could not preview store settings." });
          return;
        }
        body = { mode, dryRun, ...connection };
      } else {
        const parts = await Promise.all(FILE_TYPES.map(async ([kind]) => {
          const files = values.getAll(kind).filter((file): file is File => typeof file !== "string" && file.size > 0);
          return [kind, await Promise.all(files.map((file) => file.text()))] as const;
        }));
        const files = Object.fromEntries(parts.filter(([, list]) => list.length > 0));
        if (!Object.keys(files).length) {
          setFeedback({ kind: "error", message: "Choose at least one Shopify export file." });
          return;
        }
        body = { mode, dryRun, files };
      }
      retryKey.current = idempotencyKey;
      const result = await callAdminApi<{ id: string }>("/import-jobs", { method: "POST", body, idempotencyKey });
      if (result.pending) {
        retryKey.current = idempotencyKey;
        setFeedback({ kind: "pending", ...result.pending });
      } else if (!result.ok || !result.data) {
        if (result.status !== 409 || result.data && "code" in result.data && result.data.code === "idempotency_conflict") retryKey.current = null;
        setFeedback({ kind: "error", message: result.error ?? "Could not start the import." });
      } else {
        const { id } = result.data;
        const now = new Date().toISOString();
        const queued: ImportJob = { id, mode, dryRun, status: "queued", stage: "queued", completed: 0, total: null, createdAt: now, updatedAt: now };
        setJobs((jobs) => [queued, ...jobs.filter((job) => job.id !== id)]);
        setFeedback({ kind: "ok", message: dryRun ? "Preview queued." : "Import queued." });
        retryKey.current = null;
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not submit the import. Try again." });
    } finally {
      for (const name of ["accessToken", "clientSecret"]) {
        const field = form.elements.namedItem(name);
        if (field instanceof HTMLInputElement) field.value = "";
      }
      setBusy(false);
    }
  }

  async function readReport(id: string) {
    setProgressError(null);
    try {
      const result = await callAdminApi<Report>(`/import-jobs/${id}/report`);
      if (!result.ok || !result.data) {
        setProgressError(result.error ?? "Could not load the report.");
        return;
      }
      setReport({ id, data: result.data });
    } catch {
      setProgressError("Could not load the report.");
    }
  }

  function download(format: "json" | "txt") {
    if (!report) return;
    const text = format === "json" ? JSON.stringify(report.data.json, null, 2) : report.data.text;
    const type = format === "json" ? "application/json" : "text/plain";
    downloadFile(`shopify-import-${report.id}.${format}`, text, type);
  }

  const fileTypes = focus ? [
    ...FILE_TYPES.filter(([kind]) => kind === focus), ...FILE_TYPES.filter(([kind]) => kind !== focus),
  ] : FILE_TYPES;

  return (
    <div className="space-y-6">
      <Card title="Import source">
        <form className="space-y-4" onSubmit={submit} onChange={() => setPreview(null)}>
          <fieldset disabled={busy} className="space-y-4">
            <label className="block max-w-sm space-y-1 text-sm font-medium">
              <span>Source</span>
              <NativeSelect
                className={fieldClass}
                value={mode}
                onChange={(event) => { setMode(event.target.value as Mode); retryKey.current = null; setFeedback(null); }}
              >
                <option value="shopify">Shopify Admin API</option>
                <option value="files">Export files</option>
              </NativeSelect>
            </label>
            {mode === "shopify" ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="space-y-1 text-sm font-medium">
                  <span>Shopify store domain</span>
                  <input name="shopDomain" placeholder="store.myshopify.com" spellCheck={false} className={fieldClass} required />
                </label>
                <label className="space-y-1 text-sm font-medium">
                  <span>Authentication</span>
                  <NativeSelect className={fieldClass} value={useClient ? "client" : "token"} onChange={(e) => setUseClient(e.target.value === "client")}>
                    <option value="token">Admin API access token</option>
                    <option value="client">Dev Dashboard client credentials</option>
                  </NativeSelect>
                </label>
                {useClient ? <>
                  <label className="space-y-1 text-sm font-medium">
                    <span>Client ID</span>
                    <input name="clientId" autoComplete="off" spellCheck={false} className={fieldClass} required />
                  </label>
                  <label className="space-y-1 text-sm font-medium">
                    <span>Client secret</span>
                    <input type="password" name="clientSecret" autoComplete="off" className={fieldClass} required />
                  </label>
                </> : (
                  <label className="space-y-1 text-sm font-medium sm:col-span-2">
                    <span>Shopify Admin API access token</span>
                    <input type="password" name="accessToken" autoComplete="off" className={fieldClass} required />
                  </label>
                )}
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {fileTypes.map(([kind, label]) => (
                  <label key={kind} className="min-w-0 space-y-1 text-sm font-medium">
                    <span>{label}</span>
                    <input type="file" name={kind} accept={kind === "bulk" ? ".jsonl" : ".csv,text/csv"} multiple className={fieldClass} />
                  </label>
                ))}
              </div>
            )}
            <label className="flex items-center gap-2 text-sm font-medium">
              <input type="checkbox" name="dryRun" defaultChecked />
              Preview changes only
            </label>
            <button
              type="submit"
              className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
            >
              {busy ? "Submitting…" : feedback?.kind === "pending" ? "Continue after approval" : "Start import"}
            </button>
            {mode === "shopify" && (
              <button type="submit" value="profile" className={`${secondaryClass} ml-3`}>Preview store settings</button>
            )}
          </fieldset>
          {feedback?.kind === "pending" ? (
            <div role="status" className="banner banner-warn">
              <p className="font-medium">Submitted for approval</p>
              <p className="mt-0.5 text-xs">{feedback.reason}</p>
              <p className="mt-0.5 text-xs">After approval, submit the same source to continue.</p>
              <Link href={`/approvals/${feedback.requestId}`} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs underline">
                Open approval request
              </Link>
            </div>
          ) : <GovernedFeedback feedback={feedback} />}
        </form>
      </Card>

      {preview && <SettingsPreview preview={preview} />}

      <Card title="Recent imports">
        {progressError && <p role="alert" className="mb-3 text-sm text-danger">{progressError}</p>}
        {jobs.length === 0 ? (
          <p className="text-sm text-muted">No import jobs yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {jobs.map((job) => (
              <li key={job.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium">{job.dryRun ? "Preview" : "Import"} · {job.mode === "shopify" ? "Shopify Admin API" : "Export files"}</p>
                  <p className="text-xs text-muted"><time dateTime={job.createdAt}>{job.createdAt.slice(0, 16).replace("T", " ")} UTC</time></p>
                  {job.status === "running" && (
                    <p role="status" className="text-xs text-muted">
                      {job.total === null ? job.stage.replaceAll("_", " ") : `${job.completed} of ${job.total} records processed`}
                    </p>
                  )}
                  {(job.status === "failed" || job.status === "interrupted") && (
                    <p className="text-xs text-muted">Submit the same source again to retry.</p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <StatusBadge label={job.status} tone={job.status === "completed" ? "success" : job.status === "failed" ? "danger" : "neutral"} />
                  {(job.status === "completed" || job.status === "failed") && (
                    <button type="button" className={secondaryClass} onClick={() => void readReport(job.id)}>View report</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {report && (
        <Card title="Import report" actions={<button type="button" className={secondaryClass} onClick={() => setReport(null)}>Close</button>}>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs text-fg">{report.data.text}</pre>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={secondaryClass} onClick={() => download("json")}>Download JSON</button>
            <button type="button" className={secondaryClass} onClick={() => download("txt")}>Download text</button>
          </div>
        </Card>
      )}
    </div>
  );
}
