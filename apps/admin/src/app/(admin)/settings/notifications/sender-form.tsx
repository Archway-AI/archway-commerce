"use client";

import { Field, SaveNotice, TextInput, usePartSave, useSettingsForm } from "../../../../components/settings-kit.tsx";
import Link from "next/link";
import { SectionCard } from "../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { senderBody, senderProblems } from "../../../../lib/general-form.ts";

type Sender = { senderName: string; senderAddress: string };

/** PATCH /settings (cm.shop.settings_update) rejects empty values, so validate sender fields before saving. */
export function SenderForm({ sender }: { sender: Sender }) {
  const save = usePartSave();
  const form = useSettingsForm<Sender>(sender, async (current, changed) => {
    // A cleared field is refused with a message under it. Nothing is sent, so the page never says "Saved" for a value it did not keep.
    const fields = senderProblems(current, changed);
    if (Object.keys(fields).length) return { kind: "error", message: "Nothing was saved. Fill in the field marked below.", fields };
    const body = senderBody(current, changed);
    return body ? save([{ label: "Sender", path: "/settings", body, keys: changed }]) : { kind: "saved" };
  });
  const err = form.fieldErrors;
  return (
    <>
      <SaveBar alwaysVisible dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.shop.settings_update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <SectionCard title="Sender" actions={<Link href="/settings/archway/email?connection=1" className="text-[13px] font-medium underline">Email delivery</Link>} description="Customer emails come from this name and address.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="shop-sender-name" label="Sender name" error={err["email.senderName"]}>
            <TextInput id="shop-sender-name" value={form.values.senderName} onChange={(x) => form.set("senderName", x)} error={err["email.senderName"]} />
          </Field>
          <Field id="shop-sender-email" label="Sender email" error={err["email.senderAddress"]}>
            <TextInput id="shop-sender-email" type="email" value={form.values.senderAddress} onChange={(x) => form.set("senderAddress", x)} error={err["email.senderAddress"]} />
          </Field>
        </div>
      </SectionCard>
    </>
  );
}
