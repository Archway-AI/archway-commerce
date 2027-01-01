import { classify, refusalText, unknownText, type Answer } from "./action-outcome.ts";
import type { CoordinatedRefundLegRequest, RefundBody } from "./refund-form.ts";
import { extractReplacementGiftCard, replacementGiftCardId, type OnceValue } from "./shown-once.ts";

export type RefundLegReceipt = {
  legId: "return" | "cancel";
  label: string;
  idempotencyKey: string;
  status: "pending" | "succeeded" | "pending_approval" | "failed" | "unknown";
  refundId: string | null;
  requestId: string | null;
  amountMinor: number;
  error: string | null;
  replacementCard: { code?: OnceValue; cardId?: string } | null;
};

export type CoordinatedRefundOutcome = {
  status: "completed" | "stopped_at_first_leg" | "partial_failure";
  baseKey: string;
  receipts: RefundLegReceipt[];
};

function extractRefundId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { id?: unknown; refund?: { id?: unknown } | null };
  if (typeof record.refund?.id === "string" && record.refund.id) return record.refund.id;
  if (typeof record.id === "string" && record.id) return record.id;
  return null;
}

function extractCardReceipt(data: unknown): { code?: OnceValue; cardId?: string } | null {
  const code = extractReplacementGiftCard(data);
  if (code) return { code };
  const cardId = replacementGiftCardId(data);
  if (cardId) return { cardId };
  return null;
}

export async function executeCoordinatedRefund(args: {
  baseKey: string;
  legs: readonly CoordinatedRefundLegRequest[];
  priorReceipts?: readonly RefundLegReceipt[];
  call: (body: RefundBody, idempotencyKey: string) => Promise<Answer>;
}): Promise<CoordinatedRefundOutcome> {
  const receipts: RefundLegReceipt[] = args.legs.map((leg) => {
    const existing = args.priorReceipts?.find(
      (r) => r.legId === leg.legId && r.idempotencyKey === leg.idempotencyKey && r.status === "succeeded",
    );
    if (existing) return existing;
    return {
      legId: leg.legId,
      label: leg.label,
      idempotencyKey: leg.idempotencyKey,
      status: "pending",
      refundId: null,
      requestId: null,
      amountMinor: leg.amountMinor,
      error: null,
      replacementCard: null,
    };
  });

  for (let i = 0; i < args.legs.length; i += 1) {
    const leg = args.legs[i]!;
    if (receipts[i]!.status === "succeeded") continue;

    let answer: Answer | null = null;
    try {
      answer = await args.call(leg.body, leg.idempotencyKey);
    } catch {
      answer = null;
    }

    const outcome = classify(answer);
    const replacementCard = extractCardReceipt(answer?.data);
    if (outcome.kind === "done") {
      receipts[i] = {
        ...receipts[i]!,
        status: "succeeded",
        refundId: extractRefundId(answer?.data),
        requestId: answer?.requestId ?? null,
        error: null,
        replacementCard,
      };
      continue;
    }

    if (outcome.kind === "pending") {
      receipts[i] = {
        ...receipts[i]!,
        status: "pending_approval",
        requestId: outcome.pending.requestId,
        error: outcome.pending.reason,
        replacementCard,
      };
    } else if (outcome.kind === "refused" || outcome.kind === "stale") {
      receipts[i] = {
        ...receipts[i]!,
        status: "failed",
        requestId: answer?.requestId ?? null,
        error: outcome.kind === "stale" ? "This order changed since you opened it." : refusalText(answer!),
        replacementCard,
      };
    } else {
      receipts[i] = {
        ...receipts[i]!,
        status: "unknown",
        requestId: answer?.requestId ?? null,
        error: unknownText(leg.label.toLowerCase(), outcome.why, outcome.detail),
        replacementCard,
      };
    }

    const anyPriorSucceeded = receipts.slice(0, i).some((r) => r.status === "succeeded");
    return {
      status: anyPriorSucceeded ? "partial_failure" : "stopped_at_first_leg",
      baseKey: args.baseKey,
      receipts,
    };
  }

  return { status: "completed", baseKey: args.baseKey, receipts };
}
