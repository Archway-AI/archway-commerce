import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { assertKnownKeys, expectedVersion, object, userError, uuid } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { files } from "../db/schema.ts";
import { iso } from "../format.ts";
import { fileKindOf, mimeForExtension } from "../storage/port.ts";
import { insertFiles, fileInput, type FileRow } from "./data.ts";
import { array, nullableStr, oneOf, str } from "./input.ts";

export const fileTypes = { image: "MediaImage", generic_file: "GenericFile", video: "Video" } as const;
export const filenameSql = sql<string>`coalesce(${files.filename}, regexp_replace(split_part(split_part(${files.url}, '?', 1), '#', 1), '^.*/', ''))`;
export const fileOperations = ["create", "update", "delete"] as const;
type Operation = typeof fileOperations[number];

function fail(index: number, key: string, message: string, code: string): never {
  throw userError(400, ["files", index, key], message, code);
}

function filename(value: unknown, index: number) {
  const name = str(value, "filename", { max: 255 });
  if (/[\\/?#\p{Cc}]/u.test(name) || name.trim() !== name || name.startsWith(".")) {
    fail(index, "filename", "Enter a filename without a path.", "INVALID_FILENAME");
  }
  if (!/\.[a-z0-9]{1,32}$/i.test(name)) fail(index, "filename", "Include a file extension.", "INVALID_FILENAME_EXTENSION");
  return name;
}

const extension = (name: string) => name.slice(name.lastIndexOf(".")).toLowerCase();

function changes(input: Record<string, unknown>, index: number, current?: FileRow) {
  const alt = input.alt === undefined ? current?.alt ?? null : nullableStr(input.alt, "alt", { empty: true }) ?? null;
  if (alt && alt.length > 1000) fail(index, "alt", "Alt text exceeds 1000 characters.", "ALT_VALUE_LIMIT_EXCEEDED");
  if (input.previewImageSource != null || input.referencesToAdd != null || input.referencesToRemove != null) {
    fail(index, input.previewImageSource != null ? "previewImageSource" : input.referencesToAdd != null ? "referencesToAdd" : "referencesToRemove",
      "Separate previews and product associations are unavailable.", "UNSUPPORTED_FILE_REFERENCE");
  }
  const oldName = current?.filename ?? current?.url.split(/[?#]/)[0].split("/").at(-1);
  let name = input.filename == null ? oldName : filename(input.filename, index);
  if (oldName && name && extension(oldName) !== extension(name)) {
    fail(index, "filename", "A rename must keep the existing extension.", "INVALID_FILENAME_EXTENSION");
  }
  if (current && input.originalSource == null) return { alt, filename: name!, source: null };
  const raw = str(input.originalSource, "originalSource", { max: 2048 });
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    fail(index, "originalSource", "Use a public HTTPS file URL.", "INVALID_IMAGE_SOURCE_URL");
  }
  let sourceName: string;
  try {
    sourceName = decodeURIComponent(url.pathname.split("/").at(-1)!);
  } catch {
    fail(index, "originalSource", "Invalid encoded filename.", "INVALID_FILENAME");
  }
  name ??= filename(sourceName, index);
  if (sourceName.includes(".") && extension(sourceName) !== extension(name)) {
    fail(index, "filename", "The extension must match the source.", "MISMATCHED_FILENAME_AND_ORIGINAL_SOURCE");
  }
  const mimeType = mimeForExtension(name) ?? (extension(name) === ".pdf" ? "application/pdf" : null);
  const detected = fileKindOf(mimeType);
  const inferred = current?.kind ?? detected;
  const content = input.contentType ?? (inferred === "image" ? "IMAGE" : inferred === "video" ? "VIDEO" : "FILE");
  if ((content !== "IMAGE" && content !== "FILE") || detected === "video" || /\.(glb|gltf|usdz)$/i.test(name)) {
    fail(index, "originalSource", "Only external images and generic files can be registered.", "UNACCEPTABLE_ASSET");
  }
  if (content === "IMAGE" && detected !== "image") {
    fail(index, "originalSource", "Unsupported image extension.", "INVALID_IMAGE_SOURCE_URL");
  }
  const kind = content === "IMAGE" ? "image" : "generic_file";
  return { alt, filename: name, source: fileInput({ url: raw, kind, alt, mimeType }) };
}

export function fileReceipt(row: FileRow) {
  return {
    kind: row.kind, legacyId: String(row.legacyId), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt ?? row.createdAt),
    mimeType: row.mimeType, width: row.width, height: row.height, sizeBytes: row.sizeBytes?.toString() ?? null, filename: row.filename,
    url: row.url, alt: row.alt,
  };
}

// Bind replacement to the file that owned the name at authorization time. An intervening
// rename, deletion or new registration must never redirect an approved write to another file.
export async function filePlan(db: Queryable, orgId: string, operation: Operation, inputs: Record<string, unknown>[]) {
  if (!inputs.length || inputs.length > 250) throw userError(400, [operation === "delete" ? "fileIds" : "files"],
    "Supply between 1 and 250 files.", inputs.length ? "TOO_MANY_ARGUMENTS" : "MISSING_ARGUMENTS");
  const names = operation === "create" ? inputs.map((input, index) => changes(input, index).filename) : [];
  const ids = operation === "create" ? [] : inputs.map((item) => uuid(item.id, "id"));
  const replacements = names.filter((_, i) => inputs[i].duplicateResolutionMode === "REPLACE");
  const rows = !ids.length && !replacements.length ? [] : await db.select({ id: files.id, version: files.version, kind: files.kind, name: filenameSql })
    .from(files).where(and(eq(files.orgId, orgId), or(inArray(files.id, ids), inArray(filenameSql, replacements))));
  const items = inputs.map((input, i) => {
    const replace = operation === "create" && input.duplicateResolutionMode === "REPLACE";
    if (replace && !input.filename) fail(i, "filename", "Provide the file to replace.", "MISSING_FILENAME_FOR_DUPLICATE_MODE_REPLACE");
    const row = replace ? rows.find((r) => r.name === names[i]) : rows.find((r) => r.id === ids[i]);
    if (operation !== "create" && (!row || fileTypes[row.kind] !== input.type)) {
      throw userError(400, operation === "delete" ? ["fileIds", i] : ["files", i, "id"], "File not found.", "FILE_DOES_NOT_EXIST");
    }
    return { input, ...(row ? { id: row.id, expectedVersion: row.version } : {}) };
  });
  return { body: { operation, items } };
}

export async function manageFiles(tx: Tx, orgId: string, body: Record<string, unknown>) {
  const operation = oneOf(body.operation, "operation", fileOperations);
  const items = array(body.items, "items", 250);
  if (!items?.length) throw userError(400, ["files"], "Supply at least one file.", "MISSING_ARGUMENTS");
  // Serialize name resolution within this shop only. Native registrations can predate filenames.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${orgId} || ':files', 0))`);
  const create = operation === "create";
  const entries = items.map((item) => {
    const entry = object(item, "item");
    const input = object(entry.input, "input");
    assertKnownKeys(input, create ? ["originalSource", "filename", "alt", "contentType", "duplicateResolutionMode"]
      : operation === "delete" ? ["id", "type"] : ["id", "type", "filename", "alt", "originalSource", "previewImageSource", "referencesToAdd", "referencesToRemove"]);
    const mode = oneOf(input.duplicateResolutionMode ?? "APPEND_UUID", "duplicateResolutionMode", ["APPEND_UUID", "REPLACE", "RAISE_ERROR"]);
    const id = create && (mode !== "REPLACE" || entry.id == null) ? null : uuid(entry.id, "id");
    return { input, mode, id, version: id && expectedVersion(entry, undefined) };
  });

  const ids = entries.flatMap(({ id }) => id ? [id] : []);
  const locked = ids.length ? await tx.select().from(files)
    .where(and(eq(files.orgId, orgId), inArray(files.id, ids))).orderBy(files.id).for("update") : [];
  const byId = new Map(locked.map((row) => [row.id, row]));
  const targets = entries.map(({ input, id, version }, i) => {
    if (!id) return undefined;
    const row = byId.get(id);
    if (!row || row.version !== version || (!create && (id !== input.id || fileTypes[row.kind] !== input.type))) {
      throw userError(409, operation === "delete" ? ["fileIds", i] : ["files", i, "id"], "File changed since selection.", "FILE_LOCKED");
    }
    byId.delete(id); // An approved version can only be consumed once.
    return row;
  });
  if (operation === "delete") {
    await tx.delete(files).where(and(eq(files.orgId, orgId), inArray(files.id, ids)));
    return { files: targets.map((row) => fileReceipt(row!)) };
  }

  const updates = entries.map(({ input, mode }, i) => {
    const current = targets[i];
    const change = changes(input, i, create ? undefined : current);
    const oldName = current?.filename ?? current?.url.split(/[?#]/)[0].split("/").at(-1);
    return { current, change, mode, oldName, checkName: create || change.filename !== oldName };
  });
  const names = updates.filter((row) => row.checkName).map(({ change }) => change.filename);
  // One name lookup for the full batch. Track new and released names in input order.
  const owners = new Map<string, Set<string>>();
  if (names.length) {
    const existing = await tx.select({ id: files.id, name: filenameSql }).from(files)
      .where(and(eq(files.orgId, orgId), inArray(filenameSql, names)));
    for (const row of existing) {
      if (!owners.has(row.name)) owners.set(row.name, new Set());
      owners.get(row.name)!.add(row.id);
    }
  }

  const result: ReturnType<typeof fileReceipt>[] = [];
  const additions: { index: number; data: ReturnType<typeof fileInput> & { filename: string } }[] = [];
  for (const [i, { current, change, mode, oldName, checkName }] of updates.entries()) {
    let name = change.filename;
    const sameName = owners.get(name);
    if (mode === "REPLACE") {
      if (!entries[i].input.filename) fail(i, "filename", "Provide the file to replace.", "MISSING_FILENAME_FOR_DUPLICATE_MODE_REPLACE");
      if (current ? sameName?.size !== 1 || !sameName.has(current.id) || current.kind !== change.source?.kind : sameName?.size) {
        fail(i, "filename", "The replacement target changed or its type differs.", "FILE_LOCKED");
      }
    } else if (checkName && sameName?.size) {
      if (!create || mode === "RAISE_ERROR") fail(i, "filename", "Filename already exists.", "FILENAME_ALREADY_EXISTS");
      const dot = name.lastIndexOf(".");
      name = name.slice(0, Math.min(dot, 218 - (name.length - dot))) + "-" + randomUUID() + name.slice(dot);
    }
    if (checkName) {
      if (oldName && current) owners.get(oldName)?.delete(current.id);
      owners.set(name, new Set([current?.id ?? String(i)]));
    }
    if (current) {
      const [row] = await tx.update(files).set({
        ...(change.source ? { ...change.source, sizeBytes: null } : {}), alt: change.alt,
        filename: name, updatedAt: new Date(), version: current.version + 1,
      }).where(and(eq(files.orgId, orgId), eq(files.id, current.id))).returning();
      result[i] = fileReceipt(row);
    } else {
      additions.push({ index: i, data: { ...change.source!, filename: name } });
    }
  }
  if (additions.length) {
    const inserted = await insertFiles(tx, orgId, additions.map(({ data }) => data));
    for (const [i, row] of inserted.entries()) result[additions[i].index] = fileReceipt(row);
  }
  return { files: result };
}
