// Everything customer accounts adds to the server, mounted once in src/server.ts.
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import type { CustomerDeps } from "./config.ts";
import { accountPortalRoutes } from "./account-portal.ts";
import { customerAccountRoutes } from "./graphql.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { oauthRoutes } from "./oauth.ts";
import { returnPortalRoutes } from "./returns-portal.ts";
import { orderStatusRoutes } from "./status.ts";

export function customerRoutes(db: Db, deps: CustomerDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  app.route("/", oauthRoutes(db, deps, limiter));
  app.route("/", customerAccountRoutes(db, deps, limiter));
  app.route("/", orderStatusRoutes(db, deps, limiter));
  app.route("/", returnPortalRoutes(db, deps, limiter));
  app.route("/", accountPortalRoutes(db, deps, limiter));
  return app;
}
