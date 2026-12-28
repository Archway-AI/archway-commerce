import { expect, it, vi } from "vitest";
import { subscriptionCustomerNames } from "../../src/app/(admin)/subscriptions/customer-names.ts";
import type { SessionData } from "../../src/lib/session.ts";

const read = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
const session = {} as SessionData;

it("requests only distinct visible customers and skips erased or missing names", async () => {
  read.mockResolvedValueOnce({ ok: true, data: { customers: [
    { id: "a", firstName: "Owen", lastName: "Pike" },
    { id: "b", redacted: true },
    { id: "c", email: "private@example.org" },
  ] } });
  const names = await subscriptionCustomerNames(session, ["a", "b", "c", "a"]);
  expect(read).toHaveBeenCalledWith(session, "/customers?ids=a%2Cb%2Cc&limit=3");
  expect([...names]).toEqual([["a", "Owen Pike"]]);
});

it("makes no read for an empty page and keeps names unknown on refusal", async () => {
  read.mockClear().mockResolvedValueOnce({ ok: false, status: 403 });
  expect((await subscriptionCustomerNames(session, [])).size).toBe(0);
  expect(read).not.toHaveBeenCalled();
  expect((await subscriptionCustomerNames(session, ["a"])).size).toBe(0);
});
