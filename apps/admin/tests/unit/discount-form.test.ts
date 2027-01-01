import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscountView } from "../../src/lib/engine-types.ts";
import { DocShim, NodeShim } from "./dom-shim.ts";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: unknown }) => createElement("a", { href, ...rest }, children as never),
}));

vi.mock("../../src/components/ui/select.tsx", () => ({
  SimpleSelect: ({ ariaLabel, value }: {
    ariaLabel?: string;
    value: string;
  }) => createElement("div", { "data-select": ariaLabel, "data-value": value }),
}));

import { DiscountForm } from "../../src/app/(admin)/discounts/discount-form.tsx";

type ReactNodeProps = Record<string, unknown>;

function propsOf(node: NodeShim): ReactNodeProps {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, ReactNodeProps>)[key] ?? {}) : {};
}

function makeDiscount(over: Partial<DiscountView> = {}): DiscountView {
  return {
    id: "disc-1",
    version: 1,
    method: "code",
    code: "WELCOME10",
    title: "Welcome 10%",
    kind: "percentage",
    class: "order",
    combinesWith: { product: false, order: false, shipping: false },
    percentOff: "10",
    amountOffMinor: null,
    currency: null,
    minSubtotalMinor: "0",
    minQuantity: 0,
    appliesTo: "all",
    productIds: [],
    collectionIds: [],
    customerIds: [],
    oncePerCustomer: false,
    startsAt: "2026-01-01T12:00:00.000Z",
    endsAt: null,
    usageLimit: null,
    usedCount: 0,
    active: true,
    ...over,
  };
}

let doc: DocShim;
let container: NodeShim;
let root: ReturnType<typeof createRoot> | null = null;

async function renderDiscount(discount: DiscountView) {
  await act(async () => {
    root!.render(createElement(DiscountForm, {
      key: discount.id,
      mode: "edit",
      type: "order",
      discount,
      storefrontDomain: null,
      currency: "USD",
    }));
  });
}

function findInputByAriaLabel(label: string): NodeShim {
  const match = container.descendants().find((n) => n.tagName === "INPUT" && n.getAttribute("aria-label") === label);
  if (!match) throw new Error(`Missing input with aria-label="${label}"`);
  return match;
}

function findActiveCheckbox(): NodeShim {
  const match = container.descendants().find((n) =>
    n.tagName === "INPUT" &&
    propsOf(n).type === "checkbox" &&
    n.parentNode?.textContent.trim() === "Active",
  );
  if (!match) throw new Error("Missing Active checkbox");
  return match;
}

function findForm(): NodeShim {
  const match = container.descendants().find((n) => n.tagName === "FORM");
  if (!match) throw new Error("Missing form");
  return match;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  router.push.mockReset();
  router.refresh.mockReset();
  doc = new DocShim();
  container = doc.createElement("div");
  doc.body.appendChild(container);
  const win = {
    document: doc,
    location: { origin: "https://admin.example.test" },
    setTimeout,
    clearTimeout,
    addEventListener: () => {},
    removeEventListener: () => {},
    HTMLIFrameElement: class HTMLIFrameElement {},
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", win.location);
  vi.stubGlobal("Element", NodeShim);
  vi.stubGlobal("HTMLElement", NodeShim);
  vi.stubGlobal("Node", NodeShim);
  root = createRoot(container as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => { current.unmount(); });
  }
  vi.unstubAllGlobals();
});

describe("DiscountForm version sync", () => {
  it("preserves the Discount saved banner when a post-save refresh delivers the matching new version", async () => {
    const v1 = makeDiscount({ version: 1, percentOff: "10" });
    const v2 = makeDiscount({ version: 2, percentOff: "15" });
    const requests: { body: Record<string, unknown> }[] = [];

    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return Response.json(requests.length === 1 ? v2 : makeDiscount({ version: 3, percentOff: "15" }));
    }));

    await renderDiscount(v1);

    const valueInput = findInputByAriaLabel("Discount value");
    await act(async () => {
      (propsOf(valueInput).onChange as (e: { target: { value: string } }) => void)({ target: { value: "15" } });
    });

    await act(async () => {
      await (propsOf(findForm()).onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.expectedVersion).toBe(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Discount saved.");

    // Simulate router.refresh() delivering the newly saved version to the still-mounted form.
    await renderDiscount(v2);

    expect(container.textContent).toContain("Discount saved.");
    expect(propsOf(findInputByAriaLabel("Discount value")).value).toBe("15");
    expect(container.descendants().some((n) => n.getAttribute("data-testid") === "save-bar")).toBe(false);

    // A follow-up save uses the synced version 2.
    await act(async () => {
      await (propsOf(findForm()).onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    });
    expect(requests[1]!.body.expectedVersion).toBe(2);
  });

  it("refreshes form fields, active status, and version when Reload after a 409 delivers a newer server version", async () => {
    const v1 = makeDiscount({ version: 1, percentOff: "10", active: true });
    const serverV2 = makeDiscount({ version: 2, percentOff: "25", active: false });
    const requests: { body: Record<string, unknown> }[] = [];

    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (requests.length === 1) {
        return Response.json({ error: "Record version changed since you opened it" }, { status: 409 });
      }
      return Response.json(makeDiscount({ version: 3, percentOff: "30", active: false }));
    }));

    await renderDiscount(v1);

    await act(async () => {
      (propsOf(findInputByAriaLabel("Discount value")).onChange as (e: { target: { value: string } }) => void)({ target: { value: "15" } });
    });

    await act(async () => {
      await (propsOf(findForm()).onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    });

    expect(container.textContent).toContain("This item changed since you opened it");
    const reloadButton = container.descendants().find((n) => n.tagName === "BUTTON" && n.textContent.trim() === "Reload");
    expect(reloadButton).toBeDefined();

    await act(async () => {
      (propsOf(reloadButton!).onClick as () => void)();
    });
    expect(router.refresh).toHaveBeenCalledTimes(1);

    // Server refresh brings version 2 with updated value and active=false.
    await renderDiscount(serverV2);

    expect(container.textContent).not.toContain("This item changed since you opened it");
    expect(propsOf(findInputByAriaLabel("Discount value")).value).toBe("25");
    expect(propsOf(findActiveCheckbox()).checked).toBe(false);
    expect(container.descendants().some((n) => n.getAttribute("data-testid") === "save-bar")).toBe(false);

    // Editing and saving now sends expectedVersion: 2.
    await act(async () => {
      (propsOf(findInputByAriaLabel("Discount value")).onChange as (e: { target: { value: string } }) => void)({ target: { value: "30" } });
    });
    await act(async () => {
      await (propsOf(findForm()).onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault() {} });
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.body.expectedVersion).toBe(2);
    expect(container.textContent).toContain("Discount saved.");
  });
});
