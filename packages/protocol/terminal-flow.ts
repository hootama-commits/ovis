/** Overloaded output stops this connection; automatic replay could conceal lost ANSI state. */
export const OUTPUT_STALLED_CLOSE_CODE = 4008;

/**
 * A terminal's history, in the bytes libghostty's pages take (Ghostty's `scrollback-limit`, the same 10 MB): what a
 * browser keeps for a herdr-core pane unless Settings > Terminal says otherwise, and what the TUI keeps.
 */
export const TERMINAL_SCROLLBACK_BYTES = 10_000_000;

/**
 * Lines a herdr-core attach asks hc to replay first. hc keeps a terminal's history by bytes (`history_mb`, 5 MiB
 * by default: about 4,600 rows of 120 columns), and has no read of an older range, so an attach asks for all it
 * keeps: 5 MiB of a long run replays as about 10 KB compressed, in 5 ms. The cap keeps an attach fast where hc was
 * told to keep far more.
 */
export const TERMINAL_REPLAY_LINES = 10_000;
