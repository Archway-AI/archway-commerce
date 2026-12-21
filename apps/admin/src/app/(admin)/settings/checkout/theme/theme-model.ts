import type { CheckoutTheme, LegacyCheckoutTheme } from "../../../../../lib/settings-types.ts";

export type Values = Record<keyof CheckoutTheme, string>;
export type ColorKey = Extract<keyof CheckoutTheme, `${string}Color`>;

export const FONTS = [
  { value: "system", label: "System (the device's own)" },
  { value: "inter", label: "Inter, when the device has it" },
  { value: "plus-jakarta", label: "Plus Jakarta Sans, when the device has it" },
  { value: "serif", label: "Serif" },
  { value: "mono", label: "Monospace" },
] as const;
export const STACKS: Record<string, string> = {
  system: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  inter: 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif',
  "plus-jakarta": '"Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};
export const HEX = /^#[0-9a-fA-F]{6}$/;

/** WCAG 2 relative luminance of a #RRGGBB colour: the same formula as the engine's (src/checkout/theme.ts). */
function luminance(hex: string): number {
  const lin = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
}
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** The ink on a colour, as the engine picks it: white or #111827, whichever has more contrast (ties go to white). */
export function inkOn(hex: string): "#FFFFFF" | "#111827" {
  if (!HEX.test(hex)) return "#FFFFFF";
  const l = luminance(hex);
  return contrast(l, luminance("#FFFFFF")) >= contrast(l, luminance("#111827")) ? "#FFFFFF" : "#111827";
}
export const color = (v: string, fallback: string) => (HEX.test(v) ? v : fallback);

export function asValues(theme: LegacyCheckoutTheme | CheckoutTheme): Values {
  const values = Object.fromEntries(Object.entries(theme).map(([key, value]) => [key, value === null ? "" : String(value)]));
  return {
    colorScheme: "light", textColor: "#1B1F1D", mutedTextColor: "#5C6460", errorColor: "#B91C1C",
    inputTransparent: "false", inputBackgroundColor: "#FFFFFF", inputBorderColor: "#D4D8D5",
    secondaryButtonColor: "#FFFFFF", secondaryButtonBorderColor: "#D4D8D5", linkColor: theme.accentColor,
    headerLayout: "bar", logoAlignment: "left", logoWidthPx: "", cartLinkStyle: "text", compactPolicyLinks: "false",
    ...values,
  } as Values;
}

export function themeBody(v: Values, expectedVersion: number, legacy = false) {
  const base = {
    accentColor: v.accentColor, accentHoverColor: v.accentHoverColor, backgroundColor: v.backgroundColor, summaryPanelColor: v.summaryPanelColor,
    headerBackgroundColor: v.headerBackgroundColor, headerTextColor: v.headerTextColor, logoUrl: v.logoUrl.trim() || null,
    logoMaxHeightPx: Number(v.logoMaxHeightPx), borderRadiusPx: Number(v.borderRadiusPx), fontFamily: v.fontFamily,
    emailHeaderNote: v.emailHeaderNote.trim() || null, emailFooterNote: v.emailFooterNote.trim() || null, expectedVersion,
  };
  if (legacy) return base;
  return {
    ...base, colorScheme: v.colorScheme, textColor: v.textColor, mutedTextColor: v.mutedTextColor, errorColor: v.errorColor,
    inputTransparent: v.inputTransparent === "true", inputBackgroundColor: v.inputBackgroundColor, inputBorderColor: v.inputBorderColor,
    secondaryButtonColor: v.secondaryButtonColor, secondaryButtonBorderColor: v.secondaryButtonBorderColor, linkColor: v.linkColor,
    headerLayout: v.headerLayout, logoAlignment: v.logoAlignment, cartLinkStyle: v.cartLinkStyle, compactPolicyLinks: v.compactPolicyLinks === "true",
    ...(v.logoWidthPx ? { logoWidthPx: Number(v.logoWidthPx) } : {}),
  };
}

export function contrastIssue(v: Values) {
  const low = (a: string, b: string, minimum = 4.5) => HEX.test(a) && HEX.test(b) && contrast(luminance(a), luminance(b)) < minimum;
  if (low(v.textColor, v.backgroundColor)) return "Page text needs 4.5:1 contrast with the page background.";
  if (low(v.textColor, v.summaryPanelColor)) return "Text needs 4.5:1 contrast with the summary panel.";
  if (v.inputTransparent !== "true" && low(v.textColor, v.inputBackgroundColor)) return "Text needs 4.5:1 contrast with the input background.";
  if (low(v.mutedTextColor, v.backgroundColor, 3)) return "Muted text needs 3:1 contrast with the page background.";
  if (v.headerLayout === "bar" && low(v.headerTextColor, v.headerBackgroundColor)) return "Header text needs 4.5:1 contrast with the header background.";
}
