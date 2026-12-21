import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, gt, ne, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { object, readers } from "../admin/input.ts";
import { cartGid, writeCart } from "../cart/cart.ts";
import { normalizePhone } from "../customer/profile-input.ts";
import { recordSmsConsentIn } from "../customer/sms-consent.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import { carts, checkouts, customerConsents, customers, orders, outbox } from "../db/schema.ts";
import { gid } from "../format.ts";
import { readBoundedText } from "../http/body.ts";
import { readCheckoutBlocks } from "../shop/checkout-blocks.ts";
import { shopSettings } from "../shop/settings.ts";
import { identifier, surveyOptions, surveyPlain } from "./blocks.ts";
import { clarifyProof, readAction, type SurveyAction } from "./block-actions.ts";
import { postProvider, providerSecret, registeredProvider, type ProviderKeys } from "./block-provider.ts";
import type { CheckoutDeps } from "./config.ts";
import { blockCheckoutOrigin, checkoutLink } from "./origin.ts";

function smsPhone(value: string, country: string) {
  const digits = value.trim().replace(/[\s().-]/g, "");
  const national = ["US", "CA"].includes(country) && /^\d{10}$/.test(digits);
  return normalizePhone(national ? "+1" + digits : digits);
}

/** Start of the customer's current continuous SMS subscription (ignoring opt-in level updates while subscribed). */
async function smsSubscriptionEpochStart(tx: Tx, orgId: string, customerId: string, fallback: Date | null): Promise<Date | null> {
  const smsHistory = and(
    eq(customerConsents.orgId, orgId),
    eq(customerConsents.customerId, customerId),
    eq(customerConsents.channel, "sms"),
  );
  const [lastNonSubscribed] = await tx.select({ consentedAt: customerConsents.consentedAt, id: customerConsents.id })
    .from(customerConsents)
    .where(and(smsHistory, ne(customerConsents.state, "subscribed")))
    .orderBy(desc(customerConsents.consentedAt), desc(customerConsents.id))
    .limit(1);
  const [epochStart] = await tx.select({ consentedAt: customerConsents.consentedAt })
    .from(customerConsents)
    .where(and(
      smsHistory,
      eq(customerConsents.state, "subscribed"),
      lastNonSubscribed
        ? or(
            gt(customerConsents.consentedAt, lastNonSubscribed.consentedAt),
            and(eq(customerConsents.consentedAt, lastNonSubscribed.consentedAt), gt(customerConsents.id, lastNonSubscribed.id)),
          )
        : undefined,
    ))
    .orderBy(asc(customerConsents.consentedAt), asc(customerConsents.id))
    .limit(1);
  return epochStart?.consentedAt ?? fallback;
}

function answerText(value: unknown, field: string) {
  const text = readers.nonempty(value, field).trim();
  if (text.length > 280 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text.replace(/[\r\n\t]/g, ""))) throw new Error("Invalid survey text");
  return text;
}

function surveyAnswer(action: SurveyAction, body: Record<string, unknown>) {
  const { proof, sessionId, ...input } = body;
  const { fields, optional, int32 } = readers;
  const option = (value: unknown, field: string) => {
    const key = identifier(value, field);
    if (action.optionKeys?.includes(key) || (action.type === "survey" && action.allowOther && key === "other")) return key;
    throw new Error("Invalid option");
  };
  if (action.type === "survey_clarify") {
    const answer = fields(input, { selectedOptionKey: optional(option), freeText: optional(answerText) });
    if (answer.freeText && !action.allowFreeText) return;
    if (answer.selectedOptionKey || answer.freeText) return answer;
    return;
  }
  const { submitDeltaMs, ...values } = input;
  const elapsed = optional(int32)(submitDeltaMs, "submitDeltaMs");
  if (elapsed !== undefined && elapsed > 86_400_000) return;
  const base = { subtotal: action.subtotal, currencyCode: action.currencyCode, submitDeltaMs: elapsed };
  switch (action.questionType) {
    case "single_choice": {
      const answer = fields(values, { selectedOptionKey: option, otherText: optional(answerText) });
      if (answer.otherText && (!action.allowOther || answer.selectedOptionKey !== "other")) return;
      return { ...base, ...answer };
    }
    case "multi_response": {
      const answer = fields(values, { selectedOptionKeys: readers.list(option), otherText: optional(answerText) });
      const keys = answer.selectedOptionKeys;
      if (!keys.length || keys.length > (action.maxSelections ?? 21) || new Set(keys).size !== keys.length) return;
      if (answer.otherText && (!action.allowOther || !keys.includes("other"))) return;
      return { ...base, ...answer };
    }
    case "nps": {
      const { npsScore } = fields(values, { npsScore: int32 });
      if (npsScore <= 10) return { ...base, npsScore };
      return;
    }
    case "date": {
      const { dateAnswer } = fields(values, { dateAnswer: readers.text });
      if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(dateAnswer)) return;
      const date = new Date(dateAnswer);
      if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === dateAnswer) return { ...base, dateAnswer };
      return;
    }
    case "open_ended":
      return { ...base, ...fields(values, { freeText: answerText }) };
  }
}

function surveyResult(raw: unknown, action: SurveyAction, key: string) {
  const result = object(raw, "response");
  if (action.type === "survey_clarify") {
    if ((result.status !== "recorded" && result.status !== "already_recorded") ||
        result.orderId !== action.orderId || result.surveyKey !== action.surveyKey) throw new Error("Invalid clarification");
    return { saved: true, clarified: true };
  }
  if (result.status !== "recorded") throw new Error("Invalid submission");
  const alreadySubmitted = readers.bool(result.alreadySubmitted, "alreadySubmitted");
  const incentive = result.incentive === undefined ? undefined : object(result.incentive, "incentive");
  const saved = {
    saved: true, alreadySubmitted,
    incentive: incentive && {
      couponCode: surveyPlain(incentive.couponCode, 64, "couponCode"),
      ...(incentive.label === undefined ? {} : { label: surveyPlain(incentive.label, 120, "label") }),
    },
  };
  if (result.followUp === undefined) return saved;
  const followUp = readers.fields(object(result.followUp, "followUp"), {
    parentOptionKey: identifier, prompt: (value, field) => surveyPlain(value, 200, field),
    allowFreeText: readers.bool, options: readers.optional((value, field) => surveyOptions(value, 1, field)),
  });
  if (!followUp.options && !followUp.allowFreeText) throw new Error("Empty clarification");
  return { ...saved, followUp: { ...followUp, proof: clarifyProof(action, followUp, key) } };
}

export async function submitBlock(c: Context, db: Db, deps: CheckoutDeps & { transport?: typeof fetch }, hostOrgId?: string, appKeys?: ProviderKeys) {
  const appKey = appKeys?.key;
  c.header("Cache-Control", "no-store");
  const deny = () => c.json({ error: "This action is no longer available." }, 403);
  if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return deny();
  const raw = await readBoundedText(c.req.raw, 8192);
  if (!raw) return deny();
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return deny(); }
  const action = readAction(body?.proof, deps.statusLinkSecret ?? appKey);
  const session = body?.sessionId;
  if (!action || typeof session !== "string" || !session || session.length > 255) return deny();
  const { orgId, checkoutId, thanks } = action;
  if ((deps.paymentsShop && orgId !== deps.paymentsShop) || (hostOrgId && orgId !== hostOrgId)) return deny();
  const origin = blockCheckoutOrigin(c.req.raw, shopSettings(orgId).urls);
  if (!origin) return deny();
  // The receipt script only opens same-origin checkout links. Reject before creating a cart it cannot open.
  if (thanks && action.type === "offer" && origin !== c.req.header("Origin")) return deny();
  return boundTo(orgId, async () => {
    const [row] = await db.select({ cartId: carts.id, token: carts.token, hash: carts.keySha256, agent: checkouts.agentSource })
      .from(checkouts).innerJoin(carts, and(eq(carts.orgId, orgId), eq(carts.id, checkouts.cartId)))
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), eq(checkouts.stripeSessionId, session),
        eq(checkouts.status, thanks ? "completed" : "open")));
    if (!row || row.agent) return deny();
    const settings = await readCheckoutBlocks(db, orgId);
    const block = settings.blocks.find(b => b.enabled && b.id === action.blockId);
    if (!block || settings.version !== action.version) return deny();
    const app = "source" in block ? await registeredProvider(db, orgId, block) : undefined;
    if ("source" in block && !app) return deny();

    if (action.type === "survey" || action.type === "survey_clarify") {
      const proofKey = deps.statusLinkSecret ?? appKey;
      if (!thanks || block.slot !== "thank_you_after_details" || !app || !proofKey || !appKeys || !providerSecret(appKeys, orgId, app)) return deny();
      const [order] = await db.select({ legacyId: orders.legacyId }).from(orders)
        .where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkoutId), eq(orders.financialStatus, "paid")));
      if (!order || gid("Order", order.legacyId) !== action.orderId) return deny();
      let answer;
      try { answer = surveyAnswer(action, body); } catch { return deny(); }
      if (!answer) return deny();
      const path = action.type === "survey" ? "/v1/surveys/commerce-submit" : "/v1/surveys/commerce-clarify";
      try {
        const response = await postProvider(app, orgId, appKeys, new URL(path, app.appUrl).href, {
          orderId: action.orderId, surveyKey: action.surveyKey, ...answer,
        }, 5_000, deps.transport, { requireSignature: true });
        return c.json(surveyResult(response, action, proofKey));
      } catch {
        return c.json({ error: "Could not save your feedback. Please try again." }, 502);
      }
    }

    if (action.type === "offer") {
      if (!thanks && (body.token !== row.token || typeof body.key !== "string" ||
          createHash("sha256").update(body.key).digest("hex") !== row.hash)) return deny();
      const line = { merchandiseId: action.merchandiseId, quantity: 1, attributes: action.attributes };
      const context = { db, orgId, language: null, country: action.country };
      const result = thanks
        ? await writeCart(context, { kind: "create", input: { lines: [line] } }, undefined, action)
        : await writeCart(context, { kind: "add", lines: [line] }, cartGid({ token: row.token, key: String(body.key) }), action);
      if (!result.cart) return c.json({ error: "Refresh to see the current price and availability." }, 409);
      // A completed order is immutable. Thank-you offers start a distinct checkout.
      return c.json({ checkoutUrl: checkoutLink(origin, result.cart.credentials.token, result.cart.credentials.key) });
    }

    if (!thanks || body.consent !== true || typeof body.phone !== "string" || body.phone.length > 32) return deny();
    const phone = smsPhone(body.phone, action.defaultCountry);
    if (!phone) return c.json({ error: "Include your country code, starting with +." }, 422);
    const saved = await withTx(db, async tx => {
      const [order] = await tx.select({ customerId: orders.customerId, placedAt: orders.placedAt }).from(orders)
        .where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkoutId), eq(orders.financialStatus, "paid")));
      if (!order?.customerId) return false;
      const where = and(eq(customers.orgId, orgId), eq(customers.id, order.customerId));
      const [customer] = await tx.select().from(customers).where(where).for("update");
      if (!customer || customer.redactedAt) return false;
      if (customer.phone && smsPhone(customer.phone, action.defaultCountry) !== phone) return false;
      const subscribed = customer.smsMarketingState === "subscribed";
      // A replay of an old receipt must not undo a subsequent unsubscribe.
      if (!subscribed && customer.smsConsentAt && customer.smsConsentAt >= order.placedAt) return false;
      if (customer.phone !== phone) await tx.update(customers).set({ phone }).where(where);
      const now = new Date();
      if (!subscribed) {
        await recordSmsConsentIn(tx, orgId, customer.id, {
          state: "SUBSCRIBED", optInLevel: "SINGLE_OPT_IN", consentUpdatedAt: now,
        }, "checkout", now);
      } else {
        // The customer lock serializes retries. A list opt-in is separate from global consent,
        // and only an assignment since the current continuous subscription epoch began counts.
        const epochStart = await smsSubscriptionEpochStart(tx, orgId, customer.id, customer.smsConsentAt);
        const [assigned] = await tx.select({ id: outbox.id }).from(outbox).where(and(
          eq(outbox.orgId, orgId), eq(outbox.topic, "marketing/sms_opt_in"),
          sql`${outbox.subjectCustomerIds} @> array[${customer.id}]::uuid[]`,
          sql`${outbox.payload}->>'customer_id' = ${customer.id}`,
          sql`${outbox.payload}->>'list_key' = ${action.listKey}`,
          epochStart ? sql`${outbox.payload}->>'consented_at' >= ${epochStart.toISOString()}` : undefined,
        )).limit(1);
        if (assigned) return true;
      }
      await tx.insert(outbox).values({
        orgId, id: randomUUIDv7(), topic: "marketing/sms_opt_in",
        payload: { customer_id: customer.id, list_key: action.listKey, consented_at: now.toISOString() },
      });
      return true;
    }, { orgId });
    return saved ? c.json({ saved: true }) : c.json({ error: "Update your phone or preferences in your account." }, 409);
  });
}
