import { expect, it } from "bun:test";
import { controlCommands, sendCommands } from "./windows-control.ts";

const scroll = (direction: string, column: number, row: number) => ({ type: "terminal.scroll", direction, lines: 3, source: "wheel", column, row });

it("hands herdr the browser's wheel reports as its own wheel events, at their 0-based cell", () => {
  expect(controlCommands("\x1b[<64;40;12M")).toEqual([scroll("up", 39, 11)]);
  expect(controlCommands("\x1b[<65;41;13M\x1b[<65;41;13M")).toEqual([scroll("down", 40, 12), scroll("down", 40, 12)]);
  expect(controlCommands("\x1b[<64;1;1M")).toEqual([scroll("up", 0, 0)]);
});

it("keeps a cell inside the u16 range herdr's command takes", () => {
  expect(controlCommands("\x1b[<64;99999;0M")).toEqual([scroll("up", 0xffff, 0)]);
});

it("types everything that is not only wheel reports: typing, a click, a wheel with a modifier, a release, a report with text around it", () => {
  for (const text of ["a", "\r", "\x1b[<0;5;5M", "\x1b[<80;5;5M", "\x1b[<64;5;5m", "\x1b[<64;5;5Ma", "x\x1b[<64;5;5M", "\x1b[13;28;10;1;8;1_\x1b[13;28;10;0;8;1_"]) {
    expect(controlCommands(text)).toEqual([{ type: "terminal.input", text }]);
  }
});

// herdr took the first wheel command and refused the next: what it took reached the pane, by this writer
it("records the commands herdr took, a prefix of a write it cut short too, and none of a write it refused at once", () => {
  const told = (taken: number, open = true) => {
    let recorded = 0;
    let sent = 0;
    const admission = { now: () => { recorded++; }, begin: () => () => {}, leave() {}, unsure() {} };
    const ok = sendCommands([{ n: 1 }, { n: 2 }, { n: 3 }], () => sent++ < taken, { enter: () => open ? admission : null, admit: async () => admission });
    return { ok, recorded, sent };
  };
  expect(told(3)).toEqual({ ok: true, recorded: 1, sent: 3 });
  expect(told(1)).toEqual({ ok: false, recorded: 1, sent: 2 });
  expect(told(0)).toEqual({ ok: false, recorded: 0, sent: 1 });
  // another connection's typing lease shuts the gate: nothing is sent, nothing recorded
  expect(told(3, false)).toEqual({ ok: false, recorded: 0, sent: 0 });
});
