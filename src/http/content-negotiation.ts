const QVALUE = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/;

function parseQuality(params: readonly string[]): number | null {
  let q = 1;
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key !== "q") continue;
    const value = param.slice(eq + 1).trim();
    if (!QVALUE.test(value)) return null;
    q = Number(value);
  }
  return q;
}

/** RFC 9110 Accept-Encoding negotiation for pre-compressed brotli or gzip responses. */
export function negotiateEncoding(acceptEncoding: string | undefined): "br" | "gzip" | undefined {
  if (!acceptEncoding) return undefined;
  let brQ = -1;
  let gzipQ = -1;
  for (const part of acceptEncoding.split(",")) {
    const segments = part.trim().split(";");
    const token = segments[0]?.trim().toLowerCase();
    if (token !== "br" && token !== "gzip") continue;
    const q = parseQuality(segments.slice(1));
    if (q === null) continue;
    if (token === "br" && q > brQ) brQ = q;
    else if (token === "gzip" && q > gzipQ) gzipQ = q;
  }
  if (brQ <= 0 && gzipQ <= 0) return undefined;
  if (brQ >= gzipQ && brQ > 0) return "br";
  return gzipQ > 0 ? "gzip" : undefined;
}

/** RFC 9110 Accept negotiation for GET /: returns true only when text/html has quality > 0 and is at least as preferred as JSON. */
export function prefersHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  let htmlQ = -1;
  let htmlIdx = Number.POSITIVE_INFINITY;
  let jsonExactQ = -1;
  let jsonExactIdx = Number.POSITIVE_INFINITY;
  let jsonTypeQ = -1;
  let jsonTypeIdx = Number.POSITIVE_INFINITY;
  let anyQ = -1;
  let anyIdx = Number.POSITIVE_INFINITY;

  const parts = accept.split(",");
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!.trim();
    if (!raw) continue;
    const segments = raw.split(";");
    const type = segments[0]!.trim().toLowerCase();
    if (!type) continue;
    const q = parseQuality(segments.slice(1));
    if (q === null) continue;
    if (type === "text/html") {
      if (q > htmlQ) { htmlQ = q; htmlIdx = i; }
    } else if (type === "application/json") {
      if (q > jsonExactQ) { jsonExactQ = q; jsonExactIdx = i; }
    } else if (type === "application/*") {
      if (q > jsonTypeQ) { jsonTypeQ = q; jsonTypeIdx = i; }
    } else if (type === "*/*") {
      if (q > anyQ) { anyQ = q; anyIdx = i; }
    }
  }

  if (htmlQ <= 0) return false;
  const jsonQ = jsonExactQ >= 0 ? jsonExactQ : jsonTypeQ >= 0 ? jsonTypeQ : anyQ >= 0 ? anyQ : 0;
  const jsonIdx = jsonExactQ >= 0 ? jsonExactIdx : jsonTypeQ >= 0 ? jsonTypeIdx : anyIdx;
  if (htmlQ !== jsonQ) return htmlQ > jsonQ;
  return htmlIdx < jsonIdx;
}
