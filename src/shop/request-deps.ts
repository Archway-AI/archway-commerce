const sources = new WeakMap<object, () => object>();

/** Route factories accept plain dependency objects. Resolve their fields in the active request. */
export function requestDeps<T extends object>(read: () => T, fixed: Partial<T> = {}): T {
  const deps = new Proxy({} as T, {
    get: (_target, key) => Object.hasOwn(fixed, key) ? Reflect.get(fixed, key) : Reflect.get(read(), key),
    has: (_target, key) => key in fixed || key in read(),
    ownKeys: () => [...new Set([...Reflect.ownKeys(read()), ...Reflect.ownKeys(fixed)])],
    getOwnPropertyDescriptor: (_target, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(Object.hasOwn(fixed, key) ? fixed : read(), key);
      return descriptor && { ...descriptor, configurable: true };
    },
  });
  sources.set(deps, read);
  return deps;
}

/** Use the concrete dependencies of this request as the identity of a route proxy. */
export function requestDepsIdentity(deps: object): object {
  return sources.get(deps)?.() ?? deps;
}
