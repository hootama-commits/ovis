### Fixed
- Removing the desktop app (the .deb, or the Windows uninstaller) stops only the herdr-core server
  of the hc session the app recorded as its own at its last launch (`hc-session` in its data
  folder), and only when it can tell that server serves that session. It stops nothing for an
  install on the shared `default` session or with no record, while hc's config names a socket, when
  nothing (or only a stale socket file) is on the session, or, on Linux, when the listening process
  serves another session by its own settings. Before, it ran `hc server stop` for session `ovis`
  whatever the install used, which also reached a core a `socket` in hc's config named and could
  start a core when none ran. The removal now says why it stopped nothing, and how to stop a core by
  hand.
