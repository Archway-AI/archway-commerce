/** Liveness for container health checks. It needs no session and does not call the engine, so an engine outage cannot restart the admin app. */
export function GET() {
  return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
