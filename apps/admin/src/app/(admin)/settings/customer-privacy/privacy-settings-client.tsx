"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { Field, NoticeBanner, SectionCard, Toggle, inputClass } from "../../../../components/settings-screen.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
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
      setSaved(result.data);
      setDraft(result.data);
      setLocalErrors({});
    }
  }

  function discard() {
    setDraft(saved);
    setLocalErrors({});
    write.setNotice(null);
  }

  const err = (field: string) => localErrors[field] ?? fieldError(write.errors, field);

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
      <SaveBar
        dirty={dirty && !readOnly}
        saving={write.busy}
        onSave={() => void save()}
        onDiscard={discard}
        action="privacy.save"
        gutter="settings"
      />
      <NoticeBanner notice={write.notice} />

      <SectionCard title="Privacy settings">
        <SummaryList>
          <SummaryRow
            label="Privacy policy"
            value="Tell customers what personal data you collect and how you use it"
            aside={<Badge variant={policyPublished ? "success" : "neutral"}>{policyPublished ? "Published" : "No policy set"}</Badge>}
            href="/settings/policies#policy-privacy_policy"
          />
          <SummaryRow
            label="Customer data requests"
            value="Open a customer and find Privacy requests. Only an owner can record a request or redact personal data."
            href="/customers"
          />
          <SummaryRow
            label="Cookie banner"
            value={draft.bannerEnabled ? `Shown in ${summarizeRegions(draft.bannerRegions)}` : "Off"}
            aside={<Badge variant={draft.bannerEnabled ? "success" : "neutral"}>{draft.bannerEnabled ? "Active" : "Off"}</Badge>}
            href="#cookie-banner"
          />
          <SummaryRow
            label="Data sharing opt-out page"
            value={draft.optOutEnabled ? `Active at /pages/${draft.optOutPageSlug} (${summarizeRegions(draft.optOutRegions)})` : "Off"}
            aside={<Badge variant={draft.optOutEnabled ? "success" : "neutral"}>{draft.optOutEnabled ? "Active" : "Off"}</Badge>}
            href="#data-sharing-opt-out"
          />
        </SummaryList>
      </SectionCard>

      <SectionCard
        id="cookie-banner"
        title="Cookie banner"
        description="Ask customers for consent to analytics, marketing, and preference cookies in selected regions."
      >
        <Toggle
          id="privacy-banner-enabled"
          checked={draft.bannerEnabled}
          disabled={readOnly}
          onChange={(bannerEnabled) => setDraft((prev) => ({ ...prev, bannerEnabled }))}
          label="Show cookie banner on storefront"
        />

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <fieldset disabled={readOnly} className="space-y-2">
              <legend className="text-xs font-medium text-fg">Regions</legend>
              <div className="grid grid-cols-2 gap-1.5 rounded-[var(--radius-md)] border border-line p-2.5">
                {PRIVACY_REGION_OPTIONS.map((region) => {
                  const checked = draft.bannerRegions.includes(region.code);
                  return (
                    <label key={region.code} className="flex cursor-pointer items-center gap-2 text-xs text-fg">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setDraft((prev) => ({ ...prev, bannerRegions: toggleRegion(prev.bannerRegions, region.code) }))
                        }
                        className="size-3.5 accent-[var(--color-primary)]"
                      />
                      <span>{region.label}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Placement" htmlFor="privacy-banner-position">
                <NativeSelect
                  id="privacy-banner-position"
                  value={draft.bannerPosition}
                  disabled={readOnly}
                  onChange={(e) => setDraft((prev) => ({ ...prev, bannerPosition: e.target.value as BannerPosition }))}
                  className={inputClass}
                >
                  {BANNER_POSITION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </NativeSelect>
              </Field>

              <Field label="Appearance" htmlFor="privacy-banner-theme">
                <NativeSelect
                  id="privacy-banner-theme"
                  value={draft.bannerTheme}
                  disabled={readOnly}
                  onChange={(e) => setDraft((prev) => ({ ...prev, bannerTheme: e.target.value as BannerTheme }))}
                  className={inputClass}
                >
                  {BANNER_THEME_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </NativeSelect>
              </Field>
            </div>

            {draft.bannerTheme === "custom" && (
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Background" htmlFor="privacy-banner-bg" error={err("bannerBgHex")}>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      aria-label="Background color picker"
                      value={/^#[0-9a-fA-F]{6}$/.test(draft.bannerBgHex) ? draft.bannerBgHex : "#ffffff"}
                      disabled={readOnly}
                      onChange={(e) => setDraft((prev) => ({ ...prev, bannerBgHex: e.target.value }))}
                      className="h-9 w-9 shrink-0 cursor-pointer rounded border border-line bg-surface p-0.5"
                    />
                    <input
                      id="privacy-banner-bg"
                      type="text"
                      value={draft.bannerBgHex}
                      disabled={readOnly}
                      onChange={(e) => setDraft((prev) => ({ ...prev, bannerBgHex: e.target.value }))}
                      className={inputClass}
                    />
                  </div>
                </Field>
                <Field label="Text" htmlFor="privacy-banner-text" error={err("bannerTextHex")}>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      aria-label="Text color picker"
                      value={/^#[0-9a-fA-F]{6}$/.test(draft.bannerTextHex) ? draft.bannerTextHex : "#111827"}
                      disabled={readOnly}
                      onChange={(e) => setDraft((prev) => ({ ...prev, bannerTextHex: e.target.value }))}
                      className="h-9 w-9 shrink-0 cursor-pointer rounded border border-line bg-surface p-0.5"
                    />
                    <input
                      id="privacy-banner-text"
                      type="text"
                      value={draft.bannerTextHex}
                      disabled={readOnly}
                      onChange={(e) => setDraft((prev) => ({ ...prev, bannerTextHex: e.target.value }))}
                      className={inputClass}
                    />
                  </div>
                </Field>
                <Field label="Button" htmlFor="privacy-banner-button" error={err("bannerButtonHex")}>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      aria-label="Button color picker"
                      value={/^#[0-9a-fA-F]{6}$/.test(draft.bannerButtonHex) ? draft.bannerButtonHex : "#111827"}
                      disabled={readOnly}
                      onChange={(e) => setDraft((prev) => ({ ...prev, bannerButtonHex: e.target.value }))}
                      className="h-9 w-9 shrink-0 cursor-pointer rounded border border-line bg-surface p-0.5"
                    />
                    <input
                      id="privacy-banner-button"
                      type="text"
                      value={draft.bannerButtonHex}
                      disabled={readOnly}
                      onChange={(e) => setDraft((prev) => ({ ...prev, bannerButtonHex: e.target.value }))}
                      className={inputClass}
                    />
                  </div>
                </Field>
              </div>
            )}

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
                rows={3}
                maxLength={1000}
                value={draft.bannerBody}
                disabled={readOnly}
                onChange={(e) => setDraft((prev) => ({ ...prev, bannerBody: e.target.value }))}
                className={inputClass}
              />
            </Field>

            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Accept button" htmlFor="privacy-banner-accept" error={err("bannerAcceptLabel")}>
                <input
                  id="privacy-banner-accept"
                  type="text"
                  maxLength={60}
                  value={draft.bannerAcceptLabel}
                  disabled={readOnly}
                  onChange={(e) => setDraft((prev) => ({ ...prev, bannerAcceptLabel: e.target.value }))}
                  className={inputClass}
                />
              </Field>
              <Field label="Decline button" htmlFor="privacy-banner-decline" error={err("bannerDeclineLabel")}>
                <input
                  id="privacy-banner-decline"
                  type="text"
                  maxLength={60}
                  value={draft.bannerDeclineLabel}
                  disabled={readOnly}
                  onChange={(e) => setDraft((prev) => ({ ...prev, bannerDeclineLabel: e.target.value }))}
                  className={inputClass}
                />
              </Field>
              <Field label="Preferences button" htmlFor="privacy-banner-prefs" error={err("bannerPreferencesLabel")}>
                <input
                  id="privacy-banner-prefs"
                  type="text"
                  maxLength={60}
                  value={draft.bannerPreferencesLabel}
                  disabled={readOnly}
                  onChange={(e) => setDraft((prev) => ({ ...prev, bannerPreferencesLabel: e.target.value }))}
                  className={inputClass}
                />
              </Field>
            </div>
          </div>

          <div className="flex flex-col rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">Live preview</span>
              <div className="inline-flex rounded-[var(--radius-sm)] border border-line bg-surface p-0.5 text-xs" role="tablist" aria-label="Cookie preview mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === "banner"}
                  onClick={() => setPreviewTab("banner")}
                  className={`rounded px-2.5 py-1 font-medium ${previewTab === "banner" ? "bg-primary text-on-primary" : "text-muted hover:text-fg"}`}
                >
                  Banner
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={previewTab === "preferences"}
                  onClick={() => setPreviewTab("preferences")}
                  className={`rounded px-2.5 py-1 font-medium ${previewTab === "preferences" ? "bg-primary text-on-primary" : "text-muted hover:text-fg"}`}
                >
                  Preferences
                </button>
              </div>
            </div>

            <div className={`flex min-h-[260px] flex-1 rounded-[var(--radius-md)] border border-dashed border-line bg-bg p-3 ${placementHint}`}>
              {previewTab === "banner" ? (
                <div
                  data-testid="cookie-banner-preview"
                  style={{
                    backgroundColor: colors.bg,
                    color: colors.text,
                    borderColor: colors.border,
                  }}
                  className={`rounded-[var(--radius-md)] border p-3.5 shadow-sm ${
                    draft.bannerPosition === "bottom_bar" ? "w-full" : "w-full max-w-xs"
                  }`}
                >
                  <p className="text-xs font-semibold">{draft.bannerHeading || "We value your privacy"}</p>
                  <p className="mt-1 text-[11px] leading-relaxed" style={{ color: colors.muted }}>
                    {draft.bannerBody || "We use cookies to improve your browsing experience."}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <span
                      style={{ backgroundColor: colors.button, color: colors.buttonText }}
                      className="inline-flex items-center rounded px-2.5 py-1 text-[11px] font-medium"
                    >
                      {draft.bannerAcceptLabel || "Accept all"}
                    </span>
                    <span
                      style={{ borderColor: colors.border, color: colors.text }}
                      className="inline-flex items-center rounded border px-2.5 py-1 text-[11px] font-medium"
                    >
                      {draft.bannerDeclineLabel || "Decline"}
                    </span>
                    <span
                      style={{ color: colors.text }}
                      className="inline-flex items-center px-1.5 py-1 text-[11px] underline underline-offset-2"
                    >
                      {draft.bannerPreferencesLabel || "Preferences"}
                    </span>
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
                      <span>Personalization</span>
                      <span className="opacity-75">Optional</span>
                    </div>
                  </div>
                  <div className="mt-3 flex justify-end gap-1.5">
                    <span
                      style={{ borderColor: colors.border, color: colors.text }}
                      className="inline-flex items-center rounded border px-2.5 py-1 text-[11px] font-medium"
                    >
                      {draft.bannerDeclineLabel || "Decline"}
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
          </div>
        </div>
      </SectionCard>

      <SectionCard
        id="data-sharing-opt-out"
        title="Data sharing opt-out page"
        description="Let customers opt out of the sale or sharing of personal information for targeted advertising."
      >
        <Toggle
          id="privacy-optout-enabled"
          checked={draft.optOutEnabled}
          disabled={readOnly}
          onChange={(optOutEnabled) => setDraft((prev) => ({ ...prev, optOutEnabled }))}
          label="Enable data sharing opt-out page"
        />

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            <fieldset disabled={readOnly} className="space-y-2">
              <legend className="text-xs font-medium text-fg">Regions</legend>
              <div className="grid grid-cols-2 gap-1.5 rounded-[var(--radius-md)] border border-line p-2.5">
                {PRIVACY_REGION_OPTIONS.map((region) => {
                  const checked = draft.optOutRegions.includes(region.code);
                  return (
                    <label key={region.code} className="flex cursor-pointer items-center gap-2 text-xs text-fg">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setDraft((prev) => ({ ...prev, optOutRegions: toggleRegion(prev.optOutRegions, region.code) }))
                        }
                        className="size-3.5 accent-[var(--color-primary)]"
                      />
                      <span>{region.label}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <Field
              label="Page URL handle"
              htmlFor="privacy-optout-slug"
              hint={`Customers can visit /pages/${draft.optOutPageSlug || "do-not-sell"}`}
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
      </SectionCard>

      <SectionCard
        title="Marketing settings"
        description="Control whether customers see an email marketing consent checkbox during checkout."
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Toggle
            id="privacy-checkout-email-marketing"
            checked={draft.checkoutEmailMarketingEnabled}
            disabled={readOnly}
            onChange={(checkoutEmailMarketingEnabled) =>
              setDraft((prev) => ({ ...prev, checkoutEmailMarketingEnabled }))
            }
            label="Show email marketing sign-up checkbox at checkout"
          />
          <Link
            href="/settings/checkout"
            className="text-xs font-medium text-fg underline underline-offset-4 hover:text-muted"
          >
            Edit checkout checkbox label and preselected regions
          </Link>
        </div>
      </SectionCard>
    </div>
  );
}
