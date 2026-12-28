"use client";

import { ConditionsCard, type CollectionType } from "../[id]/conditions-card.tsx";
import { rowsToRuleSet, type ConditionRow } from "../../../../lib/inv/collection-rules.ts";
import { StatusBadge } from "@/components/inv-ui/status-badge.tsx";
import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";
import { collectionChannelSummary, fromPublishDateInput } from "../../../../lib/collection-save.ts";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { createdCollectionRedirect } from "../../../../lib/collections-nav.ts";

const FIELD = "mt-1.5 w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";
const slug = (t: string) => t.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export function CollectionForm({ returnTo = "/collections" }: { returnTo?: string }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [handle, setHandle] = useState("");
  const [details, setDetails] = useState({ description: "", date: "", seoTitle: "", seoDescription: "", image: "", alt: "" });
  const fileInput = useRef<HTMLInputElement>(null);
  const scheduled = collectionChannelSummary(fromPublishDateInput(details.date)).status === "scheduled";
  const [type, setType] = useState<CollectionType>("manual");
  const [rows, setRows] = useState<ConditionRow[]>([]);
  const [matchAll, setMatchAll] = useState(true);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [createdHref, setCreatedHref] = useState("");
  const dirty = type === "smart" || Boolean(title || handle || Object.values(details).some(Boolean));
  const [created, setCreated] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);

  async function upload(file: File) {
    if (busy || created) return;
    setBusy(true);
    setFeedback(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch("/api/admin/media/upload", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok || !result?.url) {
        setFeedback({ kind: "error", message: result?.error || "Could not upload image." });
        return;
      }
      setDetails(previous => ({ ...previous, image: result.url }));
    } catch {
      setFeedback({ kind: "error", message: "Could not upload image." });
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || created) return;
    setFeedback(null);
    const rules = type === "smart" ? rowsToRuleSet(rows, matchAll) : null;
    if (rules && !rules.ok) {
      setProblems(rules.problems);
      return setFeedback({ kind: "error", message: rules.message });
    }
    const publishDate = fromPublishDateInput(details.date);
    if (details.date && !publishDate) return setFeedback({ kind: "error", message: "Enter a UTC date and time as YYYY-MM-DD HH:MM." });
    if (details.alt && !details.image.trim()) return setFeedback({ kind: "error", message: "Add the image URL for this alt text." });
    if (!title.trim()) return setFeedback({ kind: "error", message: "Enter a title for the collection." });
    setBusy(true);
    try {
      const res = await callAdminApi<{ id?: string; version?: number; collection?: { id?: string } }>("/collections", { method: "POST", body: {
        title: title.trim(), handle: handle.trim() || slug(title),
        ...(details.description && { description: details.description }),
        ...(publishDate && { publishDate }),
        ...(details.image.trim() && { image: { src: details.image.trim(), altText: details.alt.trim() || null } }),
        ...((details.seoTitle.trim() || details.seoDescription.trim()) && {
          seo: { title: details.seoTitle.trim() || null, description: details.seoDescription.trim() || null },
        }),
      }, idempotencyKey: `ui-collection-${crypto.randomUUID()}` });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "We couldn't create the collection." });
      else {
        setCreated(true);
        const href = createdCollectionRedirect(res.data, returnTo);
        if (rules) {
          const { id, version } = res.data ?? {};
          setCreatedHref(href);
          if (!id || version === undefined) {
            setFeedback({ kind: "error", message: "Could not confirm the collection version. Conditions were not sent." });
            return;
          }
          const result = await callAdminApi(`/collections/${encodeURIComponent(id)}/rules`, {
            method: "PUT", body: { expectedVersion: version, ruleSet: rules.ruleSet },
          });
          if (result.pending) return setFeedback({ kind: "pending", ...result.pending });
          if (!result.ok) return setFeedback({ kind: "error", message: result.error ?? "Could not confirm the conditions." });
          setCreatedHref("");
        }
        router.push(href);
      }
    } finally {
      setBusy(false);
    }
  }

  function field(name: keyof typeof details, label: string, type = "text") {
    return <label className="block text-[13px] font-medium [&_input]:font-normal [&_textarea]:font-normal">{label}
      <input className={FIELD} type={type} placeholder={name === "date" ? "Publish immediately" : undefined} value={details[name]} onChange={e => setDetails({ ...details, [name]: e.target.value })} />
    </label>;
  }

  return (
    <form id="new-collection" onSubmit={submit}>
      <LeaveGuard dirty={dirty && !created} />
      <TitleSlot>
        <Link href={returnTo} className={BUTTON_SECONDARY}>Cancel</Link>
        <button type="submit" form="new-collection" disabled={busy || created} data-archway-action="cm.collection.create" className={BUTTON_PRIMARY}>Save</button>
      </TitleSlot>
      {createdHref && <p className="text-sm">The collection was created. <Link className="underline" href={createdHref}>Check its conditions</Link> before trying again.</p>}
      <GovernedFeedback feedback={feedback} />
      <fieldset disabled={busy || created} className="grid min-w-0 gap-4 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-4">
          <Card title="Collection">
            <label className="block text-[13px] font-medium [&_input]:font-normal [&_textarea]:font-normal" htmlFor="collection-title">Title</label>
            <input id="collection-title" className={FIELD} value={title} onChange={e => setTitle(e.target.value)} />
            <label className="mt-3 block text-[13px] font-medium [&_input]:font-normal [&_textarea]:font-normal">Description
              <textarea rows={5} className={FIELD} value={details.description} onChange={e => setDetails({ ...details, description: e.target.value })} />
            </label>
          </Card>
          <section className="rounded-lg border border-line bg-surface">
            <ConditionsCard creating type={type} rows={rows} matchAll={matchAll} problems={problems}
              onType={setType} onRows={next => { setRows(next); setProblems({}); }} onMatchAll={setMatchAll} />
          </section>
          <Card title="Products in this collection">
            <p className="text-[13px] text-muted">Save the collection before choosing products.</p>
          </Card>
          <Card title="Search results">
            <div className="space-y-3">
              {field("seoTitle", "Page title")}
              {field("seoDescription", "Meta description")}
              <label className="block text-[13px] font-medium [&_input]:font-normal [&_textarea]:font-normal" htmlFor="collection-handle">Web address
                <input id="collection-handle" className={FIELD} value={handle} onChange={e => setHandle(e.target.value)} placeholder={slug(title) || "summer-collection"} />
              </label>
            </div>
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="Publishing">
            <div className="mb-3 flex items-center justify-between text-sm">
              Online store
              <StatusBadge label={scheduled ? "Scheduled" : "Active"} tone={scheduled ? "info" : "success"} />
            </div>
            {field("date", "Publish date (UTC)")}
            <p className="mt-1.5 text-[13px] text-dim">Set a later date to hide the collection until then.</p>
          </Card>
          <Card title="Image">
            <div className="space-y-3">
              {/^https:\/\/\S+$/.test(details.image.trim()) && (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="aspect-video w-full rounded-[var(--radius-sm)] object-cover" referrerPolicy="no-referrer" src={details.image.trim()} alt={details.alt} />
              )}
              {field("alt", "Alt text")}
              <input ref={fileInput} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif,image/avif" onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void upload(file);
              }} />
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={BUTTON_SECONDARY} onClick={() => fileInput.current?.click()}>Upload image</button>
                {details.image && <button type="button" className="text-[13px] font-medium text-muted" onClick={() => setDetails({ ...details, image: "", alt: "" })}>Remove image</button>}
              </div>
              <p className="text-[13px] text-muted">Uploads save immediately. Cancel keeps the file.</p>
              {field("image", "Image address", "url")}
              {details.image && !details.image.trim().startsWith("https://") && <p className="text-xs text-danger">Use an HTTPS image address to save.</p>}
            </div>
          </Card>
          <Card title="Theme template">
            <select aria-label="Theme template" disabled className={FIELD}><option>Default collection</option></select>
          </Card>
        </div>
      </fieldset>
    </form>
  );
}
