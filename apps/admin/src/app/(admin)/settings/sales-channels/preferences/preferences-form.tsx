"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { EditorPanel } from "../../../../../components/editor-panel.tsx";
import { Button } from "@archwayai/ui/ui";

import { SettingsImageInput } from "../../../../../components/settings-image-input.tsx";
import { Field, SaveNotice, TextInput, saveSettings, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { Textarea } from "../../../../../components/ui/input.tsx";
import { settingsPatchBody } from "../../../../../lib/platform-settings.ts";
import type { SettingsPageView } from "../../../../../lib/settings-types.ts";

export function PreferencesForm({ settings }: Pick<SettingsPageView, "settings">) {
  const [uploading, setUploading] = useState(false);
  const title = "onlineStore.homePageTitle";
  const description = "onlineStore.metaDescription";
  const image = "onlineStore.socialSharingImageUrl";
  const router = useRouter();
  const form = useSettingsForm({
    [title]: settings[title] ?? "",
    [description]: settings[description] ?? "",
    [image]: settings[image] ?? "",
  }, (values, changed) => saveSettings("/settings", "PATCH", settingsPatchBody(values, changed)));

  return (
    <EditorPanel title="Online store preferences" back="/settings/sales-channels" dirty={form.dirty || uploading} busy={form.busy || uploading}
      footer={<div className="flex w-full justify-end gap-2">
        <Button variant="secondary" size="sm" className="border-line bg-surface" disabled={form.busy || uploading} onClick={() => form.dirty ? form.discard() : router.push("/settings/sales-channels")}>Cancel</Button>
        <Button variant="primary" size="sm" disabled={!form.dirty || form.busy || uploading} onClick={form.submit} data-archway-action="cm.shop.settings_update">{form.busy ? "Saving…" : "Save"}</Button>
      </div>}>
      {uploading && <p role="status">Uploading social image…</p>}
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <fieldset disabled={form.busy} className="space-y-5">
        <Field id="home-page-title" label="Home page title" error={form.fieldErrors[title]}>
          <TextInput id="home-page-title" value={form.values[title]} onChange={(text) => form.set(title, text)} error={form.fieldErrors[title]} />
        </Field>
        <Field id="home-meta-description" label="Description" error={form.fieldErrors[description]}>
          <Textarea id="home-meta-description" rows={3} value={form.values[description]}
            aria-invalid={form.fieldErrors[description] ? true : undefined}
            aria-describedby={form.fieldErrors[description] ? "home-meta-description-error" : undefined}
            onChange={(event) => form.set(description, event.target.value)} />
        </Field>
        <SettingsImageInput label="Social sharing image" help="The image for links to your online store." shape="cover"
          value={form.values[image]} onChange={(url) => form.set(image, url)} onUploading={setUploading} />
        {form.fieldErrors[image] && <p role="alert" className="text-xs text-danger">{form.fieldErrors[image]}</p>}
      </fieldset>
    </EditorPanel>
  );
}
