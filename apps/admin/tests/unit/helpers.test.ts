import { describe, expect, it } from "vitest";
import { buildEnforcedCsp } from "../../src/lib/csp.ts";
import {
  canDecideApproval,
  formatMoney,
  isTodayUtc,
  linkedSubscriptionsForOrder,
  paginate,
} from "../../src/lib/format.ts";
import { breadcrumbsForPath, commandsForRole, navForRole } from "../../src/lib/nav.ts";
import {
  buildReportQueryString,
  formatDeltaPercent,
  formatPercent,
  resolveCompareOption,
  resolveDateRange,
  resolveIntervalOption,
} from "../../src/lib/analytics-helpers.ts";
import { isSameOriginRequest } from "../../src/lib/same-origin.ts";
import {
  SESSION_TTL_SECONDS,
  sealSession,
  sessionCookieOptions,
  unsealSession,
  type Principal,
} from "../../src/lib/session.ts";

const SAMPLE_PRINCIPAL: Principal = {
  id: "01950000-0000-7000-8000-000000000001",
  name: "Olive Owner",
  kind: "person",
  role: "owner",
  orgId: "01950000-0000-7000-8000-000000000099",
  orgName: "Archway Goods",
  currency: "USD",
};

describe("session sealing & cookie policy", () => {
  const secret = "unit-test-session-secret-32-bytes";

  it("seals and unseals a session with a 12-hour TTL", () => {
    const now = 1_765_000_000_000;
    const token = sealSession({ key: "cmk_test_secret_key", principal: SAMPLE_PRINCIPAL }, now, secret);
    expect(token).not.toContain("cmk_test_secret_key");

    const unsealed = unsealSession(token, now + 60_000, secret);
    expect(unsealed).toEqual({
      key: "cmk_test_secret_key",
      principal: SAMPLE_PRINCIPAL,
      exp: now + SESSION_TTL_SECONDS * 1000,
      sid: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
    });
    expect(unsealSession(sealSession({ key: "cmk_test_secret_key", principal: SAMPLE_PRINCIPAL }, now, secret), now, secret)?.sid).not.toBe(unsealed?.sid);
  });

  it("rejects tampered tokens, wrong secrets, and expired sessions", () => {
    const now = 1_765_000_000_000;
    const token = sealSession({ key: "cmk_test_secret_key", principal: SAMPLE_PRINCIPAL }, now, secret);
    const [iv, tag, data] = token.split(".");
    const suffix = data!.endsWith("AA") ? "BB" : "AA";
    const tampered = `${iv}.${tag}.${data!.slice(0, -2)}${suffix}`;

    expect(tampered).not.toBe(token);
    expect(unsealSession(tampered, now + 1000, secret)).toBeNull();
    expect(unsealSession(token, now + 1000, "wrong-secret")).toBeNull();
    expect(unsealSession(token, now + SESSION_TTL_SECONDS * 1000, secret)).toBeNull();
    expect(unsealSession("not.a.valid.token", now, secret)).toBeNull();
    expect(unsealSession(undefined, now, secret)).toBeNull();
  });

  it("sets HttpOnly, Secure, SameSite=Lax and 12h maxAge by default", () => {
    const opts = sessionCookieOptions();
    expect(opts.httpOnly).toBe(true);
    expect(opts.secure).toBe(true);
    expect(opts.sameSite).toBe("lax");
    expect(opts.maxAge).toBe(12 * 60 * 60);
    expect(opts.path).toBe("/");
  });
});

describe("role-filtered shell nav, commands, and breadcrumbs", () => {
  const topIds = (role: "owner" | "staff" | "agent") =>
    navForRole(role).flatMap((g) => g.items.map((i) => i.id));
  const allIds = (role: "owner" | "staff" | "agent") =>
    navForRole(role).flatMap((g) => g.items.flatMap((i) => [i.id, ...(i.children ?? []).map((c) => c.id)]));

  it("lists the main sidebar items in navigation order", () => {
    const main = navForRole("owner")[0]!;
    expect(main.items.map((i) => i.label)).toEqual([
      "Home",
      "Orders",
      "Products",
      "Customers",
      "Marketing",
      "Discounts",
      "Content",
      "Markets",
      "Finance",
      "Analytics",
    ]);
  });

  it("nests sidebar links under their parents", () => {
    const main = navForRole("owner")[0]!;
    const kids = (label: string) => main.items.find((i) => i.label === label)?.children?.map((c) => c.label);
    expect(kids("Orders")).toEqual(["Drafts", "Abandoned checkouts", "Returns", "Payments check"]);
    expect(kids("Products")).toEqual(["Collections", "Inventory", "Gift cards", "Subscriptions", "Bundles"]);
    expect(kids("Customers")).toEqual(["Segments"]);
    expect(kids("Content")).toEqual(["Pages", "Blog posts", "Landing pages", "Menus", "Metaobjects", "Files", "URL redirects"]);
    expect(kids("Analytics")).toEqual(["Reports"]);
  });

  it("gives every top-level sidebar item a distinct lucide icon name", () => {
    const topItems = navForRole("owner").flatMap((g) => g.items);
    const icons = topItems.map((i) => i.icon);
    expect(icons.every((ic) => typeof ic === "string" && ic.length > 0)).toBe(true);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("gives every nav entry a unique id and a unique href", () => {
    const entries = navForRole("owner").flatMap((g) => g.items.flatMap((i) => [i, ...(i.children ?? [])]));
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
    expect(new Set(entries.map((e) => e.href)).size).toBe(entries.length);
  });

  it("keeps one Settings entry for people and gives agents direct access to Approvals", () => {
    const ids = allIds("owner");
    for (const id of ["settings", "reports", "orders", "inventory"]) expect(ids).toContain(id);
    expect(ids).not.toContain("settings-users");
    expect(ids).not.toContain("settings-approvals");
    expect(navForRole("owner").map((g) => g.group)).not.toContain("Governance");
    expect(allIds("staff")).not.toContain("settings-users");
    expect(allIds("staff")).toContain("settings");
    expect(allIds("agent")).not.toContain("settings-users");
    expect(allIds("agent")).not.toContain("settings");
    expect(topIds("agent")).toContain("orders");
    expect(allIds("agent")).toContain("approvals");
  });

  it("filters command palette entries by role", () => {
    expect(commandsForRole("owner").some((c) => c.id === "cmd-tax-settings")).toBe(true);
    expect(commandsForRole("staff").some((c) => c.id === "cmd-tax-settings")).toBe(true);
    expect(commandsForRole("agent").some((c) => c.id === "cmd-tax-settings")).toBe(false);
  });

  it("builds breadcrumbs with hrefs on ancestors only", () => {
    expect(breadcrumbsForPath("/")).toEqual([{ label: "Home" }]);
    expect(breadcrumbsForPath("/orders/1001")).toEqual([
      { label: "Home", href: "/" },
      { label: "Orders", href: "/orders" },
      { label: "1001" },
    ]);
    expect(breadcrumbsForPath("/content/blog-posts")).toEqual([
      { label: "Home", href: "/" },
      { label: "Content", href: "/content" },
      { label: "Blog posts" },
    ]);
  });

  it("labels the notification pages", () => {
    expect(breadcrumbsForPath("/settings/notifications/customer").map((c) => c.label)).toEqual(["Home", "Settings", "Notifications", "Customer notifications"]);
    expect(breadcrumbsForPath("/settings/notifications/staff").map((c) => c.label)).toEqual(["Home", "Settings", "Notifications", "Staff notifications"]);
  });

  it("labels the settings areas and never shows an id as a crumb", () => {
    expect(breadcrumbsForPath("/settings/custom-data/metafields/products/0197c0de-1234-7abc-8def-0123456789ab")).toEqual([
      { label: "Home", href: "/" },
      { label: "Settings", href: "/settings" },
      { label: "Metafields and metaobjects", href: "/settings/custom-data" },
      { label: "Metafield definitions", href: "/settings/custom-data/metafields" },
      { label: "Products", href: "/settings/custom-data/metafields/products" },
      { label: "Details" },
    ]);
  });
});

describe("domain helpers: money, pagination, four-eyes approvals, subscription linkage", () => {
  it("formats minor units as currency", () => {
    expect(formatMoney("4999", "USD")).toBe("$49.99");
    expect(formatMoney(0, "USD")).toBe("$0.00");
    expect(formatMoney(null, "USD")).toBe("—");
  });

  it("paginates lists safely across boundaries", () => {
    const items = Array.from({ length: 35 }, (_, i) => i + 1);
    const p1 = paginate(items, 1, 15);
    expect(p1.items).toHaveLength(15);
    expect(p1.hasPrev).toBe(false);
    expect(p1.hasNext).toBe(true);
    expect(p1.totalPages).toBe(3);

    const pLast = paginate(items, 99, 15);
    expect(pLast.page).toBe(3);
    expect(pLast.items).toHaveLength(5);
    expect(pLast.hasPrev).toBe(true);
    expect(pLast.hasNext).toBe(false);
  });

  it("enforces the four-eyes rule on approvals", () => {
    const req = { status: "pending", requester: { id: "staff-1" } };
    expect(canDecideApproval({ id: "owner-1", kind: "person", role: "owner" }, req)).toEqual({ allowed: true });

    const selfCheck = canDecideApproval({ id: "staff-1", kind: "person", role: "staff" }, req);
    expect(selfCheck.allowed).toBe(false);

    const agentCheck = canDecideApproval({ id: "agent-1", kind: "agent", role: "agent" }, req);
    expect(agentCheck.allowed).toBe(false);

    const decidedCheck = canDecideApproval(
      { id: "owner-1", kind: "person", role: "owner" },
      { ...req, status: "executed" },
    );
    expect(decidedCheck.allowed).toBe(false);
  });

  it("detects orders that created or renewed a subscription contract", () => {
    const originMatch = linkedSubscriptionsForOrder(
      { id: "ord-1", attributes: [] },
      [{ id: "sub-1", originOrderId: "ORD-1", status: "active" }],
    );
    expect(originMatch).toEqual({ hasSubscription: true, contractIds: ["sub-1"] });

    const renewalMatch = linkedSubscriptionsForOrder(
      { id: "ord-2", attributes: [{ key: "subscription_renewal_contract_id", value: "sub-2" }] },
      [],
    );
    expect(renewalMatch).toEqual({ hasSubscription: true, contractIds: ["sub-2"] });

    const plainOrder = linkedSubscriptionsForOrder({ id: "ord-3", attributes: [] }, [
      { id: "sub-1", originOrderId: "ord-1", status: "active" },
    ]);
    expect(plainOrder).toEqual({ hasSubscription: false, contractIds: [] });
  });

  it("checks whether an ISO timestamp falls on today UTC", () => {
    const now = new Date("2026-12-06T18:00:00Z");
    expect(isTodayUtc("2026-12-06T00:05:00Z", now)).toBe(true);
    expect(isTodayUtc("2026-12-05T23:59:59Z", now)).toBe(false);
  });
});

describe("CSP and same-origin protection", () => {
  it("restricts framing, objects and forms", () => {
    const enforced = buildEnforcedCsp({ nonce: "test", dev: false });
    expect(enforced).toContain("frame-ancestors 'none'");
    expect(enforced).toContain("object-src 'none'");
    expect(enforced).toContain("form-action 'self'");
  });

  it.each([false, true])("permits eval only in development (dev=%s)", dev => {
    const scriptSrc = buildEnforcedCsp({ nonce: "test", dev }).split("; ").find(d => d.startsWith("script-src "));
    expect(scriptSrc).toBe(`script-src 'self' 'nonce-test' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`);
  });

  it("accepts same-origin requests and blocks cross-site requests", () => {
    const same = new Request("http://127.0.0.1:3713/api/auth/sign-out", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3713",
        origin: "http://127.0.0.1:3713",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(isSameOriginRequest(same)).toBe(true);

    const crossSite = new Request("http://127.0.0.1:3713/api/auth/sign-out", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3713",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(isSameOriginRequest(crossSite)).toBe(false);

    const mismatchOrigin = new Request("http://127.0.0.1:3713/api/admin/products", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3713",
        origin: "http://127.0.0.1:9999",
      },
    });
    expect(isSameOriginRequest(mismatchOrigin)).toBe(false);
  });
});

describe("analytics helpers: date presets, comparison, interval, and formatting", () => {
  const fixedNow = new Date("2026-12-07T15:00:00Z");

  it("resolves preset and custom date ranges cleanly", () => {
    const midnight = new Date("2026-03-09T01:00:00Z");
    expect(resolveDateRange({ preset: "7d" }, midnight, "America/Chicago")).toEqual({
      preset: "7d", from: "2026-03-02", to: "2026-03-08",
    });
    expect(resolveDateRange({}, fixedNow)).toEqual({ preset: "30d", from: "2026-11-08", to: "2026-12-07" });
    expect(resolveDateRange({ preset: "7d" }, fixedNow)).toEqual({ preset: "7d", from: "2026-12-01", to: "2026-12-07" });
    expect(resolveDateRange({ preset: "today" }, fixedNow)).toEqual({ preset: "today", from: "2026-12-07", to: "2026-12-07" });
    expect(resolveDateRange({ from: "2026-12-01", to: "2026-12-07" }, fixedNow)).toEqual({
      preset: "custom",
      from: "2026-12-01",
      to: "2026-12-07",
    });
  });

  it("resolves compare options, intervals, and query strings", () => {
    expect(resolveCompareOption(undefined)).toBe("previous_period");
    expect(resolveCompareOption("previous_year")).toBe("previous_year");
    expect(resolveCompareOption("none")).toBe("none");
    expect(resolveIntervalOption(undefined, "2026-12-01", "2026-12-07")).toBe("day");
    expect(resolveIntervalOption(undefined, "2026-10-01", "2026-12-07")).toBe("week");
    expect(resolveIntervalOption(undefined, "2026-01-01", "2026-12-07")).toBe("month");
    expect(buildReportQueryString({ from: "2026-12-01", to: "2026-12-07", interval: "day" })).toBe(
      "?from=2026-12-01&to=2026-12-07&interval=day",
    );
  });

  it("formats percentages and comparison deltas", () => {
    expect(formatPercent(0.3333)).toBe("33.3%");
    expect(formatPercent(null)).toBe("—");
    expect(formatDeltaPercent(0.6765)).toBe("+67.7%");
    expect(formatDeltaPercent(-0.125)).toBe("-12.5%");
    expect(formatDeltaPercent(null)).toBeNull();
  });
});
