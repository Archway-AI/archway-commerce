// The migrations folder of each module in installed.ts, listed without loading the module's code.
// scripts/lib/commerce-migrations.ts reads SQL only, and scripts/db-reset.sh runs it in the admin CI job,
// which installs apps/admin's packages and not the root ones a module imports (drizzle-orm).
// installed-migrations.test.ts fails when this list and installedModules disagree.
export const installedModuleMigrations = [
  { name: "loyalty", dir: new URL("../../examples/loyalty/migrations/", import.meta.url) },
] as const;
