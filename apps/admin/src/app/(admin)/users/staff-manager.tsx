"use client";

import { Checkbox as SharedCheckbox, Disclosure } from "@archwayai/ui/ui";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { SettingsTabs } from "../../../components/settings-tabs.tsx";
import { useConfirmedWrite } from "../../../components/use-confirmed-write.ts";
import { GovernedFeedback, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { dangerButton, Row, SectionCard, SettingsFrame } from "../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../components/ui.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Input } from "../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../../components/ui/tabs.tsx";
import { keyDescription, splitAccessRecords } from "../../../lib/access-directory.ts";
import type { KeyRecord } from "../../../lib/engine-types.ts";
import { roleLabel } from "../../../lib/nav.ts";
import type { Role } from "../../../lib/session.ts";
import { accessBody, accessSummary, customRefusal, scopeLabel, ROLE_PRESETS, type AccessChoice, type Scope } from "../../../lib/staff-roles.ts";
import { AccessEditor } from "./access-editor.tsx";

type Tab = "all" | "active" | "revoked";
const TABS: readonly { id: Tab; label: string }[] = [
  { id: "all", label: "All staff" },
  { id: "active", label: "Active" },
  { id: "revoked", label: "Revoked" },
];
const STATUS_LABEL: Record<KeyRecord["status"], string> = { active: "Active", revoked: "Revoked", expired: "Expired" };
const LABEL = "mb-1.5 block text-[13px] font-medium text-fg";

/** Dedicated Staff & Roles administration for this store, cleanly separated from API/agent keys. */
export function StaffManager({
  records,
  partial = false,
  error,
  currentPrincipalId,
  currentUserName,
  currentUserRole,
  storeName,
  consoleUrl,
}: {
  records: KeyRecord[];
  partial?: boolean;
  error?: string | undefined;
  currentPrincipalId: string;
  currentUserName: string;
  currentUserRole: Role;
  storeName: string;
  consoleUrl?: string | undefined;
}) {
  const write = useConfirmedWrite();
  const router = useRouter();
  const [more, setMore] = useState(false);
  const [tab, setTab] = useState<Tab>("all");
  const [adding, setAdding] = useState(false);
  const [role, setRole] = useState<"staff" | "owner">("staff");
  const [display, setDisplay] = useState("");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [inviteFeedback, setInviteFeedback] = useState<ActionFeedback | null>(null);
  const [copyState, setCopyState] = useState<"ready" | "copied" | "manual" | "confirm">("ready");
  const keyField = useRef<HTMLElement>(null);
  const [secret, setSecret] = useState<{ display: string; key: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<Pick<KeyRecord, "id" | "display" | "kind"> | null>(null);
  const [lostKey, setLostKey] = useState<typeof revoking>(null);
  const [access, setAccess] = useState<{ choice: AccessChoice; scopes: Scope[] }>({ choice: "full_staff", scopes: [] });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const bulkSending = useRef(false);
  const [approvals, setApprovals] = useState<{ id: string; display: string }[]>([]);
  const [bulkRevokeOpen, setBulkRevokeOpen] = useState(false);
  const [bulkRoleOpen, setBulkRoleOpen] = useState(false);
  const [bulkRolePreset, setBulkRolePreset] = useState<AccessChoice>("full_staff");

  const { people, agents, ownerCount, staffCount } = splitAccessRecords(records);
  const nameCounts = new Map<string, number>();
  for (const person of people) nameCounts.set(person.display, (nameCounts.get(person.display) ?? 0) + 1);
  const tabPeople = people.filter((k) => (tab === "all" ? true : tab === "active" ? k.status === "active" : k.status !== "active"));
  const shown = showSelectedOnly && selectedIds.length > 0 ? tabPeople.filter((k) => selectedIds.includes(k.id)) : tabPeople;
  const selectableShown = shown.filter((k) => k.status === "active" && k.principalId !== currentPrincipalId && (k.role !== "owner" || ownerCount > 1));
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

  async function runBulk(action: "access" | "revoke") {
    if (bulkSending.current || busy || (action === "access" && bulkRolePreset === "custom")) return;
    bulkSending.current = true;
    setBulkRevokeOpen(false);
    setBulkRoleOpen(false);
    setFeedback(null);
    setApprovals([]);
    setBusy(action === "access" ? "bulk-role" : "bulk-revoke");
    const preset = bulkRolePreset === "custom" ? null : ROLE_PRESETS[bulkRolePreset];
    const body = action === "access" && preset ? accessBody(bulkRolePreset, preset.scopes) : {};
    const targets = action === "access" ? selectedEditableStaff : selectedRecords;
    const done: string[] = [];
    let unchanged = 0;
    const links: typeof approvals = [];
    let awaiting = 0;
    const unsent: string[] = [];
    const failed: string[] = [];
    const retryIds: string[] = [];
    try {
      for (const k of targets) {
        if (k.status !== "active" || k.principalId === currentPrincipalId) continue;
        const path = `/keys/${k.id}/${action}`;
        const res = await write<{ changed?: boolean; revoked?: number }>(path, { method: "POST", body });
        if (res.notSent) unsent.push(k.display + " — " + res.notSent);
        if (res.pending) {
          links.push({ id: res.pending.requestId, display: k.display });
          if (!res.notSent) awaiting++;
        } else if (!res.status) retryIds.push(k.id);
        else if (!res.ok && res.notSent) continue;
        else if (!res.ok) failed.push(k.display);
        else if (res.data?.changed === false || res.data?.revoked === 0) unchanged++;
        else done.push(k.display);
      }
      setApprovals(links);
      setSelectedIds(retryIds);
      setShowSelectedOnly(false);
      const label = action === "access" ? preset?.label : "Revoke access";
      setFeedback({
        kind: unsent.length || failed.length || retryIds.length ? "error" : "ok",
        message: [
          ...unsent, label, done.length && `${done.length} done (${done.join(", ")})`, awaiting && `${awaiting} awaiting approval`,
          unchanged && `${unchanged} unchanged`, failed.length && `${failed.length} failed (${failed.join(", ")})`,
          retryIds.length && `${retryIds.length} unconfirmed. The selected requests may have succeeded. Try again with the same action to check.`,
        ].filter(Boolean).join(" · "),
      });
      if (!retryIds.length) router.refresh();
    } finally {
      bulkSending.current = false;
      setBusy(null);
    }
  }

  async function copyKey() {
    if (!secret) return;
    const field = keyField.current;
    try {
      await navigator.clipboard.writeText(secret.key);
      if (field === keyField.current) setCopyState("copied");
    } catch {
      if (!field || keyField.current !== field) return;
      const range = document.createRange();
      range.selectNodeContents(field);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setCopyState("manual");
    }
  }

  function openInvite() {
    setCopyState("ready");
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
      setApprovals([]);
      const refused = role === "staff" ? customRefusal(access.choice, access.scopes) : null;
      if (refused) {
        setInviteFeedback({ kind: "error", message: refused });
        return;
      }
      const res = await write<{ id: string; key?: string }>("/keys", {
        method: "POST",
        body: { kind: "person", role, display: name, ...(role === "staff" ? accessBody(access.choice, access.scopes) : {}) },
      });
      if (res.pending) setInviteFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) setInviteFeedback({ kind: "error", message: res.error ?? "Could not add the staff member." });
      else {
        router.refresh();
        if (res.data.key) {
          setLostKey(null);
          setFeedback({ kind: "ok", message: `Added ${roleLabel(role).toLowerCase()} member "${name}".` });
          setSecret({ display: name, key: res.data.key });
        } else {
          setLostKey(res.data.id ? { id: res.data.id, display: name, kind: "person" } : null);
          setFeedback({ kind: "error", message: `The key for “${name}” was created but cannot be shown again. Revoke it, then use Add staff to create a new one.` });
          closeInvite();
        }
      }
    } finally {
      setBusy(null);
    }
  }

  async function confirmRevoke(k: NonNullable<typeof revoking>) {
    setFeedback(null);
    setApprovals([]);
    setBusy(k.id);
    try {
      const res = await write<{ revoked: number }>(`/keys/${k.id}/revoke`, { method: "POST", body: {} });
      if (res.ok && !res.pending && lostKey?.id === k.id) setLostKey(null);
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not revoke access." });
      else if (res.data?.revoked === 0) setFeedback({ kind: "error", message: `No credentials were revoked for "${k.display}".` });
      else {
        const count = res.data?.revoked;
        const detail = count == null ? "" : ` (${count} credential${count === 1 ? "" : "s"})`;
        setFeedback({ kind: "ok", message: `Revoked access for "${k.display}"${detail}.` });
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
      actions={
        <div className="flex items-center gap-2">
        <button type="button" className={BUTTON_SECONDARY} aria-expanded={more} disabled={busy !== null}
          onClick={() => { setMore(!more); setTab("all"); setSelectedIds([]); setShowSelectedOnly(false); }}>More</button>
        <button type="button" onClick={openInvite} data-archway-action="cm.key.mint" className={`${BUTTON_PRIMARY} font-medium!`}>
          Add staff
        </button>
        </div>
      }
    >
      <SettingsTabs group="people" active="/users" counts={error || partial ? undefined : { "/users": people.length, "/keys": agents.length }} />
      {partial && <p className="text-sm text-muted">Showing the first 100 credentials for this store.</p>}
      {revoking && (
        <ConfirmDialog
          open={Boolean(revoking)}
          onOpenChange={(open) => { if (!open) setRevoking(null); }}
          title={`Revoke access for "${revoking.display}"?`}
          description={`Revoke "${revoking.display}" and any agent credentials acting on their behalf for ${storeName}? Access stops immediately. This cannot be undone.`}
          confirmLabel="Revoke access"
          danger
          busy={busy === revoking.id}
          onConfirm={() => void confirmRevoke(revoking)}
        />
      )}

      <ConfirmDialog
        open={bulkRevokeOpen}
        onOpenChange={setBulkRevokeOpen}
        title={`Revoke access for ${selectedRecords.length} ${selectedRecords.length === 1 ? "person" : "people"}?`}
        description={`${selectedRecords.map(k => k.display).join(", ")} and their agent credentials for ${storeName} will be revoked immediately. Access stops immediately. This cannot be undone.`}
        confirmLabel="Revoke access"
        danger
        busy={busy === "bulk-revoke"}
        onConfirm={() => void runBulk("revoke")}
      />

      <Dialog open={bulkRoleOpen} onOpenChange={setBulkRoleOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Assign role to {selectedEditableStaff.length} staff {selectedEditableStaff.length === 1 ? "member" : "members"}</DialogTitle>
          </DialogHeader>
          <form onSubmit={e => { e.preventDefault(); return runBulk("access"); }} noValidate>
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

      <Dialog open={adding} onOpenChange={(open) => { if (!open && !busy) { if (secret) setCopyState("confirm"); else closeInvite(); } }}>
        <DialogContent
          className={secret
            ? "left-auto right-0 top-0 flex h-dvh max-h-dvh w-full max-w-sm translate-x-0 translate-y-0 flex-col overflow-hidden rounded-none"
            : "flex max-h-[90dvh] flex-col overflow-hidden"}
          onInteractOutside={(e) => { if (secret || busy) e.preventDefault(); }}
          onEscapeKeyDown={(e) => { if (secret || busy) e.preventDefault(); }}
          aria-describedby={undefined}
        >
          <DialogHeader className="mb-0 shrink-0">
            <DialogTitle>{secret ? `${secret.display}'s sign-in key` : "Add staff"}</DialogTitle>
            {!secret && <DialogDescription>Create a sign-in key for this store.</DialogDescription>}
          </DialogHeader>
          {secret ? (
            <>
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pt-5 text-sm" data-testid="minted-secret">
                <p className="font-medium">Sign-in key</p>
                <code ref={keyField} data-testid="minted-key" className="block select-all break-all rounded border border-line-strong px-3 py-2 font-mono text-xs">{secret.key}</code>
                <p className="text-xs text-muted">Copy this key now. It is shown only once. Share it securely.</p>
                <p className="text-xs text-muted">{roleLabel(role)} · {storeName}</p>
                {copyState === "manual" && <p role="alert" className="text-sm">Copy the selected key manually.</p>}
                {copyState === "confirm" && <p role="alert" className="text-sm">Confirm you have copied the key before closing.</p>}
              </div>
              <DialogFooter>
                <button type="button" className={BUTTON_SECONDARY} onClick={closeInvite}>I have copied it</button>
                <button type="button" className={`${BUTTON_PRIMARY} font-medium!`} onClick={copyKey}>{copyState === "copied" ? "Copied" : "Copy key"}</button>
              </DialogFooter>
            </>
          ) : (
            <form className="flex min-h-0 flex-col" onSubmit={invite} noValidate>
              <div className="min-h-0 space-y-3 overflow-y-auto px-0.5 py-4">
                <div>
                  <span className={LABEL}>Role</span>
                  <SimpleSelect
                    ariaLabel="Role" className="text-sm!"
                    value={role}
                    onValueChange={(v) => setRole(v as "staff" | "owner")}
                    options={[
                      { value: "staff", label: "Staff" },
                      { value: "owner", label: "Owner" },
                    ]}
                  />
                </div>
                <label className={LABEL}>
                  Full name
                  <Input aria-label="Full name" className="mt-1.5 text-sm! font-normal" value={display} maxLength={200} onChange={(e) => setDisplay(e.target.value)} placeholder="Alex Morgan" />
                </label>
                {role === "staff" ? (
                  <AccessEditor choice={access.choice} scopes={access.scopes} onChange={(choice, scopes) => setAccess({ choice, scopes })} disabled={busy !== null} />
                ) : null}
                <p className="text-xs text-muted">
                  {role === "staff" ? "Staff cannot change owner-only settings." : "Owners have full store and billing access."} Access applies only to {storeName}. You can grant only access you have.
                </p>
                <GovernedFeedback feedback={inviteFeedback} />
              </div>
              <DialogFooter className="shrink-0">
                <button type="button" disabled={busy !== null} onClick={closeInvite} className={BUTTON_SECONDARY}>Cancel</button>
                <button type="submit" disabled={busy !== null || !display.trim()} data-archway-action="cm.key.mint" className={`${BUTTON_PRIMARY} font-medium!`}>
                  {busy === "invite" ? "Adding…" : "Add staff"}
                </button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <GovernedFeedback feedback={feedback} />
      {approvals.map(({ id, display }) => (
        <Link key={id} href={`/approvals/${id}`} className="block break-words text-sm underline underline-offset-4">
          View approval request for {display}
        </Link>
      ))}
      {lostKey && feedback?.kind === "pending" && (
        <p className="text-sm">The key for “{lostKey.display}” cannot be shown again. Wait for revocation before replacing it.</p>
      )}
      {lostKey && <button type="button" className={dangerButton} disabled={busy !== null}
        onClick={() => setRevoking(lostKey)}>Revoke key for {lostKey.display}</button>}

      {consoleUrl ? (
        <p className="text-sm text-muted" data-testid="console-people-note">
          People in your organization are managed in{" "}
          <a href={consoleUrl} className="font-medium text-fg underline underline-offset-4">
            Console
          </a>
          .
        </p>
      ) : null}

      {!error && more && (
        <div className="space-y-3">
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
            <TabsList aria-label="Filter staff">
              {TABS.map((t) => <TabsTrigger key={t.id} value={t.id}>{t.label}</TabsTrigger>)}
            </TabsList>
          </Tabs>
          {selectedIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-3 text-sm" data-testid="staff-bulk-bar">
              <span className="font-medium text-fg">{selectedIds.length} selected</span>
              <button type="button" disabled={busy !== null} onClick={() => { setSelectedIds([]); setShowSelectedOnly(false); }} className="text-[13px] font-medium text-muted hover:text-fg">
                Clear selection
              </button>
              <button type="button" disabled={busy !== null} onClick={() => setShowSelectedOnly((v) => !v)} className={`ml-auto ${BUTTON_SECONDARY}`}>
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
            </div>
          )}
        </div>
      )}
      <SectionCard>
        {error ? (
          <div role="alert" className="banner banner-err">Could not load staff: {error}</div>
        ) : (
          <>
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]" data-testid="staff-table-scroll">
            <table className={`w-full border-collapse text-left text-sm ${more ? "min-w-[36rem]" : "table-fixed"}`} data-testid="staff-table">
              <thead>
                <tr className="border-b border-line text-xs text-dim">
                  <th hidden={!more} scope="col" className="w-8 pb-2 pr-2">
                    <SharedCheckbox
                      aria-label="Select all active staff"
                      checked={allSelectableChecked}
                      disabled={selectableShown.length === 0 || busy !== null}
                      onCheckedChange={selectedValue => toggleAllSelectable(selectedValue === true)}
                    />
                  </th>
                  <th scope="col" className="pb-2 pr-3 font-normal">Person</th>
                  <th scope="col" className="w-[27%] pb-2 pr-3 font-normal md:w-[21%]">Access</th>
                  <th scope="col" className="w-[21%] pb-2 pr-3 font-normal md:w-[19%]">Stores</th>
                  <th scope="col" className="w-5 pb-2 md:w-10"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.map((k) => {
                  const isSelf = k.principalId === currentPrincipalId;
                  const canRevoke = k.status === "active" && !isSelf && (k.role !== "owner" || ownerCount > 1);
                  const canEdit = !isSelf && k.status === "active" && k.role === "staff";
                  const summary = accessSummary(k);
                  return (
                    <tr key={k.id} data-testid="staff-row">
                      <td hidden={!more} className="py-2.5 pr-2">
                        <SharedCheckbox
                          aria-label={`Select ${k.display}`}
                          checked={selectedIds.includes(k.id)}
                          disabled={!canRevoke || busy !== null}
                          onCheckedChange={selectedValue => toggleRow(k.id, selectedValue === true)}
                        />
                      </td>
                      <td className="py-3 pr-2">
                        <Link href={`/users/${k.id}`} className="flex items-center gap-2 font-medium hover:underline">
                          <span aria-hidden className="hidden size-7 shrink-0 items-center justify-center rounded-full bg-surface-strong text-[11px] font-semibold text-muted sm:flex">
                            {k.display.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase()}
                          </span>
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {k.display}
                            {isSelf && <span className="ml-1 text-xs font-normal text-muted">(You)</span>}
                            <span className="block text-xs font-normal text-muted">
                              {more || k.status !== "active" ? <StatusBadge label={STATUS_LABEL[k.status]} tone={k.status === "active" ? "success" : "neutral"} /> : "—"}
                            </span>
                          </span>
                        </Link>
                      </td>
                      <td className="py-2.5 pr-2 [overflow-wrap:anywhere]" data-testid="staff-access">
                        <span>{k.role === "owner" ? "Owner" : summary.label}</span>
                        <div hidden={!more}>
                          <span className="text-xs text-muted">{roleLabel(k.role)} · {k.role === "owner" ? "Full access" : k.permissionMode === "scoped" ? "Scoped" : "All staff areas"}</span>
                          {summary.scopes.length > 0 && <ul className="mt-1 flex flex-wrap gap-1" aria-label={`Scopes for ${k.display}`}>
                            {summary.scopes.map(scope => <li key={scope} className="rounded bg-hover px-1.5 py-0.5 text-xs text-muted">{scopeLabel(scope)}</li>)}
                          </ul>}
                        </div>
                      </td>
                      <td className="py-2.5 pr-2 [overflow-wrap:anywhere]">
                        {storeName || "—"}
                        {(nameCounts.get(k.display) ?? 0) > 1 ? (
                          <span className="block text-xs text-muted">{keyDescription(k)}</span>
                        ) : null}
                      </td>
                      <td className="py-2.5 text-right">
                        {!more ? (
                          <Link href={`/users/${k.id}`} className="inline-flex text-muted" aria-label={`Access for ${k.display}`}>
                            <ChevronRight className="size-4" aria-hidden />
                          </Link>
                        ) : canRevoke || canEdit ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" disabled={busy !== null} aria-label={`More actions for ${k.display}`} className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
                                <MoreHorizontal className="size-4" aria-hidden />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent>
                              {canEdit ? <DropdownMenuItem data-archway-action="cm.key.access_set" asChild><Link href={`/users/${k.id}`}>Change access</Link></DropdownMenuItem> : null}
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

      <div hidden={!more} className="space-y-3 text-sm">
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
              Outside tools
            </Link>
          </div>
        </div>
      </SectionCard>
      <Disclosure summary="For developers">
        {shown.map(k => <p key={k.id}>{k.display} · {keyDescription(k)}</p>)}
      </Disclosure>
      </div>
    </SettingsFrame>
  );
}
