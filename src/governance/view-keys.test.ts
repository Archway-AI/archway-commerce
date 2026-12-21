// Lesson 41: diff the keys of every view per reader. Hiding personal data nulls a value and never drops a field, so the set of keys of a response is the same for every
// reader, and an approval carries exactly the fields the admin and the MCP status read. tsc and value tests stayed green when a stray `//` comment cut createdAt and
// expiresAt out of viewOf; a key-set test does not.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "./keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;
const APPROVAL_KEYS = ["action", "approval", "approverId", "createdAt", "decidedAt", "decisionNote", "executor", "expiresAt", "id", "level", "movesMoney", "outcome", "params", "reason", "requester", "status"];

/** Every key path of a JSON value, arrays folded into `[]`, values ignored. */
const keyPaths = (value: unknown, prefix = ""): string[] => {
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => keyPaths(v, `${prefix}[]`)))];
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [`${prefix}.${k}`, ...keyPaths(v, `${prefix}.${k}`)]);
  return [];
};

/** The paths whose value is null: a personal object is replaced by null whole, and the keys under it go with it. */
const nullPaths = (value: unknown, prefix = ""): string[] => {
  if (Array.isArray(value)) return value.flatMap((v) => nullPaths(v, `${prefix}[]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => (v === null ? [`${prefix}.${k}`] : nullPaths(v, `${prefix}.${k}`)));
  return [];
};

describe("the keys of a view are the same for every reader", () => {
  let w: OrderWorld;
  const keys: Record<string, string> = {};
  let failedId: string; let doneId: string;
  before(async () => {
    w = await orderWorld("viewkeys");
    const owner = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive" });
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const unscoped = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: owner.id });
    const scoped = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Scoped", onBehalfOf: owner.id });
    assert.equal((await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/keys/${scoped.id}/scopes`, { method: "POST", headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: JSON.stringify({ scope: "customer_pii" }) })).status, 200);
    Object.assign(keys, { owner: owner.key, staff: staff.key, scoped: scoped.key, unscoped: unscoped.key });
    const body = { email: "keys@example.com", firstName: "Kay", note: "n" };
    assert.equal((await w.admin("POST", "/customers", body)).status, 201);
    assert.ok((await w.admin("POST", "/customers", body)).status >= 400);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/comments`, { message: "x" }, 201);
    const list = (await w.admin("GET", "/approvals?status=all")).json.approvals;
    failedId = list.find((a: Json) => a.status === "failed").id;
    doneId = list.find((a: Json) => a.status === "executed").id;
  });
  after(async () => { await w.done(); });

  const read = async (key: string, path: string): Promise<Json> => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 200, path);
    return await res.json();
  };

  test("an approval, on the list and on its own, has exactly the expected keys for every reader", async () => {
    for (const reader of Object.keys(keys)) {
      const list = (await read(keys[reader], "/approvals?status=all")).approvals as Json[];
      assert.ok(list.length >= 2);
      for (const a of list) assert.deepEqual(Object.keys(a).sort(), APPROVAL_KEYS, `${reader}: an approval on the list`);
      for (const id of [failedId, doneId]) {
        const one = (await read(keys[reader], `/approvals/${id}`)).approval;
        assert.deepEqual(Object.keys(one).sort(), APPROVAL_KEYS, `${reader}: /approvals/${id}`);
        assert.equal(typeof one.createdAt, "string", `${reader}: createdAt`);
        assert.equal(typeof one.expiresAt, "string", `${reader}: expiresAt`);
      }
    }
  });

  test("every admin GET route has the owner's keys for every reader, except under an object that is hidden whole (null)", async () => {
    const routes = [...new Set((w.app as any).routes.filter((r: any) => r.method === "GET" && r.path.startsWith("/admin/v1/orgs/:orgId/")).map((r: any) => r.path.replace("/admin/v1/orgs/:orgId", "")))] as string[];
    const order = (await read(keys.owner, "/orders")).orders[0];
    const customerId = (await read(keys.owner, "/customers")).customers[0].id;
    const fill = (p: string) => { let skip = false; const out = p.replace(/:(\w+)/g, (_m, n) => { const v = n === "idOrNumber" ? String(order.number) : n === "customerId" ? customerId : n === "id" ? failedId : undefined; if (v === undefined) skip = true; return v ?? ""; }); return skip ? null : out; };
    const paths = routes.map(fill).filter((p): p is string => p !== null && !p.endsWith(".csv") && !p.startsWith("/manifest") && !p.includes("/events/catalogue"));
    assert.ok(paths.length > 40, `${paths.length} routes`);
    const differing: string[] = [];
    for (const p of paths) {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${p}`, { headers: { authorization: `Bearer ${keys.owner}` } });
      // A page (HTML, such as a packing slip) has no keys: an agent without customer_pii is refused it whole (pii.ts).
      if (res.status !== 200 || !res.headers.get("content-type")?.includes("application/json")) continue;
      const base = keyPaths(await res.json()).sort().join(" ");
      for (const reader of ["staff", "scoped", "unscoped"]) {
        const other = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${p}`, { headers: { authorization: `Bearer ${keys[reader]}` } });
        if (other.status !== 200) continue; // a route a role may not read is refused for it: that is access, not a view
        const json = await other.json();
        const theirs = keyPaths(json).sort(); const nulled = nullPaths(json);
        const mine = base.split(" ");
        const gone = mine.filter((k) => !theirs.includes(k) && !nulled.some((n) => k.startsWith(`${n}.`))); const extra = theirs.filter((k) => !mine.includes(k));
        if (gone.length || extra.length) differing.push(`${reader} ${p}: missing ${gone.slice(0, 6).join(",")} extra ${extra.slice(0, 6).join(",")}`);
      }
    }
    assert.deepEqual(differing, [], "a reader's view has other keys than the owner's");
  });
});
