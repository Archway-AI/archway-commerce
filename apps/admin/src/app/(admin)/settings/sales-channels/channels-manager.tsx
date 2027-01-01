"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Copy, Plus } from "lucide-react";
import { PlainBadge } from "../../../../components/badges.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Switch } from "../../../../components/ui/switch.tsx";
import { buildChannelPayload, channelHint, handleOf, type SalesChannel } from "../../../../lib/channels.ts";

type Banner = { tone: "ok" | "err" | "info"; text: string; linkHref?: string; linkLabel?: string };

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
    await navigator.clipboard?.writeText(path).catch(() => {});
    setBanner({
      tone: "ok",
      text: `Copied the ${label} feed address. Fetch it with your Storefront access token (the X-Shopify-Storefront-Access-Token header or a token parameter).`,
      linkHref: "/settings/archway/api-access",
      linkLabel: "Manage Storefront access token",
    });
  }

  return (
    <div className="space-y-3">
      {banner ? (
        <div role={banner.tone === "err" ? "alert" : "status"} className={`banner banner-${banner.tone}`}>
          <span>{banner.text}</span>
          {banner.linkHref && banner.linkLabel ? (
            <>
              {" "}
              <Link href={banner.linkHref} className="font-medium text-fg underline underline-offset-4">
                {banner.linkLabel}
              </Link>
            </>
          ) : null}
        </div>
      ) : null}
      <section aria-label="Sales channels" className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
        <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs text-muted">
                <th scope="col" className="px-4 py-2 font-medium">Channel</th>
                <th scope="col" className="px-2 py-2 font-medium">Products</th>
                <th scope="col" className="px-2 py-2 font-medium">Active</th>
                <th scope="col" className="px-2 py-2 font-medium">Auto-publish</th>
                <th scope="col" className="px-2 py-2 font-medium"><span className="sr-only">Feed</span></th>
              </tr>
            </thead>
            <tbody>
              {channels.map((channel) => {
                const isStore = channel.kind === "online_store";
                return (
                  <tr key={channel.handle} className="border-b border-line last:border-b-0">
                    <td className="min-w-0 px-4 py-3">
                      <p className="font-medium text-fg">{channel.name} {!channel.enabled ? <PlainBadge label="Inactive" /> : null}</p>
                      <p className="break-words text-xs text-muted">
                        {isStore ? (storefrontDomain ? `Storefront at ${storefrontDomain}` : "Storefront domain: Not set") : channelHint(channel.kind)}
                      </p>
                      {isStore ? <Link href="/settings/sales-channels/preferences" className="text-xs font-medium text-fg underline underline-offset-4">Preferences</Link> : null}
                    </td>
                    <td className="px-2 py-3 align-top tabular-nums">{channel.publishedProductCount}</td>
                    <td className="px-2 py-3 align-top">
                      <Switch
                        aria-label={`${channel.name} active`}
                        checked={channel.enabled}
                        // The storefront stays up whatever this says; the switch is for the feed channels.
                        disabled={!canEdit || isStore || busy === channel.handle}
                        onCheckedChange={(enabled) => void toggle(channel, { enabled })}
                      />
                    </td>
                    <td className="px-2 py-3 align-top">
                      <Switch
                        aria-label={`${channel.name} auto-publish`}
                        checked={channel.autoPublish}
                        // Online Store stays auto-published so existing storefront products cannot be hidden in bulk.
                        disabled={!canEdit || isStore || busy === channel.handle}
                        onCheckedChange={(next) => void toggle(channel, { autoPublish: next })}
                      />
                      <p className="mt-1 max-w-[14rem] text-xs text-muted">
                        {isStore ? "Always on for the Online Store." : channel.autoPublish ? "Includes all active products unless explicitly unpublished." : "Lists only explicitly published products."}
                      </p>
                    </td>
                    <td className="px-2 py-3 text-right align-top">
                      {channel.feed ? (
                        <Button type="button" variant="ghost" size="sm" onClick={() => void copy(channel.feed!.csv, channel.name)} aria-label={`Copy ${channel.name} feed address`}>
                          <Copy className="size-3.5" aria-hidden /> Copy feed URL
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <p className="text-xs text-muted">
        With auto-publish on, new products reach the channel unless you unpublish them. With it off, a product reaches the channel only when you publish it. Feed URLs authenticate with{" "}
        <code className="font-mono text-fg">X-Shopify-Storefront-Access-Token</code>:{" "}
        <Link href="/settings/archway/api-access" className="font-medium text-fg underline underline-offset-4">
          manage Storefront access token
        </Link>
        .
      </p>
      {canEdit ? (
        <Button type="button" variant="outline" onClick={() => { setAdding(true); setFormError(null); }}>
          <Plus className="size-4" aria-hidden /> Add custom channel
        </Button>
      ) : null}
      <ModalDialog open={adding} onClose={() => setAdding(false)} title="Add custom channel">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Channel name</span>
            <input className={inputCls} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Kiosk app" />
            {name.trim() ? <span className="mt-1 block text-xs text-muted">Handle: {handleOf(name) || "-"}</span> : null}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={autoPublish} onCheckedChange={setAutoPublish} aria-label="Auto-publish new products" /> Auto-publish products to this channel
          </label>
          {formError ? <p role="alert" className="text-sm text-danger">{formError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setAdding(false)}>Cancel</Button>
            <Button type="submit" disabled={busy === "new"}>Add channel</Button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}
