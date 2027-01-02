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

  it("makes Assessment pending the dominant badge and suppresses Low risk while provider data is pending", () => {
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
    expect(html).toContain('data-testid="risk-pending-primary"');
    expect(html).toContain("Assessment pending");
    expect(html).toContain("Pending provider report");
    expect(html).toContain("Final risk level is withheld until payment provider checks arrive.");
    expect(html).not.toContain("Low risk");
    expect(html).toContain("Stripe has not reported the card payment yet");
  });

  it("honors explicit assessmentState='pending' even without a charge fact and qualifies elevated preliminary risk", () => {
    const pendingLow: OrderRisk = {
      ...baseRisk([{ signal: "first_order", sentiment: "NEUTRAL", description: "This is the customer's first order" }], "LOW"),
      assessmentState: "pending",
    };
    expect(riskAssessmentState(pendingLow)).toBe("pending_provider");
    const lowHtml = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-5", risk: pendingLow }));
    expect(lowHtml).toContain("Assessment pending");
    expect(lowHtml).not.toContain("Low risk");

    const pendingHigh: OrderRisk = {
      ...baseRisk([
        { signal: "charge", sentiment: "NEUTRAL", description: "Stripe has not reported the card payment yet" },
        { signal: "email_velocity", sentiment: "NEGATIVE", description: "4 orders from this email in 24 hours" },
      ], "HIGH"),
      assessmentState: "pending",
    };
    const highHtml = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-6", risk: pendingHigh }));
    expect(highHtml).toContain("Assessment pending");
    expect(highHtml).toContain("Preliminary: High risk");
    expect(highHtml).not.toContain(">High risk<");
    expect(highHtml).toContain("early risk signals already warrant review");
  });

  it("renders unchecked state cleanly when risk is null", () => {
    const html = renderToStaticMarkup(createElement(RiskCard, { orderId: "ord-4", risk: null }));
    expect(html).toContain('data-risk-state="unchecked"');
    expect(html).toContain("This order has not been checked yet.");
  });
});
