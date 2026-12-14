### Fixed
- The desktop app no longer updates or restarts a running herdr-core. Each hc it bundles goes whole
  (with Windows' ConPTY files) into a folder of its own in its data folder, and `hc-current` names
  the one its next start of a core runs. No folder a core or a start may run from is moved, changed
  or deleted; the copy from before (`bin/herdr-core`) is left as it is. A core that keeps running
  keeps its hc until it stops, and Settings > Runtime says when a newer engine waits for it.
- The app records its session in `hc-session` only once its core has started at the address its
  removal will look at, before and after the start, so a launch that fails, reaches a core through
  `HC_SOCKET` or hc's config, or runs under another runtime folder no longer points the app's
  removal at another core. The record also names the address that core listened at, and removal
  stops a core only there: a record without one, or a core of the same name at another address, is
  left running. The uninstallers run the hc `hc-current` names.

### Changed
- No Ovis server restarts the herdr-core it reaches to clear an agent's `NO_COLOR` any more: no
  process of Ovis starts a core as its own child, so none can prove which core a restart would
  reach. Settings > Runtime says instead that terminals pick up the login environment the next time
  the engine starts; Ovis still turns colour back on in the terminals it opens.
