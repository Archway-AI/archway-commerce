"use client";

// Settings > Domains: an owner connects a domain of their own, proves it with a TXT record, and disconnects it. The DNS records themselves are shown by the page; this adds the actions beside them. A domain serves the store, and gets its HTTPS
// certificate, only once it is verified.
import { DialogFooter } from "@archwayai/ui/ui";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { Field, SectionCard, dangerButton, inputClass, primaryButton, secondaryButton } from "../../../../components/settings-screen.tsx";
import type { DomainsView } from "../../../../lib/settings-types.ts";
import { settingsWrite, type SettingsRetry } from "../../../../lib/settings-write.ts";

type DomainRow = DomainsView["domains"][number];
type Notice = { text: string; error: boolean } | null;
type Added = { host: string; challenge: { name: string; value: string }; records: { type: string; name: string; value: string | null }[] };

/** What the owner typed, as a host name, or null when it is not one. The engine applies the full rules (reserved names, punycode, other shops). */
export function hostInput(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
  return /^(?=.{3,253}$)(?:[a-z0-9\u00a1-\uffff](?:[a-z0-9\u00a1-\uffff-]{0,61}[a-z0-9\u00a1-\uffff])?\.)+[a-z\u00a1-\uffff][a-z0-9\u00a1-\uffff-]*[a-z0-9\u00a1-\uffff]$/.test(host) ? host : null;
}

export function DomainManager({ domains, isOwner, connectOnly = false, detail = false }: { detail?: boolean; connectOnly?: boolean; domains: readonly DomainRow[]; isOwner: boolean }) {
  const router = useRouter();
  const addRetry = useRef<SettingsRetry["current"]>(null);
  const verifyRetry = useRef<SettingsRetry["current"]>(null);
  const removeRetry = useRef<SettingsRetry["current"]>(null);
  const [connecting, setConnecting] = useState(false);
  const [host, setHost] = useState("");
  const [added, setAdded] = useState<Added | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [verdicts, setVerdicts] = useState<Record<string, string>>({});
  const waiting = domains.filter((d) => !d.verified && d.challenge);
  const removable = domains.filter((d) => d.removable);

  function closeConnect() {
    setConnecting(false);
    setAdded(null);
    setHost("");
    setFormError(null);
  }

  async function connect(event: React.FormEvent) {
    event.preventDefault();
    const name = hostInput(host);
    if (!name) return setFormError("Enter a domain such as shop.example.com, without https:// or a path.");
    setBusy("connect");
    setFormError(null);
    try {
      const result = await settingsWrite<Added>("/domains", { body: { host: name } }, addRetry);
      if (result.kind === "ok") {
        setAdded(result.data);
        router.refresh();
      } else setFormError(result.kind === "pending" ? "Awaiting approval." : result.message);
    } finally {
      setBusy(null);
    }
  }

  async function verify(name: string) {
    setBusy(`verify:${name}`);
    setNotice(null);
    try {
      const result = await settingsWrite<{ verified: boolean; message?: string }>(`/domains/${encodeURIComponent(name)}/verify`, { body: {} }, verifyRetry);
      if (result.kind !== "ok") return setNotice({ text: result.kind === "pending" ? "Awaiting approval." : result.message, error: result.kind !== "pending" });
      if (result.data.verified) {
        setVerdicts((v) => ({ ...v, [name]: "" }));
        setNotice({ text: `${name} passed verification at ${new Date().toUTCString()}.`, error: false });
      } else setVerdicts((v) => ({ ...v, [name]: result.data.message ?? "The verification record was not found yet." }));
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function remove(name: string) {
    setBusy(`remove:${name}`);
    setNotice(null);
    try {
      const result = await settingsWrite(`/domains/${encodeURIComponent(name)}`, { method: "DELETE" }, removeRetry);
      if (result.kind === "ok") router.replace("/settings/domains");
      setNotice(result.kind === "ok" ? { text: `${name} was removed.`, error: false } : { text: result.kind === "pending" ? "Awaiting approval." : result.message, error: result.kind !== "pending" });
      router.refresh();
    } finally {
      setRemoving(null);
      setBusy(null);
    }
  }

  if (!isOwner && waiting.length === 0) return null;
  if (detail && !waiting.length && !removable.length && !notice) return null;
  const controls = (
    <>
      {connectOnly && isOwner && <TitleSlot><button type="button" className={primaryButton} onClick={() => setConnecting(true)}>Connect domain</button></TitleSlot>}
      {detail && isOwner && <TitleSlot>
        {removable.map(d => <button key={d.host} type="button" disabled={busy !== null} className={secondaryButton} onClick={() => setRemoving(d.host)}>Remove</button>)}
        {waiting.map(d => <button key={d.host} type="button" disabled={busy !== null} className={primaryButton} onClick={() => void verify(d.host)}>{busy ? "Checking…" : "Check again"}</button>)}
      </TitleSlot>}
      {notice && <p role={notice.error ? "alert" : "status"} className={`text-sm ${notice.error ? "text-danger" : "text-fg"}`}>{notice.text}</p>}
      {!isOwner && <p role="status" className="text-xs text-muted">Only a store owner can connect, verify or remove a domain.</p>}

      {waiting.filter(d => !detail || verdicts[d.host]).map((d) => (
        <div key={d.host} className="mt-3" data-testid={`verify-${d.host}`}>
          {!detail && <p className="break-words text-sm font-medium text-fg">{d.host}</p>}
          {!detail && <p className="mt-1 text-xs text-muted">Add this TXT record at your DNS host, and the CNAME or ALIAS record listed under DNS records. Then verify.</p>}
          {!detail && <dl className="mt-2 grid gap-1 text-xs sm:grid-cols-[4rem_1fr]">
            <dt className="text-muted">Type</dt><dd className="font-mono">TXT</dd>
            <dt className="text-muted">Host name</dt><dd className="break-all font-mono">{d.challenge!.name}</dd>
            <dt className="text-muted">Value</dt><dd className="break-all font-mono">{d.challenge!.value}</dd>
          </dl>}
          {verdicts[d.host] && <p role="status" className="mt-2 text-xs text-warning">{verdicts[d.host]}</p>}
          {!detail && d.checkedAt && !verdicts[d.host] && <p className="mt-2 text-xs text-muted">Last checked {new Date(d.checkedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}.</p>}
          {!detail && isOwner && (
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" disabled={busy !== null} className={primaryButton} onClick={() => void verify(d.host)}>{busy === `verify:${d.host}` ? "Checking…" : "Check again"}</button>
              {d.removable && <button type="button" disabled={busy !== null} className={secondaryButton} onClick={() => setRemoving(d.host)}>Remove</button>}
            </div>
          )}
        </div>
      ))}

      {!detail && isOwner && removable.filter((d) => d.verified || !d.challenge).length > 0 && (
        <ul className="mt-3 divide-y divide-line text-sm" aria-label="Connected domains you can remove">
          {removable.filter((d) => d.verified || !d.challenge).map((d) => (
            <li key={d.host} className="flex items-center justify-between gap-2 py-2">
              <span className="min-w-0 break-words">{d.host}</span>
              {d.removable && <button type="button" disabled={busy !== null} className={secondaryButton} onClick={() => setRemoving(d.host)}>Remove</button>}
            </li>
          ))}
        </ul>
      )}

      <ModalDialog open={connecting} onClose={closeConnect} title="Connect existing domain">
        {added ? (
          <div className="space-y-3 [--aui-dialog-pad:1.25rem] text-sm" data-testid="connect-instructions">
            <p>Add these records at the company that hosts your DNS for <span className="font-medium break-all">{added.host}</span>, then choose Check again. DNS changes can take a while to spread.</p>
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full table-fixed text-left text-xs">
              <thead><tr className="border-b border-line text-muted"><th scope="col" className="w-16 py-1 font-medium">Type</th><th scope="col" className="py-1 font-medium">Host name</th><th scope="col" className="py-1 font-medium">Value</th></tr></thead>
              <tbody className="font-mono">
                <tr><td className="py-1.5 align-top">TXT</td><td className="break-all py-1.5 align-top">{added.challenge.name}</td><td className="break-all py-1.5 align-top">{added.challenge.value}</td></tr>
                {added.records.map((r) => <tr key={r.type}><td className="py-1.5 align-top">{r.type}</td><td className="break-all py-1.5 align-top">{r.name}</td><td className="break-all py-1.5 align-top">{r.value ?? "Ask your platform operator"}</td></tr>)}
              </tbody>
            </table>
            </div>
            <p className="text-xs text-muted">The TXT record proves the domain is yours. Without it the domain does not serve your store.</p>
            <DialogFooter><button type="button" className={primaryButton} onClick={closeConnect}>Done</button></DialogFooter>
          </div>
        ) : (
          <form onSubmit={(e) => void connect(e)} className="space-y-3 [--aui-dialog-pad:1.25rem]" aria-label="Connect existing domain">
            <Field label="Domain" htmlFor="connect-domain" hint="For example shop.example.com" error={formError}>
              <input id="connect-domain" className={inputClass} value={host} onChange={(e) => setHost(e.target.value)} autoComplete="off" spellCheck={false} placeholder="shop.example.com" disabled={busy === "connect"} />
            </Field>
            <DialogFooter>
              <button type="button" className={secondaryButton} onClick={closeConnect}>Cancel</button>
              <button type="submit" className={primaryButton} disabled={busy === "connect" || !host.trim()}>{busy === "connect" ? "Connecting…" : "Connect"}</button>
            </DialogFooter>
          </form>
        )}
      </ModalDialog>

      <ModalDialog open={removing !== null} onClose={() => setRemoving(null)} title="Remove domain">
        <div className="space-y-3 [--aui-dialog-pad:1.25rem] text-sm">
          {domains.some(d => d.host === removing && d.primary) && <p>This is the primary domain. Links to this address will stop working.</p>}
          <p><span className="font-medium break-all">{removing}</span> stops serving your store and loses its HTTPS certificate. Your store address and your other domains are not changed.</p>
          <DialogFooter>
            <button type="button" className={secondaryButton} onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" disabled={busy !== null} className={dangerButton} onClick={() => removing && void remove(removing)}>{busy?.startsWith("remove:") ? "Removing…" : "Remove domain"}</button>
          </DialogFooter>
        </div>
      </ModalDialog>
    </>
  );
  return detail || connectOnly ? controls : <SectionCard title="Verification">{controls}</SectionCard>;
}
