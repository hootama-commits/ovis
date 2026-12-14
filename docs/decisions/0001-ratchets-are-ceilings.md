# D-0001: Structure records are ceilings, lowered apart from pull requests

- Date: 2026-12-10
- Choice: Each measured record under `scripts/ratchets/` (long files, import cycles, layer violations, agent folder crossings, suppressions) is a ceiling a pull request may stay under; a separate tightening script lowers it. Policy files there, such as `roots.json` and `workspace-dag.json`, are not ceilings.
- Alternatives: Exact-match records that every pull request rewrites.
- Reason: With parallel lanes, exact records made pull requests conflict over the same files; a ceiling lets each one pass on its own.
- Link: https://github.com/ovis-sh/ovis/pull/5962
