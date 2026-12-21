// Builds the --provider-export file of scripts/export-reconciler-snapshot.ts from Stripe list JSON you saved, offline: no network call, no key.
// Usage:
//   node scripts/stripe-listing-to-provider-export.ts --org <orgId> [--org ...] --from <time> --until <time> --charges <file>
//        [--refunds <file>] [--payment-intents <file>] [--invoices <file>] [--out <file>]
// <time> is Unix seconds or ISO 8601; the listing covers from <= created < until. Each file is one Stripe list object or a JSON array of every
// page of one (for example `stripe charges list --limit 100 --created.gte ...`, saved page by page); a last page with has_more is refused.
// Save the lists with a margin around the period: a record outside it is marked not comparable, never missing.
// Subscription invoice charges carry their shop on the subscription: pass --invoices (and --payment-intents) so they can be placed.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { SNAPSHOT_FORMAT, SNAPSHOT_VERSION, snapshotJson } from "./lib/reconciler-snapshot.ts";
import { parseTime, providerExportFromStripe, readStripeList } from "./lib/stripe-listing.ts";
import type { StripeCharge, StripeInvoice, StripePaymentIntent, StripeRefund } from "./lib/stripe-listing.ts";

const { values } = parseArgs({
  options: {
    org: { type: "string", multiple: true }, from: { type: "string" }, until: { type: "string" }, charges: { type: "string" },
    refunds: { type: "string" }, "payment-intents": { type: "string" }, invoices: { type: "string" }, out: { type: "string" },
  },
});
if (!values.org?.length || !values.from || !values.until || !values.charges) {
  throw new Error("Usage: stripe-listing-to-provider-export.ts --org <orgId> --from <time> --until <time> --charges <file> [--refunds <file>] [--payment-intents <file>] [--invoices <file>] [--out <file>]");
}
const list = <T>(file: string | undefined, what: string): T[] | undefined => (file ? readStripeList<T>(readFileSync(file, "utf8"), what) : undefined);
const { provider, unattributed } = providerExportFromStripe(
  { orgs: values.org, period: { start: parseTime(values.from), end: parseTime(values.until) } },
  {
    charges: list<StripeCharge>(values.charges, "charges")!, refunds: list<StripeRefund>(values.refunds, "refunds"),
    paymentIntents: list<StripePaymentIntent>(values["payment-intents"], "payment intents"), invoices: list<StripeInvoice>(values.invoices, "invoices"),
  },
);
if (unattributed.length) console.error(`${unattributed.length} charges or refunds name no org and are left out (any that moved money keeps the report from "agree"): ${unattributed.join(", ")}`);
const text = `${snapshotJson({ format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, provider, commerce: null, ledger: null })}\n`;
if (values.out) writeFileSync(values.out, text);
else process.stdout.write(text);
