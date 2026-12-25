// GET /admin/v1/orgs/:orgId/metrics?from=&to=&trafficBasis= : the traffic metrics of src/collect/metrics.ts. Read-only, so not a governed action.
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { WriteError } from "../admin/input.ts";
import { METRICS, readMetrics, readOperations, TRAFFIC_BASES } from "./metrics.ts";
import type { TrafficBasis } from "./metrics.ts";

export function registerMetricsRoutes(app: Hono, kit: AdminKit): void {
  const date = (v: string | undefined, field: string, fallback: Date) => {
    if (v === undefined) return fallback;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new WriteError(400, `${field} must be an ISO date`);
    return d;
  };
  app.get(`${kit.org}/metrics`, kit.read(async (db, orgId, c) => {
    const to = date(c.req.query("to"), "to", new Date());
    const from = date(c.req.query("from"), "from", new Date(to.getTime() - 7 * 24 * 3_600_000));
    if (from >= to) throw new WriteError(400, "from must be before to");
    const basis = c.req.query("trafficBasis");
    if (basis !== undefined && !(TRAFFIC_BASES as readonly string[]).includes(basis)) throw new WriteError(400, `trafficBasis must be one of ${TRAFFIC_BASES.join(", ")}`);
    const includeOperationsRaw = c.req.query("includeOperations");
    if (includeOperationsRaw !== undefined && includeOperationsRaw !== "true" && includeOperationsRaw !== "false") {
      throw new WriteError(400, "includeOperations must be true or false");
    }
    const includeOperations = includeOperationsRaw !== "false";
    const window = { from, to };
    const [metrics, operations] = await Promise.all([
      readMetrics(db, orgId, window, { basis: basis as TrafficBasis | undefined }),
      includeOperations ? readOperations(db, orgId, window) : Promise.resolve(undefined),
    ]);
    return { from: from.toISOString(), to: to.toISOString(), available: METRICS, metrics, ...(operations !== undefined ? { operations } : {}) };
  }));
}
