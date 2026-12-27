import assert from "node:assert/strict";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { ADMIN_TOKEN, type Json, type OrderWorld } from "../orders/test-support.ts";

// Run the Shopify client against the in-process shop with real approval and replay headers.
export function returnClient(world: () => OrderWorld) {
  return async function gql(query: string, variables: Json, key?: string, token = ADMIN_TOKEN, hold = false) {
    const client = createAdminApiClient({
      storeDomain: "archway-test.myshopify.com", accessToken: token, apiVersion: "2026-10",
      customFetchApi: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (key) headers.set("idempotency-key", key);
        if (hold) headers.set("x-archway-approval", "required");
        return world().app.request(new URL(url.toString()).pathname, { ...init, headers });
      },
    });
    const response = await client.request<Json>(query, { variables });
    assert.equal(response.errors, undefined, JSON.stringify(response.errors));
    return response.data!;
  };
}
