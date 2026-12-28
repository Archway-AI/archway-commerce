export function catalogLink(host: string | null | undefined, resource: "products" | "collections", handle: string) {
  if (!host || !handle.trim() || handle === "." || handle === "..") return null;
  const domain = host.replace(/^https:\/\//i, "").replace(/\/$/, "");
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(domain)) return null;
  return `https://${domain}/${resource}/${encodeURIComponent(handle)}`;
}
