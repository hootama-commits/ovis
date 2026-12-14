import { ensureBuiltClient } from "./built-client.ts";
import { refuseOwnHerdr, runOnOwnHerdr } from "./own-herdr.ts";
import type { UiContextGroup } from "./ui-contexts-checks.ts";

export async function runIsolatedUiContextChecks(group: UiContextGroup, ensureClient = () => ensureBuiltClient("UI context checks"), onOwnHerdr = runOnOwnHerdr): Promise<void> {
  refuseOwnHerdr("UI context checks");
  await ensureClient();
  await onOwnHerdr("UI context checks", async () => {
    const { runUiContextChecks } = await import("./ui-contexts-checks.ts");
    await runUiContextChecks(group);
  });
}
