# Decisions

One file per product or structure decision, named `NNNN-short-name.md` and numbered in order. Each file has a
`# D-NNNN: title` line and these fields, in this order, one line each: `Date`, `Choice`, `Alternatives`, `Reason`,
`Link` (a pull request or issue of this repository, or a committed file in it). A decision that lets one tsconfig stay
without a compiler flag ends with a `FlagException` line naming it; only that field grants the exception in
`scripts/guards/tsconfig-flags.json`. A file is at most 10 lines.

A decision about how we work belongs in a check or a setting, not here. To change a decision, add a new file that
names the one it replaces; old files stay as they were. `scripts/guards/decisions.test.ts` checks the format.
