import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { CarrierPortError } from "../carrier-port.ts";
import { getTracking, MAX_RESPONSE_BYTES } from "./tracking.ts";

describe("getTracking outbound bounds", () => {
  let baseUrl = "";
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `${baseUrl}/ok` }).end();
      return;
    }
    if (req.url === "/oversized-declared") {
      const payload = Buffer.alloc(MAX_RESPONSE_BYTES + 1024, 0x20);
      res.writeHead(200, { "content-type": "application/json", "content-length": String(payload.byteLength) });
      res.end(payload);
      return;
    }
    if (req.url === "/oversized-chunked") {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = Buffer.alloc(256 * 1024, 0x20);
      for (let i = 0; i < 10; i++) res.write(chunk);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    server.closeAllConnections();
  });

  test("rejects redirects and oversized responses above 2 MiB (declared and chunked)", async () => {
    assert.deepEqual(await getTracking(new URL(`${baseUrl}/ok`), {}), { ok: true });
    for (const path of ["/redirect", "/oversized-declared", "/oversized-chunked"]) {
      await assert.rejects(
        getTracking(new URL(`${baseUrl}${path}`), {}),
        (e: unknown) => e instanceof CarrierPortError && e.code === "unavailable",
        path,
      );
    }
    await assert.rejects(
      getTracking(new URL(`${baseUrl}/ok`), {}, 10_000, 0),
      (e: unknown) => e instanceof CarrierPortError && e.code === "unavailable",
    );
  });
});
