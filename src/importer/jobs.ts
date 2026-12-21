import { createHash, randomUUIDv7 } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { and, desc, eq, getTableColumns, inArray, lt, or, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { importJobs, outbox, shops } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { logger } from "../ops/log.ts";
import { appApi } from "./api.ts";
import { readSnapshot } from "../store-profile/apply.ts";
import { previewShopifyStoreProfile } from "./shopify-profile.ts";
import { shopifyAuth, shopifyDomain, shopifySource, type ShopifyAuth } from "./shopify-api.ts";
import { CSV_INPUT_KINDS, readInputs } from "./files.ts";
import type { Inputs } from "./files.ts";
import type { Drafts } from "./model.ts";
import { formatReport, runImport, SHOPIFY_HANDOFF } from "./run.ts";
import type { Report } from "./run.ts";

const STALE_MS = 5 * 60_000;
const HEARTBEAT_MS = 30_000;

const inputKinds = [...CSV_INPUT_KINDS, "bulk"] as const;
type JobSource = { mode: "files"; files: Inputs } | { mode: "shopify"; shopDomain: string; auth: ShopifyAuth };
type JobSpec = { mode: JobSource["mode"]; dryRun: boolean; sourceDigest: string };
type JobRow = typeof importJobs.$inferSelect;
type Update = Partial<Pick<JobRow, "status" | "stage" | "completed" | "total" | "report">>;

export type ImportDeps = { loadShopifyImport?: LoadShopifyImport; shopifySettingsSource?: typeof shopifySource };

export type LoadShopifyImport = (
  domain: string, auth: ShopifyAuth, currency: string, progress: (stage: string) => Promise<void>,
) => Promise<Drafts>;

const loadShopifyImport: LoadShopifyImport = async (domain, auth, currency, progress) => {
  const { loadShopifyDrafts } = await import("./shopify-api.ts");
  return loadShopifyDrafts(shopifySource(domain, auth), currency, progress);
};

function dryRunInput(value: unknown): boolean {
  if (typeof value !== "boolean") throw new UserError(400, "Choose whether to run a preview", { field: "dryRun" });
  return value;
}

/** Live side effects for this job's orders and customers: absent or false is a silent import (quiet.ts); anything but a boolean is refused. */
function liveEventsInput(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw new UserError(400, "liveEvents must be true or false", { field: "liveEvents" });
  return value;
}

function modeInput(value: unknown): JobSource["mode"] {
  if (value !== "files" && value !== "shopify") throw new UserError(400, "Choose Shopify or uploaded files", { field: "mode" });
  return value;
}

function shopifyInput(body: Record<string, unknown>) {
  let shopDomain: string;
  try {
    shopDomain = shopifyDomain(typeof body.shopDomain === "string" ? body.shopDomain : "");
  } catch {
    throw new UserError(400, "Enter the shop's myshopify.com domain", { field: "shopDomain" });
  }
  try {
    return { shopDomain, auth: shopifyAuth(body) };
  } catch {
    throw new UserError(400, "Provide one Shopify Admin access token or both client credentials");
  }
}

function sourceInput(body: Record<string, unknown>): JobSource {
  if (modeInput(body.mode) === "shopify") return { mode: "shopify", ...shopifyInput(body) };
  const raw = body.files;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((kind) => !inputKinds.some((k) => k === kind))) {
    throw new UserError(400, "Choose the Shopify export files to import", { field: "files" });
  }
  const files: Inputs = {};
  for (const kind of inputKinds) {
    const contents = (raw as Record<string, unknown>)[kind];
    if (contents === undefined) continue;
    if (!Array.isArray(contents) || contents.some((value) => typeof value !== "string" || !value.trim())) {
      throw new UserError(400, "Each upload must contain an export file", { field: ["files", kind] });
    }
    files[kind] = contents;
  }
  if (!Object.values(files).some((contents) => contents.length > 0)) {
    throw new UserError(400, "Choose at least one export file", { field: "files" });
  }
  return { mode: "files", files };
}

function specInput(body: Record<string, unknown>): JobSpec {
  const sourceDigest = body.sourceDigest;
  if (typeof sourceDigest !== "string" || !/^[a-f0-9]{64}$/.test(sourceDigest)) {
    throw new UserError(400, "Invalid import source", { field: "sourceDigest" });
  }
  liveEventsInput(body.liveEvents);
  return { mode: modeInput(body.mode), dryRun: dryRunInput(body.dryRun), sourceDigest };
}

type JobTopic = "imports/queue" | "imports/start" | "imports/progress" | "imports/complete" | "imports/fail";
const event = (tx: Tx, orgId: string, job: JobRow, topic: JobTopic) => tx.insert(outbox).values({
  orgId, id: randomUUIDv7(), topic,
  payload: { id: job.id, mode: job.mode, status: job.status, dryRun: job.dryRun, stage: job.stage, completed: job.completed, total: job.total },
});

export async function queueImportJob(tx: Tx, orgId: string, body: Record<string, unknown>, requestId?: string) {
  if (!requestId) throw new Error("Import job requires a governance request id");
  const { mode, dryRun } = specInput(body);
  const [row] = await tx.insert(importJobs).values({ orgId, id: requestId, mode, dryRun }).onConflictDoNothing().returning();
  if (row) await event(tx, orgId, row, "imports/queue");
  return { id: requestId, status: "queued" };
}

const jobKey = (orgId: string, id: string) => and(eq(importJobs.orgId, orgId), eq(importJobs.id, id));
const expiredBefore = () => new Date(Date.now() - STALE_MS);
const { report: _report, ...jobFields } = getTableColumns(importJobs);
const view = (row: Omit<JobRow, "report">) => {
  const { orgId: _orgId, attempt: _attempt, ...job } = row;
  return {
    ...job,
    status: (job.status === "running" || job.status === "queued") && job.updatedAt < expiredBefore() ? "interrupted" : job.status,
  };
};

function requireStaff(c: Context): void {
  if (credentialOf(c).actor.kind !== "person") {
    throw new UserError(403, "Only shop staff can run or view an import");
  }
}

async function executeJob(db: Db, orgId: string, id: string, source: JobSource, app: Hono, key: string, by: string, loadShopify: LoadShopifyImport, liveEvents: boolean) {
  const match = jobKey(orgId, id);
  const attempt = await withTx(db, async (tx) => {
    const [started] = await tx.update(importJobs).set({
      status: "running", stage: "reading", completed: 0, total: null, report: null, attempt: sql`${importJobs.attempt} + 1`, updatedAt: new Date(),
    }).where(and(match, or(
      inArray(importJobs.status, ["queued", "failed"]),
      and(eq(importJobs.status, "running"), lt(importJobs.updatedAt, expiredBefore())),
    ))).returning();
    if (started) await event(tx, orgId, started, "imports/start");
    return started;
  });
  if (!attempt) return;

  const claim = and(match, eq(importJobs.attempt, attempt.attempt), eq(importJobs.status, "running"));
  const update = (patch: Update, topic: JobTopic) => withTx(db, async (tx) => {
    const [row] = await tx.update(importJobs).set({ ...patch, updatedAt: new Date() }).where(claim).returning();
    if (!row) throw new Error("Import claim expired");
    await event(tx, orgId, row, topic);
  });

  let lastHeartbeat = Date.now();
  const heartbeat = async () => {
    const [row] = await db.update(importJobs).set({ updatedAt: new Date() }).where(claim).returning({ id: importJobs.id });
    if (!row) throw new Error("Import claim expired");
    lastHeartbeat = Date.now();
  };
  const timer = setInterval(() => void heartbeat().catch(() => undefined), HEARTBEAT_MS).unref();
  let sourceRead = false;
  try {
    const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
    if (!shop) throw new Error("Import shop is missing");
    let drafts: Drafts;
    if (source.mode === "shopify") {
      drafts = await loadShopify(source.shopDomain, source.auth, shop.currency, async (stage) => {
        await update({ stage }, "imports/progress");
      });
    } else {
      drafts = readInputs(source.files, shop.currency, (contents) => contents).drafts;
    }

    sourceRead = true;
    await update({ stage: "importing" }, "imports/progress");
    const api = appApi(app, orgId, key);
    const report = await runImport(drafts, {
      api: {
        async call(...args) {
          if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) await heartbeat();
          return api.call(...args);
        },
      },
      dryRun: attempt.dryRun, by, record: false, shopCurrency: shop.currency, ...(liveEvents ? { liveEvents } : {}),
      async onProgress(_item, completed, total) {
        if (completed === 1 || completed === total || completed % 25 === 0) {
          await update({ completed, total }, "imports/progress");
        }
      },
    });
    await update({
      status: "completed", stage: "complete", completed: report.items.length, total: report.items.length, report,
    }, "imports/complete");
  } catch {
    // Provider errors may echo credentials. The report records the failed step.
    const message = sourceRead ? "The import stopped while applying records" : "The import could not read the source";
    const ref = source.mode === "shopify" ? source.shopDomain : "files";
    const report: Report = {
      dryRun: attempt.dryRun, runId: null, counts: { source: { error: 1 } },
      errors: [{ kind: "source", ref, message }], items: [{ kind: "source", ref, action: "error", detail: message }],
    };
    await update({ status: "failed", report }, "imports/fail");
  } finally {
    clearInterval(timer);
  }
}

export function registerImportJobRoutes(app: Hono, kit: AdminKit, deps: ImportDeps = {}): void {
  const { db, org, id, read, write } = kit;
  const path = `${org}/import-jobs`;

  // A read-only POST keeps connection credentials out of the URL and out of governance requests and jobs.
  app.post(`${path}/store-profile`, read(async (_db, orgId, c) => {
    c.header("cache-control", "no-store");
    const body = await kit.readBody(c);
    const { shopDomain, auth } = shopifyInput(body);
    const key = (c.req.header("authorization") ?? "").slice(7);
    const target = await readSnapshot(appApi(app, orgId, key).call).catch(() => {
      throw new UserError(403, "Could not read settings for this shop");
    });
    try {
      const source = (deps.shopifySettingsSource ?? shopifySource)(shopDomain, auth);
      const preview = await previewShopifyStoreProfile(source, target);
      if (credentialOf(c).actor.kind === "person" && body.summaryOnly !== true) return preview;
      // An agent can see the proposed fields and counts, never the source address, policy bodies or list names.
      const { plan, review, skipped, checklist } = preview;
      return { plan, skipped, checklist, review: {
        currencyCode: review.currencyCode, taxesIncluded: review.taxesIncluded,
        definitions: review.definitions.length, segments: review.segments.length, webhooksRequiringReview: review.webhooks.length,
        shippingProfilesRequiringReview: review.shippingProfiles.length,
      } };
    } catch {
      throw new UserError(502, "Could not preview Shopify settings. Check the connection and access scopes.");
    }
  }));

  app.post(path, async (c) => {
    const input: { source?: JobSource; liveEvents?: boolean } = {};
    const queued = await write("cm.import.start", async (_orgId, body, context) => {
      requireStaff(context);
      const source = sourceInput(body);
      const dryRun = dryRunInput(body.dryRun);
      const liveEvents = liveEventsInput(body.liveEvents);
      input.source = source;
      input.liveEvents = liveEvents;
      // A replay with a fresh token can start the same approved job.
      const material = source.mode === "files" ? JSON.stringify(source.files) : source.shopDomain;
      const sourceDigest = createHash("sha256").update(material).digest("hex");
      return { body: { mode: source.mode, dryRun, sourceDigest, ...(liveEvents ? { liveEvents } : {}) } };
    })(c);
    if (queued.status === 201 && input.source) {
      const { id: jobId } = await queued.clone().json() as { id: string };
      const { actor } = credentialOf(c);
      const key = (c.req.header("authorization") ?? "").slice(7);
      const source = input.source;
      const liveEvents = input.liveEvents === true;
      const job = new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => executeJob(db, actor.orgId, jobId, source, app, key, actor.display, deps.loadShopifyImport ?? loadShopifyImport, liveEvents))
        .catch(() => logger.warn("import.job_progress_failed", { orgId: actor.orgId, id: jobId }));
      if (process.env.VERCEL) waitUntil(job);
    }
    return queued;
  });

  app.get(path, read(async (_db, orgId, c) => {
    requireStaff(c);
    const rows = await db.select(jobFields).from(importJobs).where(eq(importJobs.orgId, orgId))
      .orderBy(desc(importJobs.createdAt), desc(importJobs.id)).limit(20);
    return { jobs: rows.map(view) };
  }));

  app.get(`${path}/:jobId`, read(async (_db, orgId, c) => {
    requireStaff(c);
    const [row] = await db.select(jobFields).from(importJobs).where(jobKey(orgId, id(c, "jobId")));
    if (!row) throw new UserError(404, "Import job not found");
    return view(row);
  }));

  app.get(`${path}/:jobId/report`, read(async (_db, orgId, c) => {
    requireStaff(c);
    c.header("cache-control", "no-store");
    const [row] = await db.select({ report: importJobs.report }).from(importJobs).where(jobKey(orgId, id(c, "jobId")));
    if (!row) throw new UserError(404, "Import job not found");
    if (!row.report) throw new UserError(409, "The import report is still being prepared");
    const report: Report = row.report;
    return { json: { ...report, checklist: SHOPIFY_HANDOFF }, text: formatReport(report) };
  }));
}
