import path from "node:path";
import type { NextConfig } from "next";
import { buildPackingSlipCsp } from "./src/lib/csp.ts";
import { allowedDevOrigins } from "./src/lib/dev-origins.ts";
import { DIGITAL_UPLOAD_LIMIT } from "./src/lib/request-body.ts";

// Two years, as the API sends (src/http/transport-security.ts). includeSubDomains and preload bind every host under the domain: the owner's choice.
const STRICT_TRANSPORT_SECURITY = "max-age=63072000";
const WORKSPACE_ROOT = path.join(import.meta.dirname, "../..");

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  output: "standalone",
  outputFileTracingRoot: WORKSPACE_ROOT,
  // The admin renders no next/image. With the optimizer off, the server never loads sharp, so apps/admin/Dockerfile drops it from the image.
  images: { unoptimized: true },
  // `next dev` serves its own assets only to these hosts. ARCHWAY_ADMIN_ALLOWED_DEV_ORIGINS adds more, comma separated, for a dev server reached
  // through a tunnel or a pilot host name, e.g. ARCHWAY_ADMIN_ALLOWED_DEV_ORIGINS=pilot-admin.example.com,*.tunnel.example. A production build ignores it.
  allowedDevOrigins: allowedDevOrigins(process.env.ARCHWAY_ADMIN_ALLOWED_DEV_ORIGINS),
  turbopack: { root: WORKSPACE_ROOT },
  // Next buffers a request body for the proxy and cuts off what is over this limit (default 10 MB), which would corrupt a larger video upload.
  experimental: {
    agentUpgrade: "security",
    proxyClientMaxBodySize: DIGITAL_UPLOAD_LIMIT + 1,
    optimizePackageImports: ["@base-ui/react", "radix-ui", "@archwayai/ui"],
  },
  // Apps live under Settings; /apps is where a merchant used to Shopify looks for them.
  async redirects() {
    return [{ source: "/apps", destination: "/settings/apps", permanent: false }];
  },
  async rewrites() {
    return [{ source: "/favicon.ico", destination: "/icon.svg" }];
  },
  async headers() {
    return [
      {
        // Everything but the printable packing slips, which carry a template a merchant wrote and so may run no script (src/app/api/packing-slips/route.ts).
        source: "/((?!api/packing-slips(?:/|$)).*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: STRICT_TRANSPORT_SECURITY },
        ],
      },
      {
        source: "/api/packing-slips",
        headers: [
          { key: "Content-Security-Policy", value: buildPackingSlipCsp() },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Strict-Transport-Security", value: STRICT_TRANSPORT_SECURITY },
        ],
      },
    ];
  },
};

export default config;
