import type { BannerPosition, BannerTheme, PrivacySettingsResponse } from "./settings-types.ts";

export const PRIVACY_REGION_OPTIONS = [
  { code: "ALL", label: "All regions" },
  { code: "EEA", label: "European Economic Area (EEA)" },
  { code: "UK", label: "United Kingdom" },
  { code: "CH", label: "Switzerland" },
  { code: "CA", label: "Canada" },
  { code: "US_CA", label: "California (US)" },
  { code: "US_CO", label: "Colorado (US)" },
  { code: "US_CT", label: "Connecticut (US)" },
  { code: "US_VA", label: "Virginia (US)" },
  { code: "US_UT", label: "Utah (US)" },
  { code: "BR", label: "Brazil" },
] as const;

export const BANNER_POSITION_OPTIONS: readonly { value: BannerPosition; label: string }[] = [
  { value: "bottom_bar", label: "Bottom bar" },
  { value: "bottom_left", label: "Bottom left" },
  { value: "bottom_right", label: "Bottom right" },
  { value: "center_modal", label: "Center dialog" },
];

export const BANNER_THEME_OPTIONS: readonly { value: BannerTheme; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "custom", label: "Custom" },
];

export const PRIVACY_DEFAULTS: PrivacySettingsResponse = {
  bannerEnabled: false,
  bannerRegions: ["EEA", "UK"],
  bannerPosition: "bottom_bar",
  bannerTheme: "light",
  bannerBgHex: "#ffffff",
  bannerTextHex: "#111827",
  bannerButtonHex: "#111827",
  bannerHeading: "We value your privacy",
  bannerBody: "We use cookies to improve your browsing experience and analyze traffic.",
  bannerAcceptLabel: "Accept all",
  bannerDeclineLabel: "Decline",
  bannerPreferencesLabel: "Preferences",
  optOutEnabled: false,
  optOutRegions: ["US_CA", "US_CO", "US_CT", "US_VA", "US_UT"],
  optOutHeading: "Your privacy choices",
  optOutBody: "Manage whether your personal information may be shared for targeted advertising.",
  optOutPageSlug: "do-not-sell",
  checkoutEmailMarketingEnabled: true,
  version: 1,
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REGION_LABELS = new Map<string, string>(PRIVACY_REGION_OPTIONS.map((r) => [r.code, r.label]));

export function normalizePrivacySettings(raw: Partial<PrivacySettingsResponse> | null | undefined): PrivacySettingsResponse {
  if (!raw || typeof raw !== "object") {
    return { ...PRIVACY_DEFAULTS, bannerRegions: [...PRIVACY_DEFAULTS.bannerRegions], optOutRegions: [...PRIVACY_DEFAULTS.optOutRegions] };
  }
  return {
    bannerEnabled: typeof raw.bannerEnabled === "boolean" ? raw.bannerEnabled : PRIVACY_DEFAULTS.bannerEnabled,
    bannerRegions: Array.isArray(raw.bannerRegions) ? [...raw.bannerRegions].sort() : [...PRIVACY_DEFAULTS.bannerRegions],
    bannerPosition: raw.bannerPosition ?? PRIVACY_DEFAULTS.bannerPosition,
    bannerTheme: raw.bannerTheme ?? PRIVACY_DEFAULTS.bannerTheme,
    bannerBgHex: typeof raw.bannerBgHex === "string" ? raw.bannerBgHex : PRIVACY_DEFAULTS.bannerBgHex,
    bannerTextHex: typeof raw.bannerTextHex === "string" ? raw.bannerTextHex : PRIVACY_DEFAULTS.bannerTextHex,
    bannerButtonHex: typeof raw.bannerButtonHex === "string" ? raw.bannerButtonHex : PRIVACY_DEFAULTS.bannerButtonHex,
    bannerHeading: typeof raw.bannerHeading === "string" ? raw.bannerHeading : PRIVACY_DEFAULTS.bannerHeading,
    bannerBody: typeof raw.bannerBody === "string" ? raw.bannerBody : PRIVACY_DEFAULTS.bannerBody,
    bannerAcceptLabel: typeof raw.bannerAcceptLabel === "string" ? raw.bannerAcceptLabel : PRIVACY_DEFAULTS.bannerAcceptLabel,
    bannerDeclineLabel: typeof raw.bannerDeclineLabel === "string" ? raw.bannerDeclineLabel : PRIVACY_DEFAULTS.bannerDeclineLabel,
    bannerPreferencesLabel: typeof raw.bannerPreferencesLabel === "string" ? raw.bannerPreferencesLabel : PRIVACY_DEFAULTS.bannerPreferencesLabel,
    optOutEnabled: typeof raw.optOutEnabled === "boolean" ? raw.optOutEnabled : PRIVACY_DEFAULTS.optOutEnabled,
    optOutRegions: Array.isArray(raw.optOutRegions) ? [...raw.optOutRegions].sort() : [...PRIVACY_DEFAULTS.optOutRegions],
    optOutHeading: typeof raw.optOutHeading === "string" ? raw.optOutHeading : PRIVACY_DEFAULTS.optOutHeading,
    optOutBody: typeof raw.optOutBody === "string" ? raw.optOutBody : PRIVACY_DEFAULTS.optOutBody,
    optOutPageSlug: typeof raw.optOutPageSlug === "string" ? raw.optOutPageSlug : PRIVACY_DEFAULTS.optOutPageSlug,
    checkoutEmailMarketingEnabled:
      typeof raw.checkoutEmailMarketingEnabled === "boolean"
        ? raw.checkoutEmailMarketingEnabled
        : PRIVACY_DEFAULTS.checkoutEmailMarketingEnabled,
    version: typeof raw.version === "number" ? raw.version : PRIVACY_DEFAULTS.version,
  };
}

export function summarizeRegions(regions: readonly string[]): string {
  if (regions.length === 0) return "No regions selected";
  if (regions.includes("ALL")) return "All regions";
  const names = regions.map((code) => REGION_LABELS.get(code) ?? code);
  if (names.length <= 2) return names.join(", ");
  return `${names.slice(0, 2).join(", ")} +${names.length - 2} more`;
}

export function toggleRegion(regions: readonly string[], code: string): string[] {
  if (code === "ALL") return regions.includes("ALL") ? [] : ["ALL"];
  const withoutAll = regions.filter((r) => r !== "ALL");
  const next = withoutAll.includes(code) ? withoutAll.filter((r) => r !== code) : [...withoutAll, code];
  return [...new Set(next)].sort();
}

function contrastText(hex: string): string {
  const m = HEX_COLOR.exec(hex);
  if (!m) return "#ffffff";
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? "#111827" : "#ffffff";
}

export function bannerPreviewColors(settings: Pick<PrivacySettingsResponse, "bannerTheme" | "bannerBgHex" | "bannerTextHex" | "bannerButtonHex">) {
  if (settings.bannerTheme === "dark") {
    return {
      bg: "#111827",
      text: "#f9fafb",
      muted: "#d1d5db",
      button: "#f9fafb",
      buttonText: "#111827",
      border: "#374151",
    };
  }
  if (settings.bannerTheme === "custom") {
    const bg = HEX_COLOR.test(settings.bannerBgHex) ? settings.bannerBgHex : "#ffffff";
    const text = HEX_COLOR.test(settings.bannerTextHex) ? settings.bannerTextHex : "#111827";
    const button = HEX_COLOR.test(settings.bannerButtonHex) ? settings.bannerButtonHex : "#111827";
    return {
      bg,
      text,
      muted: text,
      button,
      buttonText: contrastText(button),
      border: "#d1d5db",
    };
  }
  return {
    bg: "#ffffff",
    text: "#111827",
    muted: "#4b5563",
    button: "#111827",
    buttonText: "#ffffff",
    border: "#e5e7eb",
  };
}

export function validatePrivacyDraft(draft: PrivacySettingsResponse): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.bannerHeading.trim()) errors.bannerHeading = "Enter a banner heading.";
  if (!draft.bannerBody.trim()) errors.bannerBody = "Enter banner copy.";
  if (!draft.bannerAcceptLabel.trim()) errors.bannerAcceptLabel = "Enter an accept button label.";
  if (!draft.bannerDeclineLabel.trim()) errors.bannerDeclineLabel = "Enter a decline button label.";
  if (!draft.bannerPreferencesLabel.trim()) errors.bannerPreferencesLabel = "Enter a preferences label.";
  if (draft.bannerTheme === "custom") {
    if (!HEX_COLOR.test(draft.bannerBgHex.trim())) errors.bannerBgHex = "Use a 6-digit hex color like #ffffff.";
    if (!HEX_COLOR.test(draft.bannerTextHex.trim())) errors.bannerTextHex = "Use a 6-digit hex color like #111827.";
    if (!HEX_COLOR.test(draft.bannerButtonHex.trim())) errors.bannerButtonHex = "Use a 6-digit hex color like #111827.";
  }
  if (!draft.optOutHeading.trim()) errors.optOutHeading = "Enter a page heading.";
  if (!draft.optOutBody.trim()) errors.optOutBody = "Enter page copy.";
  if (!SLUG_RE.test(draft.optOutPageSlug.trim().toLowerCase())) {
    errors.optOutPageSlug = "Use lowercase letters, numbers, and hyphens.";
  }
  return errors;
}

const TRACKED_KEYS: readonly (Exclude<keyof PrivacySettingsResponse, "version">)[] = [
  "bannerEnabled",
  "bannerRegions",
  "bannerPosition",
  "bannerTheme",
  "bannerBgHex",
  "bannerTextHex",
  "bannerButtonHex",
  "bannerHeading",
  "bannerBody",
  "bannerAcceptLabel",
  "bannerDeclineLabel",
  "bannerPreferencesLabel",
  "optOutEnabled",
  "optOutRegions",
  "optOutHeading",
  "optOutBody",
  "optOutPageSlug",
  "checkoutEmailMarketingEnabled",
];

function equalValues(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => item === b[i]);
  }
  return a === b;
}

export function privacyPatch(
  initial: PrivacySettingsResponse,
  current: PrivacySettingsResponse,
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  for (const key of TRACKED_KEYS) {
    const cur = key === "optOutPageSlug" ? current[key].trim().toLowerCase() : typeof current[key] === "string" ? current[key].trim() : current[key];
    const orig = initial[key];
    if (!equalValues(orig, cur)) patch[key] = cur;
  }
  if (Object.keys(patch).length === 0) return null;
  patch.expectedVersion = initial.version;
  return patch;
}
