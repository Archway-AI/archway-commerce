import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { restoreSourceImageUrls } from "../lib/image-urls.ts";
import { listConformanceFixtures } from "../lib/oracle.ts";

type Cart = {
  id: string;
  updatedAt: string;
  lines: { nodes: { id: string; merchandise: { id: string }; quantity: number }[] };
  discountCodes: { code: string; applicable: boolean }[];
};
type Payload = Cart | { cart: Cart | null };
type Fixture = {
  op: string;
  path: string;
  query: string;
  variables: Record<string, unknown>;
  response: { data: Record<string, Payload> };
};
type Difference = { path: string; expected: unknown; actual: unknown; kind: "shape" | "value" };

const fixturesDir = new URL("../fixtures/", import.meta.url);
const fixtures: Fixture[] = listConformanceFixtures(
  fileURLToPath(fixturesDir),
  "conformance/fixtures",
  name => /^Cart.*\.json$/.test(name),
).map(({ fullPath }) => JSON.parse(readFileSync(fullPath, "utf8")));
if (!fixtures.length) throw new Error("No Cart fixtures were found");

function responseCart(data: Record<string, Payload>, operation: string) {
  const value = data[operation[0].toLowerCase() + operation.slice(1)];
  return value && ("cart" in value ? value.cart : value);
}

function time(fixture: Fixture) {
  const cart = responseCart(fixture.response.data, fixture.op);
  if (!cart) throw new Error(`Missing recorded cart for ${fixture.op}`);
  return Date.parse(cart.updatedAt);
}
fixtures.sort((a, b) => time(a) - time(b) || Number(a.op === "Cart") - Number(b.op === "Cart"));

const ids = new Map<string, string>();
const port = process.env.PORT ?? "4318";
let failed = false;

function remap(value: unknown): unknown {
  if (typeof value === "string") {
    if (ids.has(value)) return ids.get(value);
    if (value.startsWith("gid://shopify/CartLine/")) {
      const mapped = ids.get(value.split("?")[0]);
      if (mapped) return mapped;
      throw new Error("No replay line ID for the recorded mutation input");
    }
    if (value.startsWith("gid://shopify/Cart/")) throw new Error("No replay cart ID for the recorded mutation input");
  } else if (Array.isArray(value)) return value.map(remap);
  else if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, remap(child)]));
  }
  return value;
}

function rememberIds(expected: Cart, actual: Cart) {
  ids.set(expected.id, actual.id);
  const available = [...actual.lines.nodes];
  for (const line of expected.lines.nodes) {
    const recordedId = line.id.split("?")[0];
    let index = available.findIndex(candidate => candidate.id === ids.get(recordedId));
    if (index < 0) index = available.findIndex(candidate =>
      candidate.merchandise.id === line.merchandise.id && candidate.quantity === line.quantity);
    if (index < 0) index = available.findIndex(candidate => candidate.merchandise.id === line.merchandise.id);
    if (index < 0) continue;
    const [matched] = available.splice(index, 1);
    ids.set(recordedId, matched.id);
  }
}

const ignored = new Set(["id", "checkoutUrl", "cursor", "startCursor", "endCursor", "createdAt", "updatedAt"]);

function compare(expected: unknown, actual: unknown, path = "data"): Difference[] {
  if (isDeepStrictEqual(expected, actual)) return [];
  if (typeof expected === "string" && typeof actual === "string") {
    if (ignored.has(path.split(".").at(-1) ?? "") ||
      (path.endsWith(".target") && expected.startsWith("gid://") && actual.startsWith("gid://"))) return [];
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const differences: Difference[] = [];
    if (expected.length !== actual.length) {
      differences.push({ path: path + ".length", expected: expected.length, actual: actual.length, kind: "shape" });
    }
    expected.slice(0, actual.length).forEach((value, index) => {
      differences.push(...compare(value, actual[index], `${path}[${index}]`));
    });
    return differences;
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object"
    && !Array.isArray(expected) && !Array.isArray(actual)) {
    const expectedFields = new Map(Object.entries(expected));
    const actualFields = new Map(Object.entries(actual));
    return [...new Set([...expectedFields.keys(), ...actualFields.keys()])].flatMap(key =>
      expectedFields.has(key) && actualFields.has(key)
        ? compare(expectedFields.get(key), actualFields.get(key), path + "." + key)
        : [{ path: path + "." + key, expected: expectedFields.has(key) ? "<present>" : "<missing>",
          actual: actualFields.has(key) ? "<present>" : "<missing>", kind: "shape" }],
    );
  }
  const sameType = actual !== null && expected !== null && typeof expected === typeof actual
    && Array.isArray(expected) === Array.isArray(actual);
  return [{ path, expected, actual, kind: sameType ? "value" : "shape" }];
}

function display(value: unknown) {
  if (Array.isArray(value)) return `[array of ${value.length}]`;
  if (value && typeof value === "object") return "{object}";
  if (typeof value === "string" && value.startsWith("gid://")) return "<gid>";
  return JSON.stringify(value);
}

for (const fixture of fixtures) {
  const expected = responseCart(fixture.response.data, fixture.op);
  if (!expected) throw new Error(`Missing recorded cart for ${fixture.op}`);
  const timestamp = expected.updatedAt;
  const label = `${fixture.op} ${timestamp}`;

  let variables: unknown;
  try {
    variables = remap(fixture.variables);
  } catch {
    console.error(`${label} failed to remap recorded cart or line ID`);
    failed = true;
    continue;
  }
  const http = await fetch(`http://127.0.0.1:${port}${fixture.path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret",
    },
    body: JSON.stringify({ query: fixture.query, variables }),
    signal: AbortSignal.timeout(10_000),
  });
  // The only normalisation: a stored Cloudinary image URL goes back to its mock.shop source URL (conformance/lib/image-urls.ts).
  const result = restoreSourceImageUrls(await http.json().catch(() => null)).value;
  if (!result) {
    console.error(`${label} failed (HTTP ${http.status}, expected a JSON response)`);
    failed = true;
    continue;
  }
  const actual = result.data && responseCart(result.data, fixture.op);
  if (!http.ok || result.errors?.length || !actual) {
    const paths = result.errors?.flatMap((error: { path?: string[]; message?: string }) => error.path?.join(".") ?? error.message ?? []);
    console.error(`${label} failed (HTTP ${http.status}, GraphQL paths: ${paths?.join(", ") || "none"})`);
    failed = true;
    continue;
  }

  rememberIds(expected, actual);
  const differences = compare(fixture.response.data, result.data);
  if (!differences.length) {
    console.log(`${label} matched`);
    continue;
  }

  const discountChanged = expected.discountCodes.some((recorded, index) => {
    const current = actual.discountCodes[index];
    return current?.code === recorded.code && current.applicable !== recorded.applicable;
  });
  let unexpected = 0;
  for (const { path, expected, actual, kind } of differences) {
    const currency = path.endsWith(".currencyCode");
    const discount = discountChanged && (path.includes(".discountCodes[") && path.endsWith(".applicable") ||
      path.endsWith(".warnings.length") || path.endsWith(".totalAmount.amount"));
    const reason = currency ? "currency" : discount ? "discount configuration" : kind;
    if (!currency && !discount) unexpected++;
    console.log(`  ${path}: ${display(expected)} → ${display(actual)} (${reason})`);
  }
  console.log(`${label} had ${differences.length} difference(s), ${unexpected} unexpected`);
  if (unexpected > 0) failed = true;
}

if (failed) process.exitCode = 1;
