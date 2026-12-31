import { resourceLabel, splitHandle } from "../../../../lib/apps.ts";

function permissionLevels(handles: string[]) {
  const levels = new Map<string, string>();
  for (const handle of handles) {
    const { resource, access } = splitHandle(handle);
    const area = resourceLabel(handle.replace(/^(unauthenticated_|customer_)?(read|write)_/, "$1"));
    if (!access) levels.set(resourceLabel(resource), "Requested");
    else if (access === "write") levels.set(area, "View and edit");
    else if (!levels.has(area)) levels.set(area, "View");
  }
  return levels;
}

export function reviewPermissions(requested: string[], granted: string[] = []) {
  const before = permissionLevels(granted);
  const next = permissionLevels(requested);
  for (const area of before.keys()) {
    if (!next.has(area)) next.set(area, "No access");
  }
  return [...next].filter(([area, level]) => before.get(area) !== level);
}
