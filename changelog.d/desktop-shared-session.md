### Changed
- A new desktop app install runs on herdr-core's shared session, so the terminals the hc command and
  the Herdr app open show in Ovis too. An existing install stays on its own session and can switch
  from Settings → Runtime → Shared terminals; its terminals there keep running, and Settings offers
  the way back. Where another Ovis already serves the shared session, nothing changes and Settings
  says which. On the shared session the app never updates, restarts or stops the core, writes
  nothing into hc's settings by itself, and removing the app leaves the core running.
