#!/usr/bin/env node
import {
  accessSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync,
  readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { createDb } from "../src/db/client.ts";
import { withOrg } from "../src/db/org-scope.ts";
import { shops } from "../src/db/schema.ts";
import {
  buildUpdatePaymentMethodEmail, findCustomersNeedingPaymentMethodUpdate, importVaultedPaymentTokens,
  PaymentTokenInputError, validatePortalUrl,
} from "../src/importer/payment-tokens.ts";

const usage = `Usage: node scripts/import-payment-tokens.ts --org <uuid> --csv <path> --as-of <ISO-8601-or-unix-seconds> [--dry-run | --apply]
  [--link-contracts] [--link-unlinked-contracts] [--fallback-out <new-file> [--portal-url <https-url>]]
Defaults to preview. Only --apply commits changes. Fallback reports always use committed data and never send mail.`;

function readMapping(path: string) {
  try {
    if (!lstatSync(path).isFile()) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new PaymentTokenInputError("--csv must be a readable regular UTF-8 file. Symlinks are refused.");
  }
}

function publish(path: string, report: object) {
  const temporary = mkdtempSync(join(dirname(path), ".payment-fallback-"));
  try {
    const staged = join(temporary, "customers.json");
    writeFileSync(staged, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    linkSync(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function options() {
  try {
    const { values, tokens } = parseArgs({
      tokens: true,
      options: {
        "as-of": { type: "string" },
        org: { type: "string" }, csv: { type: "string" }, apply: { type: "boolean" }, "dry-run": { type: "boolean" },
        "link-contracts": { type: "boolean" }, "link-unlinked-contracts": { type: "boolean" },
        "fallback-out": { type: "string" }, "portal-url": { type: "string" }, help: { type: "boolean", short: "h" },
      },
    });
    const names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (new Set(names).size !== names.length) throw new Error();
    return values;
  } catch {
    // parseArgs errors can include untrusted command-line values.
    throw new PaymentTokenInputError(usage);
  }
}

async function main() {
  const args = options();
  if (args.help) return console.log(usage);
  const orgId = args.org?.toLowerCase();
  if (!orgId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(orgId) || !args.csv ||
      (args.apply && args["dry-run"])) throw new PaymentTokenInputError(usage);

  const timestamp = args["as-of"];
  if (!timestamp) throw new PaymentTokenInputError(usage);
  let asOf: Date;
  try {
    asOf = new Date(/^\d+$/.test(timestamp) ? Number(timestamp) * 1000 : Temporal.Instant.from(timestamp).epochMilliseconds);
  } catch {
    throw new PaymentTokenInputError("Expected --as-of as ISO-8601 with a time zone or Unix seconds");
  }

  const output = args["fallback-out"];
  const portal = args["portal-url"];
  if (output === "" || (portal !== undefined && !output)) throw new PaymentTokenInputError(usage);
  const portalUrl = portal === undefined ? undefined : validatePortalUrl(portal);
  if (output) {
    if (lstatSync(output, { throwIfNoEntry: false })) {
      throw new PaymentTokenInputError("--fallback-out already exists. Choose a new path.");
    }
    accessSync(dirname(output), constants.W_OK | constants.X_OK);
  }
  const csv = readMapping(args.csv);
  if (!process.env.DATABASE_URL) throw new PaymentTokenInputError("Set DATABASE_URL before running the import.");
  const { db, pool } = createDb(process.env.DATABASE_URL);
  try {
    const dryRun = !args.apply;
    const linkUnlinkedContracts = !!args["link-unlinked-contracts"];
    const summary = await importVaultedPaymentTokens(db, orgId, csv, {
      asOf, dryRun, linkContracts: !!args["link-contracts"] || linkUnlinkedContracts, linkUnlinkedContracts,
    });
    console.log(JSON.stringify({ ...summary, dryRun }, null, 2));
    if (!output) return;

    try {
      const customers = await findCustomersNeedingPaymentMethodUpdate(db, orgId);
      const [shop] = portalUrl ? await withOrg(orgId, () =>
        db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId))) : [];
      if (portalUrl && !shop) throw new Error();
      publish(output, {
        format: "archway.payment-token-fallback.v1", orgId,
        customers: customers.map(customer => ({
          ...customer,
          emailSpec: portalUrl ? buildUpdatePaymentMethodEmail({
            shopName: shop.name, customerEmail: customer.email, customerName: customer.firstName,
            portalUrl, contractCount: customer.contractIds.length,
          }) : undefined,
        })),
      });
    } catch {
      const state = dryRun ? "Preview completed." : "Import committed.";
      throw new PaymentTokenInputError(`${state} Fallback export failed. Check shop data and choose a new writable output path.`);
    }
  } finally {
    await pool.end();
  }
}

if (import.meta.main) main().catch(error => {
  console.error(error instanceof PaymentTokenInputError ? error.message : "Payment token import failed. Check database and file access.");
  process.exitCode = 1;
});
