### Fixed
- Ovis now trusts a PC's bridge registration only when no other account on that PC could have changed it: not the file,
  not any folder above it, not through a link, a shared group or an access list. If anything is off, Ovis tells you
  which path to fix and connects to nothing. On Windows, an access list Ovis can't read counts as unsafe too.
- Ovis no longer forgets that a PC has used the encrypted connection when two Ovis windows save at the same moment.
