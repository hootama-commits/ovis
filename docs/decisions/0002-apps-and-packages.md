# D-0002: Apps and packages workspaces

- Date: 2026-12-09
- Choice: Programs live under `apps/` and shared code under `packages/`, as Bun workspaces whose dependency graph a test checks.
- Alternatives: Keep the old top-level `server/`, `shared/` and `src/` roots.
- Reason: Declared workspaces make who may import what checkable before any file moves into them.
- Link: https://github.com/ovis-sh/ovis/pull/5817
