"use client";

import { SaveBar } from "../../../../components/save-bar.tsx";
import { Field, SaveNotice, SelectInput, SHOP_SETTINGS_ACTION, saveSettings, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import type { PaymentsView } from "../../../../lib/settings-types.ts";

const labels = {
  automatic: "Automatically at checkout",
  manual: "Manually from the order",
  manual_on_fulfill: "Automatically at first fulfillment",
};

export function CaptureSettings({ capture }: { capture: PaymentsView["capture"] }) {
  const form = useSettingsForm({ captureMethod: capture.method }, (payments) => saveSettings("/settings", "PATCH", { payments }));
  return (
    <SectionCard title="Payment configuration" description="This change applies to new checkouts. Subscriptions and unsupported methods always capture automatically.">
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action={SHOP_SETTINGS_ACTION} />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <Field id="capture-method" label="Payment capture method" help={form.dirty ? undefined : capture.detail} error={form.fieldErrors["payments.captureMethod"]}>
        <SelectInput id="capture-method" value={form.values.captureMethod}
          options={capture.options.map(value => ({ value, label: labels[value] }))}
          onChange={value => {
            const method = capture.options.find(option => option === value);
            if (method) form.set("captureMethod", method);
          }} />
      </Field>
    </SectionCard>
  );
}
