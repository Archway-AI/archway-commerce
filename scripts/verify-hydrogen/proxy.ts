import { appendFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname } from "node:path";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

export type GraphqlOperationKind = "query" | "mutation" | "subscription" | "unknown";

export type GraphqlTraceEntry = {
  seq: number;
  time: string;
  step: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  requestId: string | null;
  operationName: string | null;
  operationKind: GraphqlOperationKind;
  query: string | null;
  variables: Record<string, unknown> | null;
  graphqlErrors: unknown[];
  dataNull: boolean;
  responseBytes: number;
  error?: string;
};

export type RecordingProxy = {
  url: string;
  port: number;
  setStep: (step: string) => void;
  close: () => Promise<void>;
};

// ---- GraphQL query lexer & inspection -------------------------------------------------------

type TokenKind = "name" | "punct" | "string" | "number";
type Token = { kind: TokenKind; value: string };

function tokenizeGraphql(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    // Whitespace and insignificant commas
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "," || ch === "\ufeff") {
      i++;
      continue;
    }

    // Comment
    if (ch === "#") {
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }

    // Spread operator
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      tokens.push({ kind: "punct", value: "..." });
      i += 3;
      continue;
    }

    // Block string or regular string
    if (ch === '"') {
      if (source[i + 1] === '"' && source[i + 2] === '"') {
        i += 3;
        while (i < len) {
          if (source[i] === "\\" && source[i + 1] === '"' && source[i + 2] === '"' && source[i + 3] === '"') {
            i += 4;
            continue;
          }
          if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
            i += 3;
            break;
          }
          i++;
        }
        tokens.push({ kind: "string", value: '""' });
        continue;
      }
      i++;
      while (i < len && source[i] !== '"') {
        if (source[i] === "\\") i += 2;
        else i++;
      }
      if (i < len) i++;
      tokens.push({ kind: "string", value: '""' });
      continue;
    }

    // Punctuators
    if ("{}()[]:=@$!&|".includes(ch)) {
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }

    // Name
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      const start = i;
      i++;
      while (i < len) {
        const c = source[i];
        if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "_") i++;
        else break;
      }
      tokens.push({ kind: "name", value: source.slice(start, i) });
      continue;
    }

    // Number
    if ((ch >= "0" && ch <= "9") || ch === "-") {
      const start = i;
      i++;
      while (i < len && /[0-9.eE+-]/.test(source[i])) i++;
      tokens.push({ kind: "number", value: source.slice(start, i) });
      continue;
    }

    i++;
  }

  return tokens;
}

function skipBalanced(tokens: readonly Token[], start: number, open: string, close: string): number {
  if (tokens[start]?.value !== open) return start;
  let depth = 0;
  let i = start;
  while (i < tokens.length) {
    if (tokens[i].value === open) depth++;
    else if (tokens[i].value === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return tokens.length;
}

function skipDirectives(tokens: readonly Token[], start: number): number {
  let i = start;
  while (i < tokens.length && tokens[i].kind === "punct" && tokens[i].value === "@") {
    i++;
    if (tokens[i]?.kind === "name") i++;
    if (tokens[i]?.value === "(") i = skipBalanced(tokens, i, "(", ")");
  }
  return i;
}

type ParsedOperation = {
  kind: GraphqlOperationKind;
  name: string | null;
  selectionStart: number;
};

type ParsedDocument = {
  operations: ParsedOperation[];
  fragments: Map<string, number>;
};

function parseDocumentStructure(tokens: readonly Token[]): ParsedDocument {
  const operations: ParsedOperation[] = [];
  const fragments = new Map<string, number>();
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok.kind === "punct" && tok.value === "{") {
      operations.push({ kind: "query", name: null, selectionStart: i });
      i = skipBalanced(tokens, i, "{", "}");
      continue;
    }

    if (tok.kind === "name" && (tok.value === "query" || tok.value === "mutation" || tok.value === "subscription")) {
      const kind = tok.value;
      i++;
      let name: string | null = null;
      if (tokens[i]?.kind === "name") {
        name = tokens[i].value;
        i++;
      }
      if (tokens[i]?.value === "(") i = skipBalanced(tokens, i, "(", ")");
      i = skipDirectives(tokens, i);
      if (tokens[i]?.value === "{") {
        operations.push({ kind, name, selectionStart: i });
        i = skipBalanced(tokens, i, "{", "}");
      }
      continue;
    }

    if (tok.kind === "name" && tok.value === "fragment") {
      i++;
      const fragName = tokens[i]?.kind === "name" ? tokens[i].value : null;
      if (fragName) i++;
      if (tokens[i]?.kind === "name" && tokens[i].value === "on") i++;
      if (tokens[i]?.kind === "name") i++;
      i = skipDirectives(tokens, i);
      if (tokens[i]?.value === "{") {
        if (fragName) fragments.set(fragName, i);
        i = skipBalanced(tokens, i, "{", "}");
      }
      continue;
    }

    i++;
  }

  return { operations, fragments };
}

function selectOperation(operations: readonly ParsedOperation[], explicitName?: string | null): ParsedOperation | undefined {
  const trimmed = explicitName?.trim() || null;
  if (trimmed) {
    const matched = operations.find((op) => op.name === trimmed);
    if (matched) return matched;
  }
  return operations[0];
}

export function extractOperationInfo(
  query: string | undefined,
  explicitName?: string | null,
): { operationName: string | null; operationKind: GraphqlOperationKind } {
  const normalizedExplicit = explicitName?.trim() || null;
  if (!query || !query.trim()) {
    return { operationName: normalizedExplicit, operationKind: "unknown" };
  }
  const tokens = tokenizeGraphql(query);
  const { operations } = parseDocumentStructure(tokens);
  const op = selectOperation(operations, normalizedExplicit);
  if (!op) {
    return { operationName: normalizedExplicit, operationKind: "unknown" };
  }
  return {
    operationName: op.name ?? normalizedExplicit,
    operationKind: op.kind,
  };
}

function collectSelectionFields(
  tokens: readonly Token[],
  selectionStart: number,
  fragments: ReadonlyMap<string, number>,
  visitedFragments: Set<string>,
  fields: string[],
  seen: Set<string>,
): void {
  if (tokens[selectionStart]?.value !== "{") return;
  let i = selectionStart + 1;

  while (i < tokens.length && tokens[i].value !== "}") {
    const tok = tokens[i];

    if (tok.kind === "punct" && tok.value === "...") {
      i++;
      if (tokens[i]?.kind === "name" && tokens[i].value === "on") {
        i++;
        if (tokens[i]?.kind === "name") i++;
        i = skipDirectives(tokens, i);
        if (tokens[i]?.value === "{") {
          collectSelectionFields(tokens, i, fragments, visitedFragments, fields, seen);
          i = skipBalanced(tokens, i, "{", "}");
        }
        continue;
      }
      if (tokens[i]?.value === "@" || tokens[i]?.value === "{") {
        i = skipDirectives(tokens, i);
        if (tokens[i]?.value === "{") {
          collectSelectionFields(tokens, i, fragments, visitedFragments, fields, seen);
          i = skipBalanced(tokens, i, "{", "}");
        }
        continue;
      }
      if (tokens[i]?.kind === "name") {
        const fragName = tokens[i].value;
        i++;
        i = skipDirectives(tokens, i);
        const fragStart = fragments.get(fragName);
        if (fragStart !== undefined && !visitedFragments.has(fragName)) {
          visitedFragments.add(fragName);
          collectSelectionFields(tokens, fragStart, fragments, visitedFragments, fields, seen);
        }
        continue;
      }
      continue;
    }

    if (tok.kind === "name") {
      let fieldName = tok.value;
      i++;
      if (tokens[i]?.kind === "punct" && tokens[i].value === ":") {
        i++;
        if (tokens[i]?.kind === "name") {
          fieldName = tokens[i].value;
          i++;
        }
      }
      if (fieldName !== "__typename" && !seen.has(fieldName)) {
        seen.add(fieldName);
        fields.push(fieldName);
      }
      if (tokens[i]?.value === "(") i = skipBalanced(tokens, i, "(", ")");
      i = skipDirectives(tokens, i);
      if (tokens[i]?.value === "{") i = skipBalanced(tokens, i, "{", "}");
      continue;
    }

    i++;
  }
}

export function extractRootFields(query: string | null | undefined, explicitName?: string | null): string[] {
  if (!query || !query.trim()) return [];
  const tokens = tokenizeGraphql(query);
  const { operations, fragments } = parseDocumentStructure(tokens);
  const op = selectOperation(operations, explicitName);
  if (!op) return [];
  const fields: string[] = [];
  collectSelectionFields(tokens, op.selectionStart, fragments, new Set(), fields, new Set());
  return fields;
}

// ---- Proxy helpers --------------------------------------------------------------------------

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const SECRET_KEY_PATTERN = /authorization|cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|signature|card|cvc|cvv/i;

function sanitizeVariables(value: unknown, key = "", depth = 0): unknown {
  if (SECRET_KEY_PATTERN.test(key)) return value == null ? value : "[redacted]";
  if (Array.isArray(value)) return depth > 5 ? "[deep]" : value.map((item) => sanitizeVariables(item, key, depth + 1));
  if (value && typeof value === "object") {
    if (depth > 5) return "[deep]";
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeVariables(v, k, depth + 1);
    }
    return out;
  }
  return value;
}

function readStream(stream: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

function decodeResponseBody(buf: Buffer, encodingHeader: string | string[] | undefined): string {
  const encoding = (Array.isArray(encodingHeader) ? encodingHeader[0] : encodingHeader)?.toLowerCase().trim();
  try {
    if (encoding === "gzip") return gunzipSync(buf).toString("utf8");
    if (encoding === "deflate") return inflateSync(buf).toString("utf8");
    if (encoding === "br") return brotliDecompressSync(buf).toString("utf8");
  } catch {
    // Fall through to raw UTF-8 decode if decompression fails.
  }
  return buf.toString("utf8");
}

function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return null;
}

function forwardHeaders(rawHeaders: http.IncomingHttpHeaders, bodyLength: number): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (value === undefined || lower === "host" || HOP_BY_HOP_HEADERS.has(lower)) continue;
    headers[lower] = value;
  }
  if (bodyLength > 0) {
    headers["content-length"] = String(bodyLength);
  }
  return headers;
}

function responseHeadersForClient(rawHeaders: http.IncomingHttpHeaders, bodyLength: number): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (value === undefined || HOP_BY_HOP_HEADERS.has(lower)) continue;
    headers[lower] = value;
  }
  headers["content-length"] = String(bodyLength);
  return headers;
}

function parseGraphqlRequest(
  contentType: string,
  bodyText: string,
): { query: string | null; variables: Record<string, unknown> | null; explicitOperationName: string | null } {
  const ct = contentType.toLowerCase();
  if (ct.includes("application/graphql")) {
    return {
      query: bodyText.trim() ? bodyText : null,
      variables: null,
      explicitOperationName: null,
    };
  }
  if (ct.includes("json") || bodyText.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const query = typeof record.query === "string" ? record.query : null;
        const explicitOperationName = typeof record.operationName === "string" ? record.operationName : null;
        const rawVars = record.variables;
        const variables =
          rawVars && typeof rawVars === "object" && !Array.isArray(rawVars)
            ? (sanitizeVariables(rawVars) as Record<string, unknown>)
            : null;
        return { query, variables, explicitOperationName };
      }
    } catch {
      // Not valid JSON
    }
  }
  return { query: null, variables: null, explicitOperationName: null };
}

function parseGraphqlResponse(
  bodyText: string,
  isGraphqlPath: boolean,
): { graphqlErrors: unknown[]; dataNull: boolean } {
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith("{")) {
    return { graphqlErrors: [], dataNull: isGraphqlPath };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { graphqlErrors: [], dataNull: isGraphqlPath };
    }
    const record = parsed as Record<string, unknown>;
    let graphqlErrors: unknown[] = [];
    if (Array.isArray(record.errors)) {
      graphqlErrors = record.errors;
    } else if (typeof record.errors === "string") {
      graphqlErrors = [{ message: record.errors }];
    } else if (record.errors !== undefined && record.errors !== null) {
      graphqlErrors = [record.errors];
    } else if (typeof record.error === "string") {
      graphqlErrors = [{ message: record.error }];
    }
    return {
      graphqlErrors,
      dataNull: record.data == null,
    };
  } catch {
    return { graphqlErrors: [], dataNull: isGraphqlPath };
  }
}

function sendUpstream(
  targetBase: URL,
  method: string,
  requestPath: string,
  headers: http.OutgoingHttpHeaders,
  body: Buffer,
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const upstreamUrl = new URL(requestPath, targetBase);
    const transport = upstreamUrl.protocol === "https:" ? https : http;
    const req = transport.request(
      upstreamUrl,
      {
        method,
        headers,
      },
      (res) => {
        readStream(res)
          .then((resBody) => {
            resolve({
              statusCode: res.statusCode ?? 502,
              headers: res.headers,
              body: resBody,
            });
          })
          .catch(reject);
      },
    );
    req.on("error", reject);
    if (body.byteLength > 0) req.write(body);
    req.end();
  });
}

// ---- Recording proxy server -----------------------------------------------------------------

export async function startRecordingProxy(options: {
  targetUrl: string;
  traceFile: string;
  port?: number;
}): Promise<RecordingProxy> {
  const targetBase = new URL(options.targetUrl);
  mkdirSync(dirname(options.traceFile), { recursive: true });

  let currentStep = "init";
  let seq = 0;

  const appendTrace = (entry: GraphqlTraceEntry) => {
    appendFileSync(options.traceFile, `${JSON.stringify(entry)}\n`, "utf8");
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const requestUrl = req.url ?? "/";

    if (method === "POST" && requestUrl === "/__harness/step") {
      try {
        const body = await readStream(req);
        const parsed = JSON.parse(body.toString("utf8")) as { step?: unknown };
        if (typeof parsed?.step === "string" && parsed.step.trim()) {
          currentStep = parsed.step.trim();
        }
      } catch {
        // Ignore malformed step payloads and keep current step.
      }
      res.writeHead(204);
      res.end();
      return;
    }

    const started = performance.now();
    const time = new Date().toISOString();
    const step = currentStep;
    const reqSeq = ++seq;
    const reqPath = new URL(requestUrl, "http://127.0.0.1").pathname;
    const isGraphqlPath = /\/api\/[^/]+\/graphql\.json$/i.test(reqPath) || reqPath.includes("/graphql");

    let reqBody: Buffer;
    try {
      reqBody = await readStream(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendTrace({
        seq: reqSeq,
        time,
        step,
        method,
        path: reqPath,
        status: 400,
        durationMs: Math.round((performance.now() - started) * 10) / 10,
        requestId: null,
        operationName: null,
        operationKind: "unknown",
        query: null,
        variables: null,
        graphqlErrors: [],
        dataNull: isGraphqlPath,
        responseBytes: 0,
        error: message,
      });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "Failed to read request body" }] }));
      return;
    }

    const reqContentType = firstHeaderValue(req.headers["content-type"]) ?? "";
    const reqBodyText = reqBody.byteLength > 0 ? reqBody.toString("utf8") : "";
    const { query, variables, explicitOperationName } = parseGraphqlRequest(reqContentType, reqBodyText);
    const { operationName, operationKind } = extractOperationInfo(query ?? undefined, explicitOperationName);

    try {
      const upstream = await sendUpstream(
        targetBase,
        method,
        requestUrl,
        forwardHeaders(req.headers, reqBody.byteLength),
        reqBody,
      );
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      const decodedResponse = decodeResponseBody(upstream.body, upstream.headers["content-encoding"]);
      const { graphqlErrors, dataNull } = parseGraphqlResponse(decodedResponse, isGraphqlPath);
      const requestId = firstHeaderValue(upstream.headers["x-request-id"]);

      appendTrace({
        seq: reqSeq,
        time,
        step,
        method,
        path: reqPath,
        status: upstream.statusCode,
        durationMs,
        requestId,
        operationName,
        operationKind,
        query,
        variables,
        graphqlErrors,
        dataNull,
        responseBytes: upstream.body.byteLength,
      });

      res.writeHead(upstream.statusCode, responseHeadersForClient(upstream.headers, upstream.body.byteLength));
      res.end(upstream.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      const payload = Buffer.from(JSON.stringify({ errors: [{ message: "Proxy upstream error" }] }));

      appendTrace({
        seq: reqSeq,
        time,
        step,
        method,
        path: reqPath,
        status: 502,
        durationMs,
        requestId: null,
        operationName,
        operationKind,
        query,
        variables,
        graphqlErrors: [{ message }],
        dataNull: true,
        responseBytes: payload.byteLength,
        error: message,
      });

      res.writeHead(502, {
        "content-type": "application/json",
        "content-length": String(payload.byteLength),
      });
      res.end(payload);
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Recording proxy failed to bind to a TCP port"));
        return;
      }
      resolve(addr.port);
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    setStep(step: string) {
      if (step.trim()) currentStep = step.trim();
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
