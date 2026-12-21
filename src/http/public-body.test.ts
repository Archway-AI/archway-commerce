import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { collectRoutes } from "../collect/routes.ts";
import { MAX_BODY_BYTES } from "../collect/validate.ts";
import { formBody } from "../customer/http.ts";
import type { Db } from "../db/client.ts";
import { oversizedPost } from "./test-support.ts";

test("collection and OAuth enforce byte limits before draining their bodies", async () => {
  const collect = oversizedPost("/api/collect", MAX_BODY_BYTES, "text/plain");
  const response = await collectRoutes({} as Db).request(collect.req);
  assert.equal(response.status, 413);
  assert.ok(collect.canceled());

  const app = new Hono().post("/token", async (c) => c.json(await formBody(c)));
  const oauth = oversizedPost("/token", 16_384, "application/x-www-form-urlencoded");
  assert.deepEqual(await (await app.request(oauth.req)).json(), {});
  assert.ok(oauth.canceled());
});
