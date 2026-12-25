import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { testPixelDryRun, type PixelView } from "./store.ts";

function samplePixel(over: Partial<PixelView> = {}): PixelView {
  return {
    id: "0197c0de-0000-7000-8000-000000000001",
    name: "Conversion tracker",
    kind: "custom",
    status: "connected",
    code: 'analytics.subscribe("checkout_completed", (e) => { fetch("https://analytics.example.com/e"); });',
    gtm: null,
    privacy: { permission: "required", analytics: true, marketing: true, preferences: false, saleOfData: false },
    allowedDomains: ["analytics.example.com"],
    cookieNames: [],
    version: 1,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...over,
  };
}

describe("custom pixel dry-run test runner", () => {
  test("passes when syntax, subscription, consent, and allowed domain match", () => {
    const res = testPixelDryRun(samplePixel(), {
      eventName: "checkout_completed",
      domain: "analytics.example.com",
      consent: { analytics: true, marketing: true },
    });
    assert.equal(res.ok, true);
    assert.equal(res.wouldFire, true);
    assert.deepEqual(res.subscribedEvents, ["checkout_completed"]);
    assert.equal(res.syntaxError, null);
  });

  test("blocks when required marketing consent is denied", () => {
    const res = testPixelDryRun(samplePixel(), {
      eventName: "checkout_completed",
      consent: { analytics: true, marketing: false },
    });
    assert.equal(res.ok, false);
    assert.equal(res.wouldFire, false);
    assert.equal(res.checks.find((c) => c.id === "consent")?.status, "fail");
  });

  test("catches JavaScript syntax errors without executing code", () => {
    const res = testPixelDryRun(samplePixel({ code: "analytics.subscribe('checkout_completed', ( => {" }), {
      eventName: "checkout_completed",
    });
    assert.equal(res.ok, false);
    assert.equal(res.wouldFire, false);
    assert.ok(res.syntaxError);
    assert.equal(res.checks.find((c) => c.id === "syntax")?.status, "fail");
  });

  test("flags outbound domain not in allowedDomains", () => {
    const res = testPixelDryRun(samplePixel(), {
      eventName: "checkout_completed",
      domain: "unlisted.example.net",
      consent: { analytics: true, marketing: true },
    });
    assert.equal(res.ok, false);
    assert.equal(res.checks.find((c) => c.id === "domain")?.status, "fail");
  });

  test("validates GTM pixels with GA4 events", () => {
    const res = testPixelDryRun(
      samplePixel({
        kind: "gtm",
        code: null,
        gtm: { containerId: "GTM-ABC1234", serverUrl: null, emitGa4Events: true },
      }),
      { eventName: "checkout_completed", consent: { analytics: true, marketing: true } },
    );
    assert.equal(res.ok, true);
    assert.equal(res.wouldFire, true);
    assert.equal(res.checks.find((c) => c.id === "gtm")?.status, "pass");
  });
});
