// Where the bench server's CPU went: reads a V8 .cpuprofile (node --cpu-prof) and prints self time by area (a package in node_modules, a folder of
// src/ in any checkout or worktree named commerce*, Node internals, garbage collection) and the top functions, each as a share of the time the process was not idle.
// Usage: node scripts/bench/order-path/profile-top.ts <file.cpuprofile> [top=30]
import { readFileSync } from "node:fs";

type Node = { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] };
const profile = JSON.parse(readFileSync(process.argv[2], "utf8")) as { nodes: Node[]; samples: number[]; timeDeltas: number[] };
const top = Number(process.argv[3] ?? 30);
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const self = new Map<number, number>();
profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000));

const area = (url: string, name: string) => {
  if (!url) return name.startsWith("(") ? name : "(native)";
  const pkg = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/.exec(url);
  if (pkg) return pkg[1];
  if (url.startsWith("node:")) return "node internals";
  const src = /\/commerce[^/]*\/((?:src|scripts)\/[^/]+)/.exec(url);
  return src ? src[1] : url;
};
const byArea = new Map<string, number>();
const byFn = new Map<string, number>();
let busy = 0, idle = 0;
for (const [id, ms] of self) {
  const { functionName, url, lineNumber } = byId.get(id)!.callFrame;
  if (functionName === "(idle)") { idle += ms; continue; }
  busy += ms;
  const a = area(url, functionName);
  byArea.set(a, (byArea.get(a) ?? 0) + ms);
  const f = `${functionName || "(anonymous)"} ${url.replace(/^.*\/commerce[^/]*\//, "").replace(/^.*node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?/, "")}:${lineNumber + 1}`;
  byFn.set(f, (byFn.get(f) ?? 0) + ms);
}
const show = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n)
  .map(([k, ms]) => `${(ms / busy * 100).toFixed(1).padStart(5)}%  ${Math.round(ms).toString().padStart(7)} ms  ${k}`).join("\n");
console.log(`busy ${Math.round(busy)} ms, idle ${Math.round(idle)} ms (${(busy / (busy + idle) * 100).toFixed(0)}% busy)\n\nself time by area:\n${show(byArea, 25)}\n\ntop functions by self time:\n${show(byFn, top)}`);
