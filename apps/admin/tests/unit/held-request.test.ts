import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getHeldScope, lockedBody, memoryStore, parseHeld, redactHeldBodies, REFUND_INTENT_STORAGE_PREFIX, sameFingerprint, setHeldScope, sharedStore, type Held } from "../../src/lib/held-request.ts";

const held = (over: Partial<Held> = {}): Held => ({ key: "ui-refund-o1-abc", fingerprint: '{"amountMinor":137}', locked: true, startedAt: 1_800_000_000_000, ...over });

/** What a browser's sessionStorage is, for the part this module uses. */
function fakeStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k), items,
    get length() { return items.size; }, key: (i: number) => [...items.keys()][i] ?? null,
  };
}

describe("a hold is {key, fingerprint, locked, startedAt}, read back exactly or not at all", () => {
  test("a stored hold reads back including provider_pending deadEnd, refundId, and refundIds", () => {
    const h = held({ requestId: "req-1", deadEnd: "refused" });
    expect(parseHeld(JSON.stringify(h))).toEqual(h);
    const pending = held({
      requestId: "req-2",
      deadEnd: "provider_pending",
      refundId: "pp_ref_77",
      refundIds: ["pp_ref_77", "pp_ref_78"],
    });
    expect(parseHeld(JSON.stringify(pending))).toEqual(pending);
  });

  test("parseHeld trims, deduplicates, and validates refundIds, omitting invalid or empty arrays", () => {
    const normalized = parseHeld(JSON.stringify({
      ...held({ deadEnd: "provider_pending", refundId: "re_leg1" }),
      refundIds: [" re_leg1 ", "", "   ", 42, null, "re_leg2", "re_leg1"],
    }));
    expect(normalized?.refundIds).toEqual(["re_leg1", "re_leg2"]);

    const emptyArray = parseHeld(JSON.stringify({ ...held(), refundIds: [] }));
    expect(emptyArray).toEqual(held());
    expect("refundIds" in (emptyArray ?? {})).toBe(false);

    const invalidEntries = parseHeld(JSON.stringify({ ...held(), refundIds: ["", "  ", 99, {}] }));
    expect(invalidEntries).toEqual(held());
    expect("refundIds" in (invalidEntries ?? {})).toBe(false);

    const nonArray = parseHeld(JSON.stringify({ ...held(), refundIds: "re_leg1" }));
    expect(nonArray).toEqual(held());
    expect("refundIds" in (nonArray ?? {})).toBe(false);
  });

  test.each([
    ["nothing", null], ["empty", ""], ["not JSON", "{"], ["a string", '"x"'], ["no key", '{"fingerprint":"","locked":true,"startedAt":1}'],
    ["an empty key", '{"key":"","fingerprint":"","locked":true,"startedAt":1}'], ["locked is not a boolean", '{"key":"k","fingerprint":"","locked":"yes","startedAt":1}'],
    ["no time", '{"key":"k","fingerprint":"","locked":false}'],
  ])("%s is no hold", (_name, raw) => {
    expect(parseHeld(raw as string | null)).toBeNull();
  });
});

describe("holds are kept per action, in sessionStorage, and survive the form", () => {
  let storage: ReturnType<typeof fakeStorage>;
  beforeEach(() => { storage = fakeStorage(); vi.stubGlobal("sessionStorage", storage); });
  afterEach(() => { vi.unstubAllGlobals(); sharedStore.set("ui-refund-o1", null); sharedStore.set("ui-close-o1", null); sharedStore.set("ui-open-o1", null); });

  test("a hold written by one screen is read by the next one, and by a reload (a fresh read of storage)", () => {
    sharedStore.set("ui-refund-o1", held());
    expect(sharedStore.get("ui-refund-o1")).toEqual(held());
    expect([...storage.items.keys()]).toEqual(["archway.held:ui-refund-o1"]);
  });

  test("Archive and Unarchive are two actions: one's hold is not the other's (finding 6)", () => {
    sharedStore.set("ui-close-o1", held({ key: "ui-close-o1-aaa", fingerprint: "" }));
    expect(sharedStore.get("ui-open-o1")).toBeNull();
    sharedStore.set("ui-open-o1", held({ key: "ui-open-o1-bbb", fingerprint: "" }));
    expect(sharedStore.get("ui-close-o1")?.key).toBe("ui-close-o1-aaa");
    expect(sharedStore.get("ui-open-o1")?.key).toBe("ui-open-o1-bbb");
  });

  test("letting a hold go removes it everywhere", () => {
    sharedStore.set("ui-refund-o1", held());
    sharedStore.set("ui-refund-o1", null);
    expect(sharedStore.get("ui-refund-o1")).toBeNull();
    expect(storage.items.size).toBe(0);
  });

  test("a form that opens again is filled with the body of the unknown request, and only while it is unknown", () => {
    sharedStore.set("ui-refund-o1", held());
    expect(lockedBody<{ amountMinor: number }>("ui-refund-o1")).toEqual({ amountMinor: 137 });
    sharedStore.set("ui-refund-o1", held({ locked: false }));
    expect(lockedBody("ui-refund-o1")).toBeNull();
    sharedStore.set("ui-refund-o1", held({ fingerprint: "not json" }));
    expect(lockedBody("ui-refund-o1")).toBeNull();
  });

  test("when storage is blocked, the hold lives in memory for as long as the page does", () => {
    vi.stubGlobal("sessionStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } });
    sharedStore.set("ui-refund-o1", held());
    expect(sharedStore.get("ui-refund-o1")).toEqual(held());
    sharedStore.set("ui-refund-o1", null);
    expect(sharedStore.get("ui-refund-o1")).toBeNull();
  });
});

test("a memory store is private to its hook: a write that cannot double keeps its key only as long as its form", () => {
  const a = memoryStore();
  const b = memoryStore();
  a.set("ui-comment-o1", held({ key: "ui-comment-o1-x" }));
  expect(a.get("ui-comment-o1")?.key).toBe("ui-comment-o1-x");
  expect(b.get("ui-comment-o1")).toBeNull();
});

describe("storage that is full still holds the key (LOOPFIX5 F1)", () => {
  afterEach(() => { vi.unstubAllGlobals(); sharedStore.set("ui-refund-o1", null); });

  /** The browser's quota is used up: reads answer, writes throw. */
  const full = () => { const f = fakeStorage(); vi.stubGlobal("sessionStorage", { ...f, setItem: () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); } }); return f; };

  test("a hold that could not be written is read back from the copy in memory, not as 'no hold'", () => {
    full();
    sharedStore.set("ui-refund-o1", held());
    expect(sharedStore.get("ui-refund-o1")).toEqual(held());
    expect(lockedBody<{ amountMinor: number }>("ui-refund-o1")).toEqual({ amountMinor: 137 });
  });

  test("letting it go removes the copy too", () => {
    full();
    sharedStore.set("ui-refund-o1", held());
    sharedStore.set("ui-refund-o1", null);
    expect(sharedStore.get("ui-refund-o1")).toBeNull();
  });
});

describe("a hold belongs to the person who made it, in the shop it was made in (LOOPFIX5 FU2)", () => {
  let storage: ReturnType<typeof fakeStorage>;
  beforeEach(() => { storage = fakeStorage(); vi.stubGlobal("sessionStorage", storage); });
  afterEach(() => {
    for (const scope of ["org-1:ann", "org-1:ben", "org-2:ann", ""]) { setHeldScope(scope); sharedStore.set("ui-refund-o1", null); }
    vi.unstubAllGlobals();
  });

  test("another person who signs in in the same tab does not read, and is not given, the first person's key", () => {
    setHeldScope("org-1:ann");
    sharedStore.set("ui-refund-o1", held({ key: "ui-refund-o1-ann" }));
    setHeldScope("org-1:ben");
    expect(sharedStore.get("ui-refund-o1")).toBeNull();
    expect(lockedBody("ui-refund-o1")).toBeNull();
    setHeldScope("org-1:ann");
    expect(sharedStore.get("ui-refund-o1")?.key).toBe("ui-refund-o1-ann");
  });

  test("the same person in another shop has none of it either", () => {
    setHeldScope("org-1:ann");
    sharedStore.set("ui-refund-o1", held());
    setHeldScope("org-2:ann");
    expect(sharedStore.get("ui-refund-o1")).toBeNull();
  });

  test("with storage full, the copy in memory is scoped too: the next person is not handed it", () => {
    vi.stubGlobal("sessionStorage", { ...storage, setItem: () => { throw new Error("quota"); } });
    setHeldScope("org-1:ann");
    sharedStore.set("ui-refund-o1", held());
    setHeldScope("org-1:ben");
    expect(sharedStore.get("ui-refund-o1")).toBeNull();
    setHeldScope("org-1:ann");
    expect(sharedStore.get("ui-refund-o1")).toEqual(held());
  });
});

describe("a sign-out takes the readable body out of every hold and keeps the key (LOOPFIX5 FU2)", () => {
  let storage: ReturnType<typeof fakeStorage>;
  beforeEach(() => { storage = fakeStorage(); vi.stubGlobal("sessionStorage", storage); setHeldScope("org-1:ann"); });
  afterEach(() => { sharedStore.set("ui-refund-o1", null); setHeldScope(""); vi.unstubAllGlobals(); });

  const body = JSON.stringify({ amountMinor: 137, reason: "customer said the card was stolen" });

  test("the note is not in storage afterwards, the key is, and the same person's next press still finds its request", () => {
    sharedStore.set("ui-refund-o1", held({ fingerprint: body }));
    redactHeldBodies();
    const text = [...storage.items.values()].join("");
    expect(text).not.toContain("stolen");
    expect(text).not.toContain("137");
    const kept = sharedStore.get("ui-refund-o1")!;
    expect(kept.key).toBe("ui-refund-o1-abc");
    expect(kept.locked).toBe(true);
    expect(lockedBody("ui-refund-o1")).toBeNull();
    expect(sameFingerprint(kept.fingerprint, body)).toBe(true);
    expect(sameFingerprint(kept.fingerprint, JSON.stringify({ amountMinor: 138, reason: "customer said the card was stolen" }))).toBe(false);
  });

  test("a hold whose body was already taken out is left as it is", () => {
    sharedStore.set("ui-refund-o1", held({ fingerprint: body }));
    redactHeldBodies();
    const once = [...storage.items.values()].join("|");
    redactHeldBodies();
    expect([...storage.items.values()].join("|")).toBe(once);
  });

  test("storage that is full or blocked does not break the sign-in page", () => {
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => { throw new Error("quota"); }, get length() { throw new Error("blocked"); }, key: () => { throw new Error("blocked"); } });
    sharedStore.set("ui-refund-o1", held({ fingerprint: body }));
    expect(() => redactHeldBodies()).not.toThrow();
    expect(sharedStore.get("ui-refund-o1")?.key).toBe("ui-refund-o1-abc");
    expect(JSON.stringify(sharedStore.get("ui-refund-o1"))).not.toContain("stolen");
  });

  test("redactHeldBodies purges all archway:refund-intent:* keys from sessionStorage on sign-out/sign-in", () => {
    expect(getHeldScope()).toBe("org-1:ann");
    storage.setItem(`${REFUND_INTENT_STORAGE_PREFIX}org-1:ann:ord-1`, '{"version":1}');
    storage.setItem(`${REFUND_INTENT_STORAGE_PREFIX}ord-2`, '{"version":1}');
    storage.setItem("unrelated.key", "keep-me");
    sharedStore.set("ui-refund-o1", held({ fingerprint: body }));

    redactHeldBodies();

    expect(storage.items.has(`${REFUND_INTENT_STORAGE_PREFIX}org-1:ann:ord-1`)).toBe(false);
    expect(storage.items.has(`${REFUND_INTENT_STORAGE_PREFIX}ord-2`)).toBe(false);
    expect(storage.getItem("unrelated.key")).toBe("keep-me");
  });
});
