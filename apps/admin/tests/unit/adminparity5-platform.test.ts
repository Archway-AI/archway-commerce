import { renderToStaticMarkup as html } from "react-dom/server";
import { expect, it, vi } from "vitest";
import CustomerPrivacyPage from "../../src/app/(admin)/settings/customer-privacy/page.tsx";
import CustomerEventsPage from "../../src/app/(admin)/settings/customer-events/page.tsx";
import CustomDataPage from "../../src/app/(admin)/settings/custom-data/page.tsx";
import MetafieldDefinitionsPage from "../../src/app/(admin)/settings/custom-data/metafields/[owner]/page.tsx";

const read = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ principal: { role: "owner" } }) }));

it("finds a product field by namespace and key without showing other fields", async () => {
  const shared = { ownerType: "PRODUCT", pinnedPosition: null, namespace: "custom", type: "single_line_text_field", metafieldsCount: 0 };
  read.mockResolvedValueOnce({ ok: true, data: { definitions: [
    { ...shared, id: "1", key: "colour", name: "Shade" },
    { ...shared, id: "2", key: "cloth", name: "Fabric" },
  ] } });
  const page = await MetafieldDefinitionsPage({ params: Promise.resolve({ owner: "products" }), searchParams: Promise.resolve({ q: "CUSTOM.CLOTH" }) });
  const out = html(page);
  expect(out).toContain("Fabric");
  expect(out).not.toContain("Shade");
  expect(out).toContain("Clear filters");
});

it("combines a metaobject type search with storefront visibility and offers recovery", async () => {
  read.mockResolvedValueOnce({ ok: true, data: { definitions: [] } });
  read.mockResolvedValueOnce({ ok: true, data: { definitions: [
    { id: "1", name: "Sizing", type: "size_chart", entriesCount: 0, storefrontAccess: true },
    { id: "2", name: "Copy", type: "description", entriesCount: 0, storefrontAccess: false },
  ] } });
  const page = await CustomDataPage({ searchParams: Promise.resolve({ q: "size_chart", access: "private" }) });
  const out = html(page);
  expect(out).toContain("No matching definitions");
  expect(out).toContain("Clear filters");
  expect(out).not.toContain("Sizing");
  expect(out).not.toContain(">Copy<");
});

it("shows received event names and the engine's custom pixel availability", async () => {
  read.mockResolvedValueOnce({ ok: true, data: {
    pixels: [{ id: "unknown", name: "Other pixel", privacy: {} }, { id: "browser", name: "Store pixel", status: "connected", events7d: 1, privacy: { analytics: true } }],
    customPixels: { supported: false, note: "Only the built-in pixel is available." },
    events: [{ name: "checkout_started", count: 1 }],
  } });
  const out = html(await CustomerEventsPage());
  expect(out).toContain("Event count for the last 7 days is unknown.");
  expect(out).toContain("1 event in the last 7 days");
  expect(out).toContain("Checkout started");
  expect(out).not.toContain("checkout_started");
  expect(out).toContain("Only the built-in pixel is available.");
});

it("directs a privacy data request to the customer record and explains the owner requirement", async () => {
  read.mockResolvedValueOnce({ ok: true, data: { policies: [] } });
  read.mockResolvedValueOnce({ ok: true, data: {} });
  const out = html(await CustomerPrivacyPage());
  expect(out).toContain('href="/customers"');
  expect(out).toContain("Customer data requests");
  expect(out).toContain("Only an owner");
  expect(out).toContain("record a request or redact personal data");
});
