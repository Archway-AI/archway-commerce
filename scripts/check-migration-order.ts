import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

const [baseRef, ...extra] = process.argv.slice(2);
if (!baseRef || extra.length) {
  console.error("Usage: node scripts/check-migration-order.ts <base-ref>");
  process.exit(1);
}

const tree = execFileSync("git", ["ls-tree", "-z", "--name-only", "--end-of-options", baseRef, "--", "db/"], {
  encoding: "utf8",
});
const numbered = /^\d{4}_[A-Za-z0-9_-]+\.sql$/;
const baseNames = tree.split("\0").map(path => path.slice("db/".length)).filter(name => numbered.test(name));
const baseFiles = new Set(baseNames);
const highest = baseNames.sort().at(-1);
const filesByNumber = new Map<string, string>();
for (const name of readdirSync("db").filter(name => numbered.test(name)).sort()) {
  const number = name.slice(0, 4);
  const first = filesByNumber.get(number);
  if (first) {
    console.error(`${first} and ${name} share migration number ${number}`);
    process.exitCode = 1;
  } else {
    filesByNumber.set(number, name);
  }
  if (highest && !baseFiles.has(name) && number <= highest.slice(0, 4)) {
    console.error(`${name} must be numbered above ${highest} on ${baseRef}`);
    process.exitCode = 1;
  }
}
