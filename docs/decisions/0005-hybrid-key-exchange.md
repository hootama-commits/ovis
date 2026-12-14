# D-0005: Hybrid X25519 + ML-KEM-768, negotiated and never forced

- Date: 2026-12-10
- Choice: Relay and direct sessions use the hybrid suite when both ends support it, and the classical suite with an older peer.
- Alternatives: Classical X25519 only; require the hybrid suite from every client.
- Reason: It adds post-quantum protection without locking out older apps, and a host kill switch turns it off without a release.
- Link: https://github.com/ovis-sh/ovis/pull/5976
