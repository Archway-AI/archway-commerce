// What the webhook actions do when governance lets them run. The signing secret is shown to the caller once and never stored in the ledger.
import { object } from "../admin/input.ts";
import { actorReadsPersonalData } from "../governance/actor-pii.ts";
import type { Write } from "../content/executors.ts";
import type { Executor, Executors } from "../governance/run.ts";
import { createSubscription, deleteSubscription, findVisibleSubscription, refuseDestinationChange, replayDeliveries, replayDeliveriesInput, retryDelivery, sendTestNotification, subscriptionInput, subscriptionPatch, SubscriptionInvalid, updateSubscription } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

export function eventExecutors(write: Write, config: EventsConfig): Executors {
  return {
    // The signing secret belongs to the shop, so the subscribe answer does not carry it: whoever may call this (any staff role, an agent, the person
    // who approves an agent's request) must not learn it. An owner reads it from GET /webhooks/signing-secret.
    // Whether the caller may read personal data is recorded now: a subscription an agent made without customer_pii is sent every body with the personal fields emptied.
    "cm.webhook.subscribe": write(201, async (tx, org, p, _request, requester) => {
      const { signingSecret: _shopWide, ...made } = await createSubscription(tx, org, config, subscriptionInput(object(p.body ?? {}, "body"), config), await actorReadsPersonalData(tx, requester));
      return made;
    }),
    // Who asked decides whether the subscription's address and filter may change and are shown in the answer (refuseDestinationChange): the requester, read when the request runs.
    "cm.webhook.update": write(200, async (tx, org, p, _request, requester) => {
      const row = await findVisibleSubscription(tx, org, String(p.id));
      if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
      const input = object(object(p.body ?? {}, "body").webhookSubscription ?? {}, "webhookSubscription");
      const reads = await actorReadsPersonalData(tx, requester);
      // Before the request is read for errors, so a refusal never names the fields of a filter its requester may not see.
      refuseDestinationChange(row, input, reads);
      return updateSubscription(tx, org, row.id, subscriptionPatch(row.topic, input, config, row, requester.kind === "person" && reads), reads);
    }),
    "cm.webhook.send_test": (async (ctx, p) => {
      const row = await findVisibleSubscription(ctx.db, ctx.orgId, String(p.id));
      if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
      return { status: 200, body: await sendTestNotification(ctx.db, config, ctx.orgId, row, { reveal: await actorReadsPersonalData(ctx.db, ctx.requester) }) };
    }) satisfies Executor,
    "cm.webhook.retry_delivery": write(200, async (tx, org, p) => {
      const row = await findVisibleSubscription(tx, org, String(p.id));
      if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
      return retryDelivery(tx, org, row.id, String(p.eventId));
    }),
    "cm.webhook.replay_deliveries": write(200, async (tx, org, p) => {
      const row = await findVisibleSubscription(tx, org, String(p.id));
      if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
      return replayDeliveries(tx, org, row.id, replayDeliveriesInput(object(p.body ?? {}, "body")));
    }),
    "cm.webhook.unsubscribe": write(200, async (tx, org, p) => {
      const row = await findVisibleSubscription(tx, org, String(p.id));
      if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
      return deleteSubscription(tx, org, row.id);
    }),
  };
}
