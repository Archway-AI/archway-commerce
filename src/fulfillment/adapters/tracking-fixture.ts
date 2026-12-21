import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { after, before, test } from "node:test";
import { carrierContract } from "../carrier-contract.ts";
import { CarrierPortError, type CarrierEvent, type CarrierTrackingPort } from "../carrier-port.ts";
import type { TrackingConfig } from "./tracking.ts";

export function trackingFixture(label: string, Adapter: new (config: TrackingConfig) => CarrierTrackingPort,
  numberOf: (req: IncomingMessage, url: URL) => string | null, payload: (number: string, events: CarrierEvent[]) => unknown) {
  let baseUrl: string;
  let known: string;
  let body: unknown;
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    const number = numberOf(req, new URL(req.url!, baseUrl));
    if (number === "TIMEOUT") return;
    if (number === "SLOW") {
      setTimeout(() => res.writeHead(404).end(), 200).unref();
      return;
    }
    if (number !== known) {
      res.writeHead(Number(number) || 404).end("private provider response");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  before(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = (timeoutMs?: number) => new Adapter({ carrier: "ups", apiKey: "fixture", baseUrl, timeoutMs });
  carrierContract(label, (number, events) => {
    known = number;
    body = payload(number, events);
    return port();
  });
  for (const [code, expected] of Object.entries({ 429: "rate_limited", 401: "rejected", 403: "rejected", 500: "unavailable", TIMEOUT: "unavailable" })) {
    test(`${label} maps ${code} without exposing provider data`, async () => {
      await assert.rejects(port(code === "TIMEOUT" ? 50 : undefined).track(code), error => {
        assert.ok(error instanceof CarrierPortError);
        assert.equal(error.code, expected);
        assert.doesNotMatch(error.message, /private provider response|fixture/);
        return true;
      });
    });
  }
  test(`${label} honors a shorter per-call timeout`, async () => {
    await assert.rejects(port().track("SLOW", { timeoutMs: 25 }), { code: "unavailable" });
  });
  return async (response: unknown) => {
    known = "N1";
    body = response;
    return port().track(known);
  };
}

export function signatureCases(verify: (body: string, headers: Headers, secret: string) => boolean, name: string, prefix: string) {
  test(`verifies ${name} ${prefix ? "prefixed" : "bare"} HMAC on exact bytes and rejects tampered, invalid or absent signatures`, () => {
    const body = '{"msg":"café"}';
    const hex = createHmac("sha256", "fixture").update(body).digest("hex");
    const headers = new Headers({ [name]: prefix + hex });
    assert.ok(verify(body, headers, "fixture"));
    assert.ok(!verify(body + " ", headers, "fixture"));
    assert.ok(!verify(body, headers, "wrong"));
    assert.ok(!verify(body, new Headers({ [name]: prefix + "invalid" }), "fixture"));
    assert.ok(!verify(body, new Headers(), "fixture"));
    if (name === "X-Hmac-Signature") assert.ok(!verify(body, new Headers({ [name]: hex }), "fixture"));
  });
}
