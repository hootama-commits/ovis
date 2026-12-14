### Fixed
- On Linux and macOS, Ovis checks its state folder before it writes anything there at startup,
  whichever runtime it serves: a folder that is a link (however it is spelled, a trailing slash
  included), belongs to another account, or is held by another Ovis serving herdr-core now stops
  Ovis with nothing written, and so does a state path with a `.` or `..` in it, which could name
  one folder to the check and another to the files written. Before, telemetry could write its file
  through a linked folder, or into a folder another Ovis held, before the server refused it. A
  server serving herdr and one serving herdr-core no longer share a state folder, whichever starts
  first; servers serving herdr still share one.
