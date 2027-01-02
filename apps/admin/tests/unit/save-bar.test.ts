import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocShim, NodeShim } from "./dom-shim.ts";

vi.mock("../../src/components/ui/dialog.tsx", () => ({
  ConfirmDialog: ({ open, confirmLabel, onConfirm }: { open: boolean; confirmLabel: string; onConfirm: () => void }) =>
    open ? createElement("button", { type: "button", onClick: onConfirm }, confirmLabel) : null,
}));

import { SaveBar } from "../../src/components/save-bar.tsx";

type AnyProps = Record<string, unknown>;

function propsOf(node: NodeShim): AnyProps {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, AnyProps>)[key] ?? {}) : {};
}

class ListeningDoc extends DocShim {
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  override addEventListener(type?: string, fn?: (event: unknown) => void) {
    if (!type || !fn) return;
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  override removeEventListener(type?: string, fn?: (event: unknown) => void) {
    if (!type || !fn) return;
    this.listeners.get(type)?.delete(fn);
  }
}

describe("SaveBar LeaveConfirmation", () => {
  let doc: ListeningDoc;
  let container: NodeShim;
  let root: ReturnType<typeof createRoot> | null = null;
  let winListeners: Map<string, Set<(event: unknown) => void>>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    winListeners = new Map();
    doc = new ListeningDoc();
    container = doc.createElement("div");
    doc.body.appendChild(container);
    const win = {
      document: doc,
      location: { origin: "https://admin.example.test" },
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id?: number) => globalThis.clearTimeout(id),
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        winListeners.get(type)?.delete(fn);
      },
      HTMLIFrameElement: class HTMLIFrameElement {},
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", win.location);
    vi.stubGlobal("Element", NodeShim);
    vi.stubGlobal("HTMLElement", NodeShim);
    vi.stubGlobal("Node", NodeShim);
    root = createRoot(container as never);
  });

  afterEach(async () => {
    if (root) {
      const current = root;
      root = null;
      await act(async () => { current.unmount(); });
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps approved navigation allowed for immediate beforeunload after confirming a link click, then resets asynchronously", async () => {
    await act(async () => {
      root!.render(createElement(SaveBar, {
        dirty: true,
        onSave: vi.fn(),
        onDiscard: vi.fn(),
        action: "test.save",
      }));
    });

    const link = doc.createElement("a") as NodeShim & {
      origin: string;
      target: string;
      hasAttribute: (k: string) => boolean;
      closest: () => unknown;
      click: ReturnType<typeof vi.fn>;
    };
    link.setAttribute("href", "/orders");
    link.origin = "https://admin.example.test";
    link.target = "";
    link.hasAttribute = (k: string) => link.getAttribute(k) !== null;
    link.closest = () => link;
    link.click = vi.fn();

    const clickEvent = {
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: link,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    await act(async () => {
      for (const fn of doc.listeners.get("click") ?? []) fn(clickEvent);
    });
    expect(clickEvent.preventDefault).toHaveBeenCalledOnce();

    const leaveButton = container.descendants().find((n) => n.tagName === "BUTTON" && n.textContent.trim() === "Leave page");
    expect(leaveButton).toBeDefined();

    await act(async () => {
      (propsOf(leaveButton!).onClick as () => void)();
    });
    expect(link.click).toHaveBeenCalledOnce();

    // A full-page navigation fires beforeunload right after click() returns; it must not double-prompt.
    const unloadDuringNav = { preventDefault: vi.fn(), returnValue: undefined as unknown };
    for (const fn of winListeners.get("beforeunload") ?? []) fn(unloadDuringNav);
    expect(unloadDuringNav.preventDefault).not.toHaveBeenCalled();

    // Once the macrotask runs, approved resets so a future unload is guarded again.
    await act(async () => { vi.runAllTimers(); });
    const unloadLater = { preventDefault: vi.fn(), returnValue: undefined as unknown };
    for (const fn of winListeners.get("beforeunload") ?? []) fn(unloadLater);
    expect(unloadLater.preventDefault).toHaveBeenCalledOnce();
  });
});
