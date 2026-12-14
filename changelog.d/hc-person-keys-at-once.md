### Fixed
- On herdr-core, a key bar key or Ctrl/Alt chord pressed right after typing (a custom Ctrl+C, Esc, an arrow) no
  longer waits about 3 seconds when Ovis can type it in the program's current keyboard mode. After that terminal
  view was paused, while the program asks for every key as a code (kitty's report-all-keys mode), or for a key Ovis
  does not type itself, the key still waits behind your typing as before.
