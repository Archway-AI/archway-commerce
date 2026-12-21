// scripts/test-restricted-role.ts reads it to count failures per file and directory. Use beside the usual reporter.
export default async function* (source) {
  for await (const { type, data } of source) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (data.details?.type === "suite" && type === "test:pass") continue;
    const row = { file: data.file ?? null, name: data.name, nesting: data.nesting, ok: type === "test:pass", skip: Boolean(data.skip || data.todo) };
    if (type === "test:fail") {
      // A parent failed only because a test inside it did; that test is counted itself. A suite that fails on its own (its body or a hook) is not.
      row.parent = data.details?.error?.failureType === "subtestsFailed";
      const cause = data.details?.error?.cause ?? data.details?.error;
      row.error = String(cause?.code ? `${cause.code} ${cause.message}` : cause?.message ?? cause).split("\n")[0].slice(0, 300);
    }
    yield `${JSON.stringify(row)}\n`;
  }
}
