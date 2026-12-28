import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CustomerBulkEditor } from "../../src/app/(admin)/customers/bulk/customer-bulk-editor.tsx";
import { DocShim, type NodeShim } from "./dom-shim.ts";

vi.mock("next/link", () => ({ default: "a" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/components/save-bar.tsx", () => ({
  SaveBar: ({ onSave }: { onSave: () => void }) => createElement("button", { onClick: onSave }, "Save"),
}));

it("reloads the changed customer on 409 and retries only the chosen edits against the new version", async () => {
  const document = new DocShim();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("document", document);
  const row = { id: "c", version: 3, firstName: "Sam", lastName: "", phone: "", email: "sam@example.org", taxExempt: false, note: "", tags: "" };
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Version conflict" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...row, version: 4, firstName: "Jess", tags: ["new"] }))
    .mockResolvedValueOnce(Response.json({ version: 5 }));
  vi.stubGlobal("fetch", fetch);
  const container = document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const props = (node: NodeShim) => Object.entries(node).find(([key]) => key.startsWith("__reactProps"))![1];
  const click = async (label: string) => act(async () => {
    props(container.descendants().find(n => n.tagName === "BUTTON" && n.textContent === label)!).onClick();
    await new Promise(resolve => setImmediate(resolve));
  });
  try {
    act(() => root.render(createElement(CustomerBulkEditor, { initialRows: [row] })));
    act(() => props(container.descendants().find(n => n.getAttribute("aria-label") === "First name for sam@example.org")!).onChange({ target: { value: "Ana" } }));
    expect(container.textContent).toContain("sam@example.org · First name");
    expect(container.textContent).toContain("Before Sam");
    expect(container.textContent).toContain("After Ana");
    await click("Save");
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/admin/customers/c", expect.objectContaining({ method: "GET" }));
    expect(container.textContent).toContain("details changedChoose which values to keep.");
    expect(container.textContent).toContain("Current: Jess · Yours: Ana");
    expect(container.textContent).toContain("Your changes were not saved.");
    await click("Clear selection");
    expect(container.textContent).not.toContain("Keep mine");
    await click("Select customer");
    await click("Keep mine");
    await click("Save");
    expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({ expectedVersion: 4, firstName: "Ana" });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
