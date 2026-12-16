import { expect, test } from "bun:test";
import type { InteractivePrompt } from "../../../packages/protocol/protocol.ts";
import { withPane } from "./prompt.answers.fixture.ts";
import { handlePromptRequest } from "./prompt.ts";

const approval = "\nWould you like to run the following command?\necho first\n› 1. Yes, proceed\n  2. Yes, and don't ask again for this command\n  3. No, cancel\nPress enter to confirm or esc to cancel\n";

async function card(lifetime: string): Promise<InteractivePrompt> {
  const url = new URL("http://127.0.0.1/api/pane/prompt?pane_id=p_1");
  const { prompt } = await (await handlePromptRequest(new Request(url), url, { lifetime }))!.json() as { prompt: InteractivePrompt | null };
  if (!prompt) throw new Error("no card on the approval screen");
  return prompt;
}

async function answer(promptId: string, lifetime: string): Promise<{ status: number; code?: string | undefined }> {
  const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
  const request = new Request(url, { method: "POST", body: JSON.stringify({ pane_id: "p_1", prompt_id: promptId, option_index: 0 }) });
  const response = (await handlePromptRequest(request, url, { lifetime }))!;
  const body = await response.json() as { error?: { code: string } };
  return { status: response.status, code: body.error?.code };
}

test("a card read before the host restarted answers nothing after it, though the screen is the same", async () => {
  await withPane("codex", "blocked", approval, async (pane) => {
    const before = await card("run-a");
    const after = await card("run-b");
    expect(after.id).not.toBe(before.id);
    expect(await answer(before.id, "run-b")).toEqual({ status: 409, code: "prompt_changed" });
    expect(pane.sent).toEqual([]);
    expect((await answer(after.id, "run-b")).status).toBe(200);
    expect(pane.sent).not.toEqual([]);
  });
});
