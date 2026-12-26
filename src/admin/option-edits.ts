// Shopify option edits preserve existing option, value and variant identities. The
// admin's full options replacement rebuilds the definitions and may also change stock.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { adminGid, parseTypedGid } from "../admin-graphql/gids.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { productOptions, productOptionValues, products, variantOptionValues, variants } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { allocateLegacyIds, lockProduct, requireVersion } from "./catalog.ts";
import { queueProduct } from "./events.ts";
import { fieldPath, object, readers, userError, uuid, WriteError } from "./input.ts";

const { fields, text, int32, list, nullable, optional, oneOf } = readers;
type Named = { id: string; legacyId?: string; name: string };
type Option = Named & { values: Named[] };
type Path = (string | number)[];
type Ref = { name?: string | null; id?: string | null };
export type OptionOperation = "create" | "update" | "delete" | "reorder";

async function readState(db: Queryable, orgId: string, productId: string, lock: boolean) {
  const members = db.select({ id: variants.id, version: variants.version }).from(variants)
    .where(and(eq(variants.orgId, orgId), eq(variants.productId, productId))).orderBy(variants.position, variants.id);
  const rows = await (lock ? members.for("update") : members);
  const definitions = await db.select({ id: productOptions.id, name: productOptions.name, legacyId: productOptions.legacyId,
    valueId: productOptionValues.id, valueName: productOptionValues.name, valueLegacyId: productOptionValues.legacyId })
    .from(productOptions).leftJoin(productOptionValues, and(eq(productOptionValues.orgId, orgId), eq(productOptionValues.optionId, productOptions.id)))
    .where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, productId)))
    .orderBy(asc(productOptions.position), productOptions.id, asc(productOptionValues.position), productOptionValues.id);
  const groups = new Map<string, Option>();
  for (const entry of definitions) {
    let option = groups.get(entry.id);
    if (!option) {
      option = { id: entry.id, legacyId: String(entry.legacyId), name: entry.name, values: [] };
      groups.set(entry.id, option);
    }
    if (entry.valueId) option.values.push({ id: entry.valueId, legacyId: String(entry.valueLegacyId), name: entry.valueName! });
  }
  const options = [...groups.values()];
  const links = await db.select({ variantId: variants.id, optionId: variantOptionValues.optionId, valueId: variantOptionValues.optionValueId })
    .from(variants).innerJoin(variantOptionValues, and(eq(variantOptionValues.orgId, orgId), eq(variantOptionValues.variantId, variants.id)))
    .where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)))
    .orderBy(variants.id, variantOptionValues.optionId);
  const [combined] = await db.select({ id: products.id }).from(products).where(and(eq(products.orgId, orgId),
    sql`(${products.combinedListingParentId} = ${productId} or (${products.id} = ${productId} and ${products.combinedListingParentId} is not null))`)).limit(1);
  if (combined) throw userError(400, ["productId"], "Combined listings cannot be edited here.", "UNSUPPORTED_COMBINED_LISTING_PARENT_OPERATION");
  return { rows, options, links, snapshot: paramsDigest({ rows, options, links }) };
}

type State = Awaited<ReturnType<typeof readState>>;

function label(name: string | null | undefined, path: Path, value: boolean) {
  if (!name?.trim()) throw userError(400, path, "A name is required.", "INVALID_NAME");
  if (name.trim().length > 255) throw userError(400, path, "Names may be at most 255 characters.", value ? "OPTION_VALUE_NAME_TOO_LONG" : "OPTION_NAME_TOO_LONG");
  return name.trim();
}

function findId<T extends Named>(rows: T[], gid: string, type: string) {
  const key = parseTypedGid(gid, type);
  return key && rows.find(row => key.kind === "uuid" ? row.id === key.id : row.legacyId === String(key.legacyId));
}

function insertAt(options: Option[], option: Option, position: number | null | undefined, path: Path) {
  const index = position == null ? options.length : position - 1;
  if (index < 0 || index > options.length) throw userError(400, path, "Use a sequential option position starting at 1.", path[0] === "option" ? "INVALID_POSITION" : "POSITION_OUT_OF_BOUNDS");
  options.splice(index, 0, option);
}

const maybeText = optional(nullable(text));
const maybePosition = optional(nullable(int32));
function valueInput(value: unknown, path: string) {
  const { name } = fields(object(value, path), { name: maybeText }, { prefix: path });
  return { id: randomUUIDv7(), name: label(name, [...fieldPath(path), "name"], true) };
}

function createOptions(options: Option[], body: Params) {
  const { options: added } = fields(body, {
    variantStrategy: optional(nullable(oneOf("LEAVE_AS_IS"))),
    options: list((entry, at) => fields(object(entry, at), {
      name: maybeText, position: maybePosition, values: optional(nullable(list(valueInput))),
    }, { prefix: at })),
  });
  if (!added.length) throw userError(400, ["options"], "Supply at least one option.", "OPTION_NAME_MISSING");
  // Replace the synthetic single choice on a standalone variant.
  if (options.length === 1 && options[0].name === "Title" && options[0].values.length === 1 && options[0].values[0].name === "Default Title") {
    options.length = 0;
  }
  if (options.length + added.length > 3) throw userError(400, ["options"], "A product may have at most three options.", "OPTIONS_OVER_LIMIT");
  if (added.some(o => o.position != null) && added.some(o => o.position == null)) {
    throw userError(400, ["options"], "Supply positions for all new options or omit them all.", "OPTION_POSITION_MISSING");
  }
  const positions = new Set<number>();
  for (const { entry, index } of added.map((entry, index) => ({ entry, index })).sort((a, b) => (a.entry.position ?? 0) - (b.entry.position ?? 0))) {
    const name = label(entry.name, ["options", index, "name"], false);
    if (!entry.values?.length) throw userError(400, ["options", index, "values"], "Supply values for this option.", "OPTION_VALUES_MISSING");
    if (entry.position != null) {
      if (positions.has(entry.position)) throw userError(400, ["options", index, "position"], "Positions must be distinct.", "POSITION_OUT_OF_BOUNDS");
      positions.add(entry.position);
    }
    insertAt(options, { id: randomUUIDv7(), name, values: entry.values }, entry.position, ["options", index, "position"]);
  }
}

function updateOption(options: Option[], body: Params, state: State) {
  const { option, optionValuesToAdd, optionValuesToDelete, optionValuesToUpdate } = fields(body, {
    option: (entry, at) => fields(object(entry, at), { id: text, name: maybeText, position: maybePosition }, { prefix: at }),
    variantStrategy: optional(nullable(oneOf("LEAVE_AS_IS"))),
    optionValuesToAdd: optional(nullable(list(valueInput))),
    optionValuesToUpdate: optional(nullable(list((entry, at) => fields(object(entry, at), { id: text, name: text }, { prefix: at })))),
    optionValuesToDelete: optional(nullable(list(text))),
  });
  const row = findId(options, option.id, "ProductOption");
  if (!row) throw userError(400, ["option", "id"], "Option not found on this product.", "OPTION_DOES_NOT_EXIST");
  if (option.name != null) row.name = label(option.name, ["option", "name"], false);
  if (option.position != null) {
    options.splice(options.indexOf(row), 1);
    insertAt(options, row, option.position, ["option", "position"]);
  }
  const touched = new Set<string>();
  const claim = (id: string, path: Path) => {
    const value = findId(row.values, id, "ProductOptionValue");
    if (!value) throw userError(400, path, "Value not found on this option.", "OPTION_VALUE_DOES_NOT_EXIST");
    if (touched.has(value.id)) throw userError(400, path, "Supply only one change per value.", "OPTION_VALUE_CONFLICTING_OPERATION");
    touched.add(value.id);
    return value;
  };
  for (const [i, change] of (optionValuesToUpdate ?? []).entries()) {
    const value = claim(change.id, ["optionValuesToUpdate", i, "id"]);
    value.name = label(change.name, ["optionValuesToUpdate", i, "name"], true);
  }
  for (const [i, id] of (optionValuesToDelete ?? []).entries()) {
    const path = ["optionValuesToDelete", i];
    const value = claim(id, path);
    if (state.links.some(link => link.valueId === value.id)) throw userError(400, path, "The value is in use by a variant.", "OPTION_VALUE_HAS_VARIANTS");
    row.values.splice(row.values.indexOf(value), 1);
  }
  row.values.push(...(optionValuesToAdd ?? []));
  if (!row.values.length) throw userError(400, ["optionValuesToDelete"], "Keep at least one value.", "CANNOT_DELETE_ALL_OPTION_VALUES_IN_OPTION");
}

function ordered<T extends Named>(rows: T[], refs: Ref[], path: Path, type: "ProductOption" | "ProductOptionValue") {
  const option = type === "ProductOption";
  const seen = new Set<string>();
  const result = refs.map((ref, i) => {
    if (ref.id == null && ref.name == null) throw userError(400, [...path, i], "Enter an id or name.", "NO_KEY_ON_REORDER");
    if ((ref.id != null && ref.name != null) || (ref.id == null) !== (refs[0].id == null)) {
      throw userError(400, [...path, i], "Supply either ids or names throughout the list.", "MIXING_ID_AND_NAME_KEYS_IS_NOT_ALLOWED");
    }
    const row = ref.id == null ? rows.find(candidate => candidate.name === ref.name) : findId(rows, ref.id, type);
    if (!row) {
      const code = option ? (ref.id != null ? "OPTION_ID_DOES_NOT_EXIST" : "OPTION_NAME_DOES_NOT_EXIST")
        : (ref.id != null ? "OPTION_VALUE_ID_DOES_NOT_EXIST" : "OPTION_VALUE_DOES_NOT_EXIST");
      throw userError(400, [...path, i], "Reference does not belong to this list.", code);
    }
    if (seen.has(row.id)) throw userError(400, [...path, i], "Duplicate entry.", option ? "DUPLICATED_OPTION_NAME" : "DUPLICATED_OPTION_VALUE");
    seen.add(row.id);
    return row;
  });
  if (result.length !== rows.length) throw userError(400, path, "Include every entry when reordering.", option ? "MISSING_OPTION_NAME" : "MISSING_OPTION_VALUE");
  return result;
}

function reorder(options: Option[], body: Params) {
  const ref = { id: maybeText, name: maybeText };
  const { options: input } = fields(body, {
    options: list((entry, path) => fields(object(entry, path), {
      ...ref, values: optional(nullable(list((item, at) => fields(object(item, at), ref, { prefix: at })))),
    }, { prefix: path })),
  });
  return ordered(options, input, ["options"], "ProductOption").map((option, i) => {
    const values = input[i].values;
    if (values != null) option.values = ordered(option.values, values, ["options", i, "values"], "ProductOptionValue");
    return option;
  });
}

function deleteOptions(options: Option[], body: Params) {
  const { options: ids, strategy } = fields(body, { options: list(text), strategy: optional(nullable(oneOf("DEFAULT", "NON_DESTRUCTIVE", "POSITION"))) });
  if (!ids.length) throw userError(400, ["options"], "Supply at least one option.", "OPTION_DOES_NOT_EXIST");
  const deleted = ids.map((id, i) => {
    const option = findId(options, id, "ProductOption");
    if (!option) throw userError(400, ["options", i], "Option not found on this product.", "OPTION_DOES_NOT_EXIST");
    if ((strategy ?? "DEFAULT") === "DEFAULT" && option.values.length > 1) {
      throw userError(400, ["options", i], "The default strategy requires a single value.", "CANNOT_DELETE_OPTION_WITH_MULTIPLE_VALUES");
    }
    options.splice(options.indexOf(option), 1);
    return adminGid("ProductOption", option.legacyId!);
  });
  if (!options.length) options.push({ id: randomUUIDv7(), name: "Title", values: [{ id: randomUUIDv7(), name: "Default Title" }] });
  return deleted;
}

function plan(state: State, input: Params) {
  const { operation, ...body } = input;
  let options = structuredClone(state.options);
  let deletedOptionsIds: string[] = [];
  if (operation === "create") createOptions(options, body);
  else if (operation === "update") updateOption(options, body, state);
  else if (operation === "delete") deletedOptionsIds = deleteOptions(options, body);
  else if (operation === "reorder") options = reorder(options, body);
  else throw new WriteError(400, "Unknown option operation.");
  if (!state.rows.length || !options.length) throw new WriteError(400, "Option edits require a product with variants.");

  const names = new Set<string>();
  const picks = new Map(state.links.map(link => [link.variantId + link.optionId, link.valueId]));
  const choices = options.map((option, i) => {
    const name = option.name.toLowerCase();
    if (names.has(name)) throw userError(400, ["options", i, "name"], "Option already exists.", "OPTION_ALREADY_EXISTS");
    names.add(name);
    if (option.values.length > 2048) throw userError(400, ["options", i, "values"], "Too many option values.", "OPTION_VALUES_OVER_LIMIT");
    if (new Set(option.values.map(value => value.name.toLowerCase())).size !== option.values.length) {
      throw userError(400, ["options", i, "values"], "Option values must be distinct.", "DUPLICATED_OPTION_VALUE");
    }
    return new Map(option.values.map((value, position) => [value.id, { ...value, position }]));
  });
  const combinations = new Set<string>();
  const members = state.rows.map(({ id }) => {
    const selected = options.map((option, i) => {
      const chosen = option.legacyId ? picks.get(id + option.id) : option.values[0].id;
      const value = chosen && choices[i].get(chosen);
      if (!value) throw new WriteError(409, "Variant selections do not match this product's options.");
      return value;
    });
    const order = selected.map(value => value.position);
    const key = order.join(",");
    if (combinations.has(key)) throw userError(400, ["options"], "This change would remove variants.", "CANNOT_USE_NON_DESTRUCTIVE_STRATEGY");
    combinations.add(key);
    return { id, order, title: selected.map(value => value.name).join(" / ") };
  });

  if (operation === "reorder" || (operation === "update" && options.some((option, i) => state.options[i]?.id !== option.id))) {
    members.sort((a, b) => {
      for (let i = 0; i < a.order.length; i++) {
        if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
      }
      return 0;
    });
  }
  return { options, members, deletedOptionsIds };
}

export async function optionEditSnapshot(db: Queryable, orgId: string, productId: string, body: Params) {
  const state = await readState(db, orgId, productId, false);
  plan(state, body); // Validate before proposing an edit for approval.
  return state.snapshot;
}

// Option and value IDs are stable, including during a rename. Delete only the
// removed definitions. Their foreign keys cascade to variant selections.
async function saveDefinitions(tx: Tx, orgId: string, productId: string, before: Option[], options: Option[]) {
  const removed = before.filter(old => !options.some(o => o.id === old.id));
  if (removed.length) await tx.delete(productOptions).where(and(eq(productOptions.orgId, orgId),
    eq(productOptions.productId, productId), inArray(productOptions.id, removed.map(o => o.id))));

  const fresh = options.filter(o => !o.legacyId);
  const values = options.flatMap(option => option.values.map((v, position) => ({ ...v, optionId: option.id, position })));
  const additions = values.filter(value => !value.legacyId);
  const count = fresh.length + additions.length;
  const ids = count ? await allocateLegacyIds(tx, orgId, count) : [];
  let next = 0;
  for (const [position, option] of options.entries()) {
    const old = before.find(o => o.id === option.id);
    if (!old) {
      await tx.insert(productOptions).values({ orgId, productId, id: option.id, name: option.name, position, legacyId: ids[next++] });
      continue;
    }
    if (old.name !== option.name || before.indexOf(old) !== position) {
      await tx.update(productOptions).set({ name: option.name, position }).where(and(eq(productOptions.orgId, orgId), eq(productOptions.id, option.id)));
    }
    const kept = new Set(option.values.map(v => v.id));
    const deleted = old.values.filter(v => !kept.has(v.id));
    if (deleted.length) await tx.delete(productOptionValues).where(and(eq(productOptionValues.orgId, orgId),
      eq(productOptionValues.optionId, option.id), inArray(productOptionValues.id, deleted.map(v => v.id))));
  }

  const previous = new Map(before.flatMap(o => o.values.map((v, position) => [v.id, { position, name: v.name }] as const)));
  const changed = values.filter(v => v.legacyId && (previous.get(v.id)?.position !== v.position || previous.get(v.id)?.name !== v.name));
  // A two-way name swap must not trip the unique (option_id, name) constraint halfway through.
  const renamed = changed.filter(v => previous.get(v.id)?.name !== v.name);
  if (renamed.length > 1) await tx.update(productOptionValues).set({ name: sql`${randomUUIDv7()} || ${productOptionValues.id}::text` })
    .where(and(eq(productOptionValues.orgId, orgId), inArray(productOptionValues.id, renamed.map(v => v.id))));
  if (changed.length) {
    const changes = changed.map(v => sql`(${v.id}::uuid, ${v.name}::text, ${v.position}::int)`);
    await tx.execute(sql`
      update ${productOptionValues} v set name = x.name, position = x.position
        from (values ${sql.join(changes, sql`, `)}) as x(id, name, position)
      where v.org_id = ${orgId} and v.id = x.id
    `);
  }
  if (additions.length) await tx.insert(productOptionValues).values(additions.map(v => ({ ...v, orgId, legacyId: ids[next++] })));
  for (const option of fresh) {
    await tx.execute(sql`
      insert into ${variantOptionValues} (org_id, variant_id, option_id, option_value_id)
      select org_id, id, ${option.id}, ${option.values[0].id} from ${variants}
      where org_id = ${orgId} and product_id = ${productId}
    `);
  }
}

export async function editProductOptions(tx: Tx, orgId: string, params: Params) {
  const productId = uuid(params.productId, "productId");
  const product = await lockProduct(tx, orgId, productId);
  requireVersion(int32(params.expectedVersion, "expectedVersion"), product.version);
  const state = await readState(tx, orgId, productId, true);
  if (state.snapshot !== params.snapshot) throw new WriteError(409, "The variants or options changed. Review the current product.");
  const { options, members, deletedOptionsIds } = plan(state, object(params.body, "body"));
  await saveDefinitions(tx, orgId, productId, state.options, options);
  const changes = members.map((member, i) => sql`(${member.id}::uuid, ${member.title}::text, ${i + 1}::int)`);
  await tx.execute(sql`
    update ${variants} v set title = x.title, position = x.position, version = v.version + 1
      from (values ${sql.join(changes, sql`, `)}) as x(id, title, position)
    where v.org_id = ${orgId} and v.product_id = ${productId} and v.id = x.id
  `);
  const [updated] = await tx.update(products).set({ version: product.version + 1, updatedAt: sql`now()` })
    .where(and(eq(products.orgId, orgId), eq(products.id, productId))).returning();
  await queueProduct(tx, "products/update", updated);
  await syncProducts(tx, orgId, [productId]);
  return { productId, deletedOptionsIds };
}
