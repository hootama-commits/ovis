# D-0010: The vendored paseo-e2ee fork stays without exactOptionalPropertyTypes

- Date: 2026-12-11
- Choice: packages/crypto/vendor/paseo-e2ee/tsconfig.json stays as upstream getpaseo/paseo writes it: the one lasting exception in scripts/guards/tsconfig-flags.json.
- Alternatives: Turn the flag on in the fork and edit its sources away from upstream's.
- Reason: The fork is kept as upstream writes it so its updates apply as they are; its sources are checked by its own config.
- Link: scripts/guards/tsconfig-flags.json
- FlagException: packages/crypto/vendor/paseo-e2ee/tsconfig.json
