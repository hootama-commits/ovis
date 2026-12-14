# D-0004: Browser terminals share an engine instance, eight at a time

- Date: 2026-12-10
- Choice: Browser terminals take their engine from a pool: at most 8 share one WASM instance, and a ninth starts another.
- Alternatives: One instance for every terminal; one instance per terminal.
- Reason: A trap in one instance restarts only the terminals of that instance, not every terminal on the page.
- Link: https://github.com/ovis-sh/ovis/pull/5869
