"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import type { FinanceDispute } from "../../../../../lib/engine-types.ts";
import { disputeProviderLabel } from "../../../../../lib/finance.ts";
import { settingsWrite, type SettingsRetry } from "../../../../../lib/settings-write.ts";

const fields = {
  productDescription: "Product description",
  customerCommunication: "Customer communication",
  shippingCarrier: "Shipping carrier",
  shippingTrackingNumber: "Tracking number",
  refundPolicyDisclosure: "How you shared the refund policy",
  cancellationPolicyDisclosure: "How you shared the cancellation policy",
  uncategorizedText: "Additional evidence",
  shippingDate: "Shipment date",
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

const input = "mt-1 block w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1.5";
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

export function EvidenceForm({ dispute }: { dispute: FinanceDispute }) {
  const adyen = dispute.paymentProvider === "adyen";
  const router = useRouter();
  const retry = useRef<SettingsRetry["current"]>(null);
  const suggested = dispute.suggestedFulfillment;
  const [date, setDate] = useState(suggested?.suggestedShippingDate.slice(0, 10) ?? "");
  const [files, setFiles] = useState<File[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState("");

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
    if (new Set(documents.map(d => d.field)).size !== files.length) return setError("Choose a different category for each file.");
    setError("");
    setReview({ text, documents });
  }

  async function send() {
    if (!review || busy || sent) return;
    setBusy(true);
    setError("");
    try {
      const attachments = await Promise.all(review.documents.map(async ({ field, file }) => ({
        field, filename: file.name, mimeType: file.type, bytes: await base64(file),
      })));
      const body = { ...review.text, shippingDateConfirmed: Boolean(review.text.shippingDate), attachments };
      const path = `/finance/disputes/${encodeURIComponent(dispute.id)}/evidence`;
      const result = await settingsWrite<{ evidenceSentOn: string }>(path, { body }, retry);
      if (result.kind === "ok") {
        setSent(result.data.evidenceSentOn);
        setReview(null);
        setFiles([]);
        router.refresh();
      } else {
        setError(result.kind === "pending" ? result.reason : result.message);
      }
    } catch {
      setError("Unable to prepare the files. Check your attachments and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (sent) return <p role="status">Evidence sent on {new Date(sent).toLocaleString()}</p>;
  return (
    <div className="mt-4 space-y-3 text-[13px]">
      <form method="post" hidden={!!review} className="space-y-3" onSubmit={prepare}>
        {Object.entries(fields).map(([name, label]) => (
          <label key={name} className="block">{label}
            {name === "shippingDate"
              ? <>
                {suggested && <span className="block text-muted">Suggested from the fulfillment record. Edit or clear if the shipment date differs.</span>}
                <input className={input} type="date" name={name} value={date} onChange={e => setDate(e.target.value)} />
              </>
              : name === "shippingCarrier" || name === "shippingTrackingNumber"
                ? <input className={input} name={name} defaultValue={suggested?.[name] ?? ""} />
                : <textarea className={input} name={name} rows={2} />}
          </label>
        ))}
        {date && <label key={date} className="block">
          <input type="checkbox" required /> I confirm that {date} is the actual shipment date.
        </label>}
        <label className="block">Attachments
          <span className="block text-muted">Up to five {adyen ? "PDF or JPEG" : "PDF, PNG or JPEG"} files. {adyen ? "2 MB per PDF, 4 MiB per JPEG" : "4 MiB per file"} and 4.5 MiB total.</span>
          <input className={input} type="file" multiple accept={adyen ? "application/pdf,image/jpeg" : mimeTypes.join(",")} onChange={e => {
            const selected = Array.from(e.target.files ?? []);
            const problem = attachmentProblem(selected, adyen);
            setError(problem);
            if (problem) e.target.value = "";
            setFiles(problem ? [] : selected);
          }} />
        </label>
        {files.map((file, i) => (
          <label key={i} className="block break-words">Category for {file.name}
            <select className={input} name={`type-${i}`} required defaultValue="">
              <option value="">Choose a category</option>
              {Object.entries(documentTypes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        ))}
        <button type="submit" className={BUTTON_PRIMARY}>Review evidence</button>
      </form>
      {review && <section className="space-y-3">
        <h3 className="font-semibold">Review your final submission</h3>
        <dl className="space-y-2">
          {Object.entries(review.text).map(([key, value]) => (
            <div key={key}><dt className="text-muted">{fields[key as keyof typeof fields]}</dt><dd className="whitespace-pre-wrap break-words">{value}</dd></div>
          ))}
          {review.documents.map(({ field, file }) => (
            <div key={field}><dt className="text-muted">{documentTypes[field]}</dt><dd className="break-words">{file.name}</dd></div>
          ))}
        </dl>
        <p>You can submit evidence only once. You cannot edit it after sending.</p>
        <div className="flex flex-wrap gap-2">
          <button className={BUTTON_SECONDARY} disabled={busy} onClick={() => { setError(""); setReview(null); }}>Edit evidence</button>
          <button className={BUTTON_PRIMARY} disabled={busy} onClick={send}>{busy ? "Sending…" : `Confirm and submit to ${disputeProviderLabel(dispute.paymentProvider)}`}</button>
        </div>
      </section>}
      {error && <p role="alert" className="banner banner-err">{error}</p>}
    </div>
  );
}
