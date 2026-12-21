/** Require a trusted browser signal on cookie-authenticated writes. */
export function isSameOriginRequest(request: Request): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite !== null && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  const origin = request.headers.get("origin") ?? (secFetchSite === null ? request.headers.get("referer") : null);
  if (origin === null) return secFetchSite !== null;

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  // Behind TLS termination the public scheme can be HTTPS even on an HTTP connection.
  const requestUrl = new URL(request.url);
  const overHttps = requestUrl.protocol === "https:" || request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";
  const host = request.headers.get("host") ?? requestUrl.host;
  return originUrl.protocol === (overHttps ? "https:" : "http:") && originUrl.host === host;
}
