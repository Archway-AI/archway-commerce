"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { GovernedFeedback, callAdminApi } from "../../../../../components/governed-notice.tsx";
import { Field, SaveNotice, TextInput, saveSettingsWithAnswer, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../../components/settings-patterns.tsx";
import { SectionCard, Toggle } from "../../../../../components/settings-screen.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { StatusBadge } from "../../../../../components/ui.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../../components/ui/dialog.tsx";
import { DropdownMenuItem } from "../../../../../components/ui/dropdown-menu.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import type { NotificationView } from "../../../../../lib/engine-types.ts";
import { checkRecipient, recipientCount } from "../recipients.ts";
import { RowMenu } from "../row-menu.tsx";

export type StaffAlertSpec = {
  handle: "staff_new_order" | "staff_new_return_request" | "staff_low_stock" | "staff_new_draft_order";
  label: string;
  topic: string;
  description: string;
};

/** The four staff alerts delivered to the shop's staff notification recipients (src/notifications/catalogue.ts & src/email/deliver.ts). */
export const STAFF_RECIPIENT_ALERTS: readonly StaffAlertSpec[] = [
  {
    handle: "staff_new_order",
    label: "New order",
    topic: "staff_notifications/new_order",
    description: "Notify recipients when a customer places an order.",
  },
  {
    handle: "staff_new_return_request",
    label: "New return request",
    topic: "returns/request",
    description: "Notify recipients when a customer submits a return request.",
  },
  {
    handle: "staff_low_stock",
    label: "Low stock alert",
    topic: "inventory_levels/low_stock",
    description: "Notify recipients when available inventory drops to or below its low-stock threshold.",
  },
  {
    handle: "staff_new_draft_order",
    label: "New draft order",
    topic: "draft_orders/create",
    description: "Notify recipients when a new draft order is created.",
  },
] as const;

type AlertState = {
  enabled: boolean;
  version: number;
};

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

  // Per-alert enabled state loaded from GET /api/admin/notifications so merchants can toggle any of the 4 staff alerts inline.
  const [alertStates, setAlertStates] = useState<Record<string, AlertState>>({});
  const [togglingHandle, setTogglingHandle] = useState<string | null>(null);
  const alertAction = useGovernedAction(
    STAFF_RECIPIENT_ALERTS.map((a) => ({ keyPrefix: `ui-staff-alert-${a.handle}`, subject: `updating ${a.label.toLowerCase()}` })),
  );

  useEffect(() => {
    let active = true;
    void callAdminApi<{ notifications?: NotificationView[] }>("/notifications")
      .then((res) => {
        if (!active || !res.ok || !Array.isArray(res.data?.notifications)) return;
        const map: Record<string, AlertState> = {};
        for (const item of res.data.notifications) {
          if (STAFF_RECIPIENT_ALERTS.some((a) => a.handle === item.handle)) {
            map[item.handle] = { enabled: item.enabled, version: item.version };
          }
        }
        setAlertStates(map);
      })
      .catch(() => {
        /* If template metadata fails to load, the edit links remain available. */
      });
    return () => {
      active = false;
    };
  }, []);

  async function toggleAlert(spec: StaffAlertSpec, nextEnabled: boolean) {
    const current = alertStates[spec.handle];
    if (!current || alertAction.busy) return;
    setTogglingHandle(spec.handle);
    const body = { enabled: nextEnabled, expectedVersion: current.version };
    const result = await alertAction.run({
      keyPrefix: `ui-staff-alert-${spec.handle}`,
      fingerprint: JSON.stringify({ handle: spec.handle, enabled: nextEnabled, version: current.version }),
      subject: `updating ${spec.label.toLowerCase()}`,
      noun: "notification",
      durable: false,
      call: (key) =>
        callAdminApi<{ notification?: NotificationView }>(`/notifications/${encodeURIComponent(spec.handle)}`, {
          method: "PATCH",
          body,
          idempotencyKey: key,
        }),
      ok: `${spec.label} ${nextEnabled ? "enabled" : "disabled"}.`,
    });
    setTogglingHandle(null);
    if (result?.outcome.kind === "done") {
      const data = result.answer?.data as { notification?: NotificationView } | null | undefined;
      const updated = data?.notification;
      setAlertStates((prev) => ({
        ...prev,
        [spec.handle]: {
          enabled: typeof updated?.enabled === "boolean" ? updated.enabled : nextEnabled,
          version: typeof updated?.version === "number" ? updated.version : current.version + 1,
        },
      }));
    }
  }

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
      <GovernedFeedback feedback={alertAction.feedback} onStartOver={alertAction.startOver} />
      <SectionCard
        title="Staff notifications"
        description="Emails sent to your staff recipients when something happens in your store. Toggle each alert or open its template to edit wording."
      >
        <ul aria-label="Staff alert topics" className="divide-y divide-line overflow-hidden rounded-[var(--radius-md)] border border-line">
          {STAFF_RECIPIENT_ALERTS.map((spec) => {
            const state = alertStates[spec.handle];
            return (
              <li key={spec.handle} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5" data-staff-alert={spec.handle}>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/settings/notifications/${spec.handle}`}
                      className="text-sm font-medium text-fg hover:underline underline-offset-4"
                    >
                      {spec.label}
                    </Link>
                    {state && (
                      <StatusBadge label={state.enabled ? "On" : "Off"} tone={state.enabled ? "success" : "neutral"} />
                    )}
                  </div>
                  <p className="text-xs text-muted">{spec.description}</p>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  {state && (
                    <Toggle
                      id={`staff-alert-toggle-${spec.handle}`}
                      checked={state.enabled}
                      disabled={alertAction.busy || togglingHandle === spec.handle}
                      onChange={(next) => { void toggleAlert(spec, next); }}
                      label={state.enabled ? "Enabled" : "Disabled"}
                    />
                  )}
                  <Link
                    href={`/settings/notifications/${spec.handle}`}
                    className="text-xs font-medium text-fg underline underline-offset-4 whitespace-nowrap"
                  >
                    Edit template
                  </Link>
                </div>
              </li>
            );
          })}
        </ul>
      </SectionCard>

      <SectionCard
        title="Store contact alerts"
        description="Dispute alerts are sent to your store's contact address rather than the staff recipient list."
      >
        <SummaryList>
          <SummaryRow
            label="Payment dispute"
            value="Review the template or toggle chargeback and inquiry notices sent to your store contact email."
            href="/settings/notifications/staff_order_dispute_update"
          />
        </SummaryList>
      </SectionCard>

      <SectionCard
        title="Recipients"
        description="Enabled staff notifications above are sent to all of these email addresses"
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
