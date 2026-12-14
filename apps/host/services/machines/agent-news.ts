import type { HerdrPane } from "../../../../packages/protocol/protocol.ts";

export class AgentNews {
  private heard = new Map<string, string | null>();
  hear(panes: readonly Pick<HerdrPane, "pane_id" | "agent">[]): boolean {
    let news = false;
    for (const pane of panes) {
      const agent = pane.agent ?? null;
      const before = this.heard.get(pane.pane_id);
      this.heard.set(pane.pane_id, agent);
      if (before !== agent && !(before === undefined && agent === null)) news = true;
    }
    return news;
  }
  forget(paneId: string): void { this.heard.delete(paneId); }
  keepOnly(panes: readonly Pick<HerdrPane, "pane_id">[]): void {
    const open = new Set(panes.map((pane) => pane.pane_id));
    for (const paneId of [...this.heard.keys()]) if (!open.has(paneId)) this.heard.delete(paneId);
  }
}

export function bridgeAgentNews(tell: () => void) {
  const news = new AgentNews();
  return {
    status(panes: readonly Pick<HerdrPane, "pane_id" | "agent">[]): void { news.hear(panes); },
    reconciled(panes: readonly Pick<HerdrPane, "pane_id" | "agent">[]): void { if (news.hear(panes)) tell(); },
    ended(paneId: string): void { news.forget(paneId); },
  };
}
