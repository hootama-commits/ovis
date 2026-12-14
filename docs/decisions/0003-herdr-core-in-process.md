# D-0003: herdr-core is answered in process, not through an emulated socket

- Date: 2026-12-10
- Choice: On herdr-core the host answers herdr calls in its own process; herdr-core listens for no other process. Only a presence socket stays at the address, and it serves no calls.
- Alternatives: Keep an adapter that serves herdr's socket API on top of herdr-core.
- Reason: The emulated socket was a second protocol to keep in step for nothing; a conventions rule refuses a listener in herdr-core.
- Link: https://github.com/ovis-sh/ovis/pull/5863
