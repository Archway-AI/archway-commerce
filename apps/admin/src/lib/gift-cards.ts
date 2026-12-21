// Effective redeemable status of a gift card: disabled > expired (even if enabled=true) > active.
import type { GiftCardSummary } from "./engine-types.ts";

export type EffectiveGiftCardStatus = "active" | "expired" | "disabled";

export function effectiveGiftCardStatus(
  card: Pick<GiftCardSummary, "enabled" | "expired" | "expiresOn">,
  now = new Date(),
): EffectiveGiftCardStatus {
  if (card.enabled === false) return "disabled";
  if (card.expired === true) return "expired";
  if (card.expiresOn) {
    const endOfDay = Date.parse(`${card.expiresOn}T23:59:59.999Z`);
    if (!Number.isNaN(endOfDay) && endOfDay < now.getTime()) return "expired";
  }
  return "active";
}

export function giftCardStatusBadge(
  status: EffectiveGiftCardStatus,
): { label: string; tone: "success" | "warning" | "neutral" } {
  if (status === "disabled") return { label: "Disabled", tone: "neutral" };
  if (status === "expired") return { label: "Expired", tone: "warning" };
  return { label: "Enabled", tone: "success" };
}

export function giftCardStatusQueryParam(enabledParam: string | undefined): "" | "active" | "disabled" | "expired" {
  if (enabledParam === "true") return "active";
  if (enabledParam === "false") return "disabled";
  if (enabledParam === "expired") return "expired";
  return "";
}
