"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Field, SaveNotice, TextInput, saveSettings, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { EditorPanel } from "../../../../../components/editor-panel.tsx";
import { Button, Disclosure } from "@archwayai/ui/ui";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { SettingsImageInput } from "../../../../../components/settings-image-input.tsx";

type Brand = { slogan: string | null; shortDescription: string | null; logoUrl?: string | null; squareLogoUrl?: string | null; coverUrl?: string | null };
type Values = { logoUrl: string; squareLogoUrl: string; coverUrl: string; slogan: string; shortDescription: string };
type ImageKey = "logoUrl" | "squareLogoUrl" | "coverUrl";

/** PUT /brand takes only the fields it is given; an empty value clears the field. */
async function saveBrand(current: Values, changed: (keyof Values)[]) {
  const body = Object.fromEntries(changed.map((key) => [key, current[key].trim() || null]));
  return saveSettings("/brand", "PUT", body);
}

export function BrandForm({ brand }: { brand: Brand }) {
  const opened: Values = {
    logoUrl: brand.logoUrl ?? "", squareLogoUrl: brand.squareLogoUrl ?? "", coverUrl: brand.coverUrl ?? "",
    slogan: brand.slogan ?? "", shortDescription: brand.shortDescription ?? "",
  };
  const router = useRouter();
  const form = useSettingsForm<Values>(opened, saveBrand);
  const [uploads, setUploads] = useState(0);
  const onUploading = (busy: boolean) => setUploads((count) => busy ? count + 1 : count - 1);
  const v = form.values;
  const err = form.fieldErrors;
  const image = (key: ImageKey) => (url: string) => form.set(key, url);

  return (
    <EditorPanel title="Brand" back="/settings/general" dirty={form.dirty || uploads > 0} busy={form.busy || uploads > 0}
      footer={<div className="flex w-full justify-end gap-2">
        <Button variant="secondary" size="sm" className="border-line bg-surface" disabled={form.busy || uploads > 0} onClick={() => form.dirty ? form.discard() : router.push("/settings/general")}>Cancel</Button>
        <Button variant="primary" size="sm" disabled={!form.dirty || form.busy || uploads > 0} onClick={form.submit} data-archway-action="cm.brand.set">{form.busy ? "Saving…" : "Save brand"}</Button>
      </div>}>
      {uploads > 0 && <p role="status">Uploading brand images…</p>}
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      {([["logoUrl", "Default logo address"], ["squareLogoUrl", "Square logo address"], ["coverUrl", "Cover image"]] as const).map(([key, label]) => (
        <Field key={key} id={key} label={label} error={err[key]}>
          <TextInput id={key} value={v[key]} onChange={image(key)} error={err[key]} />
        </Field>
      ))}
        <Field id="brand-slogan" label="Slogan" error={err.slogan}>
          <TextInput id="brand-slogan" value={v.slogan} onChange={(x) => form.set("slogan", x)} error={err.slogan} placeholder="Thoughtfully made essentials" />
        </Field>
        <Field id="brand-description" label="Short description" error={err.shortDescription}>
          <TextInput id="brand-description" value={v.shortDescription} onChange={(x) => form.set("shortDescription", x)} error={err.shortDescription} placeholder="Independent goods shipped worldwide." />
        </Field>
      <Disclosure summary="Upload images" openOnError>
        <SectionCard title="Logos">
          <div className="space-y-5">
            <SettingsImageInput onUploading={onUploading} label="Default logo" help="Used for most common logo applications. Recommended width is 512 px or more." shape="wide" value={v.logoUrl} onChange={image("logoUrl")} />
            <SettingsImageInput onUploading={onUploading} label="Square logo" help="Used by some social media channels. May be cropped into a circle. Recommended size is 512 x 512 px or more." shape="square" value={v.squareLogoUrl} onChange={image("squareLogoUrl")} />
          </div>
          {err.logoUrl ?? err.squareLogoUrl ? <p role="alert" className="text-xs text-danger">{err.logoUrl ?? err.squareLogoUrl}</p> : null}
        </SectionCard>

        <SectionCard title="Cover image">
          <SettingsImageInput onUploading={onUploading} label="Cover image" help="Recommended size is 1920 x 1080 px or more." shape="cover" value={v.coverUrl} onChange={image("coverUrl")} />
          {err.coverUrl ? <p role="alert" className="text-xs text-danger">{err.coverUrl}</p> : null}
        </SectionCard>
      </Disclosure>
    </EditorPanel>
  );
}
