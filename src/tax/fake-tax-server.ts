import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { shareMinorRounded, negateMinor } from "../money/money.ts";

export function fakeTax(amount: bigint, inclusive: boolean): bigint {
  return amount < 0n ? negateMinor(fakeTax(negateMinor(amount), inclusive)) : shareMinorRounded(amount, 1n, inclusive ? 11n : 10n);
}

export abstract class FakeTaxServer {
  abstract prefix: string;
  abstract authorization: string;
  abstract respond(path: string, body: Record<string, unknown>): object;
  calls = 0;
  failNext?: number | "timeout" | "malformed";
  sales = new Map<string, string>();
  credits = new Map<string, string>();
  private documents = new Map<string, string>();
  private references = new Map<string, string[]>();

  save(key: string, id: string, parent: string | undefined, refs: string[], body: object) {
    assert.ok(key && refs.length && new Set(refs).size === refs.length);
    const encoded = JSON.stringify(body);
    if (this.documents.has(key) && this.documents.get(key) !== encoded) throw new Error("conflict");
    if (parent) {
      assert.ok(refs.every(ref => this.references.get(parent)?.includes(ref)));
      this.credits.set(key, parent);
    } else {
      this.sales.set(key, id);
      this.references.set(id, refs);
    }
    this.documents.set(key, encoded);
  }

  private server = createServer(async (req, res) => {
    this.calls++;
    const fault = this.failNext;
    this.failNext = undefined;
    if (req.headers.authorization !== this.authorization) return void res.writeHead(401).end();
    if (typeof fault === "number") return void res.writeHead(fault).end();
    try {
      assert.equal(req.headers["content-type"], "application/json");
      assert.ok(req.url && req.url.startsWith(this.prefix + "/"));
      const path = req.url.slice(this.prefix.length);
      assert.equal(req.method, path.startsWith("/utilities/") || path.startsWith("/companies?") || path.startsWith("/companies/") ? "GET" : "POST");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const result = this.respond(path, raw ? JSON.parse(raw) : {});
      if (fault === "malformed") {
        if ("lines" in result && Array.isArray(result.lines)) result.lines[0].lineNumber = "unexpected";
        if ("lineItems" in result && Array.isArray(result.lineItems)) result.lineItems[0].id = "unexpected";
      }
      if (fault !== "timeout") res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch (err) {
      if (err instanceof Error && err.message === "DocumentCodeConflict") {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: err.message } }));
        return;
      }
      res.writeHead(err instanceof Error && err.message === "conflict" ? 409 : 400).end();
    }
  });

  async start() {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address && typeof address !== "string");
    return "http://127.0.0.1:" + address.port + this.prefix;
  }

  async stop() {
    const closed = once(this.server, "close");
    this.server.close();
    this.server.closeAllConnections();
    await closed;
  }
}
