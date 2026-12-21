import { fileURLToPath } from "node:url";
import { installedModuleMigrations } from "../../src/modules/installed-migrations.ts";
import { loadMigrations, migrationFiles } from "./migrate.ts";

const folders = [
  { dir: new URL("../../db/", import.meta.url), prefix: "" },
  ...installedModuleMigrations.map(({ name, dir }) => ({ dir, prefix: `${name}/` })),
];

export const loadCommerceMigrations = () => folders.flatMap(({ dir, prefix }) => loadMigrations(dir, prefix));

if (import.meta.main) {
  for (const { dir } of folders) {
    for (const file of migrationFiles(dir)) console.log(fileURLToPath(new URL(file, dir)));
  }
}
