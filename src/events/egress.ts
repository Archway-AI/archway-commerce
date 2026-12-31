// Where a webhook delivery may connect (finding M10). Registration filters the hostname text, but a name can resolve to anything and can
// change its answer between the check and the connection. So the check lives in the connection itself: the transport resolves the name,
// refuses the delivery unless every answer is a public address, and connects to the very address it checked (the `lookup` hook of
// node:https hands the socket that address, and TLS still verifies the certificate against the hostname). Redirects are never followed.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export type Resolved = { address: string; family: 4 | 6 };
export type Resolver = (host: string) => Promise<Resolved[]>;

const NOT_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NOT_PUBLIC.addSubnet(net, prefix, "ipv4");
// ::/96 is the deprecated IPv4-compatible form (::a.b.c.d), and holds the unspecified (::) and loopback (::1) addresses: some stacks connect to the
// embedded IPv4 address, so none of it is public. ::ffff:0:0:0/96 is the IPv4-translated (SIIT, RFC 7915) form ::ffff:0:a.b.c.d, which a translator
// forwards to the embedded address in the same way. (The IPv4-mapped ::ffff:a.b.c.d is a different prefix: embeddedV4 judges it by the address it maps.)
for (const [net, prefix] of [
  ["::", 96], ["::ffff:0:0:0", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) NOT_PUBLIC.addSubnet(net, prefix, "ipv6");

/** The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d), NAT64 (64:ff9b::/96) or 6to4 (2002::/16) IPv6 address, if it is one. */
function embeddedV4(ip: string): string | null {
  const words = expandV6(ip);
  if (!words) return null;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) return v4(words[6], words[7]);
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((w) => w === 0)) return v4(words[6], words[7]);
  if (words[0] === 0x2002) return v4(words[1], words[2]);
  return null;
}
function expandV6(ip: string): number[] | null {
  let text = ip.toLowerCase().replace(/%.*$/, "");
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const o = dotted[1].split(".").map(Number);
    if (o.length !== 4 || o.some((n) => n > 255)) return null;
    text = text.slice(0, -dotted[1].length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, tail, extra] = text.split("::");
  if (extra !== undefined) return null;
  const a = head ? head.split(":") : [];
  const b = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = 8 - a.length - b.length;
  if ((tail === undefined && fill !== 0) || fill < 0) return null;
  const words = [...a, ...Array(tail === undefined ? 0 : fill).fill("0"), ...b].map((w) => parseInt(w, 16));
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}

/** True for an address on the public internet. Everything else (private, loopback, link-local and the cloud metadata address, shared, reserved,
 * multicast, documentation ranges, and IPv6 forms that embed one of these) is false, and so is anything that does not parse. */
export function isPublicAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "");
  const family = isIP(ip);
  if (family === 4) return !NOT_PUBLIC.check(ip, "ipv4");
  if (family === 6) {
    const inner = embeddedV4(ip);
    if (inner) return isPublicAddress(inner);
    return !NOT_PUBLIC.check(ip, "ipv6");
  }
  return false;
}

/** Reject local names and nonpublic literals before DNS. Other names still need a pinned connection. */
export function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return isPublicAddress(host);
  return host.includes(".") && ![".localhost", ".local", ".internal"].some((suffix) => host.endsWith(suffix));
}

const systemResolver: Resolver = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((r) => ({ address: r.address, family: r.family as 4 | 6 }));

export class EgressRefused extends Error {
  constructor(message: string) { super(message); this.name = "EgressRefused"; }
}

export type PinnedFetchOptions = {
  /** The local-receiver exception (ARCHWAY_WEBHOOKS_ALLOW_HTTP): any address is allowed and http is spoken. Never set in a live deployment. */
  allowInsecure: boolean;
  /** Allow HTTP without relaxing the address check. */
  allowHttp?: boolean;
  resolve?: Resolver;
  timeoutMs?: number;
  /** Where the caller consumes the response as data, never parse a truncated prefix. */
  maxResponseBytes?: number;
};

/** A `fetch` for outbound requests that connects to the address it checked and does not follow redirects. */
export function pinnedFetch(options: PinnedFetchOptions): typeof fetch {
  const resolve = options.resolve ?? systemResolver;
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const secure = url.protocol === "https:";
    if (!secure && !((options.allowInsecure || options.allowHttp) && url.protocol === "http:")) throw new EgressRefused(`refused: ${url.protocol} is not allowed`);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !options.allowInsecure && !isPublicAddress(host)) throw new EgressRefused("refused: the address is not public");
    const timeoutMs = options.timeoutMs ?? 10_000;
    if (init.signal?.aborted) {
      throw init.signal.reason instanceof Error ? init.signal.reason : new Error("aborted");
    }
    let checked: Resolved | undefined;
    const lookup = (name: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
      resolve(name).then((answers) => {
        if (!answers.length) throw new EgressRefused("refused: the name did not resolve");
        if (!options.allowInsecure && !answers.every((a) => isPublicAddress(a.address))) throw new EgressRefused("refused: the name resolves to an address that is not public");
        checked = answers[0];
        if (opts?.all) cb(null, [checked]); else cb(null, checked.address, checked.family);
      }).catch((e) => cb(e));
    };
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = typeof init.body === "string" || Buffer.isBuffer(init.body) ? init.body : undefined;
    return await new Promise<Response>((done, fail) => {
      const send = secure ? httpsRequest : httpRequest;
      const controller = new AbortController();
      const signal = controller.signal;
      let settled = false;
      let activeRes: IncomingMessage | undefined;
      let req: ReturnType<typeof httpRequest> | undefined;
      const onCallerAbort = () => {
        controller.abort(init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"));
      };
      const timer = setTimeout(() => {
        controller.abort(new Error("timed out"));
      }, timeoutMs);
      timer.unref();
      const cleanup = () => {
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", onCallerAbort);
        signal.removeEventListener("abort", onAbort);
      };
      const resolveOnce = (response: Response) => {
        if (settled) return;
        settled = true;
        cleanup();
        done(response);
      };
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        fail(error);
      };
      const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error("timed out"));
      const onAbort = () => {
        const err = abortError();
        activeRes?.destroy(err);
        req?.destroy(err);
        rejectOnce(err);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      init.signal?.addEventListener("abort", onCallerAbort, { once: true });
      try {
        req = send(
          url,
          {
            method: init.method ?? "POST",
            headers: { ...headers, ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}) },
            lookup: isIP(host) ? undefined : (lookup as never),
            signal,
            timeout: timeoutMs,
          },
          (res) => {
            activeRes = res;
            if (settled || signal.aborted) {
              const err = abortError();
              res.destroy(err);
              req?.destroy(err);
              rejectOnce(err);
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (c: Buffer) => {
              if (options.maxResponseBytes !== undefined && size + c.length > options.maxResponseBytes) {
                const err = new Error("Response too large");
                res.destroy(err);
                req?.destroy(err);
                rejectOnce(err);
                return;
              }
              if (size < (options.maxResponseBytes ?? 4096)) { chunks.push(c); size += c.length; }
            });
            res.on("end", () => {
              const status = res.statusCode ?? 0;
              const empty = status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
              resolveOnce(new Response(empty ? null : Buffer.concat(chunks), { status, headers: Object.fromEntries(Object.entries(res.headers).filter(([, v]) => typeof v === "string")) as Record<string, string> }));
            });
            res.on("error", rejectOnce);
            res.on("close", () => {
              if (!res.complete) rejectOnce(new Error("Response closed before completion"));
            });
          },
        );
      } catch (error) {
        rejectOnce(error);
        return;
      }
      req.on("timeout", () => {
        const err = new Error("timed out");
        activeRes?.destroy(err);
        req?.destroy(err);
        rejectOnce(err);
      });
      req.on("error", rejectOnce);
      req.end(body);
    });
  }) as typeof fetch;
}
