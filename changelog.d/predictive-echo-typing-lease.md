### Changed
- Predictive echo (experimental, still off by default) now asks the PC for the pane's typing lease where the PC and
  every PC in between offer it, and draws typing early only while it holds it. While it does, other Ovis writers wait
  until the early typing is erased. A PC that does not offer the lease keeps the earlier checks.
