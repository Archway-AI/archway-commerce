import { expect, test } from "vitest";
import { alreadyCompleted, draftCompletedSummary, markPaidFailed, markPaidUnconfirmed, markPaidUnconfirmedNow, namedVariants, nothingDue, paymentLinkReady } from "../../src/lib/draft-messages.ts";

test("a draft completed by another tab says so, with the order number", () => {
  expect(alreadyCompleted(1004)).toBe("This draft was already completed as order #1004.");
});

test("a failed Mark as paid says the order exists and waits for payment, and never doubles the full stop", () => {
  const m = markPaidFailed(1004, "The order cannot accept a manual payment in its current state.");
  expect(m.headline).toBe("Order #1004 was created and is waiting for payment.");
  expect(m.detail).toBe("It could not be marked as paid: The order cannot accept a manual payment in its current state.");
  expect(`${m.headline} ${m.detail}`).not.toMatch(/\.\./);
  expect(markPaidFailed(7, null).detail).toBe("It could not be marked as paid: the request did not complete.");
  expect(markPaidFailed(7, "Failed to fetch").detail).toBe("It could not be marked as paid: Failed to fetch.");
});

test("the payment link message never says an email was sent, and offers the link to copy", () => {
  const text = paymentLinkReady(1005);
  expect(text).toBe("Order #1005 was created and is waiting for payment. Copy the payment link below to send it to the customer.");
  expect(text).not.toMatch(/\bsent\b|emailed/i);
});

test("a completed draft reads the order's financial status, not a guess from the missing link", () => {
  expect(draftCompletedSummary({ number: 12, financialStatus: "paid", manualPayment: true, paymentUrl: null })).toEqual({ headline: "Order #12 is paid.", tone: "ok", offerLink: false });
  expect(draftCompletedSummary({ number: 12, financialStatus: "pending", manualPayment: true, paymentUrl: null })).toEqual({ headline: "Order #12 was created and is waiting for payment.", tone: "warn", offerLink: false });
  expect(draftCompletedSummary({ number: 12, financialStatus: "pending", manualPayment: false, paymentUrl: "https://pay.example.test/x" })).toEqual({ headline: "Order #12 was created and is waiting for payment.", tone: "warn", offerLink: true });
  expect(draftCompletedSummary({ number: 12, financialStatus: "paid", manualPayment: false, paymentUrl: "https://pay.example.test/x" })).toEqual({ headline: "Order #12 is paid.", tone: "ok", offerLink: false });
  expect(draftCompletedSummary({ number: 12, financialStatus: "voided", manualPayment: false, paymentUrl: "https://pay.example.test/x" })).toEqual({ headline: "Order #12 is voided.", tone: "neutral", offerLink: false });
  expect(draftCompletedSummary({ number: 12, financialStatus: null, manualPayment: false, paymentUrl: null })).toEqual({ headline: "This draft became an order.", tone: "neutral", offerLink: false });
});

test("a draft with nothing due says its order was created, and never that another tab completed it", () => {
  expect(nothingDue(1006)).toBe("Order #1006 was created. Nothing is due.");
  expect(nothingDue(1006)).not.toMatch(/already|another/i);
});

test("a Mark as paid whose answer was lost says the outcome is unknown, then reads the order", () => {
  expect(markPaidUnconfirmed()).toBe("We could not confirm whether it was marked as paid.");
  expect(markPaidUnconfirmedNow(12, "paid")).toBe("We could not confirm whether Mark as paid went through, so the page re-read the order. Order #12 is paid.");
  expect(markPaidUnconfirmedNow(12, "partially_paid")).toContain("is partially paid.");
  expect(markPaidUnconfirmedNow(12, "paid")).not.toMatch(/\.\./);
});

test("a refusal names the draft line's product, never its variant id", () => {
  const id = "01a2694b-c15a-71d5-94a0-abdbdd41ff57";
  expect(namedVariants(`not enough stock for variant ${id}.`, { [id]: "Scarce tee (Small)" })).toBe('not enough stock for "Scarce tee (Small)".');
  expect(namedVariants(`not enough stock for variant ${id.toUpperCase()}.`, { [id]: "Scarce tee" })).toBe('not enough stock for "Scarce tee".');
  expect(namedVariants(`not enough stock for variant ${id}.`, {})).toBe("not enough stock for an item.");
  expect(namedVariants("The draft changed since you opened it.", {})).toBe("The draft changed since you opened it.");
});
