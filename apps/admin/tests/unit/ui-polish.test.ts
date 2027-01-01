import { Children, act, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyButton } from "../../src/components/shown-once.tsx";
import { ConfirmDialog, Dialog, DialogContent } from "../../src/components/ui/dialog.tsx";
import { DocShim, NodeShim } from "./dom-shim.ts";

type AnyProps = Record<string, unknown>;

function findElement(node: ReactNode, match: (el: ReactElement<AnyProps>) => boolean): ReactElement<AnyProps> | undefined {
  if (!isValidElement<AnyProps>(node)) return undefined;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children as ReactNode)) {
    const found = findElement(child, match);
    if (found) return found;
  }
  return undefined;
}

function propsOf(node: NodeShim): AnyProps {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, AnyProps>)[key] ?? {}) : {};
}

describe("ConfirmDialog busy guard", () => {
  it("blocks closing via onOpenChange, close button, Escape, and outside clicks while busy", () => {
    const onOpenChange = vi.fn();
    const busyTree = ConfirmDialog({
      open: true,
      onOpenChange,
      title: "Delete?",
      description: "Permanent action.",
      confirmLabel: "Delete",
      busy: true,
      onConfirm: vi.fn(),
    });

    const dialog = findElement(busyTree, (el) => el.type === Dialog)!;
    const content = findElement(busyTree, (el) => el.type === DialogContent)!;

    expect(content.props.showClose).toBe(false);
    (dialog.props.onOpenChange as (next: boolean) => void)(false);
    expect(onOpenChange).not.toHaveBeenCalled();

    const esc = { preventDefault: vi.fn() };
    (content.props.onEscapeKeyDown as (e: { preventDefault: () => void }) => void)(esc);
    expect(esc.preventDefault).toHaveBeenCalledOnce();

    const outside = { preventDefault: vi.fn() };
    (content.props.onInteractOutside as (e: { preventDefault: () => void }) => void)(outside);
    expect(outside.preventDefault).toHaveBeenCalledOnce();

    const idleTree = ConfirmDialog({
      open: true,
      onOpenChange,
      title: "Delete?",
      description: "Permanent action.",
      confirmLabel: "Delete",
      busy: false,
      onConfirm: vi.fn(),
    });
    const idleDialog = findElement(idleTree, (el) => el.type === Dialog)!;
    const idleContent = findElement(idleTree, (el) => el.type === DialogContent)!;
    expect(idleContent.props.showClose).toBe(true);
    (idleDialog.props.onOpenChange as (next: boolean) => void)(false);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("CopyButton timer lifecycle", () => {
  let doc: DocShim;
  let container: NodeShim;
  let root: ReturnType<typeof createRoot> | null = null;
  let clearSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    clearSpy = vi.fn((id?: number) => globalThis.clearTimeout(id));
    doc = new DocShim();
    container = doc.createElement("div");
    doc.body.appendChild(container);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      document: doc,
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
      clearTimeout: clearSpy,
      HTMLIFrameElement: class HTMLIFrameElement {},
    });
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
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

  it("resets the copied timer on rapid clicks and clears it on unmount", async () => {
    await act(async () => {
      root!.render(createElement(CopyButton, { value: "secret-123", label: "Copy" }));
    });
    const button = () => container.descendants().find((n) => n.tagName === "BUTTON")!;

    await act(async () => { await (propsOf(button()).onClick as () => Promise<void>)(); });
    expect(button().textContent).toContain("Copied");

    await act(async () => { vi.advanceTimersByTime(1500); });
    expect(button().textContent).toContain("Copied");

    // Second click clears the prior timeout and restarts the 2000 ms window.
    await act(async () => { await (propsOf(button()).onClick as () => Promise<void>)(); });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(button().textContent).toContain("Copied");

    // Unmounting clears the pending timeout so no stale timer fires.
    const current = root!;
    root = null;
    await act(async () => { current.unmount(); });
    expect(clearSpy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
