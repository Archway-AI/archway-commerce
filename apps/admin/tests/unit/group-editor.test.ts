import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SegmentsWorkspace } from "../../src/app/(admin)/segments/segments-workspace.tsx";
import { CustomerBulkEditor } from "../../src/app/(admin)/customers/bulk/customer-bulk-editor.tsx";
import { customerRowPatch } from "../../src/lib/resource-bulk.ts";
import { group } from "../../src/lib/segments.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

it("opens only the selected group and keeps its rule under For developers", () => {
  const segment = { id: "a", version: 5, name: "Returning", description: null, queryAst: group({ field: "orders_count", op: "gte", value: 2 }) };
  const render = (initialSelectedId: string | null) => renderToStaticMarkup(createElement(SegmentsWorkspace, {
    segments: [segment], initialSelectedId, shopCurrency: "USD",
  }));
  expect(render(null)).toContain("saved-segments-table");
  expect(render(null)).toContain("Delete Returning");
  expect(render(null)).toContain("Search groups");
  const editor = render("a");
  expect(editor).not.toContain("saved-segments-table");
  expect(editor).toMatch(/<details.*For developers.*Orders at least 2.*orders_count.*<\/details>/s);
  expect(editor).toContain('form="group-editor"');
  expect(editor).toContain("Refresh preview");
});

it("never sends an omitted phone while editing another cell", () => {
  const row = { id: "c", version: 3, firstName: "Sam", lastName: "", phone: "", email: "sam@example.org", taxExempt: false, note: "", tags: "", unknown: ["phone"] };
  const markup = renderToStaticMarkup(createElement(CustomerBulkEditor, { initialRows: [row] }));
  expect(markup).toContain('<span aria-label="Phone not known">—</span>');
  expect(markup).not.toContain("Phone for sam");
  expect(customerRowPatch(row, { ...row, firstName: "Ana", phone: "123" })).toEqual({ expectedVersion: 3, firstName: "Ana" });
});
