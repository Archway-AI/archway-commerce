"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { MoreHorizontal } from "lucide-react";
import { useState, type FormEvent } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { Row, SectionCard, SettingsFrame } from "../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../components/ui.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../../components/ui/tabs.tsx";
import { splitAccessRecords } from "../../../lib/access-directory.ts";
import type { KeyRecord } from "../../../lib/engine-types.ts";
import { roleLabel } from "../../../lib/nav.ts";
import type { Role } from "../../../lib/session.ts";

type Tab = "all" | "active" | "revoked";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "all", label: "All staff" },
  { id: "active", label: "Active" },
  { id: "revoked", label: "Revoked" },
];
const STATUS_LABEL: Record<KeyRecord["status"], string> = { active: "Active", revoked: "Revoked", expired: "Expired" };
const LABEL = "mb-1 block text-xs font-medium text-fg";

/** Dedicated Staff & Roles administration for this store, cleanly separated from API/agent keys. */
export function StaffManager({
  records,
  error,
  currentPrincipalId,
  currentUserName,
  currentUserRole,
  storeName,
}: {
  records: KeyRecord[];
  error?: string | undefined;
  currentPrincipalId: string;
  currentUserName: string;
  currentUserRole: Role;
  storeName: string;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("all");
  const [adding, setAdding] = useState(false);
  const [role, setRole] = useState<"staff" | "owner">("staff");
  const [display, setDisplay] = useState("");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [inviteFeedback, setInviteFeedback] = useState<ActionFeedback | null>(null);
  const [secret, setSecret] = useState<{ display: string; key: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<KeyRecord | null>(null);

  const { people, agents, ownerCount, staffCount } = splitAccessRecords(records);
  const shown = people.filter((k) => (tab === "all" ? true : tab === "active" ? k.status === "active" : k.status !== "active"));

  function openInvite() {
    setInviteFeedback(null);
    setSecret(null);
    setDisplay("");
    setRole("staff");
    setAdding(true);
  }

  function closeInvite() {
    setAdding(false);
    setSecret(null);
    setInviteFeedback(null);
    setDisplay("");
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    setInviteFeedback(null);
    setBusy("invite");
    try {
      const name = display.trim();
      const res = await callAdminApi<{ id: string; key?: string }>("/keys", {
        method: "POST",
        body: { kind: "person", role, display: name },
      });
      if (res.pending) setInviteFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) setInviteFeedback({ kind: "error", message: res.error ?? "Could not add the staff member." });
      else {
        setFeedback({ kind: "ok", message: `Added ${roleLabel(role).toLowerCase()} member "${name}".` });
        router.refresh();
        if (res.data.key) setSecret({ display: name, key: res.data.key });
        else closeInvite();
      }
    } finally {
      setBusy(null);
    }
  }

  async function confirmRevoke(k: KeyRecord) {
    setFeedback(null);
    setBusy(k.id);
    try {
      const res = await callAdminApi<{ revoked: number }>(`/keys/${k.id}/revoke`, { method: "POST", body: {} });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not revoke access." });
      else {
        setFeedback({ kind: "ok", message: `Revoked access for "${k.display}" (${res.data?.revoked ?? 1} credential${res.data?.revoked === 1 ? "" : "s"}).` });
        router.refresh();
      }
    } finally {
      setBusy(null);
      setRevoking(null);
    }
  }

  return (
    <SettingsFrame
      title="Users and permissions"
      subtitle="Manage store owners, staff roles, and invitations for this store."
      actions={
        <button type="button" onClick={openInvite} data-archway-action="cm.key.mint" className={BUTTON_PRIMARY}>
          Add staff
        </button>
      }
    >
      {revoking && (
        <ConfirmDialog
          open={Boolean(revoking)}
          onOpenChange={(open) => { if (!open) setRevoking(null); }}
          title={`Revoke access for "${revoking.display}"?`}
          description={`Revoke "${revoking.display}" and any agent credentials acting on their behalf for ${storeName}? This cannot be undone.`}
          confirmLabel="Revoke access"
          danger
          busy={busy === revoking.id}
          onConfirm={() => void confirmRevoke(revoking)}
        />
      )}

      <Dialog open={adding} onOpenChange={(open) => { if (!open && !secret) closeInvite(); }}>
        <DialogContent
          showClose={!secret}
          onInteractOutside={(e) => { if (secret) e.preventDefault(); }}
          onEscapeKeyDown={(e) => { if (secret) e.preventDefault(); }}
          {...(secret ? {} : { "aria-describedby": undefined })}
        >
          <DialogHeader>
            <DialogTitle>Add staff member</DialogTitle>
            {secret ? <DialogDescription>Share this one-time sign-in credential securely. It cannot be viewed again.</DialogDescription> : null}
          </DialogHeader>
          {secret ? (
            <>
              <div role="alert" className="mx-4 mt-4 banner banner-warn" data-testid="minted-secret">
                <p className="font-medium">Copy the sign-in key for &ldquo;{secret.display}&rdquo; now. It is shown once.</p>
                <p className="mt-1 break-all font-mono text-xs" data-testid="minted-key">{secret.key}</p>
              </div>
              <DialogFooter>
                <button type="button" className={BUTTON_PRIMARY} onClick={closeInvite}>I have copied it</button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={invite} noValidate>
              <div className="space-y-4 px-4 py-4">
                <div>
                  <span className={LABEL}>Role</span>
                  <SimpleSelect
                    ariaLabel="Role"
                    value={role}
                    onValueChange={(v) => setRole(v as "staff" | "owner")}
                    options={[
                      { value: "staff", label: "Staff (store operations, no owner-only settings)" },
                      { value: "owner", label: "Owner (full store and billing administration)" },
                    ]}
                  />
                </div>
                <label className={LABEL}>
                  Full name
                  <Input aria-label="Full name" className="mt-1 font-normal" value={display} maxLength={200} onChange={(e) => setDisplay(e.target.value)} placeholder="Alex Morgan" />
                </label>
                <p className="text-xs text-muted">Access is scoped strictly to {storeName}.</p>
                <GovernedFeedback feedback={inviteFeedback} />
              </div>
              <DialogFooter>
                <button type="button" onClick={closeInvite} className={BUTTON_SECONDARY}>Cancel</button>
                <button type="submit" disabled={busy !== null || !display.trim()} data-archway-action="cm.key.mint" className={BUTTON_PRIMARY}>
                  {busy === "invite" ? "Adding…" : "Add staff"}
                </button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <GovernedFeedback feedback={feedback} />

      <SectionCard
        title="Store access scope"
        description="Permissions apply only to the assigned store below."
      >
        <dl data-testid="store-scope-card">
          <Row label="Assigned store">{storeName}</Row>
          <Row label="Signed in as">{currentUserName} ({roleLabel(currentUserRole)})</Row>
          <Row label="Active members">{ownerCount} {ownerCount === 1 ? "owner" : "owners"} · {staffCount} staff</Row>
        </dl>
      </SectionCard>

      <SectionCard title="Owners and staff">
        {error ? (
          <div role="alert" className="banner banner-err">Could not load staff: {error}</div>
        ) : (
          <>
            <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
              <TabsList aria-label="Filter staff">
                {TABS.map((t) => <TabsTrigger key={t.id} value={t.id}>{t.label}</TabsTrigger>)}
              </TabsList>
            </Tabs>
            <table className="w-full table-fixed border-collapse text-left text-sm sm:table-auto" data-testid="staff-table">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="pb-2 pr-3 font-medium">Member</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">Status</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">Role</th>
                  <th scope="col" className="w-10 pb-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.map((k) => {
                  const isSelf = k.principalId === currentPrincipalId;
                  const canRevoke = k.status === "active" && !isSelf;
                  return (
                    <tr key={k.id} data-testid="staff-row">
                      <td className="min-w-0 break-words py-2.5 pr-3 font-medium text-fg">
                        {k.display}
                        {isSelf ? <span className="ml-2 text-xs font-normal text-muted">(You)</span> : null}
                      </td>
                      <td className="py-2.5 pr-3"><StatusBadge label={STATUS_LABEL[k.status]} tone={k.status === "active" ? "success" : "neutral"} /></td>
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
                              <DropdownMenuItem destructive data-archway-action="cm.key.revoke" onSelect={() => setRevoking(k)}>Revoke access</DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {shown.length === 0 && <p className="py-4 text-center text-sm text-muted">No staff members in this view.</p>}
          </>
        )}
      </SectionCard>

      <SectionCard
        title="API and agent access"
        description="Programmatic API keys and autonomous agent credentials are managed separately from store staff."
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-muted">{agents.filter((a) => a.status === "active").length} active agent {agents.filter((a) => a.status === "active").length === 1 ? "key" : "keys"}</span>
          <div className="flex flex-wrap gap-4">
            <Link href="/keys" className="font-medium text-fg underline underline-offset-4">
              Manage API and agent keys
            </Link>
            <Link href="/settings/archway/api-access" className="font-medium text-muted underline underline-offset-4 hover:text-fg">
              API and MCP settings
            </Link>
          </div>
        </div>
      </SectionCard>
    </SettingsFrame>
  );
}
