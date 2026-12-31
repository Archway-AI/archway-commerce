"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Field, SaveNotice, TextInput, saveSettingsWithAnswer, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../../components/settings-patterns.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../../components/ui/dialog.tsx";
import { DropdownMenuItem } from "../../../../../components/ui/dropdown-menu.tsx";
import { checkRecipient, recipientCount } from "../recipients.ts";
import { RowMenu } from "../row-menu.tsx";

/**
 * Adding or removing a recipient saves immediately. Every write sends the whole
 * list (PATCH /shop/details, cm.shop.details_update): the engine lower-cases it and drops repeats. It also sends `expectedDigest`, the digest of the list
 * this tab last saw, and the engine refuses it with a 409 when the list changed since (also when the write waited for approval). The digest is the
 * list's own guard: it is not the details version that General saves with, so a recipient add does not make an open General page stale, and a General
 * save does not make this list stale. The digest starts as the server's, follows it when the page is refreshed, and moves on with every write of this
 * tab at once, so a second write made before the refresh lands is not a false conflict.
 */
export function StaffNotifications({ recipients, digest }: { recipients: string[]; digest?: string | undefined }) {
  const router = useRouter();
  const [list, setList] = useState(recipients);
  const [held, setHeld] = useState(digest);
  const [seen, setSeen] = useState({ digest, recipients });
  // The server's list changed (after a refresh or another person's save): start again from it.
  if (digest !== seen.digest || (digest === undefined && JSON.stringify(recipients) !== JSON.stringify(seen.recipients))) {
    setSeen({ digest, recipients });
    setList(recipients);
    setHeld(digest);
  }
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [adding, setAdding] = useState(false);
  const [address, setAddress] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const sending = useRef(false);
  const [pending, setPending] = useState<{ body: { staffNotificationAddresses: string[]; expectedDigest?: string }; key: string } | null>(null);

  async function write(next: string[]): Promise<SaveOutcome> {
    const retry = pending;
    if (sending.current || (retry && JSON.stringify(retry.body.staffNotificationAddresses) !== JSON.stringify(next))) {
      const blocked: SaveOutcome = { kind: "error", message: "Confirm the earlier change before changing other recipients.", fields: {} };
      setOutcome(blocked);
      return blocked;
    }
    sending.current = true;
    setBusy(true);
    setOutcome(null);
    const request = retry ?? { key: crypto.randomUUID(), body: { staffNotificationAddresses: next, ...(held === undefined ? {} : { expectedDigest: held }) } };
    const { outcome, answer } = await saveSettingsWithAnswer("/shop/details", "PATCH", request.body, request.key);
    sending.current = false;
    const uncertain = outcome.kind !== "saved" && outcome.kind !== "approval" && (retry || (outcome.kind === "error" && outcome.code === "uncertain"));
    setPending(uncertain ? request : null);
    const result: SaveOutcome = uncertain ? { kind: "error", fields: {}, message: "This change may have been saved. Try again with the same recipient change to check." } : outcome;
    setBusy(false);
    setOutcome(result);
    if (result.kind === "saved") {
      const now = (answer as { shop?: { staffNotificationDigest?: unknown } } | null | undefined)?.shop?.staffNotificationDigest;
      if (typeof now === "string") setHeld(now);
      setList(next);
      router.refresh();
    }
    return result;
  }

  async function add() {
    const check = checkRecipient(address, list);
    if (!check.ok) return setProblem(check.message);
    const result = await write([...list, check.address]);
    if (result.kind === "error") return setProblem(result.fields.staffNotificationAddresses ?? result.message);
    // The list is out of date. The dialog closes so the notice (with Reload) is in view; the address is typed again after the reload.
    if (result.kind === "conflict") { setAdding(false); setAddress(""); setProblem(undefined); return; }
    setAdding(false);
    setAddress("");
    setProblem(undefined);
  }

  return (
    <>
      <SaveNotice outcome={outcome} onReload={() => { router.refresh(); setOutcome(null); }} />
      {pending && !adding && <button type="button" disabled={busy} className={BUTTON_SECONDARY} onClick={() => {
        if (pending) void write(pending.body.staffNotificationAddresses);
      }}>Try again</button>}
      <SectionCard title="Staff notifications" description="Emails sent to your team when something happens in your store">
        <SummaryList>
          <SummaryRow label="New order" value="Review the template and choose whether to notify recipients when a customer places an order." href="/settings/notifications/staff_new_order" />
        </SummaryList>
      </SectionCard>
      <SectionCard
        title="Recipients"
        description="Staff notifications are sent to these email addresses"
        actions={<button type="button" className={BUTTON_SECONDARY} onClick={() => { setAddress(""); setProblem(undefined); setAdding(true); }}>Add recipient</button>}
      >
        {list.length === 0 ? (
          <p className="text-sm text-muted">{recipientCount(0)}. Add an email address to start sending staff notifications.</p>
        ) : (
          <ul aria-label="Recipients" className="divide-y divide-line">
            {list.map((a) => (
              <li key={a} className="flex min-h-12 items-center gap-3 py-2">
                <span className="min-w-0 flex-1 break-all text-sm font-medium text-fg">{a}</span>
                <RowMenu label={a}>
                  <DropdownMenuItem destructive disabled={busy} onSelect={() => { void write(list.filter((x) => x !== a)); }}>Remove</DropdownMenuItem>
                </RowMenu>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <Dialog open={adding} onOpenChange={(open) => { if (!open && !busy) setAdding(false); }}>
        <DialogContent className="max-w-[30rem] [&_input[aria-invalid=true]]:border-danger!" aria-describedby="add-recipient-help">
          <DialogHeader>
            <DialogTitle>Add recipient</DialogTitle>
            <DialogDescription id="add-recipient-help">This address can receive enabled staff notifications.</DialogDescription>
          </DialogHeader>
          <form noValidate onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <Field id="staff-recipient" label="Email address" error={problem}>
              <TextInput id="staff-recipient" type="email" value={address} onChange={(x) => { setAddress(x); setProblem(undefined); }} error={problem} />
            </Field>
            <DialogFooter>
              <button type="button" onClick={() => setAdding(false)} disabled={busy} className={BUTTON_SECONDARY}>Cancel</button>
              <button type="submit" disabled={busy || Boolean(problem && !checkRecipient(address, list).ok)} className={`${BUTTON_PRIMARY} disabled:opacity-50`}>{busy ? "Adding…" : "Add recipient"}</button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
