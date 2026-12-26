import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { placedShippingId } from "../events/archway-v1.ts";
import { shopperPrices } from "../orders/imported-refunds.ts";
import type { ActionName } from "../governance/actions.ts";
import { shownBody } from "../governance/run.ts";
import { subtractMinor } from "../money/money.ts";
import { isImportedOrder, type OrderRow } from "../orders/common.ts";
import {
  addCustomInput, addDiscountInput, addShippingLineInput, addVariantInput, commitInput, editCommitTerms, getSession,
  sessionView, setQuantityInput, updateDiscountInput, updateShippingLineInput,
} from "../orders/edit-session.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, isMarketOrder, moneyBag, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { findOrderByGid, orderNode, resolveNodeById } from "./queries.ts";
import { evalSearch, matchText, parseSearchQuery } from "./search.ts";

type View = Awaited<ReturnType<typeof sessionView>>;
type Line = NonNullable<View["lines"]>[number];
type Shipping = NonNullable<View["shippingLines"]>[number];
type EditAction = Extract<ActionName, `cm.order_edit.${string}`>;
type Input = { id: string };
type Money = { amount: string; currencyCode: string };
type Discount = { description?: string | null; fixedValue?: Money | null; percentValue?: number | null };
type ShippingInput = { title?: string | null; price?: Money | null };

const editor = ({ credential }: AdminGraphqlCtx) => credential.app ? "app:" + credential.app.appId : "staff:" + credential.actor.id;
const sessionNode = (id: string) => ({ __typename: "OrderEditSession", id: adminGid("OrderEditSession", id) });

function editId(raw: string, field: string, ...types: string[]) {
  for (const type of types) {
    const gid = parseTypedGid(raw, type);
    if (gid?.kind === "uuid") return gid.id;
  }
  throw new UserError(400, "Expected an ID for " + types.join(" or "), { field });
}

async function visibleSession(ctx: AdminGraphqlCtx, id: string) {
  const { order, session } = await getSession(ctx.db, ctx.orgId, id);
  const cutoff = ordersCutoff(ctx.credential);
  if (session.actor !== editor(ctx) || (cutoff && order.createdAt < cutoff) || isImportedOrder(order) || isMarketOrder(order)) {
    throw new UserError(404, "order edit session not found", { field: "id" });
  }
  return { order, session };
}

function lineNode(ctx: AdminGraphqlCtx, line: Line, currency: string) {
  return {
    id: adminGid("CalculatedLineItem", line.id), title: line.title, quantity: line.quantity,
    sku: line.sku, variantTitle: line.variantTitle || null,
    variant: () => line.variantId ? resolveNodeById(ctx, adminGid("ProductVariant", line.variantId)) : null,
    originalUnitPriceSet: moneyBag(line.listedUnitMinor ?? line.unitPriceMinor, currency),
    hasStagedLineItemDiscount: Boolean(line.discount && !line.discount.carried),
    restocking: line.restock && line.quantity < line.fromQuantity && line.variantId !== null,
  };
}

function shippingNode(line: Shipping, order: OrderRow) {
  const amount = order.taxesIncluded && line.id === placedShippingId(order.id) && line.priceMinor === order.shippingMinor.toString()
    ? shopperPrices(order).shippingMinor : line.priceMinor;
  return {
    id: adminGid("CalculatedShippingLine", line.id), title: line.title, price: moneyBag(amount, order.currency),
    stagedStatus: line.stagedStatus === "removed" ? "REMOVED" : line.stagedStatus === "added" ? "ADDED" : "NONE",
  };
}

function calculatedOrder(ctx: AdminGraphqlCtx, order: OrderRow, view: View) {
  const { lines, totals, shippingLines, currency } = view;
  if (!lines || !totals || !shippingLines) return null;
  const discounts = lines.flatMap(({ discount }) => discount && !discount.carried ? [discount] : []);
  const priced = (amount: string) => {
    if (view.tax?.status === "pending") {
      throw new GraphQLError("Recalculate tax before reading the final edit total", { extensions: { code: "TAX_RECALCULATION_REQUIRED" } });
    }
    return moneyBag(amount, currency);
  };
  const page = (items: Line[], args: PageArgs) =>
    paginate("CalculatedLineItem", items, l => l.id, args, l => lineNode(ctx, l, currency));
  return {
    __typename: "CalculatedOrder", id: adminGid("CalculatedOrder", view.id),
    originalOrder: () => orderNode(ctx, order),
    lineItems: (args: PageArgs & { query?: string | null }) => {
      const query = parseSearchQuery(args.query);
      return page(lines.filter(l => l.orderLineId && evalSearch(query, l, (item, field, op, value, prefix) => {
        if (op === "=" && (field === "sku" || field === "title")) return matchText(item[field], value, prefix);
        throw new GraphQLError("Unsupported order edit line filter", { extensions: { code: "BAD_USER_INPUT" } });
      }, (item, value, prefix) => matchText(item.title, value, prefix) || matchText(item.sku, value, prefix))), args);
    },
    addedLineItems: (args: PageArgs) => page(lines.filter(l => !l.orderLineId), args),
    addedDiscountApplications: (args: PageArgs) => paginate("CalculatedDiscountApplication", discounts, d => d.id, args, d => ({
      __typename: "CalculatedManualDiscountApplication", id: adminGid("CalculatedManualDiscountApplication", d.id), description: d.description,
    })),
    shippingLines: () => shippingLines.slice(0, 250).map(l => shippingNode(l, order)),
    subtotalLineItemsQuantity: lines.reduce((sum, l) => sum + l.quantity, 0),
    subtotalPriceSet: () => {
      if (order.taxesIncluded && view.tax?.status === "pending") return null;
      return moneyBag(totals.listedSubtotalMinor ?? subtractMinor(BigInt(totals.subtotalMinor), BigInt(totals.discountMinor)), currency);
    },
    totalPriceSet: () => priced(totals.totalMinor),
    totalOutstandingSet: () => priced(totals.balanceMinor),
  };
}

export async function resolveOrderEditNode(ctx: AdminGraphqlCtx, raw: string) {
  const gid = parseAdminGid(raw);
  if (!gid || (gid.type !== "CalculatedOrder" && gid.type !== "OrderEditSession") || parseTypedGid(raw, gid.type)?.kind !== "uuid") return null;
  try {
    const { order, session } = await visibleSession(ctx, gid.id);
    if (gid.type === "OrderEditSession") return sessionNode(session.id);
    return calculatedOrder(ctx, order, await sessionView(ctx.db, order, session));
  } catch (error) {
    if (error instanceof UserError && error.status === 404) return null;
    throw error;
  }
}

export const orderEditQueryResolvers = {
  orderEditSession: (_: unknown, { id }: Input, ctx: AdminGraphqlCtx) =>
    parseTypedGid(id, "OrderEditSession") ? resolveOrderEditNode(ctx, id) : null,
};

type StageResult = { calculatedOrder: View; addedLineId?: string; addedShippingLineId?: string; addedDiscountId?: string };

function stagePayload(ctx: AdminGraphqlCtx, order: OrderRow, stage: StageResult, lineId?: unknown) {
  const view = stage.calculatedOrder;
  const line = view.lines?.find(l => l.id === (stage.addedLineId ?? lineId));
  const shipping = view.shippingLines?.find(s => s.id === stage.addedShippingLineId);
  return {
    calculatedOrder: calculatedOrder(ctx, order, view), orderEditSession: sessionNode(view.id),
    calculatedLineItem: line && lineNode(ctx, line, view.currency),
    calculatedShippingLine: shipping && shippingNode(shipping, order),
    addedDiscountStagedChange: stage.addedDiscountId && line?.discount ? {
      id: adminGid("OrderStagedChangeAddLineItemDiscount", stage.addedDiscountId), description: line.discount.description,
    } : null,
    userErrors: [],
  };
}

const typedCodes = new Set(["INVALID", "GOVERNANCE_DENIED", "PENDING_APPROVAL"]);

function edit<T extends Input>(action: EditAction, prepare: (args: T) => Record<string, unknown>, typed = false) {
  const allowedCodes = typed ? typedCodes : undefined;
  const refused = (errors: GenericUserError[]) => ({
    userErrors: errors.map(error => {
      if (action === "cm.order_edit.begin" && error.message.includes("already being edited by")) {
        return { ...error, message: "This order already has an open edit." };
      }
      return error;
    }),
  });
  return async (_: unknown, args: T, ctx: AdminGraphqlCtx) => {
    try {
      let order: OrderRow;
      let params: Record<string, unknown>;
      if (action === "cm.order_edit.begin") {
        const target = await findOrderByGid(ctx, args.id);
        if (!target) throw new UserError(404, "Order not found", { field: "id" });
        if (isImportedOrder(target) || isMarketOrder(target)) {
          throw new UserError(409, "This API can edit only native orders in the shop currency.", { field: "id" });
        }
        order = target;
        params = { idOrNumber: order.id, body: { by: editor(ctx) } };
      } else {
        const id = editId(args.id, "id", "CalculatedOrder", "OrderEditSession");
        const found = await visibleSession(ctx, id);
        order = found.order;
        params = { id, ...prepare(args) };
        if (action === "cm.order_edit.commit") {
          const prior = await findPriorGovRequest(ctx, action);
          const terms = prior ? { balanceMinor: prior.balanceMinor, approved: prior.approved }
            : await editCommitTerms(ctx.db, order, found.session);
          const body = { by: editor(ctx), collectBalance: "later", ...params.body as object };
          commitInput(body);
          params = { id, body, ...terms };
        }
      }
      const ran = await runGoverned(ctx, action, params, { field: ["id"], allowedCodes });
      if (!ran.ok) return refused(ran.userErrors);
      ctx.memo.clear();
      if (action === "cm.order_edit.commit") {
        const fresh = await findOrderByGid(ctx, adminGid("Order", order.id));
        return { order: fresh && orderNode(ctx, fresh), successMessages: [], userErrors: [] };
      }
      return stagePayload(ctx, order, shownBody(ran.result) as StageResult, params.lineId);
    } catch (error) {
      const errors = mapWriteError(error, ["id"], allowedCodes);
      if (!errors) throw error;
      return refused(errors);
    }
  };
}

const discountId = (id: string) => editId(id, "discountApplicationId", "CalculatedManualDiscountApplication", "CalculatedDiscountApplication");
const shippingId = (id: string) => editId(id, "shippingLineId", "CalculatedShippingLine");
const lineId = (id: string) => editId(id, "lineItemId", "CalculatedLineItem");
const supplied = (input: object) => Object.fromEntries(Object.entries(input).filter(([, value]) => value != null));
const checkLocation = (locationId?: string | null) => {
  if (locationId != null) throw new UserError(400, "This edit uses the shop inventory routing rules.", { field: "locationId" });
};

export const orderEditMutationResolvers = {
  orderEditBegin: edit("cm.order_edit.begin", () => ({})),
  orderEditAddVariant: edit("cm.order_edit.add_variant", (a: Input & { variantId: string; quantity: number; allowDuplicates?: boolean; locationId?: string }) => {
    checkLocation(a.locationId);
    const ref = parseTypedGid(a.variantId, "ProductVariant");
    if (!ref) throw new UserError(400, "Expected a ProductVariant ID", { field: "variantId" });
    const body = { variantId: ref.kind === "uuid" ? ref.id : adminGid("ProductVariant", ref.legacyId), quantity: a.quantity, allowDuplicates: a.allowDuplicates ?? false };
    addVariantInput(body);
    return { body };
  }),
  orderEditAddCustomItem: edit("cm.order_edit.add_custom_item", (a: Input & { title: string; price: Money; quantity: number; requiresShipping?: boolean; taxable?: boolean; locationId?: string }) => {
    checkLocation(a.locationId);
    if (a.taxable === false) throw new UserError(400, "Per-item tax exemptions are unavailable.", { field: "taxable" });
    const body = { title: a.title, price: a.price, quantity: a.quantity, requiresShipping: a.requiresShipping ?? false };
    addCustomInput(body);
    return { body };
  }),
  orderEditSetQuantity: edit("cm.order_edit.set_quantity", (a: Input & { lineItemId: string; quantity: number; restock?: boolean }) => {
    const body = { quantity: a.quantity, restock: a.restock ?? false };
    setQuantityInput(body);
    return { lineId: lineId(a.lineItemId), body };
  }),
  orderEditAddLineItemDiscount: edit("cm.order_edit.add_discount", (a: Input & { lineItemId: string; discount: Discount }) => {
    const body = { discount: { description: "Order edit discount", ...supplied(a.discount) } };
    addDiscountInput(body);
    return { lineId: lineId(a.lineItemId), body };
  }),
  orderEditUpdateDiscount: edit("cm.order_edit.update_discount", (a: Input & { discountApplicationId: string; discount: Discount }) => {
    const body = { discount: supplied(a.discount) };
    updateDiscountInput(body);
    return { discountId: discountId(a.discountApplicationId), body };
  }, true),
  orderEditRemoveDiscount: edit("cm.order_edit.remove_discount", (a: Input & { discountApplicationId: string }) =>
    ({ discountId: discountId(a.discountApplicationId) }), true),
  orderEditAddShippingLine: edit("cm.order_edit.add_shipping_line", (a: Input & { shippingLine: ShippingInput }) => {
    const body = supplied(a.shippingLine);
    addShippingLineInput(body);
    return { body };
  }, true),
  orderEditUpdateShippingLine: edit("cm.order_edit.update_shipping_line", (a: Input & { shippingLineId: string; shippingLine: ShippingInput }) => {
    const body = supplied(a.shippingLine);
    updateShippingLineInput(body);
    return { shippingLineId: shippingId(a.shippingLineId), body, addedOnly: true };
  }, true),
  orderEditRemoveShippingLine: edit("cm.order_edit.remove_shipping_line", (a: Input & { shippingLineId: string }) =>
    ({ shippingLineId: shippingId(a.shippingLineId) }), true),
  orderEditCommit: edit("cm.order_edit.commit", (a: Input & { staffNote?: string; notifyCustomer?: boolean }) =>
    ({ body: { staffNote: a.staffNote ?? null, notifyCustomer: a.notifyCustomer ?? false } })),
};
