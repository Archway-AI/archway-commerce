// store-profile.json from the command line: export a shop's settings to a file, show the writes a file would make, or make them.
//
//   node scripts/store-profile.ts export              > store-profile.json
//   node scripts/store-profile.ts plan  store-profile.json
//   node scripts/store-profile.ts apply store-profile.json
//
// Environment: ARCHWAY_ENGINE_URL (the engine's base address), ARCHWAY_ORG_ID (the shop) and ARCHWAY_ADMIN_TOKEN (an admin key for that shop; it is
// sent only as the Authorization header and never printed). Every write goes through the shop's governed admin API, so the key's own permissions
// and approval rules apply. Changing a notification is a person's action (cm.notification.update), so a profile with a notifications section
// needs a person's key: an agent's key stops at the first notification write. apply is safe to run again: it re-reads the shop and sends only what still differs, and it never deletes anything.
import { readFileSync } from "node:fs";
import { applyProfile, readSnapshot } from "../src/store-profile/apply.ts";
import type { AdminApi } from "../src/store-profile/apply.ts";
import { exportProfile, parseStoreProfile, planProfile, ProfileError } from "../src/store-profile/profile.ts";

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`store-profile: set ${name}`);
    process.exit(2);
  }
  return value;
}

function adminApi(): AdminApi {
  const root = `${env("ARCHWAY_ENGINE_URL").replace(/\/+$/, "")}/admin/v1/orgs/${encodeURIComponent(env("ARCHWAY_ORG_ID"))}`;
  const token = env("ARCHWAY_ADMIN_TOKEN");
  return async (method, path, body) => {
    const res = await fetch(`${root}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { error: text.slice(0, 200) };
    }
    return { status: res.status, json };
  };
}

function readProfile(file: string | undefined) {
  if (!file) {
    console.error("store-profile: name the profile file");
    process.exit(2);
  }
  try {
    return parseStoreProfile(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    console.error(`store-profile: ${file}: ${error instanceof ProfileError || error instanceof SyntaxError ? error.message : String(error)}`);
    process.exit(1);
  }
}

const [command, file] = process.argv.slice(2);
if (command === "export") {
  console.log(JSON.stringify(exportProfile(await readSnapshot(adminApi())), null, 2));
} else if (command === "plan") {
  const profile = readProfile(file);
  const steps = planProfile(await readSnapshot(adminApi()), profile);
  if (!steps.length) console.log("The shop already matches the profile: nothing to change.");
  for (const step of steps) console.log(`${step.method} ${step.path} ${JSON.stringify(step.body)}`);
} else if (command === "apply") {
  const profile = readProfile(file);
  const result = await applyProfile(adminApi(), profile);
  for (const step of result.applied) console.log(`done ${step.method} ${step.path}`);
  if (result.failed) {
    const { step, status, answer } = result.failed;
    console.error(`stopped at ${step.method} ${step.path}: ${status === 202 ? "it waits for a person to approve it" : `HTTP ${status}`} ${JSON.stringify(answer).slice(0, 400)}`);
    console.error("Nothing after it ran. Fix the cause (or approve the request), then run apply again: it sends only what still differs.");
    process.exit(1);
  }
  console.log(result.applied.length ? `Applied ${result.applied.length} change(s).` : "The shop already matches the profile: nothing to change.");
} else {
  console.error("usage: node scripts/store-profile.ts export | plan <file> | apply <file>");
  process.exit(2);
}
