"use client";

// Settings > Archway Commerce > Agentic commerce: the agent platforms this store has approved to sign UCP requests (src/ucp/platforms.ts). Register one
// with its profile address and public keys, or revoke it. Both are governed writes, so an agent's request waits for an owner.
import { SidePanel } from "@archwayai/ui/ui";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { LeaveGuard } from "../../../../../components/save-bar.tsx";
import { useRef, useState, type FormEvent } from "react";
import { Field, TextInput } from "../../../../../components/settings-kit.tsx";
import { NoticeBanner, Pill, SectionCard, dangerButton, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";
import { formatDateShort } from "../../../../../lib/format.ts";
import type { SettingsRetry } from "../../../../../lib/settings-write.ts";

export type UcpPlatform = { id: string; name: string; profileUrl: string; status: "active" | "revoked"; keys: { kid: string; kty: string; crv: string }[]; createdAt: string; revokedAt: string | null };

const KEYS_EXAMPLE = '[{"kid":"agent-key-1","kty":"OKP","crv":"Ed25519","x":"…"}]';

export function UcpPlatforms({ platforms, onClose }: { platforms: UcpPlatform[]; onClose?: () => void }) {
  const [discard, confirmDiscard] = useState(false);
  const retry = useRef<SettingsRetry["current"]>(null) as SettingsRetry;
  const write = useSettingsWrite(retry);
  const [name, setName] = useState("");
  const [profileUrl, setProfileUrl] = useState("");
  const [keys, setKeys] = useState("");
  const [keysError, setKeysError] = useState<string | null>(null);

  async function register(e: FormEvent) {
    e.preventDefault();
    let parsed: unknown;
    try { parsed = JSON.parse(keys); } catch { setKeysError("Paste the platform's public keys as a JSON list."); return; }
    if (!Array.isArray(parsed)) { setKeysError("Paste the platform's public keys as a JSON list."); return; }
    setKeysError(null);
    const result = await write.run("/ucp/platforms", { body: { name: name.trim(), profileUrl: profileUrl.trim(), keys: parsed } }, "Platform registered.");
    if (result.kind === "ok") { setName(""); setProfileUrl(""); setKeys(""); }
  }
  const revoke = (p: UcpPlatform) => write.run(`/ucp/platforms/${p.id}/revoke`, { body: {} }, `${p.name} revoked. Its requests are refused from now on.`);
  const field = (name: string) => write.errors.find((u) => u.field?.includes(name))?.message;

  const submit = <button type="submit" form="register-platform" disabled={write.busy || !name.trim() || !profileUrl.trim() || !keys.trim()} className={primaryButton}>{write.busy ? "Registering…" : "Register platform"}</button>;
  const content = (
    <>
      <NoticeBanner notice={write.notice} />
      {platforms.length ? (
        <ul aria-label="Agent platforms" className="divide-y divide-line">
          {platforms.map((p) => (
            <li key={p.id} className={onClose ? "space-y-3 rounded-lg border border-line p-3" : "flex flex-col gap-2 py-2.5 first:pt-0 sm:flex-row sm:items-start sm:justify-between"}>
              <div className="min-w-0">
                <p className="flex justify-between gap-2 text-sm font-medium text-fg">{p.name} <Pill tone={p.status === "active" ? "success" : "neutral"}>{p.status === "active" ? "Active" : "Revoked"}</Pill></p>
                <p className="break-all font-mono text-xs text-muted">{p.profileUrl}</p>
                <p className="text-xs text-muted">{p.keys.length} {p.keys.length === 1 ? "key" : "keys"} ({p.keys.map((k) => k.kid).join(", ")}). {p.status === "active" ? `Registered ${formatDateShort(p.createdAt)}.` : `Revoked ${formatDateShort(p.revokedAt)}.`}</p>
              </div>
              {p.status === "active" && <button type="button" onClick={() => revoke(p)} disabled={write.busy} className={onClose ? `${dangerButton} w-full justify-center` : secondaryButton} aria-label={`Revoke ${p.name}`}>{onClose ? "Revoke access" : "Revoke"}</button>}
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted">No agent platform is approved yet.</p>}
      <form id="register-platform" onSubmit={register} noValidate className="space-y-3 border-t border-line pt-3" aria-label="Register an agent platform">
        {!onClose && <h3 className="text-xs font-semibold text-fg">Register a platform</h3>}
        <div className={onClose ? "grid gap-4" : "grid gap-3 sm:grid-cols-2"}>
          <Field id="ucp-name" label={onClose ? "Platform name" : "Name"} error={field("name")}><TextInput id="ucp-name" value={name} onChange={setName} error={field("name")} placeholder="Shopping assistant" /></Field>
          <Field id="ucp-profile" label="Profile address" help="The https address the platform names itself by." error={field("profileUrl")}><TextInput id="ucp-profile" type="url" value={profileUrl} onChange={setProfileUrl} error={field("profileUrl")} placeholder="https://agent.example/ucp/profile.json" /></Field>
        </div>
        {onClose && <h3 className="text-sm font-medium">For developers</h3>}
        <Field id="ucp-keys" label="Public keys" help="A JSON list of public keys (JWK). A key with a private part is refused." error={keysError ?? field("keys") ?? undefined}>
          <textarea id="ucp-keys" value={keys} onChange={(e) => setKeys(e.target.value)} rows={onClose ? 1 : 4} placeholder={onClose ? undefined : KEYS_EXAMPLE} aria-invalid={keysError ? true : undefined}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-xs text-fg" />
        </Field>
        {!onClose && submit}
      </form>
    </>
  );
  const description = "Requests from unlisted or revoked platforms are refused.";
  if (!onClose) return <SectionCard title="Agent platforms" description={description}>{content}</SectionCard>;
  const dirty = !!(name || keys || profileUrl);
  const close = () => { if (!write.busy) { if (dirty) confirmDiscard(true); else onClose(); } };
  return <>
    <LeaveGuard dirty={dirty} />
    <SidePanel title="Shopping agent access" onClose={close} footer={<div className="flex w-full justify-end gap-2">
      <button type="button" disabled={write.busy} className={secondaryButton} onClick={close}>Cancel</button>
      {submit}
    </div>}>
      <div className="space-y-4">{content}<p className="text-xs text-muted">{description}</p></div>
    </SidePanel>
    <ConfirmDialog open={discard} onOpenChange={confirmDiscard} title="Discard platform details?" danger
      description="The unsaved name, profile address and public keys will be cleared." confirmLabel="Discard" onConfirm={onClose} />
  </>;
}
