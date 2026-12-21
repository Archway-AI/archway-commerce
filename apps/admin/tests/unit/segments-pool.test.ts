import { expect, test } from "vitest";
import { group, loadMembers } from "../../src/lib/segments.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

test("the admin proxy forwards segment reads and writes", () => {
  expect(proxyPathProblem(["customer-segments", "preview"], "POST", "staff")).toBeNull();
  expect(proxyPathProblem(["customer-segments", "id", "members"], "GET", "staff")).toBeNull();
  expect(proxyPathProblem(["customer-segments", "id"], "PATCH", "staff")).toBeNull();
});

test("unsaved previews send the AST as JSON and use the full server count", async () => {
  const queryAst = group({ field: "amount_spent_minor", op: "gte", value: "9007199254740993" });
  const page = { customers: [{ id: "first", email: null }], total: 5000 };
  const signal = new AbortController().signal;
  const result = await loadMembers({ queryAst }, 0, signal, async (url, init) => {
    expect(url).toBe("/api/admin/customer-segments/preview?redacted=false&first=25&offset=0");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(signal);
    expect(JSON.parse(String(init?.body))).toEqual({ queryAst });
    return Response.json(page);
  });
  expect(result).toEqual(page);
});

test("a saved segment reads just the requested page from the members route", async () => {
  const page = { customers: [], total: 29 };
  const result = await loadMembers({ id: "saved" }, 50, new AbortController().signal, async (url, init) => {
    expect(url).toBe("/api/admin/customer-segments/saved/members?redacted=false&first=25&offset=50");
    expect(init?.body).toBeUndefined();
    expect(init?.cache).toBe("no-store");
    return Response.json(page);
  });
  expect(result).toEqual(page);
});

test("evaluation errors are never displayed as empty matches", async () => {
  await expect(loadMembers({ id: "saved" }, 0, new AbortController().signal, async () =>
    Response.json({ error: "Segment unavailable" }, { status: 404 }),
  )).rejects.toThrow("Segment unavailable");
});
