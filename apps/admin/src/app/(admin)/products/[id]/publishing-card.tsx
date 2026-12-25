"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { card } from "../../../../components/inv-ui/styles.ts";
import { Button } from "../../../../components/ui/button.tsx";
import { Checkbox } from "../../../../components/ui/checkbox.tsx";
import { publishingChanges, publishedSummary, type ProductChannel } from "../../../../lib/channels.ts";

/** Sales channels: which channels this product is published to (Shopify's Publishing card). A product is on every channel until it is unpublished from one. */
export function PublishingCard({ productId, channels, canEdit }: { productId: string; channels: ProductChannel[]; canEdit: boolean }) {
  const router = useRouter();
  const [saved, setSaved] = useState(channels);
  const [desired, setDesired] = useState<Record<string, boolean>>(() => Object.fromEntries(channels.map((c) => [c.handle, c.published])));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const changes = publishingChanges(saved, desired);

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/products/${encodeURIComponent(productId)}/channels`, {
        method: "PUT", headers: { "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ channels: changes }),
      });
      const json = (await res.json().catch(() => null)) as { channels?: ProductChannel[]; error?: string; userErrors?: { message: string }[] } | null;
      if (res.status === 202) return setMessage({ tone: "ok", text: "Change sent for approval." });
      if (!res.ok) return setMessage({ tone: "err", text: json?.userErrors?.[0]?.message ?? json?.error ?? "Could not update publishing." });
      if (json?.channels) {
        setSaved(json.channels);
        setDesired(Object.fromEntries(json.channels.map((c) => [c.handle, c.published])));
      }
      setMessage({ tone: "ok", text: "Publishing updated." });
      router.refresh();
    } catch {
      setMessage({ tone: "err", text: "Could not reach the Commerce engine. Try again." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={`${card} divide-y divide-line`} aria-label="Sales channels">
      <div className="px-4 py-3">
        <h3 className="text-sm font-semibold text-fg">Publishing</h3>
        <p className="text-xs text-muted">{publishedSummary(saved)}</p>
      </div>
      <ul className="divide-y divide-line">
        {saved.map((channel) => (
          <li key={channel.handle} className="flex items-center gap-3 px-4 py-2.5">
            <Checkbox
              id={`publish-${channel.handle}`}
              checked={desired[channel.handle] ?? channel.published}
              disabled={!canEdit || saving}
              onCheckedChange={(checked) => setDesired((prev) => ({ ...prev, [channel.handle]: checked === true }))}
            />
            <label htmlFor={`publish-${channel.handle}`} className="flex-1 text-sm text-fg">
              {channel.name}
              {!channel.enabled ? <span className="ml-2 text-xs text-muted">(channel inactive)</span> : null}
            </label>
          </li>
        ))}
      </ul>
      {canEdit ? (
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <p role={message?.tone === "err" ? "alert" : "status"} className={`text-xs ${message?.tone === "err" ? "text-danger" : "text-muted"}`}>{message?.text ?? ""}</p>
          <Button type="button" size="sm" disabled={saving || changes.length === 0} onClick={() => void save()}>Save publishing</Button>
        </div>
      ) : null}
    </section>
  );
}
