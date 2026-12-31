"use client";

import { SidePanel, Disclosure, DialogFooter } from "@archwayai/ui/ui";
import { countryOptions } from "../../../../lib/general-form.ts";
import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Pencil, X } from "lucide-react";
import Link from "next/link";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_QUIET, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { useRecordVersion } from "../../../../components/record-version.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import {
  ConfirmDialog,
  Dialog as UiDialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../../../../components/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../../components/ui/dropdown-menu.tsx";
import { Input, Textarea } from "../../../../components/ui/input.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { lockedBody } from "../../../../lib/held-request.ts";
import { fulfillBody } from "../../../../lib/fulfill-form.ts";
import type { AddressForm } from "../../../../lib/draft-input.ts";
import type { MailingAddress } from "../../../../lib/engine-types.ts";
import { addressLines } from "../../../../lib/format.ts";
import { leavesRegion, orderAddressForm, shippingAddressBody } from "../../../../lib/order-shipping-address.ts";

type Feedback = ActionFeedback | { kind: "conflict"; message: string | null };

/** Runs one governed call and turns the engine's answer into the feedback every panel shares. */
export function useAction() {
  const router = useRouter();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(
    call: () => ReturnType<typeof callAdminApi>,
    messages: { ok: string },
  ): Promise<boolean> {
    setFeedback(null);
    setBusy(true);
    try {
      const res = await call();
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (res.status === 409) setFeedback({ kind: "conflict", message: res.error ?? null });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "The action failed." });
      else {
        setFeedback({ kind: "ok", message: messages.ok });
        router.refresh();
        return true;
      }
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { feedback, busy, run };
}

/** Plain-language result of an action. No ids or policy codes reach the merchant. */
export function Result({ feedback }: { feedback: Feedback | null }) {
  const router = useRouter();
  if (!feedback) return null;
  if (feedback.kind === "conflict") {
    return (
      <div role="alert" className="banner banner-err flex items-center justify-between gap-3">
        <p className="font-medium">{feedback.message ?? "This record changed since you opened it"}</p>
        <Button type="button" variant="secondary" size="sm" onClick={() => router.refresh()}>Reload</Button>
      </div>
    );
  }
  if (feedback.kind === "pending") {
    return (
      <div role="status" className="banner banner-warn">
        <p className="font-medium text-fg">Needs approval from an owner</p>
        <p className="mt-0.5 text-xs text-muted">{feedback.reason || "Someone else has to approve this before it runs."}</p>
        <Link href={`/approvals/${feedback.requestId}`} className="mt-1 inline-block text-xs font-medium text-fg underline underline-offset-4">View approval request</Link>
      </div>
    );
  }
  return <GovernedFeedback feedback={feedback} />;
}

function closeHash() {
  history.replaceState(null, "", window.location.pathname + window.location.search);
}

/** A shadcn Dialog a header or card action opens through its #hash (#return, #cancel, #fulfill, #archive). */
export function Dialog({ id, title, locked = false, children }: { id: string; title: string; locked?: boolean; children: ReactNode | ((close: () => void) => ReactNode) }) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const hash = `#${id}`;
    const sync = () => {
      if (locked && open && window.location.hash !== hash) history.replaceState(null, "", hash);
      setOpen(window.location.hash === hash);
    };
    sync();
    window.addEventListener("hashchange", sync, locked);
    return () => window.removeEventListener("hashchange", sync, locked);
  }, [id, locked, open]);

  function onOpenChange(next: boolean) {
    if (!next && locked) return;
    setOpen(next);
    if (!next && window.location.hash === `#${id}`) closeHash();
  }
  const close = () => {
    setOpen(false);
    if (window.location.hash === `#${id}`) closeHash();
  };

  useEffect(() => {
    if (!locked) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [locked]);

  return (
    <UiDialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-[30rem]"
        showClose={!locked}
        onCloseAutoFocus={(event) => {
          if (id !== "cancel" && id !== "archive") return;
          const menu = document.querySelector<HTMLButtonElement>('[data-archway-menu-actions*="cm.order.cancel"]');
          if (menu) {
            event.preventDefault();
            menu.focus();
          }
        }}
        onInteractOutside={(e) => { if (locked) e.preventDefault(); }}
        onEscapeKeyDown={(e) => { if (locked) e.preventDefault(); }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="pt-3 text-[13px]">{typeof children === "function" ? children(close) : children}</div>
      </DialogContent>
    </UiDialog>
  );
}

export function PrintButton({ label = "Print packing slip", className = BUTTON_QUIET }: { label?: string; className?: string }) {
  return (
    <button type="button" onClick={() => window.print()} data-archway-action="orders.print" className={className}>{label}</button>
  );
}

/** The fulfillment card groups actions in a dropdown menu and a split button. */
type PrintProps = { failed?: boolean; number: number; imported: boolean };

function PrintLinks({ number, imported, failed }: PrintProps) {
  return (
    <>
      <DropdownMenuItem asChild>
        <a href={`/api/packing-slips?document=invoice&orders=${number}`} target="_blank" rel="noreferrer">Print invoice</a>
      </DropdownMenuItem>
      {!imported && failed && <DropdownMenuItem disabled>Packing slips unavailable</DropdownMenuItem>}
      {!imported && !failed && <DropdownMenuItem asChild>
        <a href={`/api/packing-slips?orders=${number}&fromOrder=1`} target="_blank" rel="noreferrer">Print packing slip</a>
      </DropdownMenuItem>}
      {!imported && <DropdownMenuItem onSelect={() => window.print()} data-archway-action="orders.print">
        Print order page
      </DropdownMenuItem>}
    </>
  );
}

export function PrintOrder(props: PrintProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><button className="rounded-sm border border-line-strong px-3 py-1.5 text-[13px] font-medium">Print</button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-50 [&_[role=menuitem]]:font-medium [&_[role=menuitem]]:text-muted"><PrintLinks {...props} /></DropdownMenuContent>
    </DropdownMenu>
  );
}

export function HistoryEvent({ label, detail }: { label: string; detail?: string | undefined }) {
  const [expanded, setExpanded] = useState(false);
  if (!detail) return <span className="min-w-0 wrap-anywhere">{label}</span>;
  return (
    <div className="min-w-0 wrap-anywhere">
      <button type="button" className="cursor-pointer text-left hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{label}</button>
      <p hidden={!expanded} className="text-xs text-muted">{detail}</p>
    </div>
  );
}

const sections = {
  "order-payment": "Payment details",
  "order-history": "Order history",
  "order-customer": "Customer and order details",
};

export function OrderSectionLinks() {
  return Object.entries(sections).map(([id, label]) => (
    <a key={id} href={`#${id}`} className={BUTTON_QUIET}>{label}</a>
  ));
}

export function OrderDetails({ children, id, initiallyOpen = false }: {
  children: ReactNode; id: keyof typeof sections; initiallyOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function openLinkedDetails() {
      const target = document.getElementById(window.location.hash.slice(1));
      if (!target || !details.current?.contains(target)) return;
      setExpanded(true);
      requestAnimationFrame(() => {
        target.scrollIntoView({ block: "start" });
        target.focus({ preventScroll: true });
      });
    }
    openLinkedDetails();
    window.addEventListener("hashchange", openLinkedDetails);
    return () => window.removeEventListener("hashchange", openLinkedDetails);
  }, []);
  return (
    <div id={id} ref={details} tabIndex={-1} aria-label={sections[id]}
      className={`scroll-mt-32 ${expanded || initiallyOpen ? "" : "max-sm:hidden"} print:block`}>
      {children}
    </div>
  );
}

export function FulfillActions({ unfulfilled }: { unfulfilled: boolean }) {
  if (!unfulfilled) return null;
  return (
        <span className="inline-flex items-stretch">
          <a href="#fulfill" data-archway-action="cm.fulfillment.create" className="inline-flex flex-1 justify-center items-center rounded-[var(--radius-sm)] bg-primary px-3 py-2 max-sm:min-h-11 text-[13px] font-medium text-on-primary hover:bg-primary-hover">
            Mark as shipped
          </a>
        </span>
  );
}

/**
 * Choose quantities, tracking details and whether to notify the customer.
 * It offers no location: the engine takes the stock where the order's units were committed and ignores a location sent with the shipment, so a choice here
 * would label the shipment with a place the stock did not leave (move the commitment first; FOLLOWUPS in the report).
 */
export function FulfillPanel({ orderId, orderNumber, lines, email }: {
  orderId: string; orderNumber: number;
  lines: { id: string; title: string; variantTitle: string; remaining: number }[];
  email: string | null;
}) {
  // The form is a child of the dialog's content, which Radix unmounts on close: every opening is a fresh form with a fresh Idempotency-Key.
  return (
    <Dialog id="fulfill" title="Fulfill items">
      {(close) => <FulfillForm orderId={orderId} orderNumber={orderNumber} lines={lines} email={email} close={close} />}
    </Dialog>
  );
}

/** Enable shipment notifications by default when the order has an email address. Otherwise disable the option. */
export function FulfillForm({ orderId, orderNumber, lines, email, close }: {
  orderId: string; orderNumber: number; lines: { id: string; title: string; variantTitle: string; remaining: number }[]; email: string | null; close: () => void;
}) {
  const keyPrefix = `ui-fulfill-${orderId}`;
  const { feedback, startOver, busy, run, refuse } = useGovernedAction([{ keyPrefix, subject: "the shipment" }]);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [tracking, setTracking] = useState("");
  const [company, setCompany] = useState("");
  const [url, setUrl] = useState("");
  const hasEmail = Boolean(email);
  const [notify, setNotify] = useState(hasEmail);
  const [done, setDone] = useState(false);
  const quantityOf = (l: { id: string; remaining: number }) => Math.min(l.remaining, Math.max(0, Math.floor(Number(qty[l.id] ?? l.remaining)) || 0));
  const chosen = lines.map((l) => ({ orderLineId: l.id, quantity: quantityOf(l) })).filter((l) => l.quantity > 0);
  const all = chosen.length === lines.length && lines.every((l) => quantityOf(l) === l.remaining);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (chosen.length === 0) return refuse("Choose at least one item to fulfill.");
    const body = fulfillBody({ tracking, company, url, notify, hasEmail, lines: all ? null : chosen });
    // The form is a child of the dialog's content, which Radix unmounts on close: every opening is a fresh form with its own key.
    const result = await run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: "the shipment", noun: "order",
      call: (key) => callAdminApi(`/orders/${orderId}/fulfillments`, { method: "POST", idempotencyKey: key, body }),
      ok: `Fulfilment recorded for order #${orderNumber}.`,
    });
    if (result?.outcome.kind === "done") setDone(true);
  }
  if (done) {
    return (
      <div className="space-y-3">
        <GovernedFeedback feedback={feedback} onStartOver={startOver} />
        <Button type="button" variant="secondary" onClick={close}>Done</Button>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
        {lines.map((l) => (
          <li key={l.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate">{l.title}{l.variantTitle && l.variantTitle !== "Default Title" ? ` · ${l.variantTitle}` : ""}</span>
            <span className="flex items-center gap-1.5 whitespace-nowrap text-xs text-muted">
              <Input aria-label={`Quantity to fulfill of ${l.title}`} type="number" min={0} max={l.remaining} className="w-16 text-right" value={qty[l.id] ?? String(l.remaining)} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })} />
              of {l.remaining}
            </span>
          </li>
        ))}
      </ul>
      <label className="block text-xs font-medium text-muted">Tracking number
        <Input className="mt-1" value={tracking} onChange={(e) => setTracking(e.target.value)} />
      </label>
      <label className="block text-xs font-medium text-muted">Shipping carrier
        <Input className="mt-1" value={company} onChange={(e) => setCompany(e.target.value)} />
      </label>
      <label className="block text-xs font-medium text-muted">Tracking URL (optional)
        <Input className="mt-1" type="url" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />
      </label>
      <label className="flex items-start gap-2 text-[13px] text-fg">
        <SharedCheckbox className="mt-0.5" checked={notify && hasEmail} disabled={!hasEmail} onCheckedChange={selectedValue => setNotify(selectedValue === true)} />
        <span>
          Send shipment details to your customer now
          <span className="block text-xs text-muted">{hasEmail ? `Asks the shop to email ${email}.` : "This order has no email address."}</span>
        </span>
      </label>
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      <DialogFooter>
        <Button type="submit" disabled={busy || chosen.length === 0} data-archway-action="cm.fulfillment.create">
          {busy ? "Fulfilling..." : "Fulfill items"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Shopify's ReturnReason enum, which the engine reads in either case. */
export const RETURN_REASONS = ["COLOR", "DEFECTIVE", "NOT_AS_DESCRIBED", "OTHER", "SIZE_TOO_LARGE", "SIZE_TOO_SMALL", "STYLE", "UNKNOWN", "UNWANTED", "WRONG_ITEM"] as const;

export type ReturnableLine = { id: string; title: string; quantity: number };

export function ReturnPanel({ orderId, orderNumber, lines }: { orderId: string; orderNumber: number; lines: ReturnableLine[] }) {
  return (
    <Dialog id="return" title="Return items">
      {() => <ReturnForm orderId={orderId} orderNumber={orderNumber} lines={lines} />}
    </Dialog>
  );
}

// The key and its hold are named by the order's id: an order number is only unique within its shop (LOOPFIX5 FU3). The route still takes the number.
function ReturnForm({ orderId, orderNumber, lines }: { orderId: string; orderNumber: number; lines: ReturnableLine[] }) {
  const keyPrefix = `ui-return-${orderId}`;
  const { feedback, startOver, busy, run, refuse } = useGovernedAction([{ keyPrefix, subject: "the return" }]);
  const [qty, setQty] = useState<Record<string, number>>({});
  const [reason, setReason] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const reasonOptions = RETURN_REASONS.map((r) => ({ value: r, label: r.toLowerCase().replace(/_/g, " ") }));

  function submit(e: FormEvent) {
    e.preventDefault();
    const returnLineItems = lines.filter((l) => (qty[l.id] ?? 0) > 0).map((l) => ({ lineItemId: l.id, quantity: qty[l.id], returnReason: reason[l.id] ?? "OTHER" }));
    if (returnLineItems.length === 0) return refuse("Choose at least one item to return.");
    const body = { returnLineItems, ...(note.trim() ? { note: note.trim() } : {}) };
    void run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: "the return", noun: "order",
      call: (key) => callAdminApi(`/orders/${orderNumber}/returns`, { method: "POST", body, idempotencyKey: key }),
      ok: `Return requested for order #${orderNumber}.`,
    });
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      {lines.map((l) => (
        <div key={l.id} className="flex items-center justify-between gap-2 text-sm">
          <span className="min-w-0 flex-1 truncate">{l.title}</span>
          <div className="w-40">
            <SimpleSelect
              ariaLabel={`Return reason for ${l.title}`}
              value={reason[l.id] ?? "OTHER"}
              onValueChange={(v) => setReason({ ...reason, [l.id]: v })}
              options={reasonOptions}
            />
          </div>
          <Input
            aria-label={`Return quantity for ${l.title}`}
            type="number"
            min={0}
            max={l.quantity}
            value={qty[l.id] ?? 0}
            onChange={(e) => setQty({ ...qty, [l.id]: Number(e.target.value) })}
            className="w-16"
          />
        </div>
      ))}
      <label className="block text-xs font-medium text-muted">Note
        <Input className="mt-1" value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      <DialogFooter>
        <Button type="submit" disabled={busy} data-archway-action="cm.return.request">
          {busy ? "Requesting..." : "Request return"}
        </Button>
      </DialogFooter>
    </form>
  );
}

const CANCEL_REASONS = [
  { value: "customer", label: "Customer asked to cancel" },
  { value: "fraud", label: "Fraudulent order" },
  { value: "inventory", label: "Items unavailable" },
  { value: "declined", label: "Payment declined" },
  { value: "staff", label: "Staff error" },
  { value: "other", label: "Other" },
] as const;

type Cancellation = { orderId: string; orderNumber: number; hasSubscription: boolean; staffName: string; cancelled: boolean };

export function CancelPanel(props: Cancellation) {
  const title = props.cancelled ? `Order ${props.orderNumber} cancelled` : `Cancel order ${props.orderNumber}?`;
  return (
    <Dialog id="cancel" title={title}>
      {close => <CancelForm close={close} {...props} />}
    </Dialog>
  );
}

export function CancelForm({ close, orderId, orderNumber, hasSubscription, staffName, cancelled }: Cancellation & { close: () => void }) {
  const keyPrefix = `ui-cancel-${orderId}`;
  const { feedback, startOver, busy, run, unsettled } = useGovernedAction([{ keyPrefix, subject: "the cancellation" }]);
  const [reason, setReason] = useState("customer");
  const [restock, setRestock] = useState(true);
  const [cancelSub, setCancelSub] = useState(false);

  // A refresh can see cancellation before the browser gets the answer. Only the held request can be replayed.
  if (cancelled && !unsettled) {
    return (
      <>
        <GovernedFeedback feedback={feedback} onStartOver={startOver} />
        <p>Refund any payment separately. You cannot undo cancellation.</p>
        <DialogFooter><Button type="button" onClick={close}>Close</Button></DialogFooter>
      </>
    );
  }
  const previous = unsettled ? lockedBody<{ reason: string; restock: boolean; cancelSubscription?: boolean }>(keyPrefix) : null;
  const choices = previous ?? { reason, restock, cancelSubscription: hasSubscription ? cancelSub : undefined };
  function submit(e: FormEvent) {
    e.preventDefault();
    const body = { reason: choices.reason, restock: choices.restock, by: staffName, cancelSubscription: choices.cancelSubscription };
    void run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: "the cancellation", noun: "order",
      call: (key) => callAdminApi(`/orders/${orderId}/cancel`, { method: "POST", body, idempotencyKey: key }),
      ok: `Order #${orderNumber} cancelled.${choices.cancelSubscription ? " Check the linked subscription for its current status." : ""}`,
    });
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-sm">Refund any payment separately. You cannot undo cancellation. Cancelling moves no money but can release a payment hold.</p>
      {previous ? (
        <dl className="space-y-2 text-sm">
          <div><dt>Reason</dt><dd>{CANCEL_REASONS.find(r => r.value === previous.reason)?.label ?? previous.reason}</dd></div>
          <div><dt>Restock items</dt><dd>{previous.restock ? "Yes" : "No"}</dd></div>
          {previous.cancelSubscription !== undefined && <div><dt>Also cancel the subscription</dt><dd>{previous.cancelSubscription ? "Yes" : "No"}</dd></div>}
        </dl>
      ) : (
        <>
          {unsettled && <p className="text-sm">The earlier choices are no longer stored. {hasSubscription
            ? "Choose the same reason, restock option and subscription option as before."
            : "Choose the same reason and restock option as before."}</p>}
          <div className="text-xs font-medium text-muted">
            <span className="mb-1 block">Reason</span>
            <SimpleSelect ariaLabel="Cancel reason" value={reason} onValueChange={setReason} options={CANCEL_REASONS} />
          </div>
          <label className="flex items-center gap-2 text-sm"><SharedCheckbox checked={restock} onCheckedChange={selectedValue => setRestock(selectedValue === true)} /> Restock items</label>
          {hasSubscription && (
            <label className="flex items-center gap-2 text-sm"><SharedCheckbox checked={cancelSub} onCheckedChange={selectedValue => setCancelSub(selectedValue === true)} /> Also cancel the subscription</label>
          )}
        </>
      )}
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={busy} onClick={close}>{cancelled ? "Close" : "Keep order"}</Button>
        <Button type="submit" variant="destructive" disabled={busy} data-archway-action="cm.order.cancel">
          {busy ? "Cancelling..." : cancelled ? "Confirm previous cancellation" : "Cancel order"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function ArchiveOrderPanel({ orderId, orderNumber, closed }: { orderId: string; orderNumber: number; closed: boolean }) {
  return (
    <Dialog id="archive" title={`${closed ? "Unarchive" : "Archive"} order ${orderNumber}?`}>
      {close => <ArchiveForm close={close} orderId={orderId} orderNumber={orderNumber} closed={closed} />}
    </Dialog>
  );
}

export function ArchiveForm({ close, orderId, orderNumber, closed }: { close: () => void; orderId: string; orderNumber: number; closed: boolean }) {
  // Archive and Unarchive are two actions with two keys: the dialog turns from one into the other when the page is re-read after a lost answer.
  const keyPrefix = `ui-${closed ? "open" : "close"}-${orderId}`;
  const subject = closed ? "unarchiving the order" : "archiving the order";
  const { feedback, startOver, busy, run } = useGovernedAction([{ keyPrefix, subject }]);
  function submit(e: FormEvent) {
    e.preventDefault();
    const endpoint = closed ? `/orders/${orderId}/open` : `/orders/${orderId}/close`;
    void run({
      keyPrefix, subject, noun: "order",
      call: (key) => callAdminApi(endpoint, { method: "POST", body: {}, idempotencyKey: key }),
      ok: closed ? `Order #${orderNumber} unarchived.` : `Order #${orderNumber} archived.`,
    });
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-xs text-muted">
        {closed
          ? `Move order #${orderNumber} back to the open orders list.`
          : "This moves the order to Archived. You can reopen it from there. This does not cancel the order or refund any payment."}
      </p>
      <GovernedFeedback feedback={feedback} onStartOver={startOver} />
      <DialogFooter>
        <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
        <Button type="submit" disabled={busy} data-archway-action={closed ? "cm.order.open" : "cm.order.close"}>
          {busy ? "Working..." : closed ? "Unarchive order" : "Archive order"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function HoldPanel({ orderId, orderNumber, staffName, reason, captured }: { captured?: string; reason?: string | null | undefined; orderId: string; orderNumber: number; staffName: string }) {
  const [open, setOpen] = useState(false);
  const keyPrefix = `ui-hold-${orderId}`;
  const { feedback, startOver, busy, run } = useGovernedAction([{ keyPrefix, subject: "closing the hold" }]);
  const [note, setNote] = useState("");
  const [decision, setDecision] = useState<"released" | "refunded" | null>(null);
  const cancel = decision === "refunded";
  const resolve = (resolution: "released" | "refunded") => {
    const body = { resolution, by: staffName, note: note.trim() || `Hold ${resolution} via Commerce Admin` };
    void run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: resolution === "refunded" ? "closing the hold" : "releasing the hold", noun: "order",
      call: (key) => callAdminApi(`/orders/${orderId}/hold`, { method: "POST", body, idempotencyKey: key }),
      ok: resolution === "released" ? `Order #${orderNumber} hold released.` : `Order #${orderNumber} cancelled and hold closed.`,
    });
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
      <strong>Order on hold</strong>
      {reason && <span>{reason}</span>}
      <button type="button" className={`ml-auto ${BUTTON_SECONDARY}`} onClick={() => setOpen(true)}>Review hold</button>
      {open && <SidePanel title="Order on hold" recordKey={orderId} onClose={() => { if (!busy && !decision) setOpen(false); }} footer={
        <div className="flex w-full justify-end gap-2">
          <button type="button" className={BUTTON_SECONDARY} disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" disabled={busy} data-archway-action="cm.order.release_hold" onClick={() => setDecision("released")} className={BUTTON_PRIMARY}>Release hold</button>
        </div>
      }>
        <div className="space-y-4 text-sm">
          {reason && <p>{reason}</p>}
          <label className="block">Resolution note
            <Input aria-label="Resolution note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why you are ending the hold" />
          </label>
          <dl className="flex justify-between"><dt>Captured payment</dt><dd>{captured ?? "Not known"}</dd></dl>
          <p>Releasing the hold allows the order confirmation email to go out.</p>
          <p>To cancel, void the authorization or complete any refund first. Closing the hold does not refund a payment.</p>
          <button type="button" disabled={busy} data-archway-action="cm.payment.refund" onClick={() => setDecision("refunded")} className={BUTTON_SECONDARY + " w-full text-danger"}>Cancel order and close hold</button>
          <GovernedFeedback feedback={feedback} onStartOver={startOver} />
        </div>
      </SidePanel>}
      <ConfirmDialog open={decision !== null} onOpenChange={open => { if (!open) setDecision(null); }}
        title={cancel ? `Cancel order #${orderNumber} and close the hold?` : `Release the hold on order #${orderNumber}?`}
        description={cancel ? "This releases stock and discount uses. It does not send a refund." : "The order can proceed and the confirmation email can go to the customer."}
        danger={cancel} confirmLabel={cancel ? "Cancel order and close hold" : "Release hold"}
        onConfirm={() => { if (decision) resolve(decision); setDecision(null); }} />
      {!open && <GovernedFeedback feedback={feedback} onStartOver={startOver} />}
    </div>
  );
}

/** Editable Notes sidebar card on Order detail (PATCH /orders/:id, cm.order.update). */
export function OrderNotesCard({
  orderId,
  initialNote,
  initialVersion,
}: {
  orderId: string;
  initialNote: string | null;
  initialVersion: number;
}) {
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState(initialNote ?? "");
  const [savedNote, setSavedNote] = useState(initialNote ?? "");
  const [version, setVersion] = useRecordVersion(initialVersion);
  const { feedback, busy, run } = useGovernedAction();

  async function save(e: FormEvent) {
    e.preventDefault();
    let returnedVersion: number | undefined;
    const body = { note: note.trim() || null, expectedVersion: version };
    const result = await run({
      keyPrefix: `ui-order-note-${orderId}`, fingerprint: JSON.stringify(body), subject: "the note", noun: "order", durable: false,
      call: async (key) => {
        const res = await callAdminApi<{ version?: number }>(`/orders/${orderId}`, { method: "PATCH", body, idempotencyKey: key });
        if (res.ok && typeof res.data?.version === "number") returnedVersion = res.data.version;
        return res;
      },
      ok: "Order note saved.",
    });
    if (result?.outcome.kind === "done") {
      setSavedNote(note.trim());
      setVersion(returnedVersion ?? version + 1);
      setEditing(false);
    }
  }

  return (
    <div className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-3" data-testid="order-notes-card">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold text-fg">Notes</h2>
        {!editing && (
          <button
            type="button"
            aria-label="Edit order notes"
            onClick={() => setEditing(true)}
            className="inline-flex size-6 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg cursor-pointer"
          >
            <Pencil className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {editing ? (
        <form onSubmit={save} className="space-y-2">
          <Textarea
            aria-label="Order note"
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add a note about this order..."
          />
          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => { setNote(savedNote); setEditing(false); }}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy} data-archway-action="cm.order.update">
              {busy ? "Saving..." : "Save"}
            </Button>
          </div>
        </form>
      ) : savedNote ? (
        <p className="whitespace-pre-wrap text-[13px] text-fg">{savedNote}</p>
      ) : (
        <p className="text-xs text-muted">No notes from customer</p>
      )}
      <div className="empty:hidden mt-2"><GovernedFeedback feedback={feedback} /></div>
    </div>
  );
}

const ADDRESS_FIELDS: { key: keyof AddressForm; label: string; wide?: boolean }[] = [
  { key: "firstName", label: "First name" }, { key: "lastName", label: "Last name" }, { key: "company", label: "Company", wide: true },
  { key: "address1", label: "Address", wide: true }, { key: "address2", label: "Apartment, suite, etc.", wide: true }, { key: "city", label: "City" },
  { key: "provinceCode", label: "Province or state code" }, { key: "zip", label: "Postal code" }, { key: "phone", label: "Phone" }, { key: "countryCode", label: "Country", wide: true },
];

/**
 * The order's shipping address on Order detail and, while the order can still ship something, a form to change it (PATCH /orders/:id shippingAddress,
 * cm.order.update). The tax and shipping the order was charged stay as they were; the form says so before a move to another region is saved.
 */
export function OrderShippingAddress({
  orderId,
  address,
  initialVersion,
  editable,
  draft = false,
  orderLabel,
  fallbackCountry,
}: {
  orderId: string;
  address: MailingAddress | null;
  initialVersion: number;
  editable: boolean;
  draft?: boolean;
  orderLabel: string;
  fallbackCountry: string;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<AddressForm>(() => orderAddressForm(address, fallbackCountry));
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useRecordVersion(initialVersion);
  const { feedback, busy, run } = useGovernedAction();
  const lines = addressLines(address);

  async function save(e: FormEvent) {
    e.preventDefault();
    const built = shippingAddressBody(form);
    if (!built.ok) { setError(built.error); return; }
    setError(null);
    const body = { shippingAddress: built.address, expectedVersion: version };
    let returnedVersion: number | undefined;
    const result = await run({
      keyPrefix: `ui-${draft ? "draft" : "order"}-shipping-address-${orderId}`, fingerprint: JSON.stringify(body), subject: "the shipping address", noun: "order", durable: false,
      call: async (key) => {
        const path = draft ? "/draft-orders" : "/orders";
        const res = await callAdminApi<{ order?: { version?: number }; draftOrder?: { version?: number } }>(
          `${path}/${encodeURIComponent(orderId)}`, { method: "PATCH", body, idempotencyKey: key });
        if (res.ok) returnedVersion = draft ? res.data?.draftOrder?.version : res.data?.order?.version;
        return res;
      },
      ok: "Shipping address saved.",
    });
    if (result?.outcome.kind === "done") {
      setVersion(returnedVersion ?? version + 1);
      setEditing(false);
      router.refresh();
    }
  }

  return (
    // The title and the address stay siblings: the browser tests find the address as the title's following <address>.
    <div data-testid="order-shipping-address" className="relative">
      <p className={draft ? "-mx-4 mb-3 border-b border-line px-4 pb-3 text-sm font-medium" : "mb-2 text-sm font-semibold text-fg"}>{draft ? "Shipping address" : "Ship to"}</p>
      {editable && !editing && (
        <button
          type="button"
          aria-label="Edit shipping address"
          onClick={() => { setForm(orderAddressForm(address, fallbackCountry)); setEditing(true); }}
          className="absolute right-0 top-0 inline-flex underline h-5 text-[13px] items-center justify-center rounded-[var(--radius-sm)] font-medium text-fg hover:bg-hover hover:text-fg cursor-pointer"
        >
          Edit
        </button>
      )}
      {editing && <UiDialog open onOpenChange={open => { if (!open && !busy) { setError(null); setEditing(false); } }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit shipping address</DialogTitle><p className="text-xs text-muted">{orderLabel}</p></DialogHeader>
        <form onSubmit={save} className="mt-3 space-y-3">
          <div className="grid grid-cols-2 gap-1.5">
            {ADDRESS_FIELDS.map((f) => (
              <label key={f.key} className={f.wide ? "col-span-2" : undefined}>
                <span className="text-[13px] font-medium">{f.label}</span>
                {f.key === "countryCode" ? (
                  <SimpleSelect ariaLabel="Country" options={countryOptions(form.countryCode)} value={form.countryCode}
                    onValueChange={countryCode => setForm({ ...form, countryCode })} />
                ) : <Input
                aria-label={f.label}
                placeholder={f.label}
                value={form[f.key]}
                onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                />}
                {error && f.key === (error.includes("country") ? "countryCode" : "address1") && <span role="alert" className="block text-xs text-danger">{error}</span>}
              </label>
            ))}
          </div>
          {draft && <p role="note" className="text-xs text-muted">Saving may change the estimated tax and draft total. Check the total before creating the order.</p>}
          {!draft && leavesRegion(address, form) && (
            <p role="note" className="text-xs text-muted">
              This address is in another region. The tax and shipping this order was charged are not worked out again.
            </p>
          )}
          <GovernedFeedback feedback={feedback} />
          <DialogFooter>
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => { setError(null); setEditing(false); }}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy} data-archway-action={draft ? "cm.draft_order.update" : "cm.order.update"}>
              {busy ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </form>
        </DialogContent>
      </UiDialog>}
      {lines.length ? (
        <address className="text-[13px] not-italic text-fg">
          {draft ? lines.map((line, i) => <span key={i} className="block">{line}</span>) : lines.join(", ")}
        </address>
      ) : (
        <p className="text-xs text-muted">No address provided</p>
      )}
      {!editing && <GovernedFeedback feedback={feedback} />}
    </div>
  );
}

/** Editable Tags sidebar card on Order detail (PATCH /orders/:id, cm.order.update). */
export function OrderTagsCard({
  orderId,
  initialTags,
  initialVersion,
}: {
  orderId: string;
  initialTags: readonly string[];
  initialVersion: number;
}) {
  const [tags, setTags] = useState<string[]>([...initialTags]);
  const [draft, setDraft] = useState("");
  const [version, setVersion] = useRecordVersion(initialVersion);
  const { feedback, busy, run } = useGovernedAction();

  async function persist(next: string[]) {
    let returnedVersion: number | undefined;
    const body = { tags: next, expectedVersion: version };
    const result = await run({
      keyPrefix: `ui-order-tags-${orderId}`, fingerprint: JSON.stringify(body), subject: "the tag change", noun: "order", durable: false,
      call: async (key) => {
        const res = await callAdminApi<{ version?: number }>(`/orders/${orderId}`, { method: "PATCH", body, idempotencyKey: key });
        if (res.ok && typeof res.data?.version === "number") returnedVersion = res.data.version;
        return res;
      },
      ok: "Order tags updated.",
    });
    if (result?.outcome.kind === "done") {
      setTags(next);
      setVersion(returnedVersion ?? version + 1);
    }
  }

  function addDraft(e: FormEvent) {
    e.preventDefault();
    const incoming = draft.split(",").map((t) => t.trim()).filter(Boolean);
    setDraft("");
    if (incoming.length === 0) return;
    const merged = [...tags];
    for (const t of incoming) {
      if (!merged.some((x) => x.toLowerCase() === t.toLowerCase())) merged.push(t);
    }
    void persist(merged);
  }

  return (
    <div className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-4" id="order-tags" tabIndex={-1} data-testid="order-tags-card">
      <h2 className="mb-2 text-sm font-semibold text-fg">Tags</h2>
      <div className="flex flex-wrap items-center gap-2">
      {tags.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {tags.map((t) => (
            <li key={t}>
              <span className="inline-flex items-center gap-1 rounded bg-surface-subtle px-2 py-1 text-xs font-medium text-muted wrap-anywhere">
                <span>{t}</span>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove order tag ${t}`}
                  onClick={() => void persist(tags.filter((x) => x !== t))}
                  className="rounded-full p-0.5 hover:bg-hover cursor-pointer"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <Disclosure className="text-xs [&_summary]:font-medium! [&_summary]:text-fg!" summary="Add tag">
      <form onSubmit={addDraft} className="flex gap-1.5">
        <Input
          aria-label="Add order tag"
          value={draft}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add tags..."
          className="h-7 text-xs"
        />
        <Button type="submit" variant="secondary" size="sm" disabled={busy || !draft.trim()} data-archway-action="cm.order.update">
          Add
        </Button>
      </form></Disclosure>
      </div>
      <div className="empty:hidden mt-2"><GovernedFeedback feedback={feedback} /></div>
    </div>
  );
}

/** Staff can post a comment from the composer footer. */
export function CommentBox({ orderId, orderNumber }: { orderId: string; orderNumber: number }) {
  const [text, setText] = useState("");
  const { feedback, busy, run } = useGovernedAction();
  async function post(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    const body = { message: text.trim() };
    // A comment whose answer was lost is retried under the same key, so it is posted once; the box keeps the text until the engine says it did.
    const result = await run({
      keyPrefix: `ui-comment-${orderId}`, fingerprint: JSON.stringify(body), subject: "the comment", noun: "order", durable: false,
      call: (key) => callAdminApi(`/orders/${orderId}/comments`, { method: "POST", body, idempotencyKey: key }),
      ok: `Comment added to order #${orderNumber}.`,
    });
    if (result?.outcome.kind === "done") setText("");
  }
  return (
    <form onSubmit={post} className="group">
      <label htmlFor="order-comment" className="mb-1 block text-[13px] font-medium">Add a note for the team</label>
      <div className="rounded-[var(--radius-sm)] border border-line-strong bg-[var(--ds-card)] focus-within:ring-2 focus-within:ring-focus">
        <textarea id="order-comment" aria-label="Leave a comment" value={text} onChange={(e) => setText(e.target.value)} rows={text ? 3 : 1} maxLength={5000} className="w-full resize-none rounded-t-[var(--radius-lg)] bg-transparent px-3 py-2 text-[13px] text-fg outline-none" />
        <div className={`${text ? "flex" : "hidden group-focus-within:flex"} justify-end px-3 py-1.5`}>
          <Button type="submit" size="sm" disabled={busy || !text.trim()} data-archway-action="cm.order.comment_add">Post</Button>
        </div>
      </div>
      <p className={`${text ? "" : "hidden group-focus-within:block"} mt-1 text-right text-xs text-muted`}>Only you and other staff can see comments</p>
      <GovernedFeedback feedback={feedback} />
    </form>
  );
}
