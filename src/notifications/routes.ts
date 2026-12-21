// Admin HTTP routes for Settings > Notifications under /admin/v1/orgs/:orgId/notifications.
import type { Context, Hono } from "hono";
import { object, refusalBody, UserError, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { EmailDeps } from "../email/config.ts";
import { credentialOf } from "../governance/auth.ts";
import { CUSTOM_BODY_OFF } from "../governance/failure.ts";
import { requirePerson } from "../governance/person-only.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import {
  customBodiesOn,
  getNotification,
  listNotifications,
  notificationUpdateInput,
  parseOptionalVersion,
  previewNotification,
  requireHandle,
  resolveStaffTestAddress,
} from "./service.ts";
import { urlPolicyFor } from "./urls.ts";
import { parseCopy } from "./copy.ts";
import type { NotificationDraft } from "./service.ts";

async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  const raw = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
  if (raw === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
  if (!raw.trim()) return {};
  try {
    return object(JSON.parse(raw), "body");
  } catch (error) {
    throw error instanceof WriteError ? error : new WriteError(400, "body must be JSON");
  }
}

function parseDraft(body: Record<string, unknown>): NotificationDraft {
  const draft: NotificationDraft = {};
  const copy = parseCopy(body);
  if (Object.keys(copy).length > 0) draft.copy = copy;
  if (body.subject !== undefined) {
    if (typeof body.subject !== "string") throw new UserError(400, "subject must be text", { field: "subject" });
    draft.subject = body.subject;
  }
  if (body.body !== undefined) {
    if (!customBodiesOn()) throw new UserError(400, CUSTOM_BODY_OFF, { field: "body", code: "CUSTOM_BODY_DISABLED" });
    if (typeof body.body !== "string") throw new UserError(400, "body must be text", { field: "body" });
    draft.body = body.body;
  }
  return draft;
}

export function registerNotificationRoutes(app: Hono, kit: AdminKit, email?: EmailDeps): void {
  const { db, org, read, write } = kit;

  app.get(`${org}/notifications`, read(async (database, orgId, c) => {
    return { notifications: await listNotifications(database, orgId), staffTestAddress: resolveStaffTestAddress(credentialOf(c).actor) };
  }));

  app.get(`${org}/notifications/:handle`, read(async (database, orgId, c) => {
    const handle = requireHandle(c.req.param("handle") ?? "");
    return { ...(await getNotification(database, orgId, handle)), staffTestAddress: resolveStaffTestAddress(credentialOf(c).actor) };
  }));

  app.patch(`${org}/notifications/:handle`, write("cm.notification.update", async (orgId, body, c) => {
    requirePerson(credentialOf(c).actor, "change a notification template");
    const handle = requireHandle(c.req.param("handle") ?? "");
    notificationUpdateInput(handle, body, await urlPolicyFor(db, orgId, email));
    const expectedVersion = parseOptionalVersion(body.expectedVersion ?? c.req.query("expectedVersion"));
    const { actor } = credentialOf(c);
    return {
      handle,
      body,
      actorDisplay: actor.display,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    };
  }));

  app.post(`${org}/notifications/:handle/revert`, write("cm.notification.revert", async (_orgId, body, c) => {
    requirePerson(credentialOf(c).actor, "revert a notification template");
    const handle = requireHandle(c.req.param("handle") ?? "");
    const expectedVersion = parseOptionalVersion(body.expectedVersion ?? c.req.query("expectedVersion"));
    const { actor } = credentialOf(c);
    return {
      handle,
      actorDisplay: actor.display,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    };
  }));

  app.post(`${org}/notifications/:handle/preview`, async (c) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const handle = requireHandle(c.req.param("handle") ?? "");
      const body = await readJsonBody(c);
      const draft = parseDraft(body);
      return c.json(await previewNotification(db, orgId, handle, draft, mayReadPersonalData(credentialOf(c)), email?.storefrontUrl, email?.publicUrl));
    } catch (error) {
      if (error instanceof WriteError) return c.json(refusalBody(error), error.status);
      throw error;
    }
  });

  app.post(`${org}/notifications/:handle/test-email`, write("cm.notification.test_send", async (_orgId, body, c) => {
    const handle = requireHandle(c.req.param("handle") ?? "");
    const draft = parseDraft(body);
    const to = resolveStaffTestAddress(credentialOf(c).actor);
    if (!to) {
      throw new UserError(400, "Test emails go to your own address: sign in with a staff key whose name is your email address.", {
        field: "to",
        code: "MISSING_STAFF_EMAIL",
      });
    }
    return { handle, to, draft };
  }));
}
