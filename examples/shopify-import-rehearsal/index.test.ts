import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { catalog, rehearse } from "./index.ts";

test("refuses ambiguous taxable flags and fractional cents", () => {
  const header = "Handle,Title,Variant SKU,Variant Price,Variant Taxable\n";
  assert.throws(() => catalog(header + "mug,Mug,M,1.00,maybe"), /taxable/);
  assert.throws(() => catalog(header + "mug,Mug,M,1.005,TRUE"), /two decimal/);
});

test("imports draft products and quiet history, reads back, reruns and detects drift", async t => {
  const org = "00000000-0000-4000-8000-000000000001";
  const base = `/admin/v1/orgs/${org}`;
  const products = new Map<string, object>();
  const orders = new Map<string, string>();
  const writes: unknown[] = [];
  let drift = false;
  let pending = true;
  let serverError: unknown;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, "Bearer demo");
      assert.equal(req.headers["content-type"], "application/json");
      assert.ok(req.url && req.url.startsWith(base));
      const path = req.url.slice(base.length);
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") {
        const body = await json(req) as Record<string, string>;
        if (pending) {
          res.writeHead(202).end(JSON.stringify({ requestId: "approval" }));
          return;
        }
        writes.push(body);
        if (path === "/products") {
          products.set(body.handle, body);
          res.end(JSON.stringify({ id: body.handle, version: 1 }));
        } else {
          assert.equal(path, "/orders/import");
          const id = body.sourceIdentifier === "7810001" ? "first" : "second";
          orders.set(body.sourceIdentifier, id);
          res.end(JSON.stringify({ id, number: orders.size, created: true }));
        }
        return;
      }
      assert.equal(req.method, "GET");
      if (path.startsWith("/products?handle=")) {
        const handle = path.slice("/products?handle=".length);
        const product = drift && handle === "rehearsal-guide" ? null : products.get(handle) ?? null;
        res.end(JSON.stringify({ product }));
      } else if (path.startsWith("/orders-by-source/")) {
        const id = orders.get(path.split("/").at(-1)!);
        res.end(JSON.stringify({ order: id ? { id, number: id === "first" ? 1 : 2 } : null }));
      } else {
        assert.match(path, /^\/orders\/(first|second)$/);
        const id = path.split("/").at(-1);
        const totals = id === "first" ? { totalMinor: "3700", refundedMinor: drift ? "499" : "500" }
          : { totalMinor: drift ? "994" : "995", refundedMinor: "0" };
        res.end(JSON.stringify({ order: { id, currency: "CAD", totals } }));
      }
    } catch (error) {
      serverError = error;
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); if (serverError) throw serverError; });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const run = () => rehearse(`http://127.0.0.1:${address.port}`, org, "demo");
  const messages: string[] = [];
  t.mock.method(console, "log", (message: string) => messages.push(message));
  const table = t.mock.method(console, "table", () => {});
  await assert.rejects(run, /approval/);
  assert.equal(table.mock.callCount(), 0);
  pending = false;
  await run();
  await run();
  assert.equal(table.mock.callCount(), 2);
  assert.match(messages[0], /one-time codes/);
  assert.match(messages[0], /subscription payment token/);
  assert.deepEqual(writes, [
    { handle: "rehearsal-mug", title: "Trail mug, enamel", status: "draft", variants: [
      { sku: "MUG-PINE", priceMinor: 1850, taxable: true, options: [{ name: "Color", value: "Pine" }] },
      { sku: "MUG-SAND", priceMinor: 1900, taxable: true, options: [{ name: "Color", value: "Sand" }] },
    ] },
    { handle: "rehearsal-guide", title: "Field guide", status: "draft", variants: [
      { sku: "GUIDE-PKT", priceMinor: 995, taxable: false, options: [{ name: "Edition", value: "Pocket" }] },
    ] },
    { sourceIdentifier: "7810001", name: "#7801", processedAt: "2025-03-03T09:30:00Z", currency: "CAD",
      financialStatus: "PARTIALLY_REFUNDED", totalMinor: 3700, liveEvents: false,
      lineItems: [{ title: "Trail mug, enamel", sku: "MUG-PINE", quantity: 2, priceMinor: 1850 }],
      refunds: [{ sourceId: "9810001", createdAt: "2025-03-05T10:12:00Z", note: "Courtesy credit for late delivery", amountMinor: 500 }] },
    { sourceIdentifier: "7810002", name: "#7802", processedAt: "2025-03-07T14:15:00Z", currency: "CAD",
      financialStatus: "PAID", totalMinor: 995, liveEvents: false,
      lineItems: [{ title: "Field guide", sku: "GUIDE-PKT", quantity: 1, priceMinor: 995 }], refunds: [] },
  ]);
  drift = true;
  await assert.rejects(run, /GUIDE-PKT cents.*GUIDE-PKT taxable.*Distinct sample products.*#7801 refunded cents.*#7802 total cents/);
});
