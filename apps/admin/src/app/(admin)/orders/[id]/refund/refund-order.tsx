"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../../components/governed-notice.tsx";
import { ReplacementCardDialog } from "../../../../../components/replacement-card-dialog.tsx";
import { ShownOnce } from "../../../../../components/shown-once.tsx";
import { Card, StatusBadge, type BadgeTone } from "../../../../../components/ui.tsx";
import { useGovernedAction } from "../../../../../components/use-governed-action.ts";
import { formatMoney, inputToMinor, minorToInput } from "../../../../../lib/format.ts";
import { sharedStore, type Held } from "../../../../../lib/held-request.ts";
import { extractReplacementGiftCard, replacementGiftCardId } from "../../../../../lib/shown-once.ts";
import {
  classifyRefundAnswer,
  clearCoordinatedRefundIntent,
  collectReplacementCards,
  createInFlightCoordinatedIntent,
  deriveServerRefundRecovery,
  executeCoordinatedRefund,
  filterOrderRefundApprovals,
  loadCoordinatedRefundIntent,
  lookupOrderRefundStatus,
  prepareCoordinatedIntentForRetry,
  receiptRefundIds,
  reconcileIntentWithServerState,
  saveCoordinatedRefundIntent,
  type CoordinatedRefundOutcome,
  type LegReplacementCardReceipt,
  type OrderApprovalRef,
  type OrderRefundPlanRef,
  type OrderRefundRef,
  type OrderRefundTxRef,
  type PersistedCoordinatedRefundIntent,
  type RefundLegReceipt,
  type RefundSettlementLeg,
  type ServerRefundRecoveryItem,
} from "../../../../../lib/refund-exec.ts";
import {
  applyQuoteResponse,
  buildCoordinatedRefundRequests,
  buildRefundExecutionPlan,
  buildSuggestBody,
  canConfirmRefund,
  combineSuggestedRefunds,
  gatewayLabel,
  isQuoteFresh,
  maxSelectableForCardLine,
  refundBody,
  refundCards,
  restockLock,
  type CardStatus,
  type RefundFormLine,
  type RefundQuoteState,
  type SuggestedRefundQuote,
} from "../../../../../lib/refund-form.ts";
import { ConfirmDialog, Dialog, DialogContent, DialogTitle } from "../../../../../components/ui/dialog.tsx";
import { NativeSelect } from "../../../../../components/ui/native-select.tsx";
import { FramePage } from "../../../../../components/frame-page.tsx";

type Suggested = { suggestedRefund: SuggestedRefundQuote };
type OrderRefundSummary = OrderRefundRef;
type Tender = { gateway: string; input: string; maxMinor: number };
type Delivery = { cards: LegReplacementCardReceipt[]; done: boolean };
type PendingSingleRefund = {
  requestId?: string | null;
  refundId: string | null;
  refundIds: string[];
  legs?: RefundSettlementLeg[];
  providerStatus: string;
  message: string;
};
type ServerSnapshotOverride = {
  orderId: string;
  refunds: readonly OrderRefundSummary[];
  approvals: readonly OrderApprovalRef[];
  refundTransactions: readonly OrderRefundTxRef[];
  refundPlans: readonly OrderRefundPlanRef[];
};

function refundKeyPrefix(orderId: string): string {
  return `ui-refund-${orderId}`;
}

function planLegIds(plan: OrderRefundPlanRef): string[] {
  const out: string[] = [];
  for (const id of [...plan.refundIds, ...(plan.legs?.map((leg) => leg.refundId) ?? [])]) {
    const trimmed = id.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function expandRefundIdsWithPlans(
  source: { requestId?: string | null; refundId?: string | null; refundIds?: readonly string[] },
  refundPlans: readonly OrderRefundPlanRef[] = [],
): string[] {
  const explicitFromSource = (source.refundIds ?? []).map((id) => id.trim()).filter(Boolean);
  const matchTokens = new Set<string>([
    ...(source.requestId?.trim() ? [source.requestId.trim()] : []),
    ...explicitFromSource,
    ...(source.refundId?.trim() ? [source.refundId.trim()] : []),
  ]);
  const matchedPlans = refundPlans.filter((plan) => {
    if (source.requestId && plan.requestId === source.requestId) return true;
    if (matchTokens.has(plan.requestId)) return true;
    return planLegIds(plan).some((id) => matchTokens.has(id));
  });
  const planIds = matchedPlans.flatMap(planLegIds);
  const envelopeOnlyRequestIds = new Set(
    matchedPlans
      .filter((plan) => {
        const ids = planLegIds(plan);
        return ids.length > 0 && !ids.includes(plan.requestId);
      })
      .map((plan) => plan.requestId),
  );
  const filteredSource = explicitFromSource.filter((id) => !envelopeOnlyRequestIds.has(id));
  const explicit = [...new Set([...filteredSource, ...planIds])];
  if (explicit.length > 0) return explicit;
  return source.refundId?.trim() ? [source.refundId.trim()] : [];
}

function heldRefundIds(held: Held | null, refundPlans: readonly OrderRefundPlanRef[] = []): string[] {
  if (!held) return [];
  return expandRefundIdsWithPlans(held, refundPlans);
}

const field = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg";
const button = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-sm font-medium text-fg hover:bg-hover disabled:opacity-50";
const primary = "rounded-[var(--radius-sm)] bg-fg px-4 min-h-8 py-1 text-sm font-medium text-bg disabled:opacity-50";
const CARD_TITLE: Record<CardStatus, string> = { unfulfilled: "Unfulfilled", fulfilled: "Fulfilled" };

const RECEIPT_BADGE: Record<RefundLegReceipt["status"], { label: string; tone: BadgeTone }> = {
  succeeded: { label: "Settled", tone: "success" },
  pending_provider: { label: "Pending at provider", tone: "warning" },
  pending_approval: { label: "Needs approval", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  unknown: { label: "Outcome unknown", tone: "warning" },
  pending: { label: "Not started", tone: "neutral" },
};

function settlementLegTone(status: string): BadgeTone {
  const normalized = status.trim().toLowerCase();
  if (normalized === "succeeded" || normalized === "settled" || normalized === "completed") return "success";
  if (normalized === "failed" || normalized === "canceled" || normalized === "cancelled" || normalized === "declined") return "danger";
  return "warning";
}

function serverRecoveryBadge(item: ServerRefundRecoveryItem): { label: string; tone: BadgeTone } {
  switch (item.kind) {
    case "pending_approval":
      if (item.approvalStatus === "approved") return { label: "Approved · awaiting run", tone: "warning" };
      if (item.approvalStatus === "outcome_unknown") return { label: "Outcome unknown", tone: "warning" };
      return { label: "Needs approval", tone: "warning" };
    case "pending_provider":
      return { label: "Pending at provider", tone: "warning" };
    case "approval_failed":
      return { label: `Approval ${item.approvalStatus}`, tone: "danger" };
    case "settled":
      return { label: "Settled", tone: "success" };
  }
}

function feedbackForCoordinatedOutcome(outcome: CoordinatedRefundOutcome): ActionFeedback | null {
  if (outcome.status === "completed") return null;

  if (outcome.status === "pending_approval") {
    const waitingLeg = outcome.receipts.find((r) => r.status === "pending_approval");
    if (waitingLeg?.requestId) {
      return {
        kind: "pending",
        requestId: waitingLeg.requestId,
        reason: waitingLeg.error ?? "Waiting for approval",
      };
    }
    return {
      kind: "unknown",
      message: "A refund step is waiting for owner approval. Check approval status once decided to continue.",
    };
  }

  if (outcome.status === "pending_provider") {
    const pendingLeg = outcome.receipts.find((r) => r.status === "pending_provider");
    if (pendingLeg?.legId === "return") {
      return {
        kind: "unknown",
        message: "Step 1 (Return) was submitted to the payment provider and is still pending settlement. Step 2 (Cancel) was not started. Recheck provider status once Step 1 settles to continue.",
      };
    }
    return {
      kind: "unknown",
      message: "Step 1 (Return) settled, and Step 2 (Cancel) was submitted to the payment provider and is still pending settlement. Check Payment reconciliation or recheck status once settled.",
    };
  }

  const haltedLeg = outcome.receipts.find(
    (r) => r.status === "failed" || r.status === "unknown" || r.status === "pending_approval",
  );
  if (outcome.status === "partial_failure") {
    if (!haltedLeg && outcome.receipts[0]?.status === "succeeded" && outcome.receipts[1]?.status === "pending") {
      return {
        kind: "unknown",
        message: "Step 1 (Return) settled. Step 2 (Cancel) has not started yet. Continue Step 2 below using its preserved idempotency key.",
      };
    }
    return {
      kind: haltedLeg?.status === "unknown" ? "unknown" : "error",
      message: "Step 1 (Return) settled, but Step 2 (Cancel) did not finish. Review the per-step receipts below before retrying Step 2.",
    };
  }

  if (haltedLeg?.status === "pending_approval" && haltedLeg.requestId) {
    return { kind: "pending", requestId: haltedLeg.requestId, reason: haltedLeg.error ?? "Waiting for approval" };
  }
  if (haltedLeg?.status === "unknown") {
    return { kind: "unknown", message: haltedLeg.error ?? "We could not confirm whether Step 1 went through." };
  }
  return { kind: "error", message: haltedLeg?.error ?? "Step 1 could not be completed." };
}

function MultiReplacementCardDialog({
  cards,
  onDone,
}: {
  cards: readonly LegReplacementCardReceipt[];
  onDone: () => void;
}) {
  const hasCodes = cards.some((item) => "code" in item.card);
  useEffect(() => {
    if (!hasCodes) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [hasCodes]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !hasCodes) onDone(); }}>
      <DialogContent
        showClose={false}
        aria-describedby={undefined}
        data-testid="refund-replacement-card"
        className="max-w-lg space-y-4 p-5 text-left"
        onEscapeKeyDown={(event) => { if (hasCodes) event.preventDefault(); }}
        onInteractOutside={(event) => { if (hasCodes) event.preventDefault(); }}
      >
        <DialogTitle className="text-base">
          Replacement gift cards ({cards.length})
        </DialogTitle>
        <p className="text-xs text-muted">
          Each coordinated refund step below issued its own replacement gift card. Save every code before closing.
        </p>
        <div className="space-y-4">
          {cards.map((item, idx) => (
            <div
              key={`${item.legId}-${idx}`}
              data-testid={`refund-replacement-card-${item.legId}`}
              className="space-y-2 rounded-[var(--radius-md)] border border-line bg-bg p-3"
            >
              <p className="text-xs font-semibold text-fg">{item.label}</p>
              {"code" in item.card ? (
                <ShownOnce
                  label={item.card.code.label}
                  value={item.card.code.value}
                  warning={item.card.code.warning}
                  codeTestId={`replacement-gift-card-code-${item.legId}`}
                  copyLabel="Copy code"
                />
              ) : (
                <div role="status" className="banner banner-warn space-y-2">
                  <p>This refund step funded a replacement gift card. This response contains no code. An owner can reissue the code on the card.</p>
                  <Link
                    className="underline"
                    href={`/gift-cards/${encodeURIComponent(item.card.cardId)}#reissue-code`}
                  >
                    Open replacement gift card
                  </Link>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onDone}
            className="rounded-[var(--radius-sm)] bg-fg px-4 min-h-8 py-1 text-sm font-medium text-bg"
          >
            {hasCodes ? "I have copied all codes" : "Done"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RefundOrder({
  orderId,
  orderNumber,
  orderLegacyId = null,
  currency,
  email,
  refundableMinor,
  lines,
  locations,
  itemsFenced = null,
  cancelled = false,
  existingRefunds = [],
  existingApprovals = [],
  existingRefundTransactions = [],
  existingRefundPlans = [],
}: {
  itemsFenced?: string | null;
  cancelled?: boolean;
  existingRefunds?: readonly OrderRefundSummary[];
  existingApprovals?: readonly OrderApprovalRef[];
  existingRefundTransactions?: readonly OrderRefundTxRef[];
  existingRefundPlans?: readonly OrderRefundPlanRef[];
  orderId: string;
  orderNumber: number;
  orderLegacyId?: string | null;
  currency: string;
  email: string;
  refundableMinor: number;
  lines: RefundFormLine[];
  locations: { id: string; name: string }[];
}) {
  const router = useRouter();
  const cards = useMemo(() => refundCards(lines), [lines]);
  const splitLineIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cards) {
      for (const l of c.lines) counts.set(l.id, (counts.get(l.id) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id));
  }, [cards]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState<Record<CardStatus, boolean>>({ unfulfilled: !cancelled, fulfilled: true });
  const [restockLocationId, setRestockLocationId] = useState("");
  const [refundShipping, setRefundShipping] = useState(false);
  const [shippingInput, setShippingInput] = useState("");
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const [suggested, setSuggested] = useState<SuggestedRefundQuote | null>(null);
  const [legQuotes, setLegQuotes] = useState<SuggestedRefundQuote[]>([]);
  const [tenders, setTenders] = useState<Tender[]>([]);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [quoteRetry, setQuoteRetry] = useState(0);
  const [coordinatedBusy, setCoordinatedBusy] = useState(false);
  const [coordinatedRun, setCoordinatedRun] = useState<PersistedCoordinatedRefundIntent | null>(null);
  const [pendingSingleRefund, setPendingSingleRefund] = useState<PendingSingleRefund | null>(null);
  const [serverSnapshot, setServerSnapshot] = useState<ServerSnapshotOverride | null>(null);
  const [trackedApprovalIds, setTrackedApprovalIds] = useState<string[]>([]);
  const [trackedRefundIds, setTrackedRefundIds] = useState<string[]>([]);
  const [refreshingServer, setRefreshingServer] = useState(false);
  const quoteNonceRef = useRef(0);
  const quoteHadErrorRef = useRef(false);
  const hydratedOrderRef = useRef<string | null>(null);
  const keyPrefix = refundKeyPrefix(orderId);

  const liveRefunds = serverSnapshot?.orderId === orderId ? serverSnapshot.refunds : existingRefunds;
  const liveApprovals = serverSnapshot?.orderId === orderId ? serverSnapshot.approvals : existingApprovals;
  const liveRefundTxs = serverSnapshot?.orderId === orderId ? serverSnapshot.refundTransactions : existingRefundTransactions;
  const liveRefundPlans = serverSnapshot?.orderId === orderId ? serverSnapshot.refundPlans : existingRefundPlans;

  const singleOutcomeShown = (held: Held) => {
    if (held.deadEnd === "provider_pending") return true;
    const ids = heldRefundIds(held, liveRefundPlans);
    if (ids.length > 0) {
      const liveStatus = lookupOrderRefundStatus(liveRefunds, ids);
      if (liveStatus === "settled" || liveStatus === "failed") return true;
    }
    try { return ((JSON.parse(held.fingerprint) as { transactions?: { amountMinor: number }[] }).transactions ?? []).reduce((s, t) => s + t.amountMinor, 0) > refundableMinor; } catch { return false; }
  };
  const { feedback, setFeedback, startOver, busy, run, refuse, unsettled } = useGovernedAction([{ keyPrefix, subject: "the refund", outcomeShown: singleOutcomeShown }]);
  const money = useCallback((minor: string | number) => formatMoney(minor, currency), [currency]);

  useEffect(() => {
    if (hydratedOrderRef.current === orderId) return;
    let live = true;
    queueMicrotask(() => {
      if (!live || hydratedOrderRef.current === orderId) return;
      hydratedOrderRef.current = orderId;
      const heldKey = refundKeyPrefix(orderId);
      const held = sharedStore.get(heldKey);
      const ids = heldRefundIds(held, existingRefundPlans);
      if (held?.locked && (held.deadEnd === "provider_pending" || ids.length > 0)) {
        const liveStatus = ids.length > 0 ? lookupOrderRefundStatus(existingRefunds, ids) : null;
        if (liveStatus === "settled") {
          sharedStore.set(heldKey, null);
          setPendingSingleRefund(null);
          setFeedback({ kind: "ok", message: "The previous pending refund has settled." });
        } else if (liveStatus === "failed") {
          sharedStore.set(heldKey, null);
          setPendingSingleRefund(null);
          setFeedback({
            kind: "error",
            message: "The payment provider reported that the previous pending refund failed. You can start a new refund.",
          });
        } else if (held.deadEnd === "provider_pending") {
          const primaryId = held.refundId ?? ids[0] ?? null;
          setPendingSingleRefund({
            requestId: held.requestId ?? null,
            refundId: primaryId,
            refundIds: ids,
            providerStatus: "pending",
            message: ids.length > 1
              ? `Refunds ${ids.join(", ")} were submitted to the payment provider and are still pending settlement. Review the order's refunds list or start a new refund after confirming their status.`
              : primaryId
                ? `Refund ${primaryId} was submitted to the payment provider and is still pending settlement. Review the order's refunds list or start a new refund after confirming its status.`
                : "A previous refund was submitted to the payment provider and is still pending settlement. Review the order's refunds list or start a new refund after confirming its status.",
          });
        }
      }

      const restored = loadCoordinatedRefundIntent(orderId);
      if (!restored) return;
      const reconciled = reconcileIntentWithServerState(restored, {
        refunds: existingRefunds,
        approvals: existingApprovals,
        refundTransactions: existingRefundTransactions,
        refundPlans: existingRefundPlans,
      });
      if (reconciled.outcome.status === "completed") {
        clearCoordinatedRefundIntent(orderId);
        const restoredCards = collectReplacementCards(reconciled.outcome.receipts);
        if (restoredCards.length > 0) {
          setDelivery({ cards: restoredCards, done: true });
        } else {
          setFeedback({ kind: "ok", message: "All coordinated refund steps have settled." });
        }
        return;
      }
      if (reconciled !== restored) {
        saveCoordinatedRefundIntent(reconciled);
      }
      setCoordinatedRun(reconciled);
    });
    return () => { live = false; };
  }, [orderId, existingRefunds, existingApprovals, existingRefundTransactions, existingRefundPlans, setFeedback]);

  useEffect(() => {
    if (!pendingSingleRefund) return;
    const ids = expandRefundIdsWithPlans(pendingSingleRefund, liveRefundPlans);
    if (ids.length === 0) return;
    const liveStatus = lookupOrderRefundStatus(liveRefunds, ids);
    if (liveStatus !== "settled" && liveStatus !== "failed") return;
    let live = true;
    queueMicrotask(() => {
      if (!live) return;
      sharedStore.set(keyPrefix, null);
      setPendingSingleRefund(null);
      if (liveStatus === "settled") {
        setFeedback({ kind: "ok", message: "The previous pending refund has settled." });
      } else {
        setFeedback({
          kind: "error",
          message: "The payment provider reported that the previous pending refund failed. You can start a new refund.",
        });
      }
    });
    return () => { live = false; };
  }, [liveRefunds, liveRefundPlans, keyPrefix, pendingSingleRefund, setFeedback]);

  const picks = cards.flatMap((c) => {
    const locked = restockLock(c.status, cancelled, c.lines) !== null;
    return c.lines.map((l) => ({
      lineId: l.id,
      productTitle: l.productTitle,
      refundableMax: l.refundableMax,
      restockableMax: l.restockableMax,
      quantity: quantities[l.selectionKey] ?? 0,
      status: c.status,
      restock: restock[c.status] && !locked && l.restockableMax > 0,
    }));
  });
  const picked = picks.filter((p) => p.quantity > 0);
  const shippingMinor = refundShipping && shippingInput.trim() ? inputToMinor(shippingInput, currency) : 0;
  const plan = buildRefundExecutionPlan(picks, restockLocationId, refundShipping ? shippingMinor : null);
  const planError = plan.ok ? null : plan.error;
  const suggestBodies = plan.ok
    ? plan.legs.map((leg) => buildSuggestBody({ items: leg.items, shippingMinor: leg.shippingMinor }))
    : null;
  const key = suggestBodies
    ? JSON.stringify([plan.mode, suggestBodies, restock.unfulfilled, restock.fulfilled, restockLocationId])
    : `conflict:${planError}`;
  const [quote, setQuote] = useState<RefundQuoteState>(() => ({ status: "loading", key, nonce: 0 }));

  useEffect(() => {
    let live = true;
    const nonce = quoteNonceRef.current + 1;
    quoteNonceRef.current = nonce;
    if (!suggestBodies) return () => { live = false; };
    Promise.all(
      suggestBodies.map((body) =>
        callAdminApi<Suggested>(`/orders/${orderId}/refunds/suggest`, {
          method: "POST",
          body,
        }),
      ),
    ).then((results) => {
      if (!live || nonce !== quoteNonceRef.current) return;
      const failed = results.find((res) => !res.ok || !res.data);
      const nextState = applyQuoteResponse(
        { status: "loading", key, nonce },
        {
          activeNonce: quoteNonceRef.current,
          responseNonce: nonce,
          key,
          ok: !failed,
          error: failed?.error,
        },
      );
      setQuote(nextState);
      if (nextState.status === "error") {
        quoteHadErrorRef.current = true;
        setFeedback({ kind: "error", message: nextState.message });
        return;
      }
      const quotes = results.map((res) => res.data!.suggestedRefund);
      const combined = combineSuggestedRefunds(quotes);
      if (quoteHadErrorRef.current) {
        quoteHadErrorRef.current = false;
        setFeedback(null);
      }
      setLegQuotes(quotes);
      setSuggested(combined);
      if (!refundShipping && !shippingInput) setShippingInput(minorToInput(combined.shipping.maximumRefundableMinor, currency));
      setTenders(combined.suggestedTransactions.length
        ? combined.suggestedTransactions.map((t) => ({ gateway: t.gateway, input: minorToInput(t.amountMinor, currency), maxMinor: Number(t.maximumRefundableMinor) }))
        : [{ gateway: "", input: minorToInput(0, currency), maxMinor: refundableMinor }]);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, orderId, currency, quoteRetry]);

  const coordinatedRequestIds = useMemo(
    () => new Set((coordinatedRun?.outcome.receipts ?? []).map((r) => r.requestId).filter((id): id is string => Boolean(id))),
    [coordinatedRun],
  );
  const coveredRefundIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of coordinatedRun?.outcome.receipts ?? []) {
      for (const id of receiptRefundIds(r)) ids.add(id);
    }
    if (pendingSingleRefund) {
      for (const id of expandRefundIdsWithPlans(pendingSingleRefund, liveRefundPlans)) ids.add(id);
    }
    return ids;
  }, [coordinatedRun, pendingSingleRefund, liveRefundPlans]);

  const serverRecoveryItems = useMemo(
    () =>
      deriveServerRefundRecovery({
        orderId,
        orderNumber,
        legacyId: orderLegacyId,
        refunds: liveRefunds,
        approvals: liveApprovals,
        refundTransactions: liveRefundTxs,
        refundPlans: liveRefundPlans,
        trackedApprovalIds: new Set(trackedApprovalIds),
        trackedRefundIds: new Set(trackedRefundIds),
        excludeRequestIds: coordinatedRequestIds,
        excludeRefundIds: coveredRefundIds,
      }),
    [
      orderId,
      orderNumber,
      orderLegacyId,
      liveRefunds,
      liveApprovals,
      liveRefundTxs,
      liveRefundPlans,
      trackedApprovalIds,
      trackedRefundIds,
      coordinatedRequestIds,
      coveredRefundIds,
    ],
  );

  const coordinatedLocked = coordinatedRun !== null;
  const isBusy = busy || coordinatedBusy || refreshingServer;
  const quoteFresh = !planError && isQuoteFresh(quote, key);
  const recalculating = !planError && (quote.status === "loading" || quote.key !== key);
  const quoteFailed = !planError && quote.status === "error" && quote.key === key;
  const amounts = tenders.map((t) => ({ gateway: t.gateway, amountMinor: t.input.trim() ? inputToMinor(t.input, currency) : 0 }));
  const totalMinor = amounts.reduce((s, t) => s + (Number.isSafeInteger(t.amountMinor) ? t.amountMinor : 0), 0);
  const over = tenders.some((t, i) => (amounts[i]?.amountMinor ?? 0) > t.maxMinor);
  const short = quoteFresh && suggested !== null && Number(suggested.amountMinor) > 0 && totalMinor < Number(suggested.amountMinor);
  const itemCount = picked.reduce((s, p) => s + p.quantity, 0);
  const canRefund = !coordinatedLocked && !pendingSingleRefund && canConfirmRefund({
    busy: isBusy,
    totalMinor,
    over,
    unsettled,
    quote,
    currentKey: key,
    splitDispositionError: planError,
  });

  async function fetchLiveOrderSnapshot(): Promise<{
    refunds: OrderRefundSummary[];
    refundTransactions: OrderRefundTxRef[];
    refundPlans: OrderRefundPlanRef[];
  } | null> {
    try {
      const res = await callAdminApi<{
        refunds?: OrderRefundSummary[];
        paymentTransactions?: OrderRefundTxRef[];
        refundPlans?: OrderRefundPlanRef[];
      }>(`/orders/${orderId}`, { method: "GET" });
      if (!res.ok || !res.data || !Array.isArray(res.data.refunds)) return null;
      const refundTransactions = Array.isArray(res.data.paymentTransactions)
        ? res.data.paymentTransactions.filter((tx) => tx.kind === "refund")
        : [];
      const refundPlans = Array.isArray(res.data.refundPlans) ? res.data.refundPlans : [];
      return { refunds: res.data.refunds, refundTransactions, refundPlans };
    } catch {
      return null;
    }
  }

  async function checkLiveRefundIdsStatus(
    refundIds: readonly string[],
    requestId?: string | null,
  ): Promise<{
    status: "settled" | "pending_provider" | "failed" | null;
    refunds?: readonly OrderRefundSummary[];
    refundTransactions?: readonly OrderRefundTxRef[];
    refundPlans?: readonly OrderRefundPlanRef[];
  } | null> {
    const snap = await fetchLiveOrderSnapshot();
    if (!snap) return null;
    const plan = requestId ? snap.refundPlans.find((p) => p.requestId === requestId) : undefined;
    const planIds = plan ? planLegIds(plan) : [];
    const effectiveIds = planIds.length > 0
      ? [...new Set([...refundIds.filter((id) => id !== requestId || planIds.includes(id)), ...planIds])]
      : refundIds;
    return {
      status: lookupOrderRefundStatus(snap.refunds, effectiveIds),
      refunds: snap.refunds,
      refundTransactions: snap.refundTransactions,
      refundPlans: snap.refundPlans,
    };
  }

  async function checkLiveApprovalStatus(requestId: string): Promise<{
    approval: OrderApprovalRef | null;
    refunds?: readonly OrderRefundSummary[];
    refundTransactions?: readonly OrderRefundTxRef[];
    refundPlans?: readonly OrderRefundPlanRef[];
  } | null> {
    try {
      const [approvalRes, orderSnap] = await Promise.all([
        callAdminApi<{ approval?: OrderApprovalRef }>(`/approvals/${encodeURIComponent(requestId)}`, { method: "GET" }),
        fetchLiveOrderSnapshot(),
      ]);
      if (!approvalRes.ok || !approvalRes.data?.approval) return null;
      if (approvalRes.data.approval.status === "executed" && !orderSnap) return null;
      return {
        approval: approvalRes.data.approval,
        refunds: orderSnap?.refunds ?? liveRefunds,
        refundTransactions: orderSnap?.refundTransactions ?? liveRefundTxs,
        refundPlans: orderSnap?.refundPlans ?? liveRefundPlans,
      };
    } catch {
      return null;
    }
  }

  async function refreshServerRecovery() {
    if (refreshingServer) return;
    setRefreshingServer(true);
    try {
      const currentApprovalIds = new Set(trackedApprovalIds);
      const currentRefundIds = new Set(trackedRefundIds);
      for (const item of serverRecoveryItems) {
        if (item.kind === "pending_approval") currentApprovalIds.add(item.requestId);
        if (item.kind === "pending_provider") {
          for (const id of item.refundIds) currentRefundIds.add(id);
          if (item.requestId) currentApprovalIds.add(item.requestId);
        }
      }
      if (pendingSingleRefund) {
        for (const id of expandRefundIdsWithPlans(pendingSingleRefund, liveRefundPlans)) currentRefundIds.add(id);
        if (pendingSingleRefund.requestId) currentApprovalIds.add(pendingSingleRefund.requestId);
      }
      if (coordinatedRun) {
        for (const receipt of coordinatedRun.outcome.receipts) {
          if (receipt.requestId && receipt.approvalStatus !== undefined && receipt.approvalStatus !== null) {
            currentApprovalIds.add(receipt.requestId);
          }
        }
      }
      setTrackedApprovalIds([...currentApprovalIds]);
      setTrackedRefundIds([...currentRefundIds]);

      const [orderSnap, approvalsRes] = await Promise.all([
        fetchLiveOrderSnapshot(),
        callAdminApi<{ approvals?: OrderApprovalRef[] }>(
          `/approvals?status=all&action=cm.payment.refund&orderId=${encodeURIComponent(orderId)}`,
          { method: "GET" },
        ).catch(() => null),
      ]);

      const nextRefunds = orderSnap?.refunds ?? liveRefunds;
      const nextRefundTxs = orderSnap?.refundTransactions ?? liveRefundTxs;
      const nextRefundPlans = orderSnap?.refundPlans ?? liveRefundPlans;
      let nextApprovals: OrderApprovalRef[] =
        approvalsRes?.ok && Array.isArray(approvalsRes.data?.approvals)
          ? filterOrderRefundApprovals(approvalsRes.data.approvals, orderId, orderNumber, orderLegacyId)
          : [...liveApprovals];

      // Fetch any specifically tracked approval IDs missing from the list response.
      const missingApprovalIds = [...currentApprovalIds].filter(
        (id) => !nextApprovals.some((a) => a.id === id),
      );
      if (missingApprovalIds.length > 0) {
        const fetched = await Promise.all(
          missingApprovalIds.map((id) =>
            callAdminApi<{ approval?: OrderApprovalRef }>(`/approvals/${encodeURIComponent(id)}`, { method: "GET" }).catch(() => null),
          ),
        );
        const extras = fetched
          .map((r) => (r?.ok ? r.data?.approval : null))
          .filter((a): a is OrderApprovalRef => Boolean(a));
        if (extras.length > 0) {
          nextApprovals = [...extras, ...nextApprovals];
        }
      }

      setServerSnapshot({
        orderId,
        refunds: nextRefunds,
        approvals: nextApprovals,
        refundTransactions: nextRefundTxs,
        refundPlans: nextRefundPlans,
      });

      if (coordinatedRun) {
        const reconciled = reconcileIntentWithServerState(coordinatedRun, {
          refunds: nextRefunds,
          approvals: nextApprovals,
          refundTransactions: nextRefundTxs,
          refundPlans: nextRefundPlans,
        });
        if (reconciled !== coordinatedRun) {
          if (reconciled.outcome.status === "completed") {
            clearCoordinatedRefundIntent(orderId);
            setCoordinatedRun(null);
            setFeedback({ kind: "ok", message: "All coordinated refund steps have settled." });
          } else {
            saveCoordinatedRefundIntent(reconciled);
            setCoordinatedRun(reconciled);
            setFeedback(feedbackForCoordinatedOutcome(reconciled.outcome));
          }
        }
      }

      router.refresh();
    } finally {
      setRefreshingServer(false);
    }
  }

  async function runCoordinated(existingRun: PersistedCoordinatedRefundIntent | null = null) {
    let baseKey: string;
    let fingerprint: string;
    let requests: PersistedCoordinatedRefundIntent["requests"];
    let priorReceipts: RefundLegReceipt[] | undefined;

    if (existingRun) {
      const prepared = prepareCoordinatedIntentForRetry(existingRun);
      baseKey = prepared.baseKey;
      fingerprint = prepared.fingerprint;
      requests = prepared.requests;
      priorReceipts = prepared.outcome.receipts;
    } else {
      if (!plan.ok || plan.mode !== "coordinated") return;
      fingerprint = JSON.stringify([plan.legs, amounts, reason.trim(), notify]);
      const stored = coordinatedRun ?? loadCoordinatedRefundIntent(orderId);
      const reuse = stored && stored.fingerprint === fingerprint ? prepareCoordinatedIntentForRetry(stored) : null;
      baseKey = reuse?.baseKey ?? `${keyPrefix}-${crypto.randomUUID()}`;
      requests = reuse?.requests ?? buildCoordinatedRefundRequests({
        baseKey,
        plan,
        legQuotes,
        transactions: amounts,
        reason,
        notify,
      });
      priorReceipts = reuse?.outcome.receipts;
    }

    const inFlight = createInFlightCoordinatedIntent({
      orderId,
      baseKey,
      fingerprint,
      requests,
      ...(priorReceipts ? { priorReceipts } : {}),
    });
    saveCoordinatedRefundIntent(inFlight);
    setCoordinatedRun(inFlight);
    setCoordinatedBusy(true);
    setFeedback(null);
    try {
      const outcome = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        ...(priorReceipts ? { priorReceipts } : {}),
        checkRefundIdsStatus: checkLiveRefundIdsStatus,
        checkApprovalStatus: checkLiveApprovalStatus,
        onProgress: (progressOutcome) => {
          const snapshot: PersistedCoordinatedRefundIntent = {
            version: 1,
            orderId,
            baseKey,
            fingerprint,
            requests,
            outcome: progressOutcome,
            savedAt: Date.now(),
          };
          saveCoordinatedRefundIntent(snapshot);
          setCoordinatedRun(snapshot);
        },
        call: (body, idempotencyKey) => callAdminApi(`/orders/${orderId}/refunds`, { method: "POST", body, idempotencyKey }),
      });
      setConfirmingKey(null);
      const cardReceipts = collectReplacementCards(outcome.receipts);
      if (outcome.status === "completed") {
        clearCoordinatedRefundIntent(orderId);
        setCoordinatedRun(null);
        if (cardReceipts.length > 0) return setDelivery({ cards: cardReceipts, done: true });
        leave();
        return;
      }

      const persisted: PersistedCoordinatedRefundIntent = {
        version: 1,
        orderId,
        baseKey,
        fingerprint,
        requests,
        outcome,
        savedAt: Date.now(),
      };
      saveCoordinatedRefundIntent(persisted);
      setCoordinatedRun(persisted);
      setFeedback(feedbackForCoordinatedOutcome(outcome));
      if (
        outcome.status === "pending_provider" ||
        outcome.status === "pending_approval" ||
        outcome.status === "partial_failure" ||
        outcome.receipts.some((r) => r.status === "unknown")
      ) {
        router.refresh();
      }

      if (cardReceipts.length > 0) {
        setDelivery({ cards: cardReceipts, done: false });
      }
    } finally {
      setCoordinatedBusy(false);
    }
  }

  function discardCoordinatedIntent() {
    clearCoordinatedRefundIntent(orderId);
    setCoordinatedRun(null);
    setFeedback(null);
  }

  async function submit() {
    if (!plan.ok || !isQuoteFresh(quote, key)) {
      setConfirmingKey(null);
      return;
    }
    if (plan.mode === "coordinated") {
      await runCoordinated(null);
      return;
    }
    let body;
    try { body = refundBody({ picks, restockLocationId, shippingMinor, reason, notify, transactions: amounts }); } catch (e) {
      setConfirmingKey(null);
      return refuse((e as Error).message);
    }
    setPendingSingleRefund(null);
    const result = await run({
      keyPrefix, fingerprint: JSON.stringify(body), subject: "the refund", noun: "order", ok: null,
      call: (idempotencyKey) => callAdminApi(`/orders/${orderId}/refunds`, { method: "POST", body, idempotencyKey }),
    });
    setConfirmingKey(null);
    if (!result) return;
    const classified = classifyRefundAnswer(result.answer);
    const settled = result.outcome.kind === "done" && classified.kind === "settled";
    if (classified.kind === "pending_approval" && classified.requestId) {
      setTrackedApprovalIds((prev) => (prev.includes(classified.requestId) ? prev : [...prev, classified.requestId]));
      setServerSnapshot({
        orderId,
        refunds: liveRefunds,
        refundTransactions: liveRefundTxs,
        refundPlans: liveRefundPlans,
        approvals: [
          {
            id: classified.requestId,
            action: "cm.payment.refund",
            status: "pending",
            ...(classified.level !== undefined ? { level: classified.level } : {}),
            reason: classified.reason,
            params: {
              idOrNumber: orderId,
              amountMinor: totalMinor,
              ...(body.refundLineItems ? { refundLineItems: body.refundLineItems } : {}),
            },
            createdAt: new Date().toISOString(),
          },
          ...liveApprovals.filter((a) => a.id !== classified.requestId),
        ],
      });
    } else if (classified.kind === "pending_provider") {
      const ids = classified.refundIds?.length
        ? classified.refundIds
        : classified.refundId
          ? [classified.refundId]
          : [];
      const held = sharedStore.get(keyPrefix);
      if (held) {
        sharedStore.set(keyPrefix, {
          ...held,
          deadEnd: "provider_pending",
          ...(classified.refundId ? { refundId: classified.refundId } : {}),
          ...(ids.length > 0 ? { refundIds: ids } : {}),
        });
      }
      setPendingSingleRefund({
        requestId: result.answer?.requestId ?? null,
        refundId: classified.refundId,
        refundIds: ids,
        ...(classified.legs ? { legs: classified.legs } : {}),
        providerStatus: classified.providerStatus,
        message: classified.message,
      });
      setFeedback({ kind: "unknown", message: classified.message });
    } else if (classified.kind === "failed" && result.outcome.kind === "done") {
      setFeedback({ kind: "error", message: classified.message });
    } else if (classified.kind === "uncertain" && classified.why === "malformed") {
      setFeedback({
        kind: "unknown",
        message: "We received an unreadable response for the refund. Reload the order to check whether it went through before trying again.",
      });
    }
    const code = extractReplacementGiftCard(result.answer?.data);
    const cardId = code ? null : replacementGiftCardId(result.answer?.data);
    if (code) return setDelivery({ cards: [{ legId: "single", label: "Refund", card: { code } }], done: settled });
    if (cardId) return setDelivery({ cards: [{ legId: "single", label: "Refund", card: { cardId } }], done: settled });
    if (settled) leave();
  }

  function leave() {
    router.push(`/orders/${orderId}`);
    router.refresh();
  }

  function dismiss() {
    const done = delivery?.done;
    setDelivery(null);
    if (done) return leave();
    router.refresh();
  }

  const tenderSummary = tenders
    .filter((_, i) => (amounts[i]?.amountMinor ?? 0) > 0)
    .map((t) => (t.gateway ? gatewayLabel(t.gateway) : "the original payment"))
    .join(" and ");

  const confirmDescription = plan.ok && plan.mode === "coordinated"
    ? (() => {
        const returnQty = plan.legs[0].items.reduce((sum, item) => sum + item.quantity, 0);
        const cancelQty = plan.legs[1].items.reduce((sum, item) => sum + item.quantity, 0);
        const step1Total = money(legQuotes[0]?.amountMinor ?? "0");
        const step2Total = money(legQuotes[1]?.amountMinor ?? "0");
        return `This refund runs in 2 coordinated steps for order #${orderNumber}: Step 1 returns ${returnQty} fulfilled ${returnQty === 1 ? "unit" : "units"} (${step1Total}), then Step 2 cancels ${cancelQty} unfulfilled ${cancelQty === 1 ? "unit" : "units"} (${step2Total}). Combined refund: ${money(totalMinor)} to ${tenderSummary}.`;
      })()
    : `Refund ${money(totalMinor)} to ${tenderSummary} for order #${orderNumber}.`;

  const firstLeg = coordinatedRun?.outcome.receipts[0];
  const secondLeg = coordinatedRun?.outcome.receipts[1];
  const hasPendingApprovalLeg = Boolean(
    coordinatedRun?.outcome.receipts.some((r) => r.status === "pending_approval"),
  );
  const hasPendingProviderLeg = Boolean(
    coordinatedRun?.outcome.receipts.some((r) => r.status === "pending_provider"),
  );
  const canRetryFirstLeg = Boolean(
    coordinatedRun &&
    firstLeg &&
    (firstLeg.status === "failed" || firstLeg.status === "unknown"),
  );
  const canContinueOrRetrySecondLeg = Boolean(
    coordinatedRun &&
    firstLeg?.status === "succeeded" &&
    secondLeg &&
    (secondLeg.status === "failed" || secondLeg.status === "unknown" || secondLeg.status === "pending"),
  );
  const storedCards = coordinatedRun ? collectReplacementCards(coordinatedRun.outcome.receipts) : [];
  const displayedFeedback = feedback ?? (coordinatedRun ? feedbackForCoordinatedOutcome(coordinatedRun.outcome) : null);
  const pendingSingleIds = useMemo(
    () => (pendingSingleRefund ? expandRefundIdsWithPlans(pendingSingleRefund, liveRefundPlans) : []),
    [pendingSingleRefund, liveRefundPlans],
  );
  const handleStartOver = startOver || pendingSingleRefund
    ? () => {
        sharedStore.set(keyPrefix, null);
        startOver?.();
        setPendingSingleRefund(null);
        setFeedback(null);
      }
    : null;

  return (
    <div>
      <FramePage title="Refund" back={{ label: `Order #${orderNumber}`, href: `/orders/${orderId}` }} />
      <GovernedFeedback feedback={displayedFeedback} onStartOver={handleStartOver} />
      {pendingSingleRefund && (
        <section
          aria-label="Pending provider refund"
          data-testid="refund-pending-provider"
          className="mt-3 space-y-2 rounded-[var(--radius-lg)] border border-line-strong bg-surface p-4 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-fg">Refund pending at provider</h2>
              <StatusBadge label="Pending at provider" tone="warning" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="refresh-pending-single-refund"
                disabled={isBusy}
                className={primary}
                onClick={() => void refreshServerRecovery()}
              >
                {refreshingServer ? "Checking…" : "Refresh status"}
              </button>
              <button
                type="button"
                data-testid="start-over-pending-refund"
                disabled={isBusy}
                className={button}
                onClick={() => handleStartOver?.()}
              >
                Start over / new refund
              </button>
              <Link href="/settings/payments/reconciliation" className={button}>
                Payment reconciliation
              </Link>
              <Link href={`/orders/${orderId}`} className={button}>
                Back to order
              </Link>
            </div>
          </div>
          <p className="text-xs text-muted">{pendingSingleRefund.message}</p>
          {pendingSingleIds.length > 0 ? (
            <p className="text-xs text-muted">
              {pendingSingleIds.length > 1 ? "Refund IDs: " : "Refund ID: "}
              <code className="font-mono text-fg">{pendingSingleIds.join(", ")}</code>
            </p>
          ) : pendingSingleRefund.refundId ? (
            <p className="text-xs text-muted">
              Refund ID: <code className="font-mono text-fg">{pendingSingleRefund.refundId}</code>
            </p>
          ) : null}
          {pendingSingleRefund.legs && pendingSingleRefund.legs.length > 1 && (
            <ul className="space-y-1 rounded-[var(--radius-md)] border border-line bg-bg p-2.5 text-xs">
              {pendingSingleRefund.legs.map((leg) => (
                <li key={leg.refundId} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-fg">
                    {gatewayLabel(leg.provider)} · <code className="font-mono">{leg.refundId}</code>
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="tabular-nums text-fg">{money(leg.amountMinor)}</span>
                    <StatusBadge label={leg.status} tone={settlementLegTone(leg.status)} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {serverRecoveryItems.length > 0 && (
        <section
          aria-label="Open server refund activity"
          data-testid="server-refund-recovery"
          className="mt-3 space-y-3 rounded-[var(--radius-lg)] border border-line-strong bg-surface p-4 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-fg">Open refund activity on server</h2>
              <p className="text-xs text-muted">
                Loaded directly from order refunds and approval requests so recovery works across browsers and sessions.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="refresh-server-recovery"
                disabled={isBusy}
                className={primary}
                onClick={() => void refreshServerRecovery()}
              >
                {refreshingServer ? "Refreshing…" : "Refresh status"}
              </button>
              {serverRecoveryItems.some((item) => item.kind === "pending_provider") && (
                <Link href="/settings/payments/reconciliation" className={button}>
                  Payment reconciliation
                </Link>
              )}
              <Link href={`/orders/${orderId}`} className={button}>
                Back to order
              </Link>
            </div>
          </div>
          <ol className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
            {serverRecoveryItems.map((item, idx) => {
              const badge = serverRecoveryBadge(item);
              const itemKey =
                item.kind === "pending_approval" || item.kind === "approval_failed"
                  ? `${item.kind}-${item.requestId}`
                  : item.kind === "pending_provider"
                    ? `${item.kind}-${item.refundId}`
                    : `${item.kind}-${item.requestId ?? item.refundIds.join(",")}-${idx}`;
              return (
                <li
                  key={itemKey}
                  data-testid={`server-recovery-item-${item.kind}`}
                  className="space-y-1.5 px-3 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-fg">{item.label}</span>
                    <div className="flex items-center gap-2">
                      {item.amountMinor !== null && (
                        <span className="tabular-nums font-medium text-fg">{money(item.amountMinor)}</span>
                      )}
                      <StatusBadge label={badge.label} tone={badge.tone} />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
                    {"requestId" in item && item.requestId && (
                      <>
                        <span>Request: <code className="font-mono text-fg">{item.requestId}</code></span>
                        <Link
                          href={`/approvals/${encodeURIComponent(item.requestId)}`}
                          className="font-medium text-fg underline underline-offset-4"
                        >
                          View approval request
                        </Link>
                      </>
                    )}
                    {item.kind === "pending_provider" && (
                      <span>
                        {item.refundIds.length > 1 ? "Refund IDs: " : "Refund ID: "}
                        <code className="font-mono text-fg">{item.refundIds.join(", ")}</code>
                      </span>
                    )}
                    {item.kind === "settled" && item.refundIds.length > 0 && (
                      <span>
                        Refund IDs: <code className="font-mono text-fg">{item.refundIds.join(", ")}</code>
                      </span>
                    )}
                  </div>
                  {item.kind === "pending_approval" && (
                    <p className="text-warning">{item.reason}</p>
                  )}
                  {item.kind === "pending_provider" && (
                    <>
                      <p className="text-warning">{item.message}</p>
                      {item.legs.length > 1 && (
                        <ul className="space-y-1 rounded-[var(--radius-sm)] border border-line bg-bg p-2">
                          {item.legs.map((leg) => (
                            <li key={leg.refundId} className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-fg">
                                {gatewayLabel(leg.provider)} · <code className="font-mono">{leg.refundId}</code>
                              </span>
                              <span className="flex items-center gap-2">
                                <span className="tabular-nums text-fg">{money(leg.amountMinor)}</span>
                                <StatusBadge label={leg.status} tone={settlementLegTone(leg.status)} />
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                  {item.kind === "approval_failed" && (
                    <p className="text-danger">{item.message}</p>
                  )}
                  {item.kind === "settled" && (
                    <p className="text-success">{item.message}</p>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {coordinatedRun && (
        <section
          aria-label="Coordinated refund receipts"
          data-testid="refund-leg-receipts"
          className="mt-3 space-y-3 rounded-[var(--radius-lg)] border border-line-strong bg-surface p-4 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-fg">Coordinated refund progress</h2>
              <p className="text-xs text-muted">
                Each leg uses its own deterministic idempotency key so completed steps are never re-submitted.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {hasPendingApprovalLeg && (
                <button
                  type="button"
                  data-testid="check-pending-approval"
                  disabled={isBusy}
                  className={primary}
                  onClick={() => void runCoordinated(coordinatedRun)}
                >
                  {isBusy ? "Checking…" : "Check approval status & continue"}
                </button>
              )}
              {hasPendingProviderLeg && (
                <button
                  type="button"
                  data-testid="check-pending-refund"
                  disabled={isBusy}
                  className={primary}
                  onClick={() => void runCoordinated(coordinatedRun)}
                >
                  {isBusy ? "Checking…" : "Check provider status & continue"}
                </button>
              )}
              {canRetryFirstLeg && (
                <button
                  type="button"
                  data-testid="retry-first-leg"
                  disabled={isBusy}
                  className={primary}
                  onClick={() => void runCoordinated(coordinatedRun)}
                >
                  {isBusy ? "Retrying…" : "Retry Step 1 (Return)"}
                </button>
              )}
              {canContinueOrRetrySecondLeg && (
                <button
                  type="button"
                  data-testid="retry-second-leg"
                  disabled={isBusy}
                  className={primary}
                  onClick={() => void runCoordinated(coordinatedRun)}
                >
                  {isBusy
                    ? "Submitting…"
                    : secondLeg?.status === "pending"
                      ? "Continue to Step 2 (Cancel)"
                      : "Retry Step 2 (Cancel)"}
                </button>
              )}
              {storedCards.length > 0 && (
                <button
                  type="button"
                  data-testid="view-replacement-cards"
                  className={button}
                  onClick={() => setDelivery({ cards: storedCards, done: false })}
                >
                  {storedCards.length === 1 ? "View replacement card" : `View ${storedCards.length} replacement cards`}
                </button>
              )}
              {hasPendingProviderLeg && (
                <Link href="/settings/payments/reconciliation" className={button}>
                  Payment reconciliation
                </Link>
              )}
              <button
                type="button"
                data-testid="discard-coordinated-intent"
                disabled={isBusy}
                className={button}
                onClick={discardCoordinatedIntent}
              >
                Discard &amp; start over
              </button>
              <Link href={`/orders/${orderId}`} className={button}>
                Back to order
              </Link>
            </div>
          </div>
          <ol className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
            {coordinatedRun.outcome.receipts.map((receipt) => {
              const badge = RECEIPT_BADGE[receipt.status];
              const allIds = receiptRefundIds(receipt);
              return (
                <li key={receipt.legId} data-testid={`refund-leg-receipt-${receipt.legId}`} className="space-y-1 px-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-fg">{receipt.label}</span>
                    <div className="flex items-center gap-2">
                      <span className="tabular-nums font-medium text-fg">{money(receipt.amountMinor)}</span>
                      <StatusBadge label={badge.label} tone={badge.tone} />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted">
                    <span>Key: <code className="font-mono text-fg">{receipt.idempotencyKey}</code></span>
                    {allIds.length > 1 ? (
                      <span>Refund IDs: <code className="font-mono text-fg">{allIds.join(", ")}</code></span>
                    ) : receipt.refundId ? (
                      <span>Refund ID: <code className="font-mono text-fg">{receipt.refundId}</code></span>
                    ) : null}
                    {receipt.requestId && (
                      <>
                        <span>Request: <code className="font-mono text-fg">{receipt.requestId}</code></span>
                        {receipt.status === "pending_approval" && (
                          <Link
                            href={`/approvals/${encodeURIComponent(receipt.requestId)}`}
                            className="font-medium text-fg underline underline-offset-4"
                          >
                            View approval request
                          </Link>
                        )}
                      </>
                    )}
                    {receipt.replacementCard?.code && <span>Replacement gift card issued</span>}
                    {!receipt.replacementCard?.code && receipt.replacementCard?.cardId && (
                      <Link
                        className="underline text-fg"
                        href={`/gift-cards/${encodeURIComponent(receipt.replacementCard.cardId)}#reissue-code`}
                      >
                        Replacement gift card
                      </Link>
                    )}
                  </div>
                  {receipt.settlementLegs && receipt.settlementLegs.length > 1 && (
                    <ul className="mt-1 space-y-1 rounded-[var(--radius-sm)] border border-line bg-bg p-2">
                      {receipt.settlementLegs.map((leg) => (
                        <li key={leg.refundId} className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-fg">
                            {gatewayLabel(leg.provider)} · <code className="font-mono">{leg.refundId}</code>
                          </span>
                          <span className="flex items-center gap-2">
                            <span className="tabular-nums text-fg">{money(leg.amountMinor)}</span>
                            <StatusBadge label={leg.status} tone={settlementLegTone(leg.status)} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {receipt.error && (
                    <p className={receipt.status === "failed" ? "text-danger" : "text-warning"}>
                      {receipt.error}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {itemsFenced && <p role="status" data-testid="items-fenced" className="mt-2 rounded-[var(--radius-md)] border border-line bg-surface p-3 text-sm text-fg">{itemsFenced}</p>}
      <div className="mt-4 grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {cards.map((card) => {
            const cardLock = restockLock(card.status, cancelled, card.lines);
            return (
              <Card key={card.status} title={CARD_TITLE[card.status]}>
                <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-line text-xs text-muted">
                        <th className="min-w-40 pb-2 pr-4">Product</th><th className="pb-2 pr-4 text-right">Price</th><th className="pb-2 pr-4 text-right">Quantity</th><th className="pb-2 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {card.lines.map((l) => {
                        const q = quantities[l.selectionKey] ?? 0;
                        const restockLine = restock[card.status] && !cardLock && l.restockableMax > 0;
                        const effectiveMax = maxSelectableForCardLine(l, card.status, quantities, restockLine);
                        const label = splitLineIds.has(l.id)
                          ? `Quantity of ${l.productTitle} to refund (${card.status})`
                          : `Quantity of ${l.productTitle} to refund`;
                        return (
                          <tr key={l.selectionKey}>
                            <td className="py-2.5 pr-4">
                              <p className="font-medium text-fg">{l.productTitle}</p>
                              {l.variantTitle && l.variantTitle !== "Default Title" && <p className="text-[13px] text-muted">{l.variantTitle}</p>}
                              {l.sku && <p className="font-mono text-[13px] text-muted">{l.sku}</p>}
                              {splitLineIds.has(l.id) && (
                                <p className="text-xs text-muted">
                                  {card.status === "fulfilled" ? "Shipped units (RETURN)" : "Unshipped units (CANCEL)"}
                                </p>
                              )}
                            </td>
                            <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">{money(l.unitPriceMinor)}</td>
                            <td className="py-2.5 pr-4 text-right whitespace-nowrap">
                              <input
                                type="number" min={0} max={effectiveMax} value={q} disabled={coordinatedLocked} aria-label={label} className={`${field} w-16 text-right disabled:opacity-50`}
                                onChange={(e) => {
                                  const n = Math.trunc(Number(e.target.value));
                                  const clamped = Number.isFinite(n) ? Math.min(effectiveMax, Math.max(0, n)) : 0;
                                  setQuantities({ ...quantities, [l.selectionKey]: clamped });
                                }}
                              />
                              <span className="ml-1 text-[13px] text-muted">/ {effectiveMax}</span>
                            </td>
                            <td className="whitespace-nowrap py-2.5 text-right tabular-nums">{money(Number(l.unitPriceMinor) * q)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <label className="mt-3 flex items-center gap-2 text-sm text-fg">
                  <input
                    type="checkbox" checked={restock[card.status] && !cardLock} disabled={cardLock !== null || coordinatedLocked}
                    aria-describedby={cardLock ? `restock-locked-${card.status}` : undefined}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setRestock((prev) => ({ ...prev, [card.status]: checked }));
                      if (checked) {
                        setQuantities((prev) => {
                          let changed = false;
                          const next = { ...prev };
                          for (const line of card.lines) {
                            if (line.restockableMax <= 0) continue;
                            const current = next[line.selectionKey] ?? 0;
                            const capped = Math.min(current, maxSelectableForCardLine(line, card.status, prev, true));
                            if (capped !== current) {
                              next[line.selectionKey] = capped;
                              changed = true;
                            }
                          }
                          return changed ? next : prev;
                        });
                      }
                    }}
                  />
                  Restock items
                </label>
                {cardLock && <p id={`restock-locked-${card.status}`} className="mt-1 text-xs text-muted">{cardLock}</p>}
                {card.status === "fulfilled" && restock.fulfilled && !cardLock && locations.length > 0 && (
                  <label className="mt-2 block text-xs text-muted">Restock location
                    <NativeSelect className={`${field} mt-1 block`} value={restockLocationId} disabled={coordinatedLocked} onChange={(e) => setRestockLocationId(e.target.value)}>
                      <option value="">Default location</option>
                      {locations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </NativeSelect>
                  </label>
                )}
              </Card>
            );
          })}

          <Card title="Refund shipping">
            <label className="flex items-center gap-2 text-sm text-fg">
              <input type="checkbox" checked={refundShipping} disabled={coordinatedLocked} onChange={(e) => setRefundShipping(e.target.checked)} />
              Shipping · {money(suggested?.shipping.maximumRefundableMinor ?? "0")} left to refund
            </label>
            {refundShipping && (
              <label className="mt-2 block text-xs text-muted">Amount
                <input inputMode="decimal" disabled={coordinatedLocked} className={`${field} mt-1 block w-32`} value={shippingInput} onChange={(e) => setShippingInput(e.target.value)} />
              </label>
            )}
          </Card>

          <Card title="Reason for refund">
            <input aria-label="Reason for refund" disabled={coordinatedLocked} className={`${field} w-full`} value={reason} onChange={(e) => setReason(e.target.value)} />
            <p className="mt-1 text-[13px] text-muted">Only you and other staff can see this reason.</p>
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="Summary">
            <div className="space-y-3 text-sm">
              {itemCount === 0 && shippingMinor === 0 ? <p className="text-muted">No items selected.</p> : (
                <dl className="space-y-1.5">
                  <div className="flex justify-between"><dt className="text-muted">Items subtotal ({itemCount} {itemCount === 1 ? "item" : "items"})</dt><dd className="tabular-nums">{money(suggested?.subtotalMinor ?? "0")}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted">Tax</dt><dd className="tabular-nums">{money(suggested?.totalTaxMinor ?? "0")}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted">Shipping</dt><dd className="tabular-nums">{money(suggested?.shipping.amountMinor ?? "0")}</dd></div>
                  <div className="flex justify-between border-t border-line pt-2 font-medium text-fg"><dt>Refund total</dt><dd className="tabular-nums">{money(suggested?.amountMinor ?? "0")}</dd></div>
                </dl>
              )}
              {plan.ok && plan.mode === "coordinated" && (
                <div
                  role="status"
                  data-testid="refund-coordinated-plan"
                  className="space-y-1.5 rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2.5 text-xs"
                >
                  <p className="font-semibold text-fg">Coordinated 2-step refund</p>
                  <p className="text-muted">
                    Fulfilled returns and unfulfilled cancellations submit in order with separate idempotency keys. Step 2 runs only after Step 1 settles.
                  </p>
                  <ol className="space-y-1 pt-1">
                    {plan.legs.map((leg, idx) => {
                      const qty = leg.items.reduce((sum, item) => sum + item.quantity, 0);
                      const legQuote = legQuotes[idx];
                      return (
                        <li key={leg.id} className="flex items-center justify-between gap-2 text-fg">
                          <span>{leg.label} ({qty})</span>
                          <span className="tabular-nums font-medium">
                            {quoteFresh && legQuote ? money(legQuote.amountMinor) : "—"}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              )}
              <label className="block text-xs text-muted">Refund method
                <NativeSelect className={`${field} mt-1 block w-full`} value="original" disabled aria-describedby="refund-method-note">
                  <option value="original">Original payment</option>
                </NativeSelect>
              </label>
              <p id="refund-method-note" className="text-xs text-muted">Store credit is not offered: refunds go back to the payments the order was paid with.</p>
              <div className="space-y-2">
                <p className="text-xs font-medium text-fg">Refund amount</p>
                {tenders.map((t, i) => (
                  <label key={`${t.gateway}-${i}`} className="block text-xs text-muted">{t.gateway ? gatewayLabel(t.gateway) : "Refund amount"}
                    <input
                      inputMode="decimal" disabled={coordinatedLocked} className={`${field} mt-1 block w-full`} value={t.input}
                      onChange={(e) => setTenders(tenders.map((x, j) => (j === i ? { ...x, input: e.target.value } : x)))}
                    />
                    <span className="mt-0.5 block">{money(t.maxMinor)} available for refund</span>
                  </label>
                ))}
              </div>
              {planError && (
                <div role="alert" data-testid="refund-split-disposition-error" className="rounded-[var(--radius-md)] border border-danger/40 bg-danger/5 px-2.5 py-2 text-xs text-danger">
                  {planError}
                </div>
              )}
              {recalculating && (
                <p role="status" data-testid="refund-recalculating" className="rounded-[var(--radius-md)] border border-line bg-bg px-2.5 py-1.5 text-[13px] text-muted">
                  Recalculating refund quote for the current selection…
                </p>
              )}
              {quoteFailed && (
                <div role="alert" data-testid="refund-quote-error" className="space-y-1.5 rounded-[var(--radius-md)] border border-danger/40 bg-danger/5 px-2.5 py-2 text-xs text-danger">
                  <p>Refund quote could not be calculated. Confirmation is blocked until the quote updates.</p>
                  <button
                    type="button"
                    className={button}
                    onClick={() => {
                      setQuote({ status: "loading", key, nonce: quoteNonceRef.current + 1 });
                      setQuoteRetry((n) => n + 1);
                    }}
                  >
                    Retry quote
                  </button>
                </div>
              )}
              {short && <p role="status" className="text-xs text-warning">You are refunding less than the full value of the selected items.</p>}
              {over && <p role="alert" className="text-xs text-danger">An amount is more than is available for refund.</p>}
              <label className="flex items-center gap-2 text-xs text-fg"><input type="checkbox" checked={notify} disabled={coordinatedLocked} onChange={(e) => setNotify(e.target.checked)} /> Send a notification to {email}</label>
              <button
                type="button"
                className={`${primary} w-full`}
                disabled={!canRefund}
                data-archway-action="cm.payment.refund"
                onClick={() => setConfirmingKey(key)}
              >
                {recalculating ? "Recalculating…" : `Refund ${money(totalMinor)}`}
              </button>
            </div>
          </Card>
        </div>
      </div>

      <ConfirmDialog
        open={confirmingKey === key && quoteFresh}
        onOpenChange={(open) => setConfirmingKey(open ? key : null)}
        title={plan.ok && plan.mode === "coordinated" ? "Confirm 2-step refund" : "Confirm refund"}
        description={confirmDescription}
        confirmLabel={`Refund ${money(totalMinor)}`}
        busy={isBusy}
        onConfirm={submit}
      />

      {delivery && delivery.cards.length === 1 && (
        <ReplacementCardDialog card={delivery.cards[0]!.card} onDone={dismiss} />
      )}
      {delivery && delivery.cards.length > 1 && (
        <MultiReplacementCardDialog cards={delivery.cards} onDone={dismiss} />
      )}
    </div>
  );
}
