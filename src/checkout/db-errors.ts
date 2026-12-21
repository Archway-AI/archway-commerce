// Drizzle wraps every driver error, so the Postgres code and the offending table are on `cause`.
export type PgError = { code?: string; table?: string; constraint?: string };

export function pgError(error: unknown): PgError | undefined {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    if (typeof (e as PgError).code === "string") return e as PgError;
  }
  return undefined;
}

export const CHECK_VIOLATION = "23514";
