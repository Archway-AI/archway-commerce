import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { AdminShell, type AdminShellClientProps } from "../../src/components/admin-shell.tsx";
import * as commandSearch from "../../src/lib/command-search.ts";
import { commandsForRole, navForRole } from "../../src/lib/nav.ts";

const frame = vi.hoisted(() => vi.fn());
vi.mock("@archwayai/ui/frame", () => ({ AppFrame: frame }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  frame.mockClear();
});

const empty = {
  orders: [], products: [], customers: [], abandonedCheckouts: [], collections: [],
  giftCards: [], returns: [], inventoryTransfers: [], pages: [], articles: [],
};

type Result = { id: string; label: string; hint?: string; detail?: string };
function palette(respond: (url: string) => Response | Promise<Response>, context: Partial<AdminShellClientProps> = {}, element = {}) {
  const fetch = vi.fn(async (url: string) => respond(url));
  vi.stubGlobal("fetch", fetch);
  const props: AdminShellClientProps = {
    role: "agent", commands: commandsForRole("agent"), nav: navForRole("agent"),
    hasSettings: false, consoleSession: null, accountName: "Example",
    storeName: "Test store", storeAction: null, signOutAction: "/sign-out", children: null, ...context,
  };
  renderToStaticMarkup(createElement(AdminShell, props));
  vi.stubGlobal("document", { querySelector: () => element });
  const run: (q: string, signal: AbortSignal) => Promise<Result[]> = frame.mock.lastCall![0].search.groups[0].onSearchApp;
  return { fetch, search: (q: string, signal = new AbortController().signal) => run(q, signal) };
}

test("a failed read preserves valid rows in order and marks the first match without a new option", async () => {
  const { fetch, search } = palette(url => {
    if (url.includes("/customers?")) return new Response(null, { status: 503 });
    if (url.includes("/orders?")) return Response.json({ orders: [{ id: "1", number: 125, email: "test@example.test" }] });
    if (url.includes("/products?")) return Response.json({ products: [{ id: "2", title: "Zzxz" }] });
    return Response.json(empty);
  });
  const { signal } = new AbortController();
  const rows = await search("zzxz", signal);
  expect(rows.map(row => row.id)).toEqual(["order:1", "product:2"]);
  expect(rows[0]).toMatchObject({ label: "Order #125", detail: "test@example.test", hint: "Partial results" });
  expect(rows[1]?.hint).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(10);
  const options = { signal, headers: { accept: "application/json" } };
  expect(fetch).toHaveBeenCalledWith("/api/admin/customers?q=zzxz&first=5&redacted=false", options);
  expect(fetch).toHaveBeenCalledWith("/api/admin/gift-cards?q=zzxz&first=5", options);
});

test("explains the first-page limit without adding a result or repeating reads", async () => {
  const returns = Array.from({ length: 50 }, (_, index) => ({ id: String(index), name: `zzfound ${index}` }));
  const { fetch, search } = palette(() => Response.json({ ...empty, returns }));
  const options = frame.mock.lastCall![0].search;
  expect(options.label).toBe("Search Commerce");
  expect(options.groups).toHaveLength(1);
  expect(options.groups[0].heading).toBe("Commerce search · First 50 each for returns, transfers, pages and posts");
  expect(options.onSearchApp).toBeUndefined();
  expect(await search("zzabsent")).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(9);
  const matches = await search("zzfound");
  expect(matches.map(row => row.id)).toEqual(["Returns:0", "Returns:1", "Returns:2", "Returns:3", "Returns:4"]);
  expect(matches.every(row => !row.hint)).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(14);
  const paths = fetch.mock.calls.map(([path]) => path);
  for (const path of ["returns?first=50", "inventory/transfers?limit=50", "pages?first=50", "articles?first=50"]) {
    expect(paths.filter(url => url === `/api/admin/${path}`)).toHaveLength(1);
  }
});

test("a filtered empty result stays empty, and short queries start no reads", async () => {
  const { fetch, search } = palette(() => Response.json({
    ...empty, customers: [{ id: "1", redacted: true }], returns: [{ id: "2", name: "Other" }],
  }));
  await search("");
  await search("z");
  expect(fetch).not.toHaveBeenCalled();
  expect(await search("zzxyz")).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(9);
  expect(fetch.mock.calls.some(([url]) => url.includes("/gift-cards?"))).toBe(false);
});

test.each(["http", "json", "shape", "transport"])("no matching rows with %s failure rejects for the frame, then recovers", async mode => {
  let broken = true;
  const { search } = palette(url => {
    if (broken && url.includes("/orders?")) {
      if (mode === "http") return new Response(null, { status: 503 });
      if (mode === "json") return new Response("{");
      if (mode === "shape") return Response.json({ orders: {} });
      throw new Error("synthetic connection error");
    }
    return Response.json(empty);
  });
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  broken = false;
  expect(await search("zzxz")).toEqual([]);
});

test("a partial recent page keeps useful matches and a warning for a different query", async () => {
  const { search, fetch } = palette(url => url.includes("/pages?")
    ? Response.json({ pages: [null, { id: "p", title: "zzxz" }] }) : Response.json(empty));
  expect(await search("zzxz")).toMatchObject([{ label: "zzxz", hint: "Partial results" }]);
  await expect(search("zzxyz")).rejects.toThrow("Search incomplete");
  expect(fetch.mock.calls.filter(([url]) => url.includes("/pages?"))).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(15);
});

test("malformed individual records do not replace valid records or offer broken destinations", async () => {
  const { search } = palette(() => Response.json({
    ...empty, orders: [{ id: "missing" }, { id: "1", number: 101 }], products: [{ id: "bad", title: 4 }],
    customers: [{ id: "broken", firstName: 1 }, { id: "2", firstName: "Example" }],
    abandonedCheckouts: [{ id: "bad" }], collections: [{ id: "3", title: "Zzxz" }],
  }));
  const rows = await search("zzxz");
  expect(rows.map(row => row.id)).toEqual(["order:1", "customer:2", "Collections:3"]);
  expect(rows[0]?.hint).toBe("Partial results");
});

test("navigation remains usable when every record read fails, and an aborted query stays silent", async () => {
  const controller = new AbortController();
  let abort = false;
  const { search } = palette(() => {
    if (abort) controller.abort();
    return new Response(null, { status: 503 });
  });
  const rows = await search("orders");
  expect(rows.some(row => row.label === "Orders")).toBe(true);
  expect(rows[0]?.hint).toBe("Partial results");
  abort = true;
  expect(await search("orders", controller.signal)).toEqual([]);
  expect(controller.signal.aborted).toBe(true);
});

test("retrying the exact failed query reloads only incomplete first pages, retaining healthy and empty pages", async () => {
  let pages = 0;
  const { search, fetch } = palette(url => {
    if (url.includes("/pages?")) {
      pages++;
      if (pages === 1) return new Response(null, { status: 503 });
      return Response.json({ pages: [{ id: "p1", title: "zzxz" }] });
    }
    if (url.includes("/returns?")) return Response.json({ returns: [{ id: "r1", name: "qqzz" }] });
    return Response.json(empty);
  });
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  expect(pages).toBe(1);
  const recovered = await search("zzxz");
  expect(recovered.map(row => row.id)).toEqual(["Pages:p1"]);
  expect(recovered[0]?.hint).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(17);
  expect((await search("qqzz")).map(row => row.id)).toEqual(["Returns:r1"]);
  expect(fetch).toHaveBeenCalledTimes(23);
  for (const path of ["returns", "articles", "inventory/transfers"]) {
    expect(fetch.mock.calls.filter(([url]) => url.includes("/" + path + "?"))).toHaveLength(1);
  }
  expect(pages).toBe(2);
});

test("partial matches, edits, clearing, and cancelled keystrokes do not retry shared pages", async () => {
  let pages = 0;
  const { search } = palette(url => {
    if (url.includes("/pages?")) {
      pages++;
      return Response.json({ pages: [{ id: "p", title: "qqzz" }, null] });
    }
    return Response.json(empty);
  });
  expect(await search("qqzz")).toMatchObject([{ label: "qqzz", hint: "Partial results" }]);
  expect(await search("qqzz")).toMatchObject([{ label: "qqzz", hint: "Partial results" }]);
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  await expect(search(" zzxz")).rejects.toThrow("Search incomplete");
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  const cleared = await search("");
  expect(cleared.some(row => row.hint || row.id === "Pages:p")).toBe(false);
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  const controller = new AbortController();
  const intermediate = search("zzx", controller.signal);
  controller.abort();
  expect(await intermediate).toEqual([]);
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  expect(pages).toBe(1);
});

test("a failed retry stays retryable and a malformed page can recover without losing zero matches", async () => {
  let reads = 0;
  const { search } = palette(url => {
    if (url.includes("/articles?") && ++reads <= 2) return Response.json({ articles: [null] });
    return Response.json(empty);
  });
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  expect(reads).toBe(1);
  await expect(search("zzxz")).rejects.toThrow("Search incomplete");
  expect(reads).toBe(2);
  expect(await search("zzxz")).toEqual([]);
  expect(await search("zzxz")).toEqual([]);
  expect(reads).toBe(3);
});

test("a reopened menu starts clean even with identical input", async () => {
  let pages = 0;
  const { search } = palette(url => {
    if (url.includes("/pages?") && ++pages === 1) return Response.json({ pages: [{ id: "p", title: "zzxz" }, null] });
    return Response.json(empty);
  });
  expect(await search("zzxz")).toMatchObject([{ label: "zzxz", hint: "Partial results" }]);
  const next = {};
  vi.stubGlobal("document", { querySelector: () => next });
  expect(await search("zzxz")).toEqual([]);
  expect(pages).toBe(2);
});

test("same menu with a new store, organization or role drops old matches, including late responses", async () => {
  // Share the mounted shell's search function across these synthetic prop updates.
  const start = commandSearch.createPaletteSearch();
  vi.spyOn(commandSearch, "createPaletteSearch").mockReturnValue(start);
  const element = {};
  const context = { consoleSession: "sample:a", consoleStoreId: "one" };
  const sample = (id: string) => (url: string) => Response.json(url.includes("/pages?")
    ? { pages: [{ id, title: "zzxz" }] } : empty);
  const initial = palette(sample("first"), context, element);
  expect((await initial.search("zzxz")).map(row => row.id)).toEqual(["Pages:first"]);
  const store = palette(sample("second"), { ...context, consoleStoreId: "two" }, element);
  expect((await store.search("zzxz")).map(row => row.id)).toEqual(["Pages:second"]);
  const org = { ...context, consoleStoreId: "two", consoleSession: "other:a" };
  let finish!: (response: Response) => void;
  let notify!: () => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const started = new Promise<void>(resolve => { notify = resolve; });
  const switching = palette(url => {
    if (url.includes("/pages?")) {
      notify();
      return pending;
    }
    return Response.json(empty);
  }, org, element);
  const delayed = switching.search("zzxz");
  await started;
  const role = palette(sample("third"), { ...org, role: "staff" }, element);
  expect((await role.search("zzxz")).map(row => row.id)).toEqual(["Pages:third"]);
  finish(Response.json({ pages: [{ id: "late", title: "zzxz" }] }));
  expect(await delayed).toEqual([]);
  expect((await role.search("zzxz")).map(row => row.id)).toEqual(["Pages:third"]);
});
