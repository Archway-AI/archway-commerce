"use client";

import { SidePanel } from "@archwayai/ui/ui";
import { useState } from "react";
import { LeaveGuard, requestLeave } from "../../../../components/save-bar.tsx";
import { Field, SaveNotice, SelectInput, SHOP_SETTINGS_ACTION, usePartSave, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { primaryButton, secondaryButton, SectionCard } from "../../../../components/settings-screen.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import type { PaymentsView } from "../../../../lib/settings-types.ts";

const labels = {
  automatic: "Automatically at checkout",
  manual: "Manually",
  manual_on_fulfill: "Automatically at first fulfillment",
};

export function CaptureSettings({ capture }: { capture: PaymentsView["capture"] }) {
  const [open, setOpen] = useState(false);
  const save = usePartSave();
  const form = useSettingsForm({ captureMethod: capture.method }, (payments) => save([{ label: "Capture", keys: ["captureMethod"], path: "/settings", body: { payments } }]));
  function close() {
    if (form.busy) return;
    if (form.dirty) requestLeave(() => { form.discard(); setOpen(false); });
    else setOpen(false);
  }
  const method = form.values.captureMethod;
  const detail = method === capture.method && capture.detail !== labels[method] ? capture.detail : undefined;
  return (
    <SectionCard>
      <SummaryList>
        <SummaryRow label="Payment capture" value={labels[capture.method]} onClick={() => setOpen(true)} />
      </SummaryList>
      {open && (
        <SidePanel title="Payment capture" onClose={close} footer={
          <div className="flex w-full justify-end gap-2">
            <button type="button" className={secondaryButton} disabled={form.busy} onClick={close}>Cancel</button>
            <button type="button" className={primaryButton} disabled={form.busy || !form.dirty} data-archway-action={SHOP_SETTINGS_ACTION} onClick={() => void form.submit()}>
              {form.busy ? "Saving…" : "Save"}
            </button>
          </div>
        }>
          <LeaveGuard dirty={form.dirty} />
          <SaveNotice outcome={form.outcome} onReload={form.reload} />
          <fieldset disabled={form.busy} className="space-y-4">
            <Field id="capture-method" label="Capture method" help={detail} error={form.fieldErrors["payments.captureMethod"]}>
              <SelectInput id="capture-method" value={method}
                options={capture.options.map(value => ({ value, label: labels[value] }))}
                onChange={value => {
                  const next = capture.options.find(option => option === value);
                  if (next) form.set("captureMethod", next);
                }} />
            </Field>
            <p className="text-[13px] text-muted">Subscriptions and payment methods without a separate authorization still capture automatically. Open orders keep their existing capture method.</p>
          </fieldset>
        </SidePanel>
      )}
    </SectionCard>
  );
}
