import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import {
  canonicalCustomerToDraft,
  canonicalOrderToDraft,
  parseCanonicalNdjsonLine,
} from "../../src/importer/canonical-ndjson.ts";
import { canonicalNdjson, catalog, rehearse } from "./index.ts";
import history from "./sample-orders.json" with { type: "json" };

test("refuses ambiguous taxable flags, fractional cents, and invalid inventory quantities", () => {
  const header = "Handle,Title,Option1 Name,Option1 Value,Variant SKU,Variant Price,Variant Taxable,Variant Inventory Qty\n";
  assert.throws(() => catalog(header + "mug,Mug,Color,Pine,M,1.00,maybe,5"), /taxable/);
  assert.throws(() => catalog(header + "mug,Mug,Color,Pine,M,1.005,TRUE,5"), /two decimal/);
  assert.throws(() => catalog(header + "mug,Mug,Color,Pine,M,1.00,TRUE,-2"), /Variant Inventory Qty/);
  assert.throws(() => catalog(header + "mug,Mug,Color,Pine,M,1.00,TRUE,2.5"), /Variant Inventory Qty/);
});

test("generated canonical NDJSON validates against the real archway.migration.v1 importer parser", () => {
  const { ndjson, recordCount, customers } = canonicalNdjson(history);
  const rawLines = ndjson.trim().split("\n");
  assert.equal(rawLines.length, recordCount);
  assert.equal(customers.length, 2);
  assert.equal(recordCount, 5);

  let customerCount = 0;
  let orderCount = 0;
  let refundedLineCount = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const parsed = parseCanonicalNdjsonLine(rawLines[i]!, i + 1);
    assert.equal(parsed.ok, true, parsed.ok ? undefined : parsed.error.message);
    if (!parsed.ok) continue;
    if (parsed.record.entity_type === "customer") {
      customerCount++;
      const draft = canonicalCustomerToDraft(parsed.record);
      assert.ok(draft.email.endsWith("@example.com"));
    } else {
      orderCount++;
      const draft = canonicalOrderToDraft(parsed.record, "CAD");
      assert.deepEqual(draft.warnings, []);
      const body = draft.body as {
        currency: string;
        lineItems: unknown[];
        refunds?: { lineItems?: unknown[] }[];
      };
      assert.equal(body.currency, "CAD");
      assert.ok(body.lineItems.length >= 1);
      for (const r of body.refunds ?? []) {
        refundedLineCount += r.lineItems?.length ?? 0;
      }
    }
  }
  assert.equal(customerCount, 2);
  assert.equal(orderCount, 3);
  assert.equal(refundedLineCount, 2);
});

test("imports catalog, stock, canonical NDJSON orders and refunds, sends customer invites, reruns idempotently, and detects drift", async t => {
  const org = "00000000-0000-4000-8000-000000000001";
  const base = `/admin/v1/orgs/${org}`;

  type StoredVariant = {
    id: string;
    version: number;
    sku: string;
    priceMinor: number;
    taxable: boolean;
    inventoryTracked: boolean;
    onHand: number;
    onHandAtDefault: number;
    options: { name: string; value: string }[];
  };
  type StoredProduct = { handle: string; title: string; status: string; variants: StoredVariant[] };
  type StoredCustomer = { id: string; email: string; state: "DISABLED" | "INVITED" | "ENABLED"; version: number };
  type StoredOrder = { id: string; sourceId: string; currency: string; totalMinor: string; refundedMinor: string };

  const products = new Map<string, StoredProduct>();
  const variantsById = new Map<string, StoredVariant>();
  const customersByEmail = new Map<string, StoredCustomer>();
  const customersById = new Map<string, StoredCustomer>();
  const ordersBySource = new Map<string, StoredOrder>();
  const ordersById = new Map<string, StoredOrder>();

  const productWrites: unknown[] = [];
  const stockWrites: { variantId: string; onHand: number; reason: string; expectedVersion: number }[] = [];
  const inviteWrites: { customerId: string; subject: string }[] = [];
  let bulkCalls = 0;
  let variantSeq = 0;
  let drift = false;
  let pending = true;
  let serverError: unknown;

  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, "Bearer demo");
      assert.ok(req.url && req.url.startsWith(base));
      const path = req.url.slice(base.length);
      res.setHeader("content-type", "application/json");
      const raw = await text(req);

      if (req.method === "POST" && path === "/products") {
        if (pending) {
          res.writeHead(202).end(JSON.stringify({ requestId: "approval" }));
          return;
        }
        const body = JSON.parse(raw) as {
          handle: string;
          title: string;
          status: string;
          variants: { sku: string; priceMinor: number; taxable: boolean; inventoryTracked: boolean; options: { name: string; value: string }[] }[];
        };
        productWrites.push(body);
        const storedVariants: StoredVariant[] = body.variants.map(v => {
          const sv: StoredVariant = {
            id: `var-${++variantSeq}`,
            version: 1,
            sku: v.sku,
            priceMinor: v.priceMinor,
            taxable: v.taxable,
            inventoryTracked: v.inventoryTracked,
            onHand: 0,
            onHandAtDefault: 0,
            options: v.options,
          };
          variantsById.set(sv.id, sv);
          return sv;
        });
        products.set(body.handle, { handle: body.handle, title: body.title, status: body.status, variants: storedVariants });
        res.end(JSON.stringify({ id: body.handle, version: 1 }));
        return;
      }

      if (req.method === "PUT" && /^\/variants\/[^/]+\/stock$/.test(path)) {
        const variantId = path.split("/")[2]!;
        const body = JSON.parse(raw) as { onHand: number; reason: string; expectedVersion: number };
        const variant = variantsById.get(variantId);
        assert.ok(variant, `Unknown variant ${variantId}`);
        assert.equal(body.expectedVersion, variant.version);
        variant.onHand = body.onHand;
        variant.onHandAtDefault = body.onHand;
        variant.version++;
        stockWrites.push({ variantId, ...body });
        res.end(JSON.stringify({ id: variant.id, version: variant.version, onHand: variant.onHand }));
        return;
      }

      if (req.method === "POST" && path === "/import/canonical-ndjson?defaultCurrency=CAD") {
        assert.equal(req.headers["content-type"], "application/x-ndjson");
        bulkCalls++;
        const lines = raw.trim().split("\n");
        let created = 0;
        let unchanged = 0;
        for (let i = 0; i < lines.length; i++) {
          const parsed = parseCanonicalNdjsonLine(lines[i]!, i + 1);
          assert.equal(parsed.ok, true, parsed.ok ? undefined : parsed.error.message);
          if (!parsed.ok) continue;
          if (parsed.record.entity_type === "customer") {
            const email = parsed.record.email!.toLowerCase();
            if (!customersByEmail.has(email)) {
              const customer: StoredCustomer = {
                id: `cust-${parsed.record.external_id}`,
                email,
                state: "DISABLED",
                version: 1,
              };
              customersByEmail.set(email, customer);
              customersById.set(customer.id, customer);
              created++;
            } else {
              unchanged++;
            }
          } else {
            const sourceId = parsed.record.external_id;
            if (!ordersBySource.has(sourceId)) {
              const draft = canonicalOrderToDraft(parsed.record, "CAD");
              const body = draft.body as {
                currency: string;
                totalMinor: number;
                refunds?: { amountMinor: number }[];
              };
              const refundedMinor = (body.refunds ?? []).reduce((sum, r) => sum + BigInt(r.amountMinor), 0n);
              const order: StoredOrder = {
                id: `ord-${sourceId}`,
                sourceId,
                currency: body.currency,
                totalMinor: String(body.totalMinor),
                refundedMinor: String(refundedMinor),
              };
              ordersBySource.set(sourceId, order);
              ordersById.set(order.id, order);
              created++;
            } else {
              unchanged++;
            }
          }
        }
        res.end(JSON.stringify({
          dryRun: false,
          accepted: lines.length,
          created,
          updated: 0,
          unchanged,
          skippedStale: 0,
          skippedDeleted: 0,
          rejected: 0,
          errors: [],
        }));
        return;
      }

      if (req.method === "POST" && /^\/customers\/[^/]+\/send-invite$/.test(path)) {
        const customerId = path.split("/")[2]!;
        const customer = customersById.get(customerId);
        assert.ok(customer, `Unknown customer ${customerId}`);
        assert.ok(req.headers["idempotency-key"]);
        const body = JSON.parse(raw) as { email?: { subject?: string; customMessage?: string } };
        assert.ok(body.email?.subject);
        customer.state = "INVITED";
        customer.version++;
        inviteWrites.push({ customerId, subject: body.email!.subject! });
        res.end(JSON.stringify({
          invite: { id: `inv-${customerId}`, emailStatus: "not_configured", emailQueued: false },
          customer: { id: customer.id, version: customer.version, state: customer.state },
        }));
        return;
      }

      assert.equal(req.method, "GET");
      if (path.startsWith("/products?handle=")) {
        const handle = decodeURIComponent(path.slice("/products?handle=".length));
        const product = products.get(handle) ?? null;
        if (drift && product && handle === "rehearsal-guide") {
          res.end(JSON.stringify({
            product: {
              ...product,
              variants: product.variants.map(v => ({ ...v, onHand: 24, onHandAtDefault: 24 })),
            },
          }));
          return;
        }
        res.end(JSON.stringify({ product }));
        return;
      }

      if (path.startsWith("/customers?email=")) {
        const email = decodeURIComponent(path.slice("/customers?email=".length));
        const customer = customersByEmail.get(email) ?? null;
        res.end(JSON.stringify({ customer }));
        return;
      }

      if (/^\/customers\/[^/]+$/.test(path)) {
        const customerId = path.split("/")[2]!;
        const customer = customersById.get(customerId);
        assert.ok(customer);
        res.end(JSON.stringify(drift && customer.email === "omar.patel@example.com" ? { ...customer, state: "DISABLED" } : customer));
        return;
      }

      if (path.startsWith("/orders-by-source/")) {
        const sourceId = path.split("/").at(-1)!;
        const order = ordersBySource.get(sourceId) ?? null;
        res.end(JSON.stringify({ order: order ? { id: order.id } : null }));
        return;
      }

      if (/^\/orders\/[^/]+$/.test(path)) {
        const orderId = path.split("/").at(-1)!;
        const order = ordersById.get(orderId);
        assert.ok(order);
        const totals = drift && order.sourceId === "7810001"
          ? { totalMinor: order.totalMinor, refundedMinor: "1849" }
          : drift && order.sourceId === "7810002"
            ? { totalMinor: "994", refundedMinor: order.refundedMinor }
            : { totalMinor: order.totalMinor, refundedMinor: order.refundedMinor };
        res.end(JSON.stringify({ order: { id: order.id, currency: order.currency, totals } }));
        return;
      }

      res.writeHead(404).end(JSON.stringify({ error: `unexpected ${req.method} ${path}` }));
    } catch (error) {
      serverError = error;
      res.writeHead(500).end();
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    if (serverError) throw serverError;
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const runRehearsal = () => rehearse(`http://127.0.0.1:${address.port}`, org, "demo");

  const messages: string[] = [];
  t.mock.method(console, "log", (message: string) => messages.push(message));
  const table = t.mock.method(console, "table", () => {});

  await assert.rejects(runRehearsal, /approval/);
  assert.equal(table.mock.callCount(), 0);

  pending = false;
  const first = await runRehearsal();
  assert.equal(first.bulkSummary.created, 5);
  assert.equal(first.bulkSummary.unchanged, 0);
  assert.equal(first.bulkSummary.rejected, 0);
  assert.equal(first.invitedCustomers.length, 2);
  assert.deepEqual(first.invitedCustomers.map(c => c.state), ["INVITED", "INVITED"]);
  assert.equal(productWrites.length, 2);
  assert.equal(stockWrites.length, 3);
  assert.deepEqual(stockWrites.map(s => s.onHand), [14, 9, 25]);
  assert.equal(inviteWrites.length, 2);

  const second = await runRehearsal();
  assert.equal(second.bulkSummary.created, 0);
  assert.equal(second.bulkSummary.unchanged, 5);
  assert.equal(productWrites.length, 2);
  assert.equal(stockWrites.length, 3);
  assert.equal(bulkCalls, 2);
  assert.equal(table.mock.callCount(), 2);
  assert.ok(messages.some(m => m.includes("Invited 2 imported customers")));

  drift = true;
  await assert.rejects(
    runRehearsal,
    /GUIDE-PKT inventory.*Total inventory units.*omar\.patel@example\.com account invite.*#7801 refunded cents.*#7802 total cents.*Aggregate order total cents.*Aggregate refunded total cents/,
  );
});
