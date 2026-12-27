import { assertKnownKeys, type Fields, UserError, WriteError } from "../admin/input.ts";
import { discountInput } from "../admin/pricing-input.ts";
import { getDiscount } from "../admin/pricing.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { automaticNode } from "./automatic-discounts.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import {
  DISCOUNT_CODES, discountErrors, discountItems, discountNodeOf, discountReceipt, discountTerms, getTargets, percentOff,
  type DiscountInput, type DiscountView, type ItemInput, type Targets,
} from "./discount-metafields.ts";
import { parseMoneyToMinor, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { checkInputSize } from "./paging.ts";
import { loadShopRow } from "./queries.ts";

type Destination = {
  all?: boolean | null;
  countries?: { add?: string[] | null; remove?: string[] | null } | null;
};
type ShippingInput = DiscountInput & { destination?: Destination | null; maximumShippingPrice?: unknown };
type BxgyInput = DiscountInput & {
  customerBuys?: {
    value?: { quantity?: unknown } | null;
    items?: ItemInput;
  } | null;
  customerGets?: {
    value?: { discountOnQuantity?: {
      quantity?: unknown;
      effect?: { percentage?: number | null; amount?: unknown } | null;
    } | null } | null;
  } | null;
};

function countries(destination: Destination | null, path: string[], current?: DiscountView) {
  if (destination?.all === true && !destination.countries) return [];
  const { add, remove } = destination?.countries ?? {};
  if (destination?.all || (!add?.length && !remove?.length)) {
    throw new UserError(400, "Choose all countries or specify a country change", { field: path });
  }
  checkInputSize("destination.countries.add", add?.length ?? 0);
  checkInputSize("destination.countries.remove", remove?.length ?? 0);
  const adding = new Set(add);
  const selected = new Set(current?.countries);
  for (const [index, country] of (remove ?? []).entries()) {
    if (adding.has(country) || !selected.delete(country)) {
      throw new UserError(400, "Remove only a selected country without adding it back", { field: [...path, "countries", "remove", String(index)] });
    }
  }
  for (const country of adding) selected.add(country);
  if (!selected.size) throw new UserError(400, "Keep a country or explicitly select all countries", { field: path });
  return [...selected];
}

async function shippingTerms(ctx: AdminGraphqlCtx, input: ShippingInput, path: string[], body: Fields, current?: DiscountView) {
  if (!current || input.destination !== undefined) {
    body.countries = countries(input.destination ?? null, [...path, "destination"], current);
  }
  if (input.maximumShippingPrice === null) body.maxShippingMinor = null;
  else if (input.maximumShippingPrice !== undefined) {
    const currency = (await loadShopRow(ctx))!.currency.trim();
    const price = parseMoneyToMinor(input.maximumShippingPrice, currency);
    if (price == null || price <= 0n) {
      throw new UserError(400, "Enter a positive shipping price", { field: [...path, "maximumShippingPrice"] });
    }
    body.currency = currency;
    body.maxShippingMinor = price.toString();
  }
  if (current?.currency && body.currency && current.currency.trim() !== body.currency) {
    throw new UserError(400, "Discount currency differs from the shop currency", { field: path });
  }
}

function quantity(value: unknown, field: string[]) {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > 2147483647) {
    throw new UserError(400, "Provide a positive whole quantity up to 2147483647", { field });
  }
  return Number(value);
}

async function selection(ctx: AdminGraphqlCtx, items: ItemInput, field: string[], current?: Targets): Promise<Targets> {
  if (!items && current) return current;
  if (!items) throw new UserError(400, "Provide the qualifying and discounted items", { field });
  const { appliesTo, productIds = [], collectionIds = [] } = await discountItems(ctx, items, field, current);
  return { appliesTo, productIds, collectionIds };
}

function ids(targets: Targets) {
  return new Set(targets.appliesTo === "products" ? targets.productIds : targets.collectionIds);
}

async function bxgyTerms(ctx: AdminGraphqlCtx, input: BxgyInput, path: string[], body: Fields, current?: DiscountView) {
  const { customerBuys: buy, customerGets: get } = input;
  const buyPath = [...path, "customerBuys"];
  const getPath = [...path, "customerGets"];
  for (const [side, field] of [[buy, buyPath], [get, getPath]] as const) {
    if (current && side === undefined) continue;
    if (!side || side.items === null || (!side.items && (!current || !side.value))) {
      throw new UserError(400, "Provide the qualifying and discounted items", { field: [...field, "items"] });
    }
  }
  if (!current || buy?.value !== undefined) {
    body.buyQuantity = quantity(buy?.value?.quantity, [...buyPath, "value", "quantity"]);
  }
  if (get) assertKnownKeys(get, ["items", "value"], getPath.join("."));
  if (!current || get?.value !== undefined) {
    const valuePath = [...getPath, "value", "discountOnQuantity"];
    if (get?.value) assertKnownKeys(get.value, ["discountOnQuantity"], [...getPath, "value"].join("."));
    const reward = get?.value?.discountOnQuantity;
    body.getQuantity = quantity(reward?.quantity, [...valuePath, "quantity"]);
    if (reward?.effect?.percentage == null || reward.effect.amount != null) {
      throw new UserError(400, "Specify a percentage reward", { field: [...valuePath, "effect"] });
    }
    body.percentOff = percentOff(reward.effect.percentage, [...valuePath, "effect", "percentage"]);
  }
  if (!buy?.items && !get?.items) return;
  const purchases = await selection(ctx, buy?.items, [...buyPath, "items"], current);
  const rewards = await selection(ctx, get?.items, [...getPath, "items"], current && getTargets(current));
  const buyIds = ids(purchases);
  const getIds = ids(rewards);
  const common = [...buyIds].filter((id) => getIds.has(id)).length;
  // A partially overlapping pool could let a unit count toward its own reward.
  const same = purchases.appliesTo === rewards.appliesTo && common === buyIds.size && common === getIds.size;
  const disjoint = purchases.appliesTo === "products" && rewards.appliesTo === "products" && !common;
  if (!same && !disjoint) {
    throw new UserError(400, "Choose identical groups or two non-overlapping product lists", { field: [...getPath, "items"] });
  }
  if (buy?.items) Object.assign(body, purchases);
  body.getAppliesTo = rewards.appliesTo;
  body.getProductIds = rewards.productIds;
  body.getCollectionIds = rewards.collectionIds;
}

const offers = {
  freeShippingAutomaticDiscount: { method: "automatic", kind: "free_shipping" },
  freeShippingCodeDiscount: { method: "code", kind: "free_shipping" },
  automaticBxgyDiscount: { method: "automatic", kind: "buy_x_get_y" },
  bxgyCodeDiscount: { method: "code", kind: "buy_x_get_y" },
} as const;
type Offer = keyof typeof offers;
type Args = { id?: string } & Partial<Record<Offer, ShippingInput & BxgyInput>>;

async function plan(ctx: AdminGraphqlCtx, key: Offer, args: Args) {
  const { kind, method } = offers[key];
  const type = method === "automatic" ? "DiscountAutomaticNode" : "DiscountCodeNode";
  let current: DiscountView | undefined;
  if (args.id !== undefined) {
    const parsed = parseTypedGid(args.id, type);
    if (parsed?.kind !== "uuid") throw new UserError(400, "Expected a matching discount ID", { field: "id" });
    current = await getDiscount(ctx.db, ctx.orgId, parsed.id);
    if (current.method !== method || current.kind !== kind) throw new UserError(404, "Discount not found", { field: "id" });
  }
  const input = args[key]!;
  const body = await discountTerms(ctx, input, method, [key], current);
  if (kind === "free_shipping") await shippingTerms(ctx, input, [key], body, current);
  else await bxgyTerms(ctx, input, [key], body, current);
  if (!current) body.kind = kind;
  if (!Object.values(body).some((v) => v !== undefined)) throw new UserError(400, "Provide a discount change", { field: [key] });
  discountInput(body);
  return current ? { id: current.id, expectedVersion: current.version, body } : { body };
}

function mutation(key: Offer) {
  const automatic = offers[key].method === "automatic";
  const result = automatic ? "automaticDiscountNode" : "codeDiscountNode";
  const field = [key];
  const failure = (errors: GenericUserError[]) => ({ [result]: null, userErrors: discountErrors(errors, field) });
  return async (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const action = args.id === undefined ? "cm.discount.create" : "cm.discount.update";
    try {
      const graphqlDigest = paramsDigest({ key, args });
      const prior = await findPriorGovRequest(ctx, action);
      const params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await plan(ctx, key, args) };
      const done = await runGoverned(ctx, action, params, { field, allowedCodes: DISCOUNT_CODES });
      if (!done.ok) return failure(done.userErrors);
      const saved = discountReceipt(done);
      return { [result]: automatic ? automaticNode(saved) : discountNodeOf(saved), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, error instanceof WriteError && error.status === 404 ? ["id"] : field, DISCOUNT_CODES);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const offerMutationResolvers = {
  discountCodeFreeShippingCreate: mutation("freeShippingCodeDiscount"),
  discountCodeFreeShippingUpdate: mutation("freeShippingCodeDiscount"),
  discountAutomaticFreeShippingCreate: mutation("freeShippingAutomaticDiscount"),
  discountAutomaticFreeShippingUpdate: mutation("freeShippingAutomaticDiscount"),
  discountCodeBxgyCreate: mutation("bxgyCodeDiscount"),
  discountCodeBxgyUpdate: mutation("bxgyCodeDiscount"),
  discountAutomaticBxgyCreate: mutation("automaticBxgyDiscount"),
  discountAutomaticBxgyUpdate: mutation("automaticBxgyDiscount"),
};
