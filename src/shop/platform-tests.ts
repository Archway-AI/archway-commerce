// The Archway Commerce settings checks change no state and queue no event. Each uses the shop's saved settings,
// is limited to TESTS_PER_WINDOW per shop and reaches the provider through SettingsProbes, which tests replace.
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { shops } from "../db/schema.ts";
import { EmailNotConfigured, emailDepsFromEnv, recipientAllowed, requireReady } from "../email/config.ts";
import { EmailSendError, maskAddress, type EmailTransport } from "../email/transport.ts";
import { credentialOf } from "../governance/auth.ts";
import type { Executor, Executors } from "../governance/run.ts";
import type { Limiter, LimiterSpec } from "../orders/rate-limit.ts";
import { mediaStorageFor } from "../storage/config.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { checkPaymentConnection, probeProvider } from "./payment-probes.ts";
import { loadShopSettings, type ShopSettings } from "./settings.ts";

/** Where a check reaches the provider. Unset: the transport and the storage the shop's settings build, as real mail and uploads use. */
export type SettingsProbes = {
  transportFor?: (settings: ShopSettings) => EmailTransport;
  paymentFetch?: typeof fetch;
  storageFor?: (media: ShopSettings["media"]) => MediaStoragePort;
};

export const TESTS_PER_WINDOW = 5;
const WINDOW_MS = 10 * 60_000;

// A 1x1 transparent PNG: the smallest file every storage accepts as an image.
const PROBE_PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));

export function platformTestExecutors(probes: SettingsProbes = {}, env: NodeJS.ProcessEnv = process.env): Executors {
  const sendTest: Executor = async ({ db, orgId }) => {
    const settings = await loadShopSettings(db, orgId);
    const to = settings.email.senderAddress?.trim();
    if (!to) throw new UserError(422, "Set a sender email in Settings > General first. The test email goes to that address.", { field: ["email", "senderAddress"] });
    const deps = emailDepsFromEnv(env, settings);
    let ready: ReturnType<typeof requireReady>;
    try { ready = requireReady(deps); } catch (error) {
      if (error instanceof EmailNotConfigured) throw new UserError(422, `Email is not set up: ${error.message}`, { field: ["email", "provider"] });
      throw error;
    }
    if (!recipientAllowed(deps.allowedRecipients, to)) throw new UserError(422, "This test deployment only sends email to the addresses it allows (EMAIL_ALLOWED_RECIPIENTS), and the sender email is not one of them.", { field: ["email", "senderAddress"] });
    const transport = probes.transportFor?.(settings) ?? ready.transport;
    const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
    const text = "This is a test email from your store's settings. If you can read it, your email delivery works.";
    try {
      await transport.send({ from: ready.from || to, to, subject: `Test email from ${shop?.name ?? "your store"}`, text, html: `<p>${text}</p>` }, `email-test-${crypto.randomUUID()}`);
    } catch (error) {
      if (error instanceof EmailSendError) throw new WriteError(502, `The email service did not send the test email: ${error.message}`);
      throw error;
    }
    return { status: 200, body: { sent: transport.name !== "log", provider: transport.name, to: maskAddress(to) } };
  };

  const testConnection: Executor = async ({ db, orgId }) => {
    const settings = await loadShopSettings(db, orgId);
    const storage = probes.storageFor?.(settings.media) ?? mediaStorageFor(settings.media, env);
    let key: string;
    try {
      key = (await storage.put({ orgId, filename: "archway-connection-test.png", contentType: "image/png", bytes: PROBE_PNG })).key;
    } catch (error) {
      if (error instanceof WriteError && error.status === 503) throw new UserError(422, error.message, { field: ["media", "storage"] });
      throw new WriteError(502, `The storage did not accept the test file: ${(error as Error).message}`.slice(0, 500));
    }
    // A storage without delete keeps the file; the answer says so instead of claiming it was removed.
    if (!storage.delete) return { status: 200, body: { ok: true, storage: storage.kind, deleted: false } };
    try {
      await storage.delete(key);
    } catch (error) {
      throw new WriteError(502, `The storage kept the test file but refused to delete it: ${(error as Error).message}`.slice(0, 500));
    }
    return { status: 200, body: { ok: true, storage: storage.kind, deleted: true } };
  };

  const testPayment: Executor = async ({ db, orgId }, params) => {
    const provider = probeProvider(params);
    const settings = await loadShopSettings(db, orgId);
    return { status: 200, body: await checkPaymentConnection(provider, settings, env, probes.paymentFetch) };
  };

  return { "cm.email.send_test": sendTest, "cm.media.test_connection": testConnection, "cm.payments.test_connection": testPayment };
}

export function registerPlatformTestRoutes(app: Hono, kit: AdminKit, limiter: (spec: LimiterSpec) => Limiter): void {
  const limited = (name: string, action: "cm.email.send_test" | "cm.media.test_connection" | "cm.payments.test_connection") => {
    const perShop = limiter({ name, max: TESTS_PER_WINDOW, windowMs: WINDOW_MS, maxKeys: 10_000 });
    return kit.write(action, async (orgId, body, c) => {
      if (credentialOf(c).actor.kind !== "person") throw new UserError(403, "Only a person can run this test.", { code: "ACCESS_DENIED" });
      const params = action === "cm.payments.test_connection" ? { provider: probeProvider(body) } : {};
      const wait = await perShop.consume(orgId);
      if (wait) {
        c.header("Retry-After", String(wait));
        throw new UserError(429, `Too many tests. Try again in ${Math.ceil(wait / 60)} minutes.`, { code: "THROTTLED" });
      }
      return params;
    });
  };
  app.post(`${kit.org}/settings-pages/email/test-send`, limited("settings-email-test", "cm.email.send_test"));
  app.post(`${kit.org}/settings-pages/payment-provider/test-connection`, limited("settings-payments-test", "cm.payments.test_connection"));
  app.post(`${kit.org}/settings-pages/media/test-connection`, limited("settings-media-test", "cm.media.test_connection"));
}
