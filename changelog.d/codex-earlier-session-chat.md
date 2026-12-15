### Fixed
- A Codex conversation reopened from Earlier sessions on herdr (Linux and macOS, Codex 0.156 or later)
  opens Chat on its own saved history, also when another saved conversation said the same: Codex
  starts outside its shared background server, unless that server still holds the conversation.
  (by @yunsupark1120)
- Chat messages reach a Codex on herdr again when herdr's Codex integration has reported its
  conversation, such as the pane whose Codex started the shared background server. They were refused
  with "The pane changed. Check the agent session before sending."
