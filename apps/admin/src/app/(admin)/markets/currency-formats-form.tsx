"use client";

import { Field, SaveNotice, TextInput, saveVersioned, useHeldVersions, useSettingsForm } from "../../../components/settings-kit.tsx";
import { SectionCard } from "../../../components/settings-screen.tsx";
import { SaveBar } from "../../../components/save-bar.tsx";
import { FORMAT_KEYS, openedValues, requestBody } from "../../../lib/general-form.ts";
import { moneyFormatPreview } from "../../../lib/settings-form.ts";
import type { ShopDetailsResponse } from "../../../lib/settings-types.ts";

const LABELS: Record<(typeof FORMAT_KEYS)[number], string> = {
  moneyFormat: "HTML without currency",
  moneyWithCurrencyFormat: "HTML with currency",
  moneyInEmailsFormat: "Email without currency",
  moneyWithCurrencyInEmailsFormat: "Email with currency",
};

type Formats = Pick<ReturnType<typeof openedValues>, (typeof FORMAT_KEYS)[number]>;

/** Markets saves currency formats through PATCH /shop (cm.shop.update). */
export function CurrencyFormatsForm({ shop }: { shop: ShopDetailsResponse }) {
  const all = openedValues(shop);
  const opened: Formats = Object.fromEntries(FORMAT_KEYS.map((k) => [k, all[k]])) as Formats;
  // The version the next save sends is the one the last save answered with: the page's stays old until its refresh lands.
  const { held, onVersion } = useHeldVersions({ shop: shop.version });
  const form = useSettingsForm<Formats>(opened, (current, changed) => saveVersioned("/shop", "PATCH", requestBody({ ...all, ...current }, changed, held.shop), "shop", onVersion));
  const err = form.fieldErrors;
  return (
    <>
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action="cm.shop.update" />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      <SectionCard title={`Currency formatting (${shop.currencyCode})`} description="How prices are written in your store and emails. Use {{amount}} where the number goes.">
        <div className="grid gap-4 sm:grid-cols-2">
          {FORMAT_KEYS.map((k) => (
            <Field key={k} id={`shop-${k}`} label={LABELS[k]} help={`Looks like: ${moneyFormatPreview(form.values[k], 1000, shop.currencyCode)}`} error={err[`currencyFormats.${k}`]}>
              <TextInput id={`shop-${k}`} value={form.values[k]} onChange={(x) => form.set(k, x)} error={err[`currencyFormats.${k}`]} />
            </Field>
          ))}
        </div>
      </SectionCard>
    </>
  );
}
