// From a tool call to the admin API request it stands for. The operator manifest gives each write tool the action's parameters as its input
// schema (what the ledger and approvals show), and the route it asks through. The route reads the Shopify-shaped fields from its body and the
// ids from its path, so this turns one into the other, the same way for every tool. The few actions whose route depends on an argument are named
// in ROUTE_BY_ARGUMENT, and a test checks every one of them against the routes the engine registers.
import type { EngineCall } from "./engine.ts";

export type WriteTool = { action: string; http: { method: string; path: string } };
export type Args = Record<string, unknown>;

const ORG_PREFIX = "/admin/v1/orgs/{orgId}";
/** The size of a price change is worked out by the engine from the stored row; a caller's figure is not sent. */
const DERIVED = new Set(["fromMinor", "toMinor"]);

type Variant = { method: string; path: string; drop?: string[] };
/** An action whose route depends on what the caller passed. Returns null when the default route is the right one. */
const ROUTE_BY_ARGUMENT: Record<string, (a: Args) => Variant | null> = {
  "cm.content.publish": (a) => (a.kind === "section" ? { method: "POST", path: "/sections/{id}/publish", drop: ["kind"] } : { method: "POST", path: "/pages/{id}/publish", drop: ["kind"] }),
  "cm.content.unpublish": (a) => (a.kind === "section" ? { method: "POST", path: "/sections/{id}/unpublish", drop: ["kind"] } : { method: "POST", path: "/pages/{id}/unpublish", drop: ["kind"] }),
  "cm.collection.update": (a) => (a.productId === undefined ? null : { method: a.add === false ? "DELETE" : "PUT", path: "/collections/{id}/products/{productId}", drop: ["add", "body"] }),
  "cm.shipping_rate.create": (a) => (a.zoneId === null ? { method: "POST", path: "/shipping/pickup-rates", drop: ["zoneId"] } : null),
  // An outbound label is bought on its order's route; a return label on its return's route, which reads the order from the return.
  "cm.shipping_label.buy": (a) => (a.direction === "return" ? { method: "POST", path: "/returns/{returnId}/shipping-label", drop: ["idOrNumber", "direction"] } : { method: "POST", path: "/orders/{idOrNumber}/shipping-labels", drop: ["direction"] }),
  "cm.filter.configure": (a) => (a.defaults === true ? { method: "POST", path: "/filters/defaults", drop: ["defaults", "body"] } : { method: "PUT", path: "/filters/settings", drop: ["defaults"] }),
};

export class ArgumentError extends Error {}

/** Fills `{name}` in a path from the arguments, and says which arguments it used. A path's one id may be given as `id` whatever the path calls it (and a checkout's `{id}` is the manifest's `ref`). */
function fill(path: string, args: Args): { path: string; used: Set<string> } {
  const used = new Set<string>();
  const filled = path.replace(/\{([A-Za-z]+)\}/g, (_m, name: string) => {
    const key = args[name] !== undefined ? name : args.id !== undefined && !used.has("id") ? "id" : name === "id" && args.ref !== undefined ? "ref" : name;
    const value = args[key];
    if (typeof value !== "string" || !value) throw new ArgumentError(`${name} is required`);
    // "." and ".." survive encoding and would move the request to another route of the engine.
    if (value === "." || value === "..") throw new ArgumentError(`${name} is not an id`);
    used.add(key);
    return encodeURIComponent(value);
  });
  return { path: filled, used };
}

export function writeRequest(tool: WriteTool, args: Args): EngineCall {
  const variant = ROUTE_BY_ARGUMENT[tool.action]?.(args) ?? null;
  const method = variant?.method ?? tool.http.method;
  const template = variant ? variant.path : tool.http.path.slice(ORG_PREFIX.length);
  const { path, used } = fill(template, args);
  const dropped = new Set([...used, ...(variant?.drop ?? []), ...DERIVED]);
  const rest = Object.fromEntries(Object.entries(args).filter(([k, v]) => !dropped.has(k) && v !== undefined));
  const { body: given, ...others } = rest as { body?: unknown } & Args;
  // `body` is the route's own JSON body; the other parameters (the version the caller read, a reason, a note) are fields of it too.
  const body = given && typeof given === "object" && !Array.isArray(given) ? { ...(given as object), ...others } : others;
  return { method, path, body };
}

/** The path of a read tool, with its `{name}` filled and the arguments left over turned into the query. */
export function readRequest(path: string, args: Args): EngineCall {
  const { path: filled, used } = fill(path, args);
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) if (!used.has(k) && v !== undefined && v !== null) query[k] = String(v);
  return { method: "GET", path: filled, query };
}
