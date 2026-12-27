import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import { installedPixel, pixelSettings, type PixelSettings } from "../pixels/app-settings.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";

const action = "cm.web_pixel.configure";
const codes = new Set(["TAKEN", "NOT_FOUND", "NO_EXTENSION", "INVALID_SETTINGS", "UNEXPECTED_ERROR", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const node = (id: string, settings: unknown) => ({ __typename: "WebPixel", id: adminGid("WebPixel", id), settings });

function matches(id: string, expected: string | null) {
  const gid = parseTypedGid(id, "WebPixel");
  return gid?.kind === "uuid" && gid.id === expected;
}

export async function webPixelNode(ctx: AdminGraphqlCtx, id?: string | null) {
  const app = ctx.credential.app;
  if (!app) return null;
  const row = await installedPixel(ctx.db, ctx.orgId, app.appId);
  if (!row?.webPixelId || (id != null && !matches(id, row.webPixelId))) return null;
  return node(row.webPixelId, pixelSettings(row.settings));
}

type Args = { id?: string; webPixel?: { settings: unknown } };
function configure(operation: "create" | "update" | "delete") {
  return async (_: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const field = operation === "create" ? ["webPixel"] : ["id"];
    const fail = (code: string, message: string) => ({ userErrors: [{ field, code, message }] });
    const app = ctx.credential.app;
    if (!app) return fail("NO_EXTENSION", "Use the installed app's access token.");
    if (operation !== "delete" && !app.scopes.has("read_customer_events")) {
      return fail("GOVERNANCE_DENIED", "Required access: read_customer_events.");
    }
    let settings: PixelSettings | null;
    try {
      settings = operation === "delete" ? null : pixelSettings(args.webPixel?.settings);
    } catch (error) {
      const userErrors = mapWriteError(error, ["webPixel", "settings"], codes, "INVALID_SETTINGS");
      if (!userErrors) throw error;
      return { userErrors };
    }
    const graphqlDigest = paramsDigest({ action, operation, id: args.id, settings, appId: app.appId });
    let params = await findPriorGovRequest(ctx, action);
    if (params && params.graphqlDigest !== graphqlDigest) return fail("TAKEN", "The idempotency key was used with different parameters.");
    if (!params) {
      const row = await installedPixel(ctx.db, ctx.orgId, app.appId);
      if (operation !== "create" && (!row || !args.id || !matches(args.id, row.webPixelId))) return fail("NOT_FOUND", "Web pixel not found.");
      if (!row) return fail("NO_EXTENSION", "Install exactly one web pixel extension for this app.");
      if (operation === "create" && row.webPixelId) return fail("TAKEN", "This app already has a web pixel.");
      params = { id: row.id, expectedVersion: row.version, webPixelId: row.webPixelId, appId: app.appId, operation, settings, graphqlDigest };
    }
    const result = await runGoverned(ctx, action, params, { field, allowedCodes: codes, fallbackCode: "UNEXPECTED_ERROR" });
    if (!result.ok) return { userErrors: result.userErrors };
    const receipt = shownBody(result.result) as { id: string; settings: PixelSettings | null };
    return operation === "delete"
      ? { deletedWebPixelId: adminGid("WebPixel", receipt.id), userErrors: [] }
      : { webPixel: node(receipt.id, receipt.settings), userErrors: [] };
  };
}

export const webPixelQueryResolvers = {
  webPixel: (_: unknown, args: { id?: string | null }, ctx: AdminGraphqlCtx) => webPixelNode(ctx, args.id),
};

export const webPixelMutationResolvers = {
  webPixelCreate: configure("create"), webPixelUpdate: configure("update"), webPixelDelete: configure("delete"),
};
