import Link from "next/link";
import { Card } from "../../../../../components/ui.tsx";
import { BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { FunctionsManager } from "../functions/functions-manager.tsx";
import type { ShopFunctionView } from "../functions/functions-model.ts";

/** Functions owned by this app, with 1-click Enable/Disable, run log inspection, and a link to all store functions. */
export function AppFunctionsPanel({
  functions,
  canWrite,
  showWhenEmpty,
  timeZone,
}: {
  functions: readonly ShopFunctionView[];
  canWrite: boolean;
  showWhenEmpty: boolean;
  timeZone?: string | undefined;
}) {
  if (functions.length === 0 && !showWhenEmpty) return null;

  return (
    <Card
      title="Wasm functions"
      description="Functions installed by this app start disabled until reviewed and enabled."
      actions={
        <Link href="/settings/apps/functions" className={BUTTON_SECONDARY}>
          Manage all functions
        </Link>
      }
    >
      <FunctionsManager
        functions={functions}
        canWrite={canWrite}
        timeZone={timeZone}
        emptyTitle="No functions installed by this app"
        emptyDescription="When this app includes Wasm functions, they appear here so you can enable or disable them and inspect run logs."
      />
    </Card>
  );
}
