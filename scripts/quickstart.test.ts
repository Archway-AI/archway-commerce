import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    assert.match(help.stdout, /Usage: \.\/scripts\/quickstart\.sh/);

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
