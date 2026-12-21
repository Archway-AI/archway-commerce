/** A POST with no Content-Length, one byte over the limit, that detects draining past the cap. */
export function oversizedPost(path: string, limit: number, type: string, headers: Record<string, string> = {}) {
  let reads = 0;
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      reads++;
      if (reads <= 2) controller.enqueue(new Uint8Array(reads === 1 ? limit : 1));
      else controller.close();
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  const req = new Request(`http://localhost${path}`, {
    method: "POST", headers: { "content-type": type, ...headers }, body, duplex: "half",
  } as RequestInit);
  return { req, canceled: () => canceled };
}
