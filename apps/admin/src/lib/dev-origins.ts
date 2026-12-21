/** The hosts that may load the dev server: the loopback hosts, then each host in `value` (comma separated), trimmed and listed once. */
export function allowedDevOrigins(value: string | undefined): string[] {
  const extra = (value ?? "").split(",").map((host) => host.trim()).filter(Boolean);
  return [...new Set(["127.0.0.1", "localhost", ...extra])];
}
