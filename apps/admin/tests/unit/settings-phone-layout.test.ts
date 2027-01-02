import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  pathname: "/settings",
  search: "",
  width: 800,
  rootFontPx: 16,
  mediaListeners: new Set<() => void>(),
  resizeListeners: new Set<() => void>(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => state.pathname,
  useSearchParams: () => new URLSearchParams(state.search),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: unknown }) => createElement("a", { href, ...rest }, children as never),
}));

vi.mock("@archwayai/ui/frame", async (original) => {
  const actual = await original<typeof import("@archwayai/ui/frame")>();
  return {
    ...actual,
    AppFrame({ title, nav, children }: { title: string; nav: { kind: string; back?: { label: string; href: string }; children?: unknown }; children?: unknown }) {
      return createElement(
        "div",
        {
          "data-testid": "frame",
          "data-title": title,
          "data-back-label": nav.kind === "list" && nav.back ? nav.back.label : "",
          "data-back-href": nav.kind === "list" && nav.back ? nav.back.href : "",
        },
        nav.kind === "list" ? createElement("div", { "data-testid": "column" }, nav.children as never) : null,
        createElement("main", null, children as never),
      );
    },
  };
});

import { SettingsMenu, type MenuItem } from "../../src/app/(admin)/settings/settings-menu.tsx";
import { AdminShell } from "../../src/components/admin-shell.tsx";
import { navForRole } from "../../src/lib/nav.ts";
import { DocShim, NodeShim } from "./dom-shim.ts";

class NoopMutationObserver {
  observe() {}
  disconnect() {}
}

const ITEMS: MenuItem[] = [
  { id: "general", label: "General", href: "/settings", scope: "store" },
  { id: "billing", label: "Billing", href: "/settings/billing", scope: "store" },
];

let doc: DocShim;
let container: NodeShim;
let root: ReturnType<typeof createRoot> | null = null;

function setViewport(width: number, rootFontPx: number) {
  state.width = width;
  state.rootFontPx = rootFontPx;
  const win = globalThis.window as unknown as { innerWidth: number };
  if (win) win.innerWidth = width;
}

function evalMedia(query: string): boolean {
  const minRem = /\(min-width:\s*(\d+(?:\.\d+)?)rem\)/.exec(query);
  if (!minRem) return false;
  const wide = state.width >= Number(minRem[1]) * state.rootFontPx;
  return query.trim().startsWith("not ") ? !wide : wide;
}

function renderTree() {
  const menu = createElement(
    SettingsMenu,
    {
      items: ITEMS,
      loadFailed: false,
      storeName: "Fieldwork Goods",
      domain: "shop.example.com",
    } as never,
    createElement("p", null, "Page content"),
  );
  return createElement(
    AdminShell,
    {
      hasSettings: true,
      consoleSession: null,
      accountName: "Sam Staff",
      storeName: "Fieldwork Goods",
      storeAction: { label: "General settings", href: "/settings/general" },
      nav: navForRole("owner"),
      signOutAction: "/api/auth/sign-out",
    } as never,
    menu,
  );
}

async function mountAt(pathname: string, width: number, rootFontPx: number) {
  state.pathname = pathname;
  setViewport(width, rootFontPx);
  root = createRoot(container as never);
  await act(async () => { root!.render(renderTree()); });
}

function inspect() {
  const all = container.descendants();
  const frame = all.find((n) => n.getAttribute("data-testid") === "frame")!;
  const column = all.find((n) => n.getAttribute("data-testid") === "column")!;
  const main = all.find((n) => n.tagName === "MAIN")!;
  const listInColumn = column.descendants().some((n) => n.getAttribute("data-testid") === "settings-rail-scroll");
  const inlineNav = main.descendants().some((n) => n.tagName === "NAV" && n.getAttribute("aria-label") === "Settings");
  return {
    title: frame.getAttribute("data-title"),
    backLabel: frame.getAttribute("data-back-label"),
    listInColumn,
    inlineNav,
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.pathname = "/settings";
  state.search = "";
  state.mediaListeners.clear();
  state.resizeListeners.clear();
  doc = new DocShim();
  container = doc.createElement("div");
  doc.body.appendChild(container);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("Node", NodeShim);
  vi.stubGlobal("Element", NodeShim);
  vi.stubGlobal("HTMLElement", NodeShim);
  vi.stubGlobal("HTMLIFrameElement", class HTMLIFrameElement {});
  vi.stubGlobal("MutationObserver", NoopMutationObserver);
  const win = {
    innerWidth: 800,
    document: doc,
    HTMLIFrameElement: class HTMLIFrameElement {},
    location: { hash: "" },
    sessionStorage: { getItem: () => null, setItem: () => undefined },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    addEventListener: (type: string, fn: () => void) => { if (type === "resize") state.resizeListeners.add(fn); },
    removeEventListener: (type: string, fn: () => void) => { if (type === "resize") state.resizeListeners.delete(fn); },
    matchMedia: (query: string) => ({
      media: query,
      get matches() { return evalMedia(query); },
      addEventListener: (_type: string, fn: () => void) => { state.mediaListeners.add(fn); },
      removeEventListener: (_type: string, fn: () => void) => { state.mediaListeners.delete(fn); },
    }),
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("self", win);
});

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => { current.unmount(); });
  }
  vi.unstubAllGlobals();
});

describe("Settings layout follows the 48rem breakpoint at every text size", () => {
  it("keeps Settings as its own page with Back to Settings at 800 px and 20 px text (48rem = 960 px)", async () => {
    await mountAt("/settings", 800, 20);
    expect(inspect()).toEqual({
      title: "Settings",
      backLabel: "Commerce",
      listInColumn: false,
      inlineNav: true,
    });

    state.pathname = "/settings/billing";
    await act(async () => { root!.render(renderTree()); });
    expect(inspect()).toEqual({
      title: "Billing",
      backLabel: "Back to Settings",
      listInColumn: false,
      inlineNav: false,
    });
  });

  it("puts the Settings list in the left column once the viewport reaches 48rem (960 px at 20 px text)", async () => {
    await mountAt("/settings", 960, 20);
    expect(inspect()).toEqual({
      title: "Settings",
      backLabel: "Commerce",
      listInColumn: true,
      inlineNav: false,
    });

    // Shrinking below 48rem moves the list back out of the hidden column without losing it.
    setViewport(800, 20);
    await act(async () => {
      for (const fn of [...state.mediaListeners, ...state.resizeListeners]) fn();
    });
    expect(inspect()).toEqual({
      title: "Settings",
      backLabel: "Commerce",
      listInColumn: false,
      inlineNav: true,
    });
  });

  it("uses the phone Settings layout at 320 px and default 16 px text", async () => {
    await mountAt("/settings", 320, 16);
    expect(inspect()).toEqual({
      title: "Settings",
      backLabel: "Commerce",
      listInColumn: false,
      inlineNav: true,
    });

    state.pathname = "/settings/billing";
    await act(async () => { root!.render(renderTree()); });
    expect(inspect()).toEqual({
      title: "Billing",
      backLabel: "Back to Settings",
      listInColumn: false,
      inlineNav: false,
    });
  });

  it("resolves Back to Settings for sibling layouts without flashing stale general href on phone", async () => {
    const realisticItems: MenuItem[] = [
      { id: "general", label: "General", href: "/settings/general", scope: "store" },
      { id: "data", label: "Data", href: "/settings/archway/data", scope: "platform" },
      { id: "approvals", label: "Approvals", href: "/approvals", scope: "platform" },
    ];
    const renderWithMenu = (includeMenu: boolean) =>
      createElement(
        AdminShell,
        {
          hasSettings: true,
          consoleSession: null,
          accountName: "Sam Staff",
          storeName: "Fieldwork Goods",
          storeAction: { label: "General settings", href: "/settings/general" },
          nav: navForRole("owner"),
          signOutAction: "/api/auth/sign-out",
        } as never,
        includeMenu
          ? createElement(
              SettingsMenu,
              {
                items: realisticItems,
                loadFailed: false,
                storeName: "Fieldwork Goods",
                domain: "shop.example.com",
              } as never,
              createElement("p", null, "Page content"),
            )
          : createElement("p", null, "Loading sibling layout"),
      );

    state.pathname = "/settings/archway/data";
    state.search = "";
    setViewport(390, 16);
    root = createRoot(container as never);
    await act(async () => { root!.render(renderWithMenu(true)); });
    const backHref = () => container.descendants().find((n) => n.getAttribute("data-testid") === "frame")!.getAttribute("data-back-href");
    expect(backHref()).toBe("/settings?selected=data");

    // Returning to the phone Settings index must not clobber Back to Settings with selected=general.
    state.pathname = "/settings";
    state.search = "selected=data";
    await act(async () => { root!.render(renderWithMenu(true)); });

    // Approvals is a workspace page of the shared frame, not a Settings page: the workspace menu with Home marked, and no link back to Settings.
    const appFrame = vi.spyOn(await import("@archwayai/ui/frame"), "AppFrame");
    state.pathname = "/approvals";
    state.search = "";
    await act(async () => { root!.render(renderWithMenu(false)); });
    expect(appFrame.mock.lastCall![0].nav).toMatchObject({ kind: "menu", currentId: "home" });
    expect(appFrame.mock.lastCall![0].back).toBeUndefined();
    expect(backHref()).toBe("");
    appFrame.mockRestore();
  });
});

// /users and /keys carry their own copy of the Settings layout, with its own list. A phone gets the right Back to Settings target there from
// the first paint only when staff come from another Settings page: until the page's own list arrives, the shell works the target out from the
// list the page before it reported. Opened directly, either page has no earlier list, and its first draw can show another target.
describe("Back to Settings on the Users and API keys pages on a phone", () => {
  const general: MenuItem = { id: "general", label: "General", href: "/settings/general", scope: "store" };
  const users: MenuItem = { id: "users", label: "Users and permissions", href: "/users", scope: "store" };
  const data: MenuItem = { id: "data", label: "Data", href: "/settings/archway/data", scope: "platform" };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["/users", "/keys"])("leads from %s to Users and permissions from the first paint on", async (path) => {
    const items = [general, users, data];
    // A new key is a new list, as when the other layout mounts. No key is the moment before it has: the page is still loading.
    const render = (list: string | null) =>
      createElement(
        AdminShell,
        {
          hasSettings: true,
          consoleSession: null,
          accountName: "Sam Staff",
          storeName: "Fieldwork Goods",
          storeAction: { label: "General settings", href: "/settings/general" },
          nav: navForRole("owner"),
          signOutAction: "/api/auth/sign-out",
        } as never,
        list
          ? createElement(
              SettingsMenu,
              { key: list, items, loadFailed: false, storeName: "Fieldwork Goods", domain: "shop.example.com" } as never,
              createElement("p", null, "Page content"),
            )
          : createElement("p", null, "Loading sibling layout"),
      );
    const appFrame = vi.spyOn(await import("@archwayai/ui/frame"), "AppFrame");
    const backLinks = () => appFrame.mock.calls.map(([frame]) => (frame.nav.kind === "list" ? frame.nav.back : undefined));

    state.pathname = "/settings/archway/data";
    setViewport(390, 16);
    root = createRoot(container as never);
    await act(async () => { root!.render(render("before")); });
    expect(backLinks().at(-1)).toEqual({ label: "Back to Settings", href: "/settings?selected=data" });
    appFrame.mockClear();

    const wanted = { label: "Back to Settings", href: "/settings?selected=users" };
    state.pathname = path;
    await act(async () => { root!.render(render(null)); });
    expect(backLinks()[0]).toEqual(wanted);

    await act(async () => { root!.render(render("after")); });
    expect(container.textContent).toContain("Page content");
    // Every draw since leaving the earlier page, so the earlier page's target never shows again.
    expect(backLinks()).toEqual(backLinks().map(() => wanted));
  });

  const apiAccess: MenuItem = { id: "api-access", label: "API and MCP access", href: "/settings/archway/api-access", scope: "platform" };

  /** The shell around a Settings page with this list, or around a page that is still loading. The same key keeps the same list component. */
  const shell = (items: MenuItem[] | null, key = "list") =>
    createElement(
      AdminShell,
      {
        hasSettings: true,
        consoleSession: null,
        accountName: "Sam Staff",
        storeName: "Fieldwork Goods",
        storeAction: { label: "General settings", href: "/settings/general" },
        nav: navForRole("owner"),
        signOutAction: "/api/auth/sign-out",
      } as never,
      items
        ? createElement(
            SettingsMenu,
            { key, items, loadFailed: false, storeName: "Fieldwork Goods", domain: "shop.example.com" } as never,
            createElement("p", null, "Page content"),
          )
        : createElement("p", null, "Loading sibling layout"),
    );

  it("leads from /keys to API and MCP access when the Settings list has no Users entry", async () => {
    const items = [general, data, apiAccess];
    const appFrame = vi.spyOn(await import("@archwayai/ui/frame"), "AppFrame");
    const backLinks = () => appFrame.mock.calls.map(([frame]) => (frame.nav.kind === "list" ? frame.nav.back : undefined));

    state.pathname = "/settings/archway/data";
    setViewport(390, 16);
    root = createRoot(container as never);
    await act(async () => { root!.render(shell(items, "before")); });
    appFrame.mockClear();

    const wanted = { label: "Back to Settings", href: "/settings?selected=api-access" };
    state.pathname = "/keys";
    await act(async () => { root!.render(shell(null)); });
    expect(backLinks()[0]).toEqual(wanted);

    await act(async () => { root!.render(shell(items, "after")); });
    expect(container.textContent).toContain("Page content");
    expect(backLinks()).toEqual(backLinks().map(() => wanted));
  });

  it("follows a Settings list that changes to another list of the same length", async () => {
    const backHref = () => container.descendants().find((n) => n.getAttribute("data-testid") === "frame")!.getAttribute("data-back-href");
    state.pathname = "/keys";
    setViewport(390, 16);
    root = createRoot(container as never);
    await act(async () => { root!.render(shell([general, users, data])); });
    expect(backHref()).toBe("/settings?selected=users");

    await act(async () => { root!.render(shell([general, apiAccess, data])); });
    expect(backHref()).toBe("/settings?selected=api-access");
  });
});
