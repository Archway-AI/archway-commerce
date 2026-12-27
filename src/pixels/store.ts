// Settings > Customer events: the shop's custom pixels and its one Google Tag Manager pixel, stored in cm__custom_pixels (db/0790) and served by
//
//   GET    /admin/v1/orgs/:orgId/custom-pixels                  every pixel: the configuration as code (PUT takes it back)
//   PUT    /admin/v1/orgs/:orgId/custom-pixels                  applies a configuration: each pixel, by id or name, is added or changed (cm.pixel.update)
//   POST   /admin/v1/orgs/:orgId/custom-pixels                  adds one, disconnected (cm.pixel.create)
//   PATCH  /admin/v1/orgs/:orgId/custom-pixels/:id              changes one (cm.pixel.update)
//   POST   /admin/v1/orgs/:orgId/custom-pixels/:id/connect      starts it on the checkout and thank-you pages (cm.pixel.connect)
//   POST   /admin/v1/orgs/:orgId/custom-pixels/:id/disconnect   stops it (cm.pixel.disconnect)
//   DELETE /admin/v1/orgs/:orgId/custom-pixels/:id              removes it (cm.pixel.delete)
//
// Every write is owner-only (actions.ts `ownerOnly`): an owner, or an agent key whose request an owner approves. A PUT never deletes a pixel that it
// leaves out (as the store profile, src/store-profile): delete is its own action. Each change is one version of the pixel and one `shop/update` event,
// which names the pixel and never carries its code. Every value is parsed again when a held request runs, and again where a sandbox page is built.
import { actionNeedsAll, expand, satisfies } from "../apps/scopes.ts";
import { installationGrant } from "../apps/installation-grant.ts";
import { installedPixel, pixelSettings, type PixelSettings } from "./app-settings.ts";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import vm from "node:vm";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { object, UserError, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { customPixels, outbox, shops } from "../db/schema.ts";
import { OWNER_ONLY_REASON } from "../governance/policy.ts";
import type { Actor, Params } from "../governance/port.ts";
import { GovernanceError, isOwnerPerson } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { pagePixel, parseGtm, parsePixelSpec, PIXEL_LIMIT, storedPrivacy } from "./custom.ts";
import type { GtmConfig, PagePixels, PixelKind, PixelSpec, PixelStatus } from "./custom.ts";

export type PixelView = PixelSpec & { id: string; status: PixelStatus; version: number; createdAt: string; updatedAt: string };

/** One stored pixel as the engine reads it: every value parsed again, so a row an older engine wrote is read by today's rules. */
export type PixelRow = typeof customPixels.$inferSelect;
type Row = PixelRow;
function viewOf(row: Row): PixelView {
  let gtm: GtmConfig | null = null;
  if (row.kind === "gtm") {
    try { gtm = parseGtm(row.gtm); } catch { gtm = null; }
  }
  return {
    id: row.id, name: row.name, kind: row.kind as PixelKind, status: row.status as PixelStatus,
    code: row.kind === "custom" ? row.code : null, gtm,
    privacy: storedPrivacy(row.privacy), allowedDomains: [...row.allowedDomains], cookieNames: [...row.cookieNames],
    version: row.version, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listPixels(db: Queryable, orgId: string): Promise<PixelView[]> {
  const rows = await db.select().from(customPixels).where(eq(customPixels.orgId, orgId)).orderBy(asc(customPixels.createdAt), asc(customPixels.id));
  return rows.map(viewOf);
}

export async function readPixel(db: Queryable, orgId: string, id: string): Promise<PixelView | null> {
  const [row] = await db.select().from(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, id)));
  return row ? viewOf(row) : null;
}

/** Whether a stored pixel passes today's rules (a row written by hand, or under an older rule, may not): only such a pixel is framed or served. */
export function passesToday(p: PixelView): boolean {
  try {
    parsePixelSpec({ ...stored(p) });
    return true;
  } catch {
    return false;
  }
}

/** The pixels the checkout and thank-you pages run: connected, and whose stored values still pass. */
export async function connectedPixels(db: Queryable, orgId: string): Promise<PixelView[]> {
  const rows = await db.select().from(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.status, "connected"))).orderBy(asc(customPixels.createdAt), asc(customPixels.id));
  return rows.map(viewOf).filter(passesToday);
}

/** One pixel's sandbox page may be served: it is connected and passes today's rules. */
export async function servablePixel(db: Queryable, orgId: string, id: string): Promise<(PixelView & { settings?: PixelSettings }) | null> {
  const [row] = await db.select().from(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, id)));
  if (!row || row.status !== "connected") return null;
  const pixel = viewOf(row);
  if (!passesToday(pixel)) return null;
  if (!row.appId || !row.webPixelId || row.kind !== "custom") return pixel;
  const grant = await installationGrant(db, orgId, row.appId);
  if (!grant || !expand(grant.scopes).has("read_customer_events")) return null;
  try {
    return { ...pixel, settings: pixelSettings(row.webPixelSettings) };
  } catch {
    return null;
  }
}

/** What the checkout and thank-you pages write into data-pixels: null when the shop has no connected pixel, so such a page is unchanged. */
export async function pagePixelsFor(db: Queryable, orgId: string, shop: PagePixels["shop"]): Promise<PagePixels | null> {
  return pagePixelsOf(orgId, await connectedPixels(db, orgId), shop);
}

/** pagePixelsFor from the shop's connected rows already read (in created_at, id order): those that pass today's rules are framed. */
export function pagePixelsFrom(orgId: string, rows: Row[], shop: PagePixels["shop"]): PagePixels | null {
  return pagePixelsOf(orgId, rows.map(viewOf).filter(passesToday), shop);
}

const pagePixelsOf = (orgId: string, pixels: PixelView[], shop: PagePixels["shop"]): PagePixels | null =>
  pixels.length ? { shop, pixels: pixels.map((p) => pagePixel(orgId, p)) } : null;

/**
 * Configuration as code: GET returns every pixel (with its id and version, which PUT reads only to match), and PUT takes that same document back.
 * A pixel in it is matched by `id` when that id is the shop's, otherwise by name whatever its case, and is added when neither matches.
 */
export type ConfigPixel = PixelSpec & { status: PixelStatus; id?: string };

export async function readPixelsConfig(db: Queryable, orgId: string): Promise<{ pixels: PixelView[]; limit: number }> {
  return { pixels: await listPixels(db, orgId), limit: PIXEL_LIMIT };
}

const parseStatus = (raw: unknown, fallback: PixelStatus): PixelStatus => {
  if (raw === undefined) return fallback;
  if (raw !== "connected" && raw !== "disconnected") throw new UserError(400, "status must be connected or disconnected", { field: "status" });
  return raw;
};

const parseVersion = (raw: unknown): number | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 2_147_483_647) throw new UserError(400, "expectedVersion must be the version you read", { field: "expectedVersion" });
  return raw;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Fields GET returns that PUT does not set. */
const READ_ONLY = ["version", "createdAt", "updatedAt"];

/** A PUT body: `{ pixels: [...] }`, ids and names unique (names whatever their case), at most the shop's limit. */
export function parsePixelsConfig(body: Record<string, unknown>): { pixels: ConfigPixel[] } {
  const unknown = Object.keys(body).filter((k) => k !== "pixels" && k !== "limit");
  if (unknown.length) throw new UserError(400, `Unknown field: ${unknown[0]}`, { field: unknown[0] });
  if (!Array.isArray(body.pixels)) throw new UserError(400, "pixels must be a list", { field: "pixels" });
  if (body.pixels.length > PIXEL_LIMIT) throw new UserError(400, `A shop may have at most ${PIXEL_LIMIT} pixels`, { field: "pixels" });
  const names = new Set<string>(), ids = new Set<string>();
  return {
    pixels: body.pixels.map((raw, i) => {
      const { status, id, ...rest } = object(raw, `pixels[${i}]`);
      for (const key of READ_ONLY) delete rest[key];
      if ("expectedVersion" in rest) throw new UserError(400, "A configuration has no expectedVersion: GET it again and PUT the whole of it", { field: `pixels[${i}].expectedVersion` });
      if (id !== undefined && (typeof id !== "string" || !UUID.test(id))) throw new UserError(400, "id must be a pixel's id", { field: `pixels[${i}].id` });
      const spec = parsePixelSpec(rest);
      const key = spec.name.toLowerCase();
      if (names.has(key)) throw new UserError(400, `Two pixels are named ${spec.name}`, { field: `pixels[${i}].name` });
      if (id !== undefined && ids.has(id.toLowerCase())) throw new UserError(400, "Two pixels have the same id", { field: `pixels[${i}].id` });
      names.add(key);
      if (id !== undefined) ids.add(id.toLowerCase());
      return { ...spec, status: parseStatus(status, "disconnected"), ...(id !== undefined ? { id: id.toLowerCase() } : {}) };
    }),
  };
}

/** An executor's requester is an owner, or the agent an owner approved: refused again here, so a request that reached the ledger any other way does not run. */
function requireOwnerRequester(requester: Actor): void {
  if (isOwnerPerson(requester) || (requester.kind === "agent" && !requester.app)) return;
  throw new GovernanceError(403, "owner_only", OWNER_ONLY_REASON);
}

/** Serialises one shop's pixel writes: the shop row is the lock, so the count and the name checks hold until the write commits. */
async function lockShop(tx: Tx, orgId: string) {
  const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop) throw new WriteError(404, "Shop not found");
}

async function requireFreeName(tx: Tx, orgId: string, spec: PixelSpec, id: string | null) {
  const [clash] = await tx.select({ id: customPixels.id }).from(customPixels)
    .where(and(eq(customPixels.orgId, orgId), sql`lower(${customPixels.name}) = ${spec.name.toLowerCase()}`));
  if (clash && clash.id !== id) throw new UserError(409, `A pixel named ${spec.name} already exists`, { field: "name", code: "TAKEN" });
  if (spec.kind !== "gtm") return;
  const [gtm] = await tx.select({ id: customPixels.id }).from(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.kind, "gtm")));
  if (gtm && gtm.id !== id) throw new UserError(409, "The shop already has a Google Tag Manager pixel", { field: "kind", code: "TAKEN" });
}

async function announce(tx: Tx, orgId: string, pixel: Pick<PixelView, "id" | "name" | "kind" | "status" | "version">, deleted = false) {
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic: "shop/update",
    payload: { changed: ["customPixels"], customPixel: { id: pixel.id, name: pixel.name, kind: pixel.kind, status: pixel.status }, version: pixel.version, ...(deleted ? { deleted: true } : {}) },
  });
}

const stored = (spec: PixelSpec) => ({
  name: spec.name, kind: spec.kind, code: spec.code, gtm: spec.gtm, privacy: spec.privacy, allowedDomains: spec.allowedDomains, cookieNames: spec.cookieNames,
});

export async function createPixel(tx: Tx, orgId: string, spec: PixelSpec, status: PixelStatus = "disconnected"): Promise<PixelView> {
  await lockShop(tx, orgId);
  const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(customPixels).where(eq(customPixels.orgId, orgId));
  if (count >= PIXEL_LIMIT) throw new UserError(409, `A shop may have at most ${PIXEL_LIMIT} pixels`, { code: "LIMIT" });
  await requireFreeName(tx, orgId, spec, null);
  const [row] = await tx.insert(customPixels).values({ orgId, id: randomUUID(), ...stored(spec), status }).returning();
  const view = viewOf(row);
  await announce(tx, orgId, view);
  return view;
}

async function requirePixel(tx: Tx, orgId: string, id: string, expectedVersion?: number): Promise<PixelView> {
  const [row] = await tx.select().from(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, id))).for("update");
  if (!row) throw new WriteError(404, "Pixel not found");
  if (expectedVersion !== undefined && expectedVersion !== row.version) throw new WriteError(409, `Version conflict. The current version is ${row.version}`);
  return viewOf(row);
}

const sameSpec = (a: PixelSpec, b: PixelSpec) => JSON.stringify(stored(a)) === JSON.stringify(stored(b));

async function savePixel(tx: Tx, orgId: string, current: PixelView, spec: PixelSpec, status: PixelStatus): Promise<PixelView & { unchanged?: true }> {
  if (current.status === status && sameSpec(current, spec)) return { ...current, unchanged: true };
  const [row] = await tx.update(customPixels).set({ ...stored(spec), status, version: current.version + 1, updatedAt: sql`now()` })
    .where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, current.id))).returning();
  const view = viewOf(row);
  await announce(tx, orgId, view);
  return view;
}

/** A PATCH: the fields given change, the rest keep their values. */
export async function updatePixel(tx: Tx, orgId: string, id: string, body: Record<string, unknown>) {
  await lockShop(tx, orgId);
  const current = await requirePixel(tx, orgId, id, parseVersion(body.expectedVersion));
  const spec = parsePixelSpec(body, current);
  await requireFreeName(tx, orgId, spec, id);
  return savePixel(tx, orgId, current, spec, parseStatus(body.status, current.status));
}

export async function setPixelStatus(tx: Tx, orgId: string, id: string, status: PixelStatus, expectedVersion?: number) {
  await lockShop(tx, orgId);
  const current = await requirePixel(tx, orgId, id, expectedVersion);
  // Connecting runs the stored code: it must pass today's rules, not only the ones it was saved under.
  const spec = status === "connected" ? parsePixelSpec({ ...stored(current) }) : current;
  return savePixel(tx, orgId, current, spec, status);
}

export async function deletePixel(tx: Tx, orgId: string, id: string, expectedVersion?: number) {
  await lockShop(tx, orgId);
  const current = await requirePixel(tx, orgId, id, expectedVersion);
  await tx.delete(customPixels).where(and(eq(customPixels.orgId, orgId), eq(customPixels.id, id)));
  await announce(tx, orgId, { ...current, version: current.version + 1 }, true);
  return { id, deleted: true };
}

/** A PUT: each pixel in the configuration is added or changed. A pixel left out stays as it is (delete is its own action). */
export async function applyPixelsConfig(tx: Tx, orgId: string, config: { pixels: ConfigPixel[] }) {
  await lockShop(tx, orgId);
  const existing = await listPixels(tx, orgId);
  const byId = new Map(existing.map((p) => [p.id, p]));
  const byName = new Map(existing.map((p) => [p.name.toLowerCase(), p]));
  const matched = config.pixels.map((p) => (p.id && byId.get(p.id)) || byName.get(p.name.toLowerCase()) || null);
  const added = matched.filter((m) => !m).length;
  if (existing.length + added > PIXEL_LIMIT) throw new UserError(409, `A shop may have at most ${PIXEL_LIMIT} pixels`, { code: "LIMIT" });
  if (new Set(matched.filter(Boolean).map((m) => m!.id)).size !== matched.filter(Boolean).length) throw new UserError(400, "Two entries match the same pixel", { field: "pixels" });
  const created: string[] = [], updated: string[] = [], unchanged: string[] = [];
  for (const [i, { status, id: _id, ...spec }] of config.pixels.entries()) {
    const current = matched[i];
    if (!current) {
      await requireFreeName(tx, orgId, spec, null);
      const [row] = await tx.insert(customPixels).values({ orgId, id: randomUUID(), ...stored(spec), status }).returning();
      await announce(tx, orgId, viewOf(row));
      created.push(spec.name);
      continue;
    }
    if (spec.kind !== current.kind) throw new UserError(400, `kind cannot change for ${current.name}: delete the pixel and add a new one`, { field: `pixels[${i}].kind` });
    await requireFreeName(tx, orgId, spec, current.id);
    const saved = await savePixel(tx, orgId, current, spec, status);
    (saved.unchanged ? unchanged : updated).push(spec.name);
  }
  return { created, updated, unchanged, pixels: await listPixels(tx, orgId), limit: PIXEL_LIMIT };
}

const body = (p: Params) => object(p.body ?? {}, "body");
const idOf = (p: Params) => p.id as string;

export const customPixelExecutors = (write: Write): Executors => {
  // Each runs with its stored parameters parsed again (a held request runs under today's rules), and only for an owner or the agent an owner approved.
  const owner = (run: (tx: Tx, orgId: string, p: Params) => Promise<unknown>) =>
    (tx: Tx, orgId: string, p: Params, _requestId: string, requester: Actor) => { requireOwnerRequester(requester); return run(tx, orgId, p); };
  return {
    "cm.web_pixel.configure": write(200, async (tx, orgId, p, _requestId, requester) => {
      const appId = requester.app?.appId;
      if (!appId || appId !== p.appId || requester.orgId !== orgId) throw new UserError(403, "Use the owning app.");
      const operation = p.operation;
      if (operation !== "create" && operation !== "update" && operation !== "delete") throw new UserError(400, "Invalid pixel action.");
      await lockShop(tx, orgId);
      const grant = await installationGrant(tx, orgId, appId, true);
      const needs = actionNeedsAll("cm.web_pixel.configure", p);
      if (!grant || grant.id !== requester.app?.installationId || !needs?.every(group => satisfies(expand(grant.scopes), group))) {
        throw new UserError(403, "The app's current grant does not allow this change.");
      }
      const current = await installedPixel(tx, orgId, appId, true);
      if (!current || current.id !== p.id || current.version !== p.expectedVersion ||
          current.webPixelId !== p.webPixelId || (operation === "create") !== (current.webPixelId === null)) {
        throw new UserError(409, "The installed pixel changed. Reload it and try again.", { field: "id", code: "NOT_FOUND" });
      }
      const settings = operation === "delete" ? null : pixelSettings(p.settings);
      const id = current.webPixelId ?? randomUUIDv7();
      const [row] = await tx.update(customPixels).set({
        webPixelId: settings ? id : null, webPixelSettings: settings,
        ...(operation === "delete" ? { status: "disconnected" as const } : {}),
        version: current.version + 1, updatedAt: new Date(),
      }).where(and(eq(customPixels.orgId, orgId), eq(customPixels.appId, appId), eq(customPixels.id, current.id))).returning();
      await announce(tx, orgId, row);
      return { id, settings };
    }),
    "cm.pixel.create": write(201, owner((tx, orgId, p) => {
      const { status, ...rest } = body(p);
      if (status !== undefined) throw new UserError(400, "A new pixel starts disconnected: connect it once it is saved", { field: "status" });
      return createPixel(tx, orgId, parsePixelSpec(rest));
    })),
    "cm.pixel.update": write(200, owner((tx, orgId, p) => (p.config ? applyPixelsConfig(tx, orgId, parsePixelsConfig(body(p))) : updatePixel(tx, orgId, idOf(p), body(p))) as Promise<unknown>)),
    "cm.pixel.connect": write(200, owner((tx, orgId, p) => setPixelStatus(tx, orgId, idOf(p), "connected", parseVersion(p.expectedVersion)))),
    "cm.pixel.disconnect": write(200, owner((tx, orgId, p) => setPixelStatus(tx, orgId, idOf(p), "disconnected", parseVersion(p.expectedVersion)))),
    "cm.pixel.delete": write(200, owner((tx, orgId, p) => deletePixel(tx, orgId, idOf(p), parseVersion(p.expectedVersion)))),
  };
};

export type PixelTestInput = {
  eventName?: string;
  domain?: string;
  consent?: {
    analytics?: boolean;
    marketing?: boolean;
    preferences?: boolean;
    saleOfData?: boolean;
  };
};

export type PixelTestCheck = {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
};

export type PixelTestResult = {
  ok: boolean;
  wouldFire: boolean;
  eventName: string;
  subscribedEvents: string[];
  syntaxError: string | null;
  checks: PixelTestCheck[];
  samplePayload: Record<string, unknown>;
};

const STANDARD_PIXEL_EVENTS = new Set([
  "page_viewed",
  "product_viewed",
  "product_added_to_cart",
  "checkout_started",
  "checkout_contact_info_submitted",
  "checkout_address_info_submitted",
  "checkout_shipping_info_submitted",
  "payment_info_submitted",
  "checkout_completed",
]);

function extractSubscribedEvents(code: string): string[] {
  const found = new Set<string>();
  const re = /analytics\.subscribe\(\s*["'`]([a-zA-Z0-9_.*-]+)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m[1]) found.add(m[1]);
  }
  return [...found];
}

export function testPixelDryRun(pixel: PixelView, input: PixelTestInput = {}): PixelTestResult {
  const eventName = typeof input.eventName === "string" && input.eventName.trim() ? input.eventName.trim() : "checkout_completed";
  const consent = {
    analytics: input.consent?.analytics ?? true,
    marketing: input.consent?.marketing ?? true,
    preferences: input.consent?.preferences ?? false,
    saleOfData: input.consent?.saleOfData ?? false,
  };
  const checks: PixelTestCheck[] = [];
  let syntaxError: string | null = null;
  let subscribedEvents: string[] = [];

  const specValid = passesToday(pixel);
  checks.push({
    id: "spec",
    label: "Pixel configuration",
    status: specValid ? "pass" : "fail",
    detail: specValid ? "Passes current sandbox and privacy validation rules." : "Pixel configuration fails current validation rules.",
  });

  if (pixel.kind === "custom") {
    const source = pixel.code ?? "";
    try {
      new vm.Script(source, { filename: "custom-pixel.js" });
      checks.push({ id: "syntax", label: "JavaScript syntax", status: "pass", detail: "Code parses without syntax errors." });
    } catch (err) {
      syntaxError = err instanceof Error ? err.message : "Syntax error";
      checks.push({ id: "syntax", label: "JavaScript syntax", status: "fail", detail: syntaxError });
    }
    subscribedEvents = extractSubscribedEvents(source);
    const listensToEvent = subscribedEvents.includes(eventName) || subscribedEvents.includes("all_events") || subscribedEvents.includes("all_standard_events");
    checks.push({
      id: "subscription",
      label: `Event listener (${eventName})`,
      status: listensToEvent ? "pass" : subscribedEvents.length > 0 ? "warn" : "warn",
      detail: listensToEvent
        ? `Subscribes to ${eventName}.`
        : subscribedEvents.length > 0
          ? `Listens to ${subscribedEvents.join(", ")}, not ${eventName}.`
          : `No analytics.subscribe("${eventName}", ...) call detected in pixel source.`,
    });
  } else {
    const cid = pixel.gtm?.containerId ?? "";
    subscribedEvents = pixel.gtm?.emitGa4Events
      ? ["checkout_started", "checkout_shipping_info_submitted", "payment_info_submitted", "checkout_completed"]
      : ["checkout_started", "checkout_completed"];
    checks.push({
      id: "gtm",
      label: "GTM container",
      status: cid ? "pass" : "fail",
      detail: cid
        ? `Container ${cid}${pixel.gtm?.emitGa4Events ? " with GA4 ecommerce events enabled" : ""}.`
        : "Missing GTM container ID.",
    });
  }

  const missingConsent: string[] = [];
  if (!consent.analytics) missingConsent.push("analytics");
  if (pixel.privacy.permission === "required") {
    if (pixel.privacy.marketing && !consent.marketing) missingConsent.push("marketing");
    if (pixel.privacy.preferences && !consent.preferences) missingConsent.push("preferences");
    if (pixel.privacy.saleOfData && !consent.saleOfData) missingConsent.push("sale of data");
  }
  checks.push({
    id: "consent",
    label: "Customer privacy consent",
    status: missingConsent.length === 0 ? "pass" : "fail",
    detail: missingConsent.length === 0
      ? "Simulated shopper consent satisfies this pixel's privacy requirements."
      : `Blocked until shopper grants: ${missingConsent.join(", ")}.`,
  });

  const testDomain = typeof input.domain === "string" ? input.domain.trim().toLowerCase() : "";
  if (testDomain) {
    const allowed = pixel.allowedDomains.map((d) => d.toLowerCase());
    const okDomain = allowed.includes(testDomain);
    checks.push({
      id: "domain",
      label: `Outbound domain (${testDomain})`,
      status: okDomain ? "pass" : "fail",
      detail: okDomain ? `${testDomain} is in allowedDomains.` : `${testDomain} is blocked by sandbox CSP (not in allowedDomains).`,
    });
  }

  checks.push({
    id: "status",
    label: "Connection status",
    status: pixel.status === "connected" ? "pass" : "warn",
    detail: pixel.status === "connected" ? "Connected and active on checkout pages." : "Currently disconnected; connect to run on live checkouts.",
  });

  const failed = checks.some((c) => c.status === "fail");
  const wouldFire = !failed && (pixel.kind === "gtm" || subscribedEvents.includes(eventName) || subscribedEvents.includes("all_events") || subscribedEvents.includes("all_standard_events"));
  const samplePayload = {
    name: STANDARD_PIXEL_EVENTS.has(eventName) ? eventName : "checkout_completed",
    timestamp: new Date().toISOString(),
    data: {
      checkout: {
        currencyCode: "USD",
        totalPrice: { amount: 48.0, currencyCode: "USD" },
        lineItems: [{ title: "Sample product", quantity: 1, variant: { sku: "SAMPLE-01" } }],
      },
    },
  };

  return { ok: !failed, wouldFire, eventName, subscribedEvents, syntaxError, checks, samplePayload };
}

export function registerCustomPixelRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write, id } = kit;
  const base = `${org}/custom-pixels`;
  const optionalVersion = (b: Record<string, unknown>) => (b.expectedVersion === undefined ? {} : { expectedVersion: parseVersion(b.expectedVersion) });
  app.get(base, read((db, orgId) => readPixelsConfig(db, orgId)));
  app.post(`${base}/:id/test`, read(async (db, orgId, c) => {
    const pixel = await readPixel(db, orgId, id(c, "id"));
    if (!pixel) throw new WriteError(404, "Pixel not found");
    const raw = await kit.readBody(c).catch(() => ({}));
    return testPixelDryRun(pixel, raw as PixelTestInput);
  }));
  // Each planner parses the body first, so a mistake is a 400 before anything is stored or waits for an owner.
  app.put(base, write("cm.pixel.update", async (_orgId, b) => { parsePixelsConfig(b); return { config: true, body: b }; }));
  app.post(base, write("cm.pixel.create", async (_orgId, b) => {
    const { status, ...rest } = b;
    if (status !== undefined) throw new UserError(400, "A new pixel starts disconnected: connect it once it is saved", { field: "status" });
    parsePixelSpec(rest);
    return { body: b };
  }));
  app.patch(`${base}/:id`, write("cm.pixel.update", async (_orgId, b, c) => { parseVersion(b.expectedVersion); return { id: id(c, "id"), body: b }; }));
  app.post(`${base}/:id/connect`, write("cm.pixel.connect", async (_orgId, b, c) => ({ id: id(c, "id"), ...optionalVersion(b) })));
  app.post(`${base}/:id/disconnect`, write("cm.pixel.disconnect", async (_orgId, b, c) => ({ id: id(c, "id"), ...optionalVersion(b) })));
  app.delete(`${base}/:id`, write("cm.pixel.delete", async (_orgId, b, c) => ({ id: id(c, "id"), ...optionalVersion(b) })));
}
