// What the payload contract tests share: a probe that subscribes to topics of a mock shop, runs real writes and returns what Archway would have sent, and
// the comparison of a body with the topic's synthetic sample (samples.ts), which holds the keys and types of Shopify's wire contract.
//
// The comparison is on shape, never on values: the same keys at every level, and the same JSON type wherever both sides hold a value. A field the
// sample leaves null can be anything on our side; a field of ours that is null is accepted wherever the sample has a value (the shop has no data for it).
// An array is compared through its first element. A difference we keep on purpose is listed in `allow` with the reason; nothing else passes.
import assert from "node:assert/strict";
import type { OrderWorld } from "../../orders/test-support.ts";
import type { MockShop } from "../../content/test-support.ts";
import { deliverWebhooks } from "../webhooks.ts";
import type { EventsConfig } from "../webhooks.ts";
import { SAMPLES } from "./samples.ts";

type Json = unknown;
export { SAMPLES };

export type Delivered = { topic: string; body: any; raw: string; headers: Record<string, string>; url: string };

/** Subscribes to topics of a mock shop and collects what a delivery run would send. The shop must be made with `mockShop(tag, { events: config })`. */
export function webhookProbe(shop: MockShop, config: EventsConfig) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;
  const subscribed = new Set<string>();
  return {
    /** One shop-wide subscription per topic, at a made-up https address. */
    async subscribe(...topics: string[]) {
      for (const topic of topics) {
        if (subscribed.has(topic)) continue;
        const res = await shop.admin("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl: `https://probe.example.com/${topic.replace(/[^a-z_]/g, "-")}`, format: "JSON" } });
        assert.equal(res.status, 201, `subscribing to ${topic}: ${JSON.stringify(res.json)}`);
        subscribed.add(topic);
      }
    },
    /** Everything the writes since the last call queued, as it would be sent. */
    async collect(): Promise<Delivered[]> {
      await deliverWebhooks(shop.db, config, { fetch: fetcher, now: new Date(Date.now() + 1000), limit: 500 });
      return calls.splice(0).map((c) => ({ topic: c.headers["x-shopify-topic"], body: JSON.parse(c.body), raw: c.body, headers: c.headers, url: c.url }));
    },
    /** The one delivery of a topic since the last call (the test names what it expects). */
    async one(topic: string): Promise<Delivered> {
      const got = (await this.collect()).filter((d) => d.topic === topic);
      assert.equal(got.length, 1, `expected one ${topic} delivery, got ${got.length}`);
      return got[0];
    },
  };
}

const kind = (v: Json): "null" | "array" | "object" | "string" | "number" | "boolean" => (v === null ? "null" : Array.isArray(v) ? "array" : (typeof v as "object" | "string" | "number" | "boolean"));

export type Allow = {
  /** Paths (`line_items[].tax_lines`, `customer`) whose keys may differ from the sample, with the reason. Their children are not compared. */
  skip?: Record<string, string>;
  /** Paths where an empty array of ours is fine although the sample has an element, with the reason. */
  emptyOk?: Record<string, string>;
  /** Paths whose type may differ from the sample's, with the reason. */
  typeOk?: Record<string, string>;
  /** Keys we send that the sample does not have (the sample can be shorter than what Shopify sends), by path, with the reason. */
  extra?: Record<string, string>;
};

/** What differs between a body and the topic's sample, as one line each. Empty when the body has the sample's shape. */
export function shapeDifferences(topic: string, body: Json, allow: Allow = {}, sample: Json = SAMPLES[topic]): string[] {
  if (sample === undefined) return [`no sample for ${topic}`];
  const out: string[] = [];
  const walk = (ours: Json, theirs: Json, path: string) => {
    if (path in (allow.skip ?? {})) return;
    const a = kind(ours);
    const b = kind(theirs);
    if (a === "null" || b === "null") return;
    if (a !== b) { if (!(path in (allow.typeOk ?? {}))) out.push(`${path || "(body)"}: ${a} where Shopify has ${b}`); return; }
    if (a === "array") {
      const mine = ours as Json[];
      const first = (theirs as Json[])[0];
      if (first === undefined) return;
      if (!mine.length) { if (!(`${path}[]` in (allow.emptyOk ?? {})) && !(path in (allow.emptyOk ?? {}))) out.push(`${path}: empty where the sample has an element`); return; }
      for (const item of mine) walk(item, first, `${path}[]`);
      return;
    }
    if (a === "object") {
      const mine = ours as Record<string, Json>;
      const sold = theirs as Record<string, Json>;
      for (const k of Object.keys(sold)) if (!(k in mine)) out.push(`${path ? path + "." : ""}${k}: missing (Shopify sends it)`);
      for (const k of Object.keys(mine)) if (!(k in sold) && !(`${path ? path + "." : ""}${k}` in (allow.extra ?? {}))) out.push(`${path ? path + "." : ""}${k}: extra (Shopify does not send it)`);
      for (const k of Object.keys(sold)) if (k in mine) walk(mine[k], sold[k], `${path ? path + "." : ""}${k}`);
    }
  };
  walk(body, sample, "");
  return out;
}

/** Fails with the list of differences. */
export function assertMatchesSample(topic: string, body: Json, allow: Allow = {}): void {
  const diffs = shapeDifferences(topic, body, allow);
  assert.deepEqual(diffs, [], `${topic} differs from the sample payload:\n${diffs.join("\n")}`);
}

/** Open a real return against the first available shipment so the privacy and delivery tests use the same warehouse flow. */
export async function openReverseFulfillment(
  app: OrderWorld["app"], token: string, orderId: string, quantity: number,
  fees?: { restockingPercent: number; shipping: string },
) {
  const graphql = async (query: string, variables: Record<string, unknown>) => {
    const result = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ query, variables }),
    });
    const body = await result.json() as Record<string, any>;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const available = await graphql(`query($id: ID!) {
    returnableFulfillments(orderId: $id, first: 1) { nodes { returnableFulfillmentLineItems(first: 5) { nodes { quantity fulfillmentLineItem { id } } } } }
  }`, { id: orderId });
  const source = available.returnableFulfillments.nodes[0].returnableFulfillmentLineItems.nodes.find((line: { quantity: number }) => line.quantity >= quantity);
  assert.ok(source, "a shipment line must cover the requested quantity");
  const { returnCreate } = await graphql(`mutation($input: ReturnInput!) {
    returnCreate(returnInput: $input) {
      return {
        id returnShippingFees { id } returnLineItems(first: 1) { nodes { id ... on ReturnLineItem { restockingFee { id } } } }
        reverseFulfillmentOrders(first: 1) { nodes { id lineItems(first: 1) { nodes { id } } } }
      }
      userErrors { message }
    }
  }`, { input: {
    orderId,
    returnLineItems: [{ fulfillmentLineItemId: source.fulfillmentLineItem.id, quantity, returnReasonNote: "Keep this note private",
      restockingFee: fees ? { percentage: fees.restockingPercent } : undefined }],
    returnShippingFee: fees ? { amount: { amount: fees.shipping, currencyCode: "CAD" } } : undefined,
  } });
  assert.deepEqual(returnCreate.userErrors, []);
  const [reverse] = returnCreate.return.reverseFulfillmentOrders.nodes;
  const lineId = reverse.lineItems.nodes[0].id;
  const dispose = async (input: { dispositionType: string; quantity: number; locationId?: string }) => {
    const { reverseFulfillmentOrderDispose } = await graphql(`mutation($inputs: [ReverseFulfillmentOrderDisposeInput!]!) {
      reverseFulfillmentOrderDispose(dispositionInputs: $inputs) { userErrors { message } }
    }`, { inputs: [{ reverseFulfillmentOrderLineItemId: lineId, ...input }] });
    assert.deepEqual(reverseFulfillmentOrderDispose.userErrors, []);
  };
  const ship = async (tracking: { number: string; url: string }, labelUrl?: string) => {
    const { reverseDeliveryCreateWithShipping } = await graphql(`mutation($id: ID!, $tracking: ReverseDeliveryTrackingInput!, $label: ReverseDeliveryLabelInput) {
      reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId: $id, reverseDeliveryLineItems: [], trackingInput: $tracking, labelInput: $label, notifyCustomer: false) {
        reverseDelivery { id deliverable { ... on ReverseDeliveryShippingDeliverable { tracking { carrierName } } } }
        userErrors { message }
      }
    }`, { id: reverse.id, tracking, label: labelUrl ? { fileUrl: labelUrl } : null });
    assert.deepEqual(reverseDeliveryCreateWithShipping.userErrors, []);
    return reverseDeliveryCreateWithShipping.reverseDelivery;
  };
  const [first] = returnCreate.return.returnLineItems.nodes;
  const remove = async (units: number) => {
    const { removeFromReturn } = await graphql(`mutation($id: ID!, $items: [ReturnLineItemRemoveFromReturnInput!]!) {
      removeFromReturn(returnId: $id, returnLineItems: $items) { return { totalQuantity } userErrors { message } }
    }`, { id: returnCreate.return.id, items: [{ returnLineItemId: first.id, quantity: units }] });
    assert.deepEqual(removeFromReturn.userErrors, []);
    return removeFromReturn.return.totalQuantity;
  };
  return {
    returnId: returnCreate.return.id as string, returnLineId: first.id as string,
    restockingFeeId: first.restockingFee?.id, shippingFeeId: returnCreate.return.returnShippingFees[0]?.id,
    reverseId: reverse.id as string, lineId: lineId as string, dispose, ship, remove, graphql,
  };
}
