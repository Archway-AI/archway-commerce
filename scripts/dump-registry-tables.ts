// Prints today's capability tables as stable JSON: what an app needs per action, default rules, person-only actions, action flags and measures,
// webhook topic needs and names, scope support, and the Admin GraphQL guard tables. The output is committed as src/capabilities/golden/tables.json,
// and src/capabilities/golden.test.ts fails when the live tables drift from it (CAPREG1-DESIGN.md section 7, unit 0).
//
// Usage (only in a unit that is allowed to change the tables):
//   node scripts/dump-registry-tables.ts > src/capabilities/golden/tables.json
//
// Format: keys sorted at every level, one line per entry. An action whose need does not depend on its params is one `actionNeeds` line;
// otherwise it has one line per param object, keyed `<action> <params label>`.
import { actionNeeds, SCOPES, topicAlso, topicNeeds } from "../src/apps/scopes.ts";
import { MUTATION_NEEDS, TAGGABLE, TYPE_NEEDS } from "../src/apps/guard.ts";
import { TOPICS } from "../src/events/catalogue.ts";
import { PERSON_ONLY } from "../src/events/manifest.ts";
import { shopifyTopicName } from "../src/events/shopify/topics.ts";
import { ACTIONS } from "../src/governance/actions.ts";
import type { ActionDef } from "../src/governance/actions.ts";
import { DEFAULT_RULES } from "../src/governance/policy.ts";

const RESOURCES = ["product", "order", "customer", "bogus"];
const NEEDS_PARAMS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["{}", {}],
  ["body.cancelSubscription=true", { body: { cancelSubscription: true } }],
  ...RESOURCES.map((r) => [`body.resource=${r}`, { body: { resource: r } }] as const),
  ...RESOURCES.map((r) => [`resource=${r}`, { resource: r }] as const),
];
const UNKNOWN_ACTION = "cm.product.nonexistent";

const MEASURE_KEYS = ["amountMinor", "balanceMinor", "owedMinor", "totalMinor", "maxPriceChangePercent"];
const MEASURE_PARAMS: Record<string, Record<string, unknown>> = {
  number: { ...Object.fromEntries(MEASURE_KEYS.map((k) => [k, 1250])), fromMinor: 1000, toMinor: 1250 },
  numericString: { ...Object.fromEntries(MEASURE_KEYS.map((k) => [k, "1250"])), fromMinor: "1000", toMinor: "1250" },
  null: { ...Object.fromEntries(MEASURE_KEYS.map((k) => [k, null])), fromMinor: null, toMinor: null },
  missing: {},
};

const FLAGS = ["movesMoney", "resumable", "oneTime", "showsOnce", "ownerOnly", "safe"] as const satisfies ReadonlyArray<keyof ActionDef>;

export function registryTables(): Record<string, unknown> {
  const actions = Object.entries(ACTIONS as Record<string, ActionDef>);
  const needs: Record<string, unknown> = {};
  for (const [name] of actions) {
    const answers = NEEDS_PARAMS.map(([label, params]) => [label, actionNeeds(name, params)] as const);
    const first = JSON.stringify(answers[0][1]);
    if (answers.every(([, need]) => JSON.stringify(need) === first)) needs[name] = answers[0][1];
    else for (const [label, need] of answers) needs[`${name} ${label}`] = need;
  }
  return {
    actionNeeds: needs,
    actionNeedsUnknownName: { [UNKNOWN_ACTION]: actionNeeds(UNKNOWN_ACTION) },
    actionFlags: Object.fromEntries(actions.map(([name, def]) => [name, Object.fromEntries(FLAGS.filter((f) => def[f] !== undefined).map((f) => [f, def[f]]))])),
    measure: Object.fromEntries(actions.filter(([, def]) => def.measure).map(([name, def]) => [name, Object.fromEntries(Object.entries(MEASURE_PARAMS).map(([label, params]) => [label, def.measure!(params)]))])),
    defaultRules: DEFAULT_RULES,
    personOnly: [...PERSON_ONLY].sort(),
    shopifyTopicName: Object.fromEntries(TOPICS.map((t) => [t, shopifyTopicName(t)])),
    topicNeeds: Object.fromEntries(TOPICS.map((t) => [t, topicNeeds(t)])),
    topicAlso: Object.fromEntries(TOPICS.map((t) => [t, topicAlso(t)])),
    scopeSupport: Object.fromEntries(SCOPES.map((s) => [s.handle, s.support])),
    typeNeeds: TYPE_NEEDS,
    mutationNeeds: MUTATION_NEEDS,
    taggable: TAGGABLE,
  };
}

/** One JSON value on one line, with object keys sorted. Non-finite numbers are written as strings so Infinity does not turn into null. */
export const compact = (value: unknown): string => JSON.stringify(value, (_key, v) => {
  if (typeof v === "number" && !Number.isFinite(v)) return String(v);
  if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  return v;
});

/** Sections sorted, then one line per entry of each section. */
export function format(tables: Record<string, unknown>): string {
  const sections = Object.keys(tables).sort().map((name) => {
    const section = tables[name];
    const lines = Array.isArray(section)
      ? section.map((v) => `    ${compact(v)}`)
      : Object.keys(section as object).sort().map((k) => `    ${JSON.stringify(k)}: ${compact((section as Record<string, unknown>)[k])}`);
    const [open, close] = Array.isArray(section) ? ["[", "]"] : ["{", "}"];
    return `  ${JSON.stringify(name)}: ${open}\n${lines.join(",\n")}\n  ${close}`;
  });
  return `{\n${sections.join(",\n")}\n}\n`;
}

if (import.meta.main) process.stdout.write(format(registryTables()));
