import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ImportForm, ImportResult, type ImportJob } from "../../src/app/(admin)/settings/migrate-from-shopify/import-form.tsx";

// Server rendering has no portal target. Exercise both the form and its panel footer.
vi.mock("@archwayai/ui/ui", async (original) => ({
  ...await original<typeof import("@archwayai/ui/ui")>(),
  SidePanel: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => createElement("aside", null, children, footer),
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/", useSearchParams: () => new URLSearchParams(), useRouter: () => ({}) }));

const job: ImportJob = { id: "a", dryRun: true, mode: "files", status: "completed", stage: "complete", completed: 1, total: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" };

it("starts in preview and links to the selected run", () => {
  const html = renderToStaticMarkup(createElement(ImportForm, { initialJobs: [job], focus: "products" }));
  expect(html).toContain("Start preview");
  expect(html).toMatch(/Products.*Customers.*Orders.*More files.*Order transactions.*Gift cards/s);
  expect(html.match(/type="file"/g)).toHaveLength(9);
  expect(html).toContain('form="import-source"');
  expect(html).toMatch(/Import source.*Recent imports.*Started.*What.*Status.*Preview, export files.*View report/s);
  expect(html).toContain("/settings/migrate-from-shopify/a");
});
it.each([true, false])("identifies a preview and keeps both report formats for dryRun=%s", dryRun => {
  const report = { text: "Sample report", json: { dryRun, counts: { products: { create: 1 } }, checklist: ["Review products"] } };
  const html = renderToStaticMarkup(createElement(ImportResult, { job: { ...job, dryRun }, report }));
  expect(html.includes("Set up import")).toBe(dryRun);
  if (dryRun) expect(html).toContain('href="/settings/migrate-from-shopify"');
  expect(html.includes("Preview complete")).toBe(dryRun);
  expect(html.includes("Nothing in your store has changed.")).toBe(dryRun);
  for (const text of ["Download JSON", "Download report", "Review products", "Sample report"]) expect(html).toContain(text);
});

it("does not turn unavailable import history into an empty list", () => {
  const html = renderToStaticMarkup(createElement(ImportForm, { initialJobs: null }));
  expect(html).toContain("Recent imports are unavailable");
  expect(html).not.toContain("No import jobs yet");
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: () => ({ principal: { role: "staff" } }) }));

it.each(["same", "different job", "different mode"])("shows a report only for the requested run (%s)", async scenario => {
  const { default: ImportReport } = await import("../../src/app/(admin)/settings/migrate-from-shopify/[id]/page.tsx");
  const id = "00000000-0000-4000-8000-000000000001";
  const path = "/import-jobs/" + id;
  read.mockReset().mockResolvedValueOnce({ ok: true, data: { ...job, id: scenario === "different job" ? job.id : id } })
    .mockResolvedValueOnce({ ok: true, data: { text: "Run details", json: { dryRun: scenario !== "different mode", counts: {}, checklist: [] } } });
  const out = renderToStaticMarkup(await ImportReport({ params: Promise.resolve({ id }) }));
  expect(read.mock.calls.map(call => call[1])).toEqual(scenario === "different job" ? [path] : [path, path + "/report"]);
  expect(out.includes("Run details")).toBe(scenario === "same");
  if (scenario !== "same") expect(out).toContain('role="alert"');
});

it("shows progress before the source and withholds unfinished reports", () => {
  const html = renderToStaticMarkup(createElement(ImportForm, { initialJobs: [{ ...job, status: "running", total: 5 }] }));
  expect(html).toMatch(/Import status.*1 of 5 records processed.*Running.*Import source/s);
  expect(html).not.toContain("View report");
});

it("counts source records once and keeps approval and error totals visible", () => {
  const report = { text: "Report", json: { dryRun: true, counts: { product: { create: 3, unchanged: 1, pending_approval: 2, error: 1 } }, checklist: [] } };
  const html = renderToStaticMarkup(createElement(ImportResult, { job, report }));
  expect(html).toMatch(/In Shopify<\/span>7<\/td>/);
  expect(html).toMatch(/Awaiting approval<\/span>2<\/td>/);
  expect(html).toMatch(/Errors<\/span>1<\/td>/);
});

it("links to active runs and shows progress without requesting a finished report", async () => {
  const { default: ImportReport } = await import("../../src/app/(admin)/settings/migrate-from-shopify/[id]/page.tsx");
  const id = "00000000-0000-4000-8000-000000000001";
  const running = { ...job, id, status: "running" as const, dryRun: false };
  const list = renderToStaticMarkup(createElement(ImportForm, { initialJobs: [running] }));
  expect(list).toContain(`href="/settings/migrate-from-shopify/${id}"`);
  read.mockReset().mockResolvedValueOnce({ ok: true, data: running });
  const out = renderToStaticMarkup(await ImportReport({ params: Promise.resolve({ id }) }));
  expect(read).toHaveBeenCalledTimes(1);
  expect(out).toContain("Import in progress");
  expect(out).toContain("Import status");
  expect(out).toMatch(/disabled=""[^>]*>Download report/);
  expect(out).toContain("Refresh");
});

it("keeps the year in the recent imports table and the full timestamp on hover", () => {
  const html = renderToStaticMarkup(createElement(ImportForm, { initialJobs: [{ ...job, createdAt: "2021-03-07T11:00:00Z" }] }));
  expect(html).toMatch(/<span title="2021-03-07T11:00:00Z"[^>]*>7 Mar 2021<\/span>/);
});

it("groups actual skipped rows and keeps the reason and the source references available", () => {
  const items = ["A", "B"].map(ref => ({ ref, kind: "customer", action: "skip", detail: "Customer was redacted" }));
  const report = { text: "Report", json: { dryRun: true, counts: { customer: { skip: 2 } }, items, checklist: [] } };
  const html = renderToStaticMarkup(createElement(ImportResult, { job, report }));
  expect(html).toContain("2 customers skipped");
  expect(html).toContain("Customer was redacted");
  expect(html).toContain("See rows");
  expect(html).not.toContain(">A<");
});

it("explains a privacy skip and keeps the card warning visible", () => {
  const items = [{ ref: "A", kind: "customer", action: "skip", detail: "this customer was redacted (privacy request); nothing is imported over it" }];
  const report = { text: "", json: { dryRun: true, counts: {}, items, checklist: ["Never copy card numbers."] } };
  const html = renderToStaticMarkup(createElement(ImportResult, { job, report }));
  expect(html).toContain("This customer’s details were erased on request. The import leaves them erased.");
  expect(html).toMatch(/Never copy card numbers.*For developers/s);
});
