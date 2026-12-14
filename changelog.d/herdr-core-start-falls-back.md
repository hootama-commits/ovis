### Fixed
- Ovis no longer stops when the herdr-core it found on this PC, or the one you chose in Settings,
  cannot be found, started or reached at startup: it serves herdr TUI for that run (its terminals
  show when herdr is running; Ovis does not start herdr), its log names the error, and Settings > Runtime says Ovis could not start herdr-core. Any other start
  error still stops Ovis, a state folder that is a link, another account's or held by another Ovis
  above all, and so does every error with OVIS_RUNTIME=herdr-core (the desktop app). A herdr-core
  that starts without its core ever answering is not covered yet; a later fix handles it.
