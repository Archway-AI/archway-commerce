export const RULE: string;
export const LEGACY_NAMES: readonly RegExp[];
export function checkE2eDatabaseUrl(url: unknown): { ok: true; name: string } | { ok: false; reason: string };
export function assertE2eDatabase(url?: string | undefined): string;
