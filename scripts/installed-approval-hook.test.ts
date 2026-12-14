import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeApprovals } from "../apps/host/approvals/claude.ts";
import { ApprovalHub } from "../apps/host/approvals/hub.ts";
import { ROOT } from "../apps/host/platform/entries.ts";
import { withTempDir } from "../packages/protocol/fs-test-helpers.ts";

it("relays a decision using the absolute hook command saved before the host move", async () => {
  await withTempDir("old-hook-", async (dir) => {
    const held = Promise.withResolvers<void>();
    const hub = new ApprovalHub(join(dir, "h"), [claudeApprovals], {
      relay: [process.execPath, `--config=${join(ROOT, "bunfig.toml")}`, "--no-env-file", join(ROOT, "server/approvals/relay.ts")],
      onHeld: () => held.resolve(),
    });
    try {
      const args = hub.launchArgs("claude", "p1", undefined, "2.1.330")!;
      const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
      const hook = settings.hooks.PermissionRequest.at(-1).hooks[0];
      const command = "echo fixture";
      const relay = Bun.spawn([hook.command, ...hook.args], { cwd: dir, stdin: new Blob([JSON.stringify({
        hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command },
      })]), stdout: "pipe", stderr: "inherit" });
      try {
        await Promise.race([held.promise, relay.exited.then((code) => { throw new Error(`saved hook exited before reaching the hub (${code})`); })]);
        const dialog = { command };
        expect(hub.answer("p1", dialog, hub.shown("p1", dialog)!.id, "deny")).toBe(true);
        expect(await new Response(relay.stdout).json()).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
        expect(await relay.exited).toBe(0);
      } finally { relay.kill(); }
    } finally { hub.stop(); }
  });
});
