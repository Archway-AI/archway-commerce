import { afterEach, describe, expect, it, vi } from "vitest";
import { saveSettings } from "../../../../../components/settings-kit.tsx";
import {
  CHANNEL_ID, SECRET_NAMES, formFrom, insecureOrigin, providerSettingsPatch, providersViewFrom, publicOrigin, secretStatus, secretSubmission, trackingOptions, validateProviderForm, webhookEndpoint,
  type ProviderForm,
} from "./providers-model.ts";
import { draftAfterSubmit } from "./providers-secret-field.tsx";

const ORG = "0190F5A2-1111-7222-8333-944455556666";

describe("providers view", () => {
  it("keeps the shipping settings and presence flags only, and never a value", () => {
    const view = providersViewFrom({
      // A misbehaving engine that put a value where a setting goes, and a secret of another group.
      settings: { "shipping.trackingProvider": "easypost", "shipping.shipbobChannelId": "123", "shipping.shipbobToken": "sk_live_LEAK", "email.smtpHost": "mail.example.com" },
      secrets: { "shipping.easypostApiKey": true, "shipping.shipbobToken": false, "stripe.secretKey": true },
      ignored: { "shipping.shipstationApiKey": "unreadable", "email.smtpPassword": "unreadable" },
    }, ORG, "https://engine.example.com");
    expect(view.trackingProvider).toBe("easypost");
    expect(view.shipbobChannelId).toBe("123");
    expect(view.shipbobShippingMethod).toBe("");
    expect(view.secrets["shipping.easypostApiKey"]).toBe(true);
    expect(view.secrets["shipping.shipstationWebhookToken"]).toBe(false);
    expect(Object.keys(view.secrets).sort()).toEqual([...SECRET_NAMES].sort());
    expect(view.ignored).toEqual({ "shipping.shipstationApiKey": "unreadable" });
    expect(JSON.stringify(view)).not.toContain("sk_live_LEAK");
    expect(JSON.stringify(view)).not.toContain("stripe");
  });

  it("reads an unknown tracking provider as none", () => {
    expect(providersViewFrom({ settings: { "shipping.trackingProvider": "fedex" }, secrets: {} }, ORG, null).trackingProvider).toBe("none");
    expect(providersViewFrom({ settings: { "shipping.trackingProvider": null }, secrets: {} }, ORG, null).trackingProvider).toBe("none");
    expect(providersViewFrom({ settings: {}, secrets: {} }, ORG, null).trackingProvider).toBe("none");
  });

  it("shows Archway Shipping while the shop uses it, and never offers it here otherwise", () => {
    const view = providersViewFrom({ settings: { "shipping.trackingProvider": "archway_shipping" }, secrets: {} }, ORG, null);
    expect(view.trackingProvider).toBe("archway_shipping");
    expect(trackingOptions(view.trackingProvider).map((o) => o.value)).toEqual(["none", "shipengine", "easypost", "archway_shipping"]);
    expect(trackingOptions("easypost").map((o) => o.value)).toEqual(["none", "shipengine", "easypost"]);
  });

  it("knows all ten sealed shipping secrets", () => {
    expect(SECRET_NAMES.size).toBe(10);
    for (const name of ["shipping.shipstationWebhookToken", "shipping.shipstationWebhookSecret", "shipping.shipbobWebhookSecret"]) expect(SECRET_NAMES.has(name)).toBe(true);
  });
});

describe("webhook addresses", () => {
  it.each([
    ["http://engine.example.com", true], ["http://10.0.0.5:4713", true], ["https://engine.example.com", false],
    ["http://localhost:4713", false], ["http://127.0.0.1:4713", false], [null, false],
  ] as const)("insecure origin %s is %s", (origin, insecure) => expect(insecureOrigin(origin)).toBe(insecure));

  it.each([
    ["https://engine.example.com", "https://engine.example.com"],
    ["https://engine.example.com/", "https://engine.example.com"],
    ["https://example.com/commerce/?x=1#y", "https://example.com/commerce"],
    ["http://localhost:4713", "http://localhost:4713"],
    ["https://user:pass@engine.example.com", null],
    ["javascript:alert(1)", null],
    ["not a url", null],
    ["", null],
    [null, null],
  ])("public origin of %s is %s", (raw, origin) => expect(publicOrigin(raw)).toBe(origin));

  it("names the provider and the shop, lower-cased, and carries no token", () => {
    const url = webhookEndpoint("https://engine.example.com", "shipstation", ORG);
    expect(url).toBe(`https://engine.example.com/webhooks/shipping/shipstation/${ORG.toLowerCase()}`);
    expect(url).not.toContain("token");
    expect(url).not.toContain("?");
    expect(webhookEndpoint(null, "shipbob", "org")).toBe("/webhooks/shipping/shipbob/org");
    expect(webhookEndpoint("https://e.example.com", "easypost", "a/b")).toBe("https://e.example.com/webhooks/shipping/easypost/a%2Fb");
  });
});

describe("plain provider settings", () => {
  const base: ProviderForm = { "shipping.trackingProvider": "none", "shipping.shipbobChannelId": "", "shipping.shipbobShippingMethod": "" };

  it.each([["12345", true], ["chan_A-1", true], ["x".repeat(64), true], ["x".repeat(65), false], ["has space", false], ["a\r\nX-Evil: 1", false], ["ünï", false]])(
    "channel id %j valid: %s", (value, ok) => {
      expect(CHANNEL_ID.test(value)).toBe(ok);
      expect(validateProviderForm({ ...base, "shipping.shipbobChannelId": value })["shipping.shipbobChannelId"] === undefined).toBe(ok);
    });

  it("allows an empty channel id and caps the shipping method at 100 characters", () => {
    expect(validateProviderForm(base)).toEqual({});
    expect(validateProviderForm({ ...base, "shipping.shipbobShippingMethod": "x".repeat(100) })).toEqual({});
    expect(validateProviderForm({ ...base, "shipping.shipbobShippingMethod": "x".repeat(101) })["shipping.shipbobShippingMethod"]).toMatch(/100/);
    expect(validateProviderForm({ ...base, "shipping.trackingProvider": "ups" })["shipping.trackingProvider"]).toBeDefined();
  });

  it("patches the changed fields only, a blank one as null", () => {
    const form = { ...base, "shipping.trackingProvider": "shipengine", "shipping.shipbobChannelId": " 42 ", "shipping.shipbobShippingMethod": "  " };
    expect(providerSettingsPatch(form, ["shipping.trackingProvider", "shipping.shipbobChannelId", "shipping.shipbobShippingMethod"]))
      .toEqual({ shipping: { trackingProvider: "shipengine", shipbobChannelId: "42", shipbobShippingMethod: null } });
    expect(providerSettingsPatch(form, ["shipping.shipbobChannelId"])).toEqual({ shipping: { shipbobChannelId: "42" } });
    expect(providerSettingsPatch(form, [])).toBeNull();
  });

  it("opens the form from the view", () => {
    const view = providersViewFrom({ settings: { "shipping.trackingProvider": "shipengine", "shipping.shipbobShippingMethod": "Express" }, secrets: {} }, ORG, null);
    expect(formFrom(view)).toEqual({ "shipping.trackingProvider": "shipengine", "shipping.shipbobChannelId": "", "shipping.shipbobShippingMethod": "Express" });
  });
});

describe("sealed secrets", () => {
  it("sends a trimmed value for a known name only", () => {
    expect(secretSubmission("shipping.shipbobToken", "  tok_123  ")).toEqual({ ok: true, body: { name: "shipping.shipbobToken", value: "tok_123" } });
    expect(secretSubmission("stripe.secretKey", "sk_x").ok).toBe(false);
    expect(secretSubmission("shipping.shipbobToken", "   ").ok).toBe(false);
    expect(secretSubmission("shipping.shipbobToken", "a\0b").ok).toBe(false);
    expect(secretSubmission("shipping.shipbobToken", "x".repeat(32_769)).ok).toBe(false);
  });

  it("clears the typed value on every submit that had one, whatever the answer", () => {
    expect(draftAfterSubmit("tok_123")).toBeNull();
    expect(draftAfterSubmit("x".repeat(40_000))).toBeNull();
    expect(draftAfterSubmit("   ")).toBe("");
  });

  it("badges configured, not set, and a stored value the engine cannot open", () => {
    expect(secretStatus(true, undefined)).toEqual({ label: "Configured", tone: "success" });
    expect(secretStatus(false, undefined)).toEqual({ label: "Not set", tone: "neutral" });
    expect(secretStatus(true, "unreadable").label).toBe("Not in use: unreadable");
  });
});

describe("the writes the card sends", () => {
  const fetchMock = vi.fn();
  afterEach(() => { fetchMock.mockReset(); vi.unstubAllGlobals(); });
  const answer = (status: number, body: unknown) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  it("posts a secret in the body only: never in the address", async () => {
    vi.stubGlobal("fetch", fetchMock);
    answer(200, { secret: { name: "shipping.shipstationApiKey", set: true } });
    const check = secretSubmission("shipping.shipstationApiKey", "ss_SECRET_VALUE");
    if (!check.ok) throw new Error("expected a body");
    expect(await saveSettings("/settings/secrets", "POST", check.body, "key-1")).toEqual({ kind: "saved" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/admin/settings/secrets");
    expect(url).not.toContain("ss_SECRET_VALUE");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ name: "shipping.shipstationApiKey", value: "ss_SECRET_VALUE" });
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
  });

  it("says a secret waits for approval, with the request to open", async () => {
    vi.stubGlobal("fetch", fetchMock);
    answer(202, { status: "pending_approval", requestId: "req-9", reason: "needs owner", level: 1 });
    expect(await saveSettings("/settings/secrets", "POST", { name: "shipping.shipbobToken", value: "t" })).toEqual({ kind: "approval", requestId: "req-9" });
  });

  it("patches the plain settings and maps the engine's field errors", async () => {
    vi.stubGlobal("fetch", fetchMock);
    answer(400, { error: "Expected ShipBob's channel id: up to 64 letters, digits, hyphens or underscores", userErrors: [{ field: ["shipping.shipbobChannelId"], message: "Expected ShipBob's channel id", code: "INVALID" }] });
    const body = providerSettingsPatch({ "shipping.trackingProvider": "none", "shipping.shipbobChannelId": "x y", "shipping.shipbobShippingMethod": "" }, ["shipping.shipbobChannelId"]);
    const outcome = await saveSettings("/settings", "PATCH", body);
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") expect(outcome.fields["shipping.shipbobChannelId"]).toBe("Expected ShipBob's channel id");
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({ shipping: { shipbobChannelId: "x y" } });
  });

  it("answers a 202 on the plain settings with the approval to open", async () => {
    vi.stubGlobal("fetch", fetchMock);
    answer(202, { status: "pending_approval", requestId: "req-1", reason: "governed" });
    expect(await saveSettings("/settings", "PATCH", { shipping: { trackingProvider: "easypost" } })).toEqual({ kind: "approval", requestId: "req-1" });
  });
});

it("keeps live rates separate from shipment tracking", () => {
  const view = providersViewFrom({ settings: { "shipping.rateProvider": "easypost", "shipping.trackingProvider": "shipengine" }, secrets: {} }, null, null);
  expect(view.rateProvider).toBe("easypost");
  expect(view.trackingProvider).toBe("shipengine");
  expect(providerSettingsPatch(formFrom(view), ["shipping.trackingProvider"])).toEqual({ shipping: { trackingProvider: "shipengine" } });
});

it("checks the intended EasyPost mode against the key before sending", () => {
  const name = "shipping.easypostApiKey";
  expect(secretSubmission(name, " EZTK-example ", "test").ok).toBe(true);
  expect(secretSubmission(name, " EZTK-example ", "live").ok).toBe(false);
  expect(secretSubmission(name, "other", "test").ok).toBe(false);
  expect(secretSubmission(name, "other", "live").ok).toBe(true);
});
