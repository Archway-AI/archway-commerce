import { NextResponse } from "next/server";
import { buildPackingSlipCsp } from "../../../lib/csp.ts";
import { engineOrgRequest } from "../../../lib/engine.ts";
import { routeSession } from "../../../lib/principal.ts";

// Printable packing slips and invoices. The engine answers HTML, which the JSON proxy under /api/admin cannot carry, so this route passes it through
// with the signed-in person's key. Read-only. The page it returns may not run script.
const REFS = /^[A-Za-z0-9-]+(,[A-Za-z0-9-]+){0,99}$/;

export async function GET(request: Request) {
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
  function failed(status: number, error: string) {
    if (!invoice && !only && /^\d+$/.test(orders) && url.searchParams.get("fromOrder") === "1" &&
        (status === 404 || status >= 500)) {
      return new Response(null, { status: 303, headers: { Location: `/orders/${orders}?packingSlips=failed`, "Cache-Control": "no-store" } });
    }
    return NextResponse.json({ error }, { status });
  }
  let res: Response;
  try {
    res = await engineOrgRequest(session, target, { accept: "text/html", signal: request.signal });
  } catch {
    return failed(503, "Commerce engine is unreachable.");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return failed(res.status, body?.error ?? `Engine returned ${res.status}`);
  }
  return new Response(await res.text(), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": buildPackingSlipCsp(), "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" },
  });
}
