import { sql } from "drizzle-orm";
import { defineAction, defineModule, ModuleError } from "../../packages/sdk/index.ts";
import type { ModuleReadContext, Schema } from "../../packages/sdk/index.ts";

const pointsPerOrder = 10;
const idSchema = { type: "string" } satisfies Schema;
const pointsSchema = { type: "integer", minimum: 1, maximum: 1_000_000 } satisfies Schema;
const object = (properties: Record<string, Schema>): Schema => ({ type: "object", properties, required: Object.keys(properties) });

function inputObject(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ModuleError(400, [], "Expected an input object", "INVALID");
  return input as Record<string, unknown>;
}

function shopifyId(input: unknown, kind: "Order" | "Customer") {
  const prefix = `gid://shopify/${kind}/`;
  const id = typeof input === "string" && input.startsWith(prefix) ? input.slice(prefix.length) : "";
  if (!/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
    throw new ModuleError(400, [kind === "Order" ? "orderId" : "customerId"], `Expected a Shopify ${kind} ID`, "INVALID");
  }
  return { gid: `${prefix}${id}`, legacyId: id };
}

async function customerById({ query, orgId }: ModuleReadContext, legacyId: string) {
  const [customer] = await query<{ id: string }>(sql`
    select id from base.cm__customers where org_id = ${orgId} and legacy_id = ${legacyId} and redacted_at is null`);
  if (!customer) throw new ModuleError(404, ["customerId"], "Customer does not exist", "NOT_FOUND");
  return customer;
}

/** An order earns points while it is paid or partly refunded and not cancelled; a full refund or a cancellation ends that. */
const eligibleSql = sql`o.financial_status in ('paid', 'partially_refunded') and o.cancelled_at is null`;
const orderIdInput = (id: unknown) => ({ orderId: typeof id === "string" || typeof id === "number" ? `gid://shopify/Order/${id}` : id });

/** The loyalty events of one customer: their payloads carry the customer's Shopify gid. */
const customerEvent = (customerId: string) => sql`payload ->> 'customerId' = (
  select 'gid://shopify/Customer/' || legacy_id from base.cm__customers where id = ${customerId})`;

export const loyalty = defineModule({
  name: "loyalty",
  migrations: new URL("./migrations/", import.meta.url),
  actions: {
    earn: defineAction({
      level: 2,
      movesMoney: false,
      summary: "Award ten loyalty points for a paid order linked to a customer.",
      params: object({ orderId: idSchema }),
      parse: input => ({ order: shopifyId(inputObject(input).orderId, "Order") }),
      async execute({ orgId, query, emit }, { order: { gid: orderId, legacyId } }) {
        const [order] = await query<{ id: string; customer_id: string | null; customer_gid: string | null; eligible: boolean }>(sql`
          select o.id, c.id as customer_id, 'gid://shopify/Customer/' || c.legacy_id as customer_gid,
                 ${eligibleSql} as eligible
          from base.cm__orders o
          left join base.cm__customers c on c.org_id = o.org_id and c.id = o.customer_id and c.redacted_at is null
          where o.org_id = ${orgId} and o.legacy_id = ${legacyId}
          for update of o`);
        if (!order) throw new ModuleError(404, ["orderId"], "Order does not exist", "NOT_FOUND");
        if (!order.eligible || !order.customer_id) return { orderId, earned: 0 };
        const [award] = await query<{ points: number }>(sql`
          with earned as (
            insert into base.cm__mod_loyalty_earned_orders (org_id, order_id, customer_id, points)
            values (${orgId}, ${order.id}, ${order.customer_id}, ${pointsPerOrder}) on conflict (org_id, order_id) do nothing returning org_id
          )
          insert into base.cm__mod_loyalty_balances (org_id, customer_id, points)
          select org_id, ${order.customer_id}, ${pointsPerOrder} from earned
          on conflict (org_id, customer_id) do update set points = cm__mod_loyalty_balances.points + excluded.points
          returning points`);
        if (!award) return { orderId, earned: 0 };
        await emit("earned", { orderId, customerId: order.customer_gid, points: pointsPerOrder });
        return { orderId, earned: pointsPerOrder, points: award.points };
      },
    }),
    reverse: defineAction({
      level: 2,
      movesMoney: false,
      summary: "Take back the points a paid order earned once the order is fully refunded or cancelled. The balance never goes below zero.",
      params: object({ orderId: idSchema }),
      parse: input => ({ order: shopifyId(inputObject(input).orderId, "Order") }),
      async execute({ orgId, query, emit }, { order: { gid: orderId, legacyId } }) {
        const [order] = await query<{ id: string; customer_gid: string | null; eligible: boolean }>(sql`
          select o.id, 'gid://shopify/Customer/' || c.legacy_id as customer_gid, ${eligibleSql} as eligible
          from base.cm__orders o left join base.cm__customers c on c.org_id = o.org_id and c.id = o.customer_id
          where o.org_id = ${orgId} and o.legacy_id = ${legacyId}
          for update of o`);
        if (!order) throw new ModuleError(404, ["orderId"], "Order does not exist", "NOT_FOUND");
        if (order.eligible) return { orderId, reversed: 0 };
        // An order that was never awarded (the refund or cancel came first) has no row, and `earn` will refuse it.
        const [award] = await query<{ customer_id: string; points: number }>(sql`
          update base.cm__mod_loyalty_earned_orders set reversed_at = now()
          where org_id = ${orgId} and order_id = ${order.id} and reversed_at is null returning customer_id, points`);
        if (!award) return { orderId, reversed: 0 };
        const [balance] = await query<{ points: number }>(sql`
          update base.cm__mod_loyalty_balances set points = greatest(points - ${award.points}, 0)
          where org_id = ${orgId} and customer_id = ${award.customer_id} returning points`);
        await emit("reversed", { orderId, customerId: order.customer_gid, points: award.points });
        return { orderId, reversed: award.points, points: balance.points };
      },
    }),
    redeem: defineAction({
      level: 1,
      movesMoney: false,
      summary: "Redeem points for a non-monetary loyalty reward.",
      params: object({ customerId: idSchema, points: pointsSchema }),
      parse(input) {
        const { customerId, points } = inputObject(input);
        if (typeof points !== "number" || !Number.isInteger(points) || points < 1 || points > 1_000_000) {
          throw new ModuleError(400, ["points"], "Points must be a whole number from 1 to 1000000", "INVALID");
        }
        return { customer: shopifyId(customerId, "Customer"), points };
      },
      async execute(context, { customer: { gid: customerId, legacyId }, points }) {
        const { orgId, query, emit } = context;
        const customer = await customerById(context, legacyId);
        const [balance] = await query<{ points: number }>(sql`
          update base.cm__mod_loyalty_balances set points = points - ${points}
          where org_id = ${orgId} and customer_id = ${customer.id} and points >= ${points} returning points`);
        if (!balance) throw new ModuleError(409, ["points"], "The customer has insufficient points", "INSUFFICIENT_POINTS");
        await emit("redeemed", { customerId, points });
        return { customerId, points: balance.points };
      },
    }),
  },
  subscriptions: {
    // The refunds/create outbox row is the order's thin row, as orders/cancelled is: `id` is the order, `refundId` the refund. Shopify's REST
    // Refund record (with `order_id`) is the body a webhook subscriber gets, rendered from the records when it is sent.
    refunded_order: { topic: "refunds/create", action: "reverse", input: event => orderIdInput(inputObject(event.payload).id) },
    cancelled_order: { topic: "orders/cancelled", action: "reverse", input: event => orderIdInput(inputObject(event.payload).id) },
    paid_order: {
      topic: "orders/paid",
      action: "earn",
      input(event) {
        const orderId = inputObject(event.payload).admin_graphql_api_id;
        return { orderId };
      },
    },
  },
  reads: {
    balance: {
      summary: "Read a customer's loyalty point balance. Pass the Shopify customer ID as customerId.",
      query: object({ customerId: idSchema }),
      async read(context, args) {
        const { gid: customerId, legacyId } = shopifyId(args.customerId, "Customer");
        const { orgId, query } = context;
        const customer = await customerById(context, legacyId);
        const [balance] = await query<{ points: number }>(sql`
          select points from base.cm__mod_loyalty_balances where org_id = ${orgId} and customer_id = ${customer.id}`);
        return { customerId, points: balance?.points ?? 0 };
      },
    },
  },
  privacy: {
    async export({ orgId, customerId, query }) {
      const [balance] = await query<{ points: number }>(sql`
        select points from base.cm__mod_loyalty_balances where org_id = ${orgId} and customer_id = ${customerId}`);
      const earnedOrders = await query<{ order: string; points: number; reversed_at: Date | null }>(sql`
        select 'gid://shopify/Order/' || o.legacy_id as "order", e.points, e.reversed_at
        from base.cm__mod_loyalty_earned_orders e join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
        where e.org_id = ${orgId} and e.customer_id = ${customerId} order by o.number`);
      const events = await query<{ topic: string; payload: unknown; created_at: Date }>(sql`
        select topic, payload, created_at from base.cm__outbox
        where org_id = ${orgId} and topic like 'loyalty/%' and ${customerEvent(customerId)} order by created_at, id`);
      return {
        points: balance?.points ?? 0,
        earnedOrders: earnedOrders.map(row => ({ orderId: row.order, points: row.points, reversedAt: row.reversed_at && new Date(row.reversed_at).toISOString() })),
        events: events.map(row => ({ topic: row.topic, payload: row.payload, at: new Date(row.created_at).toISOString() })),
      };
    },
    async redact({ orgId, customerId, query }) {
      await query(sql`delete from base.cm__mod_loyalty_earned_orders where org_id = ${orgId} and customer_id = ${customerId}`);
      await query(sql`delete from base.cm__mod_loyalty_balances where org_id = ${orgId} and customer_id = ${customerId}`);
      // The event keeps its topic and time; what it says about the person goes, and a queued delivery is closed.
      await query(sql`
        update base.cm__outbox set payload = jsonb_build_object('redacted', true),
          delivered_at = coalesce(delivered_at, now()), last_error = case when delivered_at is null then 'customer redacted' else last_error end
        where org_id = ${orgId} and topic like 'loyalty/%' and ${customerEvent(customerId)}`);
    },
  },
  events: {
    earned: { description: "A paid order earned loyalty points.", payload: object({ orderId: idSchema, customerId: idSchema, points: pointsSchema }), emittedBy: ["earn"] },
    reversed: { description: "A refunded or cancelled order gave its loyalty points back.", payload: object({ orderId: idSchema, customerId: idSchema, points: pointsSchema }), emittedBy: ["reverse"] },
    redeemed: { description: "A customer redeemed loyalty points.", payload: object({ customerId: idSchema, points: pointsSchema }), emittedBy: ["redeem"] },
  },
});
