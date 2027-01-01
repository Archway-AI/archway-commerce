import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IndexTable } from "../../src/components/index-table.tsx";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import { readStoreSelection } from "../../src/lib/index-selection.ts";

const config = { listPath: "/customers", responseKey: "customers", query: { redacted: "false", tag: "two words" } };
const initial = [{ id: "first", version: 2 }];
const response = (ids: string[], nextCursor: string | null = null) => ({
  ok: true, error: null, data: { customers: ids.map(id => ({ id, version: 2 })), pageInfo: { nextCursor } },
});
function deferred() {
  let resolve!: (value: ReturnType<typeof response>) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<ReturnType<typeof response>>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  read: vi.fn<(path: string) => Promise<unknown>>(),
  menu: new Map<string, () => void>(),
}));
vi.mock("../../src/components/governed-notice.tsx", () => ({
  callAdminApi: (path: string, options: unknown) => {
    expect(options).toEqual({ method: "GET" });
    return state.read(path);
  },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../src/components/ui/dropdown-menu.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return {
    DropdownMenu: contents, DropdownMenuContent: contents, DropdownMenuTrigger: contents,
    DropdownMenuCheckboxItem: () => null,
    DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect: () => void }) => {
      state.menu.set(Array.isArray(children) ? children.join("") : String(children), onSelect);
      return null;
    },
  };
});

beforeEach(() => { state.read.mockReset(); state.menu.clear(); });

describe("Matching customer selection", () => {
  it.each(["Unselect all", "Select this page (1)"])("cancels a pending store read on %s", async label => {
    const waiting = deferred();
    state.read.mockReturnValue(waiting.promise);
    renderToStaticMarkup(createElement(TooltipProvider, null, createElement(IndexTable, {
      resource: "customers", staffId: "staff", params: {}, views: [], selectAllConfig: config,
      columns: [{ key: "name", label: "Name" }], rows: [{ id: "first", cells: { name: "Sample" } }],
      selectionLinks: [{ label: "Bulk edit", action: "cm.customer.update", href: "/customers/bulk" }],
      empty: { icon: "customers", text: "None" },
    })));
    state.menu.get("Select all matching in store")!();
    expect(state.read).toHaveBeenCalledTimes(1);
    state.menu.get(label)!();
    waiting.resolve(response(["stale"], "next"));
    await waiting.promise;
    await Promise.resolve();
    expect(state.read).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "rejection"])("discards a late %s and allows a new selection in the same view", async kind => {
    const waiting = deferred();
    const read = vi.fn(() => waiting.promise);
    const older = new AbortController();
    const stale = readStoreSelection(config, initial, older.signal, read);
    older.abort();
    const next = deferred();
    const fresh = readStoreSelection(config, initial, new AbortController().signal, () => next.promise);
    if (kind === "success") waiting.resolve(response(["stale"], "next"));
    else waiting.reject(Error("stale error"));
    expect(await stale).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    next.resolve(response(["current"]));
    expect(await fresh).toEqual({ items: [...initial, { id: "current", version: 2 }], capped: false });
  });

  it("retains filters, versions, the 100 item cap and duplicate protection", async () => {
    const read = vi.fn<(path: string) => Promise<ReturnType<typeof response>>>()
      .mockResolvedValueOnce(response(["first", "second"], "next"))
      .mockResolvedValueOnce(response(Array.from({ length: 100 }, (_, i) => String(i)), "later"));
    const selected = await readStoreSelection(config, initial, new AbortController().signal, read);
    expect(read.mock.calls).toEqual([
      ["/customers?limit=100&redacted=false&tag=two+words"],
      ["/customers?limit=100&redacted=false&tag=two+words&cursor=next"],
    ]);
    expect(selected).toMatchObject({ capped: true });
    if (!selected || !("items" in selected)) throw Error("missing selection");
    expect(selected.items).toHaveLength(100);
    expect(selected.items.slice(0, 2)).toEqual([...initial, { id: "second", version: 2 }]);
  });

  it("keeps active failures visible and does not commit a partial result", async () => {
    const read = vi.fn().mockResolvedValueOnce(response(["old"], "next")).mockRejectedValueOnce(Error());
    expect(await readStoreSelection(config, initial, new AbortController().signal, read))
      .toEqual({ error: "Could not load matching items across pages." });
  });
});
