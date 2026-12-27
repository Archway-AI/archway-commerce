/** Resolve app aliases against the owning app’s numeric legacy ID. Refuse another app’s reserved namespace. */
export function selectedNamespace(value: unknown, appId?: bigint): string | undefined {
  const root = appId === undefined ? undefined : "app--" + appId;
  if (value == null || value === "$app") return root;
  if (typeof value !== "string") return undefined;
  if (value.startsWith("$app:")) {
    const suffix = value.slice(5);
    if (!root || !/^[A-Za-z0-9_-]+$/.test(suffix)) return undefined;
    value = root + "--" + suffix;
  }
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(value)) return undefined;
  if (value.startsWith("app--") && (!root || (value !== root && !value.startsWith(root + "--")))) return undefined;
  return value;
}
