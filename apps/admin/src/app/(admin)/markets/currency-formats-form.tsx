"use client";

import { Field, SaveNotice, TextInput, saveVersioned, useHeldVersions, useSettingsForm } from "../../../components/settings-kit.tsx";
import { useRouter } from "next/navigation";
import { Dialog, DialogContent, DialogTitle, DialogFooter, Button } from "@archwayai/ui/ui";
import { LeaveGuard, requestLeave } from "../../../components/save-bar.tsx";
import { FORMAT_KEYS, openedValues, requestBody } from "../../../lib/general-form.ts";
import { fractionDigitsForCurrency } from "../../../lib/format.ts";
import { moneyFormatPreview } from "../../../lib/settings-form.ts";
import type { ShopDetailsResponse } from "../../../lib/settings-types.ts";

const LABELS: Record<(typeof FORMAT_KEYS)[number], string> = {
  moneyFormat: "Without currency",
  moneyWithCurrencyFormat: "With currency",
  moneyInEmailsFormat: "Email without currency",
  moneyWithCurrencyInEmailsFormat: "Email with currency",
};

type Formats = Pick<ReturnType<typeof openedValues>, (typeof FORMAT_KEYS)[number]>;

/** Markets saves currency formats through PATCH /shop (cm.shop.update). */
export function CurrencyFormatsForm({ shop }: { shop: ShopDetailsResponse }) {
  const router = useRouter();
  const all = openedValues(shop);
  const opened: Formats = Object.fromEntries(FORMAT_KEYS.map((k) => [k, all[k]])) as Formats;
  // The version the next save sends is the one the last save answered with: the page's stays old until its refresh lands.
  const { held, onVersion } = useHeldVersions({ shop: shop.version });
  const form = useSettingsForm<Formats>(opened, (current, changed) => saveVersioned("/shop", "PATCH", requestBody({ ...all, ...current }, changed, held.shop), "shop", onVersion));
  const err = form.fieldErrors;
  const example = 92 * 10 ** fractionDigitsForCurrency(shop.currencyCode);
  return (
    <Dialog open onOpenChange={open => { if (!open && !form.busy) requestLeave(() => router.push("/markets")); }}>
      <DialogContent className="max-h-[85dvh] space-y-3 overflow-y-auto">
        <DialogTitle>Currency formatting</DialogTitle>
        <LeaveGuard dirty={form.dirty} />
        <p className="text-sm text-muted">Choose how prices appear in this store. Use {"{{amount}}"} where the number goes.</p>
        <p className="text-[13px] font-medium">Currency
          <span className="mt-1.5 block rounded-sm border border-line px-3 py-2 text-sm font-normal">{new Intl.DisplayNames("en", { type: "currency" }).of(shop.currencyCode)} ({shop.currencyCode})</span>
        </p>
        <SaveNotice outcome={form.outcome} onReload={form.reload} />
        <div className="grid gap-3">
          {(["moneyWithCurrencyFormat", "moneyFormat", "moneyWithCurrencyInEmailsFormat", "moneyInEmailsFormat"] as const).map((k) => (
            <Field key={k} id={`shop-${k}`} label={LABELS[k]} error={err[`currencyFormats.${k}`]}>
              <div className="group relative">
                <TextInput id={`shop-${k}`} value={form.values[k]} onChange={(x) => form.set(k, x)} error={err[`currencyFormats.${k}`]} />
                {!err[`currencyFormats.${k}`] && form.values[k] && <span aria-hidden className="pointer-events-none absolute inset-px flex items-center rounded-sm bg-bg px-3 text-sm font-normal group-focus-within:hidden">
                  {moneyFormatPreview(form.values[k], example, shop.currencyCode)}
                </span>}
              </div>
            </Field>
          ))}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={form.busy} onClick={() => requestLeave(() => router.push("/markets"))}>Cancel</Button>
          <Button type="button" disabled={!form.dirty || form.busy} onClick={form.submit} data-archway-action="cm.shop.update">Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
