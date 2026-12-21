// The Stripe Tax status port: one contract, run against the stub and against stripe-node pointed at a local server that answers like
// Stripe's GET /v1/tax/settings and GET /v1/tax/registrations.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { notConfigured, stripeTaxStatus, stubTaxStatus, TaxStatusError } from "./status.ts";
import type { TaxStatus, TaxStatusPort } from "./status.ts";

const SETTINGS = {
  object: "tax.settings", livemode: false, status: "pending", status_details: { pending: { missing_fields: ["head_office"] } },
  defaults: { tax_behavior: "exclusive", tax_code: "txcd_99999999", provider: "stripe" },
  head_office: { address: { country: "CA", state: "ON", city: "Toronto" } },
};
const REGISTRATIONS = {
  object: "list", url: "/v1/tax/registrations", has_more: false,
  data: [
    { id: "taxreg_1", object: "tax.registration", country: "US", country_options: { us: { state: "CA", type: "state_sales_tax" } }, status: "active", active_from: 1_700_000_000, expires_at: null, livemode: false },
    { id: "taxreg_2", object: "tax.registration", country: "CA", country_options: { ca: { type: "simplified" } }, status: "scheduled", active_from: 1_800_000_000, expires_at: 1_900_000_000, livemode: false },
  ],
};

const EXPECTED: TaxStatus = {
  configured: true, livemode: false, registrationsTruncated: false,
  settings: { status: "pending", missingFields: ["head_office"], headOffice: { country: "CA", state: "ON" }, defaultTaxBehavior: "exclusive", defaultTaxCode: "txcd_99999999", provider: "stripe" },
  registrations: [
    { id: "taxreg_1", country: "US", state: "CA", type: "state_sales_tax", status: "active", activeFrom: 1_700_000_000, expiresAt: null },
    { id: "taxreg_2", country: "CA", state: null, type: "simplified", status: "scheduled", activeFrom: 1_800_000_000, expiresAt: 1_900_000_000 },
  ],
};

/** What every adapter must do. */
function contract(name: string, make: () => TaxStatusPort, expected: TaxStatus) {
  test(`${name}: read() answers with the TaxStatus shape and changes nothing`, async () => {
    const port = make();
    const first = await port.read();
    assert.deepEqual(first, expected);
    assert.deepEqual(await port.read(), first, "reading twice gives the same answer");
  });
}

describe("tax status port", () => {
  let server: Server;
  let port = 0;
  const seen: { method?: string; url?: string; auth?: string }[] = [];
  let failure: { status: number; body: unknown } | null = null;

  before(async () => {
    server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      if (failure) { res.statusCode = failure.status; res.end(JSON.stringify(failure.body)); return; }
      if (req.url?.startsWith("/v1/tax/settings")) res.end(JSON.stringify(SETTINGS));
      else if (req.url?.startsWith("/v1/tax/registrations")) res.end(JSON.stringify(REGISTRATIONS));
      else { res.statusCode = 404; res.end(JSON.stringify({ error: { message: "no such route" } })); }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  const stripe = () => stripeTaxStatus("sk_test_fake_for_status_contract", { host: "127.0.0.1", port, protocol: "http", maxNetworkRetries: 0 });

  contract("stub", () => stubTaxStatus(EXPECTED), EXPECTED);
  contract("stripe", stripe, EXPECTED);
  contract("not configured", () => notConfigured, { configured: false });

  test("the Stripe adapter only reads: two GETs, with the key as a bearer token, and no write", async () => {
    seen.length = 0;
    await stripe().read();
    assert.deepEqual(seen.map((s) => s.method), ["GET", "GET"]);
    assert.deepEqual(seen.map((s) => s.url?.split("?")[0]).sort(), ["/v1/tax/registrations", "/v1/tax/settings"]);
    assert.ok(seen.every((s) => s.auth === "Bearer sk_test_fake_for_status_contract"));
  });

  test("a Stripe error becomes a TaxStatusError that carries Stripe's message and never the key", async () => {
    failure = { status: 401, body: { error: { type: "invalid_request_error", message: "Invalid API Key provided: sk_test_****tract" } } };
    try {
      await assert.rejects(stripe().read(), (error: unknown) => {
        assert.ok(error instanceof TaxStatusError);
        assert.match(error.message, /Invalid API Key provided/);
        assert.ok(!error.message.includes("sk_test_fake_for_status_contract"));
        return true;
      });
    } finally {
      failure = null;
    }
  });
});
