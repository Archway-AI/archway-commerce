// Shipping labels on the order and return pages: the allowlisted view that reaches the client, link safety, the parcel form, the requests each
// operation becomes, how the engine's answers read, and the cards' server render.
import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionData } from "../../src/lib/session.ts";

const { read, refresh } = vi.hoisted(() => ({ read: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ getServerSession: async () => session }));
// Capture the rendered button's handler in the Node test environment, keeping the real server action.
vi.mock(import("../../src/components/ui/button.tsx"), async (original) => {
  const ui = await original();
  return { ...ui, Button: vi.fn(ui.Button) };
});
const { Button } = await import("../../src/components/ui/button.tsx");

const model = await import("../../src/lib/shipping-labels.ts");
const { loadShippingLabels } = await import("../../src/lib/shipping-labels-data.ts");
const { ShippingLabelsCard, ReturnLabelCard, SHIPPING_PROVIDERS_HREF } = await import("../../src/app/(admin)/orders/[id]/shipping-labels.tsx");
const { httpsUrl, toLabelView, labelDownload, returnLabels, labelFulfillments, parcelInput, labelRequest, labelOutcome, EMPTY_PARCEL_FORM, LABEL_STATUS } = model;
type ShippingLabelRecord = import("../../src/lib/shipping-labels.ts").ShippingLabelRecord;
type LabelAdj = import("../../src/lib/shipping-labels.ts").LabelAdjustmentRecord[];

const ORDER = "0190f5a2-1111-7222-8333-944455556666";
const RETURN = "0190f5a2-2222-7222-8333-944455556666";
const FUL = "0190f5a2-3333-7222-8333-944455556666";
const LABEL = "0190f5a2-4444-7222-8333-944455556666";
const PKG = "0190f5a2-5555-7222-8333-944455556666";
const session = { key: "k", sid: "s", exp: 0, principal: { role: "owner", orgId: "o", currency: "USD" } } as unknown as SessionData;

const record = (over: Partial<ShippingLabelRecord> = {}): ShippingLabelRecord => ({
  id: LABEL, orderId: ORDER, fulfillmentId: FUL, returnId: null, direction: "outbound", reference: `out:${FUL}:1`, provider: "easypost",
  providerLabelId: "pl_SECRETISH_9", status: "purchased", format: "pdf", carrierCode: "usps", serviceCode: "usps_priority", serviceName: "Priority Mail",
  trackingCompany: "USPS", trackingNumber: "9400100000000000000000", trackingUrl: "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400",
  labelUrl: "https://easypost-files.s3.amazonaws.com/label.pdf", costMinor: "812", currency: "USD", lastError: "LAST_ERROR_TEXT",
  createdAt: "2026-12-18T10:00:00.000Z", updatedAt: "2026-12-18T10:00:00.000Z", voidedAt: null, version: 2, ...over,
});

describe("link safety", () => {
  it("renders only absolute https addresses", () => {
    expect(httpsUrl("https://carrier.example/track?n=1")).toBe("https://carrier.example/track?n=1");
    for (const bad of ["http://carrier.example/l.pdf", "javascript:alert(1)", "data:application/pdf;base64,AAAA", "/labels/1.pdf", "not a url", "", null, 42]) {
      expect(httpsUrl(bad)).toBeNull();
    }
  });
});

describe("the label view that crosses to the client", () => {
  it("keeps only the fields the cards show", () => {
    const view = toLabelView(record({ providerShipmentId: "shp_X", providerRateId: "rate_X" } as Partial<ShippingLabelRecord>))!;
    expect(Object.keys(view).sort()).toEqual(["adjustments", "carrier", "costMinor", "createdAt", "currency", "direction", "format", "fulfillmentId", "id", "labelUrl",
      "provider", "providerLabelId", "returnId", "serviceName", "status", "trackingNumber", "trackingUrl"]);
    const json = JSON.stringify(view);
    for (const leak of ["LAST_ERROR_TEXT", "shp_X", "rate_X", "out:"]) expect(json).not.toContain(leak);
    expect(view.carrier).toBe("USPS");
  });

  it("drops unsafe URLs, and records this page does not understand", () => {
    const view = toLabelView(record({ labelUrl: "javascript:alert(1)", trackingUrl: "http://track.example/1" }))!;
    expect([view.labelUrl, view.trackingUrl]).toEqual([null, null]);
    expect(toLabelView(record({ status: "exploded" }))).toBeNull();
    expect(toLabelView(record({ format: "gif" }))).toBeNull();
    expect(toLabelView(record({ trackingCompany: null }))?.carrier).toBe("usps");
  });

  it("strips server-only fields in the loader, and still loads without saved packages", async () => {
    read.mockImplementation(async (_s: unknown, path: string) =>
      path === `/orders/${ORDER}/shipping-labels`
        ? { ok: true, status: 200, data: { labels: [record()], providerConfigured: true, provider: "easypost" }, pendingApproval: null }
        : { ok: false, status: 403, error: "forbidden" });
    const loaded = await loadShippingLabels(session, ORDER);
    expect(loaded.ok && loaded.data.packages).toEqual([]);
    expect(JSON.stringify(loaded)).not.toContain("LAST_ERROR_TEXT");
    read.mockResolvedValue({ ok: false, status: 404, error: "no route" });
    expect(await loadShippingLabels(session, ORDER)).toEqual({ ok: false, status: 404 });
  });
});

describe("status and actions", () => {
  it("voids only purchased labels", () => {
    expect(Object.entries(LABEL_STATUS).filter(([, s]) => s.voidable).map(([k]) => k)).toEqual(["purchased", "purchased_unreadable"]);
  });

  it("offers a download link, else the provider dashboard, else nothing", () => {
    expect(labelDownload(toLabelView(record())!)).toEqual({ kind: "link", url: "https://easypost-files.s3.amazonaws.com/label.pdf" });
    expect(labelDownload(toLabelView(record({ status: "purchased_unreadable", labelUrl: null }))!)).toEqual({ kind: "dashboard", provider: "EasyPost", providerLabelId: "pl_SECRETISH_9" });
    expect(labelDownload(toLabelView(record({ status: "voided" }))!)).toEqual({ kind: "none" });
  });

  it("lists a return's own labels and allows one active label at a time", () => {
    const mine = toLabelView(record({ id: "a", direction: "return", returnId: RETURN, fulfillmentId: null, status: "voided" }))!;
    const other = toLabelView(record({ id: "b", direction: "return", returnId: ORDER, fulfillmentId: null }))!;
    const outbound = toLabelView(record({ id: "c" }))!;
    expect(returnLabels([mine, other, outbound], RETURN, "OPEN")).toEqual({ labels: [mine], canBuy: true });
    expect(returnLabels([mine], RETURN, "CLOSED").canBuy).toBe(false);
    expect(returnLabels([{ ...mine, status: "purchased" }], RETURN, "REQUESTED").canBuy).toBe(false);
  });

  it("offers an outbound label only for active fulfillments, so the first option is never one the engine refuses", () => {
    const f = (id: string, status: string, cancelled = false) => ({ id, name: `#1001-${id}`, status, cancelled });
    expect(labelFulfillments([f("F1", "failure"), f("F2", "cancelled", true), f("F3", "success", true), f("F4", "success"), f("F5", "open"), f("F6", "pending"), f("F7", "error")]))
      .toEqual([{ id: "F4", name: "#1001-F4" }, { id: "F5", name: "#1001-F5" }, { id: "F6", name: "#1001-F6" }]);
    expect(labelFulfillments([f("F1", "failure")])).toEqual([]);
  });
});

describe("the parcel form", () => {
  const form = (over: Partial<typeof EMPTY_PARCEL_FORM>) => ({ ...EMPTY_PARCEL_FORM, ...over });
  it("leaves packing to the engine, or names a saved package", () => {
    expect(parcelInput(form({}))).toEqual({});
    expect(parcelInput(form({ mode: "package", packageId: PKG }))).toEqual({ packageId: PKG });
    expect(parcelInput(form({ mode: "package", packageId: PKG, weight: "1.5", weightUnit: "kg" }))).toEqual({ packageId: PKG, parcel: { weightGrams: 1500 } });
    expect(parcelInput(form({ mode: "package", packageId: "" }))).toEqual({ problem: "Choose a saved package." });
  });

  it("converts a custom parcel to grams and millimetres, all three sides or none", () => {
    expect(parcelInput(form({ mode: "custom", weight: "2", weightUnit: "lb" }))).toEqual({ parcel: { weightGrams: 907 } });
    expect(parcelInput(form({ mode: "custom", weight: "500", length: "30", width: "20", height: "10.5" }))).toEqual({ parcel: { weightGrams: 500, lengthMm: 300, widthMm: 200, heightMm: 105 } });
    expect(parcelInput(form({ mode: "custom", weight: "8", weightUnit: "oz", length: "12", width: "9", height: "4", lengthUnit: "in" }))).toEqual({ parcel: { weightGrams: 227, lengthMm: 305, widthMm: 229, heightMm: 102 } });
    expect(parcelInput(form({ mode: "custom", weight: "500", length: "30" }))).toEqual({ problem: "Enter all three dimensions, or none." });
    expect(parcelInput(form({ mode: "custom", weight: "" }))).toHaveProperty("problem");
    expect(parcelInput(form({ mode: "custom", weight: "-1" }))).toHaveProperty("problem");
    expect(parcelInput(form({ mode: "custom", weight: "500", length: "x", width: "1", height: "1" }))).toHaveProperty("problem");
    expect(parcelInput(form({ mode: "custom", weight: "500", length: "9999", width: "1", height: "1" }))).toEqual({ problem: "The length is out of range." });
  });
});

describe("requests", () => {
  const rate = { rateId: "rate_1", shipmentId: "shp_1", carrierCode: "usps", serviceCode: "usps_priority" };
  const parcel = { ...EMPTY_PARCEL_FORM, mode: "package" as const, packageId: PKG };

  it("quotes and buys an outbound label, scoped to a fulfillment when one is picked", () => {
    expect(labelRequest({ kind: "quote", target: { direction: "outbound", orderId: ORDER, fulfillmentId: FUL }, parcel })).toEqual({
      method: "POST", path: `/orders/${ORDER}/shipping-labels/rates`, body: { direction: "outbound", fulfillmentId: FUL, packageId: PKG },
    });
    expect(labelRequest({ kind: "buy", target: { direction: "outbound", orderId: ORDER }, parcel: EMPTY_PARCEL_FORM, rate, format: "zpl", idempotencyKey: "k1" })).toEqual({
      method: "POST", path: `/orders/${ORDER}/shipping-labels`, body: { rateId: "rate_1", shipmentId: "shp_1", carrierCode: "usps", serviceCode: "usps_priority", format: "zpl" }, idempotencyKey: "k1",
    });
  });

  it("buys a return label on the return's route", () => {
    const target = { direction: "return" as const, orderId: ORDER, returnId: RETURN };
    expect(labelRequest({ kind: "quote", target, parcel: EMPTY_PARCEL_FORM })).toMatchObject({ path: `/orders/${ORDER}/shipping-labels/rates`, body: { direction: "return", returnId: RETURN } });
    expect(labelRequest({ kind: "buy", target, parcel: EMPTY_PARCEL_FORM, rate: { ...rate, shipmentId: null }, format: "png", idempotencyKey: "k2" })).toEqual({
      method: "POST", path: `/returns/${RETURN}/shipping-label`, body: { rateId: "rate_1", carrierCode: "usps", serviceCode: "usps_priority", format: "png" }, idempotencyKey: "k2",
    });
  });

  it("refuses what a page could never send", () => {
    expect(labelRequest({ kind: "void", labelId: LABEL })).toEqual({ method: "POST", path: `/shipping-labels/${LABEL}/void`, body: {} });
    expect(labelRequest({ kind: "void", labelId: "../orders" })).toEqual({ problem: "Unknown label." });
    expect(labelRequest({ kind: "quote", target: { direction: "outbound", orderId: "1001/../x" }, parcel })).toEqual({ problem: "Unknown order." });
    expect(labelRequest({ kind: "buy", target: { direction: "outbound", orderId: ORDER }, parcel, rate, format: "gif" as "pdf", idempotencyKey: "k" })).toEqual({ problem: "Choose PDF, ZPL or PNG." });
    expect(labelRequest({ kind: "buy", target: { direction: "outbound", orderId: ORDER }, parcel, rate: { ...rate, rateId: "a b" }, format: "pdf", idempotencyKey: "k" })).toEqual({ problem: "Choose a rate." });
  });
});

describe("answers", () => {
  const fail = (status: number, code?: string, error = "refused") => ({ ok: false as const, status, error, code });

  it("reads rates cheapest first, with only the fields the form uses", () => {
    const out = labelOutcome("quote", { ok: true, status: 200, pendingApproval: null, data: { provider: "easypost", reference: "out:x:1", rates: [
      { provider: "easypost", rateId: "r2", shipmentId: "s", carrierCode: "ups", carrierName: "UPS", serviceCode: "ground", serviceName: "Ground", amountMinor: 1500, currency: "USD", estimatedDays: 3, deliveryDate: null, raw: "X" },
      { provider: "easypost", rateId: "r1", carrierCode: "usps", carrierName: "USPS", serviceCode: "priority", serviceName: "Priority", amountMinor: 900, currency: "USD", estimatedDays: null, deliveryDate: null },
      { rateId: "", amountMinor: 1, currency: "USD" },
    ] } });
    expect(out.kind === "rates" && out.rates.map((r) => [r.rateId, r.shipmentId])).toEqual([["r1", null], ["r2", "s"]]);
    expect(JSON.stringify(out)).not.toContain("raw");
  });

  it("turns a purchase into a label view, and a 202 into the approval notice", () => {
    expect(labelOutcome("buy", { ok: true, status: 201, pendingApproval: null, data: { label: record(), reused: true } })).toMatchObject({ kind: "done", reused: true, label: { id: LABEL } });
    expect(labelOutcome("buy", { ok: true, status: 202, data: {}, pendingApproval: { requestId: "req_1", reason: "Needs an owner" } })).toEqual({ kind: "pending", requestId: "req_1", reason: "Needs an owner" });
  });

  it("names each refusal in plain language", () => {
    expect(labelOutcome("quote", fail(409, "LABEL_PROVIDER_NOT_CONFIGURED"))).toEqual({ kind: "not_configured" });
    expect(labelOutcome("buy", fail(409, "LABEL_PURCHASE_IN_PROGRESS"))).toMatchObject({ kind: "conflict", message: expect.stringMatching(/still being bought/) });
    expect(labelOutcome("void", fail(409, "LABEL_ALREADY_SHIPPED"))).toMatchObject({ kind: "conflict", message: expect.stringMatching(/already scanned/) });
    expect(labelOutcome("void", fail(409, "LABEL_NOT_VOIDABLE"))).toMatchObject({ kind: "conflict", message: "Only a purchased label can be voided." });
    expect(labelOutcome("buy", fail(409, "LABEL_TARGET_OVERLAP"))).toMatchObject({ kind: "conflict", message: expect.stringMatching(/whole order or per fulfillment/) });
    expect(labelOutcome("quote", fail(409, "ORDER_CANCELLED"))).toMatchObject({ kind: "conflict", message: expect.stringMatching(/cancelled/) });
    expect(labelOutcome("buy", fail(409, "FULFILLMENT_NOT_ACTIVE"))).toMatchObject({ kind: "conflict", message: expect.stringMatching(/no longer shipping/) });
    expect(labelOutcome("buy", fail(409, "RETURN_NOT_OPEN"))).toMatchObject({ kind: "conflict", message: expect.stringMatching(/requested or open return/) });
    expect(labelOutcome("quote", fail(422, undefined, "address invalid"))).toEqual({ kind: "error", message: "The shipping provider refused: address invalid" });
    // A purchase without a clear answer may have bought postage: the reader is told to check, not to buy again.
    expect(labelOutcome("buy", fail(502)).kind).toBe("unknown");
    expect(labelOutcome("quote", fail(502)).kind).toBe("error");
  });
});

describe("the cards", () => {
  const view = (over: Partial<ShippingLabelRecord> = {}) => toLabelView(record(over))!;
  const data = (over: Partial<{ labels: ReturnType<typeof view>[]; providerConfigured: boolean }> = {}) => ({ labels: [], providerConfigured: true, provider: "easypost", packages: [], ...over });
  const card = (props: Partial<Parameters<typeof ShippingLabelsCard>[0]>) => html(createElement(ShippingLabelsCard, { orderId: ORDER, data: data(), currency: "USD", fulfillments: [], canBuy: true, ...props }));

  it("points to the provider settings when no provider is connected", () => {
    const out = card({ data: data({ providerConfigured: false }) });
    expect(out).toContain(`href="${SHIPPING_PROVIDERS_HREF}"`);
    expect(out).not.toContain("Buy shipping label");
    expect(card({})).toContain("Buy shipping label");
    expect(card({ canBuy: false })).not.toContain("Buy shipping label");
  });

  it("shows carrier surcharges and credits with the reason and the weight correction", () => {
    const adj = (over: Record<string, unknown>) => ({ id: "a1", entryType: "carrier_adjustment", currency: "USD", carrierCostMinor: "250", platformFeeMinor: "0", billedMinor: "250", billingMode: "pass_through",
      providerReference: "adj_1", adjustmentReason: "Weight correction", declaredWeightGrams: 500, actualWeightGrams: 900, createdAt: "2026-12-19T10:00:00.000Z", ...over });
    const out = card({ data: data({ labels: [view({ adjustments: [adj({}), adj({ id: "a2", billedMinor: "-120", adjustmentReason: null, declaredWeightGrams: null })] as unknown as LabelAdj })] }) });
    expect(out.match(/data-testid="label-adjustment"/g)).toHaveLength(2);
    expect(out).toContain("Carrier surcharge +$2.50");
    expect(out).toContain("Weight correction");
    expect(out).toContain("declared 500 g -&gt; actual 900 g");
    expect(out).toContain("Carrier credit -$1.20");
    expect(card({ data: data({ labels: [view()] }) })).not.toContain("label-adjustment");
  });

  it("reads an adjustment as surcharge, credit or no change", () => {
    const base = { id: "a", currency: "USD", reason: null, declaredWeightGrams: null, actualWeightGrams: 10, createdAt: "x" };
    expect(model.adjustmentSummary({ ...base, billedMinor: "300" })).toMatchObject({ kind: "surcharge", amountMinor: "300", weight: null });
    expect(model.adjustmentSummary({ ...base, billedMinor: "-75" })).toMatchObject({ kind: "credit", amountMinor: "75" });
    expect(model.adjustmentSummary({ ...base, billedMinor: "0" }).kind).toBe("none");
    expect(model.adjustmentSummary({ ...base, billedMinor: "5", declaredWeightGrams: 4 }).weight).toBe("declared 4 g -> actual 10 g");
    expect(model.toAdjustmentViews([{ billedMinor: "1.5" } as never])).toEqual([]);
  });

  it("shows each label with its download, tracking, cost and void action", () => {
    const out = card({ data: data({ labels: [view(), view({ id: "v", status: "voided", labelUrl: "https://files.example/v.pdf" }), view({ id: "u", status: "purchased_unreadable", labelUrl: "javascript:alert(1)" })] }) });
    expect(out.match(/data-testid="label-row"/g)).toHaveLength(3);
    expect(out.match(/Void label/g)).toHaveLength(2);
    expect(out.match(/data-testid="label-download"/g)).toHaveLength(1);
    expect(out).toContain('href="https://easypost-files.s3.amazonaws.com/label.pdf"');
    expect(out).not.toContain("javascript:");
    expect(out).toContain("Download this label from your EasyPost dashboard");
    expect(out).toContain('href="https://tools.usps.com/go/TrackConfirmAction?tLabels=9400"');
    expect(out).toContain("$8.12");
    expect(out).toContain(">PDF<");
  });

  const closedReturn = (labels: ReturnType<typeof view>[], status = "CLOSED") =>
    html(createElement(ReturnLabelCard, { orderId: ORDER, returnId: RETURN, data: data(), currency: "USD", ...returnLabels(labels, RETURN, status) }));

  it.each([
    ["cancelled order", "pending", null, null],
    ["cancelled fulfillment", "pending", FUL, null],
    ["closed return", "pending", null, RETURN],
    ["declined return", "purchased_unreadable", null, RETURN],
    ["cancelled order", "purchased_unreadable", null, null],
  ] as const)("resumes the %s label (%s) without offering a new purchase", async (name, status, fulfillmentId, returnId) => {
    const label = view({ direction: returnId ? "return" : "outbound", status, fulfillmentId, returnId });
    vi.mocked(Button).mockClear();
    refresh.mockClear();
    read.mockReset().mockResolvedValue({ ok: true, status: 201, data: { label: record() }, pendingApproval: null });
    const out = returnId ? closedReturn([label], name === "declined return" ? "DECLINED" : "CLOSED")
      : card({ canBuy: false, data: data({ labels: [label] }) });
    expect(out).not.toContain("Buy ");
    expect(out).toContain("Resume purchase");
    const button = vi.mocked(Button).mock.calls.find(([props]) => props.children === "Resume purchase")![0];
    expect(button.disabled).toBe(false);
    button.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(read).toHaveBeenCalledExactlyOnceWith(session, returnId ? `/returns/${RETURN}/shipping-label` : `/orders/${ORDER}/shipping-labels`, {
      method: "POST", body: { resumeLabelId: LABEL, ...(fulfillmentId ? { fulfillmentId } : {}) }, idempotencyKey: expect.any(String),
    });
  });

  it("offers neither Buy nor Resume on cancelled orders and closed returns without unsettled postage", () => {
    for (const status of [null, "purchased", "voided", "failed"]) {
      const labels = status ? [view({ status })] : [];
      expect(card({ canBuy: false, data: data({ labels }) })).not.toMatch(/Buy |Resume purchase/);
      expect(closedReturn(labels.map((l) => ({ ...l, direction: "return", returnId: RETURN, fulfillmentId: null })))).not.toMatch(/Buy |Resume purchase/);
    }
  });

  it("offers a prepaid return label only while the return may get one", () => {
    const props = { orderId: ORDER, returnId: RETURN, labels: [], data: { providerConfigured: true, packages: [] }, currency: "USD" };
    expect(html(createElement(ReturnLabelCard, { ...props, canBuy: true }))).toContain("Buy prepaid return label");
    expect(html(createElement(ReturnLabelCard, { ...props, canBuy: false }))).not.toContain("Buy prepaid return label");
    const returned = view({ direction: "return", returnId: RETURN, fulfillmentId: null });
    expect(html(createElement(ReturnLabelCard, { ...props, labels: [returned], canBuy: false }))).toContain("Download label (PDF)");
  });
});
