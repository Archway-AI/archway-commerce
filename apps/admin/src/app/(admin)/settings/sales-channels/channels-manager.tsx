"use client";

import { EditorPanel } from "../../../../components/editor-panel.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Disclosure, DialogFooter } from "@archwayai/ui/ui";
import { Plus } from "lucide-react";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { PlainBadge } from "../../../../components/badges.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Switch } from "../../../../components/ui/switch.tsx";
import { buildChannelPayload, channelHint, handleOf, type SalesChannel } from "../../../../lib/channels.ts";

type Banner = { tone: "ok" | "err" | "info"; text: string };

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none";

/** Settings > Sales channels: every channel the catalog can be published to, with its switches and feed address. */
export function ChannelsManager({ initialChannels, storefrontDomain, canEdit }: { initialChannels: SalesChannel[]; storefrontDomain: string | null; canEdit: boolean }) {
  const router = useRouter();
  const [channels, setChannels] = useState(initialChannels);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [autoPublish, setAutoPublish] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  async function send(path: string, method: "POST" | "PATCH", body: unknown): Promise<{ channel?: SalesChannel | undefined; error?: string; pending?: boolean }> {
    try {
      const res = await fetch(path, { method, headers: { "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => null)) as { channel?: SalesChannel; error?: string; userErrors?: { message: string }[] } | null;
      if (res.status === 202) return { pending: true };
      if (!res.ok) return { error: json?.userErrors?.[0]?.message ?? json?.error ?? "Could not save the channel." };
      return { channel: json?.channel };
    } catch {
      return { error: "Could not reach the Commerce engine. Try again." };
    }
  }

  async function toggle(channel: SalesChannel, patch: { enabled?: boolean; autoPublish?: boolean }) {
    setBusy(channel.handle);
    setBanner(null);
    const result = await send(`/api/admin/channels/${encodeURIComponent(channel.handle)}`, "PATCH", patch);
    setBusy(null);
    if (result.error) return setBanner({ tone: "err", text: result.error });
    if (result.pending) return setBanner({ tone: "info", text: "Change sent for approval." });
    if (result.channel) setChannels((prev) => prev.map((c) => (c.handle === channel.handle ? result.channel! : c)));
    router.refresh();
  }

  async function add() {
    const built = buildChannelPayload(name, autoPublish);
    if (!built.ok) return setFormError(built.error);
    setBusy("new");
    setFormError(null);
    const result = await send("/api/admin/channels", "POST", built.body);
    setBusy(null);
    if (result.error) return setFormError(result.error);
    setAdding(false);
    setName("");
    if (result.pending) setBanner({ tone: "info", text: "New channel sent for approval." });
    else if (result.channel) {
      setChannels((prev) => [...prev, result.channel!]);
      setBanner({ tone: "ok", text: `Added ${result.channel.name}.` });
    }
    router.refresh();
  }

  async function copy(path: string, label: string) {
    try {
      await navigator.clipboard.writeText(path);
    } catch {
      setBanner({ tone: "err", text: "Could not copy the feed address. Check your clipboard permissions and try again." });
      return;
    }
    setBanner({ tone: "ok", text: `Copied the ${label} feed address. Fetch it with your Storefront access token.` });
  }

  return (
    <EditorPanel title="Sales channels" back="/settings/apps" busy={!!busy || adding} footer={<Button variant="secondary" disabled={!!busy || adding} onClick={() => router.push("/settings/apps")}>Done</Button>}>
      {banner ? <div role={banner.tone === "err" ? "alert" : "status"} className={`banner banner-${banner.tone}`}>{banner.text}</div> : null}
      <section aria-label="Sales channels" >
        <ul className="space-y-4">
          {channels.map((channel) => (
            <li key={channel.handle}>
              <SectionCard title={channel.kind === "online_store" ? "Online store" : channel.name}
                actions={<>
                  {channel.kind === "online_store" && <Link href="/settings/sales-channels/preferences" className="rounded-md border border-line px-3 py-1.5 text-sm">Preferences</Link>}
                  {channel.feed && (
                    <Button type="button" variant="outline" size="sm" onClick={() => void copy(channel.feed!.csv, channel.name)} aria-label={`Copy ${channel.name} feed address`}>
                      Copy feed URL
                    </Button>
                  )}
                </>}>
                <dl className="grid grid-cols-[1fr_auto] gap-3 text-sm text-muted">
                  <dt>Status</dt><dd className="text-right"><PlainBadge tone={channel.enabled ? "success" : "neutral"} label={channel.enabled ? "Active" : "Inactive"} /></dd>
                  <dt>Publish new products</dt><dd className="text-right text-fg">{channel.autoPublish ? "On" : "Off"}</dd>
                </dl>
              </SectionCard>
            </li>
          ))}
        </ul>
      </section>
      <Disclosure summary="More">
        <div className="space-y-4 py-3 text-sm">
          {channels.map((channel) => {
            const isStore = channel.kind === "online_store";
            return (
              <section key={channel.handle} aria-label={channel.name} className="space-y-2">
                <strong>{isStore ? "Online store" : channel.name}</strong>
                <p>{isStore ? storefrontDomain ?? "Storefront domain not set" : channelHint(channel.kind)}</p>
                {isStore && <Link href="/settings/domains" className="underline">View domains</Link>}
                <p>{channel.publishedProductCount} products</p>
                <div className="flex justify-between">Active
                  <Switch aria-label={`${channel.name} active`} checked={channel.enabled} disabled={!canEdit || isStore || !!busy}
                    onCheckedChange={(enabled) => void toggle(channel, { enabled })} />
                </div>
                <div className="flex justify-between">Auto-publish
                  <Switch aria-label={`${channel.name} auto-publish`} checked={channel.autoPublish} disabled={!canEdit || isStore || !!busy}
                    onCheckedChange={(next) => void toggle(channel, { autoPublish: next })} />
                </div>
                <p className="text-xs text-muted">
                  {isStore ? "Always on for the online store." : channel.autoPublish ? "Includes all active products unless explicitly unpublished." : "Lists only explicitly published products."}
                </p>
              </section>
            );
          })}
          {canEdit && (
            <Button type="button" variant="outline" onClick={() => { setAdding(true); setFormError(null); }}>
              <Plus className="size-4" aria-hidden /> Add custom channel
            </Button>
          )}
          {channels.some(channel => channel.feed) && <Disclosure summary="For developers">
            Fetch the feed with your Storefront access token in the X-Shopify-Storefront-Access-Token header.
          </Disclosure>}
        </div>
      </Disclosure>
      <ModalDialog open={adding} onClose={() => setAdding(false)} title="Add custom channel">
        <form className="space-y-3 [--aui-dialog-pad:1.25rem]" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Channel name</span>
            <input className={inputCls} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Kiosk app" />
            {name.trim() ? <span className="mt-1 block text-xs text-muted">Handle: {handleOf(name) || "-"}</span> : null}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={autoPublish} onCheckedChange={setAutoPublish} aria-label="Auto-publish new products" /> Auto-publish products to this channel
          </label>
          {formError ? <p role="alert" className="text-sm text-danger">{formError}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAdding(false)}>Cancel</Button>
            <Button type="submit" disabled={busy === "new"}>Add channel</Button>
          </DialogFooter>
        </form>
      </ModalDialog>
    </EditorPanel>
  );
}
