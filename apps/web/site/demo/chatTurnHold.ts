/**
 * When the demo's chat turn ends. A check that must see the agent still at work sets `__ovisDemoHoldChatTurn`: the next
 * turn then waits for `__ovisDemoFinishChatTurn` instead of its timer (scripts/chat-local-send-follow-demo-regression.ts).
 */
export function scheduleChatTurnEnd(end: () => void, ms: number): void {
  if (Reflect.get(window, "__ovisDemoHoldChatTurn") !== true) {
    setTimeout(end, ms);
    return;
  }
  Reflect.set(window, "__ovisDemoHoldChatTurn", false);
  Reflect.set(window, "__ovisDemoFinishChatTurn", () => {
    Reflect.deleteProperty(window, "__ovisDemoFinishChatTurn");
    end();
  });
}
