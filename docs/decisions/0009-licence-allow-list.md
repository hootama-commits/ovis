# D-0009: Ovis is MIT, and installed licences pass an allow-list

- Date: 2026-12-09
- Choice: Ovis's own code is MIT. Third-party code keeps its own licence; the installed tree must match a permissive allow-list or a pinned, reviewed exception, and runtime dependencies are named in the notices.
- Alternatives: Accept any licence the dependency tree brings in.
- Reason: A copyleft package could reach the app unnoticed; each exception is named with its version and reason.
- Link: https://github.com/ovis-sh/ovis/pull/5801
