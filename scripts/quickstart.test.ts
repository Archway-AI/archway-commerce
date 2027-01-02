import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createDemoStorefrontServer, resolveBrowserOrigins } from "../examples/demo-storefront/server.ts";

const QUICKSTART_SH = fileURLToPath(new URL("./quickstart.sh", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SHELLS = [
  ...(existsSync("/bin/bash") ? ["/bin/bash"] : []),
  "bash",
];

function readEnvWithQuickstart(shell: string, envFileContent: string | null, key: string, defaultValue: string): string {
  const dir = mkdtempSync(join(tmpdir(), "quickstart-env-test-"));
  try {
    if (envFileContent !== null) {
      writeFileSync(join(dir, ".env"), envFileContent, "utf8");
    }
    return execFileSync(
      shell,
      ["-c", 'source "$1" && read_env_value "$2" "$3"', "_", QUICKSTART_SH, key, defaultValue],
      { cwd: dir, encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("quickstart.sh passes bash -n syntax validation", () => {
  for (const shell of SHELLS) {
    execFileSync(shell, ["-n", QUICKSTART_SH], { encoding: "utf8" });
  }
});

test("quickstart.sh prints usage on --help and exits 2 on unknown options", () => {
  for (const shell of SHELLS) {
    const help = spawnSync(shell, [QUICKSTART_SH, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: \.\/scripts\/quickstart\.sh \[--prebuilt\] \[--tour\] \[--mcp\] \[--storefront\] \[--allow-legacy-image\]/);
    assert.match(help.stdout, /--tour\s+Run the strict checkout-to-refund tour/);
    assert.match(help.stdout, /--mcp\s+Also mint a 30-day agent key/);
    assert.match(help.stdout, /--storefront\s+Also start the zero-dependency Demo Storefront/);
    assert.match(help.stdout, /--allow-legacy-image\s+Permit HTTP 404 from \/ready/);

    const bad = spawnSync(shell, [QUICKSTART_SH, "--nope"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown option: --nope/);
  }
});

test("read_env_value strips optional leading export and unquoted inline comments across bash versions", () => {
  const cases: ReadonlyArray<{ name: string; env: string | null; key: string; fallback: string; expected: string }> = [
    { name: "missing .env file", env: null, key: "FOO", fallback: "def", expected: "def" },
    { name: "plain key=value", env: "FOO=bar\n", key: "FOO", fallback: "def", expected: "bar" },
    { name: "export with inline comment", env: "export FOO=bar # comment\n", key: "FOO", fallback: "def", expected: "bar" },
    { name: "export with extra spaces and tab comment", env: "  export   FOO = bar\t# tab comment\n", key: "FOO", fallback: "def", expected: "bar" },
    { name: "export prefix does not match export_FOO", env: "export_FOO=wrong\n", key: "FOO", fallback: "def", expected: "def" },
    { name: "unquoted inline comment without export", env: "COMMERCE_PORT=4400 # custom port\n", key: "COMMERCE_PORT", fallback: "4318", expected: "4400" },
    { name: "unquoted value keeps embedded hash without leading whitespace", env: "FOO=bar#literal # trailing\n", key: "FOO", fallback: "def", expected: "bar#literal" },
    { name: "unquoted hash-only value falls back to default", env: "FOO=# unset\n", key: "FOO", fallback: "def", expected: "def" },
    { name: "double-quoted value preserves hash and drops trailing comment", env: 'export FOO="bar # inside" # outside\n', key: "FOO", fallback: "def", expected: "bar # inside" },
    { name: "single-quoted value preserves hash and drops trailing comment", env: "export FOO='bar # inside' # outside\n", key: "FOO", fallback: "def", expected: "bar # inside" },
    { name: "double-quoted value unescapes quotes and backslashes", env: 'FOO="a\\"b\\\\c" # note\n', key: "FOO", fallback: "def", expected: 'a"b\\c' },
    { name: "CRLF line endings with export and inline comment", env: "export FOO=bar # crlf\r\n", key: "FOO", fallback: "def", expected: "bar" },
    { name: "commented line is ignored", env: "# export FOO=ignored\n", key: "FOO", fallback: "def", expected: "def" },
    { name: "last definition wins", env: "FOO=first\nexport FOO=second # wins\n", key: "FOO", fallback: "def", expected: "second" },
    { name: "empty override falls back to default", env: "FOO=first\nFOO= # cleared\n", key: "FOO", fallback: "def", expected: "def" },
  ];

  for (const shell of SHELLS) {
    for (const tc of cases) {
      assert.equal(
        readEnvWithQuickstart(shell, tc.env, tc.key, tc.fallback),
        tc.expected,
        `${shell}: ${tc.name}`,
      );
    }
  }
});

const OWNER_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const OWNER_KEY = "cmk_owner_test_value";
const AGENT_KEY = "cmk_agent_test_value";
const DEMO_ORG = "00000000-0000-4000-8000-000000000001";
const SESSION_SECRET = "s".repeat(32);
const FILLED_ENV = `POSTGRES_PASSWORD=aa\nPOSTGRES_APP_PASSWORD=bb\nADMIN_SESSION_SECRET=${SESSION_SECRET}\n`;
const EXAMPLE_ENV = "# copied from .env.example\nPOSTGRES_PASSWORD=\nPOSTGRES_APP_PASSWORD=\nADMIN_SESSION_SECRET=\nARCHWAY_ADMIN_TOKEN=\n";

function validateWithQuickstart(shell: string, envFileContent: string, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quickstart-validate-test-"));
  try {
    writeFileSync(join(dir, ".env"), envFileContent, "utf8");
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.POSTGRES_PASSWORD;
    delete env.POSTGRES_APP_PASSWORD;
    delete env.ADMIN_SESSION_SECRET;
    Object.assign(env, extraEnv);
    return spawnSync(shell, ["-c", 'source "$1" && validate_compose_env', "_", QUICKSTART_SH], { cwd: dir, encoding: "utf8", env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("validate_compose_env rejects an existing .env with empty Compose secrets or a short ADMIN_SESSION_SECRET", () => {
  for (const shell of SHELLS) {
    const empty = validateWithQuickstart(shell, EXAMPLE_ENV);
    assert.equal(empty.status, 1, `${shell}: ${empty.stderr}`);
    assert.match(empty.stderr, /has no value for:\n {2}POSTGRES_PASSWORD\n {2}POSTGRES_APP_PASSWORD\n {2}ADMIN_SESSION_SECRET\n/);
    assert.match(empty.stderr, /copied from \.env\.example/);
    assert.match(empty.stderr, /mv \.env \.env\.bak && \.\/scripts\/quickstart\.sh/);
    assert.match(empty.stderr, /POSTGRES_APP_PASSWORD=\$\(openssl rand -hex 32\)/);
    assert.match(empty.stderr, /ADMIN_SESSION_SECRET=\$\(openssl rand -hex 32\)/);

    const oneMissing = validateWithQuickstart(shell, `POSTGRES_PASSWORD=aa\nPOSTGRES_APP_PASSWORD= # todo\nADMIN_SESSION_SECRET=${SESSION_SECRET}\n`);
    assert.equal(oneMissing.status, 1);
    assert.doesNotMatch(oneMissing.stderr, /^ {2}POSTGRES_PASSWORD$/m);
    assert.match(oneMissing.stderr, /^ {2}POSTGRES_APP_PASSWORD$/m);

    const shortSecret = validateWithQuickstart(shell, `POSTGRES_PASSWORD=aa\nPOSTGRES_APP_PASSWORD=bb\nADMIN_SESSION_SECRET=${"s".repeat(31)}\n`);
    assert.equal(shortSecret.status, 1, `${shell}: short ADMIN_SESSION_SECRET must fail`);
    assert.match(shortSecret.stderr, /ADMIN_SESSION_SECRET must be at least 32 characters/);

    const filled = validateWithQuickstart(shell, FILLED_ENV);
    assert.equal(filled.status, 0, filled.stderr);
    assert.equal(filled.stderr, "");

    const prebuiltDir = mkdtempSync(join(tmpdir(), "quickstart-prebuilt-validate-"));
    try {
      writeFileSync(join(prebuiltDir, ".env"), EXAMPLE_ENV, "utf8");
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.POSTGRES_PASSWORD;
      delete env.POSTGRES_APP_PASSWORD;
      delete env.ADMIN_SESSION_SECRET;
      const prebuiltEmpty = spawnSync(
        shell,
        ["-c", 'source "$1" && PREBUILT=1 && validate_compose_env', "_", QUICKSTART_SH],
        { cwd: prebuiltDir, encoding: "utf8", env },
      );
      assert.equal(prebuiltEmpty.status, 1, `${shell}: prebuilt empty .env must fail`);
      assert.match(prebuiltEmpty.stderr, /mv \.env \.env\.bak && \.\/scripts\/quickstart\.sh --prebuilt/);
    } finally {
      rmSync(prebuiltDir, { recursive: true, force: true });
    }

    const fromShell = validateWithQuickstart(shell, EXAMPLE_ENV, {
      POSTGRES_PASSWORD: "x",
      POSTGRES_APP_PASSWORD: "y",
      ADMIN_SESSION_SECRET: SESSION_SECRET,
    });
    assert.equal(fromShell.status, 0, `${shell}: shell values satisfy Compose interpolation: ${fromShell.stderr}`);
  }
});

type StubRunOptions = {
  readyStatus?: string;
  storefrontHealthStatus?: string;
  storefrontRootStatus?: string;
  /** string => stub host node returning this version; null => PATH with no node binary; undefined => inherit host PATH. */
  nodeStubVersion?: string | null;
  tourExitCode?: number;
  extraEnv?: Record<string, string>;
};

function buildPathWithoutNode(binDir: string): string {
  const safeBin = join(binDir, "posix");
  mkdirSync(safeBin, { recursive: true });
  for (const cmd of ["awk", "bash", "cat", "chmod", "dirname", "env", "mkdir", "openssl", "rm", "tr"]) {
    const resolved = spawnSync("bash", ["-c", 'command -v "$1"', "_", cmd], { encoding: "utf8" });
    const target = resolved.stdout.trim();
    if (resolved.status === 0 && target) {
      symlinkSync(target, join(safeBin, cmd));
    }
  }
  return `${binDir}:${safeBin}`;
}

function runQuickstartWithStubs(args: string[], envFileContent: string, readyStatusOrOpts: string | StubRunOptions = "200") {
  const opts: StubRunOptions = typeof readyStatusOrOpts === "string"
    ? { readyStatus: readyStatusOrOpts }
    : readyStatusOrOpts;
  const readyStatus = opts.readyStatus ?? "200";
  const storefrontHealthStatus = opts.storefrontHealthStatus ?? "200";
  const storefrontRootStatus = opts.storefrontRootStatus ?? "200";
  const tourExitCode = opts.tourExitCode ?? 0;
  const root = mkdtempSync(join(tmpdir(), "quickstart-run-test-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "examples", "demo-storefront"), { recursive: true });
    copyFileSync(QUICKSTART_SH, join(root, "scripts", "quickstart.sh"));
    copyFileSync(join(REPO_ROOT, "docker-compose.prebuilt.yml"), join(root, "docker-compose.prebuilt.yml"));
    copyFileSync(
      join(REPO_ROOT, "examples", "demo-storefront", "docker-compose.storefront.yml"),
      join(root, "examples", "demo-storefront", "docker-compose.storefront.yml"),
    );
    writeFileSync(join(root, "examples", "tour.ts"), "// tour fixture marker\nconsole.log('tour ok');\n", "utf8");
    writeFileSync(join(root, ".env"), envFileContent, "utf8");
    const log = join(root, "calls.log");
    const envLog = join(root, "env.log");
    const stdinLog = join(root, "stdin.log");
    const stub = (name: string, body: string) => {
      writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\nprintf '${name} %s\\n' "$*" >> "$STUB_LOG"\n${body}\n`, "utf8");
      chmodSync(join(root, "bin", name), 0o755);
    };
    stub("docker", [
      'case "$*" in',
      '  *" up -d --wait"*)',
      '    printf \'compose_env ARCHWAY_ENGINE_IMAGE=%s\\n\' "${ARCHWAY_ENGINE_IMAGE:-}" >> "$ENV_LOG" ;;',
      `  *"gov-keys.ts create"*"--kind person"*) printf 'id   ${OWNER_ID}\\nkey  ${OWNER_KEY}\\n' ;;`,
      `  *"gov-keys.ts create"*"--kind agent"*) printf 'id   agent-id\\nkey  ${AGENT_KEY}\\n' ;;`,
      '  *"--input-type=module-typescript - --strict --refund"*)',
      '    printf \'docker_env ARCHWAY_OWNER_KEY=%s ARCHWAY_API_URL=%s ADMIN_BASE_URL=%s ARCHWAY_STOREFRONT_TOKEN=%s\\n\' "${ARCHWAY_OWNER_KEY:-}" "${ARCHWAY_API_URL:-}" "${ADMIN_BASE_URL:-}" "${ARCHWAY_STOREFRONT_TOKEN:-}" >> "$ENV_LOG"',
      '    cat > "$STDIN_LOG"',
      '    printf \'6. Cleanup       Refunded 27.50 CAD back to gift card ...2026 (order #1001 REFUNDED)\\n\'',
      '    exit "$TOUR_EXIT_CODE" ;;',
      "esac",
      "exit 0",
    ].join("\n"));
    stub("curl", [
      'case "$*" in',
      '  *"%{http_code}"*/ready) printf \'%s\' "$READY_STATUS" ;;',
      '  *"%{http_code}"*/health) printf \'%s\' "$STOREFRONT_HEALTH_STATUS" ;;',
      '  *"%{http_code}"*/) printf \'%s\' "$STOREFRONT_ROOT_STATUS" ;;',
      "esac",
      "exit 0",
    ].join("\n"));

    let pathValue = `${join(root, "bin")}:${process.env.PATH}`;
    if (opts.nodeStubVersion === null) {
      pathValue = buildPathWithoutNode(join(root, "bin"));
    } else if (typeof opts.nodeStubVersion === "string") {
      stub("node", [
        'if [ "${1:-}" = "--version" ]; then',
        `  printf '%s\\n' '${opts.nodeStubVersion}'`,
        "  exit 0",
        "fi",
        'printf \'node_env ARCHWAY_OWNER_KEY=%s ARCHWAY_API_URL=%s ADMIN_BASE_URL=%s ARCHWAY_STOREFRONT_TOKEN=%s\\n\' "${ARCHWAY_OWNER_KEY:-}" "${ARCHWAY_API_URL:-}" "${ADMIN_BASE_URL:-}" "${ARCHWAY_STOREFRONT_TOKEN:-}" >> "$ENV_LOG"',
        'printf \'6. Cleanup       Refunded 27.50 CAD back to gift card ...2026 (order #1001 REFUNDED)\\n\'',
        'exit "$TOUR_EXIT_CODE"',
      ].join("\n"));
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: pathValue,
      STUB_LOG: log,
      ENV_LOG: envLog,
      STDIN_LOG: stdinLog,
      READY_STATUS: readyStatus,
      STOREFRONT_HEALTH_STATUS: storefrontHealthStatus,
      STOREFRONT_ROOT_STATUS: storefrontRootStatus,
      TOUR_EXIT_CODE: String(tourExitCode),
    };
    for (const name of [
      "COMMERCE_PORT",
      "ADMIN_PORT",
      "STOREFRONT_PORT",
      "ARCHWAY_PUBLIC_URL",
      "ARCHWAY_ENGINE_IMAGE",
      "ARCHWAY_IMAGE_TAG",
      "COMMERCE_IMAGE_TAG",
      "POSTGRES_PASSWORD",
      "POSTGRES_APP_PASSWORD",
      "POSTGRES_APP_USER",
      "ADMIN_SESSION_SECRET",
      "ARCHWAY_OWNER_KEY",
      "ARCHWAY_ADMIN_KEY",
    ]) {
      delete env[name];
    }
    Object.assign(env, opts.extraEnv ?? {});
    const result = spawnSync("bash", [join(root, "scripts", "quickstart.sh"), ...args], { cwd: root, encoding: "utf8", env });
    const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
    const envTrace = existsSync(envLog) ? readFileSync(envLog, "utf8") : "";
    const stdinTrace = existsSync(stdinLog) ? readFileSync(stdinLog, "utf8") : "";
    const envFileAfter = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
    return { ...result, calls, envTrace, stdinTrace, envFileAfter, root };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("quickstart.sh stops before Docker Compose builds when the existing .env has empty passwords and preserves --prebuilt in recovery hint", () => {
  const run = runQuickstartWithStubs([], EXAMPLE_ENV);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Using existing \.env/);
  assert.match(run.stderr, /POSTGRES_PASSWORD/);
  assert.match(run.stderr, /mv \.env \.env\.bak && \.\/scripts\/quickstart\.sh$/m);
  assert.doesNotMatch(run.calls, /docker compose -f docker-compose\.yml (build|up|exec)/);

  const prebuiltRun = runQuickstartWithStubs(["--prebuilt"], EXAMPLE_ENV);
  assert.equal(prebuiltRun.status, 1, prebuiltRun.stdout + prebuiltRun.stderr);
  assert.match(prebuiltRun.stderr, /mv \.env \.env\.bak && \.\/scripts\/quickstart\.sh --prebuilt$/m);
  assert.doesNotMatch(prebuiltRun.calls, /docker compose -f docker-compose\.prebuilt\.yml (pull|up|exec)/);
});

test("quickstart.sh probes /health and /ready and prints the day-1 banner", () => {
  const run = runQuickstartWithStubs([], FILLED_ENV);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.calls, /^curl .*http:\/\/127\.0\.0\.1:4318\/health$/m);
  assert.match(run.calls, /^curl .*http:\/\/127\.0\.0\.1:4318\/ready$/m);
  assert.doesNotMatch(run.calls, /--kind agent/);
  for (const line of [
    /Discovery: +http:\/\/127\.0\.0\.1:4318\/$/m,
    /GraphQL Playground: +http:\/\/127\.0\.0\.1:4318\/playground$/m,
    /Storefront GraphQL: +http:\/\/127\.0\.0\.1:4318\/api\/2026-10\/graphql\.json$/m,
    /Storefront token: +prototype-not-a-secret/,
    /Admin GraphQL: +http:\/\/127\.0\.0\.1:4318\/admin\/api\/2026-10\/graphql\.json$/m,
    /Merchant Admin: +http:\/\/127\.0\.0\.1:3713\/sign-in$/m,
    new RegExp(`Demo owner key: +${OWNER_KEY}$`, "m"),
    new RegExp(`^  export ARCHWAY_OWNER_KEY='${OWNER_KEY}'$`, "m"),
    /1\. node examples\/tour\.ts +.*end-to-end \$0 order \+ Admin GraphQL verification/m,
    /docker compose exec -T -e ARCHWAY_OWNER_KEY="\$ARCHWAY_OWNER_KEY" app node examples\/tour\.ts$/m,
    /2\. pnpm install --frozen-lockfile && pnpm doctor --demo$/m,
    /3\. node examples\/storefront-graphql\/cart-checkout\.ts$/m,
    /4\. \.\/scripts\/quickstart\.sh --mcp /m,
    /5\. \.\/scripts\/quickstart\.sh --storefront  # live Demo Storefront with GraphQL Wire inspector \(or: node examples\/demo-storefront\/server\.ts\)$/m,
  ]) assert.match(run.stdout, line);
  assert.doesNotMatch(run.stdout, /ARCHWAY_OWNER_KEY=</, "must not print shell redirection placeholders");
  assert.doesNotMatch(run.stdout, /claude mcp add/);
  assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
});

test("quickstart.sh --mcp mints an agent key for the demo owner and prints Claude Code, JSON stdio, and Streamable HTTP MCP configs", () => {
  const run = runQuickstartWithStubs(["--mcp"], `${FILLED_ENV}COMMERCE_PORT=4400\n`);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(
    run.calls,
    new RegExp(`^docker compose -f docker-compose\\.yml exec -T app node scripts/gov-keys\\.ts create --org ${DEMO_ORG} --kind agent --on-behalf-of ${OWNER_ID} --display Quickstart MCP agent --expires-in-days 30$`, "m"),
  );
  assert.match(run.calls, /^curl .*http:\/\/127\.0\.0\.1:4400\/ready$/m);
  const cli = `${run.root}/packages/mcp/src/cli.ts`;
  const expectedNode = execFileSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).trim();
  assert.match(run.stdout, /over stdio from this checkout/);
  assert.ok(run.stdout.includes("claude mcp add archway-commerce \\\n"), run.stdout);
  assert.ok(run.stdout.includes("--env ARCHWAY_API_URL=http://127.0.0.1:4400 \\\n"));
  assert.ok(run.stdout.includes(`--env ARCHWAY_ORG_ID=${DEMO_ORG} \\\n`));
  assert.ok(run.stdout.includes(`--env ARCHWAY_AGENT_KEY=${AGENT_KEY} \\\n`));
  assert.ok(run.stdout.includes(`-- node ${cli} --toolsets core\n`));
  assert.ok(run.stdout.includes("Optional Streamable HTTP transport (http://127.0.0.1:4715/mcp"));
  assert.ok(run.stdout.includes(`ARCHWAY_API_URL=http://127.0.0.1:4400 ARCHWAY_ORG_ID=${DEMO_ORG} ARCHWAY_AGENT_KEY=${AGENT_KEY} \\\n  node ${cli} --http --port 4715 --toolsets core`));
  assert.ok(run.stdout.includes(`node ${cli} --check --toolsets core`));
  assert.match(run.stdout, /4\. Paste the MCP config below/);

  const start = run.stdout.indexOf("{\n  \"mcpServers\"");
  const end = run.stdout.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "prints an mcpServers JSON block");
  const config = JSON.parse(run.stdout.slice(start, end + 2)) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
  assert.deepEqual(config.mcpServers["archway-commerce"], {
    command: expectedNode,
    args: [cli, "--toolsets", "core"],
    env: { ARCHWAY_API_URL: "http://127.0.0.1:4400", ARCHWAY_ORG_ID: DEMO_ORG, ARCHWAY_AGENT_KEY: AGENT_KEY },
  });
  assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
});

test("print_mcp_config escapes JSON strings including control chars, resolves node, and falls back to node when absent from PATH", () => {
  for (const shell of SHELLS) {
    const out = execFileSync(
      shell,
      ["-c", 'source "$1" && print_mcp_config "http://127.0.0.1:4318" "org" "cmk_x" "/tmp/my \\"repo\\""', "_", QUICKSTART_SH],
      { encoding: "utf8" },
    );
    assert.ok(out.includes('-- node /tmp/my\\ \\"repo\\"/packages/mcp/src/cli.ts --toolsets core'), `${shell}: ${out}`);
    const start = out.indexOf("{\n");
    const end = out.indexOf("\n}\n", start);
    const config = JSON.parse(out.slice(start, end + 2)) as { mcpServers: { "archway-commerce": { command: string; args: string[] } } };
    assert.equal(config.mcpServers["archway-commerce"].args[0], '/tmp/my "repo"/packages/mcp/src/cli.ts');

    const noNodeBin = mkdtempSync(join(tmpdir(), "quickstart-nonode-"));
    try {
      const catPath = execFileSync(shell, ["-c", "command -v cat"], { encoding: "utf8" }).trim();
      symlinkSync(catPath, join(noNodeBin, "cat"));
      const noNodeOut = execFileSync(
        shell,
        ["-c", 'source "$1" && PATH="$2" print_mcp_config "http://127.0.0.1:4318" "org" "cmk_x" "/tmp/repo"', "_", QUICKSTART_SH, noNodeBin],
        { encoding: "utf8" },
      );
      const ns = noNodeOut.indexOf("{\n");
      const ne = noNodeOut.indexOf("\n}\n", ns);
      const noNodeConfig = JSON.parse(noNodeOut.slice(ns, ne + 2)) as { mcpServers: { "archway-commerce": { command: string } } };
      assert.equal(noNodeConfig.mcpServers["archway-commerce"].command, "node", `${shell}: fallback command`);
    } finally {
      rmSync(noNodeBin, { recursive: true, force: true });
    }

    const controlInput = 'a\\b"c\td\re\nf';
    const encoded = execFileSync(
      shell,
      ["-c", 'source "$1" && json_string "$2"', "_", QUICKSTART_SH, controlInput],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(encoded), controlInput, `${shell}: json_string control char roundtrip`);

    const sqPlain = execFileSync(
      shell,
      ["-c", 'source "$1" && shell_single_quote "$2"', "_", QUICKSTART_SH, "cmk_abc_123"],
      { encoding: "utf8" },
    );
    assert.equal(sqPlain, "'cmk_abc_123'", `${shell}: shell_single_quote plain`);

    const sqQuoted = execFileSync(
      shell,
      ["-c", 'source "$1" && eval "v=$(shell_single_quote "$2")" && printf "%s" "$v"', "_", QUICKSTART_SH, "a'b$c"],
      { encoding: "utf8" },
    );
    assert.equal(sqQuoted, "a'b$c", `${shell}: shell_single_quote roundtrip`);
  }
});

test("quickstart.sh requires HTTP 200 from /ready by default and fails clearly on 404", () => {
  const run = runQuickstartWithStubs(["--prebuilt"], FILLED_ENV, "404");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /\/ready \(HTTP 404\)/);
  assert.match(run.stderr, /--allow-legacy-image/);
  assert.doesNotMatch(run.stdout, /Demo owner key/);
});

test("quickstart.sh permits /ready 404 only when --allow-legacy-image is explicitly passed", () => {
  const run = runQuickstartWithStubs(["--prebuilt", "--allow-legacy-image"], FILLED_ENV, "404");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\/ready returned 404 \(permitted via --allow-legacy-image\)/);
  assert.match(run.stdout, new RegExp(`Demo owner key: +${OWNER_KEY}$`, "m"));
  assert.match(run.stdout, /Storefront GraphQL: +http:\/\/127\.0\.0\.1:4318\/api\/2026-10\/graphql\.json$/m);
  assert.match(run.stdout, /Discovery: +not available in this image tag$/m);
  assert.doesNotMatch(run.stdout, /\/playground$/m);
  assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
});

test("quickstart.sh fails with the PostgreSQL hint when /ready returns 503 even with --allow-legacy-image", () => {
  for (const args of [[], ["--allow-legacy-image"]]) {
    const run = runQuickstartWithStubs(args, FILLED_ENV, "503");
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /\/ready returned HTTP 503, so it cannot reach PostgreSQL/);
    assert.doesNotMatch(run.stdout, /Demo owner key/);
  }
});

test("quickstart.sh --prebuilt keeps --prebuilt in the container tour, MCP, and stop steps", () => {
  const run = runQuickstartWithStubs(["--prebuilt"], FILLED_ENV);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.calls, /^docker compose -f docker-compose\.prebuilt\.yml pull$/m);
  assert.match(run.stdout, new RegExp(`^  export ARCHWAY_OWNER_KEY='${OWNER_KEY}'$`, "m"));
  assert.match(run.stdout, /1\. node examples\/tour\.ts /m);
  assert.match(
    run.stdout,
    /docker compose -f docker-compose\.prebuilt\.yml exec -T -e ARCHWAY_OWNER_KEY="\$ARCHWAY_OWNER_KEY" app node examples\/tour\.ts$/m,
  );
  assert.match(run.stdout, /2\. pnpm install --frozen-lockfile && pnpm doctor --demo$/m);
  assert.match(run.stdout, /4\. \.\/scripts\/quickstart\.sh --prebuilt --mcp /m);
  assert.match(
    run.stdout,
    /5\. \.\/scripts\/quickstart\.sh --prebuilt --storefront  # live Demo Storefront with GraphQL Wire inspector \(or: node examples\/demo-storefront\/server\.ts\)$/m,
  );
  assert.match(run.stdout, /Discovery: +http:\/\/127\.0\.0\.1:4318\/$/m);
  assert.match(run.stdout, /Stop the stack: docker compose -f docker-compose\.prebuilt\.yml down/);
});

test("quickstart.sh includes ARCHWAY_API_URL in host and container tour next-steps when COMMERCE_PORT is customized", () => {
  const localRun = runQuickstartWithStubs([], `${FILLED_ENV}COMMERCE_PORT=4399\n`);
  assert.equal(localRun.status, 0, localRun.stdout + localRun.stderr);
  assert.match(
    localRun.stdout,
    /1\. ARCHWAY_API_URL=http:\/\/127\.0\.0\.1:4399 node examples\/tour\.ts /m,
  );
  assert.match(
    localRun.stdout,
    /docker compose exec -T -e ARCHWAY_API_URL=http:\/\/127\.0\.0\.1:4318 -e ARCHWAY_OWNER_KEY="\$ARCHWAY_OWNER_KEY" app node examples\/tour\.ts$/m,
  );
  assert.match(
    localRun.stdout,
    /3\. ARCHWAY_API_URL=http:\/\/127\.0\.0\.1:4399 node examples\/storefront-graphql\/cart-checkout\.ts$/m,
  );

  const prebuiltRun = runQuickstartWithStubs(["--prebuilt"], `${FILLED_ENV}COMMERCE_PORT=4399\n`);
  assert.equal(prebuiltRun.status, 0, prebuiltRun.stdout + prebuiltRun.stderr);
  assert.match(
    prebuiltRun.stdout,
    /1\. ARCHWAY_API_URL=http:\/\/127\.0\.0\.1:4399 node examples\/tour\.ts /m,
  );
  assert.match(
    prebuiltRun.stdout,
    /docker compose -f docker-compose\.prebuilt\.yml exec -T -e ARCHWAY_API_URL=http:\/\/127\.0\.0\.1:4318 -e ARCHWAY_OWNER_KEY="\$ARCHWAY_OWNER_KEY" app node examples\/tour\.ts$/m,
  );
});

test("node_tour_mode classifies Node 22/23/24/26 versions accurately across bash versions", () => {
  const cases: ReadonlyArray<[string, string]> = [
    ["v26.14.0", "native"],
    ["v25.0.0", "native"],
    ["v24.22.3", "native"],
    ["v24.0.0", "native"],
    ["v23.6.0", "native"],
    ["v23.5.0", "strip-types-flag"],
    ["v22.18.0", "native"],
    ["v22.17.1", "strip-types-flag"],
    ["v22.6.0", "strip-types-flag"],
    ["v22.5.1", "unsupported:v22.5.1"],
    ["v20.19.0", "unsupported:v20.19.0"],
    ["v18.20.0", "unsupported:v18.20.0"],
    ["v24", "unsupported:24"],
    ["", "unsupported:unknown"],
  ];

  for (const shell of SHELLS) {
    for (const [ver, expected] of cases) {
      const actual = execFileSync(
        shell,
        ["-c", 'source "$1" && node_tour_mode "$2"', "_", QUICKSTART_SH, ver],
        { encoding: "utf8" },
      );
      assert.equal(actual, expected, `${shell}: node_tour_mode(${JSON.stringify(ver)})`);
    }
  }
});

test("quickstart.sh --prebuilt --tour runs strict refund tour on host Node 24/26 via env only and prints clear next steps", () => {
  for (const nodeVersion of ["v26.14.0", "v24.22.3", "v22.18.0"]) {
    const run = runQuickstartWithStubs(["--prebuilt", "--tour"], FILLED_ENV, { nodeStubVersion: nodeVersion });
    assert.equal(run.status, 0, `${nodeVersion}: ${run.stdout}${run.stderr}`);
    assert.match(run.calls, new RegExp(`^node ${run.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/examples/tour\\.ts --strict --refund$`, "m"));
    assert.doesNotMatch(run.calls, /--experimental-strip-types/);
    assert.equal(run.calls.includes(OWNER_KEY), false, `${nodeVersion}: owner key must never appear in process argv`);
    assert.equal(run.envFileAfter.includes(OWNER_KEY), false, `${nodeVersion}: owner key must never be written to .env`);
    assert.match(
      run.envTrace,
      new RegExp(`^node_env ARCHWAY_OWNER_KEY=${OWNER_KEY} ARCHWAY_API_URL=http://127\\.0\\.0\\.1:4318 ADMIN_BASE_URL=http://127\\.0\\.0\\.1:3713 ARCHWAY_STOREFRONT_TOKEN=prototype-not-a-secret$`, "m"),
    );
    assert.match(run.stdout, /1\. Open Merchant Admin:\s+http:\/\/127\.0\.0\.1:3713\/sign-in$/m);
    assert.match(run.stdout, /2\. Open GraphQL Playground:\s+http:\/\/127\.0\.0\.1:4318\/playground$/m);
    assert.match(run.stdout, /3\. \.\/scripts\/quickstart\.sh --prebuilt --mcp /m);
    assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
  }
});

test("quickstart.sh --prebuilt --tour adds --experimental-strip-types on Node 22.6-22.17 without leaking owner key", () => {
  const run = runQuickstartWithStubs(["--prebuilt", "--tour"], FILLED_ENV, { nodeStubVersion: "v22.17.1" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(
    run.calls,
    new RegExp(`^node --experimental-strip-types ${run.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/examples/tour\\.ts --strict --refund$`, "m"),
  );
  assert.equal(run.calls.includes(OWNER_KEY), false, "owner key must never appear in process argv");
  assert.equal(run.envFileAfter.includes(OWNER_KEY), false, "owner key must never be written to .env");
  assert.match(run.envTrace, new RegExp(`ARCHWAY_OWNER_KEY=${OWNER_KEY}`));
});

test("quickstart.sh --prebuilt --tour falls back to Node 26 inside app container when host node is missing or < 22.6", () => {
  for (const nodeStubVersion of [null, "v20.19.0"] as const) {
    const label = nodeStubVersion ?? "missing";
    const run = runQuickstartWithStubs(["--prebuilt", "--tour"], FILLED_ENV, { nodeStubVersion });
    assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /running the strict checkout-to-refund tour inside the app container \(Node 26\)/);
    assert.match(
      run.calls,
      /^docker compose -f docker-compose\.prebuilt\.yml exec -T -e ARCHWAY_OWNER_KEY -e ARCHWAY_API_URL -e ADMIN_BASE_URL -e ARCHWAY_STOREFRONT_TOKEN app node --input-type=module-typescript - --strict --refund$/m,
    );
    assert.equal(run.calls.includes(OWNER_KEY), false, `${label}: owner key must never appear in docker compose exec argv`);
    assert.equal(run.envFileAfter.includes(OWNER_KEY), false, `${label}: owner key must never be written to .env`);
    assert.match(
      run.envTrace,
      new RegExp(`^docker_env ARCHWAY_OWNER_KEY=${OWNER_KEY} ARCHWAY_API_URL=http://127\\.0\\.0\\.1:4318 ADMIN_BASE_URL=http://127\\.0\\.0\\.1:3713 ARCHWAY_STOREFRONT_TOKEN=prototype-not-a-secret$`, "m"),
    );
    assert.match(run.stdinTrace, /\/\/ tour fixture marker/);
    assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
  }
});

test("quickstart.sh --prebuilt --tour fails clearly when host node is unavailable and COMMERCE_PORT differs from 4318", () => {
  const run = runQuickstartWithStubs(["--prebuilt", "--tour"], `${FILLED_ENV}COMMERCE_PORT=4400\n`, { nodeStubVersion: null });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /host Node\.js >= 22\.6 is required when COMMERCE_PORT \(4400\)/);
  assert.doesNotMatch(run.stdout, /Archway Commerce is running\./);
});

test("quickstart.sh --prebuilt --tour --mcp runs tour, mints MCP key, and avoids leaking owner key", () => {
  const run = runQuickstartWithStubs(["--prebuilt", "--tour", "--mcp"], FILLED_ENV, { nodeStubVersion: "v24.22.3" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.calls, /examples\/tour\.ts --strict --refund/);
  assert.match(run.calls, /--kind agent/);
  assert.equal(run.calls.includes(OWNER_KEY), false, "owner key must never appear in process argv");
  assert.match(run.stdout, /3\. Paste the MCP config below into your agent client$/m);
  assert.match(run.stdout, /claude mcp add archway-commerce/);
  assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
});

test("quickstart.sh --tour fails closed without printing running banner or minting MCP agent key when tour fails", () => {
  const run = runQuickstartWithStubs(["--prebuilt", "--tour", "--mcp"], FILLED_ENV, {
    nodeStubVersion: "v24.22.3",
    tourExitCode: 1,
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /The --tour verification failed/);
  assert.doesNotMatch(run.calls, /--kind agent/, "must not mint orphaned MCP key after tour failure");
  assert.doesNotMatch(run.stdout, /Archway Commerce is running\./);
});

test("quickstart.sh --tour --allow-legacy-image fails clearly when /ready returns 404", () => {
  const run = runQuickstartWithStubs(["--prebuilt", "--tour", "--allow-legacy-image"], FILLED_ENV, {
    readyStatus: "404",
    nodeStubVersion: "v24.22.3",
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /--tour requires a current image that exposes \/ready/);
  assert.doesNotMatch(run.calls, /examples\/tour\.ts/);
});

test("resolve_storefront_engine_image matches prebuilt tag, overrides, and local source builds across bash versions", () => {
  const prebuiltCompose = readFileSync(join(REPO_ROOT, "docker-compose.prebuilt.yml"), "utf8");
  const defaultTagMatch = /COMMERCE_IMAGE_TAG:-([^}]+)\}/.exec(prebuiltCompose);
  assert.ok(defaultTagMatch, "expected default tag in docker-compose.prebuilt.yml");
  const defaultTag = defaultTagMatch[1]!;

  for (const shell of SHELLS) {
    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ["ARCHWAY_ENGINE_IMAGE", "ARCHWAY_IMAGE_TAG", "COMMERCE_IMAGE_TAG"]) delete baseEnv[key];

    const sourceMode = execFileSync(
      shell,
      ["-c", 'source "$1" && PREBUILT=0 && resolve_storefront_engine_image', "_", QUICKSTART_SH],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...baseEnv, ARCHWAY_ENGINE_IMAGE: "ghcr.io/archway-ai/archway-commerce:stale" } },
    );
    assert.equal(sourceMode, "archway-commerce:local", `${shell}: source mode must always match local image`);

    const prebuiltDefault = execFileSync(
      shell,
      ["-c", 'source "$1" && PREBUILT=1 && resolve_storefront_engine_image', "_", QUICKSTART_SH],
      { cwd: REPO_ROOT, encoding: "utf8", env: baseEnv },
    );
    assert.equal(prebuiltDefault, `ghcr.io/archway-ai/archway-commerce:${defaultTag}`, `${shell}: prebuilt default tag`);

    const prebuiltTag = execFileSync(
      shell,
      ["-c", 'source "$1" && PREBUILT=1 && resolve_storefront_engine_image', "_", QUICKSTART_SH],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...baseEnv, ARCHWAY_IMAGE_TAG: "0.9.9-test" } },
    );
    assert.equal(prebuiltTag, "ghcr.io/archway-ai/archway-commerce:0.9.9-test", `${shell}: ARCHWAY_IMAGE_TAG override`);

    const prebuiltDigest = execFileSync(
      shell,
      ["-c", 'source "$1" && PREBUILT=1 && resolve_storefront_engine_image', "_", QUICKSTART_SH],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...baseEnv, ARCHWAY_ENGINE_IMAGE: "ghcr.io/archway-ai/archway-commerce@sha256:deadbeef" } },
    );
    assert.equal(prebuiltDigest, "ghcr.io/archway-ai/archway-commerce@sha256:deadbeef", `${shell}: explicit digest pin`);
  }
});

test("quickstart.sh --prebuilt --storefront overlays demo storefront, probes :4321, prints summary and exact shutdown command", () => {
  const prebuiltCompose = readFileSync(join(REPO_ROOT, "docker-compose.prebuilt.yml"), "utf8");
  const defaultTagMatch = /COMMERCE_IMAGE_TAG:-([^}]+)\}/.exec(prebuiltCompose);
  assert.ok(defaultTagMatch);
  const expectedImage = `ghcr.io/archway-ai/archway-commerce:${defaultTagMatch[1]!}`;

  const run = runQuickstartWithStubs(["--prebuilt", "--storefront"], FILLED_ENV);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(
    run.calls,
    /^docker compose -f docker-compose\.prebuilt\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml pull$/m,
  );
  assert.match(
    run.calls,
    /^docker compose -f docker-compose\.prebuilt\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml up -d --wait$/m,
  );
  assert.match(run.envTrace, new RegExp(`^compose_env ARCHWAY_ENGINE_IMAGE=${expectedImage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.match(run.calls, /^curl .*http:\/\/127\.0\.0\.1:4321\/health$/m);
  assert.match(run.calls, /^curl .*http:\/\/127\.0\.0\.1:4321\/$/m);
  assert.match(run.stdout, /Demo Storefront:\s+http:\/\/127\.0\.0\.1:4321  \(live GraphQL Wire inspector\)$/m);
  assert.match(run.stdout, /1\. Open Demo Storefront:\s+http:\/\/127\.0\.0\.1:4321  \(live GraphQL Wire inspector\)$/m);
  assert.match(run.stdout, /5\. \.\/scripts\/quickstart\.sh --prebuilt --storefront --mcp /m);
  assert.match(
    run.stdout,
    /Stop the stack: docker compose -f docker-compose\.prebuilt\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml down$/m,
  );
  assert.doesNotMatch(run.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
});

test("quickstart.sh --storefront in source mode uses archway-commerce:local, respects STOREFRONT_PORT, and works with --tour and --mcp", () => {
  const localRun = runQuickstartWithStubs(["--storefront"], `${FILLED_ENV}STOREFRONT_PORT=4421\n`);
  assert.equal(localRun.status, 0, localRun.stdout + localRun.stderr);
  assert.match(
    localRun.calls,
    /^docker compose -f docker-compose\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml build app admin$/m,
  );
  assert.match(localRun.envTrace, /^compose_env ARCHWAY_ENGINE_IMAGE=archway-commerce:local$/m);
  assert.match(localRun.calls, /^curl .*http:\/\/127\.0\.0\.1:4421\/health$/m);
  assert.match(localRun.calls, /^curl .*http:\/\/127\.0\.0\.1:4421\/$/m);
  assert.match(localRun.stdout, /Demo Storefront:\s+http:\/\/127\.0\.0\.1:4421  \(live GraphQL Wire inspector\)$/m);
  assert.match(
    localRun.stdout,
    /Stop the stack: docker compose -f docker-compose\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml down$/m,
  );

  const combined = runQuickstartWithStubs(["--prebuilt", "--tour", "--mcp", "--storefront"], FILLED_ENV, {
    nodeStubVersion: "v24.22.3",
  });
  assert.equal(combined.status, 0, combined.stdout + combined.stderr);
  assert.match(combined.calls, /examples\/tour\.ts --strict --refund/);
  assert.match(combined.calls, /--kind agent/);
  assert.equal(combined.calls.includes(OWNER_KEY), false, "owner key must never appear in process argv");
  assert.match(combined.stdout, /Demo Storefront:\s+http:\/\/127\.0\.0\.1:4321  \(live GraphQL Wire inspector\)$/m);
  assert.match(combined.stdout, /1\. Open Demo Storefront:\s+http:\/\/127\.0\.0\.1:4321  \(live GraphQL Wire inspector\)$/m);
  assert.match(combined.stdout, /2\. Open Merchant Admin:\s+http:\/\/127\.0\.0\.1:3713\/sign-in$/m);
  assert.match(combined.stdout, /4\. Paste the MCP config below into your agent client$/m);
  assert.match(combined.stdout, /claude mcp add archway-commerce/);
  assert.match(
    combined.stdout,
    /Stop the stack: docker compose -f docker-compose\.prebuilt\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml down$/m,
  );
  assert.doesNotMatch(combined.stdout, /[\u2013\u2014]/, "no en or em dashes in output");
});

test("quickstart.sh --storefront fails closed with diagnostics when storefront readiness fails and preserves --storefront in env error hint", () => {
  const healthFail = runQuickstartWithStubs(["--prebuilt", "--storefront", "--mcp"], FILLED_ENV, {
    storefrontHealthStatus: "503",
  });
  assert.equal(healthFail.status, 1, healthFail.stdout + healthFail.stderr);
  assert.match(healthFail.stderr, /demo storefront did not answer http:\/\/127\.0\.0\.1:4321\/health \(HTTP 503\)/);
  assert.match(
    healthFail.stderr,
    /docker compose -f docker-compose\.prebuilt\.yml -f examples\/demo-storefront\/docker-compose\.storefront\.yml logs storefront app/,
  );
  assert.doesNotMatch(healthFail.calls, /--kind agent/, "must not mint MCP agent key when storefront fails");
  assert.doesNotMatch(healthFail.stdout, /Archway Commerce is running\./);

  const rootFail = runQuickstartWithStubs(["--prebuilt", "--storefront", "--tour"], FILLED_ENV, {
    storefrontHealthStatus: "200",
    storefrontRootStatus: "500",
    nodeStubVersion: "v24.22.3",
  });
  assert.equal(rootFail.status, 1, rootFail.stdout + rootFail.stderr);
  assert.match(rootFail.stderr, /http:\/\/127\.0\.0\.1:4321\/ returned HTTP 500/);
  assert.doesNotMatch(rootFail.calls, /examples\/tour\.ts/, "must fail before running tour when storefront fails");

  const emptyEnv = runQuickstartWithStubs(["--prebuilt", "--storefront"], EXAMPLE_ENV);
  assert.equal(emptyEnv.status, 1, emptyEnv.stdout + emptyEnv.stderr);
  assert.match(emptyEnv.stderr, /mv \.env \.env\.bak && \.\/scripts\/quickstart\.sh --prebuilt --storefront$/m);
});

test(".devcontainer/devcontainer.json is valid JSON matching the prebuilt ports, Node 26, pnpm, and quickstart --tour", () => {
  const devcontainerPath = join(REPO_ROOT, ".devcontainer", "devcontainer.json");
  const config = JSON.parse(readFileSync(devcontainerPath, "utf8")) as {
    image?: string;
    features?: Record<string, Record<string, unknown>>;
    forwardPorts?: number[];
    portsAttributes?: Record<string, { label?: string; onAutoForward?: string }>;
    postAttachCommand?: string;
  };
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { packageManager?: string };
  const compose = readFileSync(join(REPO_ROOT, "docker-compose.prebuilt.yml"), "utf8");
  const storefrontCompose = readFileSync(join(REPO_ROOT, "examples", "demo-storefront", "docker-compose.storefront.yml"), "utf8");

  assert.ok(config.features?.["ghcr.io/devcontainers/features/docker-in-docker:2"], "docker-in-docker:2 feature required");
  const nodeFeature = config.features?.["ghcr.io/devcontainers/features/node:2"] ?? config.features?.["ghcr.io/devcontainers/features/node:1"];
  assert.ok(nodeFeature, "devcontainer node feature required");
  assert.equal(nodeFeature.version, "26");
  const expectedPnpm = pkg.packageManager?.replace(/^pnpm@/, "");
  assert.equal(nodeFeature.pnpmVersion, expectedPnpm);

  assert.match(compose, /127\.0\.0\.1:\$\{COMMERCE_PORT:-4318\}:4318/);
  assert.match(compose, /127\.0\.0\.1:\$\{ADMIN_PORT:-3713\}:3713/);
  assert.match(storefrontCompose, /127\.0\.0\.1:\$\{STOREFRONT_PORT:-4321\}:4321/);
  assert.match(storefrontCompose, /CODESPACES:\s*"\$\{CODESPACES:-\}"/);
  assert.match(storefrontCompose, /CODESPACE_NAME:\s*"\$\{CODESPACE_NAME:-\}"/);
  assert.match(storefrontCompose, /GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:\s*"\$\{GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-\}"/);
  assert.match(storefrontCompose, /COMMERCE_PORT:\s*"\$\{COMMERCE_PORT:-4318\}"/);
  assert.match(storefrontCompose, /ADMIN_PORT:\s*"\$\{ADMIN_PORT:-3713\}"/);
  assert.deepEqual(config.forwardPorts, [4318, 3713, 4321]);
  assert.ok(config.portsAttributes?.["4318"]?.label?.includes("Commerce API"));
  assert.ok(config.portsAttributes?.["3713"]?.label?.includes("Merchant Admin"));
  assert.equal(config.portsAttributes?.["4321"]?.label, "Demo Storefront");
  assert.equal(config.portsAttributes?.["4321"]?.onAutoForward, "silent");
  assert.match(config.postAttachCommand ?? "", /\.\/scripts\/quickstart\.sh --prebuilt --tour/);
});

test("demo storefront resolves local defaults, explicit URLs, Codespaces env vars, and per-request Codespaces forwarded hosts safely", async () => {
  // 1. Local default stays loopback
  const local = resolveBrowserOrigins({});
  assert.equal(local.publicApiUrl, "http://127.0.0.1:4318");
  assert.equal(local.adminUrl, "http://127.0.0.1:3713");

  // 2. Explicit non-loopback ARCHWAY_PUBLIC_API_URL / ADMIN_BASE_URL always wins over Codespaces env and request headers
  const explicit = resolveBrowserOrigins({
    apiUrl: "http://app:4318",
    publicApiUrl: "https://shop.example.com",
    adminUrl: "https://admin.example.com",
    codespaces: "true",
    codespaceName: "my-space",
    codespacesDomain: "app.github.dev",
    requestHeaders: {
      "x-forwarded-host": "other-space-4321.app.github.dev",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(explicit.publicApiUrl, "https://shop.example.com");
  assert.equal(explicit.adminUrl, "https://admin.example.com");

  // 3. Codespaces env vars rewrite default loopback URLs to forwarded HTTPS URLs
  const codespacesEnv = resolveBrowserOrigins({
    apiUrl: "http://app:4318",
    publicApiUrl: "http://127.0.0.1:4318",
    adminUrl: "http://127.0.0.1:3713",
    codespaces: "true",
    codespaceName: "my-space",
    codespacesDomain: "app.github.dev",
  });
  assert.equal(codespacesEnv.publicApiUrl, "https://my-space-4318.app.github.dev");
  assert.equal(codespacesEnv.adminUrl, "https://my-space-3713.app.github.dev");
  assert.ok(codespacesEnv.rewriteApiOrigins.includes("http://127.0.0.1:4318"));
  assert.ok(codespacesEnv.rewriteApiOrigins.includes("http://app:4318"));

  // 4. Per-request fallback rewrites Codespaces forwarded hosts when container lacks CODESPACE_NAME
  const perRequest = resolveBrowserOrigins({
    apiUrl: "http://app:4318",
    publicApiUrl: "http://127.0.0.1:4318",
    adminUrl: "http://127.0.0.1:3713",
    requestHeaders: {
      "x-forwarded-host": "my-space-4321.app.github.dev",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(perRequest.publicApiUrl, "https://my-space-4318.app.github.dev");
  assert.equal(perRequest.adminUrl, "https://my-space-3713.app.github.dev");

  const previewRequest = resolveBrowserOrigins({
    apiUrl: "http://app:4318",
    publicApiUrl: "http://127.0.0.1:4318",
    adminUrl: "http://127.0.0.1:3713",
    requestHeaders: {
      "x-forwarded-host": "my-space-4321.preview.app.github.dev",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(previewRequest.publicApiUrl, "https://my-space-4318.preview.app.github.dev");
  assert.equal(previewRequest.adminUrl, "https://my-space-3713.preview.app.github.dev");

  // 5. Untrusted hosts, wrong storefront ports, or non-https forwarded protos are rejected and keep configured origin
  const untrustedCases: Array<Record<string, string>> = [
    { "x-forwarded-host": "evil.example.com", "x-forwarded-proto": "https" },
    { "x-forwarded-host": "evil-4321.example.com", "x-forwarded-proto": "https" },
    { "x-forwarded-host": "evil-4321.app.github.dev.evil.com", "x-forwarded-proto": "https" },
    { "x-forwarded-host": "my-space-9999.app.github.dev", "x-forwarded-proto": "https" },
    { "x-forwarded-host": "my-space-4321.app.github.dev", "x-forwarded-proto": "http" },
    { "x-forwarded-host": "-bad-4321.app.github.dev", "x-forwarded-proto": "https" },
    { "x-forwarded-host": "my-space-4321..app.github.dev", "x-forwarded-proto": "https" },
  ];
  for (const headers of untrustedCases) {
    const res = resolveBrowserOrigins({
      apiUrl: "http://app:4318",
      publicApiUrl: "http://127.0.0.1:4318",
      adminUrl: "http://127.0.0.1:3713",
      requestHeaders: headers,
    });
    assert.equal(res.publicApiUrl, "http://127.0.0.1:4318", `must reject ${JSON.stringify(headers)}`);
    assert.equal(res.adminUrl, "http://127.0.0.1:3713", `must reject ${JSON.stringify(headers)}`);
  }

  // 6. End-to-end HTTP GET / with Codespaces x-forwarded-host rewrites both rendered Admin/Playground links and client checkoutUrl
  const server = createDemoStorefrontServer({
    apiUrl: "http://app:4318",
    publicApiUrl: "http://127.0.0.1:4318",
    adminUrl: "http://127.0.0.1:3713",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    const forwardedRes = await fetch(`http://127.0.0.1:${addr.port}/`, {
      headers: {
        "x-forwarded-host": "my-space-4321.app.github.dev",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(forwardedRes.status, 200);
    const html = await forwardedRes.text();
    assert.ok(html.includes("https://my-space-4318.app.github.dev/playground"), "expected Codespaces playground URL");
    assert.ok(html.includes("https://my-space-3713.app.github.dev"), "expected Codespaces admin URL");

    const configMatch = /const CONFIG = (\{[^\n]+\});/.exec(html);
    const helpersMatch = /(function safeHttpUrl[\s\S]+?function fallbackPlaceholderSvg[\s\S]+?\n  \})/.exec(html);
    assert.ok(configMatch && helpersMatch, "expected inline CONFIG and URL helpers");
    const sandbox: Record<string, unknown> = { URL, encodeURIComponent };
    vm.runInNewContext(
      `const CONFIG = ${configMatch[1]};\n${helpersMatch[1]}\nthis.resolveCheckoutUrl = resolveCheckoutUrl;`,
      sandbox,
    );
    const resolveCheckoutUrl = sandbox.resolveCheckoutUrl as (raw: string) => string | null;
    assert.equal(
      resolveCheckoutUrl("http://127.0.0.1:4318/checkouts/cn/tok?key=k1"),
      "https://my-space-4318.app.github.dev/checkouts/cn/tok?key=k1",
      "engine loopback checkoutUrl must rewrite to forwarded Codespaces origin",
    );
    assert.equal(resolveCheckoutUrl("https://evil.example.com/checkouts/cn/tok"), null, "untrusted checkoutUrl must still be rejected");

    const spoofedRes = await fetch(`http://127.0.0.1:${addr.port}/`, {
      headers: {
        "x-forwarded-host": "evil.example.com",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(spoofedRes.status, 200);
    const spoofedHtml = await spoofedRes.text();
    assert.ok(spoofedHtml.includes("http://127.0.0.1:4318/playground"), "spoofed host must fall back to configured origin");
    assert.ok(!spoofedHtml.includes("evil.example.com"), "spoofed host must never appear in rendered HTML");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
