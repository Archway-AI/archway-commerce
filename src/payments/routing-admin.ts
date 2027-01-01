import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, object, UserError, uuid } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { CHECK_VIOLATION, pgError } from "../checkout/db-errors.ts";
import { withTx, type Queryable } from "../db/client.ts";
import {
  paymentAccounts as accounts, paymentMerchantAccounts as merchants,
  paymentRoutingFallbacks as fallbacks, paymentRoutingRules as rules,
} from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { personOnly, requirePerson } from "../governance/person-only.ts";
import { principalIdOf } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { acceptanceRateBps, effectiveFeeBps } from "../money/acceptance.ts";
import { assertExperimentalProviderAllowed, effectiveExperimentalEnv, withExperimentalEnv } from "./experimental.ts";
import { invalidatePaymentRoutes } from "./events.ts";
import type { PaymentProviderId } from "./port.ts";

const targetKeys = ["paymentProvider", "providerAccountId", "merchantAccountId"];
const providers: PaymentProviderId[] = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"];

function choice<T extends string>(value: unknown, field: string, values: readonly T[]): T {
  const found = values.find(v => v === value);
  if (!found) throw new UserError(400, `Invalid ${field}`, { field });
  return found;
}

function readTarget(value: unknown) {
  const target = object(value, "target");
  return {
    paymentProvider: choice(target.paymentProvider, "paymentProvider", providers),
    providerAccountId: uuid(target.providerAccountId, "providerAccountId"),
    merchantAccountId: uuid(target.merchantAccountId, "merchantAccountId"),
  };
}

function readRule(value: unknown) {
  const body = object(value, "body");
  assertKnownKeys(body, [
    ...targetKeys, "priority", "name", "currency", "shippingCountry", "billingCountry", "minTotalMinor", "maxTotalMinor",
    "channel", "paymentMethodFamily", "riskTag", "productTag", "onInactiveTarget", "fallbacks",
  ]);
  const { priority, name, fallbacks: list = [] } = body;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 1 || priority > 1000) {
    throw new UserError(400, "Priority must be an integer from 1 to 1000", { field: "priority" });
  }
  if (typeof name !== "string" || !name.trim() || name.length > 255 || name.includes("\0")) {
    throw new UserError(400, "Enter a name of up to 255 characters", { field: "name" });
  }
  const optionalText = (field: string, pattern: RegExp) => {
    const text = body[field];
    if (text == null) return null;
    if (typeof text !== "string" || !pattern.test(text)) throw new UserError(400, `Invalid ${field}`, { field });
    return text;
  };
  const amount = (field: string) => {
    const digits = optionalText(field, /^\d{1,19}$/);
    if (digits === null) return null;
    const minor = BigInt(digits);
    if (minor > 9223372036854775807n) throw new UserError(400, "Amount too large", { field });
    return minor;
  };
  const minTotalMinor = amount("minTotalMinor");
  const maxTotalMinor = amount("maxTotalMinor");
  if (minTotalMinor !== null && maxTotalMinor !== null && minTotalMinor > maxTotalMinor) {
    throw new UserError(400, "Maximum must be at least the minimum", { field: "maxTotalMinor" });
  }
  const primary = readTarget(body);
  if (!Array.isArray(list) || list.length > 2) throw new UserError(400, "Choose up to two fallbacks", { field: "fallbacks" });
  const targets = new Set([primary.merchantAccountId]);
  const alternatives = list.map((item: unknown, i) => {
    const field = `fallbacks[${i}]`;
    assertKnownKeys(object(item, field), targetKeys, field);
    const target = readTarget(item);
    if (targets.has(target.merchantAccountId)) throw new UserError(400, "Choose distinct merchant accounts", { field });
    targets.add(target.merchantAccountId);
    return { ...target, position: i + 1 };
  });
  return {
    ...primary, priority, name: name.trim(), minTotalMinor, maxTotalMinor, alternatives,
    currency: optionalText("currency", /^[A-Z]{3}$/),
    shippingCountry: optionalText("shippingCountry", /^[A-Z]{2}$/),
    billingCountry: optionalText("billingCountry", /^[A-Z]{2}$/),
    channel: body.channel == null ? null : choice(body.channel, "channel", ["checkout", "mit_renewal", "draft_order", "agent"]),
    paymentMethodFamily: body.paymentMethodFamily == null ? null : choice(body.paymentMethodFamily, "paymentMethodFamily", ["card", "wallet", "apm"]),
    riskTag: optionalText("riskTag", /^[^\0]{1,64}$/),
    productTag: optionalText("productTag", /^[^\0]{1,64}$/),
    onInactiveTarget: choice(body.onInactiveTarget ?? "skip_to_next", "onInactiveTarget", ["skip_to_next", "refuse"] as const),
  };
}

function activeTargets(db: Queryable, orgId: string) {
  return db.select({
    paymentProvider: merchants.paymentProvider, providerAccountId: merchants.providerAccountId,
    merchantAccountId: merchants.id, name: merchants.externalRef, live: accounts.live,
  }).from(merchants).innerJoin(accounts, and(eq(accounts.orgId, merchants.orgId), eq(accounts.id, merchants.providerAccountId)))
    .where(and(eq(merchants.orgId, orgId), eq(merchants.active, true), eq(accounts.accepting, true), isNull(accounts.retiredAt)))
    .orderBy(merchants.paymentProvider, merchants.externalRef);
}

function assertRoutingTargetsAllowed(
  rule: { paymentProvider: PaymentProviderId; alternatives: readonly { paymentProvider: PaymentProviderId }[] },
  env?: NodeJS.ProcessEnv,
) {
  assertExperimentalProviderAllowed(rule.paymentProvider, "paymentProvider", env);
  rule.alternatives.forEach((alt, i) =>
    assertExperimentalProviderAllowed(alt.paymentProvider, `fallbacks[${i}].paymentProvider`, env),
  );
}

export function routingExecutorsFor(env?: NodeJS.ProcessEnv): Executors {
  return {
    "cm.payments.create_routing_rule": personOnly("create a payment routing rule", async ({ db, orgId, requester }, params) => {
      const { alternatives, ...rule } = readRule(params.body);
      assertRoutingTargetsAllowed({ paymentProvider: rule.paymentProvider, alternatives }, effectiveExperimentalEnv(env));
      const id = randomUUIDv7();
      try {
        await withTx(db, async tx => {
          const active = await activeTargets(tx, orgId);
          const modes = [rule, ...alternatives].map(target => {
            const mid = active.find(t => t.merchantAccountId === target.merchantAccountId);
            if (!mid || mid.paymentProvider !== target.paymentProvider || mid.providerAccountId !== target.providerAccountId) {
              throw new UserError(409, "Choose an active merchant account accepting payments for this shop");
            }
            return mid.live;
          });
          if (new Set(modes).size > 1) throw new UserError(400, "All routing targets must be in the same mode");
          await tx.insert(rules).values({ orgId, id, ...rule, createdBy: principalIdOf(requester) });
          if (alternatives.length) await tx.insert(fallbacks).values(alternatives.map(target => ({ orgId, ruleId: id, ...target })));
        });
      } catch (error) {
        const pg = pgError(error);
        if (pg?.constraint === "cm__payment_routing_rules_priority_ux") throw new UserError(409, "This priority is already in use", { field: "priority" });
        if (pg?.code === CHECK_VIOLATION && (
          pg.constraint === "cm_payment_routing_rules_cap" || pg.constraint === "cm__payment_routing_rules_cap" ||
          ("message" in pg && typeof pg.message === "string" && /\b(?:50 active|max 50) routing rules\b/i.test(pg.message))
        )) {
          throw new UserError(409, "A shop can have at most 50 active routing rules");
        }
        throw error;
      }
      invalidatePaymentRoutes(orgId);
      return { status: 201, body: { id } };
    }),
    "cm.payments.retire_routing_rule": personOnly("retire a payment routing rule", async ({ db, orgId }, params) => {
      const id = uuid(params.ruleId, "ruleId");
      await withTx(db, async tx => {
        const [retired] = await tx.update(rules).set({ retiredAt: sql`now()` })
          .where(and(eq(rules.orgId, orgId), eq(rules.id, id), isNull(rules.retiredAt))).returning({ id: rules.id });
        if (!retired) throw new UserError(409, "No active routing rule with this ID");
      });
      invalidatePaymentRoutes(orgId);
      return { status: 200, body: { id } };
    }),
  };
}

export const routingExecutors: Executors = routingExecutorsFor();

function pageNumber(raw: string | undefined, field: string, min: number, max: number, fallback: number) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new UserError(400, `Invalid ${field}`, { field });
  return value;
}

export function registerRoutingRoutes(app: Hono, kit: AdminKit) {
  const path = `${kit.org}/payments/routing-rules`;
  app.post(
    path,
    (_c, next) => withExperimentalEnv(kit.connectEnv, next),
    kit.write("cm.payments.create_routing_rule", async (_orgId, body, c) => {
      requirePerson(credentialOf(c).actor, "create a payment routing rule");
      assertRoutingTargetsAllowed(readRule(body), kit.connectEnv);
      return { body };
    }),
  );
  app.post(`${path}/:ruleId/retire`, kit.write("cm.payments.retire_routing_rule", async (_orgId, body, c) => {
    requirePerson(credentialOf(c).actor, "retire a payment routing rule");
    assertKnownKeys(body, []);
    return { ruleId: kit.id(c, "ruleId") };
  }));
  app.get(path, kit.read(async (db, orgId, c) => {
    requirePerson(credentialOf(c).actor, "read payment routing rules");
    const [entries, targets] = await Promise.all([
      db.select({ rule: rules, fallback: fallbacks }).from(rules)
        .leftJoin(fallbacks, and(eq(fallbacks.orgId, rules.orgId), eq(fallbacks.ruleId, rules.id)))
        .where(eq(rules.orgId, orgId))
        .orderBy(sql`${rules.retiredAt} is not null`, rules.priority, rules.id, fallbacks.position),
      activeTargets(db, orgId),
    ]);
    const byRule = new Map<string, { rule: typeof rules.$inferSelect; choices: (typeof fallbacks.$inferSelect)[] }>();
    for (const { rule, fallback } of entries) {
      const group = byRule.get(rule.id) ?? { rule, choices: [] };
      if (fallback) group.choices.push(fallback);
      byRule.set(rule.id, group);
    }
    return {
      targets,
      rules: [...byRule.values()].map(({ rule, choices }) => ({
        ...rule, minTotalMinor: rule.minTotalMinor?.toString() ?? null, maxTotalMinor: rule.maxTotalMinor?.toString() ?? null,
        fallbacks: choices,
      })),
    };
  }));
  app.get(`${kit.org}/payments/acceptance`, kit.read(async (db, orgId, c) => {
    requirePerson(credentialOf(c).actor, "read payment acceptance");
    const limit = pageNumber(c.req.query("limit"), "limit", 1, 100, 50);
    const offset = pageNumber(c.req.query("offset"), "offset", 0, Number.MAX_SAFE_INTEGER - limit, 0);
    const { rows } = await db.execute(sql`
      select payment_provider as "paymentProvider", merchant_account_id as "merchantAccountId", currency, day::text as day,
             succeeded_sales as "succeededSales", failed_attempts as "failedAttempts", total_attempts as "totalAttempts",
             gross_minor::text as "grossMinor", fee_minor::text as "feeMinor"
      from base.cm__payment_acceptance_v where org_id = ${orgId}
      order by day desc, payment_provider, merchant_account_id, currency limit ${limit + 1} offset ${offset}
    `);
    return {
      rows: rows.slice(0, limit).map(row => ({
        ...row, succeededSales: Number(row.succeededSales), failedAttempts: Number(row.failedAttempts), totalAttempts: Number(row.totalAttempts),
        effectiveFeeBps: effectiveFeeBps(BigInt(String(row.feeMinor)), BigInt(String(row.grossMinor))),
        acceptanceRateBps: acceptanceRateBps(Number(row.succeededSales), Number(row.totalAttempts)),
      })),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }));
}
