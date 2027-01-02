import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexTable } from "../../src/components/index-table.tsx";
import { DocShim, NodeShim } from "./dom-shim.ts";

const state = vi.hoisted(() => ({
  answer: vi.fn(),
  refresh: vi.fn(),
  confirm: vi.fn<() => void>(),
  menu: new Map<string, () => void>(),
}));

vi.mock("../../src/components/governed-notice.tsx", async original => ({
  ...await original<typeof import("../../src/components/governed-notice.tsx")>(),
  callAdminApi: state.answer,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: state.refresh }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children),
}));
vi.mock("../../src/components/ui/dialog.tsx", () => ({
  ConfirmDialog: ({ onConfirm }: { onConfirm: () => void }) => {
    state.confirm.mockImplementation(onConfirm);
    return "Confirmation open";
  },
}));
vi.mock("../../src/components/ui/button.tsx", () => ({
  Button: ({ children }: { children: ReactNode }) => createElement("button", null, children),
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
      if (!disabled) state.menu.set(Array.isArray(children) ? children.join("") : String(children), onSelect);
      return null;
    },
  };
});

let root: ReturnType<typeof createRoot>;
let container: NodeShim;
const action = "Erase personal data";
const done = { ok: true, pending: null };
const rowIds = ["first", "second", "third"];

beforeEach(() => {
  state.answer.mockReset();
  state.refresh.mockReset();
  state.confirm.mockReset();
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
  root = createRoot(container as unknown as Element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function renderPage(ids: string[], scope = "initial") {
  state.menu.clear();
  await act(async () => root.render(createElement(IndexTable, {
    key: scope, staffId: "synthetic", resource: "customers", params: {}, views: [],
    columns: [{ key: "name", label: "Name" }],
    rows: ids.map(id => ({ id, cells: { name: id } })),
    selectAllConfig: { listPath: "/customers", responseKey: "customers" },
    bulkActions: [{
      label: action, action: "cm.customers.redact", path: "/synthetic/{id}",
      confirm: "Confirm {n}?", overflow: true, method: "POST",
    }],
    empty: { icon: "customers", text: "None" },
  })));
}

function selected() {
  return container.descendants().filter(n => n.tagName === "TR" && n.getAttribute("data-selected") === "true")
    .map(n => n.textContent);
}

async function prepare() {
  await renderPage(rowIds);
  await act(async () => state.menu.get("Select this page (3)")!());
  await act(async () => state.menu.get(action)!());
  expect(container.textContent).toContain("Confirmation open");
}

describe("Customer results after list refresh", () => {
  it("retains the refusal and only the surviving page selection, then forgets both outside the scope", async () => {
    state.answer.mockResolvedValueOnce(done).mockResolvedValueOnce(done)
      .mockResolvedValueOnce({ ok: false, error: "An order is pending." });
    await prepare();
    await act(async () => state.confirm());
    expect(state.refresh).toHaveBeenCalledTimes(1);
    await renderPage(["third", "incoming"]);
    expect(container.textContent).toContain("1 of 3 failed: An order is pending.");
    expect(selected()).toEqual(["third"]);
    await renderPage(["third", "incoming"], "different-store");
    expect(selected()).toEqual([]);
    expect(container.textContent).not.toContain("An order is pending.");
    expect(state.answer.mock.calls.map(([path]) => path)).toEqual(rowIds.map(id => "/synthetic/" + id));
  });

  it("keeps the approval link after two erasures and one approval request", async () => {
    state.answer.mockResolvedValueOnce(done).mockResolvedValueOnce(done)
      .mockResolvedValueOnce({ ok: false, pending: { requestId: "review-3", reason: "Review needed" } });
    await prepare();
    await act(async () => state.confirm());
    await renderPage(["third"]);
    expect(container.textContent).toContain("Needs approval from an owner");
    expect(container.descendants().some(n => n.getAttribute("href") === "/approvals/review-3")).toBe(true);
    expect(selected()).toEqual([]);
    expect(state.answer).toHaveBeenCalledTimes(3);
  });

  it("keeps the lost-response warning even when the page empties, without retrying", async () => {
    state.answer.mockResolvedValueOnce(done).mockRejectedValueOnce(Error("no reply"));
    await prepare();
    await act(async () => state.confirm());
    await renderPage([]);
    expect(container.textContent).toContain("Check the list before you try again");
    expect(container.textContent).not.toContain("done.");
    expect(state.answer).toHaveBeenCalledTimes(2);
  });

  it("does not carry a late refusal across a change of staff or store", async () => {
    let resolve!: (reply: unknown) => void;
    state.answer.mockResolvedValueOnce(done).mockResolvedValueOnce(done)
      .mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await prepare();
    await act(async () => state.confirm());
    expect(state.answer).toHaveBeenCalledTimes(3);
    await renderPage(["third"], "other-operator");
    await act(async () => resolve({ ok: false, error: "Prior result" }));
    expect(container.textContent).not.toContain("Prior result");
    expect(selected()).toEqual([]);
    expect(state.answer).toHaveBeenCalledTimes(3);
  });

  it("drops a store-wide selection and its open confirmation before showing new rows", async () => {
    state.answer.mockResolvedValueOnce({ ok: true, data: { customers: [{ id: "other" }] } });
    await renderPage(rowIds);
    await act(async () => state.menu.get("Select all matching in store")!());
    await act(async () => state.menu.get(action)!());
    expect(container.textContent).toContain("Confirmation open");
    await renderPage(["third", "new"]);
    expect(container.textContent).not.toContain("Confirmation open");
    expect(selected()).toEqual([]);
    expect(state.menu.has(action)).toBe(false);
    expect(state.answer).toHaveBeenCalledTimes(1);
    expect(state.answer.mock.calls[0]?.[1]).toEqual({ method: "GET" });
  });

  it("ignores a late selection response after a changed page", async () => {
    let resolve!: (reply: unknown) => void;
    state.answer.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await renderPage(rowIds);
    await act(async () => state.menu.get("Select all matching in store")!());
    await renderPage(["incoming"]);
    await act(async () => resolve({ ok: true, data: { customers: [{ id: "other" }] } }));
    expect(selected()).toEqual([]);
    expect(state.menu.has(action)).toBe(false);
    expect(state.answer).toHaveBeenCalledTimes(1);
  });
});
