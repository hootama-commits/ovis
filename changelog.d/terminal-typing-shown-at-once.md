### Added
- Predictive echo (experimental), off by default: when turned on in Settings > Terminal (Auto draws only on a slow
  link, Always draws on any), the letters you type at a shell prompt show at once, before the PC sends them back,
  with a faint underline until it does. It works only while the shell's line editor reads a line (bash 5.1 or
  later, zsh and fish, which turn on bracketed paste then) and this page seems to be the only one typing; never at
  a password prompt outside the line editor, and not in shells without bracketed paste. Settings says why it is
  paused when it is.
