"use client";

import { useState } from "react";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { SettingsImageInput } from "../../../../../components/settings-image-input.tsx";
import { Field, SaveNotice, TextInput, saveSettings, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { Textarea } from "../../../../../components/ui/input.tsx";
import { settingsPatchBody } from "../../../../../lib/platform-settings.ts";
import type { SettingsPageView } from "../../../../../lib/settings-types.ts";

export function PreferencesForm({ settings }: Pick<SettingsPageView, "settings">) {
  const [uploading, setUploading] = useState(false);
  const title = "onlineStore.homePageTitle";
  const description = "onlineStore.metaDescription";
  const image = "onlineStore.socialSharingImageUrl";
  const form = useSettingsForm({
    [title]: settings[title] ?? "",
    [description]: settings[description] ?? "",
    [image]: settings[image] ?? "",
  }, (values, changed) => saveSettings("/settings", "PATCH", settingsPatchBody(values, changed)));

  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty} saving={form.busy || uploading} onSave={form.submit} onDiscard={form.discard} action="cm.shop.settings_update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <SectionCard title="Social sharing image and SEO">
        <fieldset disabled={form.busy} className="space-y-5">
          <SettingsImageInput label="Social sharing image" help="The image for links to your online store." shape="cover"
            value={form.values[image]} onChange={(url) => form.set(image, url)} onUploading={setUploading} />
          {form.fieldErrors[image] && <p role="alert" className="text-xs text-danger">{form.fieldErrors[image]}</p>}
          <Field id="home-page-title" label="Home page title" error={form.fieldErrors[title]}>
            <TextInput id="home-page-title" value={form.values[title]} onChange={(text) => form.set(title, text)} error={form.fieldErrors[title]} />
          </Field>
          <Field id="home-meta-description" label="Meta description" error={form.fieldErrors[description]}>
            <Textarea id="home-meta-description" rows={4} value={form.values[description]}
              aria-invalid={form.fieldErrors[description] ? true : undefined}
              aria-describedby={form.fieldErrors[description] ? "home-meta-description-error" : undefined}
              onChange={(event) => form.set(description, event.target.value)} />
          </Field>
        </fieldset>
      </SectionCard>
    </div>
  );
}
