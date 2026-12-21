import { describe, expect, test } from "vitest";
import { EMPTY_CRITERIA, saveSegmentChange, type CustomerSegment } from "../../src/lib/segments.ts";

const seg = (id: string, name: string, updatedAt = "2026-12-01T00:00:00.000Z"): CustomerSegment =>
  ({ id, name, criteria: EMPTY_CRITERIA, updatedAt });

/** The engine's PUT /preferences/:key as the admin sees it: a stale expectedVersion is a 409, GET of an unset key is a 404. */
function preferenceStore(initial: CustomerSegment[]) {
  const store = { version: initial.length ? 1 : 0, value: initial as unknown, hold: false };
  const send = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!init?.method || init.method === "GET") {
      return store.version === 0
        ? Response.json({ error: "Preference not set" }, { status: 404 })
        : Response.json({ key: "segments.customers", value: store.value, version: store.version });
    }
    if (store.hold) return Response.json({ status: "pending_approval", requestId: "req-1" }, { status: 202 });
    const body = JSON.parse(String(init.body)) as { value: unknown; expectedVersion: number };
    if (body.expectedVersion !== store.version) {
      return Response.json({ error: `preference segments.customers is at version ${store.version}, not ${body.expectedVersion}` }, { status: 409 });
    }
    store.version += 1;
    store.value = body.value;
    return Response.json({ key: "segments.customers", value: store.value, version: store.version });
  };
  const names = () => (store.value as CustomerSegment[]).map((s) => s.name).sort();
  return { store, send, names };
}

describe("saving a segment while another tab writes the same list", () => {
  test("two writers add different segments: both survive", async () => {
    const a = seg("a", "Alpha");
    const { send, names, store } = preferenceStore([a]);
    const first = await saveSegmentChange({ kind: "save", segment: seg("b", "Beta"), before: null }, { list: [a], version: 1 }, send);
    expect(first.kind).toBe("saved");
    const second = await saveSegmentChange({ kind: "save", segment: seg("c", "Gamma"), before: null }, { list: [a], version: 1 }, send);
    expect(second).toMatchObject({ kind: "saved", version: 3 });
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(store.version).toBe(3);
  });

  test("two writers edit the same segment: the later one is told, and the earlier one's edit is kept", async () => {
    const a = seg("a", "Alpha");
    const { send, names } = preferenceStore([a]);
    const first = await saveSegmentChange({ kind: "save", segment: seg("a", "Alpha one", "2026-12-02T00:00:00.000Z"), before: a }, { list: [a], version: 1 }, send);
    expect(first.kind).toBe("saved");
    const second = await saveSegmentChange({ kind: "save", segment: seg("a", "Alpha two", "2026-12-03T00:00:00.000Z"), before: a }, { list: [a], version: 1 }, send);
    expect(second).toMatchObject({ kind: "conflict", message: expect.stringContaining("another tab") });
    if (second.kind !== "conflict") throw new Error("expected a conflict");
    expect(second.list.map((s) => s.name)).toEqual(["Alpha one"]);
    expect(second.version).toBe(2);
    expect(names()).toEqual(["Alpha one"]);
  });

  test("an edit in one tab and an unrelated rename in another both survive", async () => {
    const a = seg("a", "Alpha");
    const b = seg("b", "Beta");
    const { send, names } = preferenceStore([a, b]);
    await saveSegmentChange({ kind: "save", segment: seg("a", "Alpha one"), before: a }, { list: [a, b], version: 1 }, send);
    const second = await saveSegmentChange({ kind: "save", segment: seg("b", "Beta one"), before: b }, { list: [a, b], version: 1 }, send);
    expect(second.kind).toBe("saved");
    expect(names()).toEqual(["Alpha one", "Beta one"]);
  });

  test("deleting a segment another tab just edited keeps the edit and says so", async () => {
    const a = seg("a", "Alpha");
    const { send, names } = preferenceStore([a]);
    await saveSegmentChange({ kind: "save", segment: seg("a", "Alpha one", "2026-12-02T00:00:00.000Z"), before: a }, { list: [a], version: 1 }, send);
    const deleted = await saveSegmentChange({ kind: "delete", before: a }, { list: [a], version: 1 }, send);
    expect(deleted.kind).toBe("conflict");
    expect(names()).toEqual(["Alpha one"]);
  });

  test("an edit to a segment another tab deleted is not written back", async () => {
    const a = seg("a", "Alpha");
    const { send, names } = preferenceStore([a]);
    await saveSegmentChange({ kind: "delete", before: a }, { list: [a], version: 1 }, send);
    const edited = await saveSegmentChange({ kind: "save", segment: seg("a", "Alpha two"), before: a }, { list: [a], version: 1 }, send);
    expect(edited).toMatchObject({ kind: "conflict", message: expect.stringContaining("deleted") });
    expect(names()).toEqual([]);
  });

  test("an approval hold is reported as sent for approval, not saved", async () => {
    const { send, store } = preferenceStore([]);
    store.hold = true;
    expect(await saveSegmentChange({ kind: "save", segment: seg("a", "Alpha"), before: null }, { list: [], version: 0 }, send)).toEqual({ kind: "approval" });
  });
});
