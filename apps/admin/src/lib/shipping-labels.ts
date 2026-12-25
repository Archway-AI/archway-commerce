// Pure logic for shipping labels on the order and return pages: what the engine answers with (src/fulfillment/labels.ts ShippingLabelView), the
// allowlisted view that crosses to client components, the parcel form, the requests each operation becomes, and how an answer reads.
// No React, fetch or next/* here, so a test can run all of it.

export type LabelDirection = "outbound" | "return";
export type LabelStatus = "pending" | "purchased" | "purchased_unreadable" | "voided" | "failed";
export type LabelFormat = "pdf" | "zpl" | "png";
export const LABEL_FORMATS: readonly LabelFormat[] = ["pdf", "zpl", "png"];

/** A carrier adjustment on a label as the engine answers with it (a surcharge or a credit; amounts are minor-unit strings, negative = credit). */
export type LabelAdjustmentRecord = {
  id: string;
  entryType: string;
  currency: string;
  carrierCostMinor: string;
  platformFeeMinor: string;
  billedMinor: string;
  billingMode: string;
  providerReference: string | null;
  adjustmentReason: string | null;
  declaredWeightGrams: number | null;
  actualWeightGrams: number | null;
  createdAt: string;
};

/** One label as the engine answers with it. Server-only: it carries the provider's references and last error, which stay out of the page. */
export type ShippingLabelRecord = {
  id: string;
  orderId: string;
  fulfillmentId: string | null;
  returnId: string | null;
  direction: string;
  reference: string;
  provider: string;
  providerLabelId: string | null;
  status: string;
  format: string;
  carrierCode: string | null;
  serviceCode: string | null;
  serviceName: string | null;
  trackingCompany: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  labelUrl: string | null;
  costMinor: string | null;
  currency: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  voidedAt: string | null;
  version: number;
  /** Absent from an engine that predates carrier adjustments. */
  adjustments?: LabelAdjustmentRecord[];
};
export type ShippingLabelsResponse = { labels: ShippingLabelRecord[]; providerConfigured: boolean; provider: string | null };

/** The adjustment fields the page shows. */
export type LabelAdjustmentView = {
  id: string;
  currency: string;
  billedMinor: string;
  reason: string | null;
  declaredWeightGrams: number | null;
  actualWeightGrams: number | null;
  createdAt: string;
};

/** What a client component is given. Its props are embedded in the page source, so this is an allowlist, and URLs are https or null. */
export type LabelView = {
  id: string;
  direction: LabelDirection;
  fulfillmentId: string | null;
  returnId: string | null;
  provider: string;
  providerLabelId: string | null;
  status: LabelStatus;
  format: LabelFormat;
  carrier: string | null;
  serviceName: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  labelUrl: string | null;
  costMinor: string | null;
  currency: string | null;
  createdAt: string;
  adjustments: LabelAdjustmentView[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly LabelStatus[] = ["pending", "purchased", "purchased_unreadable", "voided", "failed"];
const DIRECTIONS: readonly LabelDirection[] = ["outbound", "return"];
const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => list.includes(value as T);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** A link the page may render: an absolute https address, else null. javascript:, data:, http: and relative paths never become an href. */
export function httpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = URL.parse(raw.trim());
  return url && url.protocol === "https:" ? url.href : null;
}

const signedMinor = (v: unknown): string | null => (typeof v === "string" && /^-?\d+$/.test(v) ? v : null);
const grams = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** Carrier adjustments the page can show: an entry without a readable billed amount is dropped. */
export function toAdjustmentViews(list: readonly LabelAdjustmentRecord[] | undefined): LabelAdjustmentView[] {
  const out: LabelAdjustmentView[] = [];
  for (const a of list ?? []) {
    const billedMinor = signedMinor(a.billedMinor);
    if (billedMinor === null) continue;
    out.push({ id: String(a.id), currency: text(a.currency) ?? "USD", billedMinor, reason: text(a.adjustmentReason), declaredWeightGrams: grams(a.declaredWeightGrams), actualWeightGrams: grams(a.actualWeightGrams), createdAt: String(a.createdAt) });
  }
  return out;
}

/** How one adjustment reads: a surcharge (the merchant pays more), a credit (a refund), or no change; and the weight correction when both weights are known. */
export function adjustmentSummary(a: LabelAdjustmentView): { kind: "surcharge" | "credit" | "none"; amountMinor: string; reason: string | null; weight: string | null } {
  const billed = BigInt(a.billedMinor);
  const kind = billed > 0n ? "surcharge" : billed < 0n ? "credit" : "none";
  const weight = a.declaredWeightGrams !== null && a.actualWeightGrams !== null ? `declared ${a.declaredWeightGrams} g -> actual ${a.actualWeightGrams} g` : null;
  return { kind, amountMinor: (billed < 0n ? -billed : billed).toString(), reason: a.reason, weight };
}

/** The one place an engine record becomes client props. A record whose status, direction or format this page does not know is dropped. */
export function toLabelView(r: ShippingLabelRecord): LabelView | null {
  if (!oneOf(STATUSES, r.status) || !oneOf(DIRECTIONS, r.direction) || !oneOf(LABEL_FORMATS, r.format)) return null;
  return {
    id: String(r.id), direction: r.direction, fulfillmentId: text(r.fulfillmentId), returnId: text(r.returnId),
    provider: String(r.provider), providerLabelId: text(r.providerLabelId), status: r.status, format: r.format,
    carrier: text(r.trackingCompany) ?? text(r.carrierCode), serviceName: text(r.serviceName) ?? text(r.serviceCode),
    trackingNumber: text(r.trackingNumber), trackingUrl: httpsUrl(r.trackingUrl), labelUrl: httpsUrl(r.labelUrl),
    costMinor: typeof r.costMinor === "string" && /^\d+$/.test(r.costMinor) ? r.costMinor : null, currency: text(r.currency), createdAt: String(r.createdAt),
    adjustments: toAdjustmentViews(r.adjustments),
  };
}

export const toLabelViews = (records: readonly ShippingLabelRecord[]): LabelView[] => records.map(toLabelView).filter((v): v is LabelView => v !== null);

type Tone = "neutral" | "warning" | "success" | "info" | "critical";

/** The label state machine as the page sees it: how each status reads, and whether it may be resumed or voided (src/fulfillment/labels.ts). */
export const LABEL_STATUS: Record<LabelStatus, { label: string; tone: Tone; voidable: boolean; resumable: boolean; active: boolean }> = {
  pending: { label: "Purchasing", tone: "warning", voidable: false, resumable: true, active: true },
  purchased: { label: "Purchased", tone: "success", voidable: true, resumable: false, active: true },
  purchased_unreadable: { label: "Purchased", tone: "warning", voidable: true, resumable: true, active: true },
  voided: { label: "Voided", tone: "neutral", voidable: false, resumable: false, active: false },
  failed: { label: "Failed", tone: "critical", voidable: false, resumable: false, active: false },
};

const PROVIDER_NAME: Record<string, string> = { shipengine: "ShipEngine", easypost: "EasyPost" };
export const providerName = (provider: string | null): string => (provider ? PROVIDER_NAME[provider] ?? provider : "your shipping provider");

/** How the label itself is reached: a download link, a pointer to the provider's dashboard, or nothing (not bought). */
export type LabelDownload = { kind: "link"; url: string } | { kind: "dashboard"; provider: string; providerLabelId: string | null } | { kind: "none" };

export function labelDownload(label: LabelView): LabelDownload {
  if (label.status !== "purchased" && label.status !== "purchased_unreadable") return { kind: "none" };
  if (label.labelUrl) return { kind: "link", url: label.labelUrl };
  return { kind: "dashboard", provider: providerName(label.provider), providerLabelId: label.providerLabelId };
}

/** The return's prepaid labels, newest first, and whether another may be bought (none active, and the return still requested or open). */
export function returnLabels(labels: readonly LabelView[], returnId: string, returnStatus: string): { labels: LabelView[]; canBuy: boolean } {
  const mine = labels.filter((l) => l.direction === "return" && l.returnId === returnId);
  const open = returnStatus === "REQUESTED" || returnStatus === "OPEN";
  return { labels: mine, canBuy: open && !mine.some((l) => LABEL_STATUS[l.status].active) };
}

/** The fulfilment statuses the engine buys an outbound label for (src/orders/state.ts ACTIVE_FULFILLMENT); a cancelled or failed one is refused. */
const LABEL_FULFILLMENT_STATUSES: readonly string[] = ["pending", "open", "success"];

/** The fulfilments a new outbound label may be bought for: the active ones, so the dialog never defaults to one the engine refuses (FULFILLMENT_NOT_ACTIVE). */
export function labelFulfillments<T extends { id: string; name: string; status: string; cancelled?: boolean }>(fulfillments: readonly T[]): { id: string; name: string }[] {
  return fulfillments.filter((f) => !f.cancelled && LABEL_FULFILLMENT_STATUSES.includes(f.status)).map((f) => ({ id: f.id, name: f.name }));
}

// ---- saved packages --------------------------------------------------------------------------------------------------------

export type PackageRecord = { id: string; name: string; kind: string; lengthMm: number; widthMm: number; heightMm: number; emptyWeightGrams: number; isDefault: boolean };
export type PackageOption = { id: string; name: string; detail: string; isDefault: boolean };

export function toPackageOption(p: PackageRecord): PackageOption {
  const cm = (mm: number) => String(Math.round(mm) / 10);
  return { id: String(p.id), name: String(p.name), detail: `${cm(p.lengthMm)} × ${cm(p.widthMm)} × ${cm(p.heightMm)} cm`, isDefault: p.isDefault === true };
}

// ---- the parcel form -------------------------------------------------------------------------------------------------------

export type WeightUnit = "g" | "kg" | "oz" | "lb";
export type LengthUnit = "cm" | "in";
const GRAMS: Record<WeightUnit, number> = { g: 1, kg: 1000, oz: 28.349523125, lb: 453.59237 };
const MM: Record<LengthUnit, number> = { cm: 10, in: 25.4 };
export const MAX_SIDE_MM = 5000;
export const MAX_WEIGHT_GRAMS = 1_000_000;

/** `auto` lets the engine pack the order (variant weights and the default package). */
export type ParcelForm = {
  mode: "auto" | "package" | "custom";
  packageId: string;
  weight: string;
  weightUnit: WeightUnit;
  length: string;
  width: string;
  height: string;
  lengthUnit: LengthUnit;
};
export const EMPTY_PARCEL_FORM: ParcelForm = { mode: "auto", packageId: "", weight: "", weightUnit: "g", length: "", width: "", height: "", lengthUnit: "cm" };

export type Parcel = { weightGrams: number; lengthMm?: number; widthMm?: number; heightMm?: number };
export type ParcelInput = { packageId?: string; parcel?: Parcel };

function amount(raw: string, scale: number, max: number, what: string): number | { problem: string } {
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n) || n <= 0) return { problem: `Enter the ${what} as a number above zero.` };
  const out = Math.round(n * scale);
  if (out < 1 || out > max) return { problem: `The ${what} is out of range.` };
  return out;
}

/** The parcel part of a quote or purchase body, in grams and millimetres. Weight is optional with a saved package; sides are all three or none. */
export function parcelInput(form: ParcelForm): ParcelInput | { problem: string } {
  if (form.mode === "auto") return {};
  if (form.mode === "package" && !UUID.test(form.packageId)) return { problem: "Choose a saved package." };
  const out: ParcelInput = form.mode === "package" ? { packageId: form.packageId } : {};
  if (form.mode === "package" && !form.weight.trim()) return out;
  const weightGrams = amount(form.weight, GRAMS[form.weightUnit], MAX_WEIGHT_GRAMS, "weight");
  if (typeof weightGrams !== "number") return weightGrams;
  const parcel: Parcel = { weightGrams };
  if (form.mode === "custom") {
    const sides = [form.length, form.width, form.height];
    const given = sides.filter((s) => s.trim()).length;
    if (given !== 0 && given !== 3) return { problem: "Enter all three dimensions, or none." };
    if (given === 3) {
      const [lengthMm, widthMm, heightMm] = sides.map((s, i) => amount(s, MM[form.lengthUnit], MAX_SIDE_MM, ["length", "width", "height"][i]!));
      for (const side of [lengthMm, widthMm, heightMm]) if (typeof side !== "number") return side!;
      Object.assign(parcel, { lengthMm, widthMm, heightMm });
    }
  }
  return { ...out, parcel };
}

// ---- rates -----------------------------------------------------------------------------------------------------------------

export type RateView = {
  rateId: string;
  shipmentId: string | null;
  carrierCode: string;
  carrierName: string;
  serviceCode: string;
  serviceName: string;
  amountMinor: number;
  currency: string;
  estimatedDays: number | null;
};

export function toRateView(r: Record<string, unknown>): RateView | null {
  if (typeof r.rateId !== "string" || !r.rateId || typeof r.amountMinor !== "number" || typeof r.currency !== "string") return null;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    rateId: r.rateId, shipmentId: text(r.shipmentId), carrierCode: str(r.carrierCode), carrierName: str(r.carrierName) || str(r.carrierCode),
    serviceCode: str(r.serviceCode), serviceName: str(r.serviceName) || str(r.serviceCode), amountMinor: r.amountMinor, currency: r.currency,
    estimatedDays: typeof r.estimatedDays === "number" ? r.estimatedDays : null,
  };
}

// ---- operations and the requests they become -------------------------------------------------------------------------------

/** Who the label is for: an outbound shipment of the order (optionally one fulfillment), or a return's prepaid label. */
export type LabelTarget = { direction: "outbound"; orderId: string; fulfillmentId?: string } | { direction: "return"; orderId: string; returnId: string };

export type LabelOp =
  | { kind: "quote"; target: LabelTarget; parcel: ParcelForm }
  | { kind: "buy"; target: LabelTarget; parcel: ParcelForm; rate: Pick<RateView, "rateId" | "shipmentId" | "carrierCode" | "serviceCode">; format: LabelFormat; idempotencyKey: string }
  | { kind: "resume"; target: LabelTarget; labelId: string; idempotencyKey: string }
  | { kind: "void"; labelId: string };

export type LabelRequest = { method: "POST"; path: string; body: Record<string, unknown>; idempotencyKey?: string };

const SAFE_REF = /^[A-Za-z0-9_.:-]{1,200}$/;

function targetProblem(t: LabelTarget): string | null {
  if (!UUID.test(t.orderId)) return "Unknown order.";
  if (t.direction === "return") return UUID.test(t.returnId) ? null : "Unknown return.";
  return t.fulfillmentId === undefined || UUID.test(t.fulfillmentId) ? null : "Unknown fulfillment.";
}

/** The one place an operation becomes an engine request. Checks everything again: a server action can be called with anything. */
export function labelRequest(op: LabelOp): LabelRequest | { problem: string } {
  if (op.kind === "void") return UUID.test(op.labelId) ? { method: "POST", path: `/shipping-labels/${op.labelId}/void`, body: {} } : { problem: "Unknown label." };
  const problem = targetProblem(op.target);
  if (problem) return { problem };
  const t = op.target;
  const path = t.direction === "return" ? `/returns/${t.returnId}/shipping-label` : `/orders/${t.orderId}/shipping-labels`;
  const fulfillment = t.direction === "outbound" && t.fulfillmentId ? { fulfillmentId: t.fulfillmentId } : {};
  if (op.kind === "resume") {
    if (!UUID.test(op.labelId)) return { problem: "Unknown label." };
    return { method: "POST", path, body: { ...fulfillment, resumeLabelId: op.labelId }, idempotencyKey: op.idempotencyKey };
  }
  const parcel = parcelInput(op.parcel);
  if ("problem" in parcel) return parcel;
  const scope = t.direction === "return" ? { returnId: t.returnId } : fulfillment;
  if (op.kind === "quote") return { method: "POST", path: `/orders/${t.orderId}/shipping-labels/rates`, body: { direction: t.direction, ...scope, ...parcel } };
  if (!oneOf(LABEL_FORMATS, op.format)) return { problem: "Choose PDF, ZPL or PNG." };
  const { rateId, shipmentId, carrierCode, serviceCode } = op.rate;
  if (!SAFE_REF.test(rateId) || (shipmentId !== null && !SAFE_REF.test(shipmentId))) return { problem: "Choose a rate." };
  const rate = { rateId, ...(shipmentId ? { shipmentId } : {}), ...(carrierCode ? { carrierCode } : {}), ...(serviceCode ? { serviceCode } : {}) };
  const body = { ...fulfillment, ...parcel, ...rate, format: op.format };
  return { method: "POST", path, body, idempotencyKey: op.idempotencyKey };
}

// ---- answers ---------------------------------------------------------------------------------------------------------------

/** lib/engine.ts EngineResult, reduced to what this needs. */
export type EngineAnswer =
  | { ok: true; status: number; data: unknown; pendingApproval: { requestId: string; reason?: string; level?: number } | null }
  | { ok: false; status: number; error: string; code?: string | undefined };

export type LabelOutcome =
  | { kind: "rates"; rates: RateView[] }
  | { kind: "done"; label: LabelView | null; reused: boolean }
  | { kind: "pending"; requestId: string; reason: string }
  | { kind: "not_configured" }
  | { kind: "conflict"; message: string }
  | { kind: "unknown"; message: string }
  | { kind: "error"; message: string };

const CODE_MESSAGE: Record<string, string> = {
  LABEL_PURCHASE_IN_PROGRESS: "A label for this shipment is still being bought. Wait a minute, then reload the page.",
  LABEL_ALREADY_SHIPPED: "The carrier has already scanned this label, so it can no longer be voided.",
  LABEL_NOT_VOIDABLE: "Only a purchased label can be voided.",
  LABEL_TARGET_OVERLAP: "This order already has a label for the other kind of shipment. Labels are bought for the whole order or per fulfillment, not both: void the existing label first, or pick a different fulfillment.",
  ORDER_CANCELLED: "This order is cancelled, so it cannot get a shipping label.",
  FULFILLMENT_NOT_ACTIVE: "This fulfillment is no longer shipping, so it cannot get a label. Reload the page.",
  RETURN_NOT_OPEN: "Only a requested or open return can get a prepaid label.",
};

export function labelOutcome(op: LabelOp["kind"], res: EngineAnswer): LabelOutcome {
  if (res.ok) {
    if (res.pendingApproval) return { kind: "pending", requestId: String(res.pendingApproval.requestId), reason: String(res.pendingApproval.reason ?? "") };
    const data = (res.data ?? {}) as { rates?: unknown; label?: unknown; reused?: unknown };
    if (op === "quote") {
      const rates = Array.isArray(data.rates) ? data.rates.map((r) => toRateView(r as Record<string, unknown>)).filter((r): r is RateView => r !== null) : [];
      return { kind: "rates", rates: rates.sort((a, b) => a.amountMinor - b.amountMinor) };
    }
    const label = data.label && typeof data.label === "object" ? toLabelView(data.label as ShippingLabelRecord) : null;
    return { kind: "done", label, reused: data.reused === true };
  }
  if (res.code === "LABEL_PROVIDER_NOT_CONFIGURED") return { kind: "not_configured" };
  const known = res.code ? CODE_MESSAGE[res.code] : undefined;
  if (known) return { kind: "conflict", message: known };
  if (res.status === 401) return { kind: "error", message: "Your session ended. Sign in again." };
  if (res.status === 403) return { kind: "error", message: "Your role cannot manage shipping labels. Ask a store owner." };
  if (res.status === 404) return { kind: "error", message: op === "void" ? "This label no longer exists. Reload the page." : "This order or return no longer exists. Reload the page." };
  if (res.status === 409) return { kind: "conflict", message: res.error || "This changed since you opened it. Reload the page." };
  if (res.status === 422) return { kind: "error", message: `The shipping provider refused: ${res.error}` };
  // A purchase or void that got no clear answer may have happened at the provider: say so instead of inviting a second purchase.
  if (res.status >= 500 && op !== "quote") return { kind: "unknown", message: "The shipping provider did not confirm. Reload the page to check before you try again." };
  if (res.status >= 500) return { kind: "error", message: "The shipping provider is not answering. Try again in a moment." };
  return { kind: "error", message: res.error || `That did not work (${res.status}).` };
}
