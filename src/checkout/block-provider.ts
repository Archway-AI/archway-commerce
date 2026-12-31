// One approved, installed app per placement. The request has no holder IDs, raw cart keys,
// buyer input, address, discount codes, line attributes or payment identifiers.
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { expand } from "../apps/scopes.ts";
import { appClientSecretOf } from "../apps/secrets.ts";
import { publicCartToken } from "../cart/public-token.ts";
import type { Db, Queryable } from "../db/client.ts";
import { apps, appInstallations, carts, checkouts, platformApps } from "../db/schema.ts";
import { pinnedFetch } from "../events/egress.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { decimal, gid } from "../format.ts";
import { parseProviderBlock, type CheckoutBlock, type Provider, type Selected } from "./blocks.ts";
import type { SnapshotLine } from "./start.ts";

export async function registeredProvider(db: Queryable, orgId: string, provider: Provider) {
  const [app] = await db.select({
    id: apps.id, ownClientId: apps.clientId, appUrl: apps.appUrl, secretVersion: apps.secretVersion,
    scopes: appInstallations.grantedScopes, sourceKind: apps.sourceKind,
    platformId: platformApps.id, platformClientId: platformApps.clientId, platformSecretVersion: platformApps.secretVersion,
  }).from(apps).innerJoin(appInstallations, and(eq(appInstallations.orgId, apps.orgId), eq(appInstallations.appId, apps.id)))
    .leftJoin(platformApps, eq(platformApps.id, apps.platformAppId))
    .where(and(eq(apps.orgId, orgId), eq(apps.id, provider.appId), isNull(appInstallations.uninstalledAt)));
  if (!app?.appUrl || !expand(app.scopes).has("read_orders")) return;
  if (!URL.canParse(app.appUrl)) return;
  const url = new URL(app.appUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.origin !== new URL(provider.endpointUrl).origin) return;
  // A platform app's row (GR-19) is known to its app by the platform's client id and signs with the platform's shared secret.
  const platform = app.platformId ? { id: app.platformId, secretVersion: app.platformSecretVersion! } : null;
  return { id: app.id, clientId: app.platformClientId ?? app.ownClientId, appUrl: url.href, secretVersion: app.secretVersion, scopes: app.scopes, sourceKind: app.sourceKind, platform };
}

type InstalledApp = NonNullable<Awaited<ReturnType<typeof registeredProvider>>>;
type ProviderApp = Pick<InstalledApp, "id" | "clientId" | "secretVersion"> & { platform?: InstalledApp["platform"] };

/**
 * The keys a provider request is signed with, as the server's events configuration holds them (src/events/webhooks.ts EventsConfig): `key` for the
 * shop's own apps, `platformKey` (the deployment's ARCHWAY_WEBHOOK_KEY) for a platform app (GR-19), whose secret follows its `secret_version`.
 */
export type ProviderKeys = Pick<EventsConfig, "key" | "platformKey">;

/** The secret that signs requests to `app` and its replies: undefined when the key that applies to it is not configured. */
export function providerSecret(keys: ProviderKeys | undefined, orgId: string, app: ProviderApp): string | undefined {
  return appClientSecretOf({ key: keys?.key, platformKey: keys?.platformKey }, { orgId, id: app.id, secretVersion: app.secretVersion, platform: app.platform });
}

function verifyResponse(headers: Headers, body: string, secret: string, required: boolean): boolean {
  const timestamp = headers.get("X-Archway-Timestamp");
  const signature = headers.get("X-Archway-Signature");
  // A legacy render can omit both headers when unsigned legacy replies are permitted. Never downgrade a partial signature.
  if (!required && timestamp === null && signature === null) return false;
  if (!timestamp || !/^\d+$/.test(timestamp) || Math.abs(Number(timestamp) - Math.floor(Date.now() / 1000)) > 300 ||
      !signature || !/^v1=[0-9a-f]{64}$/.test(signature)) throw new Error("Invalid provider signature");
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"))) throw new Error("Invalid provider signature");
  return true;
}

async function postProviderWithMeta(app: ProviderApp, orgId: string, keys: ProviderKeys, url: string,
  payload: Record<string, unknown>, timeoutMs: number, transport?: typeof fetch, { requireSignature = false } = {}): Promise<{ data: unknown; signed: boolean }> {
  const secret = providerSecret(keys, orgId, app);
  if (!secret) throw new Error("No key signs this provider");
  const body = JSON.stringify({ ...payload, orgId, clientId: app.clientId });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  const send = transport ?? pinnedFetch({ allowInsecure: false, timeoutMs, maxResponseBytes: 16_384 });
  const response = await send(url, {
    method: "POST", body, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "Content-Type": "application/json",
      "X-Archway-Client-Id": app.clientId,
      "X-Archway-Org-Id": orgId,
      "X-Archway-Timestamp": timestamp,
      "X-Archway-Signature": "v1=" + signature,
    },
  });
  // Preserve the signed bytes, including any BOM, and reject invalid UTF-8.
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await response.arrayBuffer());
  const signed = verifyResponse(response.headers, raw, secret, requireSignature);
  if (response.status === 204) return { data: undefined, signed };
  if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new Error("Invalid provider response");
  }
  return { data: JSON.parse(raw), signed };
}

export async function postProvider(app: ProviderApp, orgId: string, keys: ProviderKeys, url: string,
  payload: Record<string, unknown>, timeoutMs: number, transport?: typeof fetch, opts: { requireSignature?: boolean } = {}): Promise<unknown> {
  return (await postProviderWithMeta(app, orgId, keys, url, payload, timeoutMs, transport, opts)).data;
}

export type ProviderPage = { orgId: string; checkoutId: string | null; orderLegacyId?: string | bigint };

async function providerContext(db: Db, { orgId, checkoutId }: ProviderPage) {
  if (!checkoutId) return;
  const [row] = await db.select({
    cartId: carts.id, countryCode: carts.buyerCountry, currencyCode: checkouts.currency,
    subtotal: checkouts.subtotalMinor, lines: checkouts.lines,
  }).from(checkouts).innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  if (!row) return;
  const cartLines = (row.lines as SnapshotLine[]).slice(0, 100).map(({ productId, variantId, quantity }) => ({ productId, variantId, quantity }));
  return { cartToken: publicCartToken(orgId, row.cartId), cartLines, subtotal: decimal(row.subtotal, row.currencyCode),
    countryCode: row.countryCode, currencyCode: row.currencyCode };
}

// A response supplies content, never a second endpoint or different placement. An app can
// identify its own experiment, but cannot claim the attribution of a static placement.
export function readProviderResult(raw: unknown, provider: Provider): Selected {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected a single block");
  const { id, slot, enabled, order, appId } = provider;
  for (const field of ["id", "slot", "enabled", "order", "source", "variants", "blockKey"]) {
    if (Object.hasOwn(raw, field)) throw new Error("Unexpected placement");
  }
  const block = parseProviderBlock({ ...raw, id, slot, enabled, order });
  if (block.experiment) block.experiment.sourceApp = appId;
  return { ...block, suppliedBy: appId };
}

function fallbackFor({ id, slot, enabled, order, fallbackBlock }: Provider): Selected | undefined {
  return fallbackBlock ? { id, slot, enabled, order, ...fallbackBlock } : undefined;
}

export async function resolveProviders(db: Db, page: ProviderPage, blocks: CheckoutBlock[], keys?: ProviderKeys, transport?: typeof fetch) {
  if (!blocks.some(b => "source" in b)) return blocks;
  // Either key may sign some provider: the shop's for its own apps, the deployment's for a platform app. Which one applies is per app, below.
  const hasAnyKey = Boolean(keys?.key || keys?.platformKey);
  const context = hasAnyKey ? await providerContext(db, page).catch(() => undefined) : undefined;
  const reserved = new Set(blocks.flatMap(b => b.experiment ? [b.experiment.experimentId] : []));
  const resolved = await Promise.all(blocks.map(async (block): Promise<CheckoutBlock | undefined> => {
    if (!("source" in block)) return block;
    if (!block.enabled) return;
    const { slot, endpointUrl, timeoutMs } = block;
    const fallback = fallbackFor(block);
    const needsApp = fallback?.type === "upsell_offer" || fallback?.type === "sms_opt_in";
    if (!needsApp && !context) return fallback;
    const app = await registeredProvider(db, page.orgId, block).catch(() => undefined);
    if (!app) return needsApp ? undefined : fallback;
    if (!context) return fallback;
    if (!keys || !providerSecret(keys, page.orgId, app)) return fallback;
    try {
      const orderId = slot === "thank_you_after_details" && page.orderLegacyId ? gid("Order", page.orderLegacyId) : undefined;
      const acceptedTypes = ["upsell_offer", "callout_banner", "control_holdout"];
      if (orderId) acceptedTypes.push("survey_card");
      const { data: raw, signed } = await postProviderWithMeta(
        app,
        page.orgId,
        keys,
        endpointUrl,
        {
          ...context,
          slot,
          placementId: block.id,
          acceptedTypes,
          orderId,
        },
        timeoutMs,
        transport,
        { requireSignature: app.sourceKind !== null },
      );
      if (raw === undefined) return fallback;
      const result = readProviderResult(raw, block);
      if (result.type !== "survey_card") return result;
      if (!signed || !orderId) return fallback;
      return { ...result, surveyContext: { orderId, subtotal: context.subtotal, currencyCode: context.currencyCode } };
    } catch { return fallback; }
  }));
  // Static placements reserve their experiment first. Resolve provider conflicts in configuration order,
  // regardless of which request finished first.
  const placements: CheckoutBlock[] = [];
  for (const [index, block] of resolved.entries()) {
    if (!block) continue;
    const source = blocks[index];
    if ("source" in source && block.experiment) {
      if (reserved.has(block.experiment.experimentId)) {
        const fallback = fallbackFor(source);
        if (fallback) placements.push(fallback);
        continue;
      }
      reserved.add(block.experiment.experimentId);
    }
    placements.push(block);
  }
  return placements;
}
