import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { assertKnownKeys, expectedVersion, object, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pgError } from "../checkout/db-errors.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { customerSegments as segments, outbox } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { evaluateSegment, parseQueryAst } from "./segments.ts";

type Segment = typeof segments.$inferSelect;
const present = (row: Segment) => ({ ...row, legacyId: String(row.legacyId) });
const byId = (org: string, id: string) => and(eq(segments.orgId, org), eq(segments.id, id));

async function find(db: Queryable, org: string, id: string) {
  const [row] = await db.select().from(segments).where(byId(org, id));
  if (!row) throw new WriteError(404, "Customer segment not found");
  return row;
}

function nameOf(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120 || !value.isWellFormed() || value.includes("\0")) {
    throw new WriteError(400, "name must contain 1 to 120 characters");
  }
  return value.trim();
}

type Definition = Pick<Segment, "name" | "queryAst"> & { description?: string | null };
function fields(body: Params, partial: false): Definition;
function fields(body: Params, partial: true): Partial<Definition>;
function fields(body: Params, partial: boolean): Partial<Definition> {
  assertKnownKeys(body, ["name", "description", "queryAst"]);
  if (!Object.keys(body).length) throw new WriteError(400, "Provide a segment field");
  const description = body.description;
  if (description != null && (typeof description !== "string" || !description.isWellFormed() || description.includes("\0") || description.length > 2000)) {
    throw new WriteError(400, "description must be at most 2000 characters");
  }
  return {
    ...(partial && body.name === undefined ? {} : { name: nameOf(body.name) }),
    ...(partial && body.queryAst === undefined ? {} : { queryAst: parseQueryAst(body.queryAst) }),
    ...(description === undefined ? {} : { description }),
  };
}

type Operation = "create" | "update" | "delete";

async function execute(tx: Tx, orgId: string, params: Params, op: Operation) {
  let row: Segment;
  try {
    if (op === "create") {
      const input = fields(object(params.body, "body"), false);
      [row] = await tx.insert(segments).values({ orgId, ...input }).returning();
    } else {
      const id = uuid(params.id, "segmentId");
      const version = expectedVersion(params, undefined);
      const where = and(byId(orgId, id), eq(segments.version, version));
      const [changed] = op === "delete"
        ? await tx.delete(segments).where(where).returning()
        : await tx.update(segments).set({
          ...fields(object(params.body, "body"), true), updatedAt: sql`now()`, version: sql`${segments.version} + 1`,
        }).where(where).returning();
      if (!changed) {
        const current = await find(tx, orgId, id);
        throw new WriteError(409, `Version conflict: customer segment is at version ${current.version}`);
      }
      row = changed;
    }
  } catch (error) {
    if (pgError(error)?.constraint === "cm__customer_segments_org_name") throw new WriteError(409, "A segment already has this name");
    throw error;
  }
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic: `customer_segments/${op}`, payload: { id: row.id, version: row.version },
  });
  return { segment: present(row) };
}

export const segmentExecutors = (write: Write): Executors => ({
  "cm.customer_segment.create": write(201, (tx, org, p) => execute(tx, org, p, "create")),
  "cm.customer_segment.update": write(200, (tx, org, p) => execute(tx, org, p, "update")),
  "cm.customer_segment.delete": write(200, (tx, org, p) => execute(tx, org, p, "delete")),
});

function page(c: Context) {
  const first = Number(c.req.query("first") ?? 25);
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isInteger(first) || first < 1 || first > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new WriteError(400, "first must be 1 to 100 and offset a nonnegative integer");
  }
  return { first, offset, redacted: !mayReadPersonalData(credentialOf(c)) };
}

export function registerSegmentRoutes(app: Hono, kit: AdminKit) {
  const { read, write, readBody, id, version } = kit;
  const path = `${kit.org}/customer-segments`;
  const item = `${path}/:segmentId`;
  app.get(path, read(async (db, org) => ({
    segments: (await db.select().from(segments).where(eq(segments.orgId, org)).orderBy(asc(segments.name))).map(present),
  })));
  app.get(item, read(async (db, org, c) => ({ segment: present(await find(db, org, id(c, "segmentId"))) })));
  app.get(`${item}/members`, read(async (db, org, c) => {
    const row = await find(db, org, id(c, "segmentId"));
    return evaluateSegment(db, org, row.queryAst, page(c));
  }));
  app.post(`${path}/preview`, read(async (db, org, c) => {
    const body = await readBody(c);
    assertKnownKeys(body, ["queryAst"]);
    return evaluateSegment(db, org, body.queryAst, page(c));
  }));
  app.post(path, write("cm.customer_segment.create", async (_, body) => ({ body: fields(body, false) })));
  app.patch(item, write("cm.customer_segment.update", async (_, body, c) => {
    const { expectedVersion, ...changes } = body;
    return { id: id(c, "segmentId"), expectedVersion: version(c, { expectedVersion }), body: fields(changes, true) };
  }));
  app.delete(item, write("cm.customer_segment.delete", async (_, body, c) => {
    assertKnownKeys(body, ["expectedVersion"]);
    return { id: id(c, "segmentId"), expectedVersion: version(c, body) };
  }));
}
