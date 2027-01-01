import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RiskCard, riskAssessmentState } from "../../src/app/(admin)/orders/[id]/risk-card.tsx";
import type { OrderRisk } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const baseRisk = (facts: OrderRisk["facts"], riskLevel: OrderRisk["riskLevel"] = "LOW"): OrderRisk => ({
  id: "risk-1",
  riskLevel,
  provider: "archway",
  createdAt: "2026-12-01T12:00:00.000Z",
  facts,
});

describe("Order RiskCard assessment states", () => {
  it("classifies assessed card orders as complete", () => {
    const risk = baseRisk([
      { signal: "radar", sentiment: "POSITIVE", description: "Stripe Radar rated this payment normal risk (score 12 of 99)" },
      { signal: "cvc", sentiment: "POSITIVE", description: "The card's security code (CVC) matched" },
    ]);
    expect(riskAssessmentState(risk)).toBe("complete");
    const html = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-1", risk }));
    expect(html).toContain('data-risk-state="complete"');
    expect(html).toContain("Assessment complete");
    expect(html).toContain("Low risk");
  });

  it("classifies non-card and non-Stripe tender orders as card checks not applicable", () => {
    const cases = [
      "This order was paid with a gift card, so card risk checks do not apply",
      "This order was paid with store credit, so card risk checks do not apply",
      "This order was paid with gift card and store credit, so card risk checks do not apply",
      "No card charge was taken for this free order, so card risk checks do not apply",
      "This payment was processed via PayPal, so Stripe Radar card checks do not apply",
      "This payment was processed via Braintree, so Stripe Radar card checks do not apply",
    ];
    for (const description of cases) {
      const risk = baseRisk([
        { signal: "charge_not_applicable", sentiment: "NEUTRAL", description },
        { signal: "first_order", sentiment: "NEUTRAL", description: "This is the customer's first order" },
      ]);
      expect(riskAssessmentState(risk)).toBe("not_applicable");
      const html = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-2", risk }));
      expect(html).toContain('data-risk-state="not_applicable"');
      expect(html).toContain("Card checks not applicable");
      expect(html).toContain(description);
      expect(html).not.toContain("Stripe has not reported the card payment yet");
    }
  });

  it("classifies pending Stripe card orders as pending provider report", () => {
    const risk = baseRisk([
      {
        signal: "charge",
        sentiment: "NEUTRAL",
        description: "Stripe has not reported the card payment yet, so Radar and the card checks are not part of this assessment",
      },
    ]);
    expect(riskAssessmentState(risk)).toBe("pending_provider");
    const html = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-3", risk }));
    expect(html).toContain('data-risk-state="pending_provider"');
    expect(html).toContain("Pending provider report");
    expect(html).toContain("Stripe has not reported the card payment yet");
  });

  it("renders unchecked state cleanly when risk is null", () => {
    const html = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-4", risk: null }));
    expect(html).toContain('data-risk-state="unchecked"');
    expect(html).toContain("This order has not been checked yet.");
  });
});
