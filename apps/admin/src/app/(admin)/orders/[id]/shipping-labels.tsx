"use client";

import { TriangleAlert } from "lucide-react";

// Shipping labels on the order page and the return page: the labels bought for the order, buying one (saved package or custom parcel, a rate and a
// format), and voiding one. Every write goes through shippingLabelAction, a governed engine call that may answer "needs approval".
import { DialogFooter } from "@archwayai/ui/ui";
import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PlainBadge } from "../../../../components/badges.tsx";
import type { ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { formatDateTime, formatMoney, formatShippingRate } from "../../../../lib/format.ts";
import type { ShippingLabelsData } from "../../../../lib/shipping-labels-data.ts";
import {
  EMPTY_PARCEL_FORM,
  LABEL_STATUS,
  labelDownload,
  providerName,
  adjustmentSummary,
  type LabelFormat,
  type LabelOp,
  type LabelOutcome,
  type LabelTarget,
  type LabelView,
  type PackageOption,
  type ParcelForm,
  type RateView,
} from "../../../../lib/shipping-labels.ts";
import { Result } from "./order-panels.tsx";
import { shippingLabelAction } from "./shipping-label-actions.ts";

export const SHIPPING_PROVIDERS_HREF = "/settings/archway/shipping-providers";

type Feedback = ActionFeedback | { kind: "conflict"; message: string | null };
type Notice = Feedback | { kind: "not_configured" };

const card = "rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-3";
const cardTitle = "text-[13px] font-semibold text-fg";
const fieldLabel = "block text-[13px] font-medium text-fg";

/** The one place an engine answer becomes what the reader sees. A finished write also re-reads the page. */
function useLabelAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function run(op: LabelOp, ok: (outcome: Extract<LabelOutcome, { kind: "done" }>) => string): Promise<{ outcome: LabelOutcome; notice: Notice | null }> {
    setBusy(true);
    try {
      const outcome = await shippingLabelAction(op);
      const notice: Notice | null =
        outcome.kind === "done" ? { kind: "ok", message: ok(outcome) }
        : outcome.kind === "rates" ? null
        : outcome.kind === "not_configured" ? outcome
        : outcome;
      if (outcome.kind === "done") router.refresh();
      return { outcome, notice };
    } finally {
      setBusy(false);
    }
  }
  return { busy, run };
}

function NoticeView({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  if (notice.kind === "not_configured") return <ProviderSetupHint />;
  return <Result feedback={notice} />;
}

/** Labels need the merchant's own carrier account: until one is connected, say where to connect it. */
export function ProviderSetupHint() {
  return (
    <div role="status" className="rounded-[var(--radius-md)] border border-line bg-surface-subtle px-4 py-3 text-[13px] text-muted" data-testid="label-provider-hint">
      <p className="flex items-center gap-2 text-sm font-medium text-fg"><TriangleAlert size={14} aria-hidden />Connect a shipping provider to buy labels</p>
      <p className="mt-0.5">
        Labels are bought with your own ShipEngine or EasyPost account. Add its API key in{" "}
        <Link href={SHIPPING_PROVIDERS_HREF} className="font-medium text-fg underline underline-offset-4">Settings → Shipping providers</Link>.
      </p>
    </div>
  );
}

function LabelRow({ orderNumber, orderId, label, currency, timeZone, showDirection }: { orderNumber?: number | undefined; orderId: string; label: LabelView; currency: string; timeZone?: string | undefined; showDirection: boolean }) {
  const { busy, run } = useLabelAction();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const status = LABEL_STATUS[label.status];
  const download = labelDownload(label);

  async function resumePurchase() {
    const target: LabelTarget = label.direction === "return"
      ? { direction: "return", orderId, returnId: label.returnId ?? "" }
      : { direction: "outbound", orderId, ...(label.fulfillmentId ? { fulfillmentId: label.fulfillmentId } : {}) };
    setNotice(null);
    const { notice: next } = await run({ kind: "resume", target, labelId: label.id, idempotencyKey: crypto.randomUUID() }, (done) =>
      done.label?.status === "purchased" ? "Label purchase confirmed." : "Check the updated label status.");
    setNotice(next);
  }

  async function voidLabel() {
    const { notice: next } = await run({ kind: "void", labelId: label.id }, () => "Label voided. The provider refunds the postage to your account.");
    setNotice(next);
    setConfirming(false);
  }

  return (
    <li className="space-y-1.5 py-2.5 text-[13px] first:pt-0 last:pb-0" data-testid="label-row" data-label-status={label.status}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5 font-medium text-fg">
            {[label.carrier, label.serviceName].filter(Boolean).join(" · ") || providerName(label.provider)}
            <PlainBadge label={label.format.toUpperCase()} tone="info" />
            {showDirection && label.direction === "return" && <PlainBadge label="Return" tone="neutral" />}
            <PlainBadge label={status.label} tone={status.tone} />
          </p>
          <p className="mt-0.5 text-xs text-muted">
            {label.trackingNumber ? (
              <>
                Tracking:{" "}
                {label.trackingUrl
                  ? <a href={label.trackingUrl} target="_blank" rel="noopener noreferrer" className="font-mono text-fg underline underline-offset-4">{label.trackingNumber}</a>
                  : <span className="font-mono text-fg">{label.trackingNumber}</span>}
              </>
            ) : "No tracking number"}
            {` · ${formatMoney(label.costMinor, label.currency ?? currency)} · ${formatDateTime(label.createdAt, timeZone)}`}
          </p>
        </div>
        {status.resumable && (
          <Button type="button" variant="secondary" size="sm" disabled={busy} data-archway-action="cm.shipping_label.buy" onClick={() => void resumePurchase()}>
            Resume purchase
          </Button>
        )}
        {status.voidable && (
          <Button type="button" variant="destructive-outline" size="sm" disabled={busy} data-archway-action="cm.shipping_label.void" onClick={() => setConfirming(true)}>
            Void label
          </Button>
        )}
      </div>
      {download.kind === "link" && (
        <a href={download.url} target="_blank" rel="noopener noreferrer" className="inline-block text-xs font-medium text-fg underline underline-offset-4" data-testid="label-download">
          Download label ({label.format.toUpperCase()})
        </a>
      )}
      {download.kind === "dashboard" && (
        <p className="text-xs text-muted" data-testid="label-dashboard-hint">
          {`Download this label from ${download.provider === "your shipping provider" ? "your shipping provider" : `your ${download.provider}`} dashboard`}
          {download.providerLabelId ? <> (label <span className="font-mono text-fg">{download.providerLabelId}</span>).</> : "."}
        </p>
      )}
      {label.status === "pending" && <p className="text-xs text-muted">The purchase has not finished. Resume it to check with the provider.</p>}
      {label.status === "purchased_unreadable" && <p className="text-xs text-muted">Postage was purchased. Resume to retrieve the label details.</p>}
      {label.adjustments.length > 0 && (
        <ul className="space-y-0.5 text-xs" aria-label="Carrier adjustments" data-testid="label-adjustments">
          {label.adjustments.map((a) => {
            const s = adjustmentSummary(a);
            const money = formatMoney(s.amountMinor, a.currency);
            return (
              <li key={a.id} className="text-muted" data-testid="label-adjustment" data-adjustment-kind={s.kind}>
                <span className="font-medium text-fg">{s.kind === "credit" ? `Carrier credit -${money}` : s.kind === "surcharge" ? `Carrier surcharge +${money}` : `Carrier adjustment ${money}`}</span>
                {s.reason ? ` · ${s.reason}` : ""}
                {s.weight ? ` · ${s.weight}` : ""}
                {` · ${formatDateTime(a.createdAt, timeZone)}`}
              </li>
            );
          })}
        </ul>
      )}
      <NoticeView notice={notice} />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Void shipping label?"
        description={`Void the unused ${label.carrier || "shipping"} label${orderNumber ? ` for order ${orderNumber}` : ""}. The provider refunds the postage. A scanned label cannot be voided.`}
        size="regular" confirmLabel="Void label"
        danger
        busy={busy}
        onConfirm={() => void voidLabel()}
      >
        <div className="flex justify-between gap-3 px-5 pt-3 text-[13px]"><span className="text-muted">Tracking number</span><span className="wrap-anywhere">{label.trackingNumber || "Not known"}</span></div>
      </ConfirmDialog>
    </li>
  );
}

const FORMAT_OPTIONS = [
  { value: "pdf", label: "PDF (office printer)" },
  { value: "zpl", label: "ZPL (thermal printer)" },
  { value: "png", label: "PNG (image)" },
] as const;
const WEIGHT_UNITS = [{ value: "g", label: "g" }, { value: "kg", label: "kg" }, { value: "oz", label: "oz" }, { value: "lb", label: "lb" }] as const;
const LENGTH_UNITS = [{ value: "cm", label: "cm" }, { value: "in", label: "in" }] as const;

/** Choose a parcel, fetch rates, pick one and a format, buy. Changing the parcel or fulfillment throws the old rates away. */
function BuyLabelDialog({
  open,
  onOpenChange,
  target,
  title,
  packages,
  fulfillments,
  onBought,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: LabelTarget;
  title: string;
  packages: readonly PackageOption[];
  fulfillments: readonly { id: string; name: string }[];
  onBought: (notice: Notice) => void;
}) {
  const { busy, run } = useLabelAction();
  const defaultPackage = packages.find((p) => p.isDefault) ?? packages[0];
  const [parcel, setParcel] = useState<ParcelForm>({ ...EMPTY_PARCEL_FORM, packageId: defaultPackage?.id ?? "" });
  // An order with fulfillments ships them: its labels default to the first one (a label for the whole order and one per fulfillment cannot coexist).
  const [fulfillmentId, setFulfillmentId] = useState(target.direction === "outbound" ? fulfillments[0]?.id ?? "" : "");
  const [rates, setRates] = useState<RateView[] | null>(null);
  const [rateId, setRateId] = useState("");
  const [format, setFormat] = useState<LabelFormat>("pdf");
  const [notice, setNotice] = useState<Notice | null>(null);
  const key = useRef<{ request: string; key: string } | null>(null);

  const scoped: LabelTarget = target.direction === "outbound" && fulfillmentId ? { ...target, fulfillmentId } : target;
  const setField = <K extends keyof ParcelForm>(name: K, value: ParcelForm[K]) => { setParcel((p) => ({ ...p, [name]: value })); setRates(null); setRateId(""); };

  async function quote(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    const { outcome, notice: next } = await run({ kind: "quote", target: scoped, parcel }, () => "");
    if (outcome.kind === "rates") {
      setRates(outcome.rates);
      setRateId(outcome.rates[0]?.rateId ?? "");
      if (!outcome.rates.length) setNotice({ kind: "error", message: "The provider offered no rates for this parcel and address." });
    } else setNotice(next);
  }

  async function buy() {
    const rate = rates?.find((r) => r.rateId === rateId);
    if (!rate) return;
    const op = { kind: "buy" as const, target: scoped, parcel, rate: { rateId: rate.rateId, shipmentId: rate.shipmentId, carrierCode: rate.carrierCode, serviceCode: rate.serviceCode }, format };
    const request = JSON.stringify(op);
    if (key.current?.request !== request) key.current = { request, key: crypto.randomUUID() };
    const { outcome, notice: next } = await run({ ...op, idempotencyKey: key.current.key }, (done) =>
      done.reused ? "This shipment already has a label. It is listed below." : "Label purchased.");
    if (outcome.kind === "done" || outcome.kind === "pending") {
      onBought(next ?? { kind: "ok", message: "Label purchased." });
      onOpenChange(false);
    } else setNotice(next);
  }

  const packageOptions = packages.map((p) => ({ value: p.id, label: `${p.name} (${p.detail})${p.isDefault ? ", default" : ""}` }));
  const modeOptions = [
    { value: "auto", label: "Packed from the order's items" },
    ...(packages.length ? [{ value: "package", label: "Saved package" }] : []),
    { value: "custom", label: "Custom size and weight" },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Review the rate before buying the label. Postage is charged to your connected shipping provider account.{target.direction === "return" && " Buying a return label can email the customer. It does not approve or receive the return."}</DialogDescription>
        </DialogHeader>
        <form onSubmit={quote} className="space-y-3 text-[13px]" data-testid="buy-label-form">
          {target.direction === "outbound" && fulfillments.length > 0 && (
            <div className={fieldLabel}>
              <span className="mb-1 block">Fulfillment</span>
              <SimpleSelect ariaLabel="Fulfillment" value={fulfillmentId || "none"} onValueChange={(v) => { setFulfillmentId(v === "none" ? "" : v); setRates(null); setRateId(""); }}
                options={[...fulfillments.map((f) => ({ value: f.id, label: f.name })), { value: "none", label: "Whole order (not linked to a fulfillment)" }]} />
              <span className="mt-1 block font-normal">The fulfillment gets the label&apos;s tracking number. An order&apos;s labels are bought per fulfillment or for the whole order, not both.</span>
            </div>
          )}
          <div className={fieldLabel}>
            <span className="mb-1 block">Parcel</span>
            <SimpleSelect ariaLabel="Parcel" value={parcel.mode} onValueChange={(v) => setField("mode", v as ParcelForm["mode"])} options={modeOptions} />
          </div>
          {parcel.mode === "package" && (
            <div className={fieldLabel}>
              <span className="mb-1 block">Package</span>
              <SimpleSelect ariaLabel="Saved package" value={parcel.packageId} onValueChange={(v) => setField("packageId", v)} options={packageOptions} />
            </div>
          )}
          {parcel.mode !== "auto" && (
            <div className="flex items-end gap-2">
              <label className={`${fieldLabel} flex-1`}>Weight{parcel.mode === "package" ? " (optional)" : ""}
                <Input className="mt-1" inputMode="decimal" value={parcel.weight} onChange={(e) => setField("weight", e.target.value)} />
              </label>
              <span className="w-20"><SimpleSelect ariaLabel="Weight unit" value={parcel.weightUnit} onValueChange={(v) => setField("weightUnit", v as ParcelForm["weightUnit"])} options={WEIGHT_UNITS} /></span>
            </div>
          )}
          {parcel.mode === "custom" && (
            <div className="flex items-end gap-2">
              {(["length", "width", "height"] as const).map((side) => (
                <label key={side} className={`${fieldLabel} flex-1 capitalize`}>{side}
                  <Input className="mt-1" inputMode="decimal" value={parcel[side]} onChange={(e) => setField(side, e.target.value)} />
                </label>
              ))}
              <span className="w-20"><SimpleSelect ariaLabel="Length unit" value={parcel.lengthUnit} onValueChange={(v) => setField("lengthUnit", v as ParcelForm["lengthUnit"])} options={LENGTH_UNITS} /></span>
            </div>
          )}
          <NoticeView notice={notice} />
          {rates === null ? (
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy ? "Getting rates..." : "Get rates"}</Button>
            </DialogFooter>
          ) : rates.length > 0 && (
            <>
              <div className={fieldLabel} data-testid="label-rates">
                <span className="mb-1 block">Rate</span>
                <SimpleSelect ariaLabel="Rate" value={rateId} onValueChange={setRateId}
                  options={rates.map(r => ({
                    value: r.rateId,
                    label: [r.carrierName, r.serviceName, r.estimatedDays === null ? null : `${r.estimatedDays} day${r.estimatedDays === 1 ? "" : "s"}`, formatShippingRate(r.amountMinor, r.currency)].filter(Boolean).join(" · "),
                  }))} />
              </div>
              <div className={fieldLabel}>
                <span className="mb-1 block">{target.direction === "return" ? "Format" : "Label format"}</span>
                <SimpleSelect ariaLabel={target.direction === "return" ? "Format" : "Label format"} value={format} onValueChange={(v) => setFormat(v as LabelFormat)} options={FORMAT_OPTIONS} />
              </div>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button type="button" disabled={busy || !rateId} data-archway-action="cm.shipping_label.buy" onClick={() => void buy()}>{busy ? "Buying..." : "Buy label"}</Button>
              </DialogFooter>
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The order's Shipping labels card. `canBuy` is false for an imported or cancelled order; voiding a bought label stays possible. */
export function ShippingLabelsCard({
  orderNumber,
  orderId,
  data,
  currency,
  timeZone,
  fulfillments,
  canBuy,
}: {
  orderNumber?: number | undefined;
  orderId: string;
  data: ShippingLabelsData;
  currency: string;
  timeZone?: string | undefined;
  fulfillments: readonly { id: string; name: string }[];
  canBuy: boolean;
}) {
  const [buying, setBuying] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  return (
    <div className="contents" data-testid="shipping-labels">
      {canBuy && data.providerConfigured && (
        <Button type="button" variant="secondary" size="sm" data-archway-action="cm.shipping_label.buy" onClick={() => { setNotice(null); setBuying(true); }}>Buy a label</Button>
      )}
      {!data.providerConfigured && canBuy && (
        <ProviderSetupHint />
      )}
      {data.labels.length > 0 && (
        <section aria-label="Shipping labels" className="w-full">
          <h2 className={cardTitle}>Shipping labels</h2>
          <ul className="divide-y divide-line">{data.labels.map((l) => <LabelRow key={l.id} orderId={orderId} label={l} orderNumber={orderNumber} currency={currency} timeZone={timeZone} showDirection />)}</ul>
        </section>
      )}
      <NoticeView notice={notice} />
      {buying && (
        <BuyLabelDialog open onOpenChange={setBuying} target={{ direction: "outbound", orderId }} title="Buy shipping label"
          packages={data.packages} fulfillments={fulfillments} onBought={setNotice} />
      )}
    </div>
  );
}

/** The return's prepaid label card: its labels, and buying one while the return is requested or open and has no active label. */
export function ReturnLabelCard({
  orderId,
  returnId,
  labels,
  data,
  currency,
  timeZone,
  canBuy,
}: {
  orderId: string;
  returnId: string;
  labels: readonly LabelView[];
  data: Pick<ShippingLabelsData, "providerConfigured" | "packages">;
  currency: string;
  timeZone?: string | undefined;
  canBuy: boolean;
}) {
  const [buying, setBuying] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  return (
    <section aria-label="Return shipping label" className={`${card} px-4`} data-testid="return-label">
      <div className="-mx-4 flex items-center justify-between gap-2 border-b border-line px-4 pb-3">
        <h2 className="text-sm font-medium text-fg">Return shipping label</h2>
      </div>
      <div className="mt-2 space-y-2">
        {!data.providerConfigured && canBuy && <ProviderSetupHint />}
        {labels.length > 0
          ? <ul className="divide-y divide-line">{labels.map((l) => <LabelRow key={l.id} orderId={orderId} label={l} currency={currency} timeZone={timeZone} showDirection={false} />)}</ul>
          : <p className="text-xs text-muted">No prepaid return label.{canBuy && data.providerConfigured ? " Buy one to send the customer a label they can print." : ""}</p>}
        {canBuy && data.providerConfigured && (
          <Button className="w-full" type="button" variant="secondary" size="sm" data-archway-action="cm.shipping_label.buy" onClick={() => { setNotice(null); setBuying(true); }}>Buy prepaid return label</Button>
        )}
        <NoticeView notice={notice} />
      </div>
      {buying && (
        <BuyLabelDialog open onOpenChange={setBuying} target={{ direction: "return", orderId, returnId }} title="Buy return label?"
          packages={data.packages} fulfillments={[]} onBought={setNotice} />
      )}
    </section>
  );
}
