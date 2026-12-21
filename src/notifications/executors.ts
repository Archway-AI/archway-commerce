// Governed executors for merchant-editable notification templates: cm.notification.update, cm.notification.revert and cm.notification.test_send.
import { object } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { EmailDeps } from "../email/config.ts";
import type { Params } from "../governance/port.ts";
import { personOnly } from "../governance/person-only.ts";
import type { Executors } from "../governance/run.ts";
import { urlPolicyFor } from "./urls.ts";
import { notificationUpdateInput, parseOptionalVersion, requireHandle, revertNotification, sendTestNotificationEmail, updateNotification } from "./service.ts";
import type { NotificationDraft } from "./service.ts";

const actorOf = (p: Params): string | null => (typeof p.actorDisplay === "string" && p.actorDisplay.trim() ? p.actorDisplay.trim() : null);

export const notificationExecutors = (write: Write, email?: EmailDeps): Executors => ({
  "cm.notification.update": personOnly("change a notification template", async (ctx, p: Params) => {
    const handle = requireHandle(String(p.handle ?? ""));
    const body = object(p.body ?? {}, "body");
    // Checked again when it runs: the shop's domains may have changed while the request waited for approval.
    const input = notificationUpdateInput(handle, body, await urlPolicyFor(ctx.db, ctx.orgId, email));
    const expectedVersion = parseOptionalVersion(p.expectedVersion ?? body.expectedVersion);
    return write(200, (tx, orgId) => updateNotification(tx, orgId, handle, input, actorOf(p), expectedVersion))(ctx, p);
  }),
  "cm.notification.revert": personOnly("revert a notification template", write(200, (tx, orgId, p: Params) => {
    const handle = requireHandle(String(p.handle ?? ""));
    const expectedVersion = parseOptionalVersion(p.expectedVersion);
    return revertNotification(tx, orgId, handle, actorOf(p), expectedVersion);
  })),
  // `to` is the planner's: the requester's own address (routes.ts).
  "cm.notification.test_send": write(200, (tx, orgId, p: Params, requestId) => {
    const handle = requireHandle(String(p.handle ?? ""));
    return sendTestNotificationEmail(tx, orgId, handle, String(p.to), email, p.draft as NotificationDraft, `test-${requestId}`);
  }),
});
