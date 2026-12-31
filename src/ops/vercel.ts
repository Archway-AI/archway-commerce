// Lazy bridge to @vercel/functions: avoids loading its runtime dependency tree outside Vercel deployments.
import { createRequire } from "node:module";
import type * as VercelFunctions from "@vercel/functions";

type VercelModule = Pick<typeof VercelFunctions, "waitUntil" | "attachDatabasePool">;

let cached: VercelModule | undefined;

function load(): VercelModule {
  if (!cached) {
    const req = createRequire(import.meta.url);
    cached = req("@vercel/functions") as VercelModule;
  }
  return cached;
}

/** Registers a background promise with Vercel's waitUntil lifecycle; no-op outside Vercel. */
export function waitUntil(promise: Promise<unknown>): void {
  if (!process.env.VERCEL) return;
  load().waitUntil(promise);
}

/** Registers a database pool with Vercel Fluid Compute pool lifecycle; no-op outside Vercel. */
export function attachDatabasePool(pool: Parameters<VercelModule["attachDatabasePool"]>[0]): void {
  if (!process.env.VERCEL) return;
  load().attachDatabasePool(pool);
}
