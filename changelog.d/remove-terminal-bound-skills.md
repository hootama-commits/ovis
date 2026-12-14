### Removed
- Terminal-only slash commands and the **Terminal commands** group are no longer listed in the
  Chat `/` menu; disk-discovered skills, Chat-usable built-ins, dialog-backed commands, and
  `/resume` (for agents with Earlier sessions) remain available, and hand-typed slash commands
  still send as text. Copilot and Letta have no Earlier sessions, so `/resume` is gone from their
  Chat menus.
- Sending a slash command from Chat no longer opens the terminal over the chat.

### Changed
- A command that needs an argument, sent without one (such as Claude's `/fast`), opens the
  agent's own picker in the pane: its chip now says it runs in the terminal and offers
  **Open Terminal**.
- An older app (0.5.16 or earlier, including the Android 1.0.13 app) that sends a bare `/resume`
  is answered with "use the terminal" instead: the PC no longer types it into the agent, where its
  session picker would take the next message.
