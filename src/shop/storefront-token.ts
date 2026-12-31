import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { outbox, shops, shopSettingsRows } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { isOwnerPerson } from "../governance/port.ts";
import { API_VERSION } from "../http/api-version.ts";
import { ignoredReason, settingsFromEnv, storedSettings } from "./settings.ts";

const STOREFRONT_GRAPHQL_PATH = `/api/${API_VERSION}/graphql.json`;

export function storefrontEndpointUrl(publicUrl?: string | null): string | null {
  const raw = publicUrl?.trim();
  if (!raw) return null;
  const parsed = URL.parse(raw);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || /[?#]/.test(raw)) {
    return null;
  }
  return raw.replace(/\/+$/, "") + STOREFRONT_GRAPHQL_PATH;
}

async function resolvePublicUrl(db: Queryable, orgId: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const [row] = await db
    .select({ settings: shopSettingsRows.settings })
    .from(shopSettingsRows)
    .where(eq(shopSettingsRows.orgId, orgId));
  const stored = storedSettings(row?.settings)["urls.publicUrl"];
  if (typeof stored === "string" && ignoredReason("urls.publicUrl", stored) === null) {
    return stored;
  }
  return settingsFromEnv(env ?? process.env).urls.publicUrl;
}

export async function readStorefrontToken(
  db: Queryable,
  orgId: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ configured: boolean; endpointUrl: string | null; apiVersion: string }> {
  return withOrg(orgId, async () => {
    const [shop] = await db
      .select({ storefrontTokenSha256: shops.storefrontTokenSha256 })
      .from(shops)
      .where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt)));
    if (!shop) throw new UserError(404, "Shop not found");
    const publicUrl = await resolvePublicUrl(db, orgId, env);
    return {
      configured: Boolean(shop.storefrontTokenSha256?.trim()),
      endpointUrl: storefrontEndpointUrl(publicUrl),
      apiVersion: API_VERSION,
    };
  });
}

export async function rotateStorefrontToken(
  tx: Tx,
  orgId: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ token: string; endpointUrl: string | null; apiVersion: string }> {
  return withOrg(orgId, async () => {
    const [shop] = await tx
      .select({ orgId: shops.orgId, disabledAt: shops.disabledAt })
      .from(shops)
      .where(eq(shops.orgId, orgId))
      .for("no key update");
    if (!shop) throw new UserError(404, "Shop not found");
    if (shop.disabledAt) throw new UserError(409, "Shop is disabled", { code: "SHOP_DISABLED" });

    const token = `cmpub_${randomBytes(24).toString("hex")}`;
    const sha256 = createHash("sha256").update(token).digest("hex");
    await tx
      .update(shops)
      .set({ storefrontTokenSha256: sha256, version: sql`${shops.version} + 1` })
      .where(eq(shops.orgId, orgId));

    const publicUrl = await resolvePublicUrl(tx, orgId, env);
    await tx.insert(outbox).values({
      orgId,
      id: randomUUIDv7(),
      topic: "shop/update",
      payload: { changed: ["storefrontToken"] },
    });

    return {
      token,
      endpointUrl: storefrontEndpointUrl(publicUrl),
      apiVersion: API_VERSION,
    };
  });
}

export function registerStorefrontTokenRoutes(app: Hono, kit: AdminKit): void {
  const path = `${kit.org}/storefront-token`;
  app.get(
    path,
    async (c, next) => {
      const { actor, sharedToken } = credentialOf(c);
      if (sharedToken || !isOwnerPerson(actor) || actor.orgId?.toLowerCase() !== c.req.param("orgId")?.toLowerCase()) {
        return c.json({ error: "Storefront access token status requires a shop owner key" }, 403);
      }
      return next();
    },
    kit.read((db, orgId) => readStorefrontToken(db, orgId, kit.connectEnv)),
  );
  app.post(
    `${path}/rotate`,
    kit.write("cm.shop.rotate_storefront_token", async (_orgId, body, c) => {
      const { actor, sharedToken } = credentialOf(c);
      if (sharedToken || !isOwnerPerson(actor) || actor.orgId?.toLowerCase() !== c.req.param("orgId")?.toLowerCase()) {
        throw new UserError(403, "Only a shop owner can rotate the storefront access token", { code: "ACCESS_DENIED" });
      }
      assertKnownKeys(body, []);
      return {};
    }),
  );
}
