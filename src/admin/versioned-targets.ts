import { assertKnownKeys, expectedVersion, object, uuid, WriteError } from "./input.ts";

// Resolve IDs once at submission. The executor checks these versions under ordered row locks.
export function versionedTargets(value: unknown): Map<string, number> {
  if (!Array.isArray(value) || !value.length || value.length > 250) throw new WriteError(400, "Expected 1 to 250 targets");
  const versions = new Map<string, number>();
  for (const item of value) {
    const target = object(item, "target");
    assertKnownKeys(target, ["id", "expectedVersion"]);
    const id = uuid(target.id, "id");
    if (versions.has(id)) throw new WriteError(400, "Duplicate target");
    versions.set(id, expectedVersion(target, undefined));
  }
  return versions;
}
