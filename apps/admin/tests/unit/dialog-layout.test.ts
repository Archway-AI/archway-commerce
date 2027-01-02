import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import {
  ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "../../src/components/ui/dialog.tsx";

// Render the portal inline on the server. Keep the real Radix root, content and label context.
vi.mock("radix-ui", async (original) => {
  const radix = await original<typeof import("radix-ui")>();
  const { Fragment } = await import("react");
  return { ...radix, Dialog: { ...radix.Dialog, Portal: Fragment } };
});

test("an open confirmation identifies its warning and title and keeps the destructive action disabled while busy", () => {
  const render = (busy: boolean) => renderToStaticMarkup(h(ConfirmDialog, {
    open: true, onOpenChange: vi.fn(), title: "Delete draft?", description: "This cannot be undone.",
    confirmLabel: "Delete", danger: true, busy, onConfirm: vi.fn(),
  }));
  const html = render(true);
  expect(html).toContain('role="dialog"');
  // Radix registers aria-labelledby and aria-describedby in layout effects after this server render.
  const title = html.match(/<h2[^>]* id="([^"]+)"[^>]*>Delete draft[?]<\/h2>/)?.[1];
  const warning = html.match(/<p[^>]* id="([^"]+)"[^>]*>This cannot be undone[.]<\/p>/)?.[1];
  expect(title).toBeTruthy();
  expect(warning).toBeTruthy();
  expect(title).not.toBe(warning);
  expect(html).toContain("bg-dialog-scrim");
  expect(html).toContain("max-w-sm");
  expect(html).toMatch(/bg-(?:ds-)?danger/);
  expect(html).toContain("Working...");
  expect(html.match(/<button[^>]* disabled/g)).toHaveLength(2);
  expect(html).not.toContain('aria-label="Close"');
  expect(render(false)).toMatch(/<button[^>]*aria-label="Close"[^>]*size-11/);
});

test("a padded form retains its width, footer offsets, help reference and hidden close control", () => {
  const html = renderToStaticMarkup(h(Dialog, { open: true },
    h(DialogContent, { className: "max-w-lg", showClose: false, "aria-describedby": "help" },
      h(DialogHeader, null, h(DialogTitle, null, "Add recipient"), h(DialogDescription, { id: "help" }, "Staff notifications")),
      h("form", { className: "p-4" }, h(DialogFooter, { className: "-mx-4 -mb-4" },
        h("button", { type: "submit" }, "Add recipient"))),
    )));
  expect(html).toContain('aria-describedby="help"');
  expect(html).toContain('id="help"');
  expect(html).not.toContain('aria-label="Close"');
  expect(html).toContain("max-w-lg");
  expect(html).not.toContain("max-w-[30rem]");
  expect(html).toContain("p-0");
  expect(html).toContain("aui-dialog-footer");
  expect(html).toContain("-mx-4 -mb-4");
  expect(html).not.toContain("mx-0");
  expect(html).toContain("min-h-11");
});

test("a table inside a dialog keeps whole words while other dialog text still wraps anywhere", () => {
  const html = renderToStaticMarkup(h(Dialog, { open: true },
    h(DialogContent, { "aria-describedby": undefined }, h(DialogHeader, null, h(DialogTitle, null, "Import products"))),
  ));
  const content = html.match(/<div[^>]*data-slot="dialog-content"[^>]*>/)?.[0];
  expect(content).toContain("wrap-anywhere");
  expect(content).toContain("[&amp;_table]:wrap-normal");
});

test("a full-bleed alert keeps its caller's role and has no negative footer offsets", () => {
  const html = renderToStaticMarkup(h(Dialog, { open: true },
    h(DialogContent, { className: "max-w-md p-0", role: "alertdialog", showClose: false },
      h(DialogHeader, null, h(DialogTitle, null, "Deactivate?"),
        h(DialogDescription, { asChild: true }, h("div", null, "Existing links will stop working."))),
      h(DialogFooter, null, h("button", { type: "button" }, "Cancel")),
    )));
  expect(html).toContain('role="alertdialog"');
  expect(html).toContain("Existing links will stop working.");
  expect(html).toContain("max-w-md");
  expect(html).toContain("mx-0");
  expect(html).toContain("mb-0");
  expect(html).toContain("flex-wrap");
  expect(html).not.toContain('aria-label="Close"');
});
