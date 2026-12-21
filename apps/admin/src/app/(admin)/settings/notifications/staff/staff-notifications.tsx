"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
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

  async function write(next: string[]): Promise<SaveOutcome> {
    setBusy(true);
    setOutcome(null);
    const { outcome: result, answer } = await saveSettingsWithAnswer("/shop/details", "PATCH", { staffNotificationAddresses: next, ...(held === undefined ? {} : { expectedDigest: held }) });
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
          <ul aria-label="Recipients" className="divide-y divide-line overflow-hidden rounded-[var(--radius-md)] border border-line">
            {list.map((a) => (
              <li key={a} className="flex min-h-12 items-center gap-3 px-3 py-2">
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
        <DialogContent className="max-w-lg" aria-describedby="add-recipient-help">
          <DialogHeader>
            <DialogTitle>Add recipient</DialogTitle>
            <DialogDescription id="add-recipient-help">This address gets the staff notifications you have turned on.</DialogDescription>
          </DialogHeader>
          <form noValidate className="space-y-4 px-4 py-4" onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <Field id="staff-recipient" label="Email address" error={problem}>
              <TextInput id="staff-recipient" type="email" value={address} onChange={(x) => { setAddress(x); setProblem(undefined); }} error={problem} />
            </Field>
            <DialogFooter className="-mx-4 -mb-4">
              <button type="button" onClick={() => setAdding(false)} disabled={busy} className={BUTTON_SECONDARY}>Cancel</button>
              <button type="submit" disabled={busy} className={BUTTON_PRIMARY}>{busy ? "Adding…" : "Add recipient"}</button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
