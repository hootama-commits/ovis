import { dispatchBareCommand } from "./plugin-tui.ts";

export async function runPluginEntry(): Promise<void> {
  await dispatchBareCommand(process.argv.slice(2));
  await (await import("./plugin.ts")).runPlugin();
}
