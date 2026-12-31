"use client";

import { Disclosure } from "@archwayai/ui/ui";
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { createPortal } from "react-dom";
import { useCallback, useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { SidePanel } from "@archwayai/ui/ui";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { TriangleAlert, MapPin, Printer, Truck } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { Field, dangerButton, inputClass, primaryButton, quantityClass, secondaryButton } from "../../../../components/fulfillment-ui.tsx";
import { Card, StatusBadge, type BadgeTone } from "../../../../components/ui.tsx";
import { formatDateTime } from "../../../../lib/format.ts";
import {
  DELIVERY_LABEL,
  HOLD_REASON_LABEL,
  REQUEST_ACTIONS,
  REQUEST_STATUS_LABEL,
  SHIPMENT_LABEL,
  STATUS_LABEL,
  isServiceAssigned,
  requestActions,
  type RequestActionKey,
  type FulfillmentOrderStatus,
  type FulfillmentOrderView,
  type FulfillmentView,
  type LocationOption,
} from "../../../../lib/fulfillment-types.ts";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

const statusTone = (s: FulfillmentOrderStatus): BadgeTone =>
  s === "open" || s === "in_progress" || s === "on_hold" || s === "incomplete" ? "warning" : s === "cancelled" ? "danger" : "neutral";

type Result = Awaited<ReturnType<typeof callAdminApi>>;

/** The one place a governed write's answer becomes a message: pending approval, refusal or success. */
function useWrite() {
  const router = useRouter();
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  async function run(name: string, call: () => Promise<Result>, success: string, after?: () => void) {
    setFeedback(null);
    setBusy(name);
    try {
      const res = await call();
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: userMessage(res) });
      else {
        setFeedback({ kind: "ok", message: success });
        after?.();
        router.refresh();
      }
      return res;
    } finally {
      setBusy(null);
    }
  }
  return { feedback, setFeedback, busy, run };
}

function userMessage(res: Result): string {
  const errors = (res.data as { userErrors?: { message: string }[] } | null)?.userErrors;
  return errors?.[0]?.message ?? res.error ?? "That did not work.";
}

export function FulfillmentOrderCards({
  orderId,
  orderNumber,
  fulfillmentOrders,
  fulfillments,
  locations,
  serviceLocationIds = [],
}: {
  orderId: string;
  orderNumber: number;
  fulfillmentOrders: FulfillmentOrderView[];
  fulfillments: FulfillmentView[];
  locations: LocationOption[];
  /** Locations that belong to a 3PL fulfilment service (GET /fulfillment-services). */
  serviceLocationIds?: string[];
}) {
  const [notices, setNotices] = useState<HTMLElement | null>(null);
  const attachCards = useCallback((cards: HTMLDivElement | null) => {
    if (cards) setNotices(cards.ownerDocument.getElementById("warehouse-notices"));
  }, []);
  if (fulfillmentOrders.length === 0) return null;
  const notice = fulfillmentOrders.some(fo => fo.requestStatus === "cancellation_requested") ? (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
      <TriangleAlert size={15} aria-hidden /><span><strong className="font-medium">Warehouse cancellation requested</strong> Review the request before shipping.</span>
    </div>
  ) : null;
  const cards = (
    <div ref={attachCards} className="space-y-6" data-testid="fulfillment-cards">
      {notices ? createPortal(notice, notices) : notice}
      {fulfillmentOrders.map((fo) => (
        <FulfillmentOrderCard
          key={fo.id ?? fo.locationId}
          orderId={orderId}
          orderNumber={orderNumber}
          fo={fo}
          fulfillments={fulfillments.filter((f) => f.fulfillmentOrderId === fo.id)}
          locations={locations}
          serviceLocationIds={serviceLocationIds}
        />
      ))}
    </div>
  );
  const planned = fulfillmentOrders.length === 1 && fulfillmentOrders[0]?.id === null
    && fulfillmentOrders[0].status === "open" && !isServiceAssigned(fulfillmentOrders[0], serviceLocationIds);
  return planned ? (
    <Disclosure summary="Fulfillment by location">
      {cards}
    </Disclosure>
  ) : cards;
}

function FulfillmentOrderCard({
  orderId,
  orderNumber,
  fo,
  fulfillments,
  locations,
  serviceLocationIds,
}: {
  orderId: string;
  orderNumber: number;
  fo: FulfillmentOrderView;
  fulfillments: FulfillmentView[];
  locations: LocationOption[];
  serviceLocationIds: string[];
}) {
  const { feedback, setFeedback, busy, run } = useWrite();
  const [panel, setPanel] = useState<"fulfill" | null>(null);
  const [dialog, setDialog] = useState<"move" | "hold" | null>(null);
  const [requestAction, setRequestAction] = useState<RequestActionKey | null>(null);
  const serviceAssigned = isServiceAssigned(fo, serviceLocationIds);
  const requestButtons = requestActions(fo, serviceLocationIds);
  const actions = new Set(fo.supportedActions);
  const open = fo.lineItems.filter((l) => l.remainingQuantity > 0);
  const done = fo.lineItems.filter((l) => l.fulfilledQuantity > 0);
  const title =
    fo.status === "in_progress"
      ? `Partially fulfilled (${done.reduce((n, l) => n + l.fulfilledQuantity, 0)} of ${fo.lineItems.reduce((n, l) => n + l.totalQuantity, 0)})`
      : STATUS_LABEL[fo.status];

  return (
    <Card
      title={title}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-xs text-muted">
            <MapPin className="size-3" aria-hidden="true" /> {fo.locationName ?? "Location"}
          </span>
          <StatusBadge label={DELIVERY_LABEL[fo.deliveryMethod]} tone="neutral" />
          <StatusBadge label={STATUS_LABEL[fo.status]} tone={statusTone(fo.status)} />
        </div>
      }
    >
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />

        {fo.status === "on_hold" && fo.holds.length > 0 && (
          <div role="status" className="banner banner-warn">
            <p className="font-medium text-fg">
              On hold{fo.holds.length > 1 ? ` (${fo.holds.length} holds)` : ""}. Items cannot be fulfilled until every hold is released.
            </p>
            <ul className="mt-2 space-y-2">
              {fo.holds.map((hold) => (
                <li key={hold.id} className="flex flex-wrap items-start justify-between gap-2" data-testid="fulfillment-hold">
                  <div>
                    <p className="text-sm text-fg">{HOLD_REASON_LABEL[hold.reason] ?? hold.reason}</p>
                    {hold.reasonNotes && <p className="mt-0.5 text-xs text-muted">{hold.reasonNotes}</p>}
                    <p className="mt-0.5 text-xs text-muted">Held {formatDateTime(hold.created)}{hold.heldBy ? ` by ${hold.heldBy}` : ""}.</p>
                  </div>
                  {fo.id && (
                    <button
                      type="button"
                      className={secondaryButton}
                      disabled={busy !== null}
                      onClick={() => run(`release-${hold.id}`, () => callAdminApi(`/fulfillment-orders/${fo.id}/release-hold`, { method: "POST", body: { holdIds: [hold.id] } }), "Hold released.")}
                    >
                      {busy === `release-${hold.id}` ? "Releasing…" : "Release hold"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {serviceAssigned && (
          <div className="space-y-1 text-sm" data-testid="fulfillment-request">
            <p className="flex flex-wrap items-center gap-2 text-fg">
              Fulfillment service
              <StatusBadge label={REQUEST_STATUS_LABEL[fo.requestStatus ?? "unsubmitted"]} tone={requestTone(fo.requestStatus ?? "unsubmitted")} />
            </p>
            {fo.requestMessage && <p className="text-xs text-muted" data-testid="fulfillment-request-message">{fo.requestMessage}</p>}
            {requestButtons.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {requestButtons.filter(key => key !== "reject_cancel").map((key) => (
                  <button key={key} type="button" className={REQUEST_ACTIONS[key].danger ? dangerButton : secondaryButton} disabled={busy !== null} onClick={() => setRequestAction(key)}>
                    {key === "accept_cancel" ? "Review cancellation" : REQUEST_ACTIONS[key].label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {fo.status === "scheduled" && fo.fulfillAt && (
          <div role="status" className="banner banner-info">
            Scheduled to be fulfilled after {formatDateTime(fo.fulfillAt)}.
          </div>
        )}
        {fo.status === "incomplete" && (
          <div role="alert" className="banner banner-warn">
            A shipment for this location could not be completed. Check the items and fulfill again.
          </div>
        )}

        <ul className="divide-y divide-line text-sm">
          {fo.lineItems.map((l) => (
            <li key={l.orderLineId} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div>
                <p className="font-medium text-fg">{l.title}</p>
                <p className="text-xs text-muted">
                  {[l.variantTitle, l.sku ? `SKU ${l.sku}` : null].filter(Boolean).join(" · ") || "No variant"}
                </p>
              </div>
              <p className="font-mono text-sm">
                {l.remainingQuantity > 0 ? `${l.remainingQuantity} to ship` : "Shipped"}
                <span className="ml-2 text-xs text-muted">of {l.totalQuantity}</span>
              </p>
            </li>
          ))}
        </ul>

        {/* A planned card (no id yet: an order nothing has touched) still offers Fulfill; the engine makes its fulfilment order at that location. */}
        {(fo.id || actions.has("create_fulfillment")) && (actions.has("create_fulfillment") || actions.has("hold") || actions.has("move") || fo.status !== "cancelled") && (
          <div className="flex flex-wrap items-center gap-2">
            {actions.has("create_fulfillment") && open.length > 0 && (
              <button type="button" className={primaryButton} onClick={() => setPanel(panel === "fulfill" ? null : "fulfill")} aria-expanded={panel === "fulfill"}>
                Fulfill items
              </button>
            )}
            {fo.id && actions.has("move") && (
              <button type="button" className={secondaryButton} onClick={() => setDialog("move")}>
                Move items
              </button>
            )}
            {fo.id && actions.has("hold") && (
              <button type="button" className={secondaryButton} onClick={() => setDialog("hold")}>
                Hold fulfillment
              </button>
            )}
            {fo.id && fo.status !== "cancelled" && (
              <a className={`${secondaryButton} inline-flex items-center gap-1`} href={`/api/packing-slips?orders=${orderNumber}&fulfillmentOrderId=${fo.id}`} target="_blank" rel="noreferrer">
                <Printer className="size-3.5" aria-hidden="true" /> Print packing slip
              </a>
            )}
          </div>
        )}

        {panel === "fulfill" && (
          <FulfillForm
            orderId={orderId}
            orderNumber={orderNumber}
            fo={fo}
            onDone={() => setPanel(null)}
            onFeedback={setFeedback}
          />
        )}

        {fulfillments.length > 0 && (
          <div className="space-y-3 border-t border-line pt-4">
            {fulfillments.map((f, i) => (
              <ShipmentBlock key={f.id} fulfillment={f} index={i + 1} />
            ))}
          </div>
        )}
      </div>

      {fo.id && dialog === "move" && (
        <MoveDialog fo={fo} locations={locations} onClose={() => setDialog(null)} onFeedback={setFeedback} />
      )}
      {fo.id && dialog === "hold" && <HoldDialog fo={fo} onClose={() => setDialog(null)} onFeedback={setFeedback} />}
      {fo.id && requestAction && <RequestDialog orderNumber={orderNumber} fo={fo} action={requestAction} onClose={() => setRequestAction(null)} onFeedback={setFeedback} />}
    </Card>
  );
}

/** Collect shipment quantities, tracking details and the notification preference. */
function FulfillForm({
  orderId,
  orderNumber,
  fo,
  onDone,
  onFeedback,
}: {
  orderId: string;
  orderNumber: number;
  fo: FulfillmentOrderView;
  onDone: () => void;
  onFeedback: (f: ActionFeedback | null) => void;
}) {
  const { feedback, busy, run } = useWrite();
  const lines = fo.lineItems.filter((l) => l.remainingQuantity > 0 && l.requiresShipping);
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.orderLineId, String(l.remainingQuantity)])));
  const [number, setNumber] = useState("");
  const [company, setCompany] = useState("");
  const [url, setUrl] = useState("");
  const [notify, setNotify] = useState(true);
  const total = useMemo(() => lines.reduce((n, l) => n + (Number(qty[l.orderLineId]) || 0), 0), [lines, qty]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const chosen = lines.map((l) => ({ id: l.orderLineId, quantity: Number(qty[l.orderLineId]) || 0, max: l.remainingQuantity })).filter((l) => l.quantity > 0);
    if (chosen.length === 0 || chosen.some((l) => !Number.isInteger(l.quantity) || l.quantity > l.max)) {
      onFeedback({ kind: "error", message: "Enter a quantity from 1 up to the amount left for at least one item." });
      return;
    }
    const trackingInfo = number.trim() || company.trim() || url.trim() ? { number: number.trim() || undefined, company: company.trim() || undefined, url: url.trim() || undefined } : undefined;
    const res = await run(
      "fulfill",
      () =>
        callAdminApi(`/orders/${orderId}/fulfillments`, {
          method: "POST",
          idempotencyKey: `ui-fulfill-${fo.id ?? fo.locationId}-${Date.now()}`,
          body: {
            ...(fo.id
              ? { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: chosen.map(({ id, quantity }) => ({ id, quantity })) }] }
              : { locationId: fo.locationId, lines: chosen.map(({ id, quantity }) => ({ orderLineId: id, quantity })) }),
            ...(trackingInfo ? { trackingInfo } : {}),
            notifyCustomer: notify,
          },
        }),
      `${total} ${total === 1 ? "item" : "items"} fulfilled for order #${orderNumber}.`,
      onDone,
    );
    if (res.ok && !res.pending) onFeedback({ kind: "ok", message: `${total} ${total === 1 ? "item" : "items"} fulfilled for order #${orderNumber}.` });
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-[var(--radius-md)] border border-line p-3" aria-label="Fulfill items">
      <GovernedFeedback feedback={feedback} />
      <div className="space-y-2">
        {lines.map((l) => (
          <div key={l.orderLineId} className="flex items-center justify-between gap-3 text-sm">
            <label htmlFor={`qty-${l.orderLineId}`} className="min-w-0 flex-1 truncate text-fg">
              {l.title} {l.variantTitle && <span className="text-muted">{l.variantTitle}</span>}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={`qty-${l.orderLineId}`}
                type="number"
                min={0}
                max={l.remainingQuantity}
                inputMode="numeric"
                value={qty[l.orderLineId] ?? ""}
                onChange={(e) => setQty({ ...qty, [l.orderLineId]: e.target.value })}
                className={quantityClass}
              />
              <span className="w-12 text-xs text-muted">of {l.remainingQuantity}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id={`tn-${fo.id}`} label="Tracking number">
          <input id={`tn-${fo.id}`} className={`${inputClass} font-mono`} value={number} onChange={(e) => setNumber(e.target.value)} placeholder="1Z999AA10123456784" />
        </Field>
        <Field id={`tc-${fo.id}`} label="Shipping carrier" hint="optional">
          <input id={`tc-${fo.id}`} className={inputClass} value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Found from the number" />
        </Field>
        <Field id={`tu-${fo.id}`} label="Tracking URL" hint="optional">
          <input id={`tu-${fo.id}`} className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Found from the carrier" />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm text-fg">
        <SharedCheckbox checked={notify} onCheckedChange={selectedValue => setNotify(selectedValue === true)} /> Send a shipping update to the customer
      </label>
      <div className="flex gap-2">
        <button type="submit" className={primaryButton} disabled={busy !== null || total === 0}>
          {busy === "fulfill" ? "Fulfilling…" : `Fulfill ${total} ${total === 1 ? "item" : "items"}`}
        </button>
        <button type="button" className={secondaryButton} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function MoveDialog({ fo, locations, onClose, onFeedback }: { fo: FulfillmentOrderView; locations: LocationOption[]; onClose: () => void; onFeedback: (f: ActionFeedback | null) => void }) {
  const { feedback, busy, run, setFeedback } = useWrite();
  const options = locations.filter((l) => l.id !== fo.locationId);
  const lines = fo.lineItems.filter((l) => l.remainingQuantity > 0);
  const [dest, setDest] = useState(options[0]?.id ?? "");
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.orderLineId, String(l.remainingQuantity)])));
  const [force, setForce] = useState(false);
  const [refused, setRefused] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const chosen = lines.map((l) => ({ id: l.orderLineId, quantity: Number(qty[l.orderLineId]) || 0 })).filter((l) => l.quantity > 0);
    if (!options.some(option => option.id === dest) || !chosen.length) {
      setFeedback({ kind: "error", message: "Choose an eligible location and at least one item to move." });
      return;
    }
    const all = chosen.length === lines.length && lines.every((l) => Number(qty[l.orderLineId]) === l.remainingQuantity);
    const res = await run(
      "move",
      () => callAdminApi(`/fulfillment-orders/${fo.id}/move`, { method: "POST", body: { newLocationId: dest, ...(all ? {} : { fulfillmentOrderLineItems: chosen }), force } }),
      "Items moved.",
    );
    if (res.ok && !res.pending) {
      onFeedback({ kind: "ok", message: `Items moved to ${options.find((l) => l.id === dest)?.name ?? "the new location"}.` });
      onClose();
    } else if (!res.pending) setRefused(true);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Move fulfillment</DialogTitle><DialogDescription>Choose a location and the quantity to move.</DialogDescription></DialogHeader>
      <form onSubmit={submit} className="mt-3 space-y-3 [&_label]:text-[13px] [&_label]:font-medium">
        <GovernedFeedback feedback={feedback} />
        {options.length === 0 ? (
          <p className="text-sm text-muted">There is no other location that fulfills online orders.</p>
        ) : (
          <>
            <Field id="move-dest" label="Move to">
              <SettingsSelect id="move-dest" value={dest} onValueChange={value => { setDest(value); setForce(false); setRefused(false); }}>
                {options.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </SettingsSelect>
            </Field>
            <div className="space-y-2">
              {lines.map((l) => (
                <div key={l.orderLineId} className="space-y-1 text-sm">
                  <label htmlFor={`mv-${l.orderLineId}`} className="min-w-0 flex-1 truncate">
                    {l.title} · 0 to {l.remainingQuantity}
                  </label>
                  <input id={`mv-${l.orderLineId}`} type="number" min={0} max={l.remainingQuantity} className={inputClass} value={qty[l.orderLineId] ?? ""} onChange={(e) => { setQty({ ...qty, [l.orderLineId]: e.target.value }); setForce(false); setRefused(false); }} />
                </div>
              ))}
            </div>
            {refused && (
              <label className="flex items-start gap-2 text-sm text-fg">
                <SharedCheckbox className="mt-1" checked={force} onCheckedChange={selectedValue => setForce(selectedValue === true)} />
                <span>Move anyway, even though the new location does not have this stock. Its inventory will be corrected to cover it.</span>
              </label>
            )}
          </>
        )}
        <DialogFooter className="[&_button]:text-[13px]">
          <button type="button" className={secondaryButton} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={primaryButton} disabled={busy !== null || options.length === 0 || feedback?.kind === "pending"}>
            {busy === "move" ? "Moving…" : "Move items"}
          </button>
        </DialogFooter>
      </form>
      </DialogContent>
    </Dialog>
  );
}

function HoldDialog({ fo, onClose, onFeedback }: { fo: FulfillmentOrderView; onClose: () => void; onFeedback: (f: ActionFeedback | null) => void }) {
  const { feedback, busy, run } = useWrite();
  const [reason, setReason] = useState("other");
  const [notes, setNotes] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    const res = await run("hold", () => callAdminApi(`/fulfillment-orders/${fo.id}/hold`, { method: "POST", body: { reason: reason.toUpperCase(), reasonNotes: notes.trim() || undefined } }), "Fulfillment held.");
    if (res.ok && !res.pending) {
      onFeedback({ kind: "ok", message: "Fulfillment held. Items cannot be fulfilled until you release the hold." });
      onClose();
    }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Hold fulfillment</DialogTitle></DialogHeader>
      <form onSubmit={submit} className="space-y-3 p-4">
        <GovernedFeedback feedback={feedback} />
        <Field id="hold-reason" label="Reason">
          <SettingsSelect id="hold-reason" value={reason} onValueChange={setReason}>
            {Object.entries(HOLD_REASON_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SettingsSelect>
        </Field>
        <Field id="hold-notes" label="Additional notes" hint="optional">
          <textarea id="hold-notes" className={inputClass} rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <button type="button" className={secondaryButton} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={primaryButton} disabled={busy !== null}>
            {busy === "hold" ? "Holding…" : "Hold fulfillment"}
          </button>
        </div>
      </form>
      </DialogContent>
    </Dialog>
  );
}

const requestTone = (s: NonNullable<FulfillmentOrderView["requestStatus"]>): BadgeTone =>
  s === "accepted" || s === "cancellation_accepted" ? "success" : s === "rejected" || s === "cancellation_rejected" || s === "closed" ? "danger" : s === "submitted" || s === "cancellation_requested" ? "warning" : "neutral";

/** One step of the 3PL request handshake, with an optional message to the other side. */
function RequestDialog({ orderNumber, fo, action, onClose, onFeedback }: { orderNumber: number; fo: FulfillmentOrderView; action: RequestActionKey; onClose: () => void; onFeedback: (f: ActionFeedback | null) => void }) {
  const { feedback, busy, run } = useWrite();
  const [message, setMessage] = useState("");
  const deciding = action === "accept_cancel" || action === "reject_cancel";
  async function submit(e: FormEvent) {
    e.preventDefault();
    const choice = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
    const selected = deciding && (choice === "accept_cancel" || choice === "reject_cancel") ? choice : action;
    const spec = REQUEST_ACTIONS[selected];
    const res = await run(`request-${selected}`, () => callAdminApi(`/fulfillment-orders/${fo.id}/${spec.path}`, { method: "POST", body: { message: message.trim() || undefined } }), spec.done);
    if (res.ok && !res.pending) {
      onFeedback({ kind: "ok", message: spec.done });
      onClose();
    }
  }
  const [discard, setDiscard] = useState(false);
  const pending = feedback?.kind === "pending";
  function close() {
    if (busy !== null) return;
    if (!pending && message.trim()) setDiscard(true);
    else {
      if (pending) onFeedback(feedback);
      onClose();
    }
  }
  return (
    <>
      <SidePanel title={deciding || action === "request" ? `Fulfillment at ${fo.locationName}` : REQUEST_ACTIONS[action].label} recordKey={fo.id ?? action} onClose={close} footer={
        <div className={deciding ? "flex flex-wrap justify-end gap-2 [&_button]:text-[13px]!" : action === "request" ? "flex flex-wrap justify-end gap-2 [&_button]:text-[13px]" : "flex flex-wrap justify-end gap-2"}>
          <button type="button" className={secondaryButton} onClick={close} disabled={busy !== null}>{pending ? "Done" : "Cancel"}</button>
          {!pending && (deciding ? (["accept_cancel"] as const) : [action]).map(key => (
            <button key={key} type="submit" value={key} form="warehouse-request" className={REQUEST_ACTIONS[key].danger ? dangerButton : primaryButton} disabled={busy !== null}>
              {busy === `request-${key}` ? "Sending…" : REQUEST_ACTIONS[key].label}
            </button>
          ))}
        </div>
      }>
        <form id="warehouse-request" onSubmit={submit} className={action === "request" ? "space-y-3 [&_label]:text-[13px]" : "space-y-3"}>
          {deciding ? (
            <>
              <StatusBadge label="Cancellation requested" tone="warning" capitalize={false} />
              <dl className="grid grid-cols-2 gap-3 text-sm px-4 [&_dt]:text-[13px] [&_dt]:text-muted [&_dd]:text-right">
                <dt>Items</dt><dd>{fo.lineItems.reduce((sum, line) => sum + line.remainingQuantity, 0)}</dd>
                <dt>Order</dt><dd>{orderNumber}</dd>
              </dl>
              {fo.requestMessage && <p>{fo.requestMessage}</p>}
              {!pending && <button type="submit" value="reject_cancel" className={`${secondaryButton} w-full text-[13px]!`} disabled={busy !== null}>Reject cancellation</button>}
            </>
          ) : <p className="text-sm">{fo.locationName} · {REQUEST_STATUS_LABEL[fo.requestStatus ?? "unsubmitted"]}</p>}
          <GovernedFeedback feedback={feedback} />
          {action === "request" && (
            <>
              <section className="rounded-lg border border-line">
                <h3 className="border-b border-line px-4 py-3 text-sm font-medium">Order {orderNumber}</h3>
                <ul className="space-y-2 px-4 py-3 text-[13px]">
                  {fo.lineItems.filter(line => line.remainingQuantity > 0).map(line => (
                    <li key={line.orderLineId} className="flex justify-between gap-3">
                      <span className="wrap-anywhere text-muted">{line.title}</span>
                      <span className="tabular-nums">{line.remainingQuantity}</span>
                    </li>
                  ))}
                </ul>
              </section>
              <div className="flex flex-wrap gap-2 text-[13px] font-medium">
                {fo.id && fo.status !== "cancelled" && (
                  <a className="rounded border border-line px-3 py-2" href={`/api/packing-slips?orders=${orderNumber}&fulfillmentOrderId=${fo.id}`} target="_blank" rel="noreferrer">Print packing slip</a>
                )}
                <button type="button" className="rounded border border-line px-3 py-2" data-archway-action="orders.print" onClick={() => window.print()}>Print order page</button>
              </div>
            </>
          )}
          <Disclosure summary="Message (optional)" openOnError>
          <Field id={`req-msg-${action}`} label="Message" hint="optional">
            <textarea id={`req-msg-${action}`} className={inputClass} rows={3} value={message} disabled={pending || busy !== null} onChange={(e) => setMessage(e.target.value)} />
          </Field>
          </Disclosure>
        </form>
      </SidePanel>
      <ConfirmDialog open={discard} onOpenChange={setDiscard} title="Discard message?" description="Your unsaved message will be lost."
        danger confirmLabel="Discard" onConfirm={onClose} />
    </>
  );
}

const NEXT_STATUSES = ["confirmed", "in_transit", "out_for_delivery", "delivered", "attempted_delivery", "delayed", "failure", "ready_for_pickup"] as const;

/** One shipment: its tracking, its shipment status and events, edit tracking, a status update, and cancel. */
function ShipmentBlock({ fulfillment: f, index }: { fulfillment: FulfillmentView; index: number }) {
  const { feedback, busy, run } = useWrite();
  const [editing, setEditing] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [number, setNumber] = useState(f.tracking.number ?? "");
  const [company, setCompany] = useState(f.tracking.company ?? "");
  const [url, setUrl] = useState(f.tracking.url ?? "");
  const [notify, setNotify] = useState(false);
  const [status, setStatus] = useState<string>("in_transit");
  const events = [...(f.events ?? [])].sort((a, b) => new Date(b.happenedAt).getTime() - new Date(a.happenedAt).getTime());
  const units = (f.lines ?? []).reduce((n, l) => n + l.quantity, 0);

  async function saveTracking(e: FormEvent) {
    e.preventDefault();
    await run(
      "tracking",
      () =>
        callAdminApi(`/fulfillments/${f.id}`, {
          method: "PATCH",
          body: { expectedVersion: f.version, trackingInfoInput: { number: number.trim() || null, company: company.trim() || null, url: url.trim() || null }, notifyCustomer: notify },
        }),
      "Tracking updated.",
      () => setEditing(false),
    );
  }

  return (
    <div className="space-y-2 text-sm" data-testid="shipment">
      <GovernedFeedback feedback={feedback} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="inline-flex items-center gap-2 font-medium text-fg">
          <Truck className="size-4" aria-hidden="true" /> Shipment {index}
          {units > 0 && <span className="font-normal text-muted">{units} {units === 1 ? "item" : "items"}</span>}
        </p>
        {f.shipmentStatus && <StatusBadge label={SHIPMENT_LABEL[f.shipmentStatus] ?? f.shipmentStatus} tone={f.shipmentStatus === "delivered" ? "success" : f.shipmentStatus === "failure" ? "danger" : "info"} />}
      </div>
      {!editing ? (
        <p className="text-xs text-muted">
          {f.tracking.number ? (
            <>
              {f.tracking.company ?? "Carrier"}:{" "}
              {f.tracking.url ? (
                <a href={f.tracking.url} target="_blank" rel="noreferrer" className="font-mono text-fg underline underline-offset-4">
                  {f.tracking.number}
                </a>
              ) : (
                <span className="font-mono text-fg">{f.tracking.number}</span>
              )}
            </>
          ) : (
            "No tracking number"
          )}
        </p>
      ) : (
        <form onSubmit={saveTracking} className="space-y-2 rounded-[var(--radius-md)] border border-line p-3" aria-label="Edit tracking">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field id={`etn-${f.id}`} label="Tracking number">
              <input id={`etn-${f.id}`} className={`${inputClass} font-mono`} value={number} onChange={(e) => setNumber(e.target.value)} />
            </Field>
            <Field id={`etc-${f.id}`} label="Shipping carrier">
              <input id={`etc-${f.id}`} className={inputClass} value={company} onChange={(e) => setCompany(e.target.value)} />
            </Field>
            <Field id={`etu-${f.id}`} label="Tracking URL">
              <input id={`etu-${f.id}`} className={inputClass} value={url} onChange={(e) => setUrl(e.target.value)} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm text-fg">
            <SharedCheckbox checked={notify} onCheckedChange={selectedValue => setNotify(selectedValue === true)} /> Send a shipping update to the customer
          </label>
          <div className="flex gap-2">
            <button type="submit" className={primaryButton} disabled={busy !== null}>
              {busy === "tracking" ? "Saving…" : "Save tracking"}
            </button>
            <button type="button" className={secondaryButton} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!editing && (
          <button type="button" className={secondaryButton} onClick={() => setEditing(true)}>
            Edit tracking
          </button>
        )}
        <label htmlFor={`st-${f.id}`} className="sr-only">
          Shipment status
        </label>
        <SettingsSelect id={`st-${f.id}`} value={status} onValueChange={setStatus}>
          {NEXT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {SHIPMENT_LABEL[s]}
            </option>
          ))}
        </SettingsSelect>
        <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => run("status", () => callAdminApi(`/fulfillments/${f.id}/events`, { method: "POST", body: { status: status.toUpperCase() } }), `Marked as ${SHIPMENT_LABEL[status]?.toLowerCase()}.`)}>
          {busy === "status" ? "Updating…" : "Update status"}
        </button>
        <button type="button" className={dangerButton} disabled={busy !== null} onClick={() => setConfirmCancel(true)}>
          Cancel fulfillment
        </button>
        <Dialog open={confirmCancel} onOpenChange={open => { if (busy === null) setConfirmCancel(open); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Cancel fulfillment?</DialogTitle>
              <DialogDescription>These items return to the unfulfilled list. Void any purchased label separately.</DialogDescription>
            </DialogHeader>
            <DialogFooter className="[&_button]:text-[13px]">
              <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => setConfirmCancel(false)}>Keep fulfillment</button>
              <button type="button" className={primaryButton} disabled={busy !== null} onClick={async () => {
                await run("cancel", () => callAdminApi(`/fulfillments/${f.id}/cancel`, { method: "POST", body: { expectedVersion: f.version } }), "Fulfillment cancelled.");
                setConfirmCancel(false);
              }}>{busy === "cancel" ? "Cancelling…" : "Cancel fulfillment"}</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
      {events.length > 0 && (
        <ol className="space-y-1 border-l border-line pl-3 text-xs text-muted" aria-label="Shipment events">
          {events.map((ev) => (
            <li key={ev.id}>
              <span className="font-medium text-fg">{SHIPMENT_LABEL[ev.status] ?? ev.status}</span> · {formatDateTime(ev.happenedAt)}
              {ev.message ? ` · ${ev.message}` : ""}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
