### Added
- Paired watch devices can now connect to `/ws/fap` in server-enforced read-only mode, limited to
  workspace-scoped `thread_list`, `thread_read`, `harnesses`, and `subscribe`, while refusing
  mutating operations, `all_scope` expansion, and open or Portal visitors.
- `GET /api/session` now serves a passive roster projection for `?passive=1` and watch-role
  callers without entering the pending-input delivery path.

### Fixed
- An hc-only machine proxy (`machine-entry.ts`) now refuses `/ws/fap` with `400 unsupported` before
  touching the local FAP bridge.
- Cancelling a browser FAP `connect()` or `hello()` handshake immediately closes the in-progress
  WebSocket and skips the compatibility probe without caching `not_offered`.
