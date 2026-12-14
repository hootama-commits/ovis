### Fixed
- A second Ovis server no longer serves a herdr-core another Ovis already serves (each on its own
  state folder), which sent approval cards to one of them only and every push alert twice. It
  stops at startup, before it reaches the core, and names the Ovis that serves it and where to open
  it. The first one holds the core for as long as it runs, so a server that was killed lets the
  next one start at once. Both Ovis servers on a PC need this version: an older one does not take
  the lock and still starts beside a newer one.
