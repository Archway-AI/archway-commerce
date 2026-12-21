"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { createdCollectionRedirect } from "../../../../lib/collections-nav.ts";

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";
const slug = (t: string) => t.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export function CollectionForm({ returnTo = "/collections" }: { returnTo?: string }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [handle, setHandle] = useState("");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    if (!title.trim()) return setFeedback({ kind: "error", message: "Enter a title for the collection." });
    setBusy(true);
    try {
      const res = await callAdminApi<{ id?: string; collection?: { id?: string } }>("/collections", { method: "POST", body: { title: title.trim(), handle: handle.trim() || slug(title) }, idempotencyKey: `ui-collection-${crypto.randomUUID()}` });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "We couldn't create the collection." });
      else router.push(createdCollectionRedirect(res.data, returnTo));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <Card title="Title">
        <label className="block text-xs font-medium text-muted" htmlFor="collection-title">Title</label>
        <input id="collection-title" className={FIELD} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Summer collection" />
        <label className="mt-3 block text-xs font-medium text-muted" htmlFor="collection-handle">URL handle</label>
        <input id="collection-handle" className={FIELD} value={handle} onChange={(e) => setHandle(e.target.value)} placeholder={slug(title) || "summer-collection"} />
      </Card>
      <div className="flex justify-end">
        <button type="submit" disabled={busy} data-archway-action="cm.collection.create" className={BUTTON_PRIMARY}>Save collection</button>
      </div>
    </form>
  );
}
