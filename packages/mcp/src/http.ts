// Streamable HTTP, stateless: each POST gets its own server and transport, so there is no session to lose and any instance can answer.
// Listens on loopback unless told otherwise; when it listens elsewhere it requires ARCHWAY_MCP_TOKEN as a bearer, because this server acts with one agent key
// for whoever can reach it. It also checks the Host and Origin headers itself (see allowedNames): a web page that reaches a loopback server through DNS
// rebinding or a cross-site fetch carries the attacker's name in one of them.
import { createServer as httpServer } from "node:http";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "./server.ts";
import type { Running } from "./server.ts";

/** `allowedHosts`: more names callers use to reach this server (a name behind a proxy). The names on loopback and `host` itself are always allowed. */
export type HttpOptions = { host: string; port: number; token?: string; allowedHosts?: string[] };

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

const bracketed = (name: string) => (name.includes(":") && !name.startsWith("[") ? `[${name}]` : name).toLowerCase();

/** The names a request may use for this server: localhost, 127.0.0.1, [::1], the address it listens on (unless that is a wildcard) and the configured extras. */
function allowedNames(o: HttpOptions): Set<string> {
  const names = new Set(["localhost", "127.0.0.1", "[::1]"]);
  for (const name of [o.host, ...(o.allowedHosts ?? [])]) if (name && name !== "0.0.0.0" && name !== "::") names.add(bracketed(name.trim()));
  return names;
}

/** The host name in a Host header ("name", "name:port", "[v6]:port"), lower case; undefined when there is none. */
function hostName(header: string | undefined): string | undefined {
  const value = header?.trim().toLowerCase();
  if (!value) return undefined;
  if (value.startsWith("[")) return /^(\[[^\]]+\])(?::\d+)?$/.exec(value)?.[1];
  return /^([^:\s/]+)(?::\d+)?$/.exec(value)?.[1];
}

/** Whether the Host header names this server and, when the request has an Origin, whether that origin is one of those names too. */
function mayEnter(headers: IncomingMessage["headers"], allowed: ReadonlySet<string>): boolean {
  const host = hostName(headers.host);
  if (!host || !allowed.has(host)) return false;
  if (headers.origin === undefined) return true; // not a browser: no page is involved
  let origin: URL;
  try { origin = new URL(headers.origin); } catch { return false; } // "null" and anything unparsable
  return (origin.protocol === "http:" || origin.protocol === "https:") && allowed.has(origin.hostname.toLowerCase());
}

/** A browser client (MCP Inspector) on an allowed origin may call /mcp: what it sends and what it may read back. */
const CORS = {
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version, www-authenticate",
  "access-control-max-age": "600",
};

const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

const MAX_BODY = 4_000_000;

class BodyTooLarge extends Error {}

/** The JSON body, refused as soon as Content-Length or the bytes received pass the cap. Nothing past the cap is kept. */
function readJson(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_BODY) return Promise.reject(new BodyTooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onEnd = () => {
      const text = Buffer.concat(chunks).toString("utf8");
      chunks.length = 0;
      try { resolve(text ? JSON.parse(text) : undefined); } catch (e) { reject(e); }
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY) return void chunks.push(chunk);
      req.off("data", onData);
      req.off("end", onEnd);
      chunks.length = 0;
      req.resume();
      reject(new BodyTooLarge());
    };
    req.on("data", onData);
    req.on("error", reject);
    req.on("end", onEnd);
  });
}

export function startHttp(running: Running, o: HttpOptions): Promise<{ server: HttpServer; port: number }> {
  if (!LOOPBACK.has(o.host) && !o.token) throw new Error("listening beyond loopback needs ARCHWAY_MCP_TOKEN: this server acts with an agent key for anyone who can reach it");
  const allowed = allowedNames(o);
  const server = httpServer(async (req, res) => {
    const fail = (status: number, message: string, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null })); };
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cache-control", "no-store");
    try {
      if (!mayEnter(req.headers, allowed)) return fail(403, "this Host or Origin is not allowed");
      if (req.headers.origin) {
        res.setHeader("access-control-allow-origin", req.headers.origin);
        res.setHeader("vary", "Origin");
        for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/mcp" && req.method === "OPTIONS") { res.writeHead(204).end(); return; }
      if (url.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'); return; }
      if (url.pathname !== "/mcp") return fail(404, "the MCP endpoint is /mcp");
      if (o.token) {
        const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (!given || !same(given, o.token)) return fail(401, "unauthorized", { "www-authenticate": "Bearer" });
      }
      if (req.method !== "POST") return fail(405, "this server is stateless: POST JSON-RPC to /mcp", { allow: "POST, OPTIONS" });
      const body = await readJson(req);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const mcp = createServer(running);
      res.on("close", () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (res.headersSent) return;
      if (e instanceof BodyTooLarge) {
        // Discard what the client is still sending so it reads the 413 instead of a reset. Node would close the socket under an unread body
        // (connection: close), so say keep-alive; a request still unfinished a second later loses its connection.
        req.resume();
        res.on("finish", () => setTimeout(() => req.destroy(), 1_000).unref());
        return fail(413, `the body is over ${MAX_BODY} bytes`, { connection: "keep-alive" });
      }
      fail(e instanceof SyntaxError ? 400 : 500, e instanceof SyntaxError ? "the body is not JSON" : "internal error");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}
