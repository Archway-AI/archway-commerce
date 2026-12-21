// `Image` fields that build URLs: url(transform:), the deprecated transformedSrc(...), src and originalSrc. One set of resolvers serves
// the Storefront API, the Admin GraphQL API and the Customer Account API, so `Image.url(transform:)` means the same thing in all three.
// A transform goes through the shop's image transform port (src/storage/config.ts); without one, the stored URL comes back unchanged.
import { GraphQLError } from "graphql";
import type { Ctx, ResolverMap } from "../context.ts";
import type { Db } from "../db/client.ts";
import { loadShopSettings } from "../shop/settings.ts";
import { imageTransformFor } from "./config.ts";
import { ImageTransformError, parseImageTransform, transformedUrl } from "./transform.ts";
import type { ImageTransformPort } from "./transform.ts";

type ImageParent = { url: string };
type TransformArgs = Parameters<typeof parseImageTransform>[0];
// The parent is any: each API types its resolver maps loosely, and every Image node it builds carries the stored `url`.
type Resolver<C> = (image: any, args: any, ctx: C) => string | Promise<string>;
export type ImageUrlResolvers<C> = { url: Resolver<C>; transformedSrc: Resolver<C>; src: Resolver<C>; originalSrc: Resolver<C> };

/**
 * The URL fields of `Image` for an API whose request context is `C`. `portFor` is asked at most once per request, and only when a
 * transform is asked: a query without one never reads the shop's settings. An out-of-range input is a `BAD_USER_INPUT` error.
 */
export function imageUrlResolvers<C extends object>(portFor: (ctx: C) => Promise<ImageTransformPort>): ImageUrlResolvers<C> {
  const perRequest = new WeakMap<C, Promise<ImageTransformPort>>();
  const port = (ctx: C): Promise<ImageTransformPort> => {
    let pending = perRequest.get(ctx);
    if (!pending) perRequest.set(ctx, pending = portFor(ctx));
    return pending;
  };
  const resized = async (image: ImageParent, args: TransformArgs, ctx: C): Promise<string> => {
    let resize;
    try {
      resize = parseImageTransform(args);
    } catch (error) {
      if (error instanceof ImageTransformError) throw new GraphQLError(error.message, { extensions: { code: "BAD_USER_INPUT" } });
      throw error;
    }
    return resize ? transformedUrl(await port(ctx), image.url, resize) : image.url;
  };
  return {
    url: (image: ImageParent, args: { transform?: TransformArgs }, ctx) => resized(image, args?.transform, ctx),
    transformedSrc: (image: ImageParent, args: TransformArgs, ctx) => resized(image, args, ctx),
    src: (image: ImageParent) => image.url,
    originalSrc: (image: ImageParent) => image.url,
  };
}

/** The shop's own transform port, from its media settings or the deployment's. */
export const shopImageTransform = (db: Db, orgId: string): Promise<ImageTransformPort> =>
  loadShopSettings(db, orgId).then((s) => imageTransformFor(s.media, process.env));

export const imageResolvers: ResolverMap = {
  Image: imageUrlResolvers<Ctx>((ctx) => shopImageTransform(ctx.db, ctx.orgId)),
};
