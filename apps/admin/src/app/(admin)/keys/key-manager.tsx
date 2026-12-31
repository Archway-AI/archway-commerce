"use client";

import { ShownOnce } from "../../../components/shown-once.tsx";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { MoreHorizontal } from "lucide-react";
import { SettingsTabs } from "../../../components/settings-tabs.tsx";
import { useConfirmedWrite } from "../../../components/use-confirmed-write.ts";
import { GovernedFeedback, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { dangerButton, SectionCard, SettingsFrame } from "../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../components/ui.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../../components/ui/tabs.tsx";
import { keyDescription } from "../../../lib/access-directory.ts";
import type { KeyRecord } from "../../../lib/engine-types.ts";
import { roleLabel } from "../../../lib/nav.ts";

type Tab = "all" | "active" | "agents";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "agents", label: "Agents" },
];
const STATUS_LABEL: Record<KeyRecord["status"], string> = { active: "Active", revoked: "Revoked", expired: "Expired" };
const LABEL = "mb-1 block text-xs font-medium text-fg";

/**
 * People and access: the people and agent keys of this store, an "Add users" modal that mints one, and a "..." menu per row to revoke it.
 * The secret of a new key is shown once, in the modal, from the mint answer. It lives in this component's state only until the modal is closed:
 * it is never logged, stored or shown again.
 */
export function KeyManager({ keys, error, currentPrincipalId }: { keys: KeyRecord[]; error?: string | undefined; currentPrincipalId: string }) {
  const write = useConfirmedWrite();
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("agents");
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<"person" | "agent">("agent");
  const [role, setRole] = useState<"staff" | "owner">("staff");
  const [display, setDisplay] = useState("");
  const [onBehalfOf, setOnBehalfOf] = useState("");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [mintFeedback, setMintFeedback] = useState<ActionFeedback | null>(null);
  const [secret, setSecret] = useState<{ display: string; key: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Pick<KeyRecord, "id" | "display" | "kind"> | null>(null);
  const [lostKey, setLostKey] = useState<typeof revoking>(null);

  const people = keys.filter((k) => k.kind === "person" && k.status === "active");
  const nameOf = (id: string | null) => keys.find((k) => k.id === id || k.principalId === id)?.display;
  const shown = keys.filter((k) => (tab === "all" ? true : tab === "active" ? k.status === "active" : k.kind === "agent"));

  function openAdd() {
    setMintFeedback(null);
    setSecret(null);
    setDisplay("");
    setAdding(true);
  }

  function closeAdd() {
    setAdding(false);
    setSecret(null);
    setMintFeedback(null);
    setDisplay("");
  }

  async function mint(e: FormEvent) {
    e.preventDefault();
    setMintFeedback(null);
    setBusy("mint");
    try {
      const name = display.trim();
      const body = kind === "person" ? { kind, role, display: name } : { kind, display: name, onBehalfOf: onBehalfOf || people[0]?.id };
      const res = await write<{ id: string; key?: string }>("/keys", { method: "POST", body });
      if (res.pending) setMintFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) setMintFeedback({ kind: "error", message: res.error ?? "Could not add the user." });
      else {
        router.refresh();
        if (res.data.key) {
          setLostKey(null);
          setFeedback({ kind: "ok", message: `Added "${name}".` });
          setSecret({ display: name, key: res.data.key });
        } else {
          setLostKey(res.data.id ? { id: res.data.id, display: name, kind } : null);
          setFeedback({ kind: "error", message: `The key for “${name}” was created but cannot be shown again. Revoke it, then use Add API key to create a new one.` });
          closeAdd();
        }
      }
    } finally {
      setBusy(null);
    }
  }

  async function confirmRevoke(k: NonNullable<typeof revoking>) {
    setFeedback(null);
    setBusy(k.id);
    try {
      const res = await write<{ revoked: number }>(`/keys/${k.id}/revoke`, { method: "POST", body: {} });
      if (res.ok && !res.pending && lostKey?.id === k.id) setLostKey(null);
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not revoke the key." });
      else {
        const count = res.data?.revoked;
        const detail = count == null ? "" : ` (${count} key${count === 1 ? "" : "s"})`;
        setFeedback({ kind: "ok", message: `Revoked "${k.display}"${detail}.` });
        router.refresh();
      }
    } finally {
      setBusy(null);
      setRevoking(null);
    }
  }

  return (
    <SettingsFrame
      title="People and access" wide
      actions={<button type="button" onClick={openAdd} data-archway-action="cm.key.mint" className={BUTTON_PRIMARY}>Add API key</button>}
    >
      <SettingsTabs group="people" active="/keys" />
      <p data-testid="keys-scope-note" className="rounded-[var(--radius-md)] border border-line bg-surface-strong/40 px-3 py-2 text-xs text-muted">
        This page manages programmatic API and agent keys. To add or manage store owners and staff roles, go to{" "}
        <Link href="/users" className="font-medium text-fg underline underline-offset-4">People and access</Link>.
      </p>
      {revoking && (
        <ConfirmDialog
          open={Boolean(revoking)}
          onOpenChange={(open) => { if (!open) setRevoking(null); }}
          title={`Revoke "${revoking.display}"?`}
          description={`Revoke "${revoking.display}"${revoking.kind === "person" ? " and every agent key acting for them" : ""}? Access stops immediately. This cannot be undone.`}
          confirmLabel="Revoke"
          danger
          busy={busy === revoking.id}
          onConfirm={() => void confirmRevoke(revoking)}
        />
      )}

      <Dialog open={adding} onOpenChange={(open) => { if (!open && !secret) closeAdd(); }}>
        <DialogContent
          showClose={!secret}
          onInteractOutside={(e) => { if (secret) e.preventDefault(); }}
          onEscapeKeyDown={(e) => { if (secret) e.preventDefault(); }}
          {...(secret ? {} : { "aria-describedby": undefined })}
        >
          <DialogHeader>
            <DialogTitle>Add API or agent key</DialogTitle>
            {secret ? <DialogDescription>The secret is shown once, here, and cannot be read again.</DialogDescription> : null}
          </DialogHeader>
          {secret ? (
            <>
              <div className="px-4 py-3" data-testid="minted-secret">
                <ShownOnce label={secret.display} value={secret.key} codeTestId="minted-key" warning="Copy this key now and share it securely. It is shown once." />
              </div>
              <DialogFooter>
                <button type="button" className={BUTTON_PRIMARY} onClick={closeAdd}>I have copied it</button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={mint} noValidate>
              <div className="space-y-4 px-4 py-4">
                <div>
                  <span className={LABEL}>Type</span>
                  <SimpleSelect ariaLabel="Type" value={kind} onValueChange={(v) => setKind(v as "person" | "agent")} options={[{ value: "person", label: "Person" }, { value: "agent", label: "Agent" }]} />
                </div>
                {kind === "person" ? (
                  <div>
                    <span className={LABEL}>Role</span>
                    <SimpleSelect ariaLabel="Role" value={role} onValueChange={(v) => setRole(v as "staff" | "owner")} options={[{ value: "staff", label: "Staff" }, { value: "owner", label: "Owner" }]} />
                  </div>
                ) : (
                  <div>
                    <span className={LABEL}>Acts for</span>
                    <SimpleSelect ariaLabel="Acts for" value={onBehalfOf || people[0]?.id || ""} onValueChange={setOnBehalfOf} options={people.map((p) => ({ value: p.id, label: p.display }))} />
                  </div>
                )}
                <label className={LABEL}>Name
                  <Input aria-label="Name" className="mt-1 font-normal" value={display} maxLength={200} onChange={(e) => setDisplay(e.target.value)} placeholder="Night shift" />
                </label>
                <GovernedFeedback feedback={mintFeedback} />
              </div>
              <DialogFooter>
                <button type="button" onClick={closeAdd} className={BUTTON_SECONDARY}>Cancel</button>
                <button type="submit" disabled={busy !== null || !display.trim() || (kind === "agent" && !people.length)} data-archway-action="cm.key.mint" className={BUTTON_PRIMARY}>
                  {busy === "mint" ? "Adding…" : kind === "agent" ? "Add agent" : "Add user"}
                </button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <GovernedFeedback feedback={feedback} />
      {lostKey && feedback?.kind === "pending" && (
        <p className="text-sm">The key for “{lostKey.display}” cannot be shown again. Wait for revocation before replacing it.</p>
      )}
      {lostKey && <button type="button" className={dangerButton} disabled={busy !== null}
        onClick={() => setRevoking(lostKey)}>Revoke key for {lostKey.display}</button>}

      <SectionCard>
        {error ? <div role="alert" className="banner banner-err">Could not load users: {error}</div> : (
          <>
            <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
              <TabsList aria-label="Filter users">
                {TABS.map((t) => <TabsTrigger key={t.id} value={t.id}>{t.label}</TabsTrigger>)}
              </TabsList>
            </Tabs>
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full table-fixed border-collapse text-left text-sm sm:table-auto" data-testid="keys-table">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th scope="col" className="pb-2 pr-3 font-medium">User</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Status</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Role</th>
                    <th scope="col" className="w-10 pb-2"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {shown.map((k) => {
                    const actsFor = k.kind === "agent" ? nameOf(k.onBehalfOf) : undefined;
                    const canRevoke = k.status === "active" && k.principalId !== currentPrincipalId;
                    return (
                      <tr key={k.id} data-testid="key-row">
                        <td className="min-w-0 break-words py-2.5 pr-3 font-medium text-fg">
                          {k.display}
                          <span className="block text-xs font-normal text-muted">{keyDescription(k)}</span>
                          {actsFor ? <span className="block text-xs font-normal text-muted">Acts for {actsFor}</span> : null}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-3"><StatusBadge label={STATUS_LABEL[k.status]} tone={k.status === "active" ? "success" : "neutral"} /></td>
                        <td className="py-2.5 pr-3 text-muted">{roleLabel(k.role)}</td>
                        <td className="py-2.5 text-right">
                          {canRevoke ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button type="button" disabled={busy !== null} aria-label={`More actions for ${k.display}`} className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
                                  <MoreHorizontal className="size-4" aria-hidden />
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent>
                                <DropdownMenuItem destructive data-archway-action="cm.key.revoke" onSelect={() => setRevoking(k)}>Revoke</DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {shown.length === 0 && <p className="py-4 text-center text-sm text-muted">{tab === "agents" ? "No agent keys yet." : "No users to show."}</p>}
          </>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
