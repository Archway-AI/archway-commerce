import { expect, test, vi } from "vitest";
import { group, saveSegmentChange } from "../../src/lib/segments.ts";

const draft = { name: "VIP", description: null, queryAst: group({ field: "tag", op: "has", value: "vip" }) };
const before = { ...draft, id: "segment", version: 4 };

test("creation uses the id and version assigned by the engine", async () => {
  const result = await saveSegmentChange({ kind: "save", draft, before: null }, async (url, init) => {
    expect(url).toBe("/api/admin/customer-segments");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(draft);
    return Response.json({ segment: before }, { status: 201 });
  });
  expect(result).toEqual({ kind: "saved", segment: before });
});

test("updates send only the edited segment and its own expected version", async () => {
  const update = { ...draft, name: "New name" };
  const segment = { ...before, ...update, version: 5 };
  const result = await saveSegmentChange({ kind: "save", draft: update, before }, async (url, init) => {
    expect(url).toBe("/api/admin/customer-segments/segment");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ name: update.name, expectedVersion: 4 });
    return Response.json({ segment });
  });
  expect(result).toEqual({ kind: "saved", segment });
});

test("a stale delete reports the conflict without retrying with a newer version", async () => {
  const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.method).toBe("DELETE");
    expect(JSON.parse(String(init?.body))).toEqual({ expectedVersion: 4 });
    return Response.json({ error: "Version conflict" }, { status: 409 });
  });
  await expect(saveSegmentChange({ kind: "delete", before }, send)).rejects.toThrow("Version conflict");
  expect(send).toHaveBeenCalledTimes(1);
});

test("a request awaiting approval leaves the current segment unchanged", async () => {
  const result = await saveSegmentChange({ kind: "delete", before }, async () => Response.json({ status: "pending_approval" }, { status: 202 }));
  expect(result).toEqual({ kind: "approval" });
});
