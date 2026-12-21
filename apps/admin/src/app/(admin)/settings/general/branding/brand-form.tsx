"use client";

import { useState } from "react";
import { Field, SaveNotice, TextInput, saveSettings, useSettingsForm } from "../../../../../components/settings-kit.tsx";
import { SaveBar } from "../../../../../components/save-bar.tsx";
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
  const form = useSettingsForm<Values>(opened, saveBrand);
  const [uploads, setUploads] = useState(0);
  const onUploading = (busy: boolean) => setUploads((count) => busy ? count + 1 : count - 1);
  const v = form.values;
  const err = form.fieldErrors;
  const image = (key: ImageKey) => (url: string) => form.set(key, url);

  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty || uploads > 0} saving={form.busy || uploads > 0} note={uploads > 0 ? "Uploading brand images…" : undefined} onSave={form.submit} onDiscard={form.discard} action="cm.brand.set" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />

      <SectionCard title="What should you add?" description="Add the assets that identify your brand.">
        <div className="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <p className="text-xs font-semibold uppercase text-muted">Essential</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-fg"><li>Default logo</li><li>Square logo</li></ul>
          </div>
          <div>
            <p className="text-xs font-semibold uppercase text-muted">Additional</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-fg"><li>Cover image</li><li>Slogan</li><li>Short description</li></ul>
          </div>
        </div>
      </SectionCard>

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

      <SectionCard title="Slogan" description="Brand statement or tagline often used along with your logo">
        <Field id="brand-slogan" label="Slogan" error={err.slogan}>
          <TextInput id="brand-slogan" value={v.slogan} onChange={(x) => form.set("slogan", x)} error={err.slogan} placeholder="Thoughtfully made essentials" />
        </Field>
      </SectionCard>

      <SectionCard title="Short description" description="Description of your business often used in bios and listings">
        <Field id="brand-description" label="Short description" error={err.shortDescription}>
          <TextInput id="brand-description" value={v.shortDescription} onChange={(x) => form.set("shortDescription", x)} error={err.shortDescription} placeholder="Independent goods shipped worldwide." />
        </Field>
      </SectionCard>
    </div>
  );
}
