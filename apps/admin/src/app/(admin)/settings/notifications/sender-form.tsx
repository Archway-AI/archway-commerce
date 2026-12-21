"use client";

import { Field, SaveNotice, TextInput, saveSettings, useSettingsForm } from "../../../../components/settings-kit.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { senderBody, senderProblems } from "../../../../lib/general-form.ts";

type Sender = { senderName: string; senderAddress: string };

/** PATCH /settings (cm.shop.settings_update) rejects empty values, so validate sender fields before saving. */
export function SenderForm({ sender }: { sender: Sender }) {
  const form = useSettingsForm<Sender>(sender, async (current, changed) => {
    // A cleared field is refused with a message under it. Nothing is sent, so the page never says "Saved" for a value it did not keep.
    const fields = senderProblems(current, changed);
    if (Object.keys(fields).length) return { kind: "error", message: "Nothing was saved. Fill in the field marked below.", fields };
    const body = senderBody(current, changed);
    return body ? saveSettings("/settings", "PATCH", body) : { kind: "saved" };
  });
  const err = form.fieldErrors;
  return (
    <>
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.shop.settings_update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <SectionCard title="Sender email" description="The email your store uses to send and receive emails from your customers">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="shop-sender-name" label="Sender name" help="Customer emails come from this name." error={err["email.senderName"]}>
            <TextInput id="shop-sender-name" value={form.values.senderName} onChange={(x) => form.set("senderName", x)} error={err["email.senderName"]} />
          </Field>
          <Field id="shop-sender-email" label="Sender email" help="Customer emails come from this address." error={err["email.senderAddress"]}>
            <TextInput id="shop-sender-email" type="email" value={form.values.senderAddress} onChange={(x) => form.set("senderAddress", x)} error={err["email.senderAddress"]} />
          </Field>
        </div>
        <SummaryList>
          <SummaryRow label="Email delivery" value="The service that sends your store's emails, and its test" href="/settings/archway/email" />
        </SummaryList>
      </SectionCard>
    </>
  );
}
