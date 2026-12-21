// A node:test reporter that writes one JSON line per failed test: { file, test, error }. `test` is the names from the top-level test down, joined
// with " > ". A parent that failed only because a subtest did is left out. scripts/test-dates.ts reads it.
export default async function* (source) {
  const path = [];
  for await (const { type, data } of source) {
    if (type === "test:start") path[data.nesting] = data.name;
    if (type !== "test:fail" || data.details?.error?.failureType === "subtestsFailed") continue;
    const error = data.details?.error;
    const message = String(error?.cause?.message ?? error?.message ?? error ?? "").split("\n")[0].slice(0, 300);
    yield `${JSON.stringify({ file: data.file, test: [...path.slice(0, data.nesting), data.name].join(" > "), error: message })}\n`;
  }
}
