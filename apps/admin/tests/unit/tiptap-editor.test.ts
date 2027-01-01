import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocShim, NodeShim } from "./dom-shim.ts";

const mockChain = () => {
  const chain = {
    focus: vi.fn(() => chain),
    toggleBold: vi.fn(() => chain),
    toggleItalic: vi.fn(() => chain),
    toggleUnderline: vi.fn(() => chain),
    toggleBulletList: vi.fn(() => chain),
    toggleOrderedList: vi.fn(() => chain),
    unsetAllMarks: vi.fn(() => chain),
    clearNodes: vi.fn(() => chain),
    setParagraph: vi.fn(() => chain),
    toggleHeading: vi.fn(() => chain),
    unsetLink: vi.fn(() => chain),
    extendMarkRange: vi.fn(() => chain),
    setLink: vi.fn(() => chain),
    run: vi.fn(() => true),
  };
  return chain;
};

const mockEditor = {
  isActive: vi.fn(() => false),
  getHTML: vi.fn(() => "<p>Hello</p>"),
  getText: vi.fn(() => "Hello"),
  getAttributes: vi.fn(() => ({})),
  chain: vi.fn(() => mockChain()),
  commands: { setContent: vi.fn() },
};

vi.mock("@tiptap/react", () => ({
  useEditor: () => mockEditor,
  EditorContent: () => createElement("div", { "data-testid": "rich-text-content" }),
}));

vi.mock("@tiptap/starter-kit", () => ({
  default: { configure: () => ({}) },
}));

vi.mock("../../src/components/ui/tooltip.tsx", () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  SimpleTooltip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../../src/components/ui/popover.tsx", () => ({
  Popover: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  PopoverTrigger: ({ children }: { children?: ReactNode }) => children,
  PopoverContent: () => null,
}));

vi.mock("../../src/components/ui/select.tsx", () => ({
  SimpleSelect: () => createElement("div", { "data-testid": "mock-select" }),
}));

import TiptapEditor from "../../src/components/ui/tiptap-editor.tsx";

type AnyProps = Record<string, unknown>;

function propsOf(node: NodeShim): AnyProps {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, AnyProps>)[key] ?? {}) : {};
}

describe("TiptapEditor toolbar focus preservation", () => {
  let doc: DocShim;
  let container: NodeShim;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new DocShim();
    container = doc.createElement("div");
    doc.body.appendChild(container);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class HTMLIFrameElement {} });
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
    vi.unstubAllGlobals();
  });

  it("prevents mousedown focus steal on instant formatting buttons while leaving dialog and mode buttons focusable", async () => {
    await act(async () => {
      root!.render(createElement(TiptapEditor, { value: "<p>Hello</p>", onChange: vi.fn() }));
    });

    const buttonByLabel = (label: string) =>
      container.descendants().find((n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === label);

    for (const label of ["Bold", "Italic", "Underline", "Bullet list", "Numbered list", "Clear formatting"]) {
      const button = buttonByLabel(label);
      expect(button, `button ${label}`).toBeDefined();
      const onMouseDown = propsOf(button!).onMouseDown as ((e: { preventDefault: () => void }) => void) | undefined;
      expect(onMouseDown, `onMouseDown on ${label}`).toBeTypeOf("function");
      const preventDefault = vi.fn();
      onMouseDown!({ preventDefault });
      expect(preventDefault, `preventDefault called for ${label}`).toHaveBeenCalledOnce();
    }

    for (const label of ["Insert link", "Show HTML"]) {
      const button = buttonByLabel(label);
      expect(button, `button ${label}`).toBeDefined();
      expect(propsOf(button!).onMouseDown, `no focus-blocking onMouseDown on ${label}`).toBeUndefined();
    }
  });
});
