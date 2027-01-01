import { resolveCommerceConsoleAppManifest } from "../../../lib/console-app-manifest.ts";

export const dynamic = "force-dynamic";

/** Public `archway.console-app.v1` discovery descriptor for Archway Console integration. */
export function GET() {
  const manifest = resolveCommerceConsoleAppManifest();
  if (!manifest) {
    return Response.json(
      { error: "Console discovery is not enabled for this deployment." },
      {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }
  return Response.json(manifest, {
    headers: {
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
