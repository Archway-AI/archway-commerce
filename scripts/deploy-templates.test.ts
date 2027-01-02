import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { DEPLOYMENT_ENV, SHOP_ENV } from "../src/shop/env-vars.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const require = createRequire(import.meta.url);
function parseYaml(source: string) {
  let parser: string;
  try {
    parser = require.resolve("yaml", { paths: [import.meta.dirname + "/../node_modules/.pnpm"] });
  } catch {
    // Filtered backend installs omit the workspace YAML package.
    return JSON.parse(execFileSync("ruby", ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))"], {
      input: source, encoding: "utf8",
    }));
  }
  return require(parser).parse(source);
}

type Service = {
  image: string;
  environment: Record<string, string>;
  ports?: string[];
  volumes?: string[];
  command?: string[];
  healthcheck?: unknown;
  depends_on?: unknown;
  network_mode?: string;
};
type Web = {
  name: string;
  type: string;
  runtime: string;
  image: { url: string };
  healthCheckPath: string;
  envVars: { key: string; value?: string; generateValue?: boolean; sync?: boolean }[];
};
const compose = (file: string): Record<string, Service> => parseYaml(read(file)).services;
const file = "deploy/vps/docker-compose.caddy.yml";
const vps = compose(file);
const base = compose("docker-compose.prebuilt.yml");
const devCompose = compose("docker-compose.yml");
const prodOverlay = compose("deploy/self-hosted/docker-compose.prod.yml");
const production = compose("deploy/production/docker-compose.production.yml");
const productionMigrate = compose("deploy/production/docker-compose.migrate.yml");
const render: { databases: Record<string, unknown>[]; services: Web[] } = parseYaml(read("deploy/render/render.yaml"));
const caddy = read("deploy/vps/Caddyfile").replace(/#.*$/gm, "");
const sharedSecrets = ["CRON_SECRET", "ARCHWAY_WEBHOOK_KEY", "ARCHWAY_CUSTOMER_SECRET"];
const supplied = ["ARCHWAY_SECRETS_KEY", "ARCHWAY_PLATFORM_ADMIN_KEY", "DATABASE_URL", "ARCHWAY_PUBLIC_URL"];
const vpsRequiredSecrets: Readonly<Record<string, ReadonlySet<string>>> = {
  db: new Set(["POSTGRES_PASSWORD"]),
  "db-init": new Set(["ARCHWAY_DB_APP_PASSWORD"]),
  app: new Set(["ARCHWAY_PLATFORM_ADMIN_KEY", "ARCHWAY_SECRETS_KEY", "ARCHWAY_WEBHOOK_KEY", "ARCHWAY_CUSTOMER_SECRET", "CRON_SECRET"]),
  admin: new Set(["ADMIN_SESSION_SECRET"]),
  cron: new Set(["CRON_SECRET"]),
};

test("Compose keeps the prebuilt images, bootstrap, scheduler and health gates", () => {
  assert.deepEqual(Object.keys(vps).sort(), [...Object.keys(base), "caddy"].sort());
  for (const [name, service] of Object.entries(base)) {
    const actual = vps[name];
    assert.equal(actual.image, service.image);
    if (name === "db") assert.deepEqual(actual.volumes, service.volumes);
    assert.deepEqual(actual.command, service.command);
    assert.deepEqual(actual.depends_on, service.depends_on);
    assert.deepEqual(actual.healthcheck, service.healthcheck);
    assert.equal(actual.ports, undefined);
    assert.equal(actual.network_mode, undefined);
    if (actual.command) assert.ok(read("Dockerfile").includes(actual.command[1]));
  }
  assert.deepEqual(vps.db.environment, base.db.environment);
  assert.deepEqual(vps["db-init"].environment, base["db-init"].environment);
  assert.equal(vps.app.environment.DATABASE_URL, base.app.environment.DATABASE_URL);
  assert.equal(vps.cron.environment.COMMERCE_API_URL, base.cron.environment.COMMERCE_API_URL);
  assert.equal(vps.admin.environment.COMMERCE_ENGINE_URL, base.admin.environment.COMMERCE_ENGINE_URL);
  assert.deepEqual(vps.caddy.depends_on, {
    app: { condition: "service_healthy" }, admin: { condition: "service_healthy" },
  });
});

test("Caddy terminates HTTPS for both internal listeners", () => {
  assert.equal(vps.caddy.image, "caddy:2-alpine");
  assert.match(caddy, /request_header -Forwarded/);
  assert.match(caddy, /request_header -X-Real-IP/);
  assert.doesNotMatch(caddy, /header_up\s+X-Forwarded-/i);
  assert.deepEqual(vps.caddy.ports, ["80:80", "443:443"]);
  assert.deepEqual(vps.caddy.volumes, ["./Caddyfile:/etc/caddy/Caddyfile:ro", "caddy-data:/data", "caddy-config:/config"]);
  assert.match(caddy, /email \{\$ACME_EMAIL\}/);
  assert.match(caddy, /Strict-Transport-Security "max-age=31536000"/);
  assert.match(caddy, /X-Content-Type-Options "nosniff"/);
  for (const key of ["COMMERCE_DOMAIN", "ADMIN_DOMAIN", "ACME_EMAIL"]) {
    assert.equal(vps.caddy.environment[key], "${" + key + ":?Set " + key + "}");
  }
  for (const [domain, name, url] of [["COMMERCE_DOMAIN", "app", "ARCHWAY_PUBLIC_URL"], ["ADMIN_DOMAIN", "admin", "ADMIN_BASE_URL"]]) {
    const site = caddy.split("{$" + domain + "} {")[1]?.split("\n}")[0];
    assert.ok(site?.includes("import edge"));
    const upstreams = [...site.matchAll(/^\s*reverse_proxy\s+(\S+)\s*$/gm)].map(match => match[1]);
    assert.deepEqual(upstreams, [name + ":" + vps[name].environment.PORT]);
    assert.equal(vps[name].environment[url], "https://" + vps.caddy.environment[domain]);
  }
});

test("environment names come from the engine manifest or prebuilt stack", () => {
  const known = new Set([...SHOP_ENV, ...Object.keys(DEPLOYMENT_ENV), ...Object.values(base).flatMap(s => Object.keys(s.environment))]);
  for (const service of Object.values(vps)) {
    for (const key of Object.keys(service.environment)) {
      if (!["ADMIN_DOMAIN", "COMMERCE_DOMAIN", "ACME_EMAIL"].includes(key)) assert.ok(known.has(key), key);
    }
  }
  for (const web of render.services) {
    for (const { key } of web.envVars) assert.ok(known.has(key), key);
  }
  for (const [, key] of read(file).matchAll(/\$\{((?:ARCHWAY_|ADMIN_|TRUST_PROXY|CRON_SECRET|DATABASE_URL)\w*)/g)) {
    assert.ok(known.has(key) || read("docker-compose.prebuilt.yml").includes("${" + key + ":") || key === "ADMIN_DOMAIN", key);
  }
});

test("Compose requires secrets at interpolation and defaults to safe payment settings", () => {
  for (const [name, service] of Object.entries(vps)) {
    const requiredKeys = vpsRequiredSecrets[name] ?? new Set<string>();
    for (const [key, value] of Object.entries(service.environment)) {
      if (!/(?:SECRET|TOKEN|PASSWORD|_KEY)$/.test(key)) continue;
      if (requiredKeys.has(key)) {
        const source = key === "ARCHWAY_DB_APP_PASSWORD" ? "POSTGRES_APP_PASSWORD" : key;
        assert.ok(value.startsWith("${" + source + ":?") && /^\$\{\w+:\?[^{}]*\}$/.test(value), name + "." + key);
      } else {
        // Optional integration secrets must interpolate with empty fallback (never hardcoded).
        assert.match(value, /^\$\{\w+:-(?:\$\{\w+:-\})?\}$/, name + "." + key);
      }
    }
  }
  for (const key of [...sharedSecrets, "ARCHWAY_SECRETS_KEY", "ARCHWAY_PLATFORM_ADMIN_KEY"]) {
    assert.ok(vps.app.environment[key], key);
  }
  assert.ok(vps.admin.environment.ADMIN_SESSION_SECRET);
  assert.equal(vps.cron.environment.CRON_SECRET, vps.app.environment.CRON_SECRET);
  assert.equal(vps.cron.environment.NODE_ENV, "production");
  for (const key of ["ARCHWAY_ALLOW_LIVE_PAYMENTS", "ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS"]) {
    assert.equal(vps.app.environment[key], "${" + key + ":-0}");
  }
});

test("VPS Compose forwards media, email, storefront, and ops-alert environment variables", () => {
  const expectedAppVars = [
    "ARCHWAY_STOREFRONT_URL",
    "STOREFRONT_ORIGIN",
    "ARCHWAY_MEDIA_ORIGINS",
    "ARCHWAY_MEDIA_STORAGE",
    "BLOB_READ_WRITE_TOKEN",
    "ARCHWAY_MEDIA_S3_ENDPOINT",
    "ARCHWAY_MEDIA_S3_REGION",
    "ARCHWAY_MEDIA_S3_BUCKET",
    "ARCHWAY_MEDIA_S3_PRIVATE_BUCKET",
    "ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE",
    "ARCHWAY_MEDIA_S3_PUBLIC_URL",
    "ARCHWAY_MEDIA_S3_PROXY",
    "ARCHWAY_MEDIA_S3_ACCESS_KEY_ID",
    "ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY",
    "ARCHWAY_MEDIA_CLOUDINARY_CLOUD_NAME",
    "ARCHWAY_MEDIA_CLOUDINARY_API_KEY",
    "ARCHWAY_MEDIA_CLOUDINARY_API_SECRET",
    "ARCHWAY_MEDIA_CLOUDINARY_FOLDER",
    "EMAIL_PROVIDER",
    "EMAIL_FROM",
    "RESEND_API_KEY",
    "RESEND_WEBHOOK_SECRET",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_SECURITY",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "ARCHWAY_OPS_ALERT_WEBHOOK_URL",
    "ARCHWAY_OPS_SLACK_BOT_TOKEN",
    "ARCHWAY_OPS_SLACK_CHANNEL",
  ];
  for (const key of expectedAppVars) {
    assert.ok(key in vps.app.environment, `vps.app missing ${key}`);
  }
  assert.equal(vps.app.environment.EMAIL_PROVIDER, "${EMAIL_PROVIDER:-log}");
  assert.equal(vps.app.environment.SMTP_SECURITY, "${SMTP_SECURITY:-${SMTP_SECURE:-}}");
  assert.equal(vps.app.environment.SMTP_PASSWORD, "${SMTP_PASSWORD:-${SMTP_PASS:-}}");
  assert.equal(vps.admin.environment.ARCHWAY_MEDIA_ORIGINS, "${ARCHWAY_MEDIA_ORIGINS:-}");
  for (const key of ["ARCHWAY_OPS_ALERT_WEBHOOK_URL", "ARCHWAY_OPS_SLACK_BOT_TOKEN", "ARCHWAY_OPS_SLACK_CHANNEL"]) {
    assert.ok(key in vps.cron.environment, `vps.cron missing ${key}`);
  }
});

test("Render keeps owner access separate and uses generated or operator-supplied secrets", () => {
  assert.equal(render.databases.length, 1);
  assert.equal(render.databases[0].name, "archway-commerce-db");
  assert.equal(render.databases[0].postgresMajorVersion, "18");
  assert.equal(render.databases[0].databaseName, "commerce");
  assert.deepEqual(render.databases[0].ipAllowList, []);
  assert.equal(render.services.length, 2);
  for (const web of render.services) {
    const engine = web.name === "archway-commerce-engine";
    const entries = new Map(web.envVars.map(entry => [entry.key, entry]));
    assert.equal(entries.size, web.envVars.length);
    assert.ok(!("preDeployCommand" in web));
    for (const key of engine ? sharedSecrets : ["ADMIN_SESSION_SECRET"]) {
      assert.deepEqual(entries.get(key), { key, generateValue: true });
    }
    for (const key of engine ? supplied : ["ADMIN_BASE_URL", "COMMERCE_ENGINE_URL"]) {
      assert.deepEqual(entries.get(key), { key, sync: false });
    }
    for (const { key, value } of web.envVars) {
      assert.notEqual(key, "DATABASE_URL_UNPOOLED");
      assert.notEqual(key, "ARCHWAY_ADMIN_TOKEN");
      if (/(?:SECRET|TOKEN|PASSWORD|_KEY)$/.test(key)) assert.equal(value, undefined, key);
    }
    if (engine) {
      for (const optKey of ["ARCHWAY_MEDIA_STORAGE", "ARCHWAY_MEDIA_S3_BUCKET", "EMAIL_PROVIDER", "EMAIL_FROM", "RESEND_API_KEY", "SMTP_HOST", "SMTP_PASSWORD"]) {
        assert.deepEqual(entries.get(optKey), { key: optKey, sync: false }, optKey);
      }
    }
  }
  assert.match(read("deploy/render/render.yaml"), /docker-cron\.ts/);
});

for (const [name, suffix, dockerfile] of [["app", "engine", "Dockerfile"], ["admin", "admin", "apps/admin/Dockerfile"]]) {
  test(suffix + " matches the release image, health probe and production settings", () => {
    const web = render.services.find(s => s.name === "archway-commerce-" + suffix);
    assert.ok(web);
    assert.equal(web.type, "web");
    assert.equal(web.runtime, "image");
    const image = base[name].image
      .replace(/^\$\{ARCHWAY_(?:ENGINE|ADMIN)_IMAGE:-([\s\S]+)\}$/, "$1")
      .replace(/\$\{ARCHWAY_IMAGE_TAG:-\$\{COMMERCE_IMAGE_TAG:-([^}]+)\}\}/, "$1");
    assert.equal(web.image.url, image);
    const env = Object.fromEntries(web.envVars.map(e => [e.key, e.value]));
    const port = production[name].environment.PORT;
    assert.ok(read(dockerfile).includes("EXPOSE " + port));
    assert.ok(read(dockerfile).includes("process.env.PORT || '" + port + "') + '" + web.healthCheckPath + "'"));
    const settings = name === "app" ? { ARCHWAY_REQUIRE_TENANT_RLS: "1" } : { ADMIN_COOKIE_INSECURE: "0" };
    for (const [key, value] of Object.entries({ PORT: port, NODE_ENV: "production", TRUST_PROXY: "1", TRUST_PROXY_HOPS: "1", ...settings })) {
      assert.equal(vps[name].environment[key], value, key);
      assert.equal(env[key], value, key);
    }
    if (name === "app") {
      assert.equal(env.ARCHWAY_ALLOW_LIVE_PAYMENTS, "0");
      assert.equal(env.ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS, "0");
    }
  });
}

test("Docker Compose accepts all templates with unset optional vars and renders tag and digest image overrides", t => {
  const placeholderEnv = (composePaths: readonly string[]) => {
    const env: Record<string, string> = {
      COMMERCE_DOMAIN: "api.example.org",
      ADMIN_DOMAIN: "admin.example.org",
      ACME_EMAIL: "ops@example.org",
      DATABASE_URL: "postgresql://commerce_app:secret@db.example.internal:5432/commerce",
      ARCHWAY_PUBLIC_URL: "https://api.example.org",
      ADMIN_BASE_URL: "https://admin.example.org",
    };
    for (const composePath of composePaths) {
      for (const [, key] of read(composePath).matchAll(/\$\{(\w+):\?/g)) env[key] ??= randomBytes(32).toString("hex");
    }
    return env;
  };
  const runCompose = (composePaths: readonly string[], extraArgs: readonly string[], overrides: Record<string, string> = {}) => {
    const env: Record<string, string | undefined> = { ...process.env, ...placeholderEnv(composePaths), COMPOSE_DISABLE_ENV_FILE: "1" };
    for (const key of [
      "ARCHWAY_IMAGE_TAG",
      "COMMERCE_IMAGE_TAG",
      "COMMERCE_IMAGE_REPO",
      "ARCHWAY_ENGINE_IMAGE",
      "ARCHWAY_ADMIN_IMAGE",
      "ARCHWAY_MEDIA_STORAGE",
      "ARCHWAY_MEDIA_S3_BUCKET",
      "RESEND_API_KEY",
      "SMTP_HOST",
      "SMTP_PASSWORD",
      "SMTP_PASS",
      "SMTP_SECURITY",
      "SMTP_SECURE",
    ]) {
      delete env[key];
    }
    Object.assign(env, overrides);
    const args = ["compose", ...composePaths.flatMap(p => ["-f", p]), "config", ...extraArgs];
    const result = spawnSync("docker", args, { cwd: root, encoding: "utf8", env });
    if (result.error && "code" in result.error && result.error.code === "ENOENT") return null;
    assert.ifError(result.error);
    return result;
  };
  const renderCompose = (composePaths: readonly string[], extraArgs: readonly string[], overrides: Record<string, string> = {}) => {
    const result = runCompose(composePaths, extraArgs, overrides);
    if (result === null) return null;
    assert.equal(result.status, 0, result.stderr);
    return result;
  };

  const defaultTag = render.services.find(s => s.name === "archway-commerce-engine")!.image.url.split(":")[1];
  const engineDigest = "ghcr.io/archway-ai/archway-commerce@sha256:1111111111111111111111111111111111111111111111111111111111111111";
  const adminDigest = "ghcr.io/archway-ai/archway-commerce-admin@sha256:2222222222222222222222222222222222222222222222222222222222222222";

  for (const composePath of ["docker-compose.prebuilt.yml", file]) {
    const defaultCfg = renderCompose([composePath], []);
    if (defaultCfg === null) return t.skip("Docker CLI unavailable");
    assert.equal(defaultCfg.stderr.trim(), "", `${composePath}: expected zero compose warnings when optional vars are unset`);

    const defaults = renderCompose([composePath], ["--images"])!.stdout.trim().split("\n").filter(Boolean);
    assert.ok(defaults.includes(`ghcr.io/archway-ai/archway-commerce:${defaultTag}`), composePath);
    assert.ok(defaults.includes(`ghcr.io/archway-ai/archway-commerce-admin:${defaultTag}`), composePath);

    const tagged = renderCompose([composePath], ["--images"], { ARCHWAY_IMAGE_TAG: "0.1.0-beta.99" })!.stdout.trim().split("\n").filter(Boolean);
    assert.ok(tagged.includes("ghcr.io/archway-ai/archway-commerce:0.1.0-beta.99"), composePath);
    assert.ok(tagged.includes("ghcr.io/archway-ai/archway-commerce-admin:0.1.0-beta.99"), composePath);

    const commerceTagged = renderCompose([composePath], ["--images"], { COMMERCE_IMAGE_TAG: "0.1.0-beta.88" })!.stdout.trim().split("\n").filter(Boolean);
    assert.ok(commerceTagged.includes("ghcr.io/archway-ai/archway-commerce:0.1.0-beta.88"), composePath);
    assert.ok(commerceTagged.includes("ghcr.io/archway-ai/archway-commerce-admin:0.1.0-beta.88"), composePath);

    const pinned = renderCompose([composePath], ["--images"], {
      ARCHWAY_ENGINE_IMAGE: engineDigest,
      ARCHWAY_ADMIN_IMAGE: adminDigest,
    })!.stdout.trim().split("\n").filter(Boolean);
    assert.ok(pinned.includes(engineDigest), composePath);
    assert.ok(pinned.includes(adminDigest), composePath);
    assert.equal(pinned.some(img => img.startsWith("ghcr.io/archway-ai/archway-commerce:")), false, composePath);
    assert.equal(pinned.some(img => img.startsWith("ghcr.io/archway-ai/archway-commerce-admin:")), false, composePath);
  }

  // Production runtime and migration stacks must fail closed when neither digest nor image tag is pinned.
  const prodPath = "deploy/production/docker-compose.production.yml";
  const migratePath = "deploy/production/docker-compose.migrate.yml";

  const prodUnpinned = runCompose([prodPath], []);
  if (prodUnpinned === null) return t.skip("Docker CLI unavailable");
  assert.notEqual(prodUnpinned.status, 0, `${prodPath}: must fail closed when no digest or image tag is set`);
  assert.match(prodUnpinned.stderr, /ARCHWAY_(?:ENGINE|ADMIN)_IMAGE or COMMERCE_IMAGE_TAG/);

  const prodEngineOnly = runCompose([prodPath], [], { ARCHWAY_ENGINE_IMAGE: engineDigest })!;
  assert.notEqual(prodEngineOnly.status, 0, `${prodPath}: must fail closed when admin image and tag are both unset`);
  assert.match(prodEngineOnly.stderr, /ARCHWAY_ADMIN_IMAGE or COMMERCE_IMAGE_TAG/);

  const prodAdminOnly = runCompose([prodPath], [], { ARCHWAY_ADMIN_IMAGE: adminDigest })!;
  assert.notEqual(prodAdminOnly.status, 0, `${prodPath}: must fail closed when engine image and tag are both unset`);
  assert.match(prodAdminOnly.stderr, /ARCHWAY_ENGINE_IMAGE or COMMERCE_IMAGE_TAG/);

  const migrateUnpinned = runCompose([migratePath], [])!;
  assert.notEqual(migrateUnpinned.status, 0, `${migratePath}: must fail closed when no digest or image tag is set`);
  assert.match(migrateUnpinned.stderr, /ARCHWAY_ENGINE_IMAGE or COMMERCE_IMAGE_TAG/);

  for (const [key, tag] of [
    ["ARCHWAY_IMAGE_TAG", "0.1.0-beta.99"],
    ["COMMERCE_IMAGE_TAG", "0.1.0-beta.88"],
  ] as const) {
    const overrides: Record<string, string> = { [key]: tag };
    const prodCfg = renderCompose([prodPath], [], overrides)!;
    assert.equal(prodCfg.stderr.trim(), "", `${prodPath}: expected zero compose warnings`);
    const prodImages = renderCompose([prodPath], ["--images"], overrides)!.stdout.trim().split("\n").filter(Boolean);
    assert.ok(prodImages.includes(`ghcr.io/archway-ai/archway-commerce:${tag}`), prodPath);
    assert.ok(prodImages.includes(`ghcr.io/archway-ai/archway-commerce-admin:${tag}`), prodPath);

    const migCfg = renderCompose([migratePath], [], overrides)!;
    assert.equal(migCfg.stderr.trim(), "", `${migratePath}: expected zero compose warnings`);
    const migImages = renderCompose([migratePath], ["--images"], overrides)!.stdout.trim().split("\n").filter(Boolean);
    assert.deepEqual(migImages, [`ghcr.io/archway-ai/archway-commerce:${tag}`], migratePath);
  }

  const prodDigestCfg = renderCompose([prodPath], [], {
    ARCHWAY_ENGINE_IMAGE: engineDigest,
    ARCHWAY_ADMIN_IMAGE: adminDigest,
  })!;
  assert.equal(prodDigestCfg.stderr.trim(), "", `${prodPath}: digest-pinned config must emit zero warnings`);
  const prodDigestImages = renderCompose([prodPath], ["--images"], {
    ARCHWAY_ENGINE_IMAGE: engineDigest,
    ARCHWAY_ADMIN_IMAGE: adminDigest,
  })!.stdout.trim().split("\n").filter(Boolean);
  assert.ok(prodDigestImages.includes(engineDigest), prodPath);
  assert.ok(prodDigestImages.includes(adminDigest), prodPath);
  assert.equal(prodDigestImages.some(img => img.startsWith("ghcr.io/archway-ai/archway-commerce:")), false, prodPath);
  assert.equal(prodDigestImages.some(img => img.startsWith("ghcr.io/archway-ai/archway-commerce-admin:")), false, prodPath);

  const migrateDigestImages = renderCompose([migratePath], ["--images"], {
    ARCHWAY_ENGINE_IMAGE: engineDigest,
  })!.stdout.trim().split("\n").filter(Boolean);
  assert.deepEqual(migrateDigestImages, [engineDigest], migratePath);

  // Production templates preserve COMMERCE_IMAGE_REPO backwards compatibility.
  const customRepo = renderCompose([prodPath], ["--images"], {
    COMMERCE_IMAGE_REPO: "registry.example.org/archway/commerce",
    COMMERCE_IMAGE_TAG: "sha-1234567",
  })!.stdout.trim().split("\n").filter(Boolean);
  assert.ok(customRepo.includes("registry.example.org/archway/commerce:sha-1234567"));
  assert.ok(customRepo.includes("registry.example.org/archway/commerce-admin:sha-1234567"));

  const customMigrateRepo = renderCompose([migratePath], ["--images"], {
    COMMERCE_IMAGE_REPO: "registry.example.org/archway/commerce",
    COMMERCE_IMAGE_TAG: "sha-1234567",
  })!.stdout.trim().split("\n").filter(Boolean);
  assert.deepEqual(customMigrateRepo, ["registry.example.org/archway/commerce:sha-1234567"]);

  // Local dev stack and self-hosted prod overlay render cleanly with start_interval and --check-health.
  for (const combo of [
    ["docker-compose.yml"],
    ["docker-compose.yml", "deploy/self-hosted/docker-compose.prod.yml"],
    ["docker-compose.prebuilt.yml", "deploy/self-hosted/docker-compose.prod.yml"],
  ]) {
    const rendered = renderCompose(combo, []);
    assert.ok(rendered);
    assert.equal(rendered.stderr.trim(), "", `${combo.join(" + ")}: expected zero compose warnings`);
  }
});

test("Compose templates forward ARCHWAY_PLATFORM_ADMIN_KEY, ADMIN_PORT, and ARCHWAY_ADMIN_ORIGIN and fail closed on production image pinning", () => {
  assert.equal(devCompose.app.environment.ARCHWAY_PLATFORM_ADMIN_KEY, "${ARCHWAY_PLATFORM_ADMIN_KEY:-}");
  assert.equal(base.app.environment.ARCHWAY_PLATFORM_ADMIN_KEY, "${ARCHWAY_PLATFORM_ADMIN_KEY:-}");
  assert.equal(prodOverlay.app.environment.ARCHWAY_PLATFORM_ADMIN_KEY, "${ARCHWAY_PLATFORM_ADMIN_KEY:-}");
  for (const [name, stack] of [["docker-compose.yml", devCompose], ["docker-compose.prebuilt.yml", base]] as const) {
    assert.equal(stack.app.environment.ADMIN_PORT, "${ADMIN_PORT:-3713}", name);
    assert.equal(stack.app.environment.ARCHWAY_ADMIN_ORIGIN, "${ARCHWAY_ADMIN_ORIGIN:-}", name);
  }
  assert.match(productionMigrate.migrator.image, /\$\{ARCHWAY_ENGINE_IMAGE:-/);
  assert.match(productionMigrate.migrator.image, /:\?set ARCHWAY_ENGINE_IMAGE or COMMERCE_IMAGE_TAG/);
  assert.match(production.app.image, /:\?set ARCHWAY_ENGINE_IMAGE or COMMERCE_IMAGE_TAG/);
  assert.match(production.admin.image, /:\?set ARCHWAY_ADMIN_IMAGE or COMMERCE_IMAGE_TAG/);
  assert.match(production.cron.image, /:\?set ARCHWAY_ENGINE_IMAGE or COMMERCE_IMAGE_TAG/);
});

test("VPS, Render, and Production READMEs document accurate create-shop and migration invocations", () => {
  const vpsReadme = read("deploy/vps/README.md");
  assert.match(vpsReadme, /docker compose --env-file \.env -f deploy\/vps\/docker-compose\.caddy\.yml exec -T app \\\n\s+node scripts\/create-shop\.ts/);
  assert.doesNotMatch(vpsReadme, /On a host running Node 26 directly/);

  const renderReadme = read("deploy/render/README.md");
  assert.match(renderReadme, /export ARCHWAY_PLATFORM_ADMIN_KEY=/);
  assert.match(renderReadme, /set `ARCHWAY_PLATFORM_ADMIN_KEY` in `\.env`/i);

  const prodReadme = read("deploy/production/README.md");
  assert.match(prodReadme, /--expect-host db\.example\.internal/);
  assert.doesNotMatch(prodReadme, /--expect-host <pg-host>/);
});

test("VPS README passes --env-file .env to every Compose command", () => {
  const readme = read("deploy/vps/README.md");
  const commands = [...readme.matchAll(/docker compose [^\n`]+/g)].map(match => match[0]);
  assert.ok(commands.length >= 5, `expected at least 5 docker compose commands, found ${commands.length}`);
  for (const command of commands) {
    assert.match(command, /-f deploy\/vps\/docker-compose\.caddy\.yml\b/, command);
    assert.match(command, /--env-file(?:\s+|=)\.env\b/, command);
  }
});

test("cron defines --check-health with fast start_interval across all Compose stacks", () => {
  const stacks: ReadonlyArray<[string, Service]> = [
    ["docker-compose.yml", devCompose.cron],
    ["docker-compose.prebuilt.yml", base.cron],
    ["deploy/vps/docker-compose.caddy.yml", vps.cron],
    ["deploy/self-hosted/docker-compose.prod.yml", prodOverlay.cron],
    ["deploy/production/docker-compose.production.yml", production.cron],
  ];
  for (const [composeFile, cron] of stacks) {
    assert.ok(cron, composeFile);
    const hc = cron.healthcheck as { disable?: boolean; test?: string[]; start_period?: string; start_interval?: string } | undefined;
    assert.ok(hc && !hc.disable, `${composeFile}: cron must not use healthcheck.disable: true`);
    assert.deepEqual(hc.test, ["CMD", "node", "scripts/docker-cron.ts", "--check-health"], composeFile);
    assert.ok(hc.start_period, `${composeFile}: cron healthcheck must set start_period`);
    assert.equal(hc.start_interval, "2s", `${composeFile}: cron healthcheck must set start_interval: 2s for fast startup`);
    assert.equal(cron.environment.CRON_HEALTH_FILE, "${CRON_HEALTH_FILE:-/tmp/archway-cron-health.json}", composeFile);
    assert.equal(cron.environment.CRON_MAX_CONSECUTIVE_FAILURES, "${CRON_MAX_CONSECUTIVE_FAILURES:-3}", composeFile);
  }
});
