"use client";

import { TriangleAlert } from "lucide-react";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { FileField } from "../../../../components/file-field.tsx";
import { Disclosure } from "@archwayai/ui/ui";
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useEffect, useRef, useState } from "react";
import { SidePanel } from "@archwayai/ui/ui";
import type { FormEvent } from "react";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import Link from "next/link";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import type { ActionFeedback } from "../../../../components/governed-notice.tsx";
import { SectionCard, dangerButton, primaryButton } from "../../../../components/settings-screen.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { SettingsSelect } from "../../../../components/settings-select.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { relativeDate } from "../../../../lib/relative.ts";
import { formatDateShort } from "../../../../lib/format.ts";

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

const NO_FILES = "Choose at least one Shopify export file.";
const ACTIVE = new Set<ImportJob["status"]>(["queued", "running"]);
const fieldClass = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg";
const secondaryClass = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-[13px] font-medium text-fg hover:bg-surface-strong";
type ReportItem = { kind: string; action: string; ref: string; detail?: string; warnings?: string[] };
export type Report = { json: { items?: ReportItem[]; dryRun: boolean; checklist: string[]; counts: Record<string, Record<string, number>> }; text: string };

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

function SettingsPreview({ preview, onClose }: { preview: ProfilePreview; onClose: () => void }) {
  const { profile, plan, review, checklist, skipped } = preview;
  const shop = profile.shop as { name?: string; ianaTimezone?: string } | undefined;
  return (
    <SidePanel title="Shopify store profile" onClose={onClose} footer={
        <div className="flex w-full gap-2">
          <button type="button" className={secondaryClass} onClick={onClose}>Close</button>
          <button type="button" className={`${primaryButton} font-medium!`} onClick={() => downloadFile("store-profile.json", JSON.stringify(profile, null, 2), "application/json")}>
            Download profile
          </button>
        </div>
    }>
      <div className="space-y-4 text-[13px]">
        <dl className="space-y-2 [&_dt]:text-muted">
          <div className="flex justify-between gap-2"><dt>Store</dt><dd className="break-all">{shop?.name ?? "Not known"}</dd></div>
          <div className="flex justify-between gap-2"><dt>Currency</dt><dd>{review.currencyCode}</dd></div>
          <div className="flex justify-between gap-2"><dt>Time zone</dt><dd className="break-all">{shop?.ianaTimezone ?? "Not known"}</dd></div>
        </dl>
        <p className="text-muted">Download a preview of the store profile.</p>
        <p role="status" className="text-xs text-muted">{plan.length ? `${plan.length} proposed changes. ` : ""}No changes have been applied. Keep this file private. It can include your shop address and contact details.</p>
        <div className="space-y-2">
          <Disclosure summary="For developers">
            <p>Prices {review.taxesIncluded ? "include" : "exclude"} tax.</p>
            <h3 className="mt-2 font-medium">Before switching stores</h3>
            <ol className="mt-2 list-decimal space-y-1 pl-5">{checklist.map((item) => <li key={item}>{item}</li>)}</ol>
          </Disclosure>
          <label className="block font-medium">Apply
            <textarea rows={2} className={`mt-1.5 resize-none font-mono! text-[13px]! font-normal ${fieldClass}`} readOnly value="node scripts/store-profile.ts apply store-profile.json" />
          </label>
          <p className="text-xs text-muted">Review this file with your administrator first. Applying it writes to the configured store.</p>
        </div>
        {plan.length > 0 && <div>
          <h3 className="font-medium">Proposed changes</h3>
          <ul className="divide-y divide-line">
            {plan.map((step, index) => <li key={index} className="break-words py-2">
              <code>{step.method} {step.path}</code>
              <p className="text-muted">{step.fields.join(", ")}</p>
            </li>)}
          </ul>
        </div>}
        <div className="text-xs text-muted">
          <ul className="mt-2 list-disc space-y-1 break-words pl-5">
            {review.definitions.map((item, index) => <li key={`field-${index}`}>{item.ownerType} · {item.namespace}.{item.key} ({item.type})</li>)}
            {review.segments.map((name, index) => <li key={`segment-${index}`}>Segment · {name}</li>)}
            {review.webhooks.map((hook, index) => <li key={`hook-${index}`}>{hook.topic} ({hook.format}) · Verify destination</li>)}
          </ul>
        </div>
        {skipped.length > 0 && <div className="banner banner-warn">
          <p className="font-medium">Settings to check</p>
          <ul className="list-disc pl-5">{skipped.map((item) => <li key={item}>{item}</li>)}</ul>
        </div>}
      </div>
    </SidePanel>
  );
}

async function loadJobs() {
  const result = await callAdminApi<{ jobs: ImportJob[] }>("/import-jobs");
  if (!result.ok || !result.data) throw new Error(result.error ?? "Could not load import progress.");
  return result.data.jobs;
}

export function ImportForm({ initialJobs, focus }: {
  initialJobs: ImportJob[] | null;
  focus?: "products" | "customers" | undefined;
}) {
  const [mode, setMode] = useState<Mode>(focus ? "files" : "shopify");
  const [useClient, setUseClient] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [jobs, setJobs] = useState(initialJobs ?? []);
  const [preview, setPreview] = useState<ProfilePreview | null>(null);
  const [dirty, setDirty] = useState(false);
  const [dryRun, setDryRun] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [retry, setRetry] = useState(false);
  const locked = useRef(false);
  const source = useRef<HTMLFormElement>(null);
  const confirmed = useRef(false);
  const request = useRef<{ body: unknown; idempotencyKey: string } | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);

  const activeJobs = jobs.filter((job) => ACTIVE.has(job.status));
  const hasActive = activeJobs.length > 0;

  const [refreshKey, refreshNow] = useState(0);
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
  }, [hasActive, refreshKey]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    const form = event.currentTarget;
    const settings = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "profile";
    if (!settings && !dryRun && !confirmed.current && !request.current) {
      setConfirm(true);
      return;
    }
    confirmed.current = false;
    locked.current = true;
    const values = new FormData(form);
    setPreview(null);

    const idempotencyKey = request.current?.idempotencyKey ?? crypto.randomUUID();
    setBusy(true);
    setFeedback(null);
    try {
      let body: unknown;
      if (request.current) body = request.current.body;
      else if (mode === "shopify") {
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
          setFeedback({ kind: "error", message: NO_FILES });
          return;
        }
        body = { mode, dryRun, files };
      }
      request.current = { body, idempotencyKey };
      const result = await callAdminApi<{ id: string }>("/import-jobs", { method: "POST", body, idempotencyKey, signal: AbortSignal.timeout(60000) });
      if (result.pending) {
        setRetry(true);
        setFeedback({ kind: "pending", ...result.pending });
      } else if (!result.ok || !result.data?.id) {
        const uncertain = retry || !result.status || result.ok || result.status === 408 || result.status >= 500 || (result.status === 409 && /in.progress|being run/i.test(result.error ?? ""));
        if (!uncertain) request.current = null;
        setRetry(uncertain);
        setFeedback({ kind: "error", message: uncertain ? "This run may have started. Check recent imports or retry the same request." : result.error ?? "Could not start the import." });
      } else {
        const { id } = result.data;
        const now = new Date().toISOString();
        const queued: ImportJob = { id, mode, dryRun, status: "queued", stage: "queued", completed: 0, total: null, createdAt: now, updatedAt: now };
        setJobs((jobs) => [queued, ...jobs.filter((job) => job.id !== id)]);
        setFeedback({ kind: "ok", message: dryRun ? "Preview queued." : "Import queued." });
        request.current = null;
        setRetry(false);
        setDirty(false);
        form.reset();
        setDryRun(true);
        for (const input of form.querySelectorAll<HTMLInputElement>("input[type=password],input[type=file]")) input.value = "";
      }
    } catch {
      setRetry(!!request.current);
      setFeedback({ kind: "error", message: request.current ? "This run may have started. Try again with the same request." : "Could not read the source. Try again." });
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  const sourceLabel = "flex flex-col gap-1.5 text-[13px] font-medium [&_button]:font-normal [&_input]:font-normal";
  const visible = new Set([focus, "products", "customers", "orders"]);
  const fileField = ([kind, label]: typeof FILE_TYPES[number]) => (
    <FileField key={kind} label={label} name={kind} accept={kind === "bulk" ? ".jsonl" : ".csv,text/csv"} multiple />
  );

  const [discard, setDiscard] = useState(false);
  const [switchSource, setSwitchSource] = useState(false);
  function openFiles() {
    setSwitchSource(false);
    setMode("files");
    setDirty(false);
    setPreview(null);
    setFeedback(null);
  }
  function resetFiles() {
    setDiscard(false);
    setMode("shopify");
    setDirty(false);
    setDryRun(true);
    setRetry(false);
    request.current = null;
    setFeedback(null);
  }
  function closeFiles() {
    if (busy || confirm) return;
    if (dirty || retry) setDiscard(true);
    else resetFiles();
  }

  const actions = (
      <div className={mode === "files" ? "flex w-full justify-end gap-2" : "flex flex-wrap gap-3"}>
        {mode === "files" && <button type="button" className={secondaryClass} onClick={closeFiles} disabled={busy}>Cancel</button>}
        <button form="import-source" type="submit" disabled={busy} className={dryRun ? "rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-[13px] font-medium text-on-primary disabled:opacity-50" : dangerButton}>
          {busy ? "Submitting…" : feedback?.kind === "pending" ? "Continue after approval" : retry ? "Try again with the same request" : dryRun ? "Start preview" : "Start import"}
        </button>
        {mode === "shopify" && !retry && (
          <button form="import-source" type="submit" disabled={busy} value="profile" className={secondaryClass}>Preview store settings</button>
        )}
      </div>
  );
  const sourceForm = (
    <form id="import-source" ref={source} className="mt-4 space-y-4" onSubmit={submit} onChange={event => {
      setDirty(true);
      setPreview(null);
      if (event.target instanceof HTMLInputElement && event.target.files?.length && feedback?.kind === "error" && feedback.message === NO_FILES) setFeedback(null);
    }}>
      <fieldset disabled={busy || retry} className="min-w-0 space-y-4">
        {mode === "shopify" ? (
          <div className="grid gap-4">
            <label className={sourceLabel}>
              <span>Shopify store domain</span>
              <input name="shopDomain" placeholder="store.myshopify.com" spellCheck={false} className={fieldClass} required />
            </label>
            <label className={sourceLabel}>
              <span>Authentication</span>
              <SettingsSelect aria-label="Authentication" disabled={busy || retry} value={useClient ? "client" : "token"} onValueChange={value => { setUseClient(value === "client"); setPreview(null); }}>
                <option value="token">Admin API access token</option>
                <option value="client">Dev Dashboard client credentials</option>
              </SettingsSelect>
            </label>
            {useClient ? <>
              <label className={sourceLabel}>
                <span>Client ID</span>
                <input name="clientId" autoComplete="off" spellCheck={false} className={fieldClass} required />
              </label>
              <label className={sourceLabel}>
                <span>Client secret</span>
                <input type="password" name="clientSecret" autoComplete="off" className={fieldClass} required />
              </label>
            </> : (
              <label className={sourceLabel}>
                <span>Shopify Admin API access token</span>
                <input type="password" name="accessToken" autoComplete="off" className={fieldClass} required />
              </label>
            )}
          </div>
        ) : (
          <div className="grid gap-3 [&_label]:space-y-1.5 [&_label]:text-[13px] [&_label>span:last-child]:text-sm">
            {FILE_TYPES.filter(([kind]) => visible.has(kind)).map(fileField)}
            <Disclosure summary="More files">
              <div className="grid gap-3">{FILE_TYPES.filter(([kind]) => !visible.has(kind)).map(fileField)}</div>
            </Disclosure>
          </div>
        )}
        <label className="flex items-center gap-2 text-sm">
          <SharedCheckbox name="dryRun" checked={dryRun} onCheckedChange={selectedValue => setDryRun(selectedValue === true)} />
          Preview changes only
        </label>
      </fieldset>
      {!dryRun && <p className="text-sm text-danger">This writes imported records to your store and can change existing data.</p>}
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
      {mode === "shopify" && actions}
    </form>
  );

  return (
    <div className="space-y-6">
      <LeaveGuard dirty={dirty || retry} description="Leaving clears your source and any retry details. A submitted run may still finish." />
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Start import?" danger busy={busy}
        description="This can create or update products, customers, orders, transactions, discounts, gift cards, inventory and redirects in this store from the supplied data. Existing values can change."
        confirmLabel="Start import" onConfirm={() => {
          setConfirm(false);
          confirmed.current = true;
          source.current?.requestSubmit();
          confirmed.current = false;
        }} />
      {hasActive && (
        <Card title="Import status" actions={<button type="button" className={secondaryClass} onClick={() => refreshNow(key => key + 1)}>Refresh</button>}>
          <p role="status" className="rounded-lg border border-line p-3 text-sm">{activeJobs.every(job => job.dryRun) ? "Preview in progress" : "Import in progress"}</p>
          <ul aria-live="polite" className="divide-y divide-line">
            {activeJobs.map(job => (
              <li key={job.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <div>
                  <p>{job.dryRun ? "Preview" : "Import"} · {formatDateShort(job.createdAt, "UTC")} {job.createdAt.slice(11, 16)} UTC</p>
                  <p className="text-xs text-muted">{job.total === null ? job.stage.replaceAll("_", " ") : `${job.completed} of ${job.total} records processed`}</p>
                </div>
                <Link className="text-[13px] font-medium underline" href={`/settings/migrate-from-shopify/${job.id}`}>View progress</Link>
                <StatusBadge tone="neutral" label={job.status === "running" ? "Running" : "Queued"} />
              </li>
            ))}
          </ul>
        </Card>
      )}
      {progressError && <p role="alert" className="text-sm text-danger">{progressError}</p>}
      <Card title="Import source">
        <label className={sourceLabel}>
          <span>Source</span>
          <SettingsSelect
            aria-label="Source" disabled={busy || retry || mode === "files"}
            value={mode}
            onValueChange={() => dirty ? setSwitchSource(true) : openFiles()}
          >
            <option value="shopify">Shopify Admin API</option>
            <option value="files">Export files</option>
          </SettingsSelect>
        </label>
        {mode === "shopify" && sourceForm}
      </Card>
      {mode === "files" && (
        <SidePanel title="Import from Shopify files" onClose={closeFiles} footer={actions}>
          {sourceForm}
        </SidePanel>
      )}
      <ConfirmDialog open={switchSource} onOpenChange={setSwitchSource} title="Switch to files?"
        description="This clears the store connection fields you entered." confirmLabel="Switch to files" onConfirm={openFiles} />
      <ConfirmDialog open={discard} onOpenChange={setDiscard} title="Discard import source?"
        description="This clears the selected files and any retry details. A submitted run may still finish."
        confirmLabel="Discard source" danger onConfirm={resetFiles} />

      {preview && <SettingsPreview preview={preview} onClose={() => setPreview(null)} />}

      <SectionCard title="Recent imports">
        {jobs.length === 0 ? (
          <p className="text-sm text-muted">{initialJobs === null ? "Recent imports are unavailable. Reload to check before starting another run." : "No import jobs yet."}</p>
        ) : (
          <div className="settings-rows">
            <div className="hidden grid-cols-[16%_29%_1fr] gap-3 border-b border-line px-4 py-2 text-xs text-dim sm:grid">
              <span>Started</span><span>What</span><span>Status</span>
            </div>
            <ul className="divide-y divide-line">
            {jobs.map((job) => (
              <li key={job.id} className="grid items-center gap-2 px-4 py-3 sm:grid-cols-[16%_29%_1fr] sm:gap-3">
                <time className="text-sm" dateTime={job.createdAt}>
                  <span title={job.createdAt} className="whitespace-nowrap">{relativeDate(job.createdAt)}</span>
                </time>
                <div className="min-w-0 space-y-1">
                  <p className="text-sm">{job.mode === "shopify" ? (job.dryRun ? "Preview, all data" : "Import, all data") : (job.dryRun ? "Preview, export files" : "Import, export files")}</p>
                  {job.status === "running" && (
                    <p role="status" className="text-xs text-muted">
                      {job.total === null ? job.stage.replaceAll("_", " ") : `${job.completed} of ${job.total} records processed`}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {job.status === "failed" || job.status === "interrupted" ? (
                    <div>
                      <p className="flex items-center gap-1.5 text-[13px] text-danger"><span aria-hidden className="size-1.5 rounded-full bg-current" />{job.status === "failed" ? "Failed" : "Interrupted"}</p>
                      <p className="text-[13px] text-muted">Submit the same source again to try again.</p>
                    </div>
                  ) : <StatusBadge label={job.status} tone={job.status === "completed" ? "success" : "neutral"} />}
                  {(job.status === "completed" || job.status === "failed") && (
                    <Link className="text-[13px] font-medium underline" href={`/settings/migrate-from-shopify/${job.id}`}>View report</Link>
                  )}
                </div>
              </li>
            ))}
            </ul>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

function ImportFindings({ items, names }: { items: ReportItem[]; names: Record<string, string> }) {
  const [selected, setSelected] = useState<string | null>(null);
  const findings = new Map<string, { label: string; reason: string; rows: string[] }>();
  for (const item of items) {
    const outcome = item.action === "skip" ? "skipped" : item.action === "error" ? "failed" : null;
    const reasons = [...new Set([outcome && item.detail, ...(item.warnings ?? [])].filter(Boolean))];
    if (outcome && !reasons.length) reasons.push("Review the source data.");
    for (const reason of reasons) {
      if (!reason) continue;
      const key = JSON.stringify([item.kind, outcome, reason]);
      const label = (names[item.kind] ?? item.kind).toLowerCase();
      const explanation = reason === "this customer was redacted (privacy request); nothing is imported over it"
        ? "This customer’s details were erased on request. The import leaves them erased."
        : reason.charAt(0).toUpperCase() + reason.slice(1);
      const group = findings.get(key) ?? { label: `${label} ${outcome ?? "to check"}`, reason: explanation, rows: [] as string[] };
      group.rows.push(item.ref);
      findings.set(key, group);
    }
  }
  const active = selected ? findings.get(selected) : null;
  return <>
    <SectionCard title="Settings to check">
      <SummaryList>
        {[...findings].map(([key, group]) => <SummaryRow key={key}
          label={`${group.rows.length.toLocaleString("en-US")} ${group.rows.length === 1 ? group.label.replace(/s /, " ") : group.label}`}
          value={group.reason}
          aside={<button type="button" className="whitespace-nowrap font-medium text-fg underline" onClick={() => setSelected(key)}>See rows</button>} />)}
        <SummaryRow label="Check market currencies" value="Check the market before switching" aside={<Link className="font-medium text-fg underline" href="/markets">Markets</Link>} />
      </SummaryList>
    </SectionCard>
    {active && <SidePanel title="Rows to check" onClose={() => setSelected(null)}>
      <p>{active.reason}</p>
      <ul className="mt-3 divide-y divide-line">{active.rows.map((ref, i) => <li className="break-words py-2" key={i}>{ref}</li>)}</ul>
    </SidePanel>}
  </>;
}

export function ImportResult({ job, report }: { job: ImportJob; report: Report }) {
  const { counts, checklist } = report.json;
  const names: Record<string, string> = {
    product: "Products", customer: "Customers", order: "Orders", discount: "Discounts", inventory: "Inventory",
    redirect: "Redirects", giftCard: "Gift cards", productMetafield: "Product custom fields",
  };
  const columns = [
    ["create", "New"], ["update", "Changed"], ["skip", "Skipped"],
    ["unchanged", "Unchanged"], ["error", "Errors"], ["pending_approval", "Awaiting approval"],
  ] as const;
  const visibleColumns = columns.filter(([key], index) => index < 3 || Object.values(counts).some(row => row[key]));
  function download(format: "json" | "txt") {
    const text = format === "json" ? JSON.stringify(report.json, null, 2) : report.text;
    downloadFile(`shopify-import-${job.id}.${format}`, text, format === "json" ? "application/json" : "text/plain");
  }
  return <div className="space-y-5 text-sm">
    <TitleSlot>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={secondaryClass} onClick={() => download("txt")}>Download report</button>
        {job.dryRun && job.status === "completed" && (
          <Link href="/settings/migrate-from-shopify" className={secondaryClass} title="Provide your files or credentials again and clear Preview changes only to write records.">Set up import</Link>
        )}
      </div>
    </TitleSlot>
    {job.dryRun && <div role="status" className="flex items-start gap-3 rounded-lg border border-line bg-hover px-4 py-3">
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <strong className="font-medium">This is a preview</strong>
        <span className="text-[13px] text-muted">{job.status === "completed" ? "Preview complete. Nothing in your store has changed. Set up import returns to setup without writing records." : "Nothing in your store has changed."}</span>
      </div>
    </div>}
    {job.status === "failed" && <p role="alert" className="banner banner-err">The run failed. Review the report before trying again.</p>}
    <SectionCard title={job.dryRun ? "What would be imported" : "Import results"}>
      <div className="settings-rows min-w-0 max-w-full overflow-x-auto">
        <table className="block w-full text-right text-sm sm:table sm:[&_td]:px-4 sm:[&_td]:py-3 sm:[&_th]:px-4 sm:[&_th]:py-3">
          <thead className="hidden text-xs text-dim sm:table-header-group [&_th]:font-normal"><tr>
            <th className="p-2 text-left font-medium">Data</th><th className="p-2 font-medium">In Shopify</th>
            {visibleColumns.map(([action, label]) => <th key={action} className="p-2 font-medium">{label}</th>)}
          </tr></thead>
          <tbody className="block sm:table-row-group">{Object.entries(counts).map(([kind, row]) => <tr key={kind} className="grid grid-cols-2 border-t border-line sm:table-row">
            <th className="col-span-2 p-2 text-left font-medium sm:font-normal">{names[kind] ?? kind.replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2")}</th>
            <td className="p-2 text-left tabular-nums sm:text-right"><span className="block text-xs text-muted sm:hidden">In Shopify</span>{Object.values(row).reduce((sum, n) => sum + n, 0).toLocaleString("en-US")}</td>
            {visibleColumns.map(([action, label]) => <td className="p-2 text-left tabular-nums sm:text-right" key={action}>
              <span className="block text-xs text-muted sm:hidden">{label}</span>{(row[action] ?? 0).toLocaleString("en-US")}
            </td>)}
          </tr>)}</tbody>
        </table>
      </div>
    </SectionCard>
    <ImportFindings items={report.json.items ?? []} names={names} />
    <SectionCard title="Before you switch stores">
      <SummaryList>
        <SummaryRow label="Connect payments" value="Saved cards do not move. Never copy card numbers." href="/settings/payments" />
        <SummaryRow label="Point your domain here" value="Add the DNS records" href="/settings/domains" />
      </SummaryList>
      <ul className="space-y-1 text-[13px] text-muted">{checklist.map(item => <li key={item}>{item}</li>)}</ul>
    </SectionCard>
    {(!job.dryRun || job.status !== "completed") && <Link href="/settings/migrate-from-shopify" className="text-[13px] underline">Return to import source</Link>}
    <Disclosure summary="For developers">
      <button type="button" className={secondaryClass} onClick={() => download("json")}>Download JSON</button>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words text-xs text-fg">{report.text}</pre>
    </Disclosure>
  </div>;
}
