"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { MoreHorizontal } from "lucide-react";
import { useState, type FormEvent } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { Row, SectionCard, SettingsFrame } from "../../../components/settings-screen.tsx";
import { CopyButton } from "../../../components/shown-once.tsx";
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
import { accessBody, accessSummary, choiceOf, customRefusal, scopeLabel, ROLE_PRESETS, type AccessChoice, type Scope } from "../../../lib/staff-roles.ts";
import { AccessEditor } from "./access-editor.tsx";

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
  consoleUrl,
}: {
  records: KeyRecord[];
  error?: string | undefined;
  currentPrincipalId: string;
  currentUserName: string;
  currentUserRole: Role;
  storeName: string;
  consoleUrl?: string | undefined;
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
  const [access, setAccess] = useState<{ choice: AccessChoice; scopes: Scope[] }>({ choice: "full_staff", scopes: [] });
  const [editing, setEditing] = useState<KeyRecord | null>(null);
  const [editAccess, setEditAccess] = useState<{ choice: AccessChoice; scopes: Scope[] }>({ choice: "full_staff", scopes: [] });
  const [editFeedback, setEditFeedback] = useState<ActionFeedback | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [bulkRevokeOpen, setBulkRevokeOpen] = useState(false);
  const [bulkRoleOpen, setBulkRoleOpen] = useState(false);
  const [bulkRolePreset, setBulkRolePreset] = useState<AccessChoice>("full_staff");

  const { people, agents, ownerCount, staffCount } = splitAccessRecords(records);
  const tabPeople = people.filter((k) => (tab === "all" ? true : tab === "active" ? k.status === "active" : k.status !== "active"));
  const shown = showSelectedOnly && selectedIds.length > 0 ? tabPeople.filter((k) => selectedIds.includes(k.id)) : tabPeople;
  const selectableShown = shown.filter((k) => k.status === "active" && k.principalId !== currentPrincipalId);
  const selectedRecords = people.filter((k) => selectedIds.includes(k.id));
  const selectedEditableStaff = selectedRecords.filter((k) => k.status === "active" && k.role === "staff");
  const allSelectableChecked = selectableShown.length > 0 && selectableShown.every((k) => selectedIds.includes(k.id));

  function toggleRow(id: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id);
      if (next.length === 0) setShowSelectedOnly(false);
      return next;
    });
  }

  function toggleAllSelectable(checked: boolean) {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...selectableShown.map((k) => k.id)])));
    } else {
      const vis = new Set(selectableShown.map((k) => k.id));
      setSelectedIds((prev) => {
        const next = prev.filter((id) => !vis.has(id));
        if (next.length === 0) setShowSelectedOnly(false);
        return next;
      });
    }
  }

  async function runBulkRevoke() {
    setBulkRevokeOpen(false);
    setFeedback(null);
    setBusy("bulk-revoke");
    let revoked = 0;
    const failed: string[] = [];
    try {
      for (const k of selectedRecords) {
        if (k.status !== "active" || k.principalId === currentPrincipalId) continue;
        const res = await callAdminApi<{ revoked: number }>(`/keys/${k.id}/revoke`, { method: "POST", body: {} });
        if (res.ok) revoked++;
        else failed.push(k.display);
      }
      setSelectedIds([]);
      setShowSelectedOnly(false);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Revoked ${revoked}; failed on ${failed.join(", ")}.` });
      } else {
        setFeedback({ kind: "ok", message: `Revoked access for ${revoked} ${revoked === 1 ? "member" : "members"}.` });
      }
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function runBulkAssignRole(e: FormEvent) {
    e.preventDefault();
    if (bulkRolePreset === "custom") return;
    setBulkRoleOpen(false);
    setFeedback(null);
    setBusy("bulk-role");
    let updated = 0;
    const failed: string[] = [];
    try {
      for (const k of selectedEditableStaff) {
        const res = await callAdminApi<{ changed: boolean }>(`/keys/${k.id}/access`, {
          method: "POST",
          body: accessBody(bulkRolePreset, ROLE_PRESETS[bulkRolePreset].scopes),
        });
        if (res.ok) updated++;
        else failed.push(k.display);
      }
      setSelectedIds([]);
      setShowSelectedOnly(false);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Updated ${updated}; failed on ${failed.join(", ")}.` });
      } else {
        setFeedback({
          kind: "ok",
          message: `Assigned ${ROLE_PRESETS[bulkRolePreset].label} to ${updated} staff ${updated === 1 ? "member" : "members"}.`,
        });
      }
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  function openInvite() {
    setInviteFeedback(null);
    setSecret(null);
    setDisplay("");
    setRole("staff");
    setAccess({ choice: "full_staff", scopes: [] });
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
      const refused = role === "staff" ? customRefusal(access.choice, access.scopes) : null;
      if (refused) {
        setInviteFeedback({ kind: "error", message: refused });
        return;
      }
      const res = await callAdminApi<{ id: string; key?: string }>("/keys", {
        method: "POST",
        body: { kind: "person", role, display: name, ...(role === "staff" ? accessBody(access.choice, access.scopes) : {}) },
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

  function openEdit(k: KeyRecord) {
    setEditFeedback(null);
    const scopes = k.scopes as Scope[];
    setEditAccess({ choice: choiceOf(k.permissionMode ?? "legacy_all", scopes), scopes });
    setEditing(k);
  }

  async function saveAccess(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const refused = customRefusal(editAccess.choice, editAccess.scopes);
    if (refused) {
      setEditFeedback({ kind: "error", message: refused });
      return;
    }
    setEditFeedback(null);
    setBusy(`access:${editing.id}`);
    try {
      const res = await callAdminApi<{ changed: boolean }>(`/keys/${editing.id}/access`, { method: "POST", body: accessBody(editAccess.choice, editAccess.scopes) });
      if (res.pending) setEditFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setEditFeedback({ kind: "error", message: res.error ?? "Could not change access." });
      else {
        const label = editAccess.choice === "custom" ? "Custom scopes" : ROLE_PRESETS[editAccess.choice].label;
        setFeedback({ kind: "ok", message: `Changed access for "${editing.display}" to ${label}.` });
        setEditing(null);
        router.refresh();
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
      subtitle="Manage store owners, staff roles, and access keys for this store."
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

      <ConfirmDialog
        open={bulkRevokeOpen}
        onOpenChange={setBulkRevokeOpen}
        title={`Revoke access for ${selectedRecords.length} selected ${selectedRecords.length === 1 ? "member" : "members"}?`}
        description={`Selected active credentials for ${storeName} will be revoked immediately. This cannot be undone.`}
        confirmLabel="Revoke selected"
        danger
        busy={busy === "bulk-revoke"}
        onConfirm={() => void runBulkRevoke()}
      />

      <Dialog open={bulkRoleOpen} onOpenChange={setBulkRoleOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Assign role to {selectedEditableStaff.length} staff {selectedEditableStaff.length === 1 ? "member" : "members"}</DialogTitle>
          </DialogHeader>
          <form onSubmit={runBulkAssignRole} noValidate>
            <div className="space-y-3 px-4 py-4">
              <span className={LABEL}>Role preset</span>
              <SimpleSelect
                ariaLabel="Role preset"
                value={bulkRolePreset}
                onValueChange={(v) => setBulkRolePreset(v as AccessChoice)}
                options={(Object.keys(ROLE_PRESETS) as (keyof typeof ROLE_PRESETS)[]).map((k) => ({
                  value: k,
                  label: ROLE_PRESETS[k].label,
                }))}
              />
            </div>
            <DialogFooter>
              <button type="button" onClick={() => setBulkRoleOpen(false)} className={BUTTON_SECONDARY}>Cancel</button>
              <button type="submit" disabled={busy !== null} data-archway-action="cm.key.access_set" className={BUTTON_PRIMARY}>
                {busy === "bulk-role" ? "Updating..." : "Assign role"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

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
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code
                    className="min-w-0 flex-1 break-all rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-xs text-fg select-all"
                    data-testid="minted-key"
                  >
                    {secret.key}
                  </code>
                  <CopyButton value={secret.key} label="Copy" />
                </div>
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
                {role === "staff" ? (
                  <AccessEditor choice={access.choice} scopes={access.scopes} onChange={(choice, scopes) => setAccess({ choice, scopes })} disabled={busy !== null} />
                ) : null}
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

      <Dialog open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{editing ? `Change access for "${editing.display}"` : "Change access"}</DialogTitle>
          </DialogHeader>
          <form onSubmit={saveAccess} noValidate>
            <div className="space-y-4 px-4 py-4">
              <AccessEditor choice={editAccess.choice} scopes={editAccess.scopes} onChange={(choice, scopes) => setEditAccess({ choice, scopes })} disabled={busy !== null} />
              <GovernedFeedback feedback={editFeedback} />
            </div>
            <DialogFooter>
              <button type="button" onClick={() => setEditing(null)} className={BUTTON_SECONDARY}>Cancel</button>
              <button type="submit" disabled={busy !== null} data-archway-action="cm.key.access_set" className={BUTTON_PRIMARY}>
                {editing && busy === `access:${editing.id}` ? "Saving…" : "Save access"}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <GovernedFeedback feedback={feedback} />

      {consoleUrl ? (
        <p className="text-sm text-muted" data-testid="console-people-note">
          People in your organization are managed in{" "}
          <a href={consoleUrl} className="font-medium text-fg underline underline-offset-4">
            Console
          </a>
          .
        </p>
      ) : null}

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
            {selectedIds.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2 text-xs" data-testid="staff-bulk-bar">
                <span className="font-semibold text-fg">{selectedIds.length} selected</span>
                <button type="button" disabled={busy !== null} onClick={() => setShowSelectedOnly((v) => !v)} className={BUTTON_SECONDARY}>
                  {showSelectedOnly ? "Show all staff" : "Show all selected"}
                </button>
                {selectedEditableStaff.length > 0 && (
                  <button type="button" disabled={busy !== null} data-archway-action="cm.key.access_set" onClick={() => setBulkRoleOpen(true)} className={BUTTON_SECONDARY}>
                    Assign role
                  </button>
                )}
                <button type="button" disabled={busy !== null} data-archway-action="cm.key.revoke" onClick={() => setBulkRevokeOpen(true)} className={`${BUTTON_SECONDARY} text-danger`}>
                  Revoke access
                </button>
                <button type="button" disabled={busy !== null} onClick={() => { setSelectedIds([]); setShowSelectedOnly(false); }} className="text-muted hover:text-fg">
                  Clear
                </button>
              </div>
            )}
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]" data-testid="staff-table-scroll">
            <table className="w-full min-w-[36rem] border-collapse text-left text-sm" data-testid="staff-table">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="w-8 pb-2 pr-2">
                    <input
                      type="checkbox"
                      aria-label="Select all active staff"
                      checked={allSelectableChecked}
                      disabled={selectableShown.length === 0 || busy !== null}
                      onChange={(e) => toggleAllSelectable(e.target.checked)}
                    />
                  </th>
                  <th scope="col" className="pb-2 pr-3 font-medium">Member</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">Status</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">Role</th>
                  <th scope="col" className="pb-2 pr-3 font-medium">Access</th>
                  <th scope="col" className="w-10 pb-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.map((k) => {
                  const isSelf = k.principalId === currentPrincipalId;
                  const canRevoke = k.status === "active" && !isSelf;
                  const canEdit = k.status === "active" && k.role === "staff";
                  const summary = accessSummary(k);
                  return (
                    <tr key={k.id} data-testid="staff-row">
                      <td className="py-2.5 pr-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${k.display}`}
                          checked={selectedIds.includes(k.id)}
                          disabled={!canRevoke || busy !== null}
                          onChange={(e) => toggleRow(k.id, e.target.checked)}
                        />
                      </td>
                      <td className="min-w-0 break-words py-2.5 pr-3 font-medium text-fg">
                        {k.display}
                        {isSelf ? <span className="ml-2 text-xs font-normal text-muted">(You)</span> : null}
                      </td>
                      <td className="whitespace-nowrap py-2.5 pr-3"><StatusBadge label={STATUS_LABEL[k.status]} tone={k.status === "active" ? "success" : "neutral"} /></td>
                      <td className="py-2.5 pr-3 text-muted">{roleLabel(k.role)}</td>
                      <td className="py-2.5 pr-3" data-testid="staff-access">
                        <span className="text-fg">{summary.label}</span>
                        {k.role === "staff" ? <span className="ml-1 text-xs text-muted">({k.permissionMode === "scoped" ? "Scoped" : "All staff areas"})</span> : null}
                        {summary.scopes.length ? (
                          <ul className="mt-1 flex flex-wrap gap-1" aria-label={`Scopes for ${k.display}`}>
                            {summary.scopes.map((scope) => (
                              <li key={scope} className="rounded-[var(--radius-sm)] bg-hover px-1.5 py-0.5 text-xs text-muted">{scopeLabel(scope)}</li>
                            ))}
                          </ul>
                        ) : null}
                      </td>
                      <td className="py-2.5 text-right">
                        {canRevoke || canEdit ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" disabled={busy !== null} aria-label={`More actions for ${k.display}`} className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
                                <MoreHorizontal className="size-4" aria-hidden />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent>
                              {canEdit ? <DropdownMenuItem data-archway-action="cm.key.access_set" onSelect={() => openEdit(k)}>Change access</DropdownMenuItem> : null}
                              {canRevoke ? <DropdownMenuItem destructive data-archway-action="cm.key.revoke" onSelect={() => setRevoking(k)}>Revoke access</DropdownMenuItem> : null}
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
