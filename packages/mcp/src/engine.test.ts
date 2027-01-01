// Transport error and response-body classification in engineClient.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Config } from "./config.ts";
import { engineClient, EngineUnreachable, ResponseAmbiguous } from "./engine.ts";

const ORG = "00000000-0000-4000-8000-000000000001";
const SECRET = `cmk_${"s".repeat(43)}`;
const config: Config = { apiUrl: "http://engine.test", orgId: ORG, agentKey: SECRET, timeoutMs: 250 };

describe("engineClient response and transport handling", () => {
  test("throws ResponseAmbiguous with status, governanceRequest, and scrubbed secret on interrupted response stream", async () => {
    const reqId = "00000000-0000-4000-8000-000000000077";
    const client = engineClient(config, (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":'));
          controller.error(new Error(`reset leaking ${SECRET}`));
        },
      });
      return new Response(stream, { status: 201, headers: { "x-governance-request": reqId } });
    }) as typeof fetch);

    await assert.rejects(
      client.call({ method: "POST", path: "/orders/1042/refunds", body: {}, idempotencyKey: "key-stream-1" }),
      (error: unknown) => {
        assert.ok(error instanceof ResponseAmbiguous);
        assert.equal(error.status, 201);
        assert.equal(error.governanceRequest, reqId);
        assert.match(error.message, /interrupted the response body after HTTP 201/);
        assert.match(error.message, /same idempotencyKey/);
        assert.ok(!error.message.includes(SECRET));
        return true;
      },
    );
  });

  test("marks empty and non-JSON response bodies with malformedBody without throwing", async () => {
    const emptyClient = engineClient(config, (async () =>
      new Response("   ", { status: 200, headers: { "x-governance-request": "req-empty" } })) as typeof fetch);
    const empty = await emptyClient.call({ method: "POST", path: "/products", body: {}, idempotencyKey: "k-empty" });
    assert.deepEqual(empty, { status: 200, body: null, governanceRequest: "req-empty", malformedBody: "empty" });

    const brokenClient = engineClient(config, (async () =>
      new Response("<html>503</html>", { status: 503 })) as typeof fetch);
    const broken = await brokenClient.call({ method: "POST", path: "/products", body: {}, idempotencyKey: "k-broken" });
    assert.deepEqual(broken, { status: 503, body: "<html>503</html>", governanceRequest: null, malformedBody: "invalid_json" });
  });

  test("throws EngineUnreachable with scrubbed secret on transport failure", async () => {
    const client = engineClient(config, (async () => {
      throw new Error(`ECONNREFUSED for ${SECRET}`);
    }) as typeof fetch);

    await assert.rejects(
      client.call({ method: "POST", path: "/products", body: {}, idempotencyKey: "k-down" }),
      (error: unknown) => {
        assert.ok(error instanceof EngineUnreachable);
        assert.ok(!(error instanceof ResponseAmbiguous));
        assert.match(error.message, /did not answer/);
        assert.match(error.message, /same idempotencyKey/);
        assert.ok(!error.message.includes(SECRET));
        return true;
      },
    );
  });

  test("parses valid JSON responses and forwards idempotency-key and bearer headers", async () => {
    let seenHeaders: Record<string, string> | undefined;
    const client = engineClient(config, (async (_input: URL | RequestInfo, init?: RequestInit) => {
      seenHeaders = init?.headers as Record<string, string>;
      return Response.json({ id: "prod_1", ok: true }, { status: 200, headers: { "x-governance-request": "req-1" } });
    }) as typeof fetch);

    const answer = await client.call({ method: "POST", path: "/products", body: { title: "Tee" }, idempotencyKey: "k-ok" });
    assert.deepEqual(answer, { status: 200, body: { id: "prod_1", ok: true }, governanceRequest: "req-1" });
    assert.equal(seenHeaders?.["idempotency-key"], "k-ok");
    assert.equal(seenHeaders?.authorization, `Bearer ${SECRET}`);
  });

  test("preserves HTTP 202 governance headers and non-object JSON literals for downstream outcome classification", async () => {
    const reqId = "00000000-0000-4000-8000-000000000088";
    const pendingClient = engineClient(config, (async () =>
      Response.json(
        { status: "processing", requestId: reqId },
        { status: 202, headers: { "x-governance-request": reqId } },
      )) as typeof fetch);
    const pendingAnswer = await pendingClient.call({
      method: "POST",
      path: "/orders/1042/refunds",
      body: { amountMinor: 100 },
      idempotencyKey: "k-202",
    });
    assert.deepEqual(pendingAnswer, {
      status: 202,
      body: { status: "processing", requestId: reqId },
      governanceRequest: reqId,
    });

    for (const [raw, expected] of [["null", null], ["false", false], ["[]", []]] as const) {
      const literalClient = engineClient(config, (async () =>
        new Response(raw, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch);
      const literalAnswer = await literalClient.call({
        method: "POST",
        path: "/orders/1042/refunds",
        body: {},
        idempotencyKey: `k-lit-${raw}`,
      });
      assert.deepEqual(literalAnswer, { status: 200, body: expected, governanceRequest: null });
    }
  });
});
