import { describe, expect, test } from "vitest";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

// Exercise each admin route with the HTTP method its screen uses.
const ADMIN_ROUTES: [string[], string][] = [
  [["countries"], "GET"],
  [["tax-exemptions"], "GET"],
  [["reports", "sales-by-product.csv"], "GET"],
  [["locations", id], "PATCH"],
  [["fulfillment-orders", id, "release-hold"], "POST"],
  [["fulfillments", id, "events"], "POST"],
  [["local-delivery", "zones", id], "PATCH"],
  [["packing-slip-template"], "PUT"],
];

describe("Admin proxy routes", () => {
  test.each(ADMIN_ROUTES)("reaches %j with %s", (path, method) => {
    expect(proxyPathProblem(path, method, "staff")).toBeNull();
  });

  test("still refuses a prefix no screen uses and keeps step 1's settings rules", () => {
    expect(proxyPathProblem(["platform"], "GET")?.status).toBe(403);
    expect(proxyPathProblem(["settings"], "GET", "agent")?.status).toBe(403);
  });
});
