import { notFound } from "next/navigation";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { SessionData } from "../../../../../lib/session.ts";
import { FALLBACK_API_VERSION, plainWebhookError } from "./model.ts";
import type { CatalogueResponse, CatalogueTopic, DeliveriesResponse, DeliveryView, SubscriptionResponse, SubscriptionsResponse, SubscriptionView } from "./model.ts";

export type Loaded = { subscriptions: SubscriptionView[]; topics: CatalogueTopic[]; apiVersion: string; error: string | null };

/** The subscriptions and the topic catalogue, read together. A failed read comes back as a plain sentence, not as a thrown error. */
export async function loadWebhooks(session: SessionData): Promise<Loaded> {
  const [listRes, catalogueRes] = await Promise.all([
    engineOrgFetch<SubscriptionsResponse>(session, "/webhooks"),
    engineOrgFetch<CatalogueResponse>(session, "/events/catalogue"),
  ]);
  const topics = catalogueRes.ok ? catalogueRes.data.topics : [];
  const apiVersion = catalogueRes.ok ? catalogueRes.data.version : FALLBACK_API_VERSION;
  if (!listRes.ok) return { subscriptions: [], topics, apiVersion, error: plainWebhookError(listRes.status, listRes.error) };
  return { subscriptions: listRes.data.webhookSubscriptions, topics, apiVersion, error: null };
}

export type LoadedDetail = { subscription: SubscriptionView; deliveries: DeliveryView[]; deliveriesError: string | null; topics: CatalogueTopic[]; apiVersion: string };

export async function loadWebhook(session: SessionData, number: string): Promise<LoadedDetail> {
  const [subRes, deliveriesRes, catalogueRes] = await Promise.all([
    engineOrgFetch<SubscriptionResponse>(session, `/webhooks/${number}`),
    engineOrgFetch<DeliveriesResponse>(session, `/webhooks/${number}/deliveries`),
    engineOrgFetch<CatalogueResponse>(session, "/events/catalogue"),
  ]);
  if (!subRes.ok) {
    if (subRes.status === 404) notFound();
    throw new Error(plainWebhookError(subRes.status, subRes.error));
  }
  return {
    subscription: subRes.data.webhookSubscription,
    deliveries: deliveriesRes.ok ? deliveriesRes.data.deliveries : [],
    deliveriesError: deliveriesRes.ok ? null : plainWebhookError(deliveriesRes.status, deliveriesRes.error),
    topics: catalogueRes.ok ? catalogueRes.data.topics : [],
    apiVersion: catalogueRes.ok ? catalogueRes.data.version : FALLBACK_API_VERSION,
  };
}
