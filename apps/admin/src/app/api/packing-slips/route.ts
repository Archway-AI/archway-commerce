import { NextResponse } from "next/server";
import { buildPackingSlipCsp } from "../../../lib/csp.ts";
import { engineOrgRequest } from "../../../lib/engine.ts";
import { routeSession } from "../../../lib/principal.ts";
import { privateRoute } from "../../../lib/private-route.ts";

// Printable packing slips and invoices. The engine answers HTML, which the JSON proxy under /api/admin cannot carry, so this route passes it through
// with the signed-in person's key. Read-only. The page it returns may not run script.
const REFS = /^[A-Za-z0-9-]+(,[A-Za-z0-9-]+){0,99}$/;

export const GET = privateRoute(async (request: Request) => {
  const session = await routeSession();
  if (session instanceof Response) return session;
  const url = new URL(request.url);
  const orders = (url.searchParams.get("orders") ?? "").replace(/\s+/g, "");
  if (!REFS.test(orders)) return NextResponse.json({ error: "Choose from 1 to 100 orders." }, { status: 400 });
  const only = url.searchParams.get("fulfillmentOrderId");
  if (only !== null && !/^[0-9a-f-]{36}$/i.test(only)) return NextResponse.json({ error: "Invalid fulfillment." }, { status: 400 });

  const invoice = url.searchParams.get("document") === "invoice";
  if (invoice && (orders.includes(",") || only)) return NextResponse.json({ error: "Choose one order." }, { status: 400 });
  const target = invoice ? `/orders/${encodeURIComponent(orders)}/invoice`
    : !orders.includes(",") ? `/orders/${encodeURIComponent(orders)}/packing-slip.html${only ? `?fulfillmentOrderId=${only}` : ""}` : `/packing-slips/print?orders=${encodeURIComponent(orders)}`;
  let res: Response;
  try {
    res = await engineOrgRequest(session, target, { accept: "text/html", signal: request.signal });
  } catch {
    return NextResponse.json({ error: "Commerce engine is unreachable." }, { status: 503 });
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return NextResponse.json({ error: body?.error ?? `Engine returned ${res.status}` }, { status: res.status });
  }
  return new Response(await res.text(), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": buildPackingSlipCsp(), "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" },
  });
});
