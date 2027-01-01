// Generates docs/compatibility-matrix.md from the committed SDL contracts and the real resolver wiring.
// Usage: node scripts/generate-compatibility-matrix.ts [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Kind, parse } from "graphql";
import type { DefinitionNode, GraphQLSchema, ObjectTypeDefinitionNode } from "graphql";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOC_PATH = "docs/compatibility-matrix.md";
const GENERATOR = "scripts/generate-compatibility-matrix.ts";

export const CATEGORIES = ["implemented", "conditionally_supported", "explicitly_refused", "schema_only"] as const;
export type Category = (typeof CATEGORIES)[number];
export type SurfaceName = "Storefront" | "Admin GraphQL" | "Customer Account";
export type RootField = { surface: SurfaceName; kind: "Query" | "Mutation"; name: string; category: Category; detail: string };
export type Matrix = {
  markdown: string;
  fields: RootField[];
  sdlCounts: Record<SurfaceName, number>;
  counts: Record<SurfaceName, Record<Category, number>>;
};

type Check = { file: string; includes: string };
type Fence = { id: string; surface: SurfaceName; roots: string[]; source: string; checks: Check[]; note: string };
type Resolvers = Record<string, Record<string, unknown>>;

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

const SURFACES: { name: SurfaceName; sdl: string }[] = [
  { name: "Storefront", sdl: "src/storefront.schema.graphql" },
  { name: "Admin GraphQL", sdl: "src/admin-graphql/schema.graphql" },
  { name: "Customer Account", sdl: "src/customer/customer-account.schema.graphql" },
];

function sdlRootFields(sdl: string): { query: string[]; mutation: string[] } {
  const defs: readonly DefinitionNode[] = parse(read(sdl), { noLocation: true }).definitions;
  const schemaDef = defs.find((d) => d.kind === Kind.SCHEMA_DEFINITION);
  const rootName = (op: "query" | "mutation", fallback: string) => {
    const found = schemaDef && "operationTypes" in schemaDef ? schemaDef.operationTypes?.find((o) => o.operation === op) : undefined;
    return found?.type.name.value ?? fallback;
  };
  const fieldsOf = (name: string) => defs
    .filter((d): d is ObjectTypeDefinitionNode => (d.kind === Kind.OBJECT_TYPE_DEFINITION || d.kind === Kind.OBJECT_TYPE_EXTENSION) && d.name.value === name)
    .flatMap((d) => (d.fields ?? []).map((f) => f.name.value));
  return { query: fieldsOf(rootName("query", "Query")), mutation: fieldsOf(rootName("mutation", "Mutation")) };
}

const FENCES: Fence[] = [
  {
    id: "cart-completion", surface: "Storefront", source: "src/cart/completion.ts",
    roots: ["cartPrepareForCompletion", "cartSubmitForCompletion", "cartCompletionAttempt"],
    note: "Orders are placed only through the zero-due path. A priced cart, or one with shipping or tax, is redirected to checkout.",
    checks: [
      { file: "src/cart/completion.ts", includes: "PAYMENTS_METHOD_REQUIRED" },
      { file: "src/cart/completion.ts", includes: "REDIRECT_TO_CHECKOUT_REQUIRED" },
      { file: "src/cart/completion.ts", includes: "placeFreeOrderInTx" },
      { file: "src/checkout/start.ts", includes: "Continue in checkout." },
    ],
  },
  {
    id: "item-refund-fence", surface: "Admin GraphQL", source: "src/orders/refund.ts",
    roots: ["refundCreate"],
    note: "A refund by item or one that pays a return is refused on edited or exchanged orders, and on orders with more than one Stripe sale. A refund by amount stays available.",
    checks: [{ file: "src/orders/refund.ts", includes: 'fenceRefusal(db, order, "refund_items")' }],
  },
  {
    id: "return-fence", surface: "Admin GraphQL", source: "src/returns/store.ts",
    roots: ["returnCreate", "returnRequest", "returnApproveRequest"],
    note: "Returns are refused on edited or exchanged orders and on orders with more than one Stripe sale. Exchange lines are refused everywhere.",
    checks: [
      { file: "src/returns/store.ts", includes: 'plan.exchangeLineItems?.length ? "exchange" : "return"' },
      { file: "src/returns/store.ts", includes: 'fenceRefusal(tx, order, "exchange")' },
    ],
  },
  {
    id: "return-remove-fence", surface: "Admin GraphQL", source: "src/returns/remove.ts",
    roots: ["removeFromReturn"],
    note: "Item-level return changes follow the return fence.",
    checks: [{ file: "src/returns/remove.ts", includes: 'fenceRefusal(tx, order, "return")' }],
  },
  {
    id: "returnable-fence", surface: "Admin GraphQL", source: "src/admin-graphql/returns.ts",
    roots: ["returnableFulfillments", "returnableFulfillment"],
    note: "A fenced order reports no returnable fulfillments.",
    checks: [{ file: "src/admin-graphql/returns.ts", includes: 'if (await fenceRefusal(ctx.db, order, "return")) return [];' }],
  },
  {
    id: "return-process", surface: "Admin GraphQL", source: "src/admin-graphql/return-process.ts",
    roots: ["returnProcess"],
    note: "Exchange lines, duty refunds, shipping refunds and tip refunds are refused with FEATURE_NOT_ENABLED. Over-refunding and refund methods are refused. A financial transfer needs a non-base governance mode.",
    checks: [
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.exchangeLineItems")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.refundDuties")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.refundShipping")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.tipLineId")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'ctx.runtime.gov.mode === "base"' },
      { file: "src/returns/process.ts", includes: 'fenceRefusal(tx, order, "refund_items")' },
    ],
  },
  {
    id: "order-edit-fence", surface: "Admin GraphQL", source: "src/orders/edit-session.ts",
    roots: ["orderEditBegin", "orderEditCommit"],
    note: "No edit while an item refund or a return is open on the order. Checked at begin and again at commit.",
    checks: [{ file: "src/orders/edit-session.ts", includes: 'fenceRefusal(tx, order, "edit")' }],
  },
  {
    id: "customer-return-fence", surface: "Customer Account", source: "src/returns/store.ts",
    roots: ["orderRequestReturn", "returnCalculate"],
    note: "Customer return requests and previews go through the same return and exchange fence.",
    checks: [
      { file: "src/customer/account.ts", includes: "calculateReturn(tx, order, plan" },
      { file: "src/returns/store.ts", includes: 'plan.exchangeLineItems?.length ? "exchange" : "return"' },
    ],
  },
];

type Limit = { name: string; behavior: string; roots: string; source: string; checks: Check[] };

async function operationalLimits(): Promise<Limit[]> {
  const { FENCE_MESSAGES, fenceRule } = await import("../src/orders/fence.ts");
  const facts = { edited: false, exchanged: false, stripeSales: 1, liveItemRefund: false, liveReturn: false };
  const expect = (label: string, actual: string | null, wanted: string | null) => {
    if (actual !== wanted) throw new Error(`Fence behavior changed for ${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
  };
  expect("exchange", fenceRule("exchange", facts), FENCE_MESSAGES.exchangeFenced);
  expect("edited refund_items", fenceRule("refund_items", { ...facts, edited: true }), FENCE_MESSAGES.unitsFenced);
  expect("edited return", fenceRule("return", { ...facts, edited: true }), FENCE_MESSAGES.unitsFenced);
  expect("exchanged refund_items", fenceRule("refund_items", { ...facts, exchanged: true }), FENCE_MESSAGES.unitsFenced);
  expect("two sales refund_items", fenceRule("refund_items", { ...facts, stripeSales: 2 }), FENCE_MESSAGES.unitsFenced);
  expect("two sales return", fenceRule("return", { ...facts, stripeSales: 2 }), FENCE_MESSAGES.unitsFenced);
  expect("one sale refund_items", fenceRule("refund_items", facts), null);
  expect("live return edit", fenceRule("edit", { ...facts, liveReturn: true }), FENCE_MESSAGES.editFenced);
  expect("live item refund edit", fenceRule("edit", { ...facts, liveItemRefund: true }), FENCE_MESSAGES.editFenced);
  const fenceChecks = [{ file: "src/orders/fence.ts", includes: "export function fenceRule" }];
  return [
    {
      name: "Exchanges refused",
      behavior: `Every exchange is refused with "${FENCE_MESSAGES.exchangeFenced}" (HTTP 409 in the engine, a user error in GraphQL).`,
      roots: "returnCreate, returnRequest, returnApproveRequest, orderRequestReturn, returnProcess (exchangeLineItems)",
      source: "src/orders/fence.ts, src/returns/store.ts, src/returns/exchange.ts",
      checks: [...fenceChecks, { file: "src/returns/exchange.ts", includes: 'fenceRefusal(db, d.order, "exchange")' }],
    },
    {
      name: "Item refunds and returns refused after an edit",
      behavior: `An order with a committed edit refuses a refund by item and a return with "${FENCE_MESSAGES.unitsFenced}" A refund by amount stays available.`,
      roots: "refundCreate, returnCreate, returnRequest, removeFromReturn, returnProcess, orderRequestReturn",
      source: "src/orders/fence.ts, src/orders/refund.ts, src/returns/store.ts, src/returns/process.ts, src/returns/remove.ts",
      checks: [...fenceChecks, { file: "src/orders/refund.ts", includes: 'fenceRefusal(db, order, "refund_items")' }],
    },
    {
      name: "Multi-payment return limit",
      behavior: "An order paid by more than one Stripe sale refuses a refund by item and a return, with the same message as an edited order. A refund by amount stays available.",
      roots: "refundCreate, returnCreate, returnRequest, returnProcess, orderRequestReturn",
      source: "src/orders/fence.ts",
      checks: [...fenceChecks, { file: "src/orders/fence.ts", includes: "f.stripeSales > 1" }],
    },
    {
      name: "Edits refused while an item refund or return is open",
      behavior: `"${FENCE_MESSAGES.editFenced}" A DDP order also refuses line and shipping edits.`,
      roots: "orderEditBegin, orderEditCommit",
      source: "src/orders/fence.ts, src/orders/edit-session.ts, src/orders/edit.ts",
      checks: [...fenceChecks, { file: "src/orders/edit.ts", includes: 'fenceRefusal(tx, order, "edit")' }],
    },
    {
      name: "returnProcess exchange and shipping-refund limits",
      behavior: "exchangeLineItems, refundDuties, refundShipping and tipLineId are refused with FEATURE_NOT_ENABLED. financialTransfer.issueRefund refuses allowOverRefunding and refundMethods, and the whole transfer when governance runs in base mode. App tokens need write_orders to refund.",
      roots: "returnProcess",
      source: "src/admin-graphql/return-process.ts",
      checks: [
        { file: "src/admin-graphql/return-process.ts", includes: "FEATURE_NOT_ENABLED" },
        { file: "src/admin-graphql/return-process.ts", includes: 'unsupported(refundPath + ".allowOverRefunding")' },
        { file: "src/admin-graphql/return-process.ts", includes: 'unsupported(refundPath + ".refundMethods")' },
        { file: "src/admin-graphql/return-process.ts", includes: '["write_orders"]' },
      ],
    },
    {
      name: "Paid Storefront cart completion goes through checkout",
      behavior: "cartSubmitForCompletion places an order only for a cart with nothing to pay (zero total, no shipping, no tax) and a confirmed payment version. Any other cart returns PAYMENTS_METHOD_REQUIRED or REDIRECT_TO_CHECKOUT_REQUIRED, and a failed submit returns the hosted checkout URL. Pay in Archway hosted checkout.",
      roots: "cartPrepareForCompletion, cartSubmitForCompletion, cartCompletionAttempt",
      source: "src/cart/completion.ts, src/checkout/start.ts",
      checks: [
        { file: "src/cart/completion.ts", includes: "Confirm payment for the current cart or continue in checkout." },
        { file: "src/cart/completion.ts", includes: "checkoutUrl: checkoutLink(base, token, key)" },
        { file: "src/checkout/start.ts", includes: 'throw new CheckoutRefused("payments_unavailable", "Continue in checkout.")' },
      ],
    },
    {
      name: "Customer passwords do not migrate",
      behavior: "Shopify password hashes are not imported. The importer report tells the merchant to invite customers to sign in with one-time codes. Storefront password sign-in roots are refused.",
      roots: "customerAccessTokenCreate, customerRecover, customerReset, customerActivate",
      source: "src/importer/run.ts, docs/shopify-import.md",
      checks: [
        { file: "src/importer/run.ts", includes: "Shopify passwords do not transfer." },
        { file: "docs/shopify-import.md", includes: "Passwords cannot transfer." },
      ],
    },
    {
      name: "Subscription payment token migration limits",
      behavior: "Card numbers are never copied. The import records Stripe customer and payment method ids from a vault mapping, never calls Stripe, and rejects a file containing a possible card number. Only active or paused contracts can be linked, and existing cards are never overwritten. Otherwise run subscriptions on Shopify until they end.",
      roots: "none (importer scripts/import-payment-tokens.ts)",
      source: "src/importer/payment-tokens.ts, src/importer/run.ts, docs/payment-token-import.md, docs/shopify-import.md",
      checks: [
        { file: "src/importer/payment-tokens.ts", includes: "Possible PAN" },
        { file: "src/importer/payment-tokens.ts", includes: "inactiveContract" },
        { file: "src/importer/run.ts", includes: "Never copy card numbers." },
        { file: "docs/payment-token-import.md", includes: "It never calls Stripe" },
        { file: "docs/payment-token-import.md", includes: "existing cards are never overwritten" },
        { file: "docs/shopify-import.md", includes: "run existing subscriptions on Shopify until they end" },
      ],
    },
  ];
}

function verify(checks: Check[]) {
  for (const { file, includes } of checks) {
    if (!read(file).includes(includes)) throw new Error(`Documented fence not found in ${file}: ${includes}`);
  }
}

async function unsupportedCode(schema: GraphQLSchema, kind: "Query" | "Mutation", name: string): Promise<boolean> {
  const root = kind === "Query" ? schema.getQueryType() : schema.getMutationType();
  const resolve = root?.getFields()[name]?.resolve;
  if (!resolve) return false;
  try {
    await resolve(undefined, {}, undefined, {} as never);
  } catch (error) {
    return (error as { extensions?: { code?: string } }).extensions?.code === "UNSUPPORTED_OPERATION";
  }
  return false;
}

type Loaded = { resolvers: { query: Set<string>; mutation: Set<string> }; refusal: (kind: "Query" | "Mutation", name: string) => Promise<boolean> | boolean };

async function loadSurface(name: SurfaceName): Promise<Loaded> {
  const keys = (map: Record<string, unknown> | undefined) => new Set(Object.keys(map ?? {}));
  if (name === "Storefront") {
    const { buildSchema, storefrontResolvers } = await import("../src/schema.ts");
    const map = storefrontResolvers() as Resolvers;
    const schema = await buildSchema();
    return {
      resolvers: { query: keys(map[schema.getQueryType()!.name]), mutation: keys(map[schema.getMutationType()!.name]) },
      refusal: (kind, field) => unsupportedCode(schema, kind, field),
    };
  }
  if (name === "Customer Account") {
    const { customerAccountResolvers, customerAccountSchema } = await import("../src/customer/graphql.ts");
    const map = customerAccountResolvers as Resolvers;
    const schema = await customerAccountSchema();
    return {
      resolvers: { query: keys(map[schema.getQueryType()!.name]), mutation: keys(map[schema.getMutationType()!.name]) },
      refusal: (kind, field) => unsupportedCode(schema, kind, field),
    };
  }
  const { adminQueryResolvers, adminMutationResolvers } = await import("../src/admin-graphql/schema.ts");
  return {
    resolvers: { query: keys(adminQueryResolvers), mutation: keys(adminMutationResolvers) },
    refusal: () => false,
  };
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const table = (head: string[], rows: string[][]) =>
  [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
const code = (text: string) => "`" + text + "`";

async function classify(): Promise<{ fields: RootField[]; sdlCounts: Record<SurfaceName, number> }> {
  const fields: RootField[] = [];
  const sdlCounts = {} as Record<SurfaceName, number>;
  for (const { name, sdl } of SURFACES) {
    const sdlFields = sdlRootFields(sdl);
    const loaded = await loadSurface(name);
    const fences = FENCES.filter((f) => f.surface === name);
    for (const fence of fences) verify(fence.checks);
    const fenceOf = (field: string) => fences.find((f) => f.roots.includes(field));
    sdlCounts[name] = sdlFields.query.length + sdlFields.mutation.length;
    for (const kind of ["Query", "Mutation"] as const) {
      const names = kind === "Query" ? sdlFields.query : sdlFields.mutation;
      const wired = kind === "Query" ? loaded.resolvers.query : loaded.resolvers.mutation;
      for (const field of [...names].sort()) {
        const isWired = wired.has(field);
        const refused = isWired ? false : await loaded.refusal(kind, field);
        const fence = fenceOf(field);
        let category: Category;
        let detail: string;
        if (isWired) {
          category = fence ? "conditionally_supported" : "implemented";
          detail = fence ? `${fence.note} (${fence.source})` : "resolver";
        } else if (refused) {
          if (fence) throw new Error(`${name} ${kind}.${field} is fenced in ${fence.id} but has no resolver`);
          category = "explicitly_refused";
          detail = "UNSUPPORTED_OPERATION (src/http/unsupported-roots.ts)";
        } else {
          if (fence) throw new Error(`${name} ${kind}.${field} is fenced in ${fence.id} but has no resolver`);
          category = "schema_only";
          detail = "no resolver and no refusal; the default field resolver answers null";
        }
        fields.push({ surface: name, kind, name: field, category, detail });
      }
    }
    for (const fence of fences) {
      for (const root of fence.roots) {
        if (!fields.some((f) => f.surface === name && f.name === root)) throw new Error(`Fence ${fence.id} names ${root}, which is not a root field of ${name}`);
      }
    }
  }
  return { fields, sdlCounts };
}

async function apiVersions() {
  const { API_VERSION, SUPPORTED_API_VERSIONS, unsupportedVersion } = await import("../src/http/api-version.ts");
  const rows = [...SUPPORTED_API_VERSIONS].sort().map((version) => {
    const headers: Record<string, string> = {};
    const context = { req: { param: () => version }, header: (k: string, v: string) => void (headers[k] = v), json: () => new Response(null, { status: 404 }) };
    const refused = unsupportedVersion(context as never);
    if (refused || headers["X-Shopify-API-Version"] !== API_VERSION) {
      throw new Error(`API version ${version} does not alias to ${API_VERSION}`);
    }
    return [code(version), code(API_VERSION), code(`X-Shopify-API-Version: ${headers["X-Shopify-API-Version"]}`)];
  });
  const other = { req: { param: () => "2025-01" }, header: () => undefined, json: (_: unknown, status: number) => new Response(null, { status }) };
  const refused = unsupportedVersion(other as never) as Response | undefined;
  if (refused?.status !== 404) throw new Error("An unlisted API version must be refused with 404");
  return { rows, canonical: API_VERSION };
}

async function webhookTopics() {
  const { parityTable, COMPLIANCE_TOPICS } = await import("../src/events/shopify/topics.ts");
  const { ARCHWAY_V1_TOPICS } = await import("../src/events/archway-v1.ts");
  const parity = parityTable();
  const emitted = parity.filter((p) => p.support === "emitted").length;
  const rows = parity.map((p) => [code(p.enum), code(p.topic), p.support, p.support === "emitted" ? `via ${code(p.via!)}` : p.reason ?? ""]);
  return { rows, total: parity.length, emitted, compliance: [...COMPLIANCE_TOPICS], archwayV1: [...ARCHWAY_V1_TOPICS] };
}

export async function buildCompatibilityMatrix(): Promise<Matrix> {
  const { fields, sdlCounts } = await classify();
  const counts = {} as Record<SurfaceName, Record<Category, number>>;
  for (const { name } of SURFACES) {
    counts[name] = { implemented: 0, conditionally_supported: 0, explicitly_refused: 0, schema_only: 0 };
    for (const f of fields) if (f.surface === name) counts[name][f.category]++;
  }
  const limits = await operationalLimits();
  for (const limit of limits) verify(limit.checks);
  const versions = await apiVersions();
  const topics = await webhookTopics();

  const total = (pick: (c: Record<Category, number>) => number) => SURFACES.reduce((sum, s) => sum + pick(counts[s.name]), 0);
  const summary = table(
    ["Surface", ...CATEGORIES.map(code), "total"],
    [
      ...SURFACES.map((s) => [s.name, ...CATEGORIES.map((c) => String(counts[s.name][c])), String(sdlCounts[s.name])]),
      ["**All surfaces**", ...CATEGORIES.map((c) => String(total((x) => x[c]))), String(SURFACES.reduce((n, s) => n + sdlCounts[s.name], 0))],
    ],
  );

  const sections: string[] = [
    "# Compatibility matrix",
    `Generated by ${code(GENERATOR)}. Do not edit by hand: run ${code("node scripts/generate-compatibility-matrix.ts")} to rewrite it and ${code("node scripts/generate-compatibility-matrix.ts --check")} to verify it is current.`,
    "Each Query and Mutation root field of the committed SDL contracts is classified from the running engine: the executable schema is built and its resolver wiring is read, not scraped from source text.",
    table(["Category", "Meaning"], [
      [code("implemented"), "Wired to a resolver with no documented runtime fence."],
      [code("conditionally_supported"), "Wired to a resolver that is bounded by a documented runtime fence (see Workflow & Operational Parity Limits)."],
      [code("explicitly_refused"), `In the SDL for compatibility. Every call answers ${code("UNSUPPORTED_OPERATION")} from ${code("rejectUnsupportedRoots")}.`],
      [code("schema_only"), "In the SDL with neither a resolver nor a refusal. The default field resolver answers null, or an error for a non-null field."],
    ]),
    "## Summary",
    summary,
  ];
  const schemaOnly = fields.filter((f) => f.category === "schema_only");
  if (schemaOnly.length) {
    const admin = schemaOnly.filter((f) => f.surface === "Admin GraphQL").length;
    sections.push(`${schemaOnly.length} root fields are ${code("schema_only")}${admin === schemaOnly.length ? `, all on Admin GraphQL, whose executable schema does not call ${code("rejectUnsupportedRoots")} (${code("src/admin-graphql/schema.ts")})` : ""}. They are listed in the per-surface tables below and are not hidden.`);
  }
  sections.push(
    "## API version aliasing",
    `Every supported version is served with ${code(versions.canonical)} behavior. Storefront, Admin GraphQL, Admin REST and Customer Account routes share the check in ${code("src/http/api-version.ts")}. Any other version is refused with HTTP 404 and ${code("UNSUPPORTED_API_VERSION")}.`,
    table(["Requested version", "Canonical version served", "Response header"], versions.rows),
    "## Workflow & Operational Parity Limits",
    table(["Limit", "Runtime behavior", "Root fields affected", "Source"],
      limits.map((l) => [l.name, l.behavior, l.roots, l.source.split(", ").map(code).join(", ")])),
  );
  for (const { name } of SURFACES) {
    const own = fields.filter((f) => f.surface === name);
    sections.push(
      `## ${name} root fields`,
      `${own.length} root fields: ${CATEGORIES.map((c) => `${counts[name][c]} ${code(c)}`).join(", ")}.`,
      table(["Field", "Root", "Category", "Detail"], own.map((f) => [code(f.name), f.kind, code(f.category), f.detail])),
    );
  }
  sections.push(
    "## Webhook topics",
    `The canonical registry is ${code("SHOPIFY_ENUM")} in ${code("src/events/shopify/topics.ts")}, classified by ${code("parityTable()")}: ${topics.total} topics, ${topics.emitted} emitted, ${topics.total - topics.emitted} unsupported.`,
    `Compliance topics handled separately: ${topics.compliance.map(code).join(", ")}. Topics available in the ${code("archway_v1")} payload format: ${topics.archwayV1.map(code).join(", ")}.`,
    table(["Enum value", "Topic", "Support", "Carried by or reason"], topics.rows),
  );
  return { markdown: sections.join("\n\n") + "\n", fields, sdlCounts, counts };
}

function firstDifference(expected: string, actual: string): string {
  const a = expected.split("\n");
  const b = actual.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `line ${i + 1}: committed ${JSON.stringify(a[i] ?? "<end of file>")} but generated ${JSON.stringify(b[i] ?? "<end of file>")}`;
  }
  return "no difference";
}

async function main() {
  const check = process.argv.includes("--check");
  const { markdown } = await buildCompatibilityMatrix();
  const path = join(ROOT, DOC_PATH);
  if (!check) {
    writeFileSync(path, markdown);
    console.log(`wrote ${DOC_PATH}`);
    return 0;
  }
  let committed = "";
  try {
    committed = readFileSync(path, "utf8");
  } catch {
    committed = "";
  }
  if (committed === markdown) {
    console.log(`${DOC_PATH} is current`);
    return 0;
  }
  console.error(`${DOC_PATH} is stale. Run: node scripts/generate-compatibility-matrix.ts\nFirst difference at ${firstDifference(committed, markdown)}`);
  return 1;
}

if (import.meta.main) {
  process.exit(await main().catch((error) => {
    console.error(error);
    return 2;
  }));
}
