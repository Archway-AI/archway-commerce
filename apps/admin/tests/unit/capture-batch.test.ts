// "Capture payments" on several orders: one request at a time, what the report says for each reply, and when the queue stops.
// The table is the one the Orders page draws, with its key and its bulk actions. The engine and the network are fake.
import { act, Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrdersPage from "../../src/app/(admin)/orders/page.tsx";
import { IndexTable } from "../../src/components/index-table.tsx";
import { DocShim, NodeShim } from "./dom-shim.ts";

const page = vi.hoisted(() => ({
  principal: {} as Record<string, unknown>,
  numbers: [] as number[],
  refresh: vi.fn(),
  press: new Map<string, () => void>(),
  dialog: null as { onConfirm: () => void; onOpenChange: (open: boolean) => void } | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: page.refresh }),
  usePathname: () => "/orders",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children),
}));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({ key: "test-key", principal: page.principal }) }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: async () => [] }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: async (_session: unknown, path: string) => {
    const orders = page.numbers.map(number => ({
      id: `order-${number - 1000}`, number, created: "2026-12-01T12:00:00Z", email: "buyer@example.com", customerName: "Example Buyer",
      currency: "USD", totals: { totalMinor: "2000" }, financialStatus: "authorized", fulfillmentStatus: "unfulfilled", status: "open",
      hold: null, lineCount: 1, itemCount: 1, tags: [],
    }));
    const data = path.startsWith("/orders/summary")
      ? { ordersCount: 5, itemsOrdered: 5, fulfilledCount: 0, returnsCount: 0, daily: [] }
      : { orders, pageInfo: { hasNextPage: false, nextCursor: null } };
    return { ok: true, status: 200, data };
  },
}));
vi.mock("../../src/components/ui/dialog.tsx", async original => ({
  ...await original<typeof import("../../src/components/ui/dialog.tsx")>(),
  ConfirmDialog: ({ title, description, onConfirm, onOpenChange }: {
    title: string; description: string; onConfirm: () => void; onOpenChange: (open: boolean) => void;
  }) => {
    page.dialog = { onConfirm, onOpenChange };
    return `${title}: ${description}`;
  },
}));
vi.mock("../../src/components/ui/button.tsx", async original => ({
  ...await original<typeof import("../../src/components/ui/button.tsx")>(),
  Button: ({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    if (typeof children === "string" && onClick) {
      if (disabled) page.press.delete(children);
      else page.press.set(children, onClick);
    }
    return createElement("button", null, children);
  },
}));
vi.mock("../../src/components/ui/tooltip.tsx", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  SimpleTooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../src/components/ui/dropdown-menu.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return {
    DropdownMenu: contents, DropdownMenuContent: contents, DropdownMenuTrigger: contents,
    DropdownMenuCheckboxItem: () => null,
    DropdownMenuItem: ({ children, onSelect, disabled }: { children: ReactNode; onSelect: () => void; disabled?: boolean }) => {
      const label = Children.toArray(children).join("");
      if (disabled) page.press.delete(label);
      else page.press.set(label, onSelect);
      return null;
    },
  };
});

const owner = {
  id: "staff-1", kind: "person", role: "owner", display: "Owner", name: "Owner", orgId: "org-1", consoleStoreId: "store-1",
  scopes: ["orders"], shopName: "Shop", currency: "USD",
};
const five = [1001, 1002, 1003, 1004, 1005];
type Sent = { url: string; init: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void };

let root: ReturnType<typeof createRoot>;
let container: NodeShim;
let sent: Sent[];

beforeEach(() => {
  page.refresh.mockReset();
  page.press.clear();
  page.dialog = null;
  sent = [];
  const doc = new DocShim();
  container = doc.createElement("div");
  doc.body.appendChild(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {} });
  vi.stubGlobal("Node", NodeShim);
  vi.stubGlobal("HTMLElement", NodeShim);
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  // Every request waits until the test answers it or loses it.
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => { sent.push({ url, init, resolve, reject }); }));
  root = createRoot(container as unknown as Element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

// Enough turns for a reply to be read and for the loop to send its next request.
async function run(step: () => unknown) {
  await act(async () => {
    step();
    for (let turn = 0; turn < 10; turn += 1) await new Promise(done => setTimeout(done, 0));
  });
}

function tableIn(node: ReactNode): ReactElement | undefined {
  if (Array.isArray(node)) return node.map(tableIn).find(Boolean);
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  return node.type === IndexTable ? node : tableIn(node.props.children);
}

/** Draws the Orders table as the page returns it for this store and person. A second call is the page arriving again. */
async function showOrders(numbers = five, who: Partial<typeof owner> = {}) {
  page.numbers = numbers;
  page.principal = { ...owner, ...who };
  const table = tableIn(await OrdersPage({ searchParams: Promise.resolve({}) }));
  expect(table).toBeDefined();
  await run(() => root.render(table));
}

const leaveOrders = () => run(() => root.render(createElement("p", null, "Customers")));

async function press(label: string) {
  const action = page.press.get(label);
  expect(action, label).toBeDefined();
  await run(action!);
}

async function confirmCapture(count = 5) {
  await press(`Select this page (${count})`);
  await press("Capture payments");
  expect(container.textContent).toContain(`Capture authorized payment for ${count} order(s)?`);
  await run(() => page.dialog!.onConfirm());
}

const requests = () => sent.map(({ url, init }) => `${init.method} ${url}`);
const captureOf = (...orders: number[]) => orders.map(order => `POST /api/admin/orders/order-${order}/capture`);
function waiting(index: number) {
  expect(sent[index], `request ${index + 1} was sent`).toBeDefined();
  return sent[index]!;
}
const answer = (index: number, response: Response) => run(() => waiting(index).resolve(response));
const lose = (index: number) => run(() => waiting(index).reject(new TypeError("Failed to fetch")));
const accepted = (order: number) => Response.json({ order: { id: `order-${order}`, financialStatus: "paid" } });
// src/http/errors.ts: a 409 carries `error` and `userErrors`.
const refused = (error: string) => Response.json({ error, userErrors: [{ field: null, message: error, code: "INVALID" }] }, { status: 409 });

async function accept(...orders: number[]) {
  for (const order of orders) await answer(order - 1, accepted(order));
}

/** The capture report, one line for each order. Empty when there is no report. */
function report() {
  const section = container.descendants().find(n => n.tagName === "SECTION" && n.getAttribute("aria-label") === "Capture payments");
  return section?.descendants().filter(n => n.tagName === "LI")
    .map(row => row.descendants().filter(n => ["SPAN", "P", "A"].includes(n.tagName)).map(n => n.textContent).join(" | ")) ?? [];
}

const line = (order: number, words: string) => `Order #${1000 + order} | ${words}`;
const allAccepted = [1, 2, 3, 4, 5].map(order => line(order, "Request accepted"));
const selected = () => container.descendants().filter(n => n.tagName === "TR" && n.getAttribute("data-selected") === "true").length;

describe("a capture batch on Orders", () => {
  it("sends one request at a time, in the order shown, and keeps the five accepted rows", async () => {
    await showOrders();
    await confirmCapture();
    for (const order of [1, 2, 3, 4, 5]) {
      expect(requests()).toEqual(captureOf(...[1, 2, 3, 4, 5].slice(0, order)));
      await answer(order - 1, accepted(order));
    }
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual(allAccepted);
    expect(page.refresh).toHaveBeenCalledTimes(1);
    expect(selected()).toBe(0);
    await showOrders();
    expect(report()).toEqual(allAccepted);
  });

  it("shows a 409 given after the capture was sent as unconfirmed and still sends the later orders", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1);
    // awaitingConfirmation() in src/orders/capture.ts.
    await answer(1, refused("Authorization operation pending reconciliation"));
    await accept(3, 4, 5);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual([
      line(1, "Request accepted"), line(2, "Unconfirmed | Authorization operation pending reconciliation"),
      line(3, "Request accepted"), line(4, "Request accepted"), line(5, "Request accepted"),
    ]);
  });

  it("stops at a lost reply and marks the later orders as not attempted", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1, 2);
    await lose(2);
    expect(requests()).toEqual(captureOf(1, 2, 3));
    expect(report()).toEqual([
      line(1, "Request accepted"), line(2, "Request accepted"), line(3, "Unconfirmed · No response"),
      line(4, "Not attempted"), line(5, "Not attempted"),
    ]);
  });

  it("shows a refusal made before sending as declined, with its reason", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1, 2, 3);
    await answer(3, refused("Order is on hold"));
    await accept(5);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual([
      line(1, "Request accepted"), line(2, "Request accepted"), line(3, "Request accepted"),
      line(4, "Request declined | Order is on hold"), line(5, "Request accepted"),
    ]);
  });
});

describe("a capture batch that must stop", () => {
  it("leaves the request already sent alone and sends no more once staff leave Orders", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1);
    await leaveOrders();
    expect(sent[1]!.init.signal).toBeUndefined();
    await accept(2);
    expect(requests()).toEqual(captureOf(1, 2));
    expect(page.refresh).not.toHaveBeenCalled();
  });

  it("sends nothing from a confirmation that is left over after staff leave Orders", async () => {
    await showOrders();
    await press("Select this page (5)");
    await press("Capture payments");
    const confirm = page.dialog!.onConfirm;
    await leaveOrders();
    await run(confirm);
    expect(requests()).toEqual([]);
  });

  it.each([
    ["the organisation changes", { orgId: "org-2" }],
    ["the store changes", { consoleStoreId: "store-2" }],
    ["the person changes", { id: "staff-2" }],
    ["the role changes", { role: "staff" }],
    ["the permissions change", { scopes: ["orders", "finance"] }],
  ])("stops when %s", async (_what, change) => {
    await showOrders();
    await confirmCapture();
    await showOrders(five, change);
    await accept(1);
    expect(requests()).toEqual(captureOf(1));
    expect(report()).toEqual([]);
    expect(selected()).toBe(0);
    expect(page.refresh).not.toHaveBeenCalled();
  });

  it("goes on when the page arrives again for the same store, person, role and permissions", async () => {
    await showOrders();
    await confirmCapture();
    await showOrders();
    await accept(1, 2, 3, 4, 5);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual(allAccepted);
  });
});

describe("a capture batch and its report", () => {
  async function finished() {
    await showOrders();
    await confirmCapture();
    await accept(1, 2, 3, 4, 5);
    expect(report()).toEqual(allAccepted);
  }

  it("keeps the report when staff open another bulk action and cancel it", async () => {
    await finished();
    await press("Select this page (5)");
    await press("Release hold");
    expect(container.textContent).toContain("Release hold on 5 order(s)?");
    expect(report()).toEqual(allAccepted);
    await run(() => page.dialog!.onOpenChange(false));
    expect(container.textContent).not.toContain("Release hold on 5 order(s)?");
    expect(report()).toEqual(allAccepted);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
  });

  it("keeps the report through a successful select all matching", async () => {
    await finished();
    await press("Select all matching in store");
    expect(requests()[5]).toBe("GET /api/admin/orders?limit=100");
    expect(report()).toEqual(allAccepted);
    await answer(5, Response.json({ orders: five.map(number => ({ id: `order-${number - 1000}`, number })), pageInfo: { nextCursor: null } }));
    expect(container.textContent).toContain("All 5 matching selected");
    expect(report()).toEqual(allAccepted);
  });

  it("replaces the report with the error when the select all read fails", async () => {
    await finished();
    await press("Select all matching in store");
    await answer(5, Response.json({ error: "Commerce engine is unreachable." }, { status: 503 }));
    expect(report()).toEqual([]);
    expect(container.textContent).toContain("Commerce engine is unreachable.");
  });

  it("sends only the orders that were selected when staff confirmed", async () => {
    await showOrders([1001, 1002, 1003]);
    await confirmCapture(3);
    await showOrders();
    await press("Select this page (5)");
    expect(selected()).toBe(5);
    await accept(1, 2, 3);
    expect(requests()).toEqual(captureOf(1, 2, 3));
    expect(report()).toEqual([1, 2, 3].map(order => line(order, "Request accepted")));
  });
});
