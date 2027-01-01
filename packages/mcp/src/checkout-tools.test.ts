import assert from "node:assert/strict";
import { test } from "node:test";
import { operatorManifest } from "../../../src/events/manifest.ts";
import type { EngineCall } from "./engine.ts";
import { buildTools } from "./tools.ts";

test("checkout theme and block tools use the versioned shop routes and keep writes subject to approval", async () => {
  const orgPath = "/admin/v1/orgs/{orgId}";
  const calls: EngineCall[] = [];
  const manifest = operatorManifest(orgPath);
  const writes = manifest.writes.filter((w) => ["cm_checkout_blocks_set", "cm_checkout_theme_set"].includes(w.tool))
    .map(({ over, ...tool }) => {
      assert.equal(over, undefined);
      return tool;
    });
  const { byName } = buildTools({ ...manifest, writes }, {
    orgPath, link: (path) => path,
    async call(input) {
      calls.push(input);
      return input.method === "GET"
        ? { status: 200, body: { version: 2 }, governanceRequest: null }
        : { status: 202, body: { status: "pending_approval", requestId: "draft" }, governanceRequest: "draft" };
    },
  });
  for (const kind of ["theme", "blocks"]) {
    const read = byName.get(`cm_checkout_${kind}_get`)!;
    const write = byName.get(`cm_checkout_${kind}_set`)!;
    assert.equal(read.annotations.readOnlyHint, true);
    assert.equal(write.annotations.readOnlyHint, false);
    const result = await read.run({});
    const path = `/checkout-${kind}`;
    assert.deepEqual(calls.at(-1), { method: "GET", path, query: {} });
    const expectedVersion = JSON.parse(result.content[0].text).result.version;
    const body = kind === "theme" ? { colorScheme: "dark", expectedVersion } : { blocks: [], expectedVersion };
    const receipt = await write.run({ body, idempotencyKey: `checkout-${kind}-dark` });
    assert.equal(calls.at(-1)?.idempotencyKey, `checkout-${kind}-dark`);
    assert.equal(calls.at(-1)?.method, "PUT");
    assert.equal(calls.at(-1)?.path, path);
    assert.deepEqual(calls.at(-1)?.body, body);
    assert.equal(JSON.parse(receipt.content[0].text).outcome, "pending_approval");
  }
});
