### Added
- Added `client.files.text()` (backed by the host's existing `GET /api/fs/text` route) to
  `@ovis/sdk` and exposed `files.stat`, `files.read`, and `files.text` on `OVIS_SDK_SURFACE`
  (`ovis sdk` and `ovis mcp`) as drive-only read tools (`readOnly: false`), matching the host's
  `/api/fs/*` watch refusal rules and using strict UTF-8 / base64 encoding for `files.read`.
