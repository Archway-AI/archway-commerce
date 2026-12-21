import { inboundGid } from "../format.ts";

/** Leave non-category inputs intact so callers can reject them under their own bare ID rules. */
export const categoryIdOf = (id: string) => /^gid:\/\/shopify\/TaxonomyCategory\/([a-zA-Z0-9-]+)$/.exec(inboundGid(id))?.[1] ?? id;
