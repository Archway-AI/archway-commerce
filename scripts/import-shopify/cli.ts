// Import runs against a shop you specify. Supply Shopify files, or set a Shopify token or client credentials at runtime and use --shopify-shop.
//   node scripts/import-shopify/cli.ts import --url http://127.0.0.1:4732 --org <orgId> [--shopify-shop shop.myshopify.com]
//        [--products f.csv] [--customers f.csv] [--discounts f.csv] [--orders f.csv] [--order-transactions f.csv]
//        [--gift-cards f.csv] [--inventory f.csv] [--redirects f.csv] [--bulk f.jsonl]
//        [--currency USD] [--by name] [--dry-run] [--live-events] [--json] [--report shopify-import-report]
//   An import is silent: its orders and customers fire no webhook, email or event. --live-events asks for them (docs/shopify-import.md).
//   node scripts/import-shopify/cli.ts export products|customers|discounts|orders|gift-cards|inventory --url ... --org ... [--out file.csv]
//   node scripts/import-shopify/cli.ts profile --url ... --org ... --shopify-shop shop.myshopify.com --out store-profile.json
// These commands use ARCHWAY_ADMIN_TOKEN or a person's or agent's key. Dry runs read and report without writing to Archway.
import { randomUUID } from "node:crypto";
import { createWriteStream, renameSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { httpApi } from "../../src/importer/api.ts";
import { previewShopifyStoreProfile } from "../../src/importer/shopify-profile.ts";
import { readSnapshot } from "../../src/store-profile/apply.ts";
import { readInputs } from "../../src/importer/files.ts";
import type { Inputs } from "../../src/importer/files.ts";
import { formatReport, runImport, SHOPIFY_HANDOFF } from "../../src/importer/run.ts";
import { loadShopifyDrafts, shopifyAuth, shopifySource } from "../../src/importer/shopify-api.ts";

const file = { type: "string", multiple: true } as const;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string" }, org: { type: "string" }, products: file, customers: file, discounts: file, orders: file,
    "order-transactions": file, "gift-cards": file, inventory: file, redirects: file, bulk: file,
    "shopify-shop": { type: "string" }, currency: { type: "string" }, by: { type: "string", default: "shopify-import" },
    "dry-run": { type: "boolean", default: false }, "live-events": { type: "boolean", default: false }, json: { type: "boolean", default: false },
    report: { type: "string", default: "shopify-import-report" }, out: { type: "string" },
  },
});
const token = process.env.ARCHWAY_ADMIN_TOKEN;
if (!values.url || !values.org || !token) { console.error("need --url, --org and ARCHWAY_ADMIN_TOKEN"); process.exit(2); }
const baseUrl = values.url.replace(/\/+$/, "");
const org = encodeURIComponent(values.org);
const headers = { authorization: `Bearer ${token}` };
const api = httpApi(baseUrl, org, token);

const reports = (path: string, content: string) => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
};

function source(shopDomain: string) {
  return shopifySource(shopDomain, shopifyAuth({
    accessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
    clientId: process.env.SHOPIFY_CLIENT_ID, clientSecret: process.env.SHOPIFY_CLIENT_SECRET,
  }));
}

async function destination() {
  const me = await fetch(`${baseUrl}/admin/v1/me?orgId=${org}`, { headers, redirect: "error" });
  if (!me.ok) throw new Error(`could not read target shop settings (HTTP ${me.status})`);
  const shop = (await me.json()).org as { id: string; currency: string | null } | null;
  if (!shop || shop.id !== values.org || !shop.currency) throw new Error("the Archway credential must belong to the target shop");
  return shop.currency;
}

if (positionals[0] === "profile") {
  const domain = values["shopify-shop"];
  if (!domain || !values.out) { console.error("profile needs --shopify-shop and --out"); process.exit(2); }
  try {
    await destination();
    const { profile, ...summary } = await previewShopifyStoreProfile(source(domain), await readSnapshot(api.call));
    writeFileSync(values.out, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error((error as NodeJS.ErrnoException).code === "EEXIST"
      ? "That file exists. Pick a new --out path."
      : "Could not preview settings. Check the destination shop, Shopify connection, scopes and output path.");
    process.exitCode = 1;
  }
} else if (positionals[0] === "export") {
  const what = positionals[1];
  const choices = ["products", "customers", "discounts", "orders", "gift-cards", "inventory"];
  if (!choices.includes(what)) { console.error(`export ${choices.join("|")}`); process.exit(2); }
  const res = await fetch(`${baseUrl}/admin/v1/orgs/${org}/${what}/export.csv`, { headers });
  if (!res.ok || !res.body) { console.error(`export failed: HTTP ${res.status}`); process.exit(1); }
  if (values.out) await pipeline(res.body, createWriteStream(values.out));
  else await pipeline(res.body, process.stdout, { end: false });
} else if (positionals[0] === "import") {
  const inputs: Inputs = {
    products: values.products, customers: values.customers, discounts: values.discounts, orders: values.orders,
    orderTransactions: values["order-transactions"], giftCards: values["gift-cards"], inventory: values.inventory, redirects: values.redirects,
    bulk: values.bulk,
  };
  const usesFiles = Object.values(inputs).some((paths) => paths?.length);
  const shopDomain = values["shopify-shop"];
  if (shopDomain && usesFiles) {
    console.error("use --shopify-shop or specify local files");
    process.exit(2);
  }
  if (!shopDomain && !usesFiles) { console.error("specify Shopify CSV or JSONL files, or --shopify-shop"); process.exit(2); }
  try {
    const shopCurrency = await destination();
    const currency = values.currency?.toUpperCase() ?? shopCurrency;
    const { drafts, format } = shopDomain
      ? { drafts: await loadShopifyDrafts(source(shopDomain), currency), format: "bulk_jsonl" as const }
      : readInputs(inputs, currency);
    const report = await runImport(drafts, { api, dryRun: values["dry-run"], by: values.by, format, shopCurrency, ...(values["live-events"] ? { liveEvents: true } : {}) });
    const json = `${JSON.stringify({ ...report, checklist: SHOPIFY_HANDOFF }, null, 2)}\n`;
    const summary = `${formatReport(report)}\n`;
    reports(`${values.report}.json`, json);
    reports(`${values.report}.txt`, summary);
    process.stdout.write(values.json ? json : summary);
    process.exitCode = report.errors.length ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Shopify import failed");
    process.exitCode = 1;
  }
} else {
  console.error("usage: cli.ts import|export|profile ... (see the header of this file)");
  process.exitCode = 2;
}
