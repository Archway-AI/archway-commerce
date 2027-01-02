// "Capture payments" on several orders: one request at a time, what the report says for each reply, and when the queue stops.
// The table is the one the Orders page draws, with its key and its bulk actions. The engine, the network, the signed-in session and the router are fake.
// So are the confirm and tag dialogs, the buttons, the menus, the tooltips and the links.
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
  // Each menu item as last drawn: the menu it is in, and whether the item itself is off.
  items: new Map<string, { menu: string; off: boolean }>(),
  nextCursor: null as string | null,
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
      : { orders, pageInfo: { hasNextPage: page.nextCursor !== null, nextCursor: page.nextCursor } };
    return { ok: true, status: 200, data };
  },
}));
vi.mock("../../src/components/ui/dialog.tsx", async original => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return {
    ...await original<typeof import("../../src/components/ui/dialog.tsx")>(),
    Dialog: contents, DialogContent: contents, DialogTitle: contents, DialogDescription: contents,
    ConfirmDialog: ({ title, description, busy, onConfirm, onOpenChange }: {
      title: string; description: string; busy?: boolean; onConfirm: () => void; onOpenChange: (open: boolean) => void;
    }) => {
      // As the real dialog does while busy (dialog-layout and ui-polish tests): confirm is off and it cannot be closed.
      page.dialog = {
        onConfirm: () => { if (!busy) onConfirm(); },
        onOpenChange: open => { if (!busy) onOpenChange(open); },
      };
      return `${title}: ${description}`;
    },
  };
});
vi.mock("../../src/components/ui/button.tsx", async original => ({
  ...await original<typeof import("../../src/components/ui/button.tsx")>(),
  Button: ({ children, onClick, disabled, "aria-label": name }: {
    children: ReactNode; onClick?: () => void; disabled?: boolean; "aria-label"?: string;
  }) => {
    if (typeof children === "string" && onClick) {
      if (disabled) page.press.delete(children);
      else page.press.set(children, onClick);
    }
    return createElement("button", { disabled, "aria-label": name }, children);
  },
}));
vi.mock("../../src/components/ui/tooltip.tsx", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  SimpleTooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../src/components/ui/dropdown-menu.tsx", async () => {
  const { createContext, useContext } = await import("react");
  // As on the page: a menu whose button is off cannot be opened, so none of its items can be pressed.
  const Menu = createContext({ name: "", off: false });
  const contents = ({ children }: { children: ReactNode }) => children;
  const Trigger = ({ children }: { children: ReactNode }) => children;
  type Part = { children?: ReactNode; disabled?: boolean; "aria-label"?: string };
  /** The menu's trigger, however deep it is wrapped: some menus put a tooltip around it. */
  const triggerIn = (node: ReactNode): ReactElement<Part> | undefined => {
    for (const child of Children.toArray(node)) {
      if (!isValidElement<Part>(child)) continue;
      const found = child.type === Trigger ? child : triggerIn(child.props.children);
      if (found) return found;
    }
    return undefined;
  };
  return {
    DropdownMenu: ({ children }: { children: ReactNode }) => {
      const button = triggerIn(children)?.props.children;
      // Without the button nothing tells whether the menu can be opened, so fail here and offer none of its items.
      if (!isValidElement<Part>(button) || !button.props["aria-label"]) {
        throw new Error("Menu stand-in: a menu has no trigger around a named button.");
      }
      return createElement(Menu.Provider, { value: { name: button.props["aria-label"], off: Boolean(button.props.disabled) } }, children);
    },
    DropdownMenuContent: contents, DropdownMenuTrigger: Trigger,
    DropdownMenuCheckboxItem: () => null,
    DropdownMenuItem: ({ children, onSelect, disabled }: { children: ReactNode; onSelect: () => void; disabled?: boolean }) => {
      const menu = useContext(Menu);
      const label = Children.toArray(children).join("");
      page.items.set(label, { menu: menu.name, off: Boolean(disabled) });
      if (disabled || menu.off) page.press.delete(label);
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
  page.items.clear();
  page.nextCursor = null;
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
  vi.restoreAllMocks();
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

/**
 * The handlers React holds for a control the table draws itself, with no stand-in. A control that is off takes no press, so a
 * case that presses one during a batch also needs it on then: cases here fail if the tick boxes or "Clear selection" are
 * turned off during a batch. That they are on is today's behaviour, not a goal.
 */
function control(what: string, match: (node: NodeShim) => boolean) {
  const node = container.descendants().find(match);
  expect(node, what).toBeDefined();
  expect(node!.getAttribute("disabled"), `${what} is off`).toBeNull();
  const key = Object.keys(node!).find(name => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, { onClick: () => void; onChange: () => void }>)[key]!;
}
const click = (words: string) => run(control(words, n => n.tagName === "BUTTON" && n.textContent === words).onClick);
const tick = (order: number) =>
  run(control(`checkbox ${order}`, n => n.tagName === "INPUT" && n.getAttribute("aria-label") === `Select order #${1000 + order}`).onChange);

describe("a capture batch on Orders", () => {
  it("sends one request at a time, in the order they were selected, and keeps the five accepted rows", async () => {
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
    await tick(4);
    await tick(5);
    expect(selected()).toBe(5);
    await accept(1, 2, 3);
    expect(requests()).toEqual(captureOf(1, 2, 3));
    expect(report()).toEqual([1, 2, 3].map(order => line(order, "Request accepted")));
  });

  // Today's behaviour, not a goal: another bulk action removes the report, and with it the list of orders to check.
  it("replaces the report as soon as another bulk action runs", async () => {
    await finished();
    await press("Select this page (5)");
    await press("Archive orders");
    expect(requests()[5]).toBe("POST /api/admin/orders/bulk-status");
    // Still unanswered, so nothing else has taken the report's place.
    expect(report()).toEqual([]);
  });

  it("keeps the report when the tag dialog opens", async () => {
    await finished();
    await press("Select this page (5)");
    await press("Add tags");
    expect(container.textContent).toContain("Enter comma-separated tags to add to 5 selected item(s).");
    expect(report()).toEqual(allAccepted);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
  });
});

describe("what a capture batch sends", () => {
  it("gives each order's capture its own request key and an empty body", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1, 2, 3, 4, 5);
    const keys = sent.map(({ init }) => new Headers(init.headers).get("idempotency-key"));
    expect(keys).toEqual(Array(5).fill(expect.any(String)));
    expect(new Set(keys).size).toBe(5);
    expect(sent.map(({ init }) => init.body)).toEqual(Array(5).fill("{}"));
  });

  it("sends only the ticked rows, in the order staff ticked them", async () => {
    await showOrders();
    await tick(4);
    await tick(2);
    await press("Capture payments");
    expect(container.textContent).toContain("Capture authorized payment for 2 order(s)?");
    await run(() => page.dialog!.onConfirm());
    await answer(0, accepted(4));
    await answer(1, accepted(2));
    expect(requests()).toEqual(captureOf(4, 2));
    expect(report()).toEqual([line(4, "Request accepted"), line(2, "Request accepted")]);
  });

  it("captures the whole store-wide selection, as it stood when staff confirmed", async () => {
    await showOrders([1001, 1002, 1003]);
    await press("Select all matching in store");
    await answer(0, Response.json({ orders: five.map(number => ({ id: `order-${number - 1000}`, number })), pageInfo: { nextCursor: null } }));
    await press("Capture payments");
    expect(container.textContent).toContain("Capture authorized payment for 5 order(s)?");
    await run(() => page.dialog!.onConfirm());
    await click("Clear selection");
    expect(selected()).toBe(0);
    // Request 0 read the matching orders, so the capture of order n is request n.
    for (const order of [1, 2, 3, 4, 5]) await answer(order, accepted(order));
    expect(requests()).toEqual(["GET /api/admin/orders?limit=100", ...captureOf(1, 2, 3, 4, 5)]);
    expect(report()).toEqual(allAccepted);
  });
});

describe("before a capture batch starts", () => {
  it("warns staff in the confirm dialog that repeating a request could charge a customer twice", async () => {
    await showOrders();
    await press("Select this page (5)");
    await press("Capture payments");
    expect(container.textContent).toContain(
      "Capture authorized payment for 5 order(s)? Check each order and its approvals first. Repeating a request could charge a customer twice.",
    );
    expect(requests()).toEqual([]);
  });

  it("keeps Capture payments off while the store-wide selection is still being read", async () => {
    await showOrders();
    await press("Select this page (5)");
    expect(page.press.has("Capture payments")).toBe(true);
    await press("Select all matching in store");
    // The read of the matching orders has no answer yet.
    expect(requests()).toEqual(["GET /api/admin/orders?limit=100"]);
    expect(page.press.has("Capture payments")).toBe(false);
    await answer(0, Response.json({ orders: five.map(number => ({ id: `order-${number - 1000}`, number })), pageInfo: { nextCursor: null } }));
    expect(page.press.has("Capture payments")).toBe(true);
  });
});

describe("a capture batch that is running", () => {
  it("takes no second confirmation and cannot be closed", async () => {
    await showOrders();
    await confirmCapture();
    await run(() => page.dialog!.onConfirm());
    await run(() => page.dialog!.onOpenChange(false));
    expect(requests()).toEqual(captureOf(1));
    expect(container.textContent).toContain("Capture authorized payment for 5 order(s)?");
    await accept(1, 2, 3, 4, 5);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual(allAccepted);
  });

  it("turns the bulk controls off until it ends", async () => {
    const actions = [
      "Mark as fulfilled", "Capture payments", "Archive orders", "Add tags",
      "Release hold", "Unarchive orders", "Remove tags", "Cancel orders",
    ];
    const on = (name: string) => {
      const button = container.descendants().find(n => n.tagName === "BUTTON" && n.getAttribute("aria-label") === name);
      expect(button, name).toBeDefined();
      return button!.getAttribute("disabled") === null;
    };
    const offered = () => ({
      actions: actions.filter(label => page.press.has(label)),
      more: on("More bulk actions"),
      selectionMenu: on("Selection options"),
      packingSlips: container.descendants().some(n => n.tagName === "A" && n.textContent === "Print packing slips"),
    });
    const all = { actions, more: true, selectionMenu: true, packingSlips: true };
    await showOrders();
    await press("Select this page (5)");
    expect(offered()).toEqual(all);
    await press("Capture payments");
    await run(() => page.dialog!.onConfirm());
    expect(offered()).toEqual({ actions: [], more: false, selectionMenu: false, packingSlips: false });
    await accept(1, 2, 3, 4);
    // A refusal keeps the selection, so the controls are still drawn once the batch has ended.
    await answer(4, refused("Order is on hold"));
    expect(offered()).toEqual(all);
  });

  it("turns each item of More bulk actions off by itself, not only the button that opens the menu", async () => {
    const itemsOff = () => Object.fromEntries(
      [...page.items].filter(([, item]) => item.menu === "More bulk actions").map(([label, item]) => [label, item.off]),
    );
    const each = (off: boolean) => ({ "Release hold": off, "Unarchive orders": off, "Remove tags": off, "Cancel orders": off });
    await showOrders();
    await press("Select this page (5)");
    expect(itemsOff()).toEqual(each(false));
    await press("Capture payments");
    await run(() => page.dialog!.onConfirm());
    expect(itemsOff()).toEqual(each(true));
  });

  // The button under the toolbar is drawn only when every row on the page is selected and there is a next page.
  it("turns off the Select all matching in store button under the toolbar until it ends", async () => {
    const off = () => {
      const button = container.descendants().find(n => n.tagName === "BUTTON" && n.textContent === "Select all matching in store");
      expect(button, "the button under the toolbar").toBeDefined();
      return button!.getAttribute("disabled") !== null;
    };
    page.nextCursor = "next-page";
    await showOrders();
    await press("Select this page (5)");
    expect(off()).toBe(false);
    await press("Capture payments");
    await run(() => page.dialog!.onConfirm());
    expect(off()).toBe(true);
    await accept(1, 2, 3, 4);
    await answer(4, refused("Order is on hold"));
    expect(off()).toBe(false);
  });
});

describe("a reply inside a capture batch", () => {
  const unconfirmed = (error?: string) => line(5, error ? `Unconfirmed | ${error}` : "Unconfirmed");

  it("shows a 202 as awaiting approval, with its own link, and still sends the later orders", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1);
    // src/governance/http.ts respond(), case "pending".
    await answer(1, Response.json(
      { status: "pending_approval", requestId: "request-2", level: 1, reason: "Needs an approver" },
      { status: 202, headers: { "x-governance-request": "request-2" } },
    ));
    await accept(3, 4, 5);
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual([
      line(1, "Request accepted"), expect.stringMatching(/^Order #1002 \| Awaiting approval \| View approval request/),
      line(3, "Request accepted"), line(4, "Request accepted"), line(5, "Request accepted"),
    ]);
    expect(container.descendants().filter(n => n.tagName === "A").map(n => n.getAttribute("href"))).toContain("/approvals/request-2");
  });

  // The reply is to the last order, so these say what its row reads and that it is not sent again. They do not say whether a batch goes on after it.
  it.each([
    // lib/principal.ts routeSession(), and the proxy in app/api/admin/[...path]/route.ts.
    ["a 401", () => Response.json({ error: "Not signed in." }, { status: 401 }), unconfirmed("Not signed in.")],
    ["a 503", () => Response.json({ error: "Commerce engine is unreachable." }, { status: 503 }), unconfirmed("Commerce engine is unreachable.")],
    ["an unreadable 502", () => new Response("<html></html>", { status: 502 }), unconfirmed("Request failed (502)")],
    ["an unreadable 200", () => new Response("<html></html>", { status: 200 }), unconfirmed()],
  ])("reads %s as unconfirmed and does not send that order again", async (_what, reply, row) => {
    await showOrders();
    await confirmCapture();
    await accept(1, 2, 3, 4);
    await answer(4, reply());
    expect(requests()).toEqual(captureOf(1, 2, 3, 4, 5));
    expect(report()).toEqual([...allAccepted.slice(0, 4), row]);
  });

  it("clears the selection after a batch in which one order awaits approval and the rest are accepted", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1);
    await answer(1, Response.json({ status: "pending_approval", requestId: "request-2", level: 1, reason: "Needs an approver" }, { status: 202 }));
    await accept(3, 4, 5);
    expect(report()[1]).toContain("Awaiting approval");
    expect(selected()).toBe(0);
  });

  it.each([
    ["an error reply", () => answer(4, refused("Order is on hold"))],
    ["a lost reply", () => lose(4)],
  ])("reads the page again and moves focus to the report after %s", async (_what, end) => {
    // The DOM stand-in ignores focus(), so record it. The next frame is run by hand, after React has drawn the report.
    const focused: NodeShim[] = [];
    vi.spyOn(NodeShim.prototype, "focus").mockImplementation(function (this: NodeShim) { focused.push(this); });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) => frames.push(draw));
    await showOrders();
    await confirmCapture();
    await accept(1, 2, 3, 4);
    await end();
    await run(() => frames.forEach(draw => draw(0)));
    expect(page.refresh).toHaveBeenCalledTimes(1);
    expect(focused).toHaveLength(1);
    expect(focused[0]!.descendants().some(n => n.tagName === "SECTION" && n.getAttribute("aria-label") === "Capture payments")).toBe(true);
  });

  // These two hold today's behaviour, not a goal: after an error or a lost reply the orders already accepted stay ticked too.
  it("keeps the selection after an error reply", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1);
    await answer(1, refused("Order is on hold"));
    await accept(3, 4, 5);
    expect(selected()).toBe(5);
  });

  it("keeps the selection after a lost reply", async () => {
    await showOrders();
    await confirmCapture();
    await accept(1, 2);
    await lose(2);
    expect(selected()).toBe(5);
  });
});
