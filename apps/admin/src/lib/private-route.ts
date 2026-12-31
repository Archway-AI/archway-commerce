// Apply the same policy to successful responses and early returns from session and body checks.
export function privateRoute<Args extends unknown[], Result extends Response>(handle: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    const response = await handle(...args);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  };
}
