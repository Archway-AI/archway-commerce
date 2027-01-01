// Pure types and formatters for Settings > Apps > Functions (backed by /admin/v1/orgs/:orgId/functions).
import type { BadgeTone } from "../../../../../components/ui.tsx";
import { formatDateShort, formatInt } from "../../../../../lib/format.ts";

export type ShopFunctionView = {
  id: string;
  appId?: string | null;
  handle: string;
  title: string;
  description?: string | null;
  apiType: string;
  apiVersion: string;
  target: string;
  exportName?: string;
  wasmSha256?: string;
  wasmSizeBytes?: number;
  discountClasses?: string[];
  enabled: boolean;
  startsAt: string | null;
  endsAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type FunctionsListResponse = {
  functions: ShopFunctionView[];
};

export type FunctionRunView = {
  id: string;
  functionId: string;
  target: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  fuelUsed: number;
  fuelLimit: number;
  memoryBytes: number;
  durationMs: number;
  cartId: string | null;
  createdAt: string;
};

export type FunctionRunsResponse = {
  runs: FunctionRunView[];
};

export type AppLinkSummary = {
  title: string;
  href: string;
};

const TARGET_LABELS: Record<string, string> = {
  "cart.lines.discounts.generate.run": "Product & order discounts",
  "cart.delivery-options.discounts.generate.run": "Shipping discounts",
  "cart.transform.run": "Cart transform",
  "cart.validations.generate.run": "Cart & checkout validation",
  "purchase.delivery-customization.run": "Delivery customization",
  "cart.delivery-options.transform.run": "Delivery customization (app-managed)",
  "purchase.payment-customization.run": "Payment customization",
  "cart.payment-methods.transform.run": "Payment customization (app-managed)",
};

const REGISTRATION_MANAGED_HINTS: Record<string, string> = {
  "cart.transform.run": "Managed through cartTransformCreate / cartTransformDelete in Admin GraphQL.",
  "cart.validations.generate.run": "Managed through validationCreate / validationUpdate in Admin GraphQL.",
  "cart.delivery-options.transform.run": "Managed through deliveryCustomizationCreate / deliveryCustomizationActivation in Admin GraphQL.",
  "cart.payment-methods.transform.run": "Managed through paymentCustomizationCreate / paymentCustomizationActivation in Admin GraphQL.",
};

export function functionTargetLabel(target: string): string {
  return TARGET_LABELS[target] ?? target;
}

/** Direct enable/disable via POST /functions/:id/{enable,disable} is supported for standalone & manifest functions; GraphQL-registered targets manage activation on their registration records. */
export function canToggleFunctionDirectly(target: string): boolean {
  return !Object.hasOwn(REGISTRATION_MANAGED_HINTS, target);
}

/** Standalone functions (not owned by an installed app) can be deleted directly; app-owned functions are removed when their app is uninstalled. */
export function canDeleteStandaloneFunction(fn: { appId?: string | null | undefined }): boolean {
  return !fn.appId;
}

export function registrationManagementHint(target: string): string | null {
  return REGISTRATION_MANAGED_HINTS[target] ?? null;
}

export function formatFunctionSchedule(startsAt: string | null, endsAt: string | null, timeZone?: string): string | null {
  if (!startsAt && !endsAt) return null;
  if (startsAt && endsAt) return `${formatDateShort(startsAt, timeZone)} – ${formatDateShort(endsAt, timeZone)}`;
  if (startsAt) return `Starts ${formatDateShort(startsAt, timeZone)}`;
  return `Ends ${formatDateShort(endsAt, timeZone)}`;
}

export function formatFuelUsage(used: number, limit: number): string {
  if (!Number.isFinite(used)) return "—";
  if (!Number.isFinite(limit) || limit <= 0) return formatInt(used);
  const pct = Math.min(100, Math.round((used / limit) * 100));
  return `${formatInt(used)} / ${formatInt(limit)} (${pct}%)`;
}

export function functionRunTone(status: string): BadgeTone {
  const normalized = status.trim().toLowerCase();
  if (normalized === "success" || normalized === "ok") return "success";
  if (normalized === "failure" || normalized === "error" || normalized === "timeout") return "danger";
  return "warning";
}
