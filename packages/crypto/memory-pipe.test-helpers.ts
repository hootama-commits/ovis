import type { Transport } from "./vendor/paseo-e2ee/e2ee.ts";

/** An in-memory carrier: a send is delivered and handled before it returns; `closedWith` is the code this end closed with. */
export class Pipe implements Transport {
  onmessage: Transport["onmessage"] = null;
  onclose: Transport["onclose"] = null;
  onerror: Transport["onerror"] = null;
  peer: Pipe | undefined;
  closedWith: number | undefined;
  private closed = false;
  send(data: string | ArrayBuffer): void {
    if (this.closed) throw new Error("Pipe closed");
    void this.peer?.onmessage?.({ data, isBinary: typeof data !== "string" });
  }
  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closedWith = code;
    this.ended(code, reason);
    this.peer?.ended(code, reason);
  }
  private ended(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.(code, reason);
  }
}

export function pipePair(): [Pipe, Pipe] {
  const a = new Pipe();
  const b = new Pipe();
  a.peer = b;
  b.peer = a;
  return [a, b];
}
