// Builds the pilot store on a database of its own, through the engine's own public paths. Usage:
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_ps node scripts/pilot-store/build.ts [--reset] [--port 4718] [--url http://host:port] [--skip-taxonomy]
//   --reset      drop and recreate the database first (local only: scripts/db-reset.sh refuses a non-loopback host)
//   --url        use an engine that is already running (a preview), instead of starting `node src/server.ts` here on --port
// A second run changes nothing. The builder's key is made once and kept in scripts/pilot-store/.state/<database>.json (mode 600); it is never printed.
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { parseArgs } from "node:util";
import { bootstrap } from "./bootstrap.ts";
import { adminClient, DEFAULTS, log, waitForHealth } from "./lib.ts";
import { bundle, collections, discounts, filters, giftCard, policies, redirects, shipping, subscription } from "./stage-merchandising.ts";
import { aboutPage, blog, brand, landingPage, menus, sectionTypes } from "./stage-content.ts";
import { defineCustomFields, importCatalogue, setCategories, stockSecondLocation } from "./stage-catalogue.ts";

const { values } = parseArgs({ options: { reset: { type: "boolean", default: false }, port: { type: "string", default: String(DEFAULTS.port) }, url: { type: "string" }, "skip-taxonomy": { type: "boolean", default: false } } });
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_ps)");

if (values.reset) {
  execFileSync("sh", ["scripts/db-reset.sh"], { env: { ...process.env, PG_DIRECT: "1" }, stdio: ["ignore", "inherit", "ignore"] });
}

log("bootstrap", "founding rows, taxonomy, builder key");
const boot = await bootstrap(databaseUrl, { skipTaxonomy: values["skip-taxonomy"] });
log("bootstrap", `shop ${boot.created.shop ? "created" : "found"}, ${boot.created.locations} locations created, key ${boot.created.key ? "created" : "found"}`);

let engine: ChildProcess | undefined;
const baseUrl = values.url ?? `http://127.0.0.1:${values.port}`;
if (!values.url) {
  engine = spawn("node", ["src/server.ts"], { env: { ...process.env, PORT: values.port, DATABASE_URL: databaseUrl, ARCHWAY_PUBLIC_URL: baseUrl }, stdio: ["ignore", "ignore", "inherit"] });
  engine.on("exit", (code) => { if (code) console.error(`the engine exited with ${code}`); });
}
try {
  await waitForHealth(baseUrl);
  const admin = adminClient(baseUrl, boot.orgId, boot.key);

  await defineCustomFields(admin);
  const imported = await importCatalogue(admin, DEFAULTS.currency);
  if (imported.errors.length) throw new Error(`the import reported errors:\n${imported.errors.join("\n")}`);
  await setCategories(admin);
  await stockSecondLocation(admin);
  await collections(admin, process.env.PILOT_STOREFRONT_TOKEN ?? DEFAULTS.storefrontToken);
  await filters(admin);
  await redirects(admin);
  await bundle(admin);
  await subscription(admin);
  await giftCard(admin);
  await discounts(admin);
  await shipping(admin);
  await policies(admin, process.env.PILOT_STOREFRONT_TOKEN ?? DEFAULTS.storefrontToken);
  const token = process.env.PILOT_STOREFRONT_TOKEN ?? DEFAULTS.storefrontToken;
  await sectionTypes(admin);
  await aboutPage(admin);
  await blog(admin);
  await landingPage(admin, token);
  await menus(admin);
  await brand(admin, token);
  log("done", "the pilot store is built");
} finally {
  engine?.kill("SIGTERM");
}
