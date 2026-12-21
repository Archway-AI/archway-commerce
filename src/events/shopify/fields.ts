// `includeFields`: the payload cut to the paths a subscription asked for. A path is dotted (`variants.price`); one that passes through an array
// is applied to each element, as Shopify's is. An empty list keeps the whole payload; a path the payload lacks is left out.
type Json = unknown;

function project(value: Json, paths: string[][]): Json {
  if (Array.isArray(value)) return value.map((item) => project(item, paths));
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, Json>;
  const heads = new Map<string, string[][] | "all">();
  for (const [head, ...rest] of paths) {
    if (rest.length === 0) heads.set(head, "all");
    else if (heads.get(head) !== "all") heads.set(head, [...((heads.get(head) as string[][] | undefined) ?? []), rest]);
  }
  const out: Record<string, Json> = {};
  for (const [head, tails] of heads) {
    if (!(head in source) || source[head] === undefined) continue;
    out[head] = tails === "all" ? source[head] : project(source[head], tails);
  }
  return out;
}

export function pickFields(payload: Json, fields: string[]): Json {
  if (!fields.length || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return project(payload, fields.map((path) => path.split(".")));
}
