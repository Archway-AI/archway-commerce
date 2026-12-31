import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SessionData } from "../../src/lib/session.ts";

const calls: string[] = [];
let openUnfulfilledCount: number | undefined = 142;

vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: vi.fn(async (_session: SessionData, path: string) => {
    calls.push(path);
    if (path.startsWith("/products")) {
      return { ok: true, data: { products: [], pageInfo: { hasNextPage: false, nextCursor: null } } };
    }
    if (path === "/orders/summary?fields=open_unfulfilled") {
      return {
        ok: true,
        data: { openUnfulfilledCount },
      };
    }
    if (path.startsWith("/approvals/count")) {
      return { ok: true, data: { count: 3 } };
    }
    if (path.startsWith("/approvals")) {
      return { ok: true, data: { approvals: [] } };
    }
    return { ok: false, error: `unexpected path ${path}` };
  }),
}));

vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: vi.fn(async (): Promise<SessionData> => ({
    key: "cmk_test",
    exp: Date.now() + 60_000,
    sid: "session_test_1234567890",
    principal: {
      id: "person_1",
      name: "Sam Staff",
      kind: "person",
      role: "owner",
      orgId: "org_1",
      orgName: "Storybook Press (Shadow)",
      currency: "USD",
      via: "console",
      consoleStoreId: "store_shadow_1",
    },
  })),
}));

import { loadProducts } from "../../src/lib/reads.ts";
import AdminGroupLayout from "../../src/app/(admin)/layout.tsx";

const SESSION: SessionData = {
  key: "cmk_test",
  exp: Date.now() + 60_000,
  sid: "session_test_1234567890",
  principal: {
    id: "person_1",
    name: "Sam Staff",
    kind: "person",
    role: "owner",
    orgId: "org_1",
    orgName: "Fieldwork Goods",
    currency: "USD",
  },
};

describe("loadProducts default newest-first sort", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("passes sort=created_desc by default and preserves active filters", async () => {
    await loadProducts(SESSION, { status: "active", vendor: "Fieldwork" });
    expect(calls).toHaveLength(1);
    const url = new URL(`https://engine.test${calls[0]!}`);
    expect(url.pathname).toBe("/products");
    expect(url.searchParams.get("sort")).toBe("created_desc");
    expect(url.searchParams.get("status")).toBe("active");
    expect(url.searchParams.get("vendor")).toBe("Fieldwork");
    expect(url.searchParams.get("first")).toBe("20");
  });

  it("respects an explicit sort override from the caller", async () => {
    await loadProducts(SESSION, { sort: "created_asc", cursor: "01900000-0000-7000-8000-000000000001" });
    const url = new URL(`https://engine.test${calls[0]!}`);
    expect(url.searchParams.get("sort")).toBe("created_asc");
    expect(url.searchParams.get("after")).toBe("01900000-0000-7000-8000-000000000001");
  });
});

describe("AdminGroupLayout uncapped Orders badge", () => {
  beforeEach(() => {
    calls.length = 0;
    openUnfulfilledCount = 142;
  });

  it("reads /orders/summary?fields=open_unfulfilled and /approvals/count?status=pending and forwards counts and consoleStoreId to AdminShell", async () => {
    const element = await AdminGroupLayout({ children: null });
    expect(calls).toContain("/orders/summary?fields=open_unfulfilled");
    expect(calls).toContain("/approvals/count?status=pending");
    expect(calls.some((path) => path.includes("limit=50"))).toBe(false);
    expect(element.props.openOrdersCount).toBe(142);
    expect(element.props.pendingApprovalsCount).toBe(3);
    expect(element.props.consoleStoreId).toBe("store_shadow_1");
  });

  it("keeps an unavailable order count distinct from a known zero", async () => {
    openUnfulfilledCount = undefined;
    expect((await AdminGroupLayout({ children: null })).props.openOrdersCount).toBeUndefined();
  });

  it("passes zero for the Orders sidebar badge when openUnfulfilledCount is zero", async () => {
    openUnfulfilledCount = 0;
    const element = await AdminGroupLayout({ children: null });
    expect(element.props.openOrdersCount).toBe(0);
  });
});
