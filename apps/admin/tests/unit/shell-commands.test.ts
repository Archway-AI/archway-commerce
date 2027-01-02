import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { AdminShell, type AdminShellClientProps } from "../../src/components/admin-shell.tsx";
import * as commandSearch from "../../src/lib/command-search.ts";
import * as consoleState from "../../src/lib/console-frame.ts";
import * as layout from "../../src/lib/phone-layout.ts";
import { commandsForRole, navForRole } from "../../src/lib/nav.ts";

type Search = (query: string, signal: AbortSignal) => Promise<{ id: string; label: string; group: string; onSelect: () => void }[]>;
const route = vi.hoisted(() => ({ path: "/" }));
const frame = vi.hoisted(() => vi.fn());
vi.mock("@archwayai/ui/frame", () => ({ AppFrame: frame }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.path,
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  route.path = "/";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each(["owner", "staff", "agent"] as const)("keeps creation shortcuts available to %s before typing", async role => {
  const props: AdminShellClientProps = {
    role, commands: commandsForRole(role), nav: navForRole(role),
    hasSettings: role !== "agent", consoleSession: null, accountName: "Sam",
    storeName: "Test store", storeAction: null, signOutAction: "/sign-out", children: null,
  };
  renderToStaticMarkup(createElement(AdminShell, props));
  const search: Search = frame.mock.lastCall![0].search.groups[0].onSearchApp;
  vi.stubGlobal("document", { querySelector: () => null });
  const signal = new AbortController().signal;
  const expected = ["Create order", "Add product", "Create discount", "Review pending approvals"];
  if (role !== "agent") expected.push("Create checkout link");
  for (const query of ["", "  "]) {
    const entries = await search(query, signal);
    expect(entries.filter(entry => entry.group === "Do").map(entry => entry.label)).toEqual(expected);
  }
  expect(await search("c", signal)).toContainEqual(expect.objectContaining({ label: "Create order", group: "Create" }));
});

const picker = { label: "Switch store in Console", href: "https://console.example/stores?app=commerce-admin" };

function storeSearch(consoleSession: string | null, storeAction: AdminShellClientProps["storeAction"]): Search {
  const props: AdminShellClientProps = {
    role: "owner", commands: commandsForRole("owner"), nav: navForRole("owner"),
    hasSettings: true, consoleSession, accountName: "Sam",
    storeName: "Test store", storeAction, signOutAction: "/sign-out", children: null,
  };
  renderToStaticMarkup(createElement(AdminShell, props));
  vi.stubGlobal("document", { querySelector: () => null });
  vi.spyOn(commandSearch, "searchLiveRecords").mockResolvedValue([]);
  return frame.mock.lastCall![0].search.groups[0].onSearchApp;
}

test("Console store switch opens the Account picker and leaves empty search unchanged", async () => {
  const search = storeSearch("test:session", picker);
  const signal = new AbortController().signal;
  const assign = vi.fn();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { assign } }));
  expect((await search("", signal)).some(entry => entry.id === "cmd-switch-store")).toBe(false);
  const entries = await search("switch store", signal);
  expect(entries).toMatchObject([{ label: picker.label, group: "Actions" }]);
  entries[0]!.onSelect();
  expect(assign).toHaveBeenCalledExactlyOnceWith(picker.href);
});

test.each(["admin", "com", "app", "example", "/stores"])(
  "Console store switch preserves other results when only its URL matches %s", async query => {
    const signal = new AbortController().signal;
    const withoutPicker = storeSearch("test:session", null);
    const withPicker = storeSearch("test:session", picker);
    const expected = (await withoutPicker(query, signal)).map(entry => entry.id);
    expect((await withPicker(query, signal)).map(entry => entry.id)).toEqual(expected);
  },
);

test("Console store switch waits for unsaved edits before following the configured picker", async () => {
  const href = "https://console.example/choose?app=commerce-admin&from=admin";
  const search = storeSearch("test:session", { ...picker, href });
  const assign = vi.fn();
  const target = Object.assign(new EventTarget(), { location: { assign } });
  vi.stubGlobal("window", target);
  const pending: Array<() => void> = [];
  target.addEventListener("commerce:leave", event => {
    event.preventDefault();
    pending.push((event as CustomEvent<() => void>).detail);
  });
  const entries = await search(" Change STORE ", new AbortController().signal);
  expect(entries).toMatchObject([{ label: picker.label }]);
  entries[0]!.onSelect();
  expect(assign).not.toHaveBeenCalled();
  expect(pending).toHaveLength(1);
  pending[0]!();
  expect(assign).toHaveBeenCalledExactlyOnceWith(href);
});

test.each([
  ["standalone sign-in", null, picker],
  ["no target", "test:session", null],
  ["settings fallback", "test:session", { label: "General settings", href: "/settings/general" }],
  ["empty target", "test:session", { ...picker, href: "" }],
  ["incomplete URL", "test:session", { ...picker, href: "https://" }],
  ["unsupported scheme", "test:session", { ...picker, href: "data:,test" }],
] as const)("Console store switch is absent for %s", async (_, session, action) => {
  const search = storeSearch(session, action);
  const entries = await search("change store", new AbortController().signal);
  expect(entries.some(entry => entry.id === "cmd-switch-store")).toBe(false);
});

const twoStores: ConsoleFrame = {
  schema: "archway.console-frame.v1",
  org: { id: "team", name: "Test group", role: "owner" }, otherOrgs: [],
  stores: [
    { id: "live", name: "Sample", host: "archway", isShadow: false },
    { id: "shadow", name: "Sample", host: "archway", isShadow: true },
  ],
  apps: [{ slug: "commerce", name: "Commerce", url: "https://commerce.example", group: "sell", storeScope: "required", storeIds: ["live", "shadow"] }],
  attention: { total: 0, byApp: {}, incomplete: [] },
  links: { home: "/", stores: "/stores", people: null, attention: "/", orgSettings: "/settings", mySettings: "/settings/profile" },
};

function renderStorePage(path: string, answer: consoleState.ConsoleFrameState, changes: Partial<AdminShellClientProps> = {}) {
  route.path = path;
  vi.spyOn(consoleState, "useConsoleFrame").mockReturnValue(answer);
  const props: AdminShellClientProps = {
    role: "owner", commands: commandsForRole("owner"), nav: navForRole("owner"),
    hasSettings: true, consoleSession: "test:session", accountName: "Sam", consoleStoreId: "shadow",
    storeName: "Sample", storeAction: picker, signOutAction: "/sign-out", children: null, ...changes,
  };
  return renderToStaticMarkup(createElement(AdminShell, props));
}

test.each(["/", "/orders", "/drafts", "/returns"])(
  "Console store switch appears beside the heading without changing the page action row on %s", async path => {
    const { AppFrame } = await vi.importActual<typeof import("@archwayai/ui/frame")>("@archwayai/ui/frame");
    for (const phone of [false, true]) {
      vi.spyOn(layout, "usePhoneLayout").mockReturnValue(phone);
      renderStorePage(path, "loading");
      const before = frame.mock.lastCall![0];
      expect(renderToStaticMarkup(before.titleBadge)).not.toContain("<button");
      frame.mockImplementationOnce(props => createElement(AppFrame, props));
      const html = renderStorePage(path, twoStores);
      const { store, actions, titleBadge } = frame.mock.lastCall![0];
      expect(store).toMatchObject({ kind: "fixed", name: "Sample" });
      expect(Object.keys(actions)).toEqual(["content"]);
      expect(renderToStaticMarkup(actions.content)).toEqual(renderToStaticMarkup(before.actions.content));
      expect(renderToStaticMarkup(titleBadge)).toContain('aria-label="Switch store in Console"');
      expect(html).toContain("Test store");
      expect(html).toContain(">Switch store</span>");
      expect(html).toContain(">Switch store in Console</span>");
    }
  },
);

test.each(["/orders/123", "/orders/123/edit", "/drafts/new", "/returns/123", "/products", "/segments", "/subscriptions"])(
  "Console store switch stays out of the title on %s", path => {
    renderStorePage(path, twoStores);
    expect(renderToStaticMarkup(frame.mock.lastCall![0].titleBadge)).not.toContain("<button");
    expect(frame.mock.lastCall![0].store.kind).toBe("fixed");
  },
);

test("Console store switch requires a verified choice before showing a title action", () => {
  const absent = (answer: consoleState.ConsoleFrameState, changes?: Partial<AdminShellClientProps>) => {
    renderStorePage("/", answer, changes);
    expect(renderToStaticMarkup(frame.mock.lastCall![0].titleBadge)).not.toContain("<button");
  };
  absent("loading");
  absent("unavailable");
  absent("none", { consoleSession: null });
  absent(twoStores, { storeAction: null });
  absent(twoStores, { storeAction: { label: "General settings", href: "/settings/general" } });
  absent(twoStores, { consoleStoreId: "missing" });
  absent(twoStores, { consoleStoreId: undefined });
  absent({ ...twoStores, org: { ...twoStores.org, role: "member" } });
  absent({ ...twoStores, stores: twoStores.stores.slice(1) });
  absent({ ...twoStores, apps: [] });
  for (const id of ["live", "shadow"]) {
    absent({ ...twoStores, apps: [{ ...twoStores.apps[0]!, storeIds: [id] }] });
  }
});

test("Console store switch keeps the shell usable without URL.canParse", () => {
  vi.stubGlobal("URL", class extends URL {});
  Object.defineProperty(URL, "canParse", { value: undefined });
  renderStorePage("/", twoStores);
  expect(renderToStaticMarkup(frame.mock.lastCall![0].titleBadge)).not.toContain("<button");
  expect(frame.mock.lastCall![0].account.items).toContainEqual(expect.objectContaining(picker));
});

test("Console store switch title action only follows the supplied picker after an approved leave", () => {
  const href = "https://console.example/choose?scope=custom";
  renderStorePage("/orders", twoStores, { storeAction: { ...picker, href } });
  const assign = vi.fn();
  const target = Object.assign(new EventTarget(), { location: { assign } });
  vi.stubGlobal("window", target);
  const pending: Array<() => void> = [];
  target.addEventListener("commerce:leave", event => {
    event.preventDefault();
    pending.push((event as CustomEvent<() => void>).detail);
  });
  const button = frame.mock.lastCall![0].titleBadge.props.children.find((child: { type: string }) => child.type === "button");
  button.props.onClick();
  expect(assign).not.toHaveBeenCalled();
  expect(pending).toHaveLength(1);
  pending[0]!();
  expect(assign).toHaveBeenCalledExactlyOnceWith(href);
});
