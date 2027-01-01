import { readFileSync } from "node:fs";
import { parseCsvRecords } from "../../src/importer/csv.ts";
import history from "./sample-orders.json" with { type: "json" };

// The fixtures use CAD with two decimal places. Never multiply a floating point price.
function cents(amount: string, currency = "CAD") {
  const value = Number(amount.replace(".", ""));
  if (currency !== "CAD" || !/^\d+\.\d{2}$/.test(amount) || !Number.isSafeInteger(value)) {
    throw new Error(`Expected a CAD amount with two decimal places, got ${currency} ${amount}`);
  }
  return value;
}

type Variant = { sku: string; priceMinor: number; taxable: boolean; options: { name: string; value: string }[] };
type Product = { handle: string; title: string; variants: Variant[] };
type SavedOrder = { id: string; currency: string; totals: { totalMinor: string; refundedMinor: string } };

export function catalog(csv: string) {
  const products = new Map<string, Product>();
  for (const row of parseCsvRecords(csv).records) {
    const handle = row.Handle;
    const product: Product = products.get(handle) ?? { handle, title: row.Title, variants: [] };
    const sku = row["Variant SKU"];
    const flag = row["Variant Taxable"];
    if (!handle || !product.title || !sku || !["TRUE", "FALSE"].includes(flag) || product.variants.some(v => v.sku === sku)) {
      throw new Error(`Check handle, title, SKU and taxable flag for ${handle} / ${sku}`);
    }
    product.variants.push({
      sku, priceMinor: cents(row["Variant Price"]), taxable: flag === "TRUE",
      options: [{ name: row["Option1 Name"], value: row["Option1 Value"] }],
    });
    products.set(handle, product);
  }
  if (!products.size) throw new Error("Empty catalog");
  return [...products.values()];
}

const money = ({ shopMoney }: { shopMoney: { amount: string; currencyCode: string } }) =>
  cents(shopMoney.amount, shopMoney.currencyCode);

function orderInput(order: typeof history[number]) {
  return {
    sourceIdentifier: order.id.split("/").at(-1)!, name: order.name, processedAt: order.processedAt,
    currency: "CAD", financialStatus: order.displayFinancialStatus, totalMinor: money(order.totalPriceSet),
    lineItems: order.lineItems.nodes.map(line => ({
      title: line.title, sku: line.sku, quantity: line.quantity, priceMinor: money(line.originalUnitPriceSet),
    })),
    refunds: order.refunds.map(refund => ({
      sourceId: refund.id.split("/").at(-1)!, createdAt: refund.createdAt,
      note: refund.note, amountMinor: money(refund.totalRefundedSet),
    })),
    liveEvents: false,
  };
}

export async function rehearse(url: string, org: string, token: string) {
  const base = `${url.replace(/\/+$/, "")}/admin/v1/orgs/${encodeURIComponent(org)}`;
  async function admin<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 202) throw new Error(`${path} awaits merchant approval. Review it before rerunning.`);
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
    return await response.json() as T;
  }

  const products = catalog(readFileSync(new URL("./sample-catalog.csv", import.meta.url), "utf8"));
  const orders = history.map(orderInput);
  const rows: { check: string; source: string | number | boolean; saved: unknown; result: string }[] = [];
  function compare(check: string, source: string | number | boolean, saved: unknown) {
    rows.push({ check, source, saved, result: source === saved ? "PASS" : "FAIL" });
  }

  const matched = new Set<string>();
  for (const product of products) {
    const lookup = () => admin<{ product: Product | null }>(`/products?handle=${encodeURIComponent(product.handle)}`);
    if (!(await lookup()).product) await admin("/products", { ...product, status: "draft" });
    const { product: saved } = await lookup();
    if (saved?.handle === product.handle) matched.add(saved.handle);
    compare(`${product.handle} variants`, product.variants.length, saved?.variants.length);
    for (const variant of product.variants) {
      const found = saved?.variants.find(v => v.sku === variant.sku);
      compare(`${variant.sku} cents`, variant.priceMinor, found?.priceMinor);
      compare(`${variant.sku} taxable`, variant.taxable, found?.taxable);
    }
  }
  compare("Distinct sample products", products.length, matched.size);

  for (const order of orders) {
    // A store can reassign an order number. Resolve its stable Shopify ID first.
    const lookup = () => admin<{ order: { id: string } | null }>(`/orders-by-source/${order.sourceIdentifier}`);
    if (!(await lookup()).order) await admin("/orders/import", order);
    const { order: ref } = await lookup();
    const saved = ref ? (await admin<{ order: SavedOrder }>(`/orders/${ref.id}`)).order : null;
    compare(`${order.name} currency`, order.currency, saved?.currency);
    compare(`${order.name} total cents`, String(order.totalMinor), saved?.totals.totalMinor);
    const refunded = order.refunds.reduce((sum, r) => sum + BigInt(r.amountMinor), 0n);
    compare(`${order.name} refunded cents`, String(refunded), saved?.totals.refundedMinor);
  }
  console.table(rows);
  console.log(`Before switching stores
1. Invite customers to sign in with one-time codes. Passwords cannot transfer.
2. Arrange a separate PCI-compliant subscription payment token transfer with the providers or keep existing subscriptions on Shopify until they end.
3. Connect Stripe Tax and carrier credentials separately and test the settings.
4. Reconnect Archway apps on both hosts and review every webhook destination.`);
  const failed = rows.filter(row => row.result === "FAIL");
  if (failed.length) throw new Error(`Reconciliation failed for ${failed.map(row => row.check).join(", ")}`);
}

if (import.meta.main) {
  const token = process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY ?? process.env.ARCHWAY_ADMIN_TOKEN;
  if (!token) throw new Error("Set ARCHWAY_OWNER_KEY to the demo owner's key");
  await rehearse(process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318",
    process.env.ARCHWAY_ORG_ID ?? "00000000-0000-4000-8000-000000000001", token);
}
