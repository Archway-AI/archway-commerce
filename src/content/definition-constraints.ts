import { and, eq, inArray } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import { categoryIdOf } from "../catalog/taxonomy.ts";
import type { Tx } from "../db/client.ts";
import { taxonomyCategories, type MetafieldOwnerType } from "../db/schema.ts";

type Path = (string | number)[];
type CategoryChange = { id: string; operation: "create" | "delete"; path: Path };
type Constraints = {
  field: "constraints" | "constraintsUpdates";
  key: "category" | null | undefined;
  changes: CategoryChange[];
};

const invalid = (path: Path, message: string) => userError(400, ["definition", ...path], message, "INVALID_CONSTRAINTS");

/** The catalog accepts bare IDs too. Constraint values must be taxonomy category GIDs. */
export function constraintCategoryId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = categoryIdOf(value);
  return id === value ? undefined : id;
}

function fields(value: unknown, path: Path, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(path, "Expected a constraint object.");
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw invalid([...path, key], "Unknown constraint field.");
  }
  return value as Record<string, unknown>;
}

export function definitionConstraints(body: Record<string, unknown>): Constraints | undefined {
  if (body.constraints == null && body.constraintsUpdates == null) return undefined;
  if (body.constraints != null && body.constraintsUpdates != null) {
    throw invalid(["constraintsUpdates"], "Supply either constraints or constraintsUpdates.");
  }
  const field = body.constraints == null ? "constraintsUpdates" : "constraints";
  const { key, values } = fields(body[field], [field], ["key", "values"]);
  if (field === "constraintsUpdates" && key === null) {
    if (values != null && !(Array.isArray(values) && values.length === 0)) {
      throw invalid([field, "values"], "Do not supply changes when clearing constraints.");
    }
    return { field, key, changes: [] };
  }
  if (key !== "category" && !(field === "constraintsUpdates" && key === undefined)) {
    throw invalid([field, "key"], "Use the category constraint key.");
  }
  if (!Array.isArray(values) || values.length < 1 || values.length > 250) {
    throw invalid([field, "values"], "Supply between 1 and 250 category values.");
  }
  const seen = new Set<string>();
  const changes = values.map((value, index): CategoryChange => {
    const path: Path = [field, "values", index];
    let operation: CategoryChange["operation"] = "create";
    if (field === "constraintsUpdates") {
      const change = fields(value, path, ["create", "delete"]);
      if ((change.create == null) === (change.delete == null)) throw invalid(path, "Specify exactly one category to create or delete.");
      operation = change.create == null ? "delete" : "create";
      value = change[operation];
      path.push(operation);
    }
    const id = constraintCategoryId(value);
    if (!id) throw invalid(path, "Expected a TaxonomyCategory GID.");
    if (seen.has(id)) throw invalid(path, "Supply each category only once.");
    seen.add(id);
    return { id, operation, path };
  });
  return { field, key, changes };
}

/** Called under the definition lock. An update edits the current set without touching stored product values. */
export async function definitionCategoryIds(
  tx: Tx, orgId: string, owner: MetafieldOwnerType, input?: Constraints, current?: readonly string[],
) {
  if (!input) return undefined;
  const { field, key, changes } = input;
  if (field !== (current ? "constraintsUpdates" : "constraints")) {
    throw invalid([field], current ? "Use constraintsUpdates to edit constraints." : "Use constraints to create a definition.");
  }
  if (owner !== "PRODUCT") throw invalid([field, "key"], "Only product definitions support category constraints.");
  if (key === null) return [];
  if (!current?.length && !key) throw invalid([field, "key"], "Set the constraint key when adding the first category.");

  const categories = await tx.select({ id: taxonomyCategories.id, archived: taxonomyCategories.isArchived }).from(taxonomyCategories)
    .where(and(eq(taxonomyCategories.orgId, orgId), inArray(taxonomyCategories.id, changes.map(c => c.id))))
    .for("share");
  const known = new Map(categories.map(c => [c.id, c]));
  const result = new Set(current);
  for (const { id, operation, path } of changes) {
    const category = known.get(id);
    if (!category) throw invalid(path, "Unknown taxonomy category.");
    if (operation === "create" && category.archived) throw invalid(path, "This category is archived.");
    if (operation === "delete") {
      if (!result.delete(id)) throw invalid(path, "This category is not constrained.");
    } else {
      if (result.has(id)) throw invalid(path, "This category is already constrained.");
      result.add(id);
    }
  }
  return [...result];
}
