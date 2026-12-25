import { resolveCommerceConsoleAppManifest } from "../../../lib/console-app-manifest.ts";

export const dynamic = "force-dynamic";

/** Public `archway.console-app.v1` discovery descriptor for Archway Console integration. */
export function GET() {
  return Response.json(resolveCommerceConsoleAppManifest(), {
    headers: {
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
