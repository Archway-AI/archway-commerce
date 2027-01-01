import { describe, expect, test } from "vitest";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

const id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

// Every engine route under locations and markets (src/locations/routes.ts, src/markets/routes.ts, the local delivery routes in src/fulfillment/routes.ts).
// The admin's screens send the first group through /api/admin; the server pages read the engine directly, so no read goes through the proxy.
const ALLOWED: [string, string[]][] = [
  ["POST", ["locations"]],
  ["PATCH", ["locations", id]],
  ["POST", ["locations", id, "deactivate"]],
  ["POST", ["locations", id, "activate"]],
  ["POST", ["locations", id, "make-default"]],
  ["PUT", ["locations", id, "local-delivery"]],
  ["POST", ["locations", id, "local-delivery", "zones"]],
  ["POST", ["markets"]],
  ["PATCH", ["markets", id]],
  ["DELETE", ["markets", id]],
  ["GET", ["markets", id, "catalog"]],
  ["PUT", ["markets", id, "catalog"]],
  ["GET", ["markets", id, "prices"]],
  ["PUT", ["markets", id, "prices"]],
  ["POST", ["markets", id, "prices", "delete"]],
];

const REFUSED: [string, string[]][] = [
  ["GET", ["locations"]],
  ["GET", ["locations", id]],
  ["GET", ["locations", id, "local-delivery"]],
  ["GET", ["markets"]],
  ["GET", ["markets", id]],
  ["DELETE", ["markets", id, "prices"]],
  ["POST", ["markets", "fake", "prices", "delete"]],
  ["GET", ["markets", "fake", "catalog"]],
  // The allowed shapes with another method, another id or a longer path.
  ["DELETE", ["locations", id]],
  ["PUT", ["locations", id, "make-default"]],
  ["POST", ["locations", "not-an-id", "activate"]],
  ["PATCH", ["markets", "fake"]],
  ["PATCH", ["locations", ":id"]],
  ["POST", ["markets", id, "activate"]],
  ["POST", ["markets", id, "local-delivery", "zones"]],
  ["POST", ["locations", id, "local-delivery"]],
  ["POST", ["locations", id, "local-delivery", "zones", id]],
  ["POST", ["locations", id, "make-default", "now"]],
];

describe("admin proxy: locations and markets", () => {
  test.each(ALLOWED)("lets a person %s %j", (method, path) => {
    expect(proxyPathProblem(path, method, "owner")).toBeNull();
    expect(proxyPathProblem(path, method, "staff")).toBeNull();
  });

  test.each(ALLOWED)("refuses an agent %s %j", (method, path) => {
    expect(proxyPathProblem(path, method, "agent")?.status).toBe(403);
  });

  test.each(REFUSED)("refuses %s %j", (method, path) => {
    expect(proxyPathProblem(path, method, "owner")?.status).toBe(403);
  });
});
