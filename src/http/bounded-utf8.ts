const maxBytes = 4 * 1024 * 1024;

/** Keep malformed provider bodies distinct from interrupted network reads. */
export class InvalidResponseBody extends Error {}

export async function readBoundedUtf8(response: Response): Promise<string> {
  if (!response.body) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  // Exiting the async iterator early cancels the response stream.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new InvalidResponseBody();
    try { text += decoder.decode(chunk, { stream: true }); }
    catch { throw new InvalidResponseBody(); }
  }
  try { return text + decoder.decode(); }
  catch { throw new InvalidResponseBody(); }
}
