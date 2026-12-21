// Domain service for merchant-editable notification templates, version history, preview, test send and fallback ops notices.
import { and, desc, eq, sql } from "drizzle-orm";
import { randomUUIDv7 } from "node:crypto";
import { UserError, WriteError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { notificationOpsNotices, notificationTemplates, notificationTemplateVersions, outbox, shops } from "../db/schema.ts";
import { EmailNotConfigured, isPlainAddress, recipientAllowed, requireReady } from "../email/config.ts";
import type { EmailDeps } from "../email/config.ts";
import type { Rendered } from "../email/templates.ts";
import { CUSTOM_BODY_OFF } from "../governance/failure.ts";
import type { Actor } from "../governance/port.ts";
import { logger } from "../ops/log.ts";
import { isNotificationHandle, NOTIFICATION_CATALOGUE, NOTIFICATION_LIST } from "./catalogue.ts";
import type { NotificationHandle, NotificationSpec } from "./catalogue.ts";
import { DEFAULT_RENDER_LIMITS, renderLiquidTemplate, TemplateRenderError } from "./liquid.ts";
import type { RenderLimits } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";
import { outsideHostInHtml, outsideHostInSource, urlPolicyFor } from "./urls.ts";
import { shopEmailBrand } from "../shop/checkout-theme.ts";
import { COPY_FIELDS, copyContext, NO_COPY, parseCopy, storedCopy } from "./copy.ts";
import { DEFAULT_THEME, emailBrand } from "../checkout/theme.ts";
import type { NotificationCopy } from "./copy.ts";
import type { UrlPolicy } from "./urls.ts";

const UPDATE_FIELDS = new Set(["subject", "body", "enabled", "expectedVersion", ...COPY_FIELDS]);

/**
 * Whether a shop may write its own email body (a product decision; `customBodies`). Off: the checks that keep a custom body from reaching another host were
 * bypassed in three review rounds, so notifications ship with the default bodies, and those checks are hardened before this is turned on again.
 * While it is off every write of a body is refused (CUSTOM_BODY_DISABLED), and a body a shop saved earlier stays in its row but is never rendered:
 * delivery, preview and test emails use the default body. The subject (one header line, no markup) and the on/off switch stay editable.
 */
let customBodies = false;
export const customBodiesOn = (): boolean => customBodies;
/** For the tests that keep the custom-body checks covered while the feature is off (each test file runs in its own process). */
export function setCustomBodiesForTests(on: boolean): void { customBodies = on; }
const refuseCustomBody = () => new UserError(400, CUSTOM_BODY_OFF, { field: "body", code: "CUSTOM_BODY_DISABLED" });
/** The body a notification renders with: the shop's own only while custom bodies are on. */
const bodyOf = (row: { body: string | null } | undefined, spec: NotificationSpec): string => (customBodies && row?.body != null ? row.body : spec.defaultBody);
const MAX_SUBJECT_SOURCE_BYTES = 2048;

/** Why a shop's template was not sent, in words fixed per code (lessons 35, 42): the rendered mail holds a customer's data, so neither the notice nor the
 * log quotes it, nor the template engine's own message (which can quote a value). db/0720 rewrites the notices written before in the same form. */
const NOTICE_SENTENCES = {
  OUTSIDE_HOST: "The template would make the mail load from, or send its reader to, another host, or holds markup that cannot be read safely; the default template was sent.",
  SYNTAX_ERROR: "The template has a syntax error; the default template was sent.",
  LIMIT_EXCEEDED: "The template went over a size or step limit; the default template was sent.",
  SANDBOX_VIOLATION: "The template uses a tag or file access that notifications do not allow; the default template was sent.",
  RENDER_ERROR: "The template failed while rendering; the default template was sent.",
} as const;
type NoticeCode = keyof typeof NOTICE_SENTENCES;

/** A position in the template's source: the template engine's `line:N, col:M`, or the host check's line in the rendered mail. Numbers only. */
type NoticePosition = { line: number; column?: number };
export function noticeMessage(code: NoticeCode, position?: NoticePosition | null): string {
  const at = position ? ` (line ${position.line}${position.column !== undefined ? `, column ${position.column}` : ""})` : "";
  return `${code}: ${NOTICE_SENTENCES[code]}${at}`;
}
const noticeCode = (message: string): string => /^([A-Z_]+): /.exec(message)?.[1] ?? "RENDER_ERROR";
function enginePosition(error: unknown): NoticePosition | null {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown; originalError?: unknown }).cause ?? (e as { originalError?: unknown }).originalError, depth++) {
    const m = /\bline:\s*(\d+),\s*col:\s*(\d+)/.exec((e as Error).message ?? "");
    if (m) return { line: Number(m[1]), column: Number(m[2]) };
  }
  return null;
}
/** The host check's refusal, thrown inside renderForShop so the one catch below records it. */
class OutsideHost extends Error {
  readonly position: NoticePosition | null;
  constructor(position: NoticePosition | null) { super("OUTSIDE_HOST"); this.position = position; }
}

export type NotificationUpdateInput = {
  subject?: string;
  body?: string;
  enabled?: boolean;
  /** The pieces of structured copy the request sets (copy.ts); null returns a piece to the default wording. */
  copy?: Partial<NotificationCopy>;
};

/** A preview's or test email's unsaved changes: its pieces of copy are shown over the saved ones. */
export type NotificationDraft = { subject?: string; body?: string; copy?: Partial<NotificationCopy> };

type CopyColumns = { heading: string | null; introText: string | null; ctaLabel: string | null; footerText: string | null };
const copyOf = (row: CopyColumns | undefined): NotificationCopy =>
  row ? { heading: row.heading, introText: row.introText, ctaLabel: row.ctaLabel, footerText: row.footerText } : { ...NO_COPY };
const hasCopy = (copy: NotificationCopy): boolean => COPY_FIELDS.some((f) => copy[f] !== null);

export type NotificationOpsNoticeView = {
  id: string;
  /** Why the shop's template was not sent: OUTSIDE_HOST, SYNTAX_ERROR, LIMIT_EXCEEDED, SANDBOX_VIOLATION or RENDER_ERROR. */
  code: string;
  /** The code's fixed sentence and a position in the template (noticeMessage); never text from the rendered mail. */
  errorMessage: string;
  outboxId: string | null;
  createdAt: string;
};

export type NotificationVersionView = {
  id: string;
  version: number;
  action: "update" | "revert";
  enabled: boolean;
  subject: string | null;
  body: string | null;
  copy: NotificationCopy;
  changedBy: string | null;
  createdAt: string;
};

export type NotificationView = {
  handle: NotificationHandle;
  title: string;
  description: string;
  category: NotificationSpec["category"];
  group: NotificationSpec["group"];
  topic: string | null;
  canDisable: boolean;
  enabled: boolean;
  customized: boolean;
  subject: string;
  /** The body that is sent: the default while custom bodies are off (customBodies). */
  body: string;
  /** Whether the shop may change the body. */
  bodyEditable: boolean;
  /** A body the shop saved before custom bodies were turned off: kept, not sent. */
  customBodyKept: boolean;
  defaultSubject: string;
  defaultBody: string;
  /** The shop's structured copy (copy.ts): plain text shown in place of the default wording; null keeps the default. */
  copy: NotificationCopy;
  /** The pieces this notification has, and the default wording of each. */
  copyFields: NotificationSpec["copyFields"];
  defaultCopy: NotificationSpec["defaultCopy"];
  variables: NotificationSpec["variables"];
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  recentOpsNotice: NotificationOpsNoticeView | null;
};

export function requireHandle(raw: string): NotificationHandle {
  const normalized = raw.trim().toLowerCase();
  if (!isNotificationHandle(normalized)) {
    throw new UserError(404, `Unknown notification "${raw}"`, { field: "handle", code: "NOT_FOUND" });
  }
  return normalized;
}

/** The input of a template change. `policy` is the shop's own addresses (urls.ts): a body that would let the mail reach another host is refused. */
export function notificationUpdateInput(handle: NotificationHandle, body: Record<string, unknown>, policy: UrlPolicy): NotificationUpdateInput {
  const spec = NOTIFICATION_CATALOGUE[handle];
  for (const key of Object.keys(body)) {
    if (!UPDATE_FIELDS.has(key)) {
      throw new UserError(400, `Unknown field "${key}"`, { field: key, code: "INVALID" });
    }
  }
  const out: NotificationUpdateInput = {};

  if (body.subject !== undefined) {
    if (typeof body.subject !== "string" || body.subject.includes("\0")) {
      throw new UserError(400, "Subject must be text", { field: "subject", code: "INVALID" });
    }
    const trimmed = body.subject.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    if (!trimmed) {
      throw new UserError(400, "Subject cannot be empty", { field: "subject", code: "BLANK" });
    }
    if (Buffer.byteLength(trimmed, "utf8") > MAX_SUBJECT_SOURCE_BYTES) {
      throw new UserError(400, "Subject template is too long", { field: "subject", code: "TOO_LONG" });
    }
    out.subject = trimmed;
  }

  if (body.body !== undefined) {
    if (!customBodies) throw refuseCustomBody();
    if (typeof body.body !== "string" || body.body.includes("\0")) {
      throw new UserError(400, "Body must be text", { field: "body", code: "INVALID" });
    }
    if (!body.body.trim()) {
      throw new UserError(400, "Body cannot be empty", { field: "body", code: "BLANK" });
    }
    if (Buffer.byteLength(body.body, "utf8") > DEFAULT_RENDER_LIMITS.maxSourceBytes) {
      throw new UserError(400, `Body template exceeds ${DEFAULT_RENDER_LIMITS.maxSourceBytes} bytes`, { field: "body", code: "TOO_LONG" });
    }
    const outside = outsideHostInSource(body.body, policy);
    if (outside) {
      throw new UserError(400, `The template would send its mail's reader to another host (${outside}). Use the shop's own addresses and images.`, { field: "body", code: "OUTSIDE_HOST" });
    }
    // The delivery check, in full, on a sample render: markup the `raw` filter or a condition builds is only there once rendered (lesson 42).
    let sample: string | null = null;
    try { sample = renderLiquidTemplate({ subject: "sample", body: body.body }, sampleContextFor(handle), { cache: false }).html; } catch { sample = null; } // a body that cannot render is never sent
    const found = sample === null ? null : outsideHostInHtml(sample, policy, { source: body.body, context: sampleContextFor(handle) });
    if (found) {
      throw new UserError(400, `The template would let its mail reach another host, or holds markup that cannot be read safely (${found.reason}${found.line ? `, line ${found.line} of the sample mail` : ""}). Use the shop's own addresses and images, and plain markup.`, { field: "body", code: "OUTSIDE_HOST" });
    }
    out.body = body.body;
  }

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      throw new UserError(400, "enabled must be true or false", { field: "enabled", code: "INVALID" });
    }
    if (!body.enabled && !spec.canDisable) {
      throw new UserError(400, `${spec.title} cannot be disabled`, { field: "enabled", code: "NOT_DISABLEABLE" });
    }
    out.enabled = body.enabled;
  }

  const copy = parseCopy(body);
  for (const field of Object.keys(copy) as (keyof NotificationCopy)[]) {
    if (spec.lockedCopyFields.includes(field)) {
      throw new UserError(400, `The ${field === "ctaLabel" ? "button label" : field === "introText" ? "opening line" : field} of ${spec.title} shows the mail's own values, such as an amount, that plain text cannot hold, so it keeps its default wording. Change the heading or the closing line instead.`, { field, code: "INVALID" });
    }
    if (!spec.copyFields.includes(field)) {
      throw new UserError(400, `${spec.title} has no ${field === "ctaLabel" ? "button" : field === "introText" ? "opening line" : field} to change`, { field, code: "INVALID" });
    }
  }
  if (Object.keys(copy).length > 0) out.copy = copy;

  if (out.subject === undefined && out.body === undefined && out.enabled === undefined && out.copy === undefined) {
    throw new UserError(400, "Provide subject, body, enabled or a piece of copy to update", { field: [], code: "INVALID" });
  }
  return out;
}

export function parseOptionalVersion(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new UserError(400, "expectedVersion must be a non-negative integer", { field: "expectedVersion", code: "INVALID" });
  }
  return n;
}

function buildView(
  spec: NotificationSpec,
  row: typeof notificationTemplates.$inferSelect | undefined,
  notice: typeof notificationOpsNotices.$inferSelect | undefined,
): NotificationView {
  const copy = copyOf(row);
  const customized = Boolean(row && (row.subject !== null || (customBodies && row.body !== null) || hasCopy(copy)));
  const enabled = spec.canDisable ? (row?.enabled ?? spec.defaultEnabled) : true;
  return {
    handle: spec.handle,
    title: spec.title,
    description: spec.description,
    category: spec.category,
    group: spec.group,
    topic: spec.topic,
    canDisable: spec.canDisable,
    enabled,
    customized,
    subject: row?.subject ?? spec.defaultSubject,
    body: bodyOf(row, spec),
    bodyEditable: customBodies,
    customBodyKept: !customBodies && row?.body != null,
    defaultSubject: spec.defaultSubject,
    defaultBody: spec.defaultBody,
    copy,
    copyFields: spec.copyFields,
    defaultCopy: spec.defaultCopy,
    variables: spec.variables,
    version: row?.version ?? 0,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
    updatedBy: row?.updatedBy ?? null,
    recentOpsNotice: notice
      ? { id: notice.id, code: noticeCode(notice.errorMessage), errorMessage: notice.errorMessage, outboxId: notice.outboxId, createdAt: notice.createdAt.toISOString() }
      : null,
  };
}

export async function listNotifications(db: Queryable, orgId: string): Promise<NotificationView[]> {
  const [rows, notices] = await Promise.all([
    db.select().from(notificationTemplates).where(eq(notificationTemplates.orgId, orgId)),
    db.select().from(notificationOpsNotices).where(eq(notificationOpsNotices.orgId, orgId)).orderBy(desc(notificationOpsNotices.createdAt)),
  ]);
  const byHandle = new Map(rows.map((r) => [r.handle, r]));
  const latestNotice = new Map<string, typeof notificationOpsNotices.$inferSelect>();
  for (const n of notices) {
    if (!latestNotice.has(n.handle)) latestNotice.set(n.handle, n);
  }
  return NOTIFICATION_LIST.map((spec) => buildView(spec, byHandle.get(spec.handle), latestNotice.get(spec.handle)));
}

export async function getNotification(db: Queryable, orgId: string, handle: NotificationHandle) {
  const spec = NOTIFICATION_CATALOGUE[handle];
  const [[row], versions, notices] = await Promise.all([
    db.select().from(notificationTemplates).where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle))),
    db.select().from(notificationTemplateVersions)
      .where(and(eq(notificationTemplateVersions.orgId, orgId), eq(notificationTemplateVersions.handle, handle)))
      .orderBy(desc(notificationTemplateVersions.version))
      .limit(50),
    db.select().from(notificationOpsNotices)
      .where(and(eq(notificationOpsNotices.orgId, orgId), eq(notificationOpsNotices.handle, handle)))
      .orderBy(desc(notificationOpsNotices.createdAt))
      .limit(10),
  ]);
  return {
    notification: buildView(spec, row, notices[0]),
    versions: versions.map((v): NotificationVersionView => ({
      id: v.id,
      version: v.version,
      action: v.action,
      enabled: v.enabled,
      subject: v.subject,
      body: v.body,
      copy: copyOf(v),
      changedBy: v.changedBy,
      createdAt: v.createdAt.toISOString(),
    })),
    opsNotices: notices.map((n): NotificationOpsNoticeView => ({
      id: n.id,
      code: noticeCode(n.errorMessage),
      errorMessage: n.errorMessage,
      outboxId: n.outboxId,
      createdAt: n.createdAt.toISOString(),
    })),
  };
}

/**
 * The shop's row for this template, if it has one, read under a transaction lock on the shop and handle. FOR UPDATE alone locks nothing
 * while the row is absent, so two first edits would both read version 0 and race to insert; under the lock the later one waits, then sees version 1.
 */
async function lockTemplate(tx: Tx, orgId: string, handle: NotificationHandle) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`notification:${orgId}:${handle}`}, 0))`);
  const [row] = await tx.select().from(notificationTemplates)
    .where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle)))
    .for("update");
  return row;
}

export async function updateNotification(
  tx: Tx,
  orgId: string,
  handle: NotificationHandle,
  input: NotificationUpdateInput,
  actorDisplay: string | null,
  expectedVersion?: number,
) {
  // The store itself refuses a body while custom bodies are off, whatever path reached it.
  if (input.body != null && !customBodies) throw refuseCustomBody();
  const spec = NOTIFICATION_CATALOGUE[handle];
  const current = await lockTemplate(tx, orgId, handle);

  const currentVersion = current?.version ?? 0;
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    throw new WriteError(409, "This item changed since you opened it", [
      { field: ["expectedVersion"], message: "This item changed since you opened it", code: "CONFLICT" },
    ]);
  }

  const nextVersion = currentVersion + 1;
  const nextEnabled = spec.canDisable ? (input.enabled ?? current?.enabled ?? spec.defaultEnabled) : true;
  const nextSubject = input.subject !== undefined ? input.subject : (current?.subject ?? null);
  const nextBody = input.body !== undefined ? input.body : (current?.body ?? null);
  const nextCopy: NotificationCopy = { ...copyOf(current), ...input.copy };
  const now = new Date();

  let saved: typeof notificationTemplates.$inferSelect;
  if (current) {
    [saved] = await tx
      .update(notificationTemplates)
      .set({ enabled: nextEnabled, subject: nextSubject, body: nextBody, ...nextCopy, version: nextVersion, updatedBy: actorDisplay, updatedAt: now })
      .where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle)))
      .returning();
  } else {
    [saved] = await tx
      .insert(notificationTemplates)
      .values({ orgId, handle, enabled: nextEnabled, subject: nextSubject, body: nextBody, ...nextCopy, version: nextVersion, updatedBy: actorDisplay, createdAt: now, updatedAt: now })
      .returning();
  }

  await tx.insert(notificationTemplateVersions).values({
    orgId,
    id: randomUUIDv7(),
    handle,
    version: nextVersion,
    action: "update",
    enabled: nextEnabled,
    subject: nextSubject,
    body: nextBody,
    ...nextCopy,
    changedBy: actorDisplay,
    createdAt: now,
  });

  const customized = saved.subject !== null || saved.body !== null || hasCopy(copyOf(saved));
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "notifications/update",
    payload: { handle, version: saved.version, enabled: saved.enabled, customized, updated_at: now.toISOString() },
  });

  const [latestNotice] = await tx
    .select()
    .from(notificationOpsNotices)
    .where(and(eq(notificationOpsNotices.orgId, orgId), eq(notificationOpsNotices.handle, handle)))
    .orderBy(desc(notificationOpsNotices.createdAt))
    .limit(1);

  return { notification: buildView(spec, saved, latestNotice), userErrors: [] };
}

export async function revertNotification(
  tx: Tx,
  orgId: string,
  handle: NotificationHandle,
  actorDisplay: string | null,
  expectedVersion?: number,
) {
  const spec = NOTIFICATION_CATALOGUE[handle];
  const current = await lockTemplate(tx, orgId, handle);

  const currentVersion = current?.version ?? 0;
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    throw new WriteError(409, "This item changed since you opened it", [
      { field: ["expectedVersion"], message: "This item changed since you opened it", code: "CONFLICT" },
    ]);
  }

  const nextVersion = currentVersion + 1;
  // Revert restores the template's content, as Shopify's does; whether the notification is sent stays the merchant's choice.
  const enabled = spec.canDisable ? (current?.enabled ?? spec.defaultEnabled) : true;
  const now = new Date();
  let saved: typeof notificationTemplates.$inferSelect;
  if (current) {
    [saved] = await tx
      .update(notificationTemplates)
      .set({ enabled, subject: null, body: null, ...NO_COPY, version: nextVersion, updatedBy: actorDisplay, updatedAt: now })
      .where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle)))
      .returning();
  } else {
    [saved] = await tx
      .insert(notificationTemplates)
      .values({ orgId, handle, enabled, subject: null, body: null, ...NO_COPY, version: nextVersion, updatedBy: actorDisplay, createdAt: now, updatedAt: now })
      .returning();
  }

  await tx.insert(notificationTemplateVersions).values({
    orgId,
    id: randomUUIDv7(),
    handle,
    version: nextVersion,
    action: "revert",
    enabled,
    subject: null,
    body: null,
    ...NO_COPY,
    changedBy: actorDisplay,
    createdAt: now,
  });

  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "notifications/revert",
    payload: { handle, version: saved.version, enabled: saved.enabled, updated_at: now.toISOString() },
  });

  return { notification: buildView(spec, saved, undefined), userErrors: [] };
}

export type RenderOutcome =
  | { disabled: true }
  | { disabled: false; rendered: Rendered; usedFallback: boolean; fallbackError?: string };

/**
 * Renders a notification for delivery using the shop's override when present and the default otherwise.
 * A broken merchant override never blocks delivery: render errors fall back to the default template and raise an ops notice.
 */
export async function renderForShop(
  db: Queryable,
  orgId: string,
  handle: NotificationHandle,
  context: Record<string, unknown>,
  opts: { outboxId?: string; limits?: Partial<RenderLimits>; urls?: { publicUrl?: string; storefrontUrl?: string } } = {},
): Promise<RenderOutcome> {
  const spec = NOTIFICATION_CATALOGUE[handle];
  const [row] = await db
    .select()
    .from(notificationTemplates)
    .where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle)));

  if (spec.canDisable && row && !row.enabled) {
    return { disabled: true };
  }
  // The shop's checkout theme, as the default frame reads it: built by Archway from the parsed theme, never from the caller's context.
  // The shop's theme and structured copy, as values the default frame shows (a custom body does not read the copy). A stored piece that no longer
  // parses shows the default (storedCopy, and the theme's own re-parse), and a failure here never stops the mail: the default look and wording are
  // sent instead.
  const plain = context;
  const defaultExtras = () => ({ brand: emailBrand(DEFAULT_THEME), copy: copyContext(NO_COPY, {}) });
  try {
    const brand = await shopEmailBrand(db, orgId, opts.urls);
    context = { ...plain, brand, copy: copyContext(storedCopy(row), { ...plain, brand }) };
  } catch (error) {
    logger.error("ops.notification_brand_fallback", error, { orgId, handle, outboxId: opts.outboxId });
    context = { ...plain, ...defaultExtras() };
  }

  const ownBody = customBodies && row?.body != null;
  const hasOverride = Boolean(row && (row.subject !== null || ownBody));
  if (hasOverride && row) {
    try {
      const body = bodyOf(row, spec);
      const rendered = renderLiquidTemplate(
        { subject: row.subject ?? spec.defaultSubject, body, ...(!ownBody && spec.defaultText ? { text: spec.defaultText } : {}) },
        context,
        { limits: opts.limits },
      );
      // The shop's template, as it renders for this customer, loads nothing from another host (urls.ts); one that would is not sent.
      const outside = outsideHostInHtml(rendered.html, await urlPolicyFor(db, orgId, opts.urls), { source: body, context });
      if (outside) throw new OutsideHost(outside.line === null ? null : { line: outside.line });
      return { disabled: false, rendered, usedFallback: false };
    } catch (error) {
      const code: NoticeCode = error instanceof OutsideHost ? "OUTSIDE_HOST" : error instanceof TemplateRenderError ? error.code : "RENDER_ERROR";
      const position = error instanceof OutsideHost ? error.position : enginePosition(error);
      const message = noticeMessage(code, position);
      logger.warn("ops.notification_template_fallback", { orgId, handle, outboxId: opts.outboxId, code, line: position?.line, column: position?.column });
      try {
        await db.insert(notificationOpsNotices).values({
          orgId,
          id: randomUUIDv7(),
          handle,
          outboxId: opts.outboxId ?? null,
          errorMessage: message,
        });
      } catch (noticeError) {
        logger.error("ops.notification_notice_write_failed", noticeError, { orgId, handle });
      }
      const template = { subject: spec.defaultSubject, body: spec.defaultBody, ...(spec.defaultText ? { text: spec.defaultText } : {}) };
      let fallback: Rendered;
      try {
        fallback = renderLiquidTemplate(template, context);
      } catch (brandError) {
        // Even the default with the shop's theme or copy did not render: send it with the default look and wording.
        logger.error("ops.notification_brand_fallback", brandError, { orgId, handle, outboxId: opts.outboxId });
        fallback = renderLiquidTemplate(template, { ...plain, ...defaultExtras() });
      }
      return { disabled: false, rendered: fallback, usedFallback: true, fallbackError: message };
    }
  }

  const template = { subject: spec.defaultSubject, body: spec.defaultBody, ...(spec.defaultText ? { text: spec.defaultText } : {}) };
  try {
    return { disabled: false, rendered: renderLiquidTemplate(template, context), usedFallback: false };
  } catch (error) {
    // The default template with the shop's theme or copy did not render: send it with the default look and wording.
    logger.error("ops.notification_brand_fallback", error, { orgId, handle, outboxId: opts.outboxId });
    return { disabled: false, rendered: renderLiquidTemplate(template, { ...plain, ...defaultExtras() }), usedFallback: false };
  }
}

async function loadShopSampleInfo(db: Queryable, orgId: string, storefrontUrl?: string) {
  const [shop] = await db
    .select({
      name: shops.name,
      email: shops.email,
      contactEmail: shops.contactEmail,
      currency: shops.currency,
      moneyFormat: shops.moneyFormat,
    })
    .from(shops)
    .where(eq(shops.orgId, orgId));
  return {
    name: shop?.name ?? "Store",
    email: shop?.contactEmail ?? shop?.email ?? null,
    currency: shop?.currency ?? "USD",
    moneyFormat: shop?.moneyFormat ?? "${{amount}}",
    url: storefrontUrl,
  };
}

export async function previewNotification(
  db: Queryable,
  orgId: string,
  handle: NotificationHandle,
  draft: NotificationDraft,
  includeSavedTemplate: boolean,
  storefrontUrl?: string,
  publicUrl?: string,
) {
  const spec = NOTIFICATION_CATALOGUE[handle];
  const [[row], shopInfo, brand] = await Promise.all([
    includeSavedTemplate ? db.select().from(notificationTemplates).where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle))) : [],
    loadShopSampleInfo(db, orgId, storefrontUrl),
    shopEmailBrand(db, orgId, { storefrontUrl, publicUrl }),
  ]);
  if (draft.body !== undefined && !customBodies) throw refuseCustomBody();
  const subject = draft.subject !== undefined ? draft.subject : (row?.subject ?? spec.defaultSubject);
  const body = draft.body !== undefined ? draft.body : bodyOf(row, spec);
  const sample = { ...sampleContextFor(handle, shopInfo), brand };
  const context = { ...sample, copy: copyContext({ ...storedCopy(row), ...parseCopy(draft.copy ?? {}) }, sample) };

  try {
    const rendered = renderLiquidTemplate({ subject, body }, context, { cache: false });
    return { ok: true as const, ...rendered };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof TemplateRenderError ? error.code : "RENDER_ERROR";
    const fallback = renderLiquidTemplate({ subject: spec.defaultSubject, body: spec.defaultBody }, context, { cache: false });
    return { ok: false as const, error: message, code, fallback };
  }
}

function extractEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const bracket = /<([^<>]+)>/.exec(raw)?.[1]?.trim();
  const candidate = (bracket ?? raw).trim();
  return isPlainAddress(candidate) ? candidate.toLowerCase() : null;
}

/**
 * The address a test email goes to: the signed-in person's own, from their key. Never a shop-wide or third-party address, and never for the shared
 * token or an agent, which name no one's mailbox.
 */
export function resolveStaffTestAddress(actor: Pick<Actor, "kind" | "display">): string | null {
  return actor.kind === "person" ? extractEmail(actor.display) : null;
}

/** Mails a sample of the template to `to`. `deliveryKey` is the governed request's: a retry the provider already took is not sent twice. */
export async function sendTestNotificationEmail(
  db: Queryable,
  orgId: string,
  handle: NotificationHandle,
  to: string,
  emailDeps: EmailDeps | undefined,
  draft: NotificationDraft,
  deliveryKey: string,
) {
  if (!emailDeps) {
    throw new WriteError(502, "Email delivery is not configured on this server");
  }
  let ready: ReturnType<typeof requireReady>;
  try {
    ready = requireReady(emailDeps);
  } catch (error) {
    if (error instanceof EmailNotConfigured) throw new WriteError(502, error.message);
    throw error;
  }
  if (!recipientAllowed(ready.allowedRecipients, to)) {
    throw new UserError(400, "Your staff email address is not on the allowed recipients list for this environment.", {
      field: "to",
      code: "RECIPIENT_NOT_ALLOWED",
    });
  }

  const spec = NOTIFICATION_CATALOGUE[handle];
  const [row] = await db.select().from(notificationTemplates).where(and(eq(notificationTemplates.orgId, orgId), eq(notificationTemplates.handle, handle)));
  const shopInfo = await loadShopSampleInfo(db, orgId, emailDeps.storefrontUrl);
  const brand = await shopEmailBrand(db, orgId, emailDeps);
  if (draft.body !== undefined && !customBodies) throw refuseCustomBody();
  const subjectTpl = draft.subject !== undefined ? draft.subject : (row?.subject ?? spec.defaultSubject);
  const bodyTpl = draft.body !== undefined ? draft.body : bodyOf(row, spec);
  const sample = { ...sampleContextFor(handle, shopInfo), brand };
  // Parsed again here: a held test email runs later, from the request's stored draft.
  const context = { ...sample, copy: copyContext({ ...storedCopy(row), ...parseCopy(draft.copy ?? {}) }, sample) };

  let rendered: Rendered;
  try {
    rendered = renderLiquidTemplate({ subject: subjectTpl, body: bodyTpl }, context, { cache: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UserError(400, `Template could not be rendered: ${message}`, { field: "body", code: "RENDER_ERROR" });
  }

  const testSubject = `[Test] ${rendered.subject}`;
  await ready.transport.send({ from: ready.from, to, subject: testSubject, html: rendered.html, text: rendered.text }, deliveryKey);
  return { sent: true, to, subject: testSubject };
}
