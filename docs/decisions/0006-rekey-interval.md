# D-0006: Each channel direction rekeys every 65536 records by default

- Date: 2026-12-10
- Choice: A protected relay channel rekeys each direction every 65536 records by default, when the phone offers rekeying.
- Alternatives: No rekey.
- Reason: A long-lived session stops using one key for unbounded traffic, and a phone that does not offer it keeps working.
- Link: https://github.com/ovis-sh/ovis/pull/5855
