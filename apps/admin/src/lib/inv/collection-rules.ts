// The condition builder behind a smart collection, as a pure model: editable rows <-> the engine's rule set, the relations each column takes and
// the kind of value each relation asks for. The tables mirror COLUMNS in the engine (src/catalog/smart-collections.ts); the engine stays the judge,
// this module only stops a merchant from sending what it would refuse.

export type RuleColumn =
  | "TITLE"
  | "TYPE"
  | "VENDOR"
  | "TAG"
  | "VARIANT_PRICE"
  | "VARIANT_COMPARE_AT_PRICE"
  | "VARIANT_WEIGHT"
  | "VARIANT_INVENTORY"
  | "VARIANT_TITLE"
  | "IS_PRICE_REDUCED"
  | "PRODUCT_TAXONOMY_NODE_ID";

export type Relation =
  | "EQUALS"
  | "NOT_EQUALS"
  | "STARTS_WITH"
  | "ENDS_WITH"
  | "CONTAINS"
  | "NOT_CONTAINS"
  | "GREATER_THAN"
  | "LESS_THAN"
  | "IS_SET"
  | "IS_NOT_SET";

/** What the value box holds: free text, a number, a yes or no, or nothing (is empty / is not empty). */
export type ValueKind = "text" | "number" | "boolean" | "none";

type ColumnSpec = { label: string; relations: readonly Relation[]; numeric: "none" | "unsigned" | "signed"; boolean?: true; offered: boolean };

const TEXT: readonly Relation[] = ["EQUALS", "NOT_EQUALS", "STARTS_WITH", "ENDS_WITH", "CONTAINS", "NOT_CONTAINS"];
const NUMBER: readonly Relation[] = ["EQUALS", "NOT_EQUALS", "GREATER_THAN", "LESS_THAN"];
const SET: readonly Relation[] = ["IS_SET", "IS_NOT_SET"];

export const COLUMNS: Record<RuleColumn, ColumnSpec> = {
  TITLE: { label: "Product title", relations: TEXT, numeric: "none", offered: true },
  TYPE: { label: "Product type", relations: [...TEXT, ...SET], numeric: "none", offered: true },
  VENDOR: { label: "Product vendor", relations: [...TEXT, ...SET], numeric: "none", offered: true },
  TAG: { label: "Product tag", relations: TEXT, numeric: "none", offered: true },
  VARIANT_PRICE: { label: "Price", relations: NUMBER, numeric: "unsigned", offered: true },
  VARIANT_COMPARE_AT_PRICE: { label: "Compare-at price", relations: [...NUMBER, ...SET], numeric: "unsigned", offered: true },
  VARIANT_WEIGHT: { label: "Weight", relations: [...NUMBER, ...SET], numeric: "unsigned", offered: true },
  VARIANT_INVENTORY: { label: "Inventory stock", relations: NUMBER, numeric: "signed", offered: true },
  VARIANT_TITLE: { label: "Variant's title", relations: TEXT, numeric: "none", offered: true },
  IS_PRICE_REDUCED: { label: "Price reduced", relations: ["EQUALS"], numeric: "none", boolean: true, offered: true },
  // A category is picked from the taxonomy tree, which this screen does not offer yet. A rule that already uses it is kept and shown, not editable.
  PRODUCT_TAXONOMY_NODE_ID: { label: "Product category", relations: ["EQUALS", "NOT_EQUALS"], numeric: "none", offered: false },
};

const RELATION_LABELS: Record<Relation, string> = {
  EQUALS: "is equal to",
  NOT_EQUALS: "is not equal to",
  STARTS_WITH: "starts with",
  ENDS_WITH: "ends with",
  CONTAINS: "contains",
  NOT_CONTAINS: "does not contain",
  GREATER_THAN: "is greater than",
  LESS_THAN: "is less than",
  IS_SET: "is not empty",
  IS_NOT_SET: "is empty",
};

/** The builder lists tag, title, type and vendor before the variant columns. */
export const COLUMN_ORDER: RuleColumn[] = [
  "TAG",
  "TITLE",
  "TYPE",
  "VENDOR",
  "VARIANT_PRICE",
  "VARIANT_COMPARE_AT_PRICE",
  "VARIANT_WEIGHT",
  "VARIANT_INVENTORY",
  "VARIANT_TITLE",
  "IS_PRICE_REDUCED",
];

export const MAX_ROWS = 60;

export type ConditionRow = { id: string; column: RuleColumn; relation: Relation; value: string };
export type RuleSet = { appliedDisjunctively: boolean; rules: { column: string; relation: string; condition: string }[] };

export function columnLabel(column: RuleColumn): string {
  return COLUMNS[column].label;
}

export function relationLabel(relation: Relation, column?: RuleColumn): string {
  if (column && COLUMNS[column].boolean) return "is";
  return RELATION_LABELS[relation];
}

export function relationsFor(column: RuleColumn): readonly Relation[] {
  return COLUMNS[column].relations;
}

export function valueKind(column: RuleColumn, relation: Relation): ValueKind {
  if (relation === "IS_SET" || relation === "IS_NOT_SET") return "none";
  const spec = COLUMNS[column];
  if (spec.boolean) return "boolean";
  return spec.numeric === "none" ? "text" : "number";
}

export function isColumn(value: unknown): value is RuleColumn {
  return typeof value === "string" && Object.hasOwn(COLUMNS, value);
}

export function isRelation(value: unknown): value is Relation {
  return typeof value === "string" && Object.hasOwn(RELATION_LABELS, value);
}

let counter = 0;
const nextId = () => `row-${++counter}`;

/** A fresh row: the first column the builder offers, with its first relation and an empty value (a yes or no starts as yes). */
export function newRow(column: RuleColumn = "TAG"): ConditionRow {
  const relation = relationsFor(column)[0] ?? "EQUALS";
  return { id: nextId(), column, relation, value: defaultValue(column, relation) };
}

function defaultValue(column: RuleColumn, relation: Relation): string {
  return valueKind(column, relation) === "boolean" ? "true" : "";
}

/** The merchant picked another column. The relation stays when the new column takes it, else it falls back to the first one; the value clears when its kind changes. */
export function changeColumn(row: ConditionRow, column: RuleColumn): ConditionRow {
  const relations = relationsFor(column);
  const relation = relations.includes(row.relation) ? row.relation : (relations[0] ?? "EQUALS");
  const sameKind = valueKind(column, relation) === valueKind(row.column, row.relation);
  const value = sameKind && valueKind(column, relation) !== "boolean" ? row.value : defaultValue(column, relation);
  return { ...row, column, relation, value };
}

/** The merchant picked another relation. The value clears when the new relation takes none. */
export function changeRelation(row: ConditionRow, relation: Relation): ConditionRow {
  return { ...row, relation, value: valueKind(row.column, relation) === "none" ? "" : row.value || defaultValue(row.column, relation) };
}

/** What is wrong with one row, in words a merchant can act on, or null. */
export function rowProblem(row: ConditionRow): string | null {
  const kind = valueKind(row.column, row.relation);
  const value = row.value.trim();
  if (kind === "none") return null;
  if (kind === "boolean") return value === "true" || value === "false" ? null : "Choose yes or no.";
  if (!value) return "Enter a value.";
  if (kind === "text") return value.length > 255 ? "Use 255 characters or fewer." : null;
  const signed = COLUMNS[row.column].numeric === "signed";
  if (!new RegExp(`^${signed ? "-?" : ""}\\d+(\\.\\d+)?$`).test(value) || value.length > 15) {
    return signed ? "Enter a number." : "Enter a number of 0 or more.";
  }
  return null;
}

export type BuildResult = { ok: true; ruleSet: RuleSet } | { ok: false; problems: Record<string, string>; message: string };

/** Rows to the engine's rule set. Fails (with a problem per row) when there is no row or a row is incomplete. */
export function rowsToRuleSet(rows: readonly ConditionRow[], matchAll: boolean): BuildResult {
  if (rows.length === 0) return { ok: false, problems: {}, message: "Add at least one condition." };
  if (rows.length > MAX_ROWS) return { ok: false, problems: {}, message: `Use ${MAX_ROWS} conditions or fewer.` };
  const problems: Record<string, string> = {};
  for (const row of rows) {
    const problem = rowProblem(row);
    if (problem) problems[row.id] = problem;
  }
  if (Object.keys(problems).length > 0) return { ok: false, problems, message: "Finish the highlighted conditions." };
  return {
    ok: true,
    ruleSet: {
      appliedDisjunctively: !matchAll,
      rules: rows.map((r) => ({
        column: r.column,
        relation: r.relation,
        condition: valueKind(r.column, r.relation) === "none" ? "" : r.value.trim(),
      })),
    },
  };
}

/** The engine's rule set back to rows. A rule this screen does not know is dropped, so a caller can compare lengths to tell. */
export function ruleSetToRows(ruleSet: RuleSet | null | undefined): { rows: ConditionRow[]; matchAll: boolean; unknownRules: number } {
  if (!ruleSet) return { rows: [], matchAll: true, unknownRules: 0 };
  let unknown = 0;
  const rows: ConditionRow[] = [];
  for (const rule of ruleSet.rules) {
    if (!isColumn(rule.column) || !isRelation(rule.relation)) {
      unknown += 1;
      continue;
    }
    rows.push({ id: nextId(), column: rule.column, relation: rule.relation, value: rule.condition ?? "" });
  }
  return { rows, matchAll: !ruleSet.appliedDisjunctively, unknownRules: unknown };
}

/** True when two row lists would save the same rule set (ids and surrounding spaces do not count). */
export function sameRules(a: readonly ConditionRow[], aAll: boolean, b: readonly ConditionRow[], bAll: boolean): boolean {
  if (a.length !== b.length) return false;
  if (a.length > 1 && aAll !== bAll) return false;
  return a.every((r, i) => {
    const o = b[i];
    return !!o && r.column === o.column && r.relation === o.relation && r.value.trim() === o.value.trim();
  });
}

/** "is equal to" style sentence for a read-only summary, e.g. `Product vendor is equal to Acme`. */
export function describeRow(row: ConditionRow): string {
  const kind = valueKind(row.column, row.relation);
  const value = kind === "none" ? "" : kind === "boolean" ? (row.value === "true" ? " yes" : " no") : ` ${row.value}`;
  return `${columnLabel(row.column)} ${relationLabel(row.relation, row.column)}${value}`;
}
