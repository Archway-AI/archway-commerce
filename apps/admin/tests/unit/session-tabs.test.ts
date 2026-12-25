import { afterEach, expect, it, vi } from "vitest";
import { shareSession, tabSession } from "../../src/lib/session-tabs.ts";

const open: Array<() => void> = [];
const tab = (scope: string, onOther = vi.fn()) => {
  const close = shareSession(scope, onOther);
  open.push(close);
  return { onOther, close };
};
const delivered = () => new Promise((done) => setTimeout(done, 50));

afterEach(() => {
  vi.unstubAllGlobals();
  for (const close of open.splice(0)) close();
});

it("tells an open tab that another one signed in to another store", async () => {
  const old = tab("store A");
  const fresh = tab("store B");
  await delivered();
  expect(old.onOther).toHaveBeenCalledTimes(1);
  expect(fresh.onOther).not.toHaveBeenCalled();
});

it("leaves tabs of the same session alone", async () => {
  const one = tab("store A");
  const two = tab("store A");
  await delivered();
  expect(one.onOther).not.toHaveBeenCalled();
  expect(two.onOther).not.toHaveBeenCalled();
});

it("reaches a tab that was drawn late with the former session", async () => {
  const drawn: string[] = [];
  const load = (session: string) => {
    drawn.push(session);
    const { close } = tab(session, vi.fn(() => {
      close();
      load("store B");
    }));
  };
  load("store B");
  await delivered();
  load("store A");
  await delivered();
  await delivered();
  expect(drawn).toEqual(["store B", "store A", "store B", "store B"]);
});

it("ignores anything that is not a session", async () => {
  const one = tab("store A");
  const channel = new BroadcastChannel("archway-admin-session");
  channel.postMessage({ store: "B" });
  await delivered();
  channel.close();
  expect(one.onOther).not.toHaveBeenCalled();
});

const person = { orgId: "org_1", via: "console" as const, id: "key_1", name: "console:user_1", role: "owner" as const };

it("is the same session when one person signs in through Console again", () => {
  expect(tabSession({ ...person, id: "key_2" })).toBe(tabSession(person));
});

it.each([
  ["another store", { orgId: "org_2" }],
  ["another person", { name: "console:user_2" }],
  ["another role", { role: "staff" as const }],
])("is a different session for %s", (_what, change) => {
  expect(tabSession({ ...person, ...change })).not.toBe(tabSession(person));
});

it("tells two store keys apart although they have the same name", () => {
  const key = { orgId: "org_1", id: "key_1", name: "Front desk", role: "staff" as const };
  expect(tabSession({ ...key, id: "key_2" })).not.toBe(tabSession(key));
});

it("does nothing in a browser without the channel", () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  expect(() => tab("store A").close()).not.toThrow();
});
