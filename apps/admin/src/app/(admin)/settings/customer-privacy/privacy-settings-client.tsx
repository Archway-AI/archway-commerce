"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { SettingsSelect } from "../../../../components/settings-select.tsx";
import Link from "next/link";
import { Switch } from "@archwayai/ui/ui";
import { ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../../../../components/ui/popover.tsx";
import { useMemo, useState } from "react";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Field, NoticeBanner, SectionCard, inputClass } from "../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";
import { Badge } from "../../../../components/ui/badge.tsx";
import {
  BANNER_POSITION_OPTIONS,
  BANNER_THEME_OPTIONS,
  PRIVACY_REGION_OPTIONS,
  bannerPreviewColors,
  privacyPatch,
  summarizeRegions,
  toggleRegion,
  validatePrivacyDraft,
} from "../../../../lib/privacy-settings.ts";
import type { BannerPosition, BannerTheme, PrivacySettingsResponse } from "../../../../lib/settings-types.ts";
import { fieldError } from "../../../../lib/settings-write.ts";

function Toggle({ id, label, checked, onChange, disabled }: { id: string; label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <Switch id={id} aria-label={label} checked={checked} onCheckedChange={onChange} disabled={!!disabled} />;
}

function Regions({ value, readOnly, onChange }: { value: string[]; readOnly: boolean; onChange: (regions: string[]) => void }) {
  return (
    <div className="space-y-1">
      <div className="text-[13px] font-medium">Regions</div>
      <Popover>
        <PopoverTrigger disabled={readOnly} aria-label="Regions"
          className="flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-left text-sm">
          {summarizeRegions(value).replace(" (EEA)", "")}
          <ChevronDown aria-hidden className="size-4 shrink-0 text-muted" />
        </PopoverTrigger>
        <PopoverContent className="max-h-[var(--radix-popover-content-available-height)] space-y-2 overflow-y-auto">
          {PRIVACY_REGION_OPTIONS.map(region => (
            <label key={region.code} className="flex items-center gap-2 text-sm">
              <SharedCheckbox checked={value.includes(region.code)} disabled={readOnly}
                onCheckedChange={() => onChange(toggleRegion(value, region.code))} />
              {region.label}
            </label>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function PrivacySettingsClient({
  initial,
  policyPublished,
  readOnly,
}: {
  initial: PrivacySettingsResponse;
  policyPublished: boolean;
  readOnly: boolean;
}) {
  const [saved, setSaved] = useState<PrivacySettingsResponse>(initial);
  const [draft, setDraft] = useState<PrivacySettingsResponse>(initial);
  const [editPage, setEditPage] = useState(false);
  const [previewTab, setPreviewTab] = useState<"banner" | "preferences">("banner");
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
  const write = useSettingsWrite();

  const patch = useMemo(() => privacyPatch(saved, draft), [saved, draft]);
  const dirty = patch !== null;
  const colors = useMemo(() => bannerPreviewColors(draft), [draft]);

  async function save() {
    if (!patch || readOnly) return;
    const validation = validatePrivacyDraft(draft);
    setLocalErrors(validation);
    if (Object.keys(validation).length > 0) return;

    const result = await write.run<PrivacySettingsResponse>(
      "/privacy-settings",
      { method: "PATCH", body: patch },
      "Customer privacy settings saved.",
    );
    if (result.kind === "ok") {
      const next = result.data.bannerEnabled == null ? draft : result.data;
      setSaved(next);
      setDraft(next);
      setLocalErrors({});
    }
  }

  function discard() {
    setDraft(saved);
    setLocalErrors({});
    write.setNotice(null);
  }

  const err = (field: string) => localErrors[field] ?? fieldError(write.errors, field);

  const editingPage = draft.optOutEnabled || editPage || err("optOutHeading") || err("optOutBody");
  const lightBanner = draft.bannerTheme === "light";
  const editingLabels = previewTab === "banner" || err("bannerAcceptLabel") || err("bannerDeclineLabel") || err("bannerPreferencesLabel");
  const placementHint =
    draft.bannerPosition === "center_modal"
      ? "items-center justify-center"
      : draft.bannerPosition === "bottom_left"
        ? "items-end justify-start"
        : draft.bannerPosition === "bottom_right"
          ? "items-end justify-end"
          : "items-end justify-stretch";

  return (
    <div className="space-y-4">
      <SaveBar alwaysVisible
        dirty={dirty && !readOnly}
        saving={write.busy}
        onSave={() => void save()}
        onDiscard={discard}
        action="cm.privacy.settings_update"
        gutter="settings"
      />
      <NoticeBanner notice={write.notice} />

      <SectionCard>
        <SummaryList>
          <SummaryRow
            label="Privacy policy"
            value={policyPublished ? "Published" : "Not published"}
            aside="Edit"
            href="/settings/policies#policy-privacy_policy"
          />
          <SummaryRow
            label="Customer data requests" aside="Open"
            value="Export or erase one customer. Only an owner can record a request or redact personal data."
            href="/customers"
          />
        </SummaryList>
      </SectionCard>

      <SectionCard
        id="cookie-banner"
        className="[&>div:first-child]:flex-nowrap"
        title="Cookie banner"
        description="Asks for consent to analytics, marketing and preference cookies"
        actions={<Toggle
          id="privacy-banner-enabled"
          checked={draft.bannerEnabled}
          disabled={readOnly}
          onChange={(bannerEnabled) => setDraft((prev) => ({ ...prev, bannerEnabled }))}
          label="Show cookie banner on storefront"
        />}
      >
        <div className="grid gap-4">
          <div className="space-y-3">
            <Regions value={draft.bannerRegions} readOnly={readOnly}
              onChange={bannerRegions => setDraft(prev => ({ ...prev, bannerRegions }))} />

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Placement" htmlFor="privacy-banner-position">
                <SettingsSelect
                  id="privacy-banner-position"
                  value={draft.bannerPosition}
                  disabled={readOnly}
                  onValueChange={(selected) => setDraft((prev) => ({ ...prev, bannerPosition: selected as BannerPosition }))}
                >
                  {BANNER_POSITION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.value === "bottom_bar" ? "Bottom" : opt.label}</option>
                  ))}
                </SettingsSelect>
              </Field>

              <Field label="Appearance" htmlFor="privacy-banner-theme">
                <SettingsSelect
                  id="privacy-banner-theme"
                  value={draft.bannerTheme}
                  disabled={readOnly}
                  onValueChange={(selected) => setDraft((prev) => ({ ...prev, bannerTheme: selected as BannerTheme }))}
                >
                  {BANNER_THEME_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </SettingsSelect>
              </Field>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              {([
                ["Background", "bannerBgHex", colors.bg],
                ["Text", "bannerTextHex", colors.text],
                ["Button", "bannerButtonHex", colors.button],
              ] as const).map(([label, key, preset]) => {
                const custom = draft.bannerTheme === "custom";
                const update = (value: string) => setDraft(prev => ({ ...prev, [key]: value }));
                return (
                  <Field key={key} label={label} htmlFor={key} error={err(key)}>
                    <div className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1.5 focus-within:ring-2">
                      <input type="color" aria-label={`${label} color picker`} value={preset} disabled={readOnly || !custom}
                        onChange={event => update(event.target.value)} className="size-5 shrink-0 rounded border border-line bg-transparent enabled:cursor-pointer [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:border-0" />
                      <input id={key} value={custom ? draft[key] : preset.toUpperCase()} disabled={readOnly || !custom}
                        onChange={event => update(event.target.value)} className="min-w-0 flex-1 bg-transparent font-mono! text-[13px]! outline-none" />
                    </div>
                  </Field>
                );
              })}
            </div>

            <Field label="Heading" htmlFor="privacy-banner-heading" error={err("bannerHeading")}>
              <input
                id="privacy-banner-heading"
                type="text"
                maxLength={160}
                value={draft.bannerHeading}
                disabled={readOnly}
                onChange={(e) => setDraft((prev) => ({ ...prev, bannerHeading: e.target.value }))}
                className={inputClass}
              />
            </Field>

            <Field label="Message" htmlFor="privacy-banner-body" error={err("bannerBody")}>
              <textarea
                id="privacy-banner-body"
                rows={2}
                maxLength={1000}
                value={draft.bannerBody}
                disabled={readOnly}
                onChange={(e) => setDraft((prev) => ({ ...prev, bannerBody: e.target.value }))}
                className={inputClass}
              />
            </Field>

          </div>
          <div className="flex min-w-0 flex-col">
            <div className={`flex min-h-32 flex-1 rounded-[var(--radius-md)] border border-line bg-surface-subtle ${placementHint}`}>
              {editingLabels ? (
                <div
                  data-testid="cookie-banner-preview"
                  style={lightBanner ? undefined : {
                    backgroundColor: colors.bg,
                    color: colors.text,
                    borderColor: colors.border,
                  }}
                  className={`rounded-[var(--radius-md)] p-3.5 ${
                    draft.bannerPosition === "bottom_bar" ? "w-full" : "w-full max-w-xs"
                  }`}
                >
                  <p className="text-sm font-medium">{draft.bannerHeading || "We value your privacy"}</p>
                  <p className="mt-2 text-[13px] leading-relaxed text-muted" style={lightBanner ? undefined : { color: colors.muted }}>
                    {draft.bannerBody || "We use cookies to improve your browsing experience."}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {([
                      ["Accept button", "bannerAcceptLabel"],
                      ["Decline button", "bannerDeclineLabel"],
                      ["Preferences button", "bannerPreferencesLabel"],
                    ] as const).map(([label, key]) => (
                      <div key={key} className="min-w-0">
                        <input aria-label={label} maxLength={60} value={draft[key]} disabled={readOnly}
                          onChange={event => setDraft(prev => ({ ...prev, [key]: event.target.value }))}
                          aria-invalid={!!err(key)} placeholder={label}
                          style={lightBanner ? undefined : key === "bannerAcceptLabel" ? { backgroundColor: colors.button, color: colors.buttonText } : { borderColor: colors.border }}
                          className={`max-w-full rounded px-2.5 py-1 text-[13px]! font-medium [field-sizing:content] ${key === "bannerPreferencesLabel" ? "bg-transparent " + (lightBanner ? "text-muted" : "") : "border border-line bg-surface"}`} />
                        {err(key) && <p role="alert" className="text-xs text-danger">{err(key)}</p>}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div
                  data-testid="cookie-preferences-preview"
                  style={{
                    backgroundColor: colors.bg,
                    color: colors.text,
                    borderColor: colors.border,
                  }}
                  className="w-full max-w-sm rounded-[var(--radius-md)] border p-3.5 shadow-sm"
                >
                  <p className="text-xs font-semibold">{draft.bannerPreferencesLabel || "Preferences"}</p>
                  <div className="mt-2.5 space-y-2 text-[11px]">
                    <div className="flex items-center justify-between gap-2 border-b pb-1.5" style={{ borderColor: colors.border }}>
                      <span>Essential</span>
                      <span className="font-medium opacity-75">Always on</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-b pb-1.5" style={{ borderColor: colors.border }}>
                      <span>Analytics</span>
                      <span className="opacity-75">Optional</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-b pb-1.5" style={{ borderColor: colors.border }}>
                      <span>Marketing</span>
                      <span className="opacity-75">Optional</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>Preferences</span>
                      <span className="opacity-75">Optional</span>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap justify-end gap-1.5">
                    <span
                      style={{ borderColor: colors.border, color: colors.text }}
                      className="inline-flex items-center rounded border px-2.5 py-1 text-[11px] font-medium"
                    >
                      {draft.bannerDeclineLabel || "Decline"}
                    </span>
                    <span
                      style={{ borderColor: colors.border, color: colors.text }}
                      className="inline-flex items-center rounded border px-2.5 py-1 text-[11px] font-medium"
                    >
                      {draft.bannerAcceptLabel || "Accept all"}
                    </span>
                    <span
                      style={{ backgroundColor: colors.button, color: colors.buttonText }}
                      className="inline-flex items-center rounded px-2.5 py-1 text-[11px] font-medium"
                    >
                      Save preferences
                    </span>
                  </div>
                </div>
              )}
            </div>
            <button type="button" className="mt-1 self-end text-xs text-muted hover:underline"
              onClick={() => setPreviewTab(editingLabels ? "preferences" : "banner")}
              disabled={!!(err("bannerAcceptLabel") || err("bannerDeclineLabel") || err("bannerPreferencesLabel"))}>
              {editingLabels ? "Preview preferences" : "Preview banner"}
            </button>
          </div>
        </div>
      </SectionCard>

      <SectionCard
        id="data-sharing-opt-out"
        className="[&>div:first-child]:flex-nowrap"
        title="Data sharing opt-out page"
        description="Customers can opt out of the sale or sharing of their data for ads"
        actions={<Toggle
          id="privacy-optout-enabled"
          checked={draft.optOutEnabled}
          disabled={readOnly}
          onChange={(optOutEnabled) => setDraft((prev) => ({ ...prev, optOutEnabled }))}
          label="Enable data sharing opt-out page"
        />}
      >
            <Field
              label="Page address"
              htmlFor="privacy-optout-slug"
              hint={`${draft.optOutEnabled ? "Customers visit" : "When enabled, customers visit"} /pages/${draft.optOutPageSlug || "do-not-sell"}`}
              error={err("optOutPageSlug")}
            >
              <input
                id="privacy-optout-slug"
                type="text"
                maxLength={64}
                value={draft.optOutPageSlug}
                disabled={readOnly}
                onChange={(e) => setDraft((prev) => ({ ...prev, optOutPageSlug: e.target.value }))}
                className={inputClass}
              />
            </Field>
        {!editingPage && <button type="button" onClick={() => setEditPage(true)} className="text-xs text-muted hover:underline">Edit page</button>}
        {editingPage && (
        <div className="grid gap-4">
          <div className="space-y-3">
            <Regions value={draft.optOutRegions} readOnly={readOnly}
              onChange={optOutRegions => setDraft(prev => ({ ...prev, optOutRegions }))} />



            <Field label="Heading" htmlFor="privacy-optout-heading" error={err("optOutHeading")}>
              <input
                id="privacy-optout-heading"
                type="text"
                maxLength={160}
                value={draft.optOutHeading}
                disabled={readOnly}
                onChange={(e) => setDraft((prev) => ({ ...prev, optOutHeading: e.target.value }))}
                className={inputClass}
              />
            </Field>

            <Field label="Explanation" htmlFor="privacy-optout-body" error={err("optOutBody")}>
              <textarea
                id="privacy-optout-body"
                rows={3}
                maxLength={2000}
                value={draft.optOutBody}
                disabled={readOnly}
                onChange={(e) => setDraft((prev) => ({ ...prev, optOutBody: e.target.value }))}
                className={inputClass}
              />
            </Field>
          </div>

          <div className="rounded-[var(--radius-md)] border border-line bg-surface-subtle p-4">
            <div className="text-xs font-medium text-muted">Storefront page preview</div>
            <div className="mt-3 rounded-[var(--radius-md)] border border-line bg-surface p-4">
              <p className="text-sm font-semibold text-fg">{draft.optOutHeading || "Your privacy choices"}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted">{draft.optOutBody}</p>
              <div className="mt-4 flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-line px-3 py-2 text-xs">
                <span className="font-medium text-fg">Opt out of data sharing</span>
                <Badge variant={draft.optOutEnabled ? "success" : "neutral"}>
                  {draft.optOutEnabled ? "Available" : "Disabled"}
                </Badge>
              </div>
              <p className="mt-2 font-mono text-[11px] text-muted">/pages/{draft.optOutPageSlug || "do-not-sell"}</p>
            </div>
          </div>
        </div>
        )}
      </SectionCard>

      <SectionCard
        title="Email sign-up at checkout"
        description={<>Show a consent checkbox for email marketing. <Link className="underline" href="/settings/checkout">Edit label and preselected regions</Link></>}
        actions={<Toggle
            id="privacy-checkout-email-marketing"
            checked={draft.checkoutEmailMarketingEnabled}
            disabled={readOnly}
            onChange={(checkoutEmailMarketingEnabled) =>
              setDraft((prev) => ({ ...prev, checkoutEmailMarketingEnabled }))
            }
            label="Show email marketing sign-up checkbox at checkout"
          />}
        className="[&>div:first-child]:flex-nowrap [&>div:last-child]:hidden"
      />

    </div>
  );
}
