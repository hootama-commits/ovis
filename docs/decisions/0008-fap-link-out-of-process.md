# D-0008: omo-harness runs as a child behind a typed Link

- Date: 2026-12-10
- Choice: The host talks to omo-harness by starting its `link serve` as a child process and speaking the Link types of `packages/fap-link`.
- Alternatives: Vendor omo-harness source into the host.
- Reason: No outside source to keep in step, and the Link package is types only with no runtime dependencies.
- Link: https://github.com/ovis-sh/ovis/pull/5839
