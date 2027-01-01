// The streamable HTTP transport's own guards, against a server whose engine is a stub: which origins get in, how an oversized body is refused,
// and the headers every response carries.
import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { Socket } from "node:net";
import { after, before, describe, test } from "node:test";
import { startHttp } from "./http.ts";
import { prepare } from "./server.ts";

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };

const LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

describe("streamable HTTP transport", () => {
  let server: Server;
  let port: number;
  before(async () => {
    const running = await prepare(
      { apiUrl: "http://127.0.0.1:9", orgId: "00000000-0000-4000-8000-000000000001", agentKey: `cmk_${"a".repeat(43)}`, timeoutMs: 1_000 },
      async () => Response.json({ writes: [], reads: [] }),
    );
    ({ server, port } = await startHttp(running, { host: "127.0.0.1", port: 0 }));
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  /** One request. `body` is written as given; an array is written chunk by chunk without a Content-Length. */
  const send = (o: { path?: string; method?: string; headers?: Record<string, string>; body?: string | Buffer[] } = {}) => new Promise<Answer>((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port, agent: false, path: o.path ?? "/mcp", method: o.method ?? "POST",
      headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...o.headers },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      res.on("error", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    let answered = false;
    req.on("response", () => { answered = true; });
    req.on("error", (e) => { if (!answered) reject(e); });
    if (Array.isArray(o.body)) {
      const chunks = o.body;
      const next = () => {
        const chunk = chunks.shift();
        if (!chunk || answered || req.destroyed) return void req.end();
        req.write(chunk, (e) => (e ? undefined : next()));
      };
      next();
    } else req.end(o.body);
  });

  test("a well-formed call answers 200 with the tool list", async () => {
    const answer = await send({ body: LIST });
    assert.equal(answer.status, 200);
    assert.ok(Array.isArray((JSON.parse(answer.body) as { result: { tools: unknown[] } }).result.tools));
  });

  test("an Origin must be http or https on an allowed name: file://localhost and other schemes are 403", async () => {
    for (const origin of ["file://localhost", "file://127.0.0.1", "chrome-extension://localhost", "ws://localhost", "ftp://127.0.0.1"]) {
      assert.equal((await send({ body: LIST, headers: { origin } })).status, 403, origin);
    }
    for (const origin of [`http://localhost:${port}`, "https://127.0.0.1"]) assert.equal((await send({ body: LIST, headers: { origin } })).status, 200, origin);
  });

  test("a Content-Length over the cap is refused with 413 before any body is read", async () => {
    const answer = await send({ headers: { "content-length": "4000001" }, body: "{}" });
    assert.equal(answer.status, 413);
    assert.match((JSON.parse(answer.body) as { error: { message: string } }).error.message, /over 4000000 bytes/);
  });

  test("a streamed body that passes the cap is cut off with 413 without parsing discarded chunks on end", async () => {
    const origParse = JSON.parse;
    let parsedOversized = 0;
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (typeof text === "string" && text.length >= 64 * 1024) parsedOversized++;
      return origParse(text, reviver);
    }) as typeof JSON.parse;
    try {
      const chunks = Array.from({ length: 70 }, () => Buffer.alloc(64 * 1024, 0x20));
      const answer = await send({ body: chunks });
      assert.equal(answer.status, 413);
      assert.match(answer.body, /over 4000000 bytes/);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(parsedOversized, 0, "discarded oversized buffers must not be parsed when the stream ends");
    } finally {
      JSON.parse = origParse;
    }
    assert.equal((await send({ body: LIST })).status, 200, "the server keeps answering");
  });

  test("after a 413 whose upload finished, the kept-alive connection stays open", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const socket = await new Promise<Socket>((resolve, reject) => {
        const req = request({
          host: "127.0.0.1", port, agent, path: "/mcp", method: "POST",
          headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        }, (res) => {
          assert.equal(res.statusCode, 413);
          res.resume();
          res.on("end", () => resolve(res.socket as Socket));
        });
        req.on("error", reject);
        req.end(Buffer.alloc(4_000_001, 0x20));
      });
      await new Promise((r) => setTimeout(r, 1_300));
      assert.equal(socket.destroyed, false, "the server must not cut a connection whose request was complete");
    } finally {
      agent.destroy();
    }
  });

  test("a body that is not JSON is 400", async () => {
    assert.equal((await send({ body: "{nope" })).status, 400);
  });

  test("every response, errors included, carries nosniff and no-store", async () => {
    const answers = await Promise.all([
      send({ body: LIST }),
      send({ body: LIST, headers: { origin: "http://evil.example" } }),
      send({ body: "{nope" }),
      send({ headers: { "content-length": "4000001" }, body: "{}" }),
      send({ method: "GET" }),
      send({ method: "OPTIONS", headers: { origin: "http://localhost" } }),
      send({ path: "/elsewhere", method: "GET" }),
    ]);
    assert.deepEqual(answers.map((a) => a.status), [200, 403, 400, 413, 405, 204, 404]);
    for (const a of answers) {
      assert.equal(a.headers["x-content-type-options"], "nosniff", String(a.status));
      assert.equal(a.headers["cache-control"], "no-store", String(a.status));
    }
  });
});
