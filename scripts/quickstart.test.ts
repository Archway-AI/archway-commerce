import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const QUICKSTART_SH = fileURLToPath(new URL("./quickstart.sh", import.meta.url));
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
    assert.match(help.stdout, /Usage: \.\/scripts\/quickstart\.sh \[--prebuilt\] \[--mcp\] \[--allow-legacy-image\]/);
    assert.match(help.stdout, /--mcp\s+Also mint a 30-day agent key/);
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

function runQuickstartWithStubs(args: string[], envFileContent: string, readyStatus = "200") {
  const root = mkdtempSync(join(tmpdir(), "quickstart-run-test-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "bin"));
    copyFileSync(QUICKSTART_SH, join(root, "scripts", "quickstart.sh"));
    writeFileSync(join(root, ".env"), envFileContent, "utf8");
    const log = join(root, "calls.log");
    const stub = (name: string, body: string) => {
      writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\nprintf '${name} %s\\n' "$*" >> "$STUB_LOG"\n${body}\n`, "utf8");
      chmodSync(join(root, "bin", name), 0o755);
    };
    stub("docker", [
      'case "$*" in',
      `  *"gov-keys.ts create"*"--kind person"*) printf 'id   ${OWNER_ID}\\nkey  ${OWNER_KEY}\\n' ;;`,
      `  *"gov-keys.ts create"*"--kind agent"*) printf 'id   agent-id\\nkey  ${AGENT_KEY}\\n' ;;`,
      "esac",
      "exit 0",
    ].join("\n"));
    stub("curl", [
      'case "$*" in',
      '  *"%{http_code}"*/ready) printf \'%s\' "$READY_STATUS" ;;',
      "esac",
      "exit 0",
    ].join("\n"));
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, STUB_LOG: log, READY_STATUS: readyStatus };
    for (const name of ["COMMERCE_PORT", "ADMIN_PORT", "POSTGRES_PASSWORD", "POSTGRES_APP_PASSWORD", "POSTGRES_APP_USER", "ADMIN_SESSION_SECRET"]) delete env[name];
    const result = spawnSync("bash", [join(root, "scripts", "quickstart.sh"), ...args], { cwd: root, encoding: "utf8", env });
    const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
    return { ...result, calls, root };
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
