// The words the draft order page and the Fulfill dialog use for outcomes a merchant must not misread. Pure, so a table test pins them.

export const alreadyCompleted = (number: number) => `This draft was already completed as order #${number}.`;

/** A draft with nothing to pay (a total of zero) is completed with no payment to take; this tab made the order. */
export const nothingDue = (number: number) => `Order #${number} was created. Nothing is due.`;

const waiting = (number: number) => `Order #${number} was created and is waiting for payment.`;

/** The order exists but Mark as paid did not end in "paid": say what is true, then why. The page shows this only while the re-read order is still pending. */
export function markPaidFailed(number: number, reason: string | null): { headline: string; detail: string } {
  return { headline: waiting(number), detail: `It could not be marked as paid: ${reason ? reason.trim().replace(/[.!?]+$/, "") : "the request did not complete"}.` };
}

/** Mark as paid sent, and no answer came: the outcome is unknown, not failed. */
export const markPaidUnconfirmed = () => "We could not confirm whether it was marked as paid.";

/** The page re-read the order after that lost answer and it is no longer pending: say what the order says now. */
export const markPaidUnconfirmedNow = (number: number, financialStatus: string) =>
  `We could not confirm whether Mark as paid went through, so the page re-read the order. Order #${number} is ${financialStatus.replace(/_/g, " ")}.`;

/** The engine reports no email delivery for a draft's invoice, so the page never claims one: it offers the link to copy. */
export const paymentLinkReady = (number: number) => `${waiting(number)} Copy the payment link below to send it to the customer.`;

export type CompletedSummary = { headline: string; tone: "ok" | "warn" | "neutral"; offerLink: boolean };

/** What a completed draft's card says, from the order's own financial status. */
export function draftCompletedSummary(o: { number: number; financialStatus: string | null; manualPayment: boolean; paymentUrl: string | null }): CompletedSummary {
  if (o.financialStatus === null) return { headline: "This draft became an order.", tone: "neutral", offerLink: false };
  if (o.financialStatus === "paid") return { headline: `Order #${o.number} is paid.`, tone: "ok", offerLink: false };
  if (o.financialStatus === "pending") return { headline: waiting(o.number), tone: "warn", offerLink: Boolean(o.paymentUrl) && !o.manualPayment };
  return { headline: `Order #${o.number} is ${o.financialStatus.replace(/_/g, " ")}.`, tone: "neutral", offerLink: false };
}

const VARIANT_ID = /\bvariant ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

/** The engine names a line by its variant id ("not enough stock for variant 01a2…"); a merchant reads the product's name. Unknown ids say "an item". */
export function namedVariants(message: string, titles: Readonly<Record<string, string>>): string {
  return message.replace(VARIANT_ID, (_m, id: string) => {
    const title = titles[id.toLowerCase()];
    return title ? `"${title}"` : "an item";
  });
}
