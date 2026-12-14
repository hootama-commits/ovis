### Changed
- A terminal pane on herdr-core now keeps its history by size, 10 MB by default (as Ghostty does),
  not its last 2,000 lines: about 9,000 rows of 120 columns, more in a narrow pane. Settings >
  Terminal > Scrollback picks 2 to 50 MB on each device, for terminals opened after the change. The
  Ovis TUI keeps 10 MB too.
