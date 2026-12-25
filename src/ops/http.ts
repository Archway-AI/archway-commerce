// What an HTTP client may see of a failure, and the one log line per request.
//
//   requestLogging   gives every request an id (x-request-id in, or a new one), returns it as a header, adds it to JSON
//                    error bodies, and writes one JSON log line when the response is ready.
//   onServerError    the app's error handler: logs the real error with its stack, answers with a generic body and the id.
//   safeGraphqlResult  maps GraphQL execution errors to messages a shopper may read, each with a stable `extensions.code`.
import { randomUUID } from "node:crypto";
import { GraphQLError, Kind } from "graphql";
import type { GraphQLFormattedError } from "graphql";
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { html } from "../http/html.ts";
import { notifyServerError } from "./alerts.ts";
import { currentScope, logger, runInScope } from "./log.ts";

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** A caller's id is used only when it is short and plain, so it cannot carry anything into a log line. */
export const requestIdFrom = (header: string | null | undefined): string => (header && REQUEST_ID.test(header) ? header : randomUUID());

const ORG_IN_PATH = /\/(?:orgs|webhooks\/stripe)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;
// Either a checkout UUID or a session credential can occupy this segment, including URL-encoded forms.
// An ACP session id in the path is a checkout capability: log the route's template, and let the line's own checkout id correlate it.
const logPath = (path: string) => path
  .replace(/(\/checkouts\/)[^/]+(\/recover\/?$)/, "$1[redacted]$2")
  .replace(/(\/api\/acp\/checkout_sessions\/)[^/]+/, "$1:id");
const GENERIC = "Internal error";

const isGraphql = (path: string) => path.startsWith("/api/") || path.startsWith("/admin/api/");

export const requestLogging = (): MiddlewareHandler => async (c, next) => {
  const requestId = requestIdFrom(c.req.header("x-request-id"));
  const path = new URL(c.req.url).pathname; // the query string holds cart keys, so it is never logged
  const safePath = logPath(path);
  const orgId = ORG_IN_PATH.exec(path)?.[1]?.toLowerCase();
  c.header("x-request-id", requestId);
  const started = performance.now();
  await runInScope({ requestId, orgId }, async () => {
    await next();
    await addRequestId(c, requestId, path);
    logger.info("http.request", { method: c.req.method, path: safePath, status: c.res.status, durationMs: Math.round((performance.now() - started) * 10) / 10 });
  });
};

/** A JSON error body `{error}` gets the request id too, whichever route produced it. GraphQL bodies keep their own shape. */
async function addRequestId(c: Context, requestId: string, path: string) {
  const res = c.res;
  if (res.status < 400 || isGraphql(path) || !(res.headers.get("content-type") ?? "").includes("application/json")) return;
  const body = await res.clone().json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || typeof body.error !== "string" || "requestId" in body) return;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  c.res = new Response(JSON.stringify({ ...body, requestId }), { status: res.status, headers });
}

export function errorResponse(request: Request, error: unknown, requestId: string): Response {
  const url = new URL(request.url);
  const http = error instanceof HTTPException && error.status < 500 ? error : undefined;
  const status = http?.status ?? 500;
  const message = http ? http.message : GENERIC;
  const headers = { "x-request-id": requestId };
  if (isGraphql(url.pathname)) {
    return Response.json({ errors: [{ message, extensions: { code: http ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR", requestId } }] }, { status, headers });
  }
  const browser = (request.headers.get("accept") ?? "").includes("text/html") && !url.pathname.startsWith("/admin/v1/") && !url.pathname.startsWith("/webhooks/");
  if (browser) {
    const page = html`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Something went wrong</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>Something went wrong</h1>
<p>We could not complete that request. Please try again in a moment.</p><p style="color:#666">Reference: ${requestId}</p></body>`;
    return new Response(page.value, { status, headers: { ...headers, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  return Response.json({ error: message, requestId }, { status, headers });
}

/** The app's `onError`. The real error is logged here and goes nowhere else. */
export function onServerError(error: Error, c: Context): Response {
  const requestId = currentScope()?.requestId ?? requestIdFrom(c.req.header("x-request-id"));
  if (!(error instanceof HTTPException) || error.status >= 500) {
    const path = logPath(new URL(c.req.url).pathname);
    logger.error("http.error", error, { method: c.req.method, path });
    notifyServerError({
      event: "http.error",
      method: c.req.method,
      routeTemplate: c.req.routePath,
      path,
      requestId,
      error,
    });
  }
  return errorResponse(c.req.raw, error, requestId);
}

// ---- GraphQL ----------------------------------------------------------------------------------

type Formatted = GraphQLFormattedError & { extensions: { code: string } & Record<string, unknown> };

function placed(error: GraphQLError) {
  return { ...(error.locations ? { locations: error.locations } : {}), ...(error.path ? { path: error.path } : {}) };
}

/** An error about the query itself (syntax, validation, variables). Its message says what is wrong with the request. */
export function clientQueryError(error: GraphQLError, code: string): Formatted {
  return { message: error.message, ...placed(error), extensions: { ...error.extensions, code } } as Formatted;
}

function safeGraphqlError(error: GraphQLError, requestId: string | undefined): Formatted {
  const original = error.originalError;
  // A resolver threw a GraphQLError with a code of its own: its message is written for the client. A GraphQLError without
  // one is graphql-js reporting a value it could not serialize ("Int cannot represent ... "abc""), and that text holds the value.
  if (original instanceof GraphQLError && typeof original.extensions?.code === "string") return { message: original.message, ...placed(error), extensions: { ...original.extensions, code: original.extensions.code } } as Formatted;
  // graphql-js made it from the request itself (a variable of the wrong type, say). A bad variable value comes with an original error of graphql-js's own,
  // and is told by where it points. It is for the client who sent it and is not logged, because it quotes what was sent, such as a shopper's address.
  if (!original || (!error.path && error.nodes?.every((node) => node.kind === Kind.VARIABLE_DEFINITION))) return clientQueryError(error, "BAD_USER_INPUT");
  // Anything else is ours, and may carry SQL, constraint names, driver text or a stored value.
  const path = error.path?.join(".");
  const fieldNode = error.nodes?.find((node) => node.kind === Kind.FIELD);
  const graphqlField = fieldNode && fieldNode.kind === Kind.FIELD ? fieldNode.name.value : undefined;
  logger.error("graphql.error", original, { path });
  notifyServerError({ event: "graphql.error", graphqlField, path, requestId, error: original });
  return { message: GENERIC, ...placed(error), extensions: { code: "INTERNAL_SERVER_ERROR", ...(requestId ? { requestId } : {}) } } as Formatted;
}

export function safeGraphqlResult<T extends { errors?: readonly GraphQLError[] }>(result: T): Omit<T, "errors"> & { errors?: Formatted[] } {
  if (!result.errors?.length) return result as Omit<T, "errors">;
  const requestId = currentScope()?.requestId;
  return { ...result, errors: result.errors.map((e) => safeGraphqlError(e, requestId)) };
}
