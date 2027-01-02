// The rules this package keeps, as a check: the server talks to the engine only over HTTP, holds no staff credential, and never writes to stdout (stdio is the protocol).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../src/", import.meta.url).pathname;
const files = readdirSync(root).filter((f) => f.endsWith(".ts"));
const shipped = files.filter((f) => !f.endsWith(".test.ts") && f !== "test-support.ts");
const problems: string[] = [];
for (const f of shipped) {
  const text = readFileSync(join(root, f), "utf8");
  const where = (re: RegExp, why: string) => { if (re.test(text)) problems.push(`${f}: ${why}`); };
  where(/from\s+["'](?:\.\.\/)+src\//, "imports the engine's source: the server reaches the engine only over HTTP");
  where(/from\s+["'](?:pg|drizzle-orm[^"']*|postgres)["']/, "imports a database client: the server never touches the database");
  where(/DATABASE_URL|ARCHWAY_ADMIN_TOKEN|STRIPE_SECRET_KEY/, "names a credential the server must not hold");
  where(/console\.(log|info|debug)\(/, "writes to stdout, which carries the MCP protocol on stdio");
  if (f !== "cli.ts") {
    where(/process\.stdout\.write/, "writes to stdout, which carries the MCP protocol on stdio");
  } else {
    const startIdx = text.search(/startHttp\(|new StdioServerTransport\(/);
    const lines = text.split("\n");
    let offset = 0;
    for (const line of lines) {
      if (/process\.stdout\.write/.test(line)) {
        const earlyExit = /^\s*if\s*\(values\.(?:help|version|check)\)\s*return\s+void\s+process\.stdout\.write\(/.test(line);
        if (!earlyExit || (startIdx !== -1 && offset >= startIdx)) {
          problems.push(`${f}: writes to stdout outside an early-exit --help/--version/--check branch`);
        }
      }
      offset += line.length + 1;
    }
  }
  where(/:\s*any\b|as any\b/, "uses `any` in shipped code");
}
for (const f of files) {
  const text = readFileSync(join(root, f), "utf8");
  if (/\bit\.only\(|\btest\.only\(|describe\.only\(/.test(text)) problems.push(`${f}: a .only left in`);
}
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log(`lint: ${shipped.length} shipped files, ${files.length - shipped.length} test files, no problems`);
