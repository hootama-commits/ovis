### Fixed
- Connecting to a PC over SSH can no longer hand that PC's access key to another program on your
  computer that grabbed the connection's port first (most likely on Windows). Everything Ovis sends
  to the PC's bridge now travels in an encrypted connection that only that bridge can open, and Ovis
  tells you when another program answered instead. A bridge Ovis can update is updated before it
  connects; Ovis never stops a program on that PC unless it is sure it is the old bridge. A PC whose
  bridge is too old for this, and that Ovis can't update, still connects as before and shows a short
  note asking you to update Ovis there. Once a bridge on a PC has used the encrypted connection, Ovis
  won't connect to that bridge any other way.
