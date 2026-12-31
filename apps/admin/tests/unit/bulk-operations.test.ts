// The bulk operations history: the helpers that read the engine's list and the screen as a merchant sees it.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QUERY_PREVIEW_LENGTH, bulkOperationRow, canCancel, cancelPath, listPath, readBulkOperations, statusTone, truncateQuery, type BulkOperation,
} from "../../src/lib/bulk-operations.ts";
import { ALLOWED_PREFIXES, proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";
import type { SessionData } from "../../src/lib/session.ts";

vi.mock("../../src/app/(admin)/settings/apps/page.tsx", () => ({ default: () => "Installed apps" }));
vi.mock("../../src/components/editor-panel.tsx", () => ({ EditorPanel: ({ children }: { children: unknown }) => children }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }), usePathname: () => "/settings/bulk-operations" }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));

const { default: BulkOperationsPage } = await import("../../src/app/(admin)/settings/bulk-operations/page.tsx");
const { requireServerSession } = await import("../../src/lib/principal.ts");

const OWNER: SessionData = {
  principal: { id: "owner", name: "Store owner", kind: "person", role: "owner", orgId: "org-1", orgName: "Harbor Goods", currency: "USD", timezone: "UTC" },
  key: "fixture", exp: 1800000000, sid: "fixture-session-id-0001",
};

const op = (over: Partial<BulkOperation>): BulkOperation => ({
  id: "b1", gid: "gid://shopify/BulkOperation/1", type: "query", status: "completed", errorCode: null, query: "{ products { edges { node { id } } } }",
  objectCount: 1200, rootObjectCount: 300, fileSize: 2048, appId: null, createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:05.000Z",
  completedAt: "2026-12-01T10:02:00.000Z", ...over,
});

const LONG_QUERY = `{ products { edges { node { id title ${"description ".repeat(20)}} } } }`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("readBulkOperations", () => {
  it("reads the list in the engine's order and keeps every field", () => {
    const list = readBulkOperations({ bulkOperations: [op({ id: "new" }), op({ id: "old", status: "failed", errorCode: "ACCESS_DENIED", fileSize: null, completedAt: null })] });
    expect(list?.map((o) => o.id)).toEqual(["new", "old"]);
    expect(list?.[1]).toMatchObject({ status: "failed", errorCode: "ACCESS_DENIED", fileSize: null, completedAt: null });
  });

  it("refuses a shape that is not a list and drops an entry that is not a run", () => {
    expect(readBulkOperations(null)).toBeNull();
    expect(readBulkOperations({ bulkOperations: "x" })).toBeNull();
    expect(readBulkOperations({ error: "nope" })).toBeNull();
    expect(readBulkOperations({ bulkOperations: [null, { id: "a" }, { ...op({}), status: "paused" }, { ...op({}), type: "export" }, op({ id: "ok" })] })?.map((o) => o.id)).toEqual(["ok"]);
    expect(readBulkOperations({ bulkOperations: [] })).toEqual([]);
  });
});

describe("a run's row", () => {
  it("offers Cancel for a run that has not finished and for no other", () => {
    expect(canCancel("created")).toBe(true);
    expect(canCancel("running")).toBe(true);
    for (const status of ["canceling", "canceled", "completed", "failed", "expired"] as const) expect(canCancel(status)).toBe(false);
  });

  it("shows objects, file size and times in plain text, with a dash for what is missing", () => {
    const done = bulkOperationRow(op({}), "UTC");
    expect(done).toMatchObject({ objects: "1,200 / 300", fileSize: "2.0 KB", created: "1 Dec 2026, 10:00", completed: "1 Dec 2026, 10:02", cancelable: false });
    expect(bulkOperationRow(op({ status: "running", fileSize: null, completedAt: null }), "UTC")).toMatchObject({ fileSize: "—", completed: "—", cancelable: true });
  });

  it("cuts a long query to one line and keeps the full text", () => {
    expect(truncateQuery("{\n  a\n  b\n}")).toBe("{ a b }");
    const cut = truncateQuery(LONG_QUERY);
    expect(cut).toHaveLength(QUERY_PREVIEW_LENGTH);
    expect(cut.endsWith("…")).toBe(true);
    expect(bulkOperationRow(op({ query: LONG_QUERY })).query).toBe(LONG_QUERY);
  });

  it("gives every status a tone", () => {
    expect(statusTone("completed")).toBe("success");
    expect(statusTone("failed")).toBe("danger");
    expect(statusTone("running")).toBe("warning");
  });
});

describe("the proxy and the paths", () => {
  it("names the list and the cancel route as the engine does", () => {
    expect(listPath).toBe("/bulk-operations?limit=50");
    expect(cancelPath("a/b c")).toBe("/bulk-operations/a%2Fb%20c/cancel");
  });

  it("lets the Cancel POST reach the engine through the Admin proxy", () => {
    expect(ALLOWED_PREFIXES.has("bulk-operations")).toBe(true);
    expect(proxyPathProblem(["bulk-operations", "b1", "cancel"], "POST", "owner")).toBeNull();
  });
});

describe("the Bulk operations page", () => {
  const render = async (answer: Response | Error) => {
    vi.mocked(requireServerSession).mockResolvedValue(OWNER);
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      urls.push(String(input));
      if (answer instanceof Error) throw answer;
      return answer;
    }));
    const html = renderToStaticMarkup(await BulkOperationsPage()).replace(/<!-- -->/g, "");
    return { html, urls };
  };

  it("asks the engine for the newest 50 runs of the shop", async () => {
    const { urls } = await render(Response.json({ bulkOperations: [] }));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/admin/v1/orgs/org-1/bulk-operations?limit=50");
  });

  it("draws one row per run with a Cancel button only on a created or running one, and no h1 of its own", async () => {
    const { html } = await render(Response.json({
      bulkOperations: [
        op({ id: "r", status: "running", type: "mutation", completedAt: null, fileSize: null }),
        op({ id: "c", status: "created", completedAt: null }),
        op({ id: "d", status: "completed", query: LONG_QUERY }),
        op({ id: "f", status: "failed", errorCode: "INTERNAL_SERVER_ERROR" }),
      ],
    }));
    // The title bar takes the page title from <Page>; the page draws no heading or menu of its own.
    expect(html.match(/<li class="rounded-lg border border-line text-sm">/g)).toHaveLength(4);
    expect(html.match(/<dt>Rows<\/dt>/g)).toHaveLength(2);
    expect(html.match(/>Cancel run<\/button>/g)).toHaveLength(2);
    expect(html).toContain("1,200 / 300");
    expect(html).toContain("INTERNAL_SERVER_ERROR");
    expect(html).toContain(">Download</button>");
    expect(html).toContain('data-slot="disclosure"');
    expect(html).toContain(LONG_QUERY);
    expect(html).not.toContain("<h1");
  });

  it("explains an empty list", async () => {
    const { html } = await render(Response.json({ bulkOperations: [] }));
    expect(html).toContain("No bulk operations yet");
    expect(html).toContain("app, staff member, or agent");
    expect(html).not.toContain('class="divide-y divide-line"');
  });

  it("keeps the cancel confirmation modal locked while the cancel request is in flight", async () => {
    const src = (await import("node:fs")).readFileSync(new URL("../../src/app/(admin)/settings/bulk-operations/bulk-operations-table.tsx", import.meta.url), "utf8");
    expect(src).toMatch(/onClose=\{\(\) => \{\s*if \(!busy\) setConfirming\(null\);\s*\}\}/);
    expect(src).toContain('disabled={busy} onClick={() => setConfirming(null)}>Keep running</button>');
  });

  it("shows a plain sentence, not the table, when the list can't be read", async () => {
    const down = await render(new Error("connect ECONNREFUSED"));
    expect(down.html).toContain('role="alert"');
    expect(down.html).toContain("Something went wrong on our side. Try again in a moment.");
    expect(down.html).not.toContain('class="divide-y divide-line"');
    const garbled = await render(Response.json({ nope: true }));
    expect(garbled.html).toContain("The bulk operations could not be read.");
  });
});

it("distinguishes missing row counts from an empty export", () => {
  const runs = readBulkOperations({ bulkOperations: [{ ...op({}), objectCount: undefined }, op({ objectCount: 0 })] })!;
  expect(bulkOperationRow(runs[0]!).objects).toBe("— / 300");
  expect(bulkOperationRow(runs[1]!).objects).toBe("0 / 300");
});
