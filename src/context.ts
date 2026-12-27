// Shared GraphQL context. Every lane (catalog, cart, checkout) receives this as contextValue.
import type { Db } from "./db/client.ts";

export type Ctx = {
  orgId: string;
  db: Db;
  /** The shopper's address: where the request came from, or the buyer address a storefront server reported. */
  clientIp?: string;
  /** Set when `clientIp` was reported in a header (or no address was): the address the request itself came from, which the caller cannot choose. */
  relayIp?: string;
  country: string | null;
  language: string | null;
  customerNow?: () => Date;
  /** Only the trusted receipt origin and shop scope reach Storefront resolvers. */
  completion?: { checkoutOrigin: string; paymentsShop?: string };
};

// Resolver maps are plain objects: type name -> field name -> resolver.
export type Resolver = (parent: any, args: any, ctx: Ctx, info: any) => unknown;
export type ResolverMap = Record<string, Record<string, Resolver>>;
