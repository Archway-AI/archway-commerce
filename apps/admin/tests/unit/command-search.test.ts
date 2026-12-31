import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";
import { loadRecentRecords, mapCustomerResults, mapOrderResults, mapProductResults, mergeCommandEntries, searchLiveRecords } from "../../src/lib/command-search.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("command search", () => {
  it("formats orders, products, and non-redacted customers cleanly", () => {
    expect(mapOrderResults([
      { id: "o1", number: 1042, customerName: "Ada Lovelace", email: "ada@example.com", currency: "USD", totals: { totalMinor: "4250" } },
    ])).toEqual([
      { id: "order:o1", label: "Order #1042", subtitle: "Ada Lovelace · $42.50", href: "/orders/1042", group: "Orders" },
    ]);
    expect(mapProductResults([
      { id: "p1", title: "Stoneware Mug", status: "active", vendor: "Fieldwork Goods" },
    ])).toEqual([
      { id: "product:p1", label: "Stoneware Mug", subtitle: "Active · Fieldwork Goods", href: "/products/p1", group: "Products" },
    ]);
    expect(mapCustomerResults([
      { id: "c1", firstName: "Grace", lastName: "Hopper", email: "grace@example.com", redacted: false },
      { id: "c2", firstName: "Gone", email: "gone@example.com", redacted: true },
    ])).toEqual([
      { id: "customer:c1", label: "Grace Hopper", subtitle: "grace@example.com", href: "/customers/c1", group: "Customers" },
    ]);
  });

  it("offers create actions when the search is empty", () => {
    const create = { id: "create", label: "Create discount", href: "/discounts/new", group: "Create" };
    const page = { id: "all", label: "Discounts", href: "/discounts", group: "Pages" };
    expect(mergeCommandEntries([page, create], [], " ")).toEqual([{ ...create, group: "Do" }]);
  });

  it("places live records ahead of matching pages when query has 2+ chars", () => {
    const statics = [
      { id: "orders", label: "Orders", href: "/orders", group: "Pages" },
      { id: "products", label: "Products", href: "/products", group: "Pages" },
    ];
    const live = [{ id: "order:o1", label: "Order #1042", href: "/orders/1042", group: "Orders" }];
    expect(mergeCommandEntries(statics, live, "ord").map((e) => e.id)).toEqual(["order:o1", "orders"]);
    expect(mergeCommandEntries(statics, live, "o").map((e) => e.id)).toEqual(["orders", "products"]);
  });

  it("uses only supported Admin reads for recent records and typed searches", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      paths.push(url.split("?")[0]!);
      return Response.json(url.startsWith("/api/admin/returns?")
        ? { returns: [{ id: "r1", name: "R123" }] }
        : {});
    });
    const results = await searchLiveRecords("R123", new AbortController().signal, loadRecentRecords());
    expect(results).toContainEqual(expect.objectContaining({ label: "R123", href: "/returns/r1" }));
    for (const path of paths) {
      expect(path).toMatch(/^\/api\/admin\//);
      const route = path.slice("/api/admin/".length).split("/");
      for (const role of ["owner", "staff", "agent"]) {
        expect(proxyPathProblem(route, "GET", role), path).toBeNull();
      }
    }
  });

  it("queries orders, products, and customers in parallel and tolerates forbidden entity reads", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/orders?")) return Response.json({ orders: [{ id: "o1", number: 1001, email: "a@b.co", currency: "USD", totals: { totalMinor: "1000" } }] });
      if (url.includes("/products?")) return new Response("forbidden", { status: 403 });
      if (url.includes("/customers?")) return Response.json({ customers: [{ id: "c1", firstName: "Ada", email: "a@b.co" }] });
      return new Response("not found", { status: 404 });
    }));
    const results = await searchLiveRecords("ada", new AbortController().signal);
    expect(results.map((r) => r.id)).toEqual(["order:o1", "customer:c1"]);
  });
});

it("offers only available creation actions before typing", () => {
  const create = { id: "new", href: "/products/new", label: "Add product", group: "Create" };
  const page = { id: "home", href: "/", label: "Home", group: "Pages" };
  expect(mergeCommandEntries([page, create], [], " ")).toEqual([{ ...create, group: "Do" }]);
});

it("empty search groups start actions under Do, while typed searches keep their kinds", () => {
  const actions = [{ id: "create", label: "Create order", group: "Create", href: "/drafts/new" }];
  expect(mergeCommandEntries(actions, [], " ")).toEqual([{ ...actions[0], group: "Do" }]);
  expect(mergeCommandEntries(actions, [], "order")).toEqual(actions);
});
