import { catalogProxy } from "../../../../../lib/inv/catalog-proxy.ts";

export const { GET, POST, PATCH, PUT, DELETE } = catalogProxy("collections");
