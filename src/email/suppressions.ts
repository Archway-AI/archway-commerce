// Email suppression: an address that hard-bounced or complained is not mailed again by this shop.
//
// Resend (Svix / Standard Webhooks signed webhooks) and Amazon SES (SNS notices forwarded with a shared-secret HMAC) report bounces and complaints to
// /webhooks/email/{resend,ses}/:shop. Each reported address becomes one row in base.cm__email_suppressions (db/0884). The row holds only
// a per-shop HMAC of the lower-cased address, derived through @archwayai/sender-port from a secret derived from the deployment key
// (ARCHWAY_SECRETS_KEY), never the address, so it outlives a GDPR erasure and cannot be read back as personal data.
// deliverEmails (src/email/deliver.ts) asks `suppressionOf` before it hands a message to the transport.
import { createHmac, timingSafeEqual } from "node:crypto";
import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { parseSesEventPayload, verifyAndParseResendWebhook } from "@archwayai/sender-port/webhooks";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { UserError, assertKnownKeys, object } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Db, Tx } from "../db/client.ts";
import { withReadOnlyOrgTx, withTx } from "../db/client.ts";
import { emailSuppressions } from "../db/schema.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { readBoundedBytes } from "../http/body.ts";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { logger, setOrgId } from "../ops/log.ts";
import { resolveStripeWebhookShop } from "../shop/resolve.ts";
import { deriveKey } from "../shop/secrets.ts";
import { shopSettings } from "../shop/settings.ts";

export type SuppressionReason = "hard_bounce" | "complaint" | "manual";

/**
 * Topics still mailed to a suppressed address. Empty on purpose: nothing a shop sends today is a legal or sign-in notice that must go to an
 * address its provider says is dead (login codes do not pass through deliverEmails at all). A topic is added here only by naming it.
 */
export const SUPPRESSION_EXEMPT_TOPICS: ReadonlySet<string> = new Set<string>();

/** The address in a `Name <a@b>` or bare `a@b`, lower-cased. */
export function normalizeAddress(value: string): string {
  const angle = /<([^<>]+)>/.exec(value);
  return (angle?.[1] ?? value).trim().toLowerCase();
}

/**
 * A per-shop HMAC-SHA256 of the address via @archwayai/sender-port (`deriveWorkspaceEmailHmac`). The master key is HKDF-derived from the deployment
 * secret (ARCHWAY_SECRETS_KEY) with info `email-suppression`, so the same address hashes differently in each shop and under each deployment, and
 * nobody without the secret can test a guessed address against the stored hashes. Throws when the deployment secret is missing: no suppression is
 * written or read under a guessable key.
 */
export function suppressionHash(orgId: string, email: string): string {
  const masterKey = deriveKey("email-suppression").toString("hex");
  return deriveWorkspaceEmailHmac(masterKey, orgId, normalizeAddress(email));
}

/** The reason the shop suppresses this address, or null. Reads in the shop's own read scope. */
export async function suppressionOf(db: Db, orgId: string, email: string): Promise<SuppressionReason | null> {
  const [row] = await db.select({ reason: emailSuppressions.reason }).from(emailSuppressions)
    .where(and(eq(emailSuppressions.orgId, orgId), eq(emailSuppressions.emailHash, suppressionHash(orgId, email))));
  return (row?.reason as SuppressionReason | undefined) ?? null;
}

/** Records the suppression; one already on record keeps its first time and takes the newest reason and event. */
export async function suppressAddress(tx: Tx | Db, orgId: string, email: string, reason: SuppressionReason, provider: string, providerEventId?: string | null): Promise<void> {
  const emailHash = suppressionHash(orgId, email);
  await tx.insert(emailSuppressions).values({ orgId, emailHash, reason, provider, providerEventId: providerEventId ?? null })
    .onConflictDoUpdate({
      target: [emailSuppressions.orgId, emailSuppressions.emailHash],
      set: { reason, provider, providerEventId: providerEventId ?? null, updatedAt: sql`now()` },
    });
}

// ---- Resend (Svix / Standard Webhooks via @archwayai/sender-port/webhooks) ----------------------------------------------------------------

const TOLERANCE_SECONDS = 300;

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export type Verdict = { ok: true } | { ok: false; status: 400 | 401 | 503 };

/** Shortest webhook signing key accepted, in decoded bytes (Svix keys are 24). A shorter key is a misconfiguration, never a key to verify against. */
const MIN_SECRET_BYTES = 16;

const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Post-signature payload errors from `verifyAndParseResendWebhook`: the HMAC signature itself already verified. */
const POST_VERIFY_REASONS = new Set(["invalid_json", "invalid_payload", "missing_email_id", "unsupported_event_type"]);

function isValidResendSecret(secret: string): boolean {
  const raw = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = STRICT_BASE64.test(raw) ? Buffer.from(raw, "base64") : Buffer.alloc(0);
  return key.length >= MIN_SECRET_BYTES;
}

function mapResendAuthFailure(reason: string): 400 | 401 | 503 {
  if (reason === "invalid_secret") return 503;
  if (reason === "missing_headers" || reason === "invalid_timestamp") return 400;
  return 401;
}

/** Verifies Standard Webhooks (`webhook-*`) or Svix (`svix-*`) headers over `${id}.${timestamp}.${body}`, enforcing `MIN_SECRET_BYTES`. */
export function verifySvix(secret: string, body: Buffer, headers: Headers, nowMs = Date.now()): Verdict {
  if (!isValidResendSecret(secret)) return { ok: false, status: 503 };
  const parsed = verifyAndParseResendWebhook({
    rawBody: body,
    headers,
    secrets: [secret],
    nowSec: Math.floor(nowMs / 1000),
    toleranceSec: TOLERANCE_SECONDS,
  });
  if (parsed.ok || POST_VERIFY_REASONS.has(parsed.reason)) return { ok: true };
  return { ok: false, status: mapResendAuthFailure(parsed.reason) };
}

type Reported = { reason: SuppressionReason; addresses: string[] };

const strings = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).filter((x): x is string => typeof x === "string" && x.includes("@"));

/** `email.bounced` (a permanent one) and `email.complained`; everything else, including a transient bounce, suppresses nothing. */
export function resendReport(event: unknown): Reported | null {
  const e = event as { type?: unknown; data?: { to?: unknown; bounce?: { type?: unknown } } } | null;
  const data = e?.data;
  if (e?.type === "email.complained") return { reason: "complaint", addresses: strings(data?.to) };
  if (e?.type === "email.bounced") {
    const kind = data?.bounce?.type;
    if (kind !== undefined && String(kind).toLowerCase() !== "permanent") return null;
    return { reason: "hard_bounce", addresses: strings(data?.to) };
  }
  return null;
}

// ---- Amazon SES (SNS) ---------------------------------------------------------------------------------------------------------------------

/** HMAC-SHA256 of the raw body in hex, optionally `sha256=` prefixed: what the shop's SNS forwarder sends as X-Archway-Email-Signature. */
export function verifyForwarded(secret: string, body: Buffer, headers: Headers): Verdict {
  if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) return { ok: false, status: 503 };
  const given = headers.get("x-archway-email-signature")?.trim().replace(/^sha256=/, "");
  if (!given) return { ok: false, status: 400 };
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  return safeEqual(given.toLowerCase(), expected) ? { ok: true } : { ok: false, status: 401 };
}

/** An SES notice, bare or inside an SNS envelope (`Message` is JSON text): delegates parsing to `@archwayai/sender-port/webhooks`. */
export function sesReport(event: unknown): (Reported & { eventId: string | null }) | null {
  let rawJson: string;
  const envelope = event as { Message?: unknown } | null;
  if (typeof envelope?.Message === "string") rawJson = envelope.Message;
  else {
    try { rawJson = JSON.stringify(event); } catch { return null; }
  }
  if (!rawJson) return null;
  const parsed = parseSesEventPayload(Buffer.from(rawJson, "utf8"));
  if (!parsed.ok) return null;
  if (parsed.event.kind !== "hard_bounce" && parsed.event.kind !== "complaint") return null;
  return {
    reason: parsed.event.kind,
    addresses: strings(parsed.event.recipients),
    eventId: parsed.event.providerMessageId,
  };
}

/** The webhook routes. Each names its shop in the path (the shop's handle or its id) and is answered only with that shop's own secret. */
export function emailWebhookRoutes(db: Db): Hono {
  const app = new Hono();
  const receive = (provider: "resend" | "ses") => async (c: Context) => {
    const orgId = await resolveStripeWebhookShop(db, c.req.param("orgId"));
    if (!orgId) return c.json({ error: "unknown shop" }, 404);
    setOrgId(orgId);
    const email = shopSettings(orgId).email;
    const secret = provider === "resend" ? email.resendWebhookSecret : email.sesWebhookSecret;
    if (!secret) return c.json({ error: "bounce webhooks are not configured for this shop" }, 503);
    // The signature covers the exact bytes sent, so they are verified before anything is parsed.
    const body = await readBoundedBytes(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    if (body === null) return c.json({ error: "the request body is too large" }, 413);

    let report: (Reported & { eventId: string | null }) | null = null;
    if (provider === "resend") {
      if (!isValidResendSecret(secret)) return c.json({ error: "bounce webhooks are not configured for this shop" }, 503);
      const parsed = verifyAndParseResendWebhook({ rawBody: body, headers: c.req.raw.headers, secrets: [secret], toleranceSec: TOLERANCE_SECONDS });
      if (!parsed.ok) {
        if (parsed.reason === "body_too_large") return c.json({ error: "the request body is too large" }, 413);
        if (parsed.reason === "invalid_json") return c.json({ error: "body must be JSON" }, 400);
        if (POST_VERIFY_REASONS.has(parsed.reason)) return c.json({ ok: true, suppressed: 0 });
        const status = mapResendAuthFailure(parsed.reason);
        if (status === 503) return c.json({ error: "bounce webhooks are not configured for this shop" }, 503);
        logger.warn("webhook.email.rejected", { provider, status, reason: parsed.reason });
        return c.json({ error: "invalid signature" }, status);
      }
      if (parsed.event.kind === "hard_bounce" || parsed.event.kind === "complaint") {
        report = { reason: parsed.event.kind, addresses: strings(parsed.event.recipients), eventId: parsed.event.deliveryId };
      }
    } else {
      const verdict = verifyForwarded(secret, body, c.req.raw.headers);
      if (!verdict.ok) {
        if (verdict.status === 503) return c.json({ error: "bounce webhooks are not configured for this shop" }, 503);
        logger.warn("webhook.email.rejected", { provider, status: verdict.status });
        return c.json({ error: "invalid signature" }, verdict.status);
      }
      let event: unknown;
      try { event = JSON.parse(body.toString("utf8")); } catch { return c.json({ error: "body must be JSON" }, 400); }
      report = sesReport(event);
    }

    if (!report?.reason || !report.addresses.length) return c.json({ ok: true, suppressed: 0 });
    const { reason, addresses, eventId } = report;
    const unique = new Set(addresses.map(normalizeAddress));
    try {
      await withTx(db, async (tx) => {
        for (const address of unique) await suppressAddress(tx, orgId, address, reason, provider, eventId);
      }, { orgId });
    } catch (err) {
      if (err instanceof Error && err.message === "Shop secrets encryption key unavailable") return c.json({ error: "the deployment secrets key is not configured" }, 503);
      throw err;
    }
    return c.json({ ok: true, suppressed: unique.size });
  };
  app.post("/webhooks/email/resend/:orgId", receive("resend"));
  app.post("/webhooks/email/ses/:orgId", receive("ses"));
  return app;
}

// ---- Admin --------------------------------------------------------------------------------------------------------------------------------

const HASH = /^[0-9a-f]{64}$/;

function checkInput(body: Record<string, unknown>): string {
  assertKnownKeys(body, ["email"]);
  if (typeof body.email !== "string" || !body.email.includes("@") || body.email.length > 320) throw new UserError(400, "email must be an email address", { field: "email" });
  return body.email;
}

export const emailSuppressionExecutors = (write: Write): Executors => ({
  "cm.email.suppression_remove": write(200, async (tx, orgId, p: Params) => {
    const emailHash = String(p.emailHash ?? "");
    if (!HASH.test(emailHash)) throw new UserError(400, "emailHash must be a 64-character hash", { field: "emailHash" });
    const [gone] = await tx.delete(emailSuppressions).where(and(eq(emailSuppressions.orgId, orgId), eq(emailSuppressions.emailHash, emailHash)))
      .returning({ emailHash: emailSuppressions.emailHash });
    if (!gone) throw new UserError(404, "No suppression with this hash");
    return { removed: emailHash };
  }),
});

export function registerEmailSuppressionRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write } = kit;
  // Hashes, reasons and times only: the list holds no address.
  app.get(`${org}/email/suppressions`, read(async (db, orgId, c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100) || 100, 1), 250);
    return withReadOnlyOrgTx(db, orgId, async () => {
      const [{ total }] = await db.select({ total: count() }).from(emailSuppressions).where(eq(emailSuppressions.orgId, orgId));
      const rows = await db.select({
        emailHash: emailSuppressions.emailHash, reason: emailSuppressions.reason, provider: emailSuppressions.provider,
        createdAt: emailSuppressions.createdAt, updatedAt: emailSuppressions.updatedAt,
      }).from(emailSuppressions).where(eq(emailSuppressions.orgId, orgId)).orderBy(desc(emailSuppressions.createdAt), emailSuppressions.emailHash).limit(limit);
      return { count: total, suppressions: rows };
    });
  }));
  // A read-only POST: the address goes in the body, not the URL, so it stays out of access logs.
  app.post(`${org}/email/suppressions/check`, read(async (db, orgId, c) => {
    const email = checkInput(object(await kit.readBody(c), "body"));
    const reason = await withReadOnlyOrgTx(db, orgId, () => suppressionOf(db, orgId, email));
    return { suppressed: reason !== null, reason };
  }));
  app.delete(`${org}/email/suppressions/:emailHash`, write("cm.email.suppression_remove", async (_orgId, _body, c) => {
    const emailHash = c.req.param("emailHash") ?? "";
    if (!HASH.test(emailHash)) throw new UserError(400, "emailHash must be a 64-character hash", { field: "emailHash" });
    return { emailHash };
  }));
}
