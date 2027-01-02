// contract: every conformance:* script of package.json, against the real engine on this suite's database, for both seeded shops where the suite
// takes a shop (STOREFRONT_TOKEN), as CI and VAL2 run them. Seeding loads the public mock.shop catalogue, so this suite needs the network.
// The public reference suite (conformance/reference) needs neither database nor network. Without ARCHWAY_ORACLE_DIR the recorded
// oracle runners report SKIPPED; the maintainer release gate requires all 96 expected Storefront fixtures via
// `node conformance/run.ts --require-complete-corpus` (or `--strict-oracle`), or `pnpm verify contract --strict-oracle` / `ARCHWAY_RELEASE_QUALIFICATION=1` (see conformance/COVERAGE.md).
// Not included: conformance/cart/flow.ts (no package.json script; CI runs it on its own database and server).
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Step, Suite } from "../run.ts";
import { devServerServesShopA } from "./dev-shop.test-support.ts";
import { invariants, resetDatabase } from "./steps.ts";

const SHOPS = [
  { label: "shop A", slug: "shop-a", token: "prototype-not-a-secret" },
  { label: "shop B", slug: "shop-b", token: "second-conformance-shop" },
];

export const contract: Suite = {
  name: "contract",
  summary: "reference conformance, conformance (emitting storefront-conformance-manifest-*.json; fail-closed with --require-oracle and --require-complete-corpus under --strict-oracle, ARCHWAY_RELEASE_QUALIFICATION=1, or CONFORMANCE_REQUIRE_COMPLETE=1), conformance:discovery, conformance:subscriptions (shops A and B), conformance:customer-account, conformance:ucp and conformance:acp (shops A and B) on scripts/dev-customer-server.ts, conformance:events on its own database, conformance:admin-graphql, then check-invariants",
  estimate: "about 5-10 min",
  needs: ["database", "network"],
  async plan(ctx) {
    const requireCompleteCorpus = ctx.options.strictOracle === true
      || ctx.env.ARCHWAY_RELEASE_QUALIFICATION === "1"
      || ctx.env.CONFORMANCE_REQUIRE_COMPLETE === "1";
    const strictOracle = requireCompleteCorpus || Boolean(ctx.env.ARCHWAY_ORACLE_DIR?.trim());
    const oracleFlags = strictOracle ? ["--require-oracle"] : [];
    const storefrontCorpusFlags = requireCompleteCorpus ? ["--require-complete-corpus"] : [];
    const main = ctx.db();
    const events = ctx.db("events");
    const [api, dev, eventsPort] = [await ctx.port(), await ctx.port(), await ctx.port()];
    const apiUrl = `http://127.0.0.1:${api}`;
    const devUrl = `https://127.0.0.1:${dev}`;
    const eventsUrl = `http://127.0.0.1:${eventsPort}`;
    const tls = join(ctx.out, "tls");
    const cert = join(tls, "cert.pem");
    const key = join(tls, "key.pem");
    // A throwaway secret for the local dev server's customer accounts and signed status links; never written to a log (its name hides its value).
    const customerSecret = randomBytes(32).toString("base64url");
    const withMain = { DATABASE_URL: main.url };
    const storefront: Step[] = SHOPS.flatMap(({ label, slug, token }) => [
      {
        kind: "run" as const,
        name: `storefront conformance, ${label}`,
        command: [
          "node",
          "conformance/run.ts",
          ...oracleFlags,
          ...storefrontCorpusFlags,
          "--report",
          join(ctx.out, `storefront-conformance-${slug}.json`),
          "--manifest",
          join(ctx.out, `storefront-conformance-manifest-${slug}.json`),
        ],
        env: { CONFORMANCE_URL: apiUrl, STOREFRONT_TOKEN: token },
        ...(strictOracle ? { expect: /^PASS: storefront\b/m } : {}),
      },
      { kind: "run" as const, name: `discovery conformance, ${label}`, command: ["node", "conformance/discovery.ts"], env: { ...withMain, CONFORMANCE_URL: apiUrl, STOREFRONT_TOKEN: token } },
      { kind: "run" as const, name: `subscriptions conformance, ${label}`, command: ["node", "conformance/subscriptions.ts"], env: { ...withMain, CONFORMANCE_URL: apiUrl, STOREFRONT_TOKEN: token } },
    ]);
    const devTls = { NODE_EXTRA_CA_CERTS: cert };
    // Both name their shop by its storefront token on every call (UCP in X-Shopify-Storefront-Access-Token). UCP's discovery documents take no token
    // and are served for the dev server's own shop, A (dev-shop.test-support.ts).
    const agents: Step[] = SHOPS.flatMap(({ label, token }) => [
      { kind: "run" as const, name: `ucp conformance, ${label}`, command: ["node", "conformance/ucp/run.ts"], env: { ...devTls, UCP_URL: devUrl, STOREFRONT_TOKEN: token } },
      { kind: "run" as const, name: `acp conformance, ${label}`, command: ["node", "conformance/acp/run.ts"], env: { ...devTls, ACP_URL: devUrl, STOREFRONT_TOKEN: token } },
    ]);
    return [
      resetDatabase(ctx),
      { kind: "run", name: "public reference conformance (no database)", command: ["node", "conformance/reference/run.ts", "--report", join(ctx.out, "reference-conformance.json")], expect: /^PASS: reference\b/m },
      { kind: "run", name: "seed shop A (mock.shop)", command: ["node", "scripts/seed-mockshop.ts"], env: withMain, gate: true, timeoutMs: 10 * 60_000 },
      { kind: "run", name: "seed shop B (mock.shop, --second-shop)", command: ["node", "scripts/seed-mockshop.ts", "--second-shop"], env: withMain, gate: true, timeoutMs: 10 * 60_000 },
      { kind: "run", name: "register the dev customer-account client", command: ["node", "scripts/seed-customer-account.ts"], env: withMain, gate: true },
      { kind: "service", name: "engine (src/server.ts)", command: ["node", "src/server.ts"], env: { ...withMain, PORT: String(api), ARCHWAY_PUBLIC_URL: apiUrl }, ready: `${apiUrl}/health`, gate: true },
      ...storefront,
      {
        kind: "run", name: "self-signed certificate for 127.0.0.1", gate: true,
        command: ["sh", "-c", `mkdir -p '${tls}' && openssl req -x509 -newkey rsa:2048 -nodes -keyout '${key}' -out '${cert}' -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1`],
      },
      {
        kind: "service", name: "dev customer server (scripts/dev-customer-server.ts, FakeStripe)", command: ["node", "scripts/dev-customer-server.ts"], gate: true,
        env: { ...withMain, ...devServerServesShopA, PORT: String(dev), ARCHWAY_PUBLIC_URL: devUrl, ARCHWAY_CUSTOMER_SECRET: customerSecret, E2E_TLS_KEY: key, E2E_TLS_CERT: cert }, ready: `${devUrl}/health`,
      },
      { kind: "run", name: "customer-account conformance (OIDC), shop A", command: ["node", "conformance/customer-account/run.ts"], env: { ...devTls, CONFORMANCE_URL: devUrl } },
      ...agents,
      { kind: "run", name: "admin-graphql conformance (its own database)", command: ["node", "conformance/admin-graphql/run.ts"], env: withMain, timeoutMs: 15 * 60_000 },
      invariants(ctx),
      resetDatabase(ctx, "events"),
      { kind: "service", name: "events engine (src/server.ts)", command: ["node", "src/server.ts"], env: { DATABASE_URL: events.url, PORT: String(eventsPort), ARCHWAY_PUBLIC_URL: eventsUrl }, ready: `${eventsUrl}/health`, gate: true },
      { kind: "run", name: "seed the events catalogue", command: ["node", "scripts/shopify-events/seed-engine.ts"], env: { DATABASE_URL: events.url, ENGINE_URL: eventsUrl }, gate: true, timeoutMs: 10 * 60_000 },
      {
        kind: "run",
        name: "events conformance",
        command: ["node", "conformance/events/run.ts", ...oracleFlags, "--report", join(ctx.out, "events-conformance.json")],
        env: { CONFORMANCE_URL: eventsUrl },
        ...(strictOracle ? { expect: /^PASS: events\b/m } : {}),
      },
      invariants(ctx, "events"),
    ];
  },
};
