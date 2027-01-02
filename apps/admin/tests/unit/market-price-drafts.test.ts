import { act, createElement, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketCatalogDialog } from "../../src/app/(admin)/markets/market-catalog-dialog.tsx";
import type { MarketRecord } from "../../src/lib/markets.ts";
import { DocShim, NodeShim } from "./dom-shim.ts";

type Control = {
  children?: ReactNode;
  type?: string;
  value?: string;
  disabled?: boolean;
  "aria-label"?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};
const state = vi.hoisted(() => ({
  content: null as ReactNode,
  close: vi.fn<() => void>(),
  answer: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("../../src/components/modal-dialog.tsx", () => ({
  ModalDialog({ children, onClose }: { children: ReactNode; onClose: () => void }) {
    state.content = children;
    state.close.mockImplementation(onClose);
    return children;
  },
}));
vi.mock("../../src/components/ui/button.tsx", () => ({
  Button: ({ children }: Control) => createElement("button", null, children),
}));
vi.mock("../../src/components/governed-notice.tsx", () => ({
  GovernedFeedback: ({ feedback }: { feedback: { message?: string } }) => feedback.message,
  callAdminApi: state.answer,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: state.refresh }) }));

const market: MarketRecord = {
  id: "test-market", uuid: "local", handle: "local", name: "Synthetic", status: "DRAFT", primary: false,
  regions: [], enabled: false, currencySettings: { baseCurrency: "CAD", roundingEnabled: false },
  webPresence: { defaultLocale: "en", alternateLocales: [] },
  priceInclusions: { taxPricingStrategy: "ADD_TAXES_AT_CHECKOUT" },
  priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 0 }, rounding: "", version: 1,
};
const prices = {
  marketId: market.id, currency: "CAD", shopCurrency: "USD",
  prices: [{ variantId: "b", variantGid: "gid-b", priceMinor: "1500", shopPriceMinor: "1000" }],
};
const catalog = { marketId: market.id, excludedProductIds: ["elsewhere"] };
const products = ["a", "b", "c"].map(id => ({
  id, title: id, handle: id, status: "active",
  variants: [{ id, gid: "gid-" + id, title: id, priceMinor: id === "a" ? undefined : 0 }],
}));

function controls(node: ReactNode = state.content): Control[] {
  if (Array.isArray(node)) return node.flatMap(child => controls(child));
  if (!isValidElement<Control>(node)) return [];
  const props = node.props;
  return [props, ...(props.children == null ? [] : controls(props.children))];
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (isValidElement<Control>(node)) return text(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
const button = (label: string) => controls().find(c => c.onClick && text(c.children).includes(label))!;
const field = (id: string) => controls().find(c => c["aria-label"] === "Fixed price for " + id + " " + id)!;
const search = () => controls().find(c => c.type === "search")!;
const change = async (c: Control, value: string) => act(async () => c.onChange!({ target: { value } }));
const click = async (label: string) => act(async () => button(label).onClick!());

let root: ReturnType<typeof createRoot>;
let container: NodeShim;
let failing = "";
const close = vi.fn();
const read = vi.fn(async (url: string) => {
  if (failing && url.endsWith(failing)) return { ok: false };
  if (url.endsWith("/catalog")) return { ok: true, json: async () => catalog };
  if (url.endsWith("/prices")) return { ok: true, json: async () => prices };
  if (url.endsWith("/products?first=100")) return { ok: true, json: async () => ({ products }) };
  throw Error("Unexpected read");
});
beforeEach(() => {
  failing = "";
  read.mockClear();
  close.mockClear();
  state.answer.mockReset();
  state.refresh.mockClear();
  const doc = new DocShim();
  container = doc.createElement("div");
  doc.body.appendChild(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {}, confirm: () => false });
  vi.stubGlobal("fetch", read);
  root = createRoot(container as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function open(canEdit = true) {
  await act(async () => root.render(createElement(MarketCatalogDialog, { market, shopCurrency: "USD", canEdit, onClose: close })));
}

describe("Market price drafts", () => {
  it("requires review of hidden price and reset rows and retains both drafts", async () => {
    await open();
    expect(container.textContent).toContain("3 included");
    await click("Fixed prices");
    expect(container.textContent).toContain("Unavailable");
    await change(field("a"), "12.34");
    await click("Reset to default");
    await change(search(), "c");
    await change(field("c"), "9.00");
    expect(container.textContent).toContain("Search hides 2");
    expect(button("Save price overrides").disabled).toBe(true);
    expect(button("Discard").disabled).toBe(true);
    await click("Save price overrides");
    state.close();
    expect(close).not.toHaveBeenCalled();
    expect(state.answer).not.toHaveBeenCalled();
    await click("Show all variants");
    expect(field("a").value).toBe("12.34");
    expect(field("b").disabled).toBe(true);
    expect(field("c").value).toBe("9.00");
    expect(container.textContent).toContain("2 override(s) to save, 1 reset(s) pending");
    expect(button("Save price overrides").disabled).toBe(false);
  });

  it.each(["/catalog", "/prices", "/products?first=100"])("blocks unknown defaults after a failed %s read", async route => {
    failing = route;
    await open();
    expect(container.textContent).toContain("Could not verify");
    expect(container.textContent).not.toContain("0 included");
    expect(container.textContent).not.toContain("0 customized");
    expect(button("Save catalog")).toBeUndefined();
    failing = "";
    await click("Try again");
    expect(container.textContent).toContain("3 included");
    expect(state.answer).not.toHaveBeenCalled();
  });

  it("keeps the existing read-only role read-only", async () => {
    await open(false);
    await click("Fixed prices");
    expect(field("a").disabled).toBe(true);
    expect(button("Reset to default")).toBeUndefined();
    expect(button("Save price overrides").disabled).toBe(true);
  });

  it("rechecks a failed read after a synthetic acceptance without repeating the change", async () => {
    await open();
    await click("Fixed prices");
    await change(field("a"), "8.01");
    state.answer.mockResolvedValueOnce({ ok: true });
    failing = "/prices";
    await click("Save price overrides");
    expect(container.textContent).toContain("Check the latest prices");
    expect(container.textContent).not.toContain("Fixed prices saved");
    expect(button("Save price overrides")).toBeUndefined();
    failing = "";
    await click("Check latest prices");
    expect(state.answer).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.at(-1)?.[0]).toBe("/api/admin/markets/local/prices");
  });
});
