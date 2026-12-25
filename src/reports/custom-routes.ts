// Saved custom reports under /admin/v1/orgs/:orgId/reports/custom. The spec is declarative (src/reports/custom.ts) and compiled to bound-parameter SQL on
// every run; no SQL is stored or accepted.
//   GET    .../reports/custom                  saved reports
//   GET    .../reports/custom/fields           what a builder may pick (datasets, dimensions, metrics, filter ops, date presets, limits)
//   POST   .../reports/custom                  cm.report.create   { name, description?, dataset, spec }
//   POST   .../reports/custom/run              ad-hoc preview without saving { dataset, spec } (?format=csv)
//   GET    .../reports/custom/:id              one saved report
//   PATCH  .../reports/custom/:id              cm.report.update   { name?, description?, dataset?, spec? }
//   DELETE .../reports/custom/:id              cm.report.delete
//   GET    .../reports/custom/:id/run[.csv]    run a saved report (?format=csv)
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { assertKnownKeys, object, refusalBody, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable } from "../db/client.ts";
import { customReports } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { customReportCsv, customReportFields, parseCustomSpec, runCustomReport } from "./custom.ts";
import type { CustomDataset } from "./custom.ts";

type Report = typeof customReports.$inferSelect;
const present = (row: Report) => ({
  id: row.id, name: row.name, description: row.description, dataset: row.dataset, spec: row.spec, createdBy: row.createdBy,
  createdAt: row.createdAt, updatedAt: row.updatedAt,
});
const byId = (org: string, id: string) => and(eq(customReports.orgId, org), eq(customReports.id, id));

async function find(db: Queryable, org: string, id: string) {
  const [row] = await db.select().from(customReports).where(byId(org, id));
  if (!row) throw new WriteError(404, "Custom report not found");
  return row;
}

function nameOf(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120 || !value.isWellFormed() || value.includes("\0")) {
    throw new WriteError(400, "name must contain 1 to 120 characters");
  }
  return value.trim();
}

function descriptionOf(value: unknown) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0") || value.length > 2000) throw new WriteError(400, "description must be at most 2000 characters");
  return value;
}

/** A create body, fully checked; an update body is checked for its own keys here and against the stored report when it runs. */
function fields(body: Params, partial: boolean) {
  assertKnownKeys(body, ["name", "description", "dataset", "spec"]);
  if (!Object.keys(body).length) throw new WriteError(400, "Provide a report field");
  if (!partial) {
    if (body.name === undefined || body.dataset === undefined || body.spec === undefined) throw new WriteError(400, "name, dataset and spec are required");
    parseCustomSpec(body.dataset, body.spec);
  }
  if (body.name !== undefined) nameOf(body.name);
  if (body.description !== undefined) descriptionOf(body.description);
  return body;
}

const parsed = (body: Params, dataset: unknown, spec: unknown) => {
  const d = parseCustomSpec(dataset, spec);
  return { dataset: dataset as CustomDataset, spec: d };
};

export const customReportExecutors = (write: Write): Executors => ({
  "cm.report.create": write(201, async (tx, orgId, p, _request, requester) => {
    const body = fields(object(p.body, "body"), false);
    const { dataset, spec } = parsed(body, body.dataset, body.spec);
    const [row] = await tx.insert(customReports).values({
      orgId, id: randomUUIDv7(), name: nameOf(body.name), description: descriptionOf(body.description), dataset, spec, createdBy: requester.display,
    }).returning();
    return { report: present(row) };
  }),
  "cm.report.update": write(200, async (tx, orgId, p) => {
    const id = uuid(p.id, "reportId");
    const body = fields(object(p.body, "body"), true);
    const current = await find(tx, orgId, id);
    const set: Partial<typeof customReports.$inferInsert> = { updatedAt: sql`now()` as never };
    if (body.name !== undefined) set.name = nameOf(body.name);
    if (body.description !== undefined) set.description = descriptionOf(body.description);
    if (body.dataset !== undefined || body.spec !== undefined) {
      const { dataset, spec } = parsed(body, body.dataset ?? current.dataset, body.spec ?? current.spec);
      set.dataset = dataset;
      set.spec = spec;
    }
    const [row] = await tx.update(customReports).set(set).where(byId(orgId, id)).returning();
    return { report: present(row) };
  }),
  "cm.report.delete": write(200, async (tx, orgId, p) => {
    const [row] = await tx.delete(customReports).where(byId(orgId, uuid(p.id, "reportId"))).returning();
    if (!row) throw new WriteError(404, "Custom report not found");
    return { report: present(row) };
  }),
});

export function registerCustomReportRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, read, write, readBody, id } = kit;
  const path = `${org}/reports/custom`;
  const item = `${path}/:reportId`;

  const csv = (name: string, text: string) => new Response(text, {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 80) || "custom-report"}.csv"` },
  });
  const refuse = (c: Context, error: unknown) => {
    if (error instanceof WriteError) return c.json(refusalBody(error), error.status);
    throw error;
  };
  const wantsCsv = (c: Context, explicit: boolean) => {
    const fmt = c.req.query("format");
    if (fmt !== undefined && fmt !== "" && fmt !== "json" && fmt !== "csv") throw new WriteError(400, "format must be json or csv");
    return explicit || fmt === "csv";
  };

  app.get(path, read(async (_db, orgId) => ({
    reports: (await db.select().from(customReports).where(eq(customReports.orgId, orgId)).orderBy(asc(sql`lower(${customReports.name})`), asc(customReports.id))).map(present),
  })));
  app.get(`${path}/fields`, read(async () => customReportFields()));

  const adHoc = (explicitCsv: boolean) => async (c: Context) => {
    try {
      const orgId = id(c, "orgId");
      const wantCsv = wantsCsv(c, explicitCsv);
      const body = await readBody(c);
      assertKnownKeys(body, ["dataset", "spec"]);
      const { dataset, spec } = parsed(body, body.dataset, body.spec);
      const result = await runCustomReport(db, orgId, dataset, spec);
      return wantCsv ? csv("custom-report", customReportCsv(result)) : c.json(result);
    } catch (error) {
      return refuse(c, error);
    }
  };
  app.post(`${path}/run.csv`, adHoc(true));
  app.post(`${path}/run`, adHoc(false));

  app.post(path, write("cm.report.create", async (_, body) => ({ body: fields(body, false) })));
  app.get(item, read(async (_db, orgId, c) => ({ report: present(await find(db, orgId, id(c, "reportId"))) })));
  app.patch(item, write("cm.report.update", async (_, body, c) => ({ id: id(c, "reportId"), body: fields(body, true) })));
  app.delete(item, write("cm.report.delete", async (_, _body, c) => ({ id: id(c, "reportId") })));

  const runSaved = (explicitCsv: boolean) => async (c: Context) => {
    try {
      const orgId = id(c, "orgId");
      const wantCsv = wantsCsv(c, explicitCsv);
      const row = await find(db, orgId, id(c, "reportId"));
      const { dataset, spec } = parsed({}, row.dataset, row.spec);
      const result = await runCustomReport(db, orgId, dataset, spec);
      return wantCsv ? csv(row.name, customReportCsv(result)) : c.json({ report: present(row), result });
    } catch (error) {
      return refuse(c, error);
    }
  };
  app.get(`${item}/run.csv`, runSaved(true));
  app.get(`${item}/run`, runSaved(false));
}
