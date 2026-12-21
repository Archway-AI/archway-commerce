// The Stripe Tax registrations & origin-address port: one contract, run against StubTaxRegistrations and against
// stripe-node pointed at a stateful local server implementing /v1/tax/registrations, /v1/tax/registrations/:id, and /v1/tax/settings.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { after, before, describe, test } from "node:test";
import {
  buildCountryOptions,
  stripeTaxRegistrations,
  StubTaxRegistrations,
  TaxRegistrationError,
} from "./registrations.ts";
import type { OriginAddress, TaxRegistrationPort } from "./registrations.ts";

const FAKE_SECRET = "sk_test_fake_for_tax_registrations_contract";
const FIXED_NOW = 1_750_000_000;

type StripeRegistrationWire = {
  id: string;
  object: "tax.registration";
  country: string;
  country_options: Record<string, Record<string, unknown>>;
  status: string;
  active_from: number;
  expires_at: number | null;
  created: number;
  livemode: boolean;
};

type SeenRequest = {
  method?: string;
  url?: string;
  auth?: string;
  idempotencyKey?: string;
  body?: Record<string, unknown>;
};

function parseForm(raw: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    const parts = key.replace(/\]/g, "").split("[");
    let cur: Record<string, unknown> = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!;
      if (typeof cur[part] !== "object" || cur[part] === null) cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]!] = value;
  }
  return root;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function wireStateAndType(country: string, countryOptions: Record<string, Record<string, unknown>>) {
  const opt = countryOptions[country.toLowerCase()] as { state?: string; type?: string; province_standard?: { province?: string } } | undefined;
  return {
    state: opt?.state ?? opt?.province_standard?.province ?? null,
    type: opt?.type ?? null,
  };
}

/** Stateful local mock of Stripe's /v1/tax/registrations and /v1/tax/settings endpoints. */
function createStripeTaxMockServer() {
  let origin: OriginAddress | null = null;
  let registrations: StripeRegistrationWire[] = [];
  let seq = 0;
  let idempotency = new Map<string, { status: number; body: unknown }>();
  let failure: { status: number; body: unknown } | null = null;
  const seen: SeenRequest[] = [];

  const reset = () => {
    origin = null;
    registrations = [];
    seq = 0;
    idempotency = new Map();
    failure = null;
    seen.length = 0;
  };

  const settingsPayload = () => ({
    object: "tax.settings",
    livemode: false,
    status: origin ? "active" : "pending",
    status_details: origin ? { active: {} } : { pending: { missing_fields: ["head_office"] } },
    defaults: { tax_behavior: "exclusive", tax_code: "txcd_99999999", provider: "stripe" },
    head_office: origin
      ? {
        address: {
          country: origin.country,
          line1: origin.line1,
          line2: origin.line2,
          city: origin.city,
          state: origin.state,
          postal_code: origin.postalCode,
        },
      }
      : null,
  });

  const server: Server = createServer(async (req, res) => {
    const rawBody = req.method === "POST" ? await readBody(req) : "";
    const parsedBody = rawBody ? parseForm(rawBody) : undefined;
    const idemKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
    seen.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      idempotencyKey: idemKey,
      body: parsedBody,
    });

    res.setHeader("content-type", "application/json");
    if (failure) {
      res.statusCode = failure.status;
      res.end(JSON.stringify(failure.body));
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const respond = (status: number, body: unknown, cacheIdem = false) => {
      if (cacheIdem && idemKey) idempotency.set(`${req.method} ${pathname} ${idemKey}`, { status, body });
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && idemKey) {
      const cached = idempotency.get(`${req.method} ${pathname} ${idemKey}`);
      if (cached) {
        respond(cached.status, cached.body);
        return;
      }
    }

    if (pathname === "/v1/tax/settings" && req.method === "GET") {
      respond(200, settingsPayload());
      return;
    }

    if (pathname === "/v1/tax/settings" && req.method === "POST") {
      const headOffice = parsedBody?.head_office as { address?: Record<string, string> } | undefined;
      const addr = headOffice?.address;
      if (!addr?.country) {
        respond(400, { error: { type: "invalid_request_error", message: "head_office.address.country is required" } });
        return;
      }
      origin = {
        country: addr.country,
        line1: addr.line1 ?? null,
        line2: addr.line2 ?? null,
        city: addr.city ?? null,
        state: addr.state ?? null,
        postalCode: addr.postal_code ?? null,
      };
      respond(200, settingsPayload(), true);
      return;
    }

    if (pathname === "/v1/tax/registrations" && req.method === "GET") {
      const status = url.searchParams.get("status") ?? "active";
      const data = status === "all" ? registrations : registrations.filter((r) => r.status === status);
      respond(200, { object: "list", url: "/v1/tax/registrations", has_more: false, data });
      return;
    }

    if (pathname === "/v1/tax/registrations" && req.method === "POST") {
      const country = String(parsedBody?.country ?? "").toUpperCase();
      const countryOptions = (parsedBody?.country_options ?? {}) as Record<string, Record<string, unknown>>;
      const { state, type } = wireStateAndType(country, countryOptions);
      const duplicate = registrations.find((r) => {
        if (r.status !== "active" && r.status !== "scheduled") return false;
        const existing = wireStateAndType(r.country, r.country_options);
        return r.country === country && existing.state === state && existing.type === type;
      });
      if (duplicate) {
        respond(400, {
          error: {
            type: "invalid_request_error",
            code: "tax_registration_already_exists",
            message: `A ${duplicate.status} tax registration already exists for ${country}`,
          },
        });
        return;
      }

      const rawActiveFrom = parsedBody?.active_from;
      const activeFrom = !rawActiveFrom || rawActiveFrom === "now" ? FIXED_NOW : Number(rawActiveFrom);
      const rawExpiresAt = parsedBody?.expires_at;
      const expiresAt = rawExpiresAt !== undefined ? Number(rawExpiresAt) : null;
      const status = expiresAt !== null && expiresAt <= FIXED_NOW
        ? "expired"
        : activeFrom > FIXED_NOW
          ? "scheduled"
          : "active";

      const created: StripeRegistrationWire = {
        id: `taxreg_mock_${++seq}`,
        object: "tax.registration",
        country,
        country_options: countryOptions,
        status,
        active_from: activeFrom,
        expires_at: expiresAt,
        created: FIXED_NOW,
        livemode: false,
      };
      registrations.push(created);
      respond(200, created, true);
      return;
    }

    const updateMatch = pathname.match(/^\/v1\/tax\/registrations\/([^/]+)$/);
    if (updateMatch && req.method === "POST") {
      const id = decodeURIComponent(updateMatch[1]!);
      const existing = registrations.find((r) => r.id === id);
      if (!existing) {
        respond(404, {
          error: {
            type: "invalid_request_error",
            code: "resource_missing",
            message: `No such tax registration: '${id}'`,
          },
        });
        return;
      }
      const rawExpiresAt = parsedBody?.expires_at;
      const expiresAt = !rawExpiresAt || rawExpiresAt === "now" ? FIXED_NOW : Number(rawExpiresAt);
      existing.expires_at = expiresAt;
      if (!rawExpiresAt || rawExpiresAt === "now" || expiresAt <= FIXED_NOW) {
        existing.status = "expired";
      }
      respond(200, existing, true);
      return;
    }

    respond(404, { error: { type: "invalid_request_error", code: "resource_missing", message: "no such route" } });
  });

  return {
    server,
    seen,
    reset,
    setFailure: (next: { status: number; body: unknown } | null) => { failure = next; },
  };
}

/** Shared contract run against every TaxRegistrationPort adapter. */
function runContract(name: string, makeFresh: () => TaxRegistrationPort) {
  describe(`${name} adapter contract`, () => {
    test("getOrigin() starts pending and setOrigin() transitions to active with all address fields", async () => {
      const port = makeFresh();
      const initial = await port.getOrigin();
      assert.equal(initial.status, "pending");
      assert.deepEqual(initial.missingFields, ["head_office"]);
      assert.equal(initial.origin, null);
      assert.equal(initial.livemode, false);

      const updated = await port.setOrigin(
        {
          country: "US",
          line1: "123 Market St",
          line2: "Suite 400",
          city: "San Francisco",
          state: "CA",
          postalCode: "94105",
        },
        "origin-idem-1",
      );
      assert.equal(updated.status, "active");
      assert.deepEqual(updated.missingFields, []);
      assert.deepEqual(updated.origin, {
        country: "US",
        line1: "123 Market St",
        line2: "Suite 400",
        city: "San Francisco",
        state: "CA",
        postalCode: "94105",
      });

      const reread = await port.getOrigin();
      assert.deepEqual(reread, updated);
    });

    test("addRegistration creates US-CA, CA simplified, CA-BC province_standard, and DE standard; listRegistrations filters by status", async () => {
      const port = makeFresh();

      const usCa = await port.addRegistration({ country: "US", state: "CA" });
      assert.equal(usCa.country, "US");
      assert.equal(usCa.state, "CA");
      assert.equal(usCa.type, "state_sales_tax");
      assert.equal(usCa.status, "active");
      assert.equal(typeof usCa.activeFrom, "number");
      assert.equal(usCa.expiresAt, null);
      assert.equal(usCa.livemode, false);

      const caSimp = await port.addRegistration({ country: "CA", type: "simplified" });
      assert.equal(caSimp.country, "CA");
      assert.equal(caSimp.state, null);
      assert.equal(caSimp.type, "simplified");
      assert.equal(caSimp.status, "active");
      assert.equal(caSimp.expiresAt, null);

      const caBc = await port.addRegistration({ country: "CA", state: "BC" });
      assert.equal(caBc.country, "CA");
      assert.equal(caBc.state, "BC");
      assert.equal(caBc.type, "province_standard");
      assert.equal(caBc.status, "active");

      const de = await port.addRegistration({ country: "DE" });
      assert.equal(de.country, "DE");
      assert.equal(de.state, null);
      assert.equal(de.type, "standard");
      assert.equal(de.status, "active");

      const scheduled = await port.addRegistration({
        country: "US",
        state: "NY",
        activeFrom: FIXED_NOW + 86_400,
      });
      assert.equal(scheduled.status, "scheduled");
      assert.equal(scheduled.activeFrom, FIXED_NOW + 86_400);

      const activeList = await port.listRegistrations();
      assert.equal(activeList.hasMore, false);
      assert.deepEqual(
        activeList.registrations.map((r) => r.id),
        [usCa.id, caSimp.id, caBc.id, de.id],
      );

      const scheduledList = await port.listRegistrations({ status: "scheduled" });
      assert.deepEqual(scheduledList.registrations.map((r) => r.id), [scheduled.id]);

      const allList = await port.listRegistrations({ status: "all" });
      assert.equal(allList.registrations.length, 5);

      await assert.rejects(
        port.addRegistration({ country: "US", state: "CA" }),
        (error: unknown) => {
          assert.ok(error instanceof TaxRegistrationError);
          assert.equal(error.status, 400);
          return true;
        },
      );
    });

    test("idempotency key on addRegistration returns the same registration without creating a duplicate", async () => {
      const port = makeFresh();
      const first = await port.addRegistration({ country: "US", state: "TX" }, "add-tx-key-1");
      const second = await port.addRegistration({ country: "US", state: "TX" }, "add-tx-key-1");

      assert.deepEqual(second, first);
      const list = await port.listRegistrations({ status: "all" });
      assert.equal(list.registrations.length, 1);
    });

    test("expireRegistration transitions status to expired and throws 404 for unknown id", async () => {
      const port = makeFresh();
      const created = await port.addRegistration({ country: "US", state: "WA" });

      const expired = await port.expireRegistration(created.id, "now", "expire-wa-1");
      assert.equal(expired.id, created.id);
      assert.equal(expired.status, "expired");
      assert.equal(typeof expired.expiresAt, "number");

      const activeList = await port.listRegistrations({ status: "active" });
      assert.equal(activeList.registrations.length, 0);

      const expiredList = await port.listRegistrations({ status: "expired" });
      assert.deepEqual(expiredList.registrations.map((r) => r.id), [created.id]);

      await assert.rejects(
        port.expireRegistration("taxreg_does_not_exist", "now"),
        (error: unknown) => {
          assert.ok(error instanceof TaxRegistrationError);
          assert.equal(error.status, 404);
          return true;
        },
      );
    });
  });
}

describe("buildCountryOptions", () => {
  test("maps US, CA, EU, standard-with-scheme, simplified-only, and other countries", () => {
    assert.deepEqual(buildCountryOptions({ country: "US", state: "CA" }), {
      us: { state: "CA", type: "state_sales_tax" },
    });
    assert.deepEqual(buildCountryOptions({ country: "CA" }), {
      ca: { type: "standard" },
    });
    assert.deepEqual(buildCountryOptions({ country: "CA", type: "simplified" }), {
      ca: { type: "simplified" },
    });
    assert.deepEqual(buildCountryOptions({ country: "CA", state: "BC" }), {
      ca: { type: "province_standard", province_standard: { province: "BC" } },
    });
    assert.deepEqual(buildCountryOptions({ country: "DE" }), {
      de: { type: "standard", standard: { place_of_supply_scheme: "standard" } },
    });
    assert.deepEqual(buildCountryOptions({ country: "DE", type: "oss_union" }), {
      de: { type: "oss_union" },
    });
    assert.deepEqual(buildCountryOptions({ country: "GB" }), {
      gb: { type: "standard", standard: { place_of_supply_scheme: "standard" } },
    });
    assert.deepEqual(buildCountryOptions({ country: "MX" }), {
      mx: { type: "simplified" },
    });
    assert.deepEqual(buildCountryOptions({ country: "SG" }), {
      sg: { type: "standard" },
    });
  });

  test("rejects missing US state and missing CA province_standard province with 400", () => {
    assert.throws(
      () => buildCountryOptions({ country: "US" }),
      (err: unknown) => err instanceof TaxRegistrationError && err.status === 400,
    );
    assert.throws(
      () => buildCountryOptions({ country: "CA", type: "province_standard" }),
      (err: unknown) => err instanceof TaxRegistrationError && err.status === 400,
    );
  });
});

describe("tax registration port", () => {
  const mock = createStripeTaxMockServer();
  let port = 0;

  before(async () => {
    await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
    port = (mock.server.address() as { port: number }).port;
  });

  after(() => new Promise<void>((resolve) => { mock.server.close(() => resolve()); }));

  const makeStripe = () => {
    mock.reset();
    return stripeTaxRegistrations(FAKE_SECRET, {
      host: "127.0.0.1",
      port,
      protocol: "http",
      maxNetworkRetries: 0,
    });
  };

  const makeStub = () => new StubTaxRegistrations({
    defaultTaxBehavior: "exclusive",
    defaultTaxCode: "txcd_99999999",
    provider: "stripe",
    now: () => FIXED_NOW,
  });

  runContract("stub", makeStub);
  runContract("stripe", makeStripe);

  test("Stripe HTTP adapter sends bearer token, Idempotency-Key on writes, and proper form payloads", async () => {
    const adapter = makeStripe();
    await adapter.setOrigin({ country: "US", state: "CA", city: "Oakland", postalCode: "94607" }, "idem-origin");
    const reg = await adapter.addRegistration({ country: "CA", state: "BC" }, "idem-add");
    await adapter.expireRegistration(reg.id, "now", "idem-expire");
    await adapter.listRegistrations({ status: "expired" });

    assert.equal(mock.seen.length, 4);
    assert.ok(mock.seen.every((r) => r.auth === `Bearer ${FAKE_SECRET}`));
    assert.equal(mock.seen[0]!.idempotencyKey, "idem-origin");
    assert.deepEqual(mock.seen[0]!.body, {
      head_office: { address: { country: "US", state: "CA", city: "Oakland", postal_code: "94607" } },
    });
    assert.equal(mock.seen[1]!.idempotencyKey, "idem-add");
    assert.deepEqual(mock.seen[1]!.body, {
      country: "CA",
      country_options: { ca: { type: "province_standard", province_standard: { province: "BC" } } },
      active_from: "now",
    });
    assert.equal(mock.seen[2]!.idempotencyKey, "idem-expire");
    assert.deepEqual(mock.seen[2]!.body, { expires_at: "now" });
    assert.equal(mock.seen[3]!.method, "GET");
    assert.match(mock.seen[3]!.url ?? "", /status=expired/);
  });

  test("Stripe HTTP adapter maps 400, 404, 409, and 500 errors and never leaks the secret key", async () => {
    const adapter = makeStripe();
    const cases: Array<{ http: number; body: unknown; expectedStatus: 400 | 404 | 409 | 502; expectedCode?: string }> = [
      {
        http: 400,
        body: { error: { type: "invalid_request_error", code: "parameter_invalid", message: `Invalid param for ${FAKE_SECRET}` } },
        expectedStatus: 400,
        expectedCode: "parameter_invalid",
      },
      {
        http: 404,
        body: { error: { type: "invalid_request_error", code: "resource_missing", message: "No such registration" } },
        expectedStatus: 404,
        expectedCode: "resource_missing",
      },
      {
        http: 409,
        body: { error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters" } },
        expectedStatus: 409,
      },
      {
        http: 500,
        body: { error: { type: "api_error", message: `Internal error with ${FAKE_SECRET}` } },
        expectedStatus: 502,
      },
    ];

    for (const c of cases) {
      mock.setFailure({ status: c.http, body: c.body });
      try {
        await assert.rejects(adapter.getOrigin(), (error: unknown) => {
          assert.ok(error instanceof TaxRegistrationError);
          assert.equal(error.status, c.expectedStatus);
          if (c.expectedCode) assert.equal(error.code, c.expectedCode);
          assert.ok(!error.message.includes(FAKE_SECRET), "error message must never contain the secret key");
          return true;
        });
      } finally {
        mock.setFailure(null);
      }
    }
  });
});
