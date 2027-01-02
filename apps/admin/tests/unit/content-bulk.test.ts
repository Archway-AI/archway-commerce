import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BulkResults, collectResults, createBulkScope, fileDeleteDescription, selectedFiles, type BulkResult } from "../../src/app/(admin)/content/bulk-results.tsx";
import type { Answer } from "../../src/lib/action-outcome.ts";
import { filterFiles, type AdminFileItem } from "../../src/lib/files-editor.ts";

const render = (result: BulkResult) => renderToStaticMarkup(createElement(BulkResults, { result }));
const done: Answer = { ok: true, status: 204, data: null, error: null, pending: null, requestId: null };
const pending = (requestId: string): Answer => ({
  ...done, status: 202, data: { status: "pending_approval", requestId },
  pending: { requestId, reason: "Waiting for approval" },
});
const failed = (status: number, error: string): Answer => ({
  ...done, ok: false, status, error, data: { error },
});
const items = ["color / moss", "color / chalk", "color / dusk", "size / dusk", "color / sage"]
  .map((label, index) => ({ id: String(index), label }));

describe("Content bulk results", () => {
  it("names hidden selections in the file warning and counts pending separately in selection order", async () => {
    const base = { kind: "image", alt: null, sizeBytes: 0, createdAt: "2026-01-01" };
    const files: AdminFileItem[] = [
      { ...base, id: "a", mimeType: "image/png", url: "/media/moss.png?temporary=1" },
      { ...base, id: "b", mimeType: "image/jpeg", url: "/media/dusk.jpg" },
    ];
    expect(filterFiles(files, { q: "moss" })).toHaveLength(1);
    const chosen = selectedFiles(files, ["b", "a"]);
    const description = fileDeleteDescription(chosen);
    expect(description).toContain("dusk.jpg (image/jpeg), moss.png (image/png)");
    expect(description).toContain("still be in use");
    expect(description).not.toContain("temporary");
    const duplicateNames = selectedFiles([files[0]!, { ...files[0]!, id: "c" }], ["a", "c"]);
    expect(duplicateNames.map((file) => file.label)).toEqual(["moss.png (image/png) · a", "moss.png (image/png) · c"]);
    const send = vi.fn(async ({ id }: { id: string }) => id === "a" ? pending("req-a") : done);
    const result = await collectResults("Delete files", chosen, send);
    expect(send.mock.calls.map(([row]) => row.id)).toEqual(["b", "a"]);
    const html = render(result);
    expect(html).toContain("Completed 1");
    expect(html).toContain("Awaiting owner approval 1");
    expect(html).toContain('href="/approvals/req-a"');
    expect(html).toContain("for moss.png (image/png)");
  });

  it("shows a status change, a refusal and the pending owner link together", async () => {
    const send = vi.fn<() => Promise<Answer>>()
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce(failed(403, "This change is not permitted."))
      .mockResolvedValueOnce(pending("req_dusk"));
    const result = await collectResults("Set active", items.slice(0, 3), send);
    const html = render(result);
    expect(html).toContain("Set active");
    expect(html).toContain("Completed 1");
    expect(html).toContain("Failed 1");
    expect(html).toContain("This change is not permitted.");
    expect(html).toContain('href="/approvals/req_dusk"');
    expect(result.interrupted).toBe(false);
  });

  it("keeps earlier outcomes and does not attempt any more requests after a lost answer", async () => {
    const send = vi.fn<() => Promise<Answer>>()
      .mockResolvedValueOnce(pending("approval1"))
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce(failed(409, "Version conflict"))
      .mockRejectedValueOnce(new Error("connection lost"));
    const result = await collectResults("Delete entries", items, send);
    expect(send).toHaveBeenCalledTimes(4);
    expect(result.interrupted).toBe(true);
    expect(result.rows.map((row) => row.outcome.kind)).toEqual(["pending", "done", "stale", "unknown", "skipped"]);
    const html = render(result);
    for (const text of ["Completed 1", "Changed since last load 1", "Unconfirmed 1", "Not attempted 1",
      'href="/approvals/approval1"', "color / dusk", "size / dusk", "Reload and check"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("connection lost");
  });

  it("does not claim success on an unrecognized 202 or a server error", async () => {
    const send = vi.fn<() => Promise<Answer>>()
      .mockResolvedValueOnce({ ...done, status: 202 })
      .mockResolvedValueOnce(failed(503, "Unavailable"));
    const result = await collectResults("Set draft", items.slice(0, 2), send);
    expect(result.interrupted).toBe(false);
    expect(render(result)).toContain("Unconfirmed 2");
    expect(render(result)).not.toContain("Completed");
  });

  it("keeps pending visible without building a link from a missing or unusable ID", async () => {
    const ids = ["", " ", "..", "a/b", "bad?query"];
    const result = await collectResults("Delete files", items, async () => pending(ids.shift() ?? ""));
    const html = render(result);
    expect(html).toContain("Awaiting owner approval 5");
    expect(html).not.toContain("Completed");
    expect(html).not.toContain("href=");
  });

  it("waits for the first response before requesting the second and keeps both approval links", async () => {
    let resolveFirst!: (answer: Answer) => void;
    const first = new Promise<Answer>((resolve) => { resolveFirst = resolve; });
    const send = vi.fn<() => Promise<Answer>>()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(pending("second"));
    const collecting = collectResults("Set draft", items.slice(0, 2), send);
    expect(send).toHaveBeenCalledTimes(1);
    resolveFirst(pending("first"));
    const html = render(await collecting);
    expect(html).toContain('href="/approvals/first"');
    expect(html).toContain('href="/approvals/second"');
    expect(html).not.toContain("Completed");
  });
});

describe("Bulk manager lifetime", () => {
  it.each(["Delete files", "Delete entries", "Set active", "Set draft"] as const)(
    "stops %s before the next item when the manager unmounts",
    async (action) => {
      const scope = createBulkScope();
      const unmount = scope.mount();
      let resolve!: (reply: Answer) => void;
      const inFlight = new Promise<Answer>((accept) => { resolve = accept; });
      const send = vi.fn(async () => inFlight);
      const finish = vi.fn();
      const run = scope.run(action, items, send, finish);
      expect(send).toHaveBeenCalledTimes(1);
      unmount();
      resolve(done);
      await run;
      expect(send).toHaveBeenCalledTimes(1);
      expect(finish).not.toHaveBeenCalled();
    },
  );

  it("does not revive a hidden batch or overwrite a later scope's notice", async () => {
    const scope = createBulkScope();
    const leave = scope.mount();
    let resolve!: (reply: Answer) => void;
    const first = new Promise<Answer>((accept) => { resolve = accept; });
    const send = vi.fn(async () => first);
    const finish = vi.fn<(result: BulkResult) => void>();
    const old = scope.run("Set draft", items, send, finish);
    leave();
    const close = scope.mount();
    await scope.run("Set active", items.slice(1, 2), async () => pending("new"), finish);
    resolve(pending("old"));
    await old;
    expect(send).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
    const html = render(finish.mock.calls[0]![0]);
    expect(html).toContain('href="/approvals/new"');
    expect(html).not.toContain("/approvals/old");
    close();
  });

  it("suppresses a late last failure and ignores a new attempt after cleanup", async () => {
    const scope = createBulkScope();
    const leave = scope.mount();
    const send = vi.fn(async () => {
      leave();
      throw new Error("lost answer");
    });
    const finish = vi.fn();
    await scope.run("Delete files", items.slice(0, 1), send, finish);
    await scope.run("Delete files", items, send, finish);
    expect(send).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
  });

  it("completes in order after an initial StrictMode setup, cleanup and setup", async () => {
    const scope = createBulkScope();
    const cleanup = scope.mount();
    cleanup();
    const leave = scope.mount();
    const send = vi.fn(async (item: typeof items[number]) => ({ ...done, data: { id: item.id } }));
    const finish = vi.fn<(result: BulkResult) => void>();
    await scope.run("Set draft", items, send, finish);
    expect(send.mock.calls.map(([item]) => item.id)).toEqual(items.map((item) => item.id));
    expect(finish).toHaveBeenCalledTimes(1);
    const result = finish.mock.calls[0]![0];
    expect(result.interrupted).toBe(false);
    expect(result.rows.map((row) => row.outcome.kind)).toEqual(items.map(() => "done"));
    expect(render(result)).toContain("Completed 5");
    leave();
  });

  it("retains issued outcomes and marks only unissued work as not attempted", async () => {
    let current = true;
    const send = vi.fn<() => Promise<Answer>>()
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce(failed(403, "Unavailable"))
      .mockImplementationOnce(async () => {
        current = false;
        return pending("last");
      });
    const result = await collectResults("Delete entries", items, send, () => current);
    expect(send).toHaveBeenCalledTimes(3);
    expect(result.interrupted).toBe(true);
    expect(result.rows.map((row) => row.outcome.kind)).toEqual(["done", "refused", "pending", "skipped", "skipped"]);
    expect(render(result)).toContain('href="/approvals/last"');
  });
});
