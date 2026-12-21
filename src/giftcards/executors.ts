// What each gift card action does when governance lets it run (src/governance/executors.ts hands this file the one-transaction write wrapper).
// Each executor reads its plain-JSON parameters and checks them again, so a stored request cannot carry what the route would have refused.
//
// A code the server generates is shown once, to the person who runs the action, and is not stored: the stored answer holds the card, never its code.
import { deliverEmailsInBackground } from "../email/deliver.ts";
import type { EmailDeps } from "../email/config.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { checkedIssuePlan, issueGiftCard, presentGiftCard, reissueRefundCode, updateGiftCard } from "./store.ts";
import { staffDisableGiftCard } from "./staff-disable.ts";

const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;

export function giftCardExecutors(write: Write, email?: EmailDeps): Executors {
  return {
    "cm.gift_card.issue": async (ctx, p) => {
      const plan = checkedIssuePlan(p.plan);
      // The projection (not the executor body) makes the answer, so a replayed request returns the stored one (REV-16).
      const issued = await write(201,
        (tx, org, _params, requestId) => issueGiftCard(tx, org, plan, ctx.requester.display, requestId, email?.statusLinkSecret),
        ({ card, code }) => ({ body: { giftCard: presentGiftCard(card), userErrors: [] }, ...(code ? { once: { giftCardCode: code } } : {}) }),
      )(ctx, p);
      if (email && plan.recipientId) void deliverEmailsInBackground(ctx.db, email);
      return issued;
    },
    "cm.giftcard.reissue_code": write(200, (tx, org, p) => reissueRefundCode(tx, org, text(p, "id"), version(p)),
      ({ card, code }) => ({ body: { giftCard: presentGiftCard(card) }, once: { giftCardCode: code } })),
    "cm.gift_card.update": write(200, (tx, org, p) => updateGiftCard(tx, org, text(p, "id"), version(p), p.patch as { note?: string | null; expiresAt?: string | null })),
    "cm.gift_card.disable": write(200, (tx, org, p) => staffDisableGiftCard(tx, org, text(p, "id"), version(p))), // a card a live hold suspended is retired for good (src/giftcards/staff-disable.ts)
  };
}
