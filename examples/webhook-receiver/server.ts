// A webhook receiver that trusts nothing it cannot verify: it reads at most 1 MB, checks X-Shopify-Hmac-Sha256 over the exact body bytes with a
// constant-time compare, and acknowledges a repeated X-Shopify-Webhook-Id (a retry) without handling it twice.
// Run: ARCHWAY_WEBHOOK_SECRET=<the shop's signing secret> node examples/webhook-receiver/server.ts
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";

const SECRET = process.env.ARCHWAY_WEBHOOK_SECRET;
const PORT = Number(process.env.PORT ?? 8787);
const MAX_BODY = 1_000_000;
const REMEMBERED = 10_000;
if (!SECRET) throw new Error("Set ARCHWAY_WEBHOOK_SECRET: GET /admin/v1/orgs/<orgId>/webhooks/signing-secret with an owner key, or the app's client secret");

class TooLarge extends Error {}

async function rawBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY) throw new TooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export function verified(body: Buffer, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(header, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Webhook ids already handled, oldest first; bounded so a flood of ids cannot grow it without limit. */
const seen = new Set<string>();
function firstTime(id: string): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > REMEMBERED) seen.delete(seen.values().next().value!);
  return true;
}

const server = createServer(async (req, res) => {
  if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
  let body: Buffer;
  try { body = await rawBody(req); } catch (e) {
    if (e instanceof TooLarge) return void res.writeHead(413).end();
    throw e;
  }
  if (!verified(body, req.headers["x-shopify-hmac-sha256"] as string | undefined, SECRET)) return void res.writeHead(401).end();
  const id = req.headers["x-shopify-webhook-id"] as string | undefined;
  const topic = req.headers["x-shopify-topic"];
  if (!id) return void res.writeHead(400).end();
  if (!firstTime(id)) {
    console.log(`repeat  ${topic}  ${id}`);
    return void res.writeHead(200).end();
  }
  const payload = JSON.parse(body.toString("utf8")) as { id?: unknown };
  console.log(`handled ${topic}  ${id}  ${req.headers["x-shopify-shop-domain"] ?? ""}  payload id ${String(payload.id ?? "-")}`);
  res.writeHead(200).end();
});

server.listen(PORT, "127.0.0.1", () => console.log(`Listening on http://127.0.0.1:${PORT}/ for signed webhooks`));
