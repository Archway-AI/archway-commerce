"use client";

import { Input as SharedInput, Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useEffect, useRef, useState, type ReactNode, type FormEvent } from "react";
import { Card } from "@/components/ui.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Upload, TriangleAlert } from "lucide-react";
import { calendarLabel } from "@/lib/calendar-label.ts";
import { Disclosure, SelectField, SidePanel } from "@archwayai/ui/ui";
import { TitleSlot } from "@/components/frame-page.tsx";
import { LeaveGuard } from "@/components/save-bar.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import type { FinanceDispute } from "../../../../../lib/engine-types.ts";
import { evidenceDueText } from "../../../../../lib/finance.ts";
import { interpretResponse } from "../../../../../lib/settings-write.ts";

const fields = {
  shippingCarrier: "Shipping carrier",
  shippingTrackingNumber: "Tracking number",
  shippingDate: "Ship date",
  productDescription: "Product description",
  customerCommunication: "Customer communication",
  refundPolicyDisclosure: "How you shared the refund policy",
  cancellationPolicyDisclosure: "How you shared the cancellation policy",
  uncategorizedText: "Additional evidence",
};

const documentTypes = {
  receipt: "Receipt",
  shipping_documentation: "Shipping documentation",
  customer_communication: "Customer communication",
  refund_policy: "Refund policy",
  cancellation_policy: "Cancellation policy",
  uncategorized_file: "Other evidence",
  service_documentation: "Service documentation",
  customer_signature: "Customer signature",
};

const input = "mt-1.5 block w-full text-sm rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1.5";
const mimeTypes = ["application/pdf", "image/png", "image/jpeg"];

export function attachmentProblem(files: readonly Pick<File, "size" | "type">[], adyen = false) {
  if (adyen && files.some(file => file.type === "image/png")) return "Choose PDF or JPEG files for Adyen.";
  if (adyen && files.some(file => file.type === "application/pdf" && file.size > 2_000_000)) return "Adyen PDFs must be 2 MB or smaller.";
  if (files.length > 5) return "Choose up to five files.";
  if (files.some(file => !mimeTypes.includes(file.type))) return "Choose PDF, PNG or JPEG files.";
  if (files.some(file => !file.size || file.size > 4 * 1024 * 1024)) return "Each file must be nonempty and at most 4 MiB.";
  if (files.reduce((total, file) => total + file.size, 0) > 4.5 * 1024 * 1024) return "Files must total at most 4.5 MiB.";
  return "";
}

function base64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]!);
    reader.onerror = reader.onabort = () => reject(new Error("Could not read attachment."));
    reader.readAsDataURL(file);
  });
}

type Review = {
  text: Partial<Record<keyof typeof fields, string>>;
  documents: { field: keyof typeof documentTypes; file: File }[];
};

type Submission = { key: string; body: string };
const uncertain = "Trying again sends the same evidence. We do not know if the bank received this. It is not sent twice.";

function useDeadline(dueBy?: string | null) {
  const deadline = dueBy ? Date.parse(dueBy) : Infinity;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!Number.isFinite(deadline) || now >= deadline) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(60000, Math.max(0, deadline - Date.now())));
    return () => clearTimeout(timer);
  }, [deadline, now]);
  return { deadline, now, expired: now >= deadline };
}

export function BeforeDeadline({ dueBy, children, after }: {
  dueBy: string | null; children: ReactNode; after: ReactNode;
}) {
  return useDeadline(dueBy).expired ? after : children;
}

export function DueText({ dueBy }: { dueBy: string }) {
  const { expired, now } = useDeadline(dueBy);
  return <span className="ml-2 text-xs font-normal text-muted">{expired ? "Overdue" : evidenceDueText(dueBy, new Date(now))}</span>;
}

export function EvidenceForm({ dispute, storageKey, notice }: { notice?: ReactNode; dispute: FinanceDispute; storageKey: string }) {
  const adyen = dispute.paymentProvider === "adyen";
  const router = useRouter();
  const { expired, deadline } = useDeadline(dispute.evidenceDueBy);
  const [retry, setRetry] = useState<Submission | null>(null);
  const [volatile, setVolatile] = useState(false);
  const [refusal, setRefusal] = useState("");
  const suggested = dispute.suggestedFulfillment;
  const [date, setDate] = useState(suggested?.suggestedShippingDate.slice(0, 10) ?? "");
  const upload = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState("");
  const [attaching, setAttaching] = useState(false);
  const [categories, setCategories] = useState(new Map<File, string>());
  const [files, setFiles] = useState<File[]>([]);
  const [approvalId, setApprovalId] = useState<string>();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [locked, setLocked] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [sent, setSent] = useState("");

  const [restored, setRestored] = useState<Review | null>(null);
  useEffect(() => {
    queueMicrotask(() => {
      try {
        const saved = sessionStorage.getItem(storageKey);
        if (saved) {
          const request: Submission = JSON.parse(saved);
          const { attachments, ...text } = JSON.parse(request.body);
          delete text.shippingDateConfirmed;
          const documents = attachments.map((item: { field: keyof typeof documentTypes; filename: string; mimeType: string; bytes: string }) => ({
            field: item.field, file: new File([Uint8Array.from(atob(item.bytes), c => c.charCodeAt(0))], item.filename, { type: item.mimeType }),
          }));
          setDate(text.shippingDate ?? "");
          setFiles(documents.map((doc: Review["documents"][number]) => doc.file));
          setRestored({ text, documents });
          setReview({ text, documents });
          setRetry(request);
        }
      } catch {
        setVolatile(true);
      }
    });
  }, [storageKey]);
  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = attachmentProblem(files, adyen);
    if (problem) return setError(problem);
    const data = new FormData(event.currentTarget);
    const text = Object.fromEntries(Object.keys(fields).flatMap(key => {
      const value = String(data.get(key) ?? "").trim();
      return value ? [[key, value]] : [];
    }));
    if (!files.length && !Object.keys(text).length) return setError("Add evidence before continuing.");
    const documents = files.map((file, index) => ({ file, field: data.get("type-" + index) as keyof typeof documentTypes }));
    if (documents.some(doc => !Object.hasOwn(documentTypes, doc.field))) return setError("Choose a category for each file.");
    if (new Set(documents.map(d => d.field)).size !== files.length) return setError("Choose a different category for each file.");
    setError("");
    setReview({ text, documents });
    requestAnimationFrame(() => document.getElementById("evidence-review")?.focus());
  }

  async function send() {
    if (!review || sending.current || sent || locked || (!retry && Date.now() >= deadline)) return;
    sending.current = true;
    let prepared = false;
    setBusy(true);
    setError("");
    setRefusal("");
    try {
      let request = retry;
      if (!request) {
        const attachments = await Promise.all(review.documents.map(async ({ field, file }) => ({
          field, filename: file.name, mimeType: file.type, bytes: await base64(file),
        })));
        if (Date.now() >= deadline) return;
        const body = JSON.stringify({ ...review.text, shippingDateConfirmed: Boolean(review.text.shippingDate), attachments });
        request = { key: crypto.randomUUID(), body };
        try {
          sessionStorage.setItem(storageKey, JSON.stringify(request));
        } catch {
          setVolatile(true);
        }
      }
      prepared = true;
      setRetry(request);
      const response = await fetch(`/api/admin/finance/disputes/${encodeURIComponent(dispute.id)}/evidence`, {
        method: "POST", body: request.body, signal: AbortSignal.timeout(60000),
        headers: { "content-type": "application/json", "idempotency-key": request.key },
      });
      const data = await response.json().catch(() => null);
      if (response.status >= 500 || response.status === 408 || (response.status === 409 && data?.error === "in_progress")) return;
      const result = interpretResponse<{ evidenceSentOn: string }>(response.status, data);
      if (result.kind === "ok" && typeof result.data?.evidenceSentOn === "string" && Number.isFinite(Date.parse(result.data.evidenceSentOn))) {
        setSent(result.data.evidenceSentOn);
        setReview(null);
        setFiles([]);
        router.refresh();
      } else if (result.kind === "pending") {
        setLocked(true);
        setApprovalId(typeof data?.requestId === "string" ? data.requestId : undefined);
        setError(result.reason);
      } else if (result.kind === "error" || result.kind === "conflict") {
        if (retry) {
          // A refused retry says nothing about the first submission, so its exact request must survive.
          setRefusal(result.message.replace(/[.!?]?$/, "."));
          return;
        }
        setError(result.message);
        setDirty(true);
      } else return;
      setRetry(null);
      try { sessionStorage.removeItem(storageKey); } catch { setVolatile(true); }
    } catch {
      // A transport failure leaves the exact request available for replay.
      if (!prepared) setError("Unable to prepare the files. Check your attachments and try again.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function edit() {
    try { sessionStorage.removeItem(storageKey); } catch { setVolatile(true); }
    setRetry(null);
    setRefusal("");
    setDirty(true);
    setReview(null);
  }

  const limits = <span className="block text-muted">Up to five {adyen ? "PDF or JPEG" : "PDF, PNG or JPEG"} files. {adyen ? "2 MB per PDF, 4 MiB per JPEG" : "4 MiB per file"} and 4.5 MiB total.</span>;
  if (sent) return <Card title="Evidence"><p role="status">Evidence sent on {new Date(sent).toLocaleString()}</p></Card>;
  return (
    <div className="space-y-3 text-[13px]">
      <LeaveGuard dirty={!locked && (retry ? volatile : dirty)} />

      {review && (!expired || retry || locked) ? <div role="status" tabIndex={-1} id="evidence-review" className="flex flex-wrap items-center gap-2 rounded-md border border-line p-3">
          <TriangleAlert className="size-4 text-warning" aria-hidden />
          <strong>{locked ? "Awaiting approval" : retry ? "Submission could not be confirmed" : "Review the final evidence"}</strong>
          <p className="text-muted">{locked ? <>An owner needs to approve this evidence. {error !== "Owner review" && error}</> : retry ? uncertain : "You can submit evidence only once. You cannot edit it after sending. This cannot be undone."}</p>
          {approvalId && <Link className="font-medium text-muted underline" href={`/approvals/${encodeURIComponent(approvalId)}`}>View approval request</Link>}
          {(locked || retry) && <button type="button" className={BUTTON_SECONDARY} disabled={busy} onClick={() => window.location.reload()}>Reload case</button>}
        </div> : notice}
      <Card title="Evidence">
      <form key={restored ? "restored" : "initial"} id="evidence" onChange={() => setDirty(true)} method="post" className="space-y-3" onSubmit={prepare}>
        <fieldset disabled={Boolean(review) || expired} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          {Object.entries(fields).filter(([key]) => ["shippingCarrier", "shippingTrackingNumber", "shippingDate", "uncategorizedText"].includes(key)).map(([name, label]) => (
            <div key={name} className={name === "shippingCarrier" || name === "shippingTrackingNumber" ? "min-w-0" : "min-w-0 sm:col-span-2"}>
              <label className="block font-medium [&_input]:font-normal [&_textarea]:font-normal">{label}
                {name === "shippingDate"
                  ? <>
                    <span className="relative block">
                      <SharedInput className={input + " peer"} type="date" name={name} value={date} onChange={e => setDate(e.target.value)} />
                      {date && <span aria-hidden="true" className="pointer-events-none absolute inset-px flex items-center rounded-[var(--radius-sm)] bg-surface px-2 text-sm font-normal peer-focus:hidden">{calendarLabel(date, "UTC")}</span>}
                    </span>
                    {suggested && <span className="mt-1 block text-xs text-muted">Suggested from the order.{!expired && !review && " Change or clear it if the parcel left on another day."}</span>}
                  </>
                  : name === "shippingCarrier" || name === "shippingTrackingNumber"
                    ? <input className={input} name={name} defaultValue={restored ? restored.text[name] ?? "" : suggested?.[name] ?? ""} />
                    : <textarea className={input} name={name} rows={4} defaultValue={restored?.text[name as keyof typeof fields]} />}
              </label>
              {name === "shippingDate" && date && <label key={date} className="mt-3 flex items-center gap-2">
                  <SharedCheckbox required defaultChecked={Boolean(restored?.text.shippingDate)} /> I confirm that {calendarLabel(date, "UTC")} is the actual shipment date.
                </label>}
            </div>
          ))}
        </div>
        <p className="font-medium">Attachments</p>
        {files.map((file, i) => (
          <div key={file.name + file.lastModified + i} className="flex flex-wrap items-center gap-3 border-b border-line pb-3">
            <div className="mr-auto min-w-0 wrap-anywhere">
              <p className="text-sm font-medium">{file.name}</p>
              <p className="text-muted">{Math.ceil(file.size / 1000)} KB</p>
            </div>
            <SelectField className="w-auto! [&_button]:text-[13px]! [&_button]:font-medium!" value={categories.get(file) ?? restored?.documents.find(doc => doc.file === file)?.field ?? ""}
              onValueChange={value => { setCategories(previous => new Map(previous).set(file, value)); setDirty(true); }}
              name={`type-${i}`} placeholder="Choose a category" aria-label={`Category for ${file.name}`}
              options={Object.entries(documentTypes).map(([value, label]) => ({ value, label }))} />
            <button type="button" aria-label={`Remove ${file.name}`} className="font-medium text-muted hover:underline"
              onClick={() => { setFiles(files.filter(item => item !== file)); setDirty(true); setError(""); }}>Remove</button>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON_SECONDARY} onClick={() => { setChosen(""); setError(""); setAttaching(true); }}>
            <Upload className="size-3.5" aria-hidden />{files.length ? "Replace attachments" : adyen ? "Add PDF or JPEG" : "Add PDF, PNG or JPEG"}
          </button>
          {files.length > 0 && <button type="button" className={BUTTON_SECONDARY} onClick={() => { setFiles([]); setDirty(true); }}>Remove attachments</button>}
        </div>
        {limits}
        <Disclosure summary="More" openOnError {...(review && ["productDescription", "customerCommunication", "refundPolicyDisclosure", "cancellationPolicyDisclosure"].some(k => review.text[k as keyof typeof fields]) ? { open: true } : {})}><div className="space-y-2">
          {Object.entries(fields).filter(([key]) => ["productDescription", "customerCommunication", "refundPolicyDisclosure", "cancellationPolicyDisclosure"].includes(key)).map(([key, label]) =>
            <label key={key} className="block font-medium [&_input]:font-normal [&_textarea]:font-normal">{label}<textarea className={input} name={key} rows={2} defaultValue={restored?.text[key as keyof typeof fields]} /></label>)}
        </div></Disclosure>
        </fieldset>
        <p className="text-[13px] text-muted">Include only information needed for this case. Remove unrelated personal details from text and attachments.</p>
        {attaching && <SidePanel title="Attachment checks" onClose={() => setAttaching(false)} footer={<>
          <button type="button" className={BUTTON_SECONDARY} onClick={() => setAttaching(false)}>Cancel</button>
          <button type="button" className={BUTTON_PRIMARY} onClick={() => upload.current?.click()}>Choose files</button>
        </>}>
          {files.length > 0 && <p>Choosing files replaces all current attachments. Invalid files leave your selection unchanged.</p>}
          <label className="block text-[13px] font-medium">{adyen ? "Adyen files" : "Stripe files"}
            <span className={error ? input + " border-danger!" : input}>{chosen || files.map(f => f.name).join(", ") || "Choose files"}</span>
            <input ref={upload} className="sr-only" type="file" multiple accept={adyen ? "application/pdf,image/jpeg" : mimeTypes.join(",")} onChange={e => {
              const selected = Array.from(e.target.files ?? []);
              const problem = attachmentProblem(selected, adyen);
              setChosen(selected.map(f => f.name).join(", ")); setError(problem);
              if (problem) { e.target.value = ""; return; }
              if (!selected.length) return;
              setDirty(true); setAttaching(false); setCategories(new Map()); setFiles(selected);
            }} />
          </label>
          {error && <p role="alert" className="mt-1 text-xs text-danger">{error}</p>}
          {limits}
        </SidePanel>}
        {!review && <TitleSlot><button type="submit" form="evidence" disabled={expired} className={expired || attaching ? BUTTON_SECONDARY : BUTTON_PRIMARY}>{expired ? "Submit evidence" : "Review evidence"}</button></TitleSlot>}
      </form>
      </Card>
      {review && <section className="space-y-3">
        {(!retry && !locked || refusal && !expired) && <button className={BUTTON_SECONDARY + " w-full justify-center"} disabled={busy} onClick={retry ? edit : () => { setError(""); setReview(null); }}>Edit evidence</button>}
        <TitleSlot><button className={locked ? BUTTON_SECONDARY : BUTTON_PRIMARY} disabled={locked || busy || (expired && !retry)} onClick={send}>{locked ? "Submit evidence" : busy ? "Sending…" : retry ? "Try again" : "Confirm and submit"}</button></TitleSlot>
      </section>}

      {expired && !retry && <p role="alert">You cannot submit evidence because the deadline has passed.</p>}
      {retry && refusal && !busy && <p role="alert" className="banner banner-err">{`The retry was not accepted: ${refusal} Wait two minutes and retry the same submission.${expired ? "" : " Edit the evidence only if the bank refused it."}`}</p>}
      {volatile && <p role="alert">This tab cannot keep your evidence and files if you reload or leave this page.</p>}
      {!locked && !attaching && error && <p role="alert" className="banner banner-err">{error}</p>}
    </div>
  );
}
